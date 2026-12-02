-- BuildPath database baseline, taken from the live database (Supabase project cdlhqovdfiolkpfzbtqu) on 2026-12-02.
--
-- This one file builds the whole schema BuildPath, ConsultationPath and the demo verticals share, on an empty
-- Supabase project: tables, functions, policies, privileges, and the storage buckets and their policies. It replaces
-- supabase/schema.sql and the older migrations (kept, unchanged, in supabase/archive/), which between them never
-- created 14 of the tables the code reads.
--
-- It was written by pg_dump (schema only) from the live database's own definitions and holds no row data. It was
-- checked by loading it into an empty local Postgres 17 and comparing every table, column, constraint, index,
-- function, policy, trigger, privilege and bucket with live.
--
-- Do not apply this to the live database: it is already in this state, and the baseline is recorded there as
-- applied. New changes go in new migration files with later timestamps. See supabase/README.md.

-- ====================================================================================================
-- Extensions (already present on a new Supabase project; listed so the file says what it relies on)
-- ====================================================================================================

create extension if not exists "pgcrypto" with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;

-- ====================================================================================================
-- public and private schemas: tables, functions, indexes, triggers, policies and privileges
-- ====================================================================================================

SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET row_security = off;

CREATE SCHEMA IF NOT EXISTS "private";

CREATE OR REPLACE FUNCTION "private"."accept_field_invite_impl"("invite_token" "text") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  invite_row public.project_field_invites%rowtype;
  v_user_id uuid;
  v_email text;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Authentication required';
  end if;

  v_email := lower(coalesce(auth.jwt()->>'email',''));

  select * into invite_row
  from public.project_field_invites i
  where i.token_hash=encode(extensions.digest(invite_token,'sha256'),'hex')
    and i.status='pending'
    and i.expires_at>now()
  limit 1;

  if invite_row.id is null then
    raise exception 'Invite is invalid or expired';
  end if;

  if invite_row.invited_email is not null
     and lower(invite_row.invited_email)<>v_email then
    raise exception 'This invite was issued to a different email address';
  end if;

  insert into public.project_field_contributors(project_id,user_id,role,is_active)
  values(invite_row.project_id,v_user_id,invite_row.role,true)
  on conflict(project_id,user_id)
  do update set role=excluded.role,is_active=true;

  update public.project_field_invites
  set status='accepted',accepted_by=v_user_id,accepted_at=now()
  where id=invite_row.id;

  insert into public.project_user_preferences(project_id,user_id,user_role,field_capture_default,updated_at)
  values(invite_row.project_id,v_user_id,'field_contributor',true,now())
  on conflict(project_id,user_id)
  do update set user_role='field_contributor',field_capture_default=true,updated_at=now();

  return invite_row.project_id;
end;
$$;

CREATE OR REPLACE FUNCTION "private"."can_assign_project_access"("target_project" "uuid", "target_user" "uuid", "new_role" "text") RETURNS boolean
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare actor_role text; target_org_role text; target_existing_role text; is_field boolean;
begin
 if target_user is null or target_user=(select auth.uid()) then return false; end if;
 if new_role not in ('admin','project_manager','superintendent','safety','finance','field','viewer') then return false; end if;
 actor_role:=private.project_role(target_project,(select auth.uid()));
 if actor_role not in ('owner','admin') then return false; end if;
 select om.role into target_org_role
 from public.projects p join public.organization_members om on om.organization_id=p.organization_id
 where p.id=target_project and om.user_id=target_user;
 select exists(select 1 from public.project_field_contributors fc
   where fc.project_id=target_project and fc.user_id=target_user and fc.is_active=true) into is_field;
 if target_org_role is null and not is_field then return false; end if;
 if target_org_role='owner' then return false; end if;
 select role into target_existing_role from public.project_access_grants
 where project_id=target_project and user_id=target_user;
 if actor_role<>'owner' and (new_role='admin' or target_org_role='admin' or target_existing_role='admin') then return false; end if;
 return true;
end;
$$;

CREATE OR REPLACE FUNCTION "private"."can_organization"("org_id" "uuid", "capability" "text") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
 select exists(select 1 from public.projects p
 where p.organization_id=org_id and private.can_project(p.id,capability));
$$;

CREATE OR REPLACE FUNCTION "private"."can_project"("target_project" "uuid", "capability" "text") RETURNS boolean
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare active_user uuid:=(select auth.uid()); assigned_role text; overrides jsonb; base boolean:=false;
begin
 if active_user is null then return false; end if;
 if capability not in ('view_project','view_timeline','edit_timeline','view_documents','upload_documents','view_costs','view_people','manage_people','view_field','submit_field','view_safety','manage_project','manage_vendors','manage_access') then return false; end if;
 assigned_role:=private.project_role(target_project,active_user);
 if assigned_role is null then return false; end if;
 if assigned_role in ('owner','admin') then return true; end if;
 if capability='manage_access' then return false; end if;
 base:=case assigned_role
  when 'project_manager' then capability in ('view_project','view_timeline','edit_timeline','view_documents','upload_documents','view_costs','view_people','manage_people','view_field','submit_field','manage_project','manage_vendors')
  when 'superintendent' then capability in ('view_project','view_timeline','edit_timeline','view_documents','upload_documents','view_people','view_field','submit_field','view_safety')
  when 'safety' then capability in ('view_project','view_timeline','view_documents','upload_documents','view_people','view_field','submit_field','view_safety')
  when 'finance' then capability in ('view_project','view_timeline','view_documents','view_costs')
  when 'field' then capability in ('view_project','submit_field')
  when 'viewer' then capability in ('view_project','view_timeline')
  else false end;
 select g.permissions into overrides from public.project_access_grants g
 where g.project_id=target_project and g.user_id=active_user;
 if overrides ? capability then return (overrides->>capability)::boolean; end if;
 return base;
end;
$$;

CREATE OR REPLACE FUNCTION "private"."capture_consultation_audit"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'pg_catalog', 'public', 'private'
    AS $$
declare
  v_project_id uuid;
  v_org_id uuid;
  v_record_id uuid;
  v_actor uuid;
  v_old jsonb;
  v_new jsonb;
begin
  v_actor := (select auth.uid());

  if TG_TABLE_NAME = 'projects' then
    v_project_id := case when TG_OP <> 'DELETE' then NEW.id else OLD.id end;
  else
    v_project_id := case when TG_OP <> 'DELETE' then NEW.project_id else OLD.project_id end;
  end if;

  if v_project_id is null then return coalesce(NEW, OLD); end if;

  select organization_id into v_org_id from public.projects where id = v_project_id;
  if v_org_id is null then return coalesce(NEW, OLD); end if;

  if v_actor is not null and not private.is_org_member(v_org_id) then
    raise exception 'audit actor is not authorized for project';
  end if;

  v_record_id := coalesce(
    case when TG_OP <> 'DELETE' then NEW.id else OLD.id end,
    v_project_id
  );

  v_old := case when TG_OP in ('UPDATE','DELETE') then to_jsonb(OLD) else null end;
  v_new := case when TG_OP in ('INSERT','UPDATE') then to_jsonb(NEW) else null end;

  if TG_TABLE_NAME = 'evidence' then
    if v_old is not null then v_old := v_old - 'raw_text'; end if;
    if v_new is not null then v_new := v_new - 'raw_text'; end if;
  end if;

  insert into public.consultation_audit_log(
    organization_id, project_id, table_name, record_id, action,
    actor_user_id, old_data, new_data
  ) values (
    v_org_id, v_project_id, TG_TABLE_NAME, v_record_id, lower(TG_OP),
    v_actor, v_old, v_new
  );

  return coalesce(NEW, OLD);
end;
$$;

CREATE OR REPLACE FUNCTION "private"."enforce_grant_identity"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
begin
 if tg_op='UPDATE' and (new.project_id<>old.project_id or new.user_id<>old.user_id) then
  raise exception 'Project assignment identity cannot be changed';
 end if;
 new.updated_at:=now();
 new.assigned_by:=(select auth.uid());
 return new;
end;
$$;

CREATE OR REPLACE FUNCTION "private"."is_field_contributor"("target_project" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists(
    select 1 from public.project_field_contributors fc
    where fc.project_id=target_project
      and fc.user_id=(select auth.uid())
      and fc.is_active=true
  );
$$;

CREATE OR REPLACE FUNCTION "private"."is_org_creator"("org_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.organizations o
    where o.id = org_id
      and o.created_by = (select auth.uid())
  );
$$;

CREATE OR REPLACE FUNCTION "private"."is_org_member"("org_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.organization_members om
    where om.organization_id = org_id
      and om.user_id = (select auth.uid())
  );
$$;

CREATE OR REPLACE FUNCTION "private"."project_access_directory_impl"("target_project" "uuid") RETURNS TABLE("user_id" "uuid", "email" "text", "membership_type" "text", "organization_role" "text", "project_role" "text", "permissions" "jsonb")
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
 if not private.can_project(target_project,'manage_access') then
  raise exception 'Not authorized for project access administration' using errcode='42501';
 end if;
 return query
 with candidates as (
  select om.user_id, 'organization'::text as scope, om.role as org_role
  from public.projects p join public.organization_members om on om.organization_id=p.organization_id
  where p.id=target_project
  union
  select fc.user_id, 'field_contributor'::text, null::text
  from public.project_field_contributors fc where fc.project_id=target_project and fc.is_active
 )
 select c.user_id, u.email::text, c.scope, c.org_role,
  private.project_role(target_project,c.user_id), coalesce(g.permissions,'{}'::jsonb)
 from candidates c join auth.users u on u.id=c.user_id
 left join public.project_access_grants g on g.project_id=target_project and g.user_id=c.user_id
 order by c.scope,u.email;
end;
$$;

CREATE OR REPLACE FUNCTION "private"."project_role"("target_project" "uuid", "target_user" "uuid") RETURNS "text"
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare org_role text; explicit_role text; field_user boolean;
begin
 if target_user is null then return null; end if;
 select om.role into org_role
 from public.projects p join public.organization_members om on om.organization_id=p.organization_id
 where p.id=target_project and om.user_id=target_user;
 if org_role in ('owner','admin') then return org_role; end if;
 select exists(select 1 from public.project_field_contributors fc
               where fc.project_id=target_project and fc.user_id=target_user and fc.is_active=true)
 into field_user;
 if org_role is null and not field_user then return null; end if;
 select g.role into explicit_role from public.project_access_grants g
 where g.project_id=target_project and g.user_id=target_user;
 return coalesce(explicit_role, case when org_role='member' then 'viewer' when field_user then 'field' else 'viewer' end);
end;
$$;

CREATE OR REPLACE FUNCTION "private"."valid_access_overrides"("input" "jsonb") RETURNS boolean
    LANGUAGE "sql" IMMUTABLE
    SET "search_path" TO ''
    AS $$
 select input is not null and jsonb_typeof(input)='object'
 and not (input ? 'manage_access')
 and not exists (select 1 from jsonb_each(input) p
   where p.key not in ('view_project','view_timeline','edit_timeline','view_documents','upload_documents','view_costs','view_people','manage_people','view_field','submit_field','view_safety','manage_project','manage_vendors')
   or jsonb_typeof(p.value) <> 'boolean');
$$;

CREATE OR REPLACE FUNCTION "public"."accept_field_invite"("invite_token" "text") RETURNS "uuid"
    LANGUAGE "sql"
    SET "search_path" TO ''
    AS $$
  select private.accept_field_invite_impl(invite_token);
$$;

CREATE OR REPLACE FUNCTION "public"."next_change_order_number"("p_project_id" "uuid") RETURNS integer
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select coalesce(max(co.number), 0) + 1
  from public.change_orders co
  where co.project_id = p_project_id;
$$;

CREATE OR REPLACE FUNCTION "public"."project_access_directory"("target_project" "uuid") RETURNS TABLE("user_id" "uuid", "email" "text", "membership_type" "text", "organization_role" "text", "project_role" "text", "permissions" "jsonb")
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
 select * from private.project_access_directory_impl(target_project);
$$;

CREATE OR REPLACE FUNCTION "public"."project_permission_summary"("target_project" "uuid") RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
 select jsonb_build_object(
  'view_project',private.can_project(target_project,'view_project'),
  'view_timeline',private.can_project(target_project,'view_timeline'),
  'edit_timeline',private.can_project(target_project,'edit_timeline'),
  'view_documents',private.can_project(target_project,'view_documents'),
  'upload_documents',private.can_project(target_project,'upload_documents'),
  'view_costs',private.can_project(target_project,'view_costs'),
  'view_people',private.can_project(target_project,'view_people'),
  'manage_people',private.can_project(target_project,'manage_people'),
  'view_field',private.can_project(target_project,'view_field'),
  'submit_field',private.can_project(target_project,'submit_field'),
  'view_safety',private.can_project(target_project,'view_safety'),
  'manage_project',private.can_project(target_project,'manage_project'),
  'manage_vendors',private.can_project(target_project,'manage_vendors'),
  'manage_access',private.can_project(target_project,'manage_access'));
$$;

CREATE TABLE IF NOT EXISTS "public"."activity_dependencies" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "predecessor_id" "uuid" NOT NULL,
    "successor_id" "uuid" NOT NULL,
    "dependency_type" "text" DEFAULT 'FS'::"text" NOT NULL,
    "lag_days" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "activity_dependencies_dependency_type_check" CHECK (("dependency_type" = ANY (ARRAY['FS'::"text", 'SS'::"text"]))),
    CONSTRAINT "dependency_not_self" CHECK (("predecessor_id" <> "successor_id"))
);

CREATE TABLE IF NOT EXISTS "public"."change_orders" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "client_id" "uuid",
    "number" integer NOT NULL,
    "title" "text" NOT NULL,
    "description" "text",
    "reason" "text",
    "line_items" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "amount" numeric(14,2),
    "schedule_impact_days" integer,
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "requested_by" "text",
    "source_text" "text",
    "source_evidence_ids" "uuid"[] DEFAULT '{}'::"uuid"[] NOT NULL,
    "ai_generated" boolean DEFAULT false NOT NULL,
    "ai_model" "text",
    "sent_at" timestamp with time zone,
    "decided_at" timestamp with time zone,
    "decided_by_name" "text",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "change_orders_status_check" CHECK (("status" = ANY (ARRAY['draft'::"text", 'sent'::"text", 'approved'::"text", 'declined'::"text", 'void'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."clients" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "email" "text",
    "phone" "text",
    "address" "text",
    "notes" "text",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."companies" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "company_type" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."consultation_audit_log" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "project_id" "uuid" NOT NULL,
    "table_name" "text" NOT NULL,
    "record_id" "uuid",
    "action" "text" NOT NULL,
    "actor_user_id" "uuid",
    "old_data" "jsonb",
    "new_data" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "consultation_audit_log_action_check" CHECK (("action" = ANY (ARRAY['insert'::"text", 'update'::"text", 'delete'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."consultation_email_rules" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "provider" "text" NOT NULL,
    "sender_pattern" "text",
    "subject_pattern" "text",
    "keyword_pattern" "text",
    "action" "text" DEFAULT 'copy_to_project'::"text" NOT NULL,
    "is_enabled" boolean DEFAULT true NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "consultation_email_rules_action_check" CHECK (("action" = ANY (ARRAY['copy_to_project'::"text", 'label_and_copy'::"text", 'forward_to_project'::"text"]))),
    CONSTRAINT "consultation_email_rules_provider_check" CHECK (("provider" = ANY (ARRAY['gmail'::"text", 'outlook'::"text", 'manual_forward'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."consultation_pilot_feedback" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "project_id" "uuid",
    "created_by" "uuid" NOT NULL,
    "usefulness" integer,
    "ease_of_use" integer,
    "would_pay" "text",
    "price_point" integer,
    "most_valuable" "text",
    "missing" "text",
    "comments" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "consultation_pilot_feedback_ease_of_use_check" CHECK ((("ease_of_use" >= 1) AND ("ease_of_use" <= 5))),
    CONSTRAINT "consultation_pilot_feedback_usefulness_check" CHECK ((("usefulness" >= 1) AND ("usefulness" <= 5))),
    CONSTRAINT "consultation_pilot_feedback_would_pay_check" CHECK (("would_pay" = ANY (ARRAY['yes'::"text", 'maybe'::"text", 'no'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."consultation_workstream_milestones" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "workstream_key" "text" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text",
    "target_date" "date",
    "completed_date" "date",
    "status" "text" DEFAULT 'not_started'::"text" NOT NULL,
    "owner" "text",
    "sort_order" integer DEFAULT 0 NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "scope_origin" "text" DEFAULT 'original'::"text" NOT NULL,
    CONSTRAINT "consultation_workstream_milestones_scope_origin_check" CHECK (("scope_origin" = ANY (ARRAY['original'::"text", 'added'::"text"]))),
    CONSTRAINT "consultation_workstream_milestones_status_check" CHECK (("status" = ANY (ARRAY['not_started'::"text", 'in_progress'::"text", 'blocked'::"text", 'complete'::"text", 'at_risk'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."daily_logs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "log_date" "date" NOT NULL,
    "summary" "text",
    "work_completed" "text",
    "deliveries" "text",
    "issues" "text",
    "safety" "text",
    "weather" "text",
    "open_items" "text",
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "source_submission_ids" "uuid"[] DEFAULT '{}'::"uuid"[] NOT NULL,
    "ai_generated" boolean DEFAULT false NOT NULL,
    "ai_model" "text",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "daily_logs_status_check" CHECK (("status" = ANY (ARRAY['draft'::"text", 'final'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."evidence" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "evidence_type" "text" NOT NULL,
    "title" "text",
    "source_system" "text",
    "source_url" "text",
    "storage_path" "text",
    "occurred_at" timestamp with time zone,
    "raw_text" "text",
    "metadata" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."evidence_links" (
    "evidence_id" "uuid" NOT NULL,
    "entity_type" "text" NOT NULL,
    "entity_id" "uuid" NOT NULL,
    "relationship" "text" DEFAULT 'supports'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."extraction_candidates" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "job_id" "uuid" NOT NULL,
    "project_id" "uuid" NOT NULL,
    "candidate_type" "text" NOT NULL,
    "candidate_key" "text",
    "proposed_value" "jsonb" NOT NULL,
    "confidence" numeric(4,3),
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "reviewed_by" "uuid",
    "reviewed_at" timestamp with time zone,
    CONSTRAINT "extraction_candidates_candidate_type_check" CHECK (("candidate_type" = ANY (ARRAY['event'::"text", 'person'::"text", 'company'::"text", 'cost'::"text", 'commitment'::"text", 'date'::"text", 'relationship'::"text", 'document_fact'::"text", 'requirement'::"text", 'change_request'::"text"]))),
    CONSTRAINT "extraction_candidates_confidence_check" CHECK ((("confidence" IS NULL) OR (("confidence" >= (0)::numeric) AND ("confidence" <= (1)::numeric)))),
    CONSTRAINT "extraction_candidates_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'accepted'::"text", 'rejected'::"text", 'merged'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."field_submissions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "submitted_by" "uuid" NOT NULL,
    "submission_type" "text" NOT NULL,
    "title" "text",
    "notes" "text",
    "transcript" "text",
    "media_type" "text",
    "storage_path" "text",
    "amount" numeric(14,2),
    "vendor_name" "text",
    "occurred_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "processing_status" "text" DEFAULT 'captured'::"text" NOT NULL,
    "evidence_id" "uuid",
    "metadata" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "field_submissions_processing_status_check" CHECK (("processing_status" = ANY (ARRAY['captured'::"text", 'queued'::"text", 'processing'::"text", 'needs_review'::"text", 'complete'::"text", 'failed'::"text"]))),
    CONSTRAINT "field_submissions_submission_type_check" CHECK (("submission_type" = ANY (ARRAY['photo'::"text", 'receipt'::"text", 'invoice'::"text", 'incident'::"text", 'safety'::"text", 'delivery'::"text", 'progress'::"text", 'voice_note'::"text", 'other'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."ingestion_jobs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "evidence_id" "uuid",
    "storage_path" "text" NOT NULL,
    "file_name" "text" NOT NULL,
    "mime_type" "text",
    "status" "text" DEFAULT 'queued'::"text" NOT NULL,
    "error_message" "text",
    "extracted_text" "text",
    "extracted_metadata" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "completed_at" timestamp with time zone,
    CONSTRAINT "ingestion_jobs_status_check" CHECK (("status" = ANY (ARRAY['queued'::"text", 'processing'::"text", 'needs_review'::"text", 'complete'::"text", 'failed'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."organization_members" (
    "organization_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "organization_members_role_check" CHECK (("role" = ANY (ARRAY['owner'::"text", 'admin'::"text", 'member'::"text", 'viewer'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."organizations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."people" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "company_id" "uuid",
    "first_name" "text",
    "last_name" "text",
    "email" "text",
    "phone" "text",
    "title" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."project_access_grants" (
    "project_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "text" NOT NULL,
    "permissions" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "assigned_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "project_access_grants_role_check" CHECK (("role" = ANY (ARRAY['admin'::"text", 'project_manager'::"text", 'superintendent'::"text", 'safety'::"text", 'finance'::"text", 'field'::"text", 'viewer'::"text"]))),
    CONSTRAINT "valid_project_access_overrides" CHECK ("private"."valid_access_overrides"("permissions"))
);

CREATE TABLE IF NOT EXISTS "public"."project_activities" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "trade" "text",
    "sort_order" integer DEFAULT 0 NOT NULL,
    "planned_start" "date" NOT NULL,
    "planned_finish" "date" NOT NULL,
    "actual_start" "date",
    "actual_finish" "date",
    "percent_complete" integer DEFAULT 0 NOT NULL,
    "notes" "text",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "activity_actual_dates" CHECK ((("actual_finish" IS NULL) OR ("actual_start" IS NULL) OR ("actual_finish" >= "actual_start"))),
    CONSTRAINT "activity_dates" CHECK (("planned_finish" >= "planned_start")),
    CONSTRAINT "project_activities_percent_complete_check" CHECK ((("percent_complete" >= 0) AND ("percent_complete" <= 100)))
);

CREATE TABLE IF NOT EXISTS "public"."project_events" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "event_type" "text" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text",
    "start_at" timestamp with time zone,
    "end_at" timestamp with time zone,
    "date_precision" "text" DEFAULT 'exact'::"text" NOT NULL,
    "confidence" numeric(4,3),
    "status" "text",
    "cost_impact" numeric(14,2),
    "schedule_impact_days" integer,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "project_events_confidence_check" CHECK ((("confidence" IS NULL) OR (("confidence" >= (0)::numeric) AND ("confidence" <= (1)::numeric)))),
    CONSTRAINT "project_events_date_precision_check" CHECK (("date_precision" = ANY (ARRAY['exact'::"text", 'day'::"text", 'week'::"text", 'month'::"text", 'range'::"text", 'unknown'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."project_field_contributors" (
    "project_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "text" DEFAULT 'field_contributor'::"text" NOT NULL,
    "is_active" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."project_field_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "invited_email" "text",
    "token_hash" "text" NOT NULL,
    "role" "text" DEFAULT 'field_contributor'::"text" NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "expires_at" timestamp with time zone DEFAULT ("now"() + '14 days'::interval) NOT NULL,
    "created_by" "uuid" NOT NULL,
    "accepted_by" "uuid",
    "accepted_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "project_field_invites_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'accepted'::"text", 'revoked'::"text", 'expired'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."project_module_preferences" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "module_key" "text" NOT NULL,
    "visibility" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "project_module_preferences_visibility_check" CHECK (("visibility" = ANY (ARRAY['visible'::"text", 'available'::"text", 'hidden'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."project_participants" (
    "project_id" "uuid" NOT NULL,
    "company_id" "uuid",
    "person_id" "uuid",
    "role" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    CONSTRAINT "participant_target" CHECK ((("company_id" IS NOT NULL) OR ("person_id" IS NOT NULL)))
);

CREATE TABLE IF NOT EXISTS "public"."project_requirements" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "requirement_key" "text" NOT NULL,
    "label" "text" NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "source" "text" DEFAULT 'user'::"text" NOT NULL,
    "notes" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "project_requirements_source_check" CHECK (("source" = ANY (ARRAY['user'::"text", 'inferred'::"text", 'document'::"text", 'system'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."project_user_preferences" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "user_role" "text",
    "module_overrides" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "field_capture_default" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

CREATE TABLE IF NOT EXISTS "public"."projects" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "address" "text",
    "city" "text",
    "state" "text",
    "project_type" "text",
    "baseline_start" "date",
    "target_finish" "date",
    "original_budget" numeric(14,2),
    "status" "text" DEFAULT 'planning'::"text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "hero_image_url" "text",
    "project_stage" "text",
    "user_role" "text",
    "construction_mode" "text",
    "funding_type" "text",
    "complexity_override" "text",
    "client_id" "uuid"
);

CREATE TABLE IF NOT EXISTS "public"."relationships" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "from_type" "text" NOT NULL,
    "from_id" "uuid" NOT NULL,
    "relationship_type" "text" NOT NULL,
    "to_type" "text" NOT NULL,
    "to_id" "uuid" NOT NULL,
    "confidence" numeric(4,3),
    "is_user_confirmed" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "relationships_confidence_check" CHECK ((("confidence" IS NULL) OR (("confidence" >= (0)::numeric) AND ("confidence" <= (1)::numeric))))
);

CREATE TABLE IF NOT EXISTS "public"."vendor_documents" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "invite_id" "uuid" NOT NULL,
    "requirement_id" "uuid",
    "document_type" "text" NOT NULL,
    "file_name" "text" NOT NULL,
    "storage_path" "text" NOT NULL,
    "issue_date" "date",
    "expiration_date" "date",
    "status" "text" DEFAULT 'submitted'::"text" NOT NULL,
    "reviewed_by" "uuid",
    "reviewed_at" timestamp with time zone,
    "notes" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "vendor_documents_status_check" CHECK (("status" = ANY (ARRAY['submitted'::"text", 'approved'::"text", 'rejected'::"text", 'expired'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."vendor_invites" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "vendor_id" "uuid" NOT NULL,
    "template_id" "uuid" NOT NULL,
    "invited_email" "text" NOT NULL,
    "invited_by" "uuid" NOT NULL,
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "sent_at" timestamp with time zone,
    "opened_at" timestamp with time zone,
    "submitted_at" timestamp with time zone,
    "due_date" "date",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "vendor_invites_status_check" CHECK (("status" = ANY (ARRAY['draft'::"text", 'sent'::"text", 'opened'::"text", 'in_progress'::"text", 'submitted'::"text", 'approved'::"text", 'expired'::"text", 'revoked'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."vendor_profiles" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "company_id" "uuid",
    "legal_name" "text",
    "dba_name" "text",
    "vendor_type" "text" DEFAULT 'subcontractor'::"text" NOT NULL,
    "ein" "text",
    "tax_classification" "text",
    "contact_name" "text",
    "contact_email" "text",
    "contact_phone" "text",
    "remit_address" "text",
    "remit_city" "text",
    "remit_state" "text",
    "remit_postal_code" "text",
    "payment_method" "text",
    "payment_enrollment_status" "text" DEFAULT 'not_started'::"text" NOT NULL,
    "payment_reference" "text",
    "compliance_status" "text" DEFAULT 'not_invited'::"text" NOT NULL,
    "notes" "text",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "vendor_profiles_compliance_status_check" CHECK (("compliance_status" = ANY (ARRAY['not_invited'::"text", 'invited'::"text", 'in_progress'::"text", 'submitted'::"text", 'needs_attention'::"text", 'approved'::"text", 'expired'::"text"]))),
    CONSTRAINT "vendor_profiles_payment_enrollment_status_check" CHECK (("payment_enrollment_status" = ANY (ARRAY['not_started'::"text", 'requested'::"text", 'complete'::"text", 'verified'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."vendor_project_assignments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "vendor_id" "uuid" NOT NULL,
    "trade" "text",
    "scope" "text",
    "contract_value" numeric(14,2),
    "status" "text" DEFAULT 'prospective'::"text" NOT NULL,
    "invited_at" timestamp with time zone,
    "approved_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "vendor_project_assignments_status_check" CHECK (("status" = ANY (ARRAY['prospective'::"text", 'invited'::"text", 'onboarding'::"text", 'approved'::"text", 'active'::"text", 'inactive'::"text", 'blocked'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."vendor_requirement_templates" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "description" "text",
    "is_default" boolean DEFAULT false NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "project_id" "uuid"
);

CREATE TABLE IF NOT EXISTS "public"."vendor_requirements" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "template_id" "uuid" NOT NULL,
    "label" "text" NOT NULL,
    "field_key" "text" NOT NULL,
    "requirement_type" "text" NOT NULL,
    "help_text" "text",
    "is_required" boolean DEFAULT true NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "options" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "document_type" "text",
    "expires" boolean DEFAULT false NOT NULL,
    "source" "text" DEFAULT 'user'::"text" NOT NULL,
    CONSTRAINT "vendor_requirements_requirement_type_check" CHECK (("requirement_type" = ANY (ARRAY['text'::"text", 'email'::"text", 'phone'::"text", 'number'::"text", 'date'::"text", 'select'::"text", 'yes_no'::"text", 'document'::"text", 'payment_enrollment'::"text"]))),
    CONSTRAINT "vendor_requirements_source_check" CHECK (("source" = ANY (ARRAY['system'::"text", 'project'::"text", 'user'::"text"])))
);

CREATE TABLE IF NOT EXISTS "public"."vendor_responses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "invite_id" "uuid" NOT NULL,
    "requirement_id" "uuid" NOT NULL,
    "response_text" "text",
    "response_json" "jsonb",
    "answered_by" "uuid",
    "answered_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "is_internal_override" boolean DEFAULT false NOT NULL
);

ALTER TABLE ONLY "public"."activity_dependencies"
    ADD CONSTRAINT "activity_dependencies_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."activity_dependencies"
    ADD CONSTRAINT "activity_dependencies_predecessor_id_successor_id_key" UNIQUE ("predecessor_id", "successor_id");

ALTER TABLE ONLY "public"."change_orders"
    ADD CONSTRAINT "change_orders_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."change_orders"
    ADD CONSTRAINT "change_orders_project_id_number_key" UNIQUE ("project_id", "number");

ALTER TABLE ONLY "public"."clients"
    ADD CONSTRAINT "clients_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."companies"
    ADD CONSTRAINT "companies_organization_id_name_key" UNIQUE ("organization_id", "name");

ALTER TABLE ONLY "public"."companies"
    ADD CONSTRAINT "companies_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."consultation_audit_log"
    ADD CONSTRAINT "consultation_audit_log_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."consultation_email_rules"
    ADD CONSTRAINT "consultation_email_rules_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."consultation_pilot_feedback"
    ADD CONSTRAINT "consultation_pilot_feedback_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."consultation_workstream_milestones"
    ADD CONSTRAINT "consultation_workstream_milestones_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."daily_logs"
    ADD CONSTRAINT "daily_logs_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."daily_logs"
    ADD CONSTRAINT "daily_logs_project_id_log_date_key" UNIQUE ("project_id", "log_date");

ALTER TABLE ONLY "public"."evidence_links"
    ADD CONSTRAINT "evidence_links_pkey" PRIMARY KEY ("evidence_id", "entity_type", "entity_id", "relationship");

ALTER TABLE ONLY "public"."evidence"
    ADD CONSTRAINT "evidence_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."extraction_candidates"
    ADD CONSTRAINT "extraction_candidates_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."field_submissions"
    ADD CONSTRAINT "field_submissions_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."ingestion_jobs"
    ADD CONSTRAINT "ingestion_jobs_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."organization_members"
    ADD CONSTRAINT "organization_members_pkey" PRIMARY KEY ("organization_id", "user_id");

ALTER TABLE ONLY "public"."organizations"
    ADD CONSTRAINT "organizations_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."people"
    ADD CONSTRAINT "people_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_access_grants"
    ADD CONSTRAINT "project_access_grants_pkey" PRIMARY KEY ("project_id", "user_id");

ALTER TABLE ONLY "public"."project_activities"
    ADD CONSTRAINT "project_activities_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_events"
    ADD CONSTRAINT "project_events_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_field_contributors"
    ADD CONSTRAINT "project_field_contributors_pkey" PRIMARY KEY ("project_id", "user_id");

ALTER TABLE ONLY "public"."project_field_invites"
    ADD CONSTRAINT "project_field_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_field_invites"
    ADD CONSTRAINT "project_field_invites_token_hash_key" UNIQUE ("token_hash");

ALTER TABLE ONLY "public"."project_module_preferences"
    ADD CONSTRAINT "project_module_preferences_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_module_preferences"
    ADD CONSTRAINT "project_module_preferences_project_id_module_key_key" UNIQUE ("project_id", "module_key");

ALTER TABLE ONLY "public"."project_participants"
    ADD CONSTRAINT "project_participants_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_requirements"
    ADD CONSTRAINT "project_requirements_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_requirements"
    ADD CONSTRAINT "project_requirements_project_id_requirement_key_key" UNIQUE ("project_id", "requirement_key");

ALTER TABLE ONLY "public"."project_user_preferences"
    ADD CONSTRAINT "project_user_preferences_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."project_user_preferences"
    ADD CONSTRAINT "project_user_preferences_project_id_user_id_key" UNIQUE ("project_id", "user_id");

ALTER TABLE ONLY "public"."projects"
    ADD CONSTRAINT "projects_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."relationships"
    ADD CONSTRAINT "relationships_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."relationships"
    ADD CONSTRAINT "relationships_project_id_from_type_from_id_relationship_typ_key" UNIQUE ("project_id", "from_type", "from_id", "relationship_type", "to_type", "to_id");

ALTER TABLE ONLY "public"."vendor_documents"
    ADD CONSTRAINT "vendor_documents_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."vendor_invites"
    ADD CONSTRAINT "vendor_invites_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."vendor_profiles"
    ADD CONSTRAINT "vendor_profiles_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."vendor_project_assignments"
    ADD CONSTRAINT "vendor_project_assignments_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."vendor_project_assignments"
    ADD CONSTRAINT "vendor_project_assignments_project_id_vendor_id_key" UNIQUE ("project_id", "vendor_id");

ALTER TABLE ONLY "public"."vendor_requirement_templates"
    ADD CONSTRAINT "vendor_requirement_templates_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."vendor_requirements"
    ADD CONSTRAINT "vendor_requirements_pkey" PRIMARY KEY ("id");

ALTER TABLE ONLY "public"."vendor_requirements"
    ADD CONSTRAINT "vendor_requirements_template_id_field_key_key" UNIQUE ("template_id", "field_key");

ALTER TABLE ONLY "public"."vendor_responses"
    ADD CONSTRAINT "vendor_responses_invite_id_requirement_id_key" UNIQUE ("invite_id", "requirement_id");

ALTER TABLE ONLY "public"."vendor_responses"
    ADD CONSTRAINT "vendor_responses_pkey" PRIMARY KEY ("id");

CREATE INDEX "activity_dependencies_project_idx" ON "public"."activity_dependencies" USING "btree" ("project_id");

CREATE INDEX "change_orders_project_idx" ON "public"."change_orders" USING "btree" ("project_id", "created_at" DESC);

CREATE INDEX "clients_org_idx" ON "public"."clients" USING "btree" ("organization_id");

CREATE INDEX "daily_logs_project_idx" ON "public"."daily_logs" USING "btree" ("project_id", "log_date" DESC);

CREATE INDEX "idx_companies_organization_id" ON "public"."companies" USING "btree" ("organization_id");

CREATE INDEX "idx_consultation_audit_project_created" ON "public"."consultation_audit_log" USING "btree" ("project_id", "created_at" DESC);

CREATE INDEX "idx_consultation_email_rules_project" ON "public"."consultation_email_rules" USING "btree" ("project_id");

CREATE INDEX "idx_consultation_feedback_org_created" ON "public"."consultation_pilot_feedback" USING "btree" ("organization_id", "created_at" DESC);

CREATE INDEX "idx_cp_milestones_project_workstream" ON "public"."consultation_workstream_milestones" USING "btree" ("project_id", "workstream_key");

CREATE INDEX "idx_cp_milestones_scope_origin" ON "public"."consultation_workstream_milestones" USING "btree" ("project_id", "scope_origin");

CREATE INDEX "idx_evidence_created_by" ON "public"."evidence" USING "btree" ("created_by");

CREATE INDEX "idx_evidence_project_id" ON "public"."evidence" USING "btree" ("project_id");

CREATE INDEX "idx_extraction_candidates_job" ON "public"."extraction_candidates" USING "btree" ("job_id");

CREATE INDEX "idx_extraction_candidates_project_status" ON "public"."extraction_candidates" USING "btree" ("project_id", "status");

CREATE INDEX "idx_field_contributors_user" ON "public"."project_field_contributors" USING "btree" ("user_id");

CREATE INDEX "idx_field_invites_project" ON "public"."project_field_invites" USING "btree" ("project_id");

CREATE INDEX "idx_field_submissions_created_at" ON "public"."field_submissions" USING "btree" ("created_at" DESC);

CREATE INDEX "idx_field_submissions_project" ON "public"."field_submissions" USING "btree" ("project_id");

CREATE INDEX "idx_ingestion_jobs_project" ON "public"."ingestion_jobs" USING "btree" ("project_id");

CREATE INDEX "idx_ingestion_jobs_status" ON "public"."ingestion_jobs" USING "btree" ("status");

CREATE INDEX "idx_organization_members_user_id" ON "public"."organization_members" USING "btree" ("user_id");

CREATE INDEX "idx_organizations_created_by" ON "public"."organizations" USING "btree" ("created_by");

CREATE INDEX "idx_people_company_id" ON "public"."people" USING "btree" ("company_id");

CREATE INDEX "idx_people_organization_id" ON "public"."people" USING "btree" ("organization_id");

CREATE INDEX "idx_project_events_created_by" ON "public"."project_events" USING "btree" ("created_by");

CREATE INDEX "idx_project_events_project_id" ON "public"."project_events" USING "btree" ("project_id");

CREATE INDEX "idx_project_module_preferences_project" ON "public"."project_module_preferences" USING "btree" ("project_id");

CREATE INDEX "idx_project_participants_company_id" ON "public"."project_participants" USING "btree" ("company_id");

CREATE INDEX "idx_project_participants_person_id" ON "public"."project_participants" USING "btree" ("person_id");

CREATE INDEX "idx_project_participants_project_id" ON "public"."project_participants" USING "btree" ("project_id");

CREATE INDEX "idx_project_requirements_project" ON "public"."project_requirements" USING "btree" ("project_id");

CREATE INDEX "idx_project_user_preferences_project" ON "public"."project_user_preferences" USING "btree" ("project_id");

CREATE INDEX "idx_project_user_preferences_user" ON "public"."project_user_preferences" USING "btree" ("user_id");

CREATE INDEX "idx_projects_created_by" ON "public"."projects" USING "btree" ("created_by");

CREATE INDEX "idx_projects_organization_id" ON "public"."projects" USING "btree" ("organization_id");

CREATE INDEX "idx_relationships_project_id" ON "public"."relationships" USING "btree" ("project_id");

CREATE INDEX "idx_vendor_documents_invite" ON "public"."vendor_documents" USING "btree" ("invite_id");

CREATE INDEX "idx_vendor_invites_email" ON "public"."vendor_invites" USING "btree" ("lower"("invited_email"));

CREATE INDEX "idx_vendor_invites_project" ON "public"."vendor_invites" USING "btree" ("project_id");

CREATE INDEX "idx_vendor_invites_vendor" ON "public"."vendor_invites" USING "btree" ("vendor_id");

CREATE INDEX "idx_vendor_profiles_org" ON "public"."vendor_profiles" USING "btree" ("organization_id");

CREATE INDEX "idx_vendor_project_project" ON "public"."vendor_project_assignments" USING "btree" ("project_id");

CREATE INDEX "idx_vendor_project_vendor" ON "public"."vendor_project_assignments" USING "btree" ("vendor_id");

CREATE INDEX "idx_vendor_requirements_template" ON "public"."vendor_requirements" USING "btree" ("template_id");

CREATE INDEX "idx_vendor_responses_invite" ON "public"."vendor_responses" USING "btree" ("invite_id");

CREATE INDEX "idx_vendor_templates_org" ON "public"."vendor_requirement_templates" USING "btree" ("organization_id");

CREATE INDEX "idx_vendor_templates_project" ON "public"."vendor_requirement_templates" USING "btree" ("project_id");

CREATE INDEX "project_activities_project_idx" ON "public"."project_activities" USING "btree" ("project_id", "sort_order");

CREATE OR REPLACE TRIGGER "consultation_audit_consultation_email_rules" AFTER INSERT OR DELETE OR UPDATE ON "public"."consultation_email_rules" FOR EACH ROW EXECUTE FUNCTION "private"."capture_consultation_audit"();

CREATE OR REPLACE TRIGGER "consultation_audit_consultation_workstream_milestones" AFTER INSERT OR DELETE OR UPDATE ON "public"."consultation_workstream_milestones" FOR EACH ROW EXECUTE FUNCTION "private"."capture_consultation_audit"();

CREATE OR REPLACE TRIGGER "consultation_audit_evidence" AFTER INSERT OR DELETE OR UPDATE ON "public"."evidence" FOR EACH ROW EXECUTE FUNCTION "private"."capture_consultation_audit"();

CREATE OR REPLACE TRIGGER "consultation_audit_extraction_candidates" AFTER INSERT OR DELETE OR UPDATE ON "public"."extraction_candidates" FOR EACH ROW EXECUTE FUNCTION "private"."capture_consultation_audit"();

CREATE OR REPLACE TRIGGER "consultation_audit_project_events" AFTER INSERT OR DELETE OR UPDATE ON "public"."project_events" FOR EACH ROW EXECUTE FUNCTION "private"."capture_consultation_audit"();

CREATE OR REPLACE TRIGGER "consultation_audit_projects" AFTER INSERT OR DELETE OR UPDATE ON "public"."projects" FOR EACH ROW EXECUTE FUNCTION "private"."capture_consultation_audit"();

CREATE OR REPLACE TRIGGER "protect_project_access_identity" BEFORE INSERT OR UPDATE ON "public"."project_access_grants" FOR EACH ROW EXECUTE FUNCTION "private"."enforce_grant_identity"();

ALTER TABLE ONLY "public"."activity_dependencies"
    ADD CONSTRAINT "activity_dependencies_predecessor_id_fkey" FOREIGN KEY ("predecessor_id") REFERENCES "public"."project_activities"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."activity_dependencies"
    ADD CONSTRAINT "activity_dependencies_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."activity_dependencies"
    ADD CONSTRAINT "activity_dependencies_successor_id_fkey" FOREIGN KEY ("successor_id") REFERENCES "public"."project_activities"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."change_orders"
    ADD CONSTRAINT "change_orders_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."change_orders"
    ADD CONSTRAINT "change_orders_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."change_orders"
    ADD CONSTRAINT "change_orders_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."clients"
    ADD CONSTRAINT "clients_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."clients"
    ADD CONSTRAINT "clients_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."companies"
    ADD CONSTRAINT "companies_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."consultation_audit_log"
    ADD CONSTRAINT "consultation_audit_log_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."consultation_audit_log"
    ADD CONSTRAINT "consultation_audit_log_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."consultation_audit_log"
    ADD CONSTRAINT "consultation_audit_log_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."consultation_email_rules"
    ADD CONSTRAINT "consultation_email_rules_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."consultation_email_rules"
    ADD CONSTRAINT "consultation_email_rules_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."consultation_pilot_feedback"
    ADD CONSTRAINT "consultation_pilot_feedback_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."consultation_pilot_feedback"
    ADD CONSTRAINT "consultation_pilot_feedback_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."consultation_pilot_feedback"
    ADD CONSTRAINT "consultation_pilot_feedback_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."consultation_workstream_milestones"
    ADD CONSTRAINT "consultation_workstream_milestones_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."consultation_workstream_milestones"
    ADD CONSTRAINT "consultation_workstream_milestones_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."daily_logs"
    ADD CONSTRAINT "daily_logs_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."daily_logs"
    ADD CONSTRAINT "daily_logs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."evidence"
    ADD CONSTRAINT "evidence_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."evidence_links"
    ADD CONSTRAINT "evidence_links_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."evidence"
    ADD CONSTRAINT "evidence_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."extraction_candidates"
    ADD CONSTRAINT "extraction_candidates_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "public"."ingestion_jobs"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."extraction_candidates"
    ADD CONSTRAINT "extraction_candidates_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."extraction_candidates"
    ADD CONSTRAINT "extraction_candidates_reviewed_by_fkey" FOREIGN KEY ("reviewed_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."field_submissions"
    ADD CONSTRAINT "field_submissions_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."field_submissions"
    ADD CONSTRAINT "field_submissions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."field_submissions"
    ADD CONSTRAINT "field_submissions_submitted_by_fkey" FOREIGN KEY ("submitted_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."ingestion_jobs"
    ADD CONSTRAINT "ingestion_jobs_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."ingestion_jobs"
    ADD CONSTRAINT "ingestion_jobs_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."ingestion_jobs"
    ADD CONSTRAINT "ingestion_jobs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."organization_members"
    ADD CONSTRAINT "organization_members_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."organization_members"
    ADD CONSTRAINT "organization_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."organizations"
    ADD CONSTRAINT "organizations_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."people"
    ADD CONSTRAINT "people_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."people"
    ADD CONSTRAINT "people_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_access_grants"
    ADD CONSTRAINT "project_access_grants_assigned_by_fkey" FOREIGN KEY ("assigned_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."project_access_grants"
    ADD CONSTRAINT "project_access_grants_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_access_grants"
    ADD CONSTRAINT "project_access_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_activities"
    ADD CONSTRAINT "project_activities_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."project_activities"
    ADD CONSTRAINT "project_activities_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_events"
    ADD CONSTRAINT "project_events_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."project_events"
    ADD CONSTRAINT "project_events_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_field_contributors"
    ADD CONSTRAINT "project_field_contributors_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_field_contributors"
    ADD CONSTRAINT "project_field_contributors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_field_invites"
    ADD CONSTRAINT "project_field_invites_accepted_by_fkey" FOREIGN KEY ("accepted_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."project_field_invites"
    ADD CONSTRAINT "project_field_invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."project_field_invites"
    ADD CONSTRAINT "project_field_invites_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_module_preferences"
    ADD CONSTRAINT "project_module_preferences_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_participants"
    ADD CONSTRAINT "project_participants_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_participants"
    ADD CONSTRAINT "project_participants_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_participants"
    ADD CONSTRAINT "project_participants_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_requirements"
    ADD CONSTRAINT "project_requirements_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_user_preferences"
    ADD CONSTRAINT "project_user_preferences_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."project_user_preferences"
    ADD CONSTRAINT "project_user_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."projects"
    ADD CONSTRAINT "projects_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."projects"
    ADD CONSTRAINT "projects_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."projects"
    ADD CONSTRAINT "projects_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."relationships"
    ADD CONSTRAINT "relationships_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_documents"
    ADD CONSTRAINT "vendor_documents_invite_id_fkey" FOREIGN KEY ("invite_id") REFERENCES "public"."vendor_invites"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_documents"
    ADD CONSTRAINT "vendor_documents_requirement_id_fkey" FOREIGN KEY ("requirement_id") REFERENCES "public"."vendor_requirements"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."vendor_documents"
    ADD CONSTRAINT "vendor_documents_reviewed_by_fkey" FOREIGN KEY ("reviewed_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."vendor_invites"
    ADD CONSTRAINT "vendor_invites_invited_by_fkey" FOREIGN KEY ("invited_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."vendor_invites"
    ADD CONSTRAINT "vendor_invites_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_invites"
    ADD CONSTRAINT "vendor_invites_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "public"."vendor_requirement_templates"("id");

ALTER TABLE ONLY "public"."vendor_invites"
    ADD CONSTRAINT "vendor_invites_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendor_profiles"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_profiles"
    ADD CONSTRAINT "vendor_profiles_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE SET NULL;

ALTER TABLE ONLY "public"."vendor_profiles"
    ADD CONSTRAINT "vendor_profiles_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."vendor_profiles"
    ADD CONSTRAINT "vendor_profiles_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_project_assignments"
    ADD CONSTRAINT "vendor_project_assignments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_project_assignments"
    ADD CONSTRAINT "vendor_project_assignments_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendor_profiles"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_requirement_templates"
    ADD CONSTRAINT "vendor_requirement_templates_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."vendor_requirement_templates"
    ADD CONSTRAINT "vendor_requirement_templates_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_requirement_templates"
    ADD CONSTRAINT "vendor_requirement_templates_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_requirements"
    ADD CONSTRAINT "vendor_requirements_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "public"."vendor_requirement_templates"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_responses"
    ADD CONSTRAINT "vendor_responses_answered_by_fkey" FOREIGN KEY ("answered_by") REFERENCES "auth"."users"("id");

ALTER TABLE ONLY "public"."vendor_responses"
    ADD CONSTRAINT "vendor_responses_invite_id_fkey" FOREIGN KEY ("invite_id") REFERENCES "public"."vendor_invites"("id") ON DELETE CASCADE;

ALTER TABLE ONLY "public"."vendor_responses"
    ADD CONSTRAINT "vendor_responses_requirement_id_fkey" FOREIGN KEY ("requirement_id") REFERENCES "public"."vendor_requirements"("id") ON DELETE CASCADE;

ALTER TABLE "public"."activity_dependencies" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "admins manage field contributors" ON "public"."project_field_contributors" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_access'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_access'::"text"));

CREATE POLICY "admins manage field invites" ON "public"."project_field_invites" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_access'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_access'::"text"));

CREATE POLICY "authorized manage candidate records" ON "public"."extraction_candidates" TO "authenticated" USING (("private"."can_project"("project_id", 'upload_documents'::"text") AND ((NOT (EXISTS ( SELECT 1
   FROM ("public"."ingestion_jobs" "j"
     JOIN "public"."field_submissions" "fs" ON (("fs"."evidence_id" = "j"."evidence_id")))
  WHERE (("j"."id" = "extraction_candidates"."job_id") AND ("fs"."submission_type" = ANY (ARRAY['incident'::"text", 'safety'::"text", 'work_injury'::"text"])))))) OR "private"."can_project"("project_id", 'view_safety'::"text")))) WITH CHECK ("private"."can_project"("project_id", 'upload_documents'::"text"));

CREATE POLICY "authorized manage evidence connections" ON "public"."evidence_links" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."evidence" "e"
  WHERE (("e"."id" = "evidence_links"."evidence_id") AND "private"."can_project"("e"."project_id", 'upload_documents'::"text"))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."evidence" "e"
  WHERE (("e"."id" = "evidence_links"."evidence_id") AND "private"."can_project"("e"."project_id", 'upload_documents'::"text")))));

CREATE POLICY "authorized manage ingestions" ON "public"."ingestion_jobs" TO "authenticated" USING (("private"."can_project"("project_id", 'upload_documents'::"text") AND ((NOT (EXISTS ( SELECT 1
   FROM "public"."field_submissions" "fs"
  WHERE (("fs"."evidence_id" = "ingestion_jobs"."evidence_id") AND ("fs"."submission_type" = ANY (ARRAY['incident'::"text", 'safety'::"text", 'work_injury'::"text"])))))) OR "private"."can_project"("project_id", 'view_safety'::"text")))) WITH CHECK ("private"."can_project"("project_id", 'upload_documents'::"text"));

CREATE POLICY "authorized manage project modules" ON "public"."project_module_preferences" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_project'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_project'::"text"));

CREATE POLICY "authorized manage project relationships" ON "public"."relationships" TO "authenticated" USING ("private"."can_project"("project_id", 'edit_timeline'::"text")) WITH CHECK ("private"."can_project"("project_id", 'edit_timeline'::"text"));

CREATE POLICY "authorized manage project requirements" ON "public"."project_requirements" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_project'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_project'::"text"));

CREATE POLICY "authorized managers read vendor assignments" ON "public"."vendor_project_assignments" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized managers read vendor documents" ON "public"."vendor_documents" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "v"
  WHERE (("v"."id" = "vendor_documents"."invite_id") AND "private"."can_project"("v"."project_id", 'manage_vendors'::"text")))));

CREATE POLICY "authorized managers read vendor invites" ON "public"."vendor_invites" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized managers read vendor requirements" ON "public"."vendor_requirements" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_requirement_templates" "t"
  WHERE (("t"."id" = "vendor_requirements"."template_id") AND "private"."can_organization"("t"."organization_id", 'manage_vendors'::"text")))));

CREATE POLICY "authorized managers read vendor responses" ON "public"."vendor_responses" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "v"
  WHERE (("v"."id" = "vendor_responses"."invite_id") AND "private"."can_project"("v"."project_id", 'manage_vendors'::"text")))));

CREATE POLICY "authorized managers read vendor templates" ON "public"."vendor_requirement_templates" FOR SELECT TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized managers read vendors" ON "public"."vendor_profiles" FOR SELECT TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized managers write vendor assignments" ON "public"."vendor_project_assignments" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_vendors'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized managers write vendor documents" ON "public"."vendor_documents" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "v"
  WHERE (("v"."id" = "vendor_documents"."invite_id") AND "private"."can_project"("v"."project_id", 'manage_vendors'::"text"))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "v"
  WHERE (("v"."id" = "vendor_documents"."invite_id") AND "private"."can_project"("v"."project_id", 'manage_vendors'::"text")))));

CREATE POLICY "authorized managers write vendor invites" ON "public"."vendor_invites" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_vendors'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized managers write vendor requirements" ON "public"."vendor_requirements" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_requirement_templates" "t"
  WHERE (("t"."id" = "vendor_requirements"."template_id") AND "private"."can_organization"("t"."organization_id", 'manage_vendors'::"text"))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."vendor_requirement_templates" "t"
  WHERE (("t"."id" = "vendor_requirements"."template_id") AND "private"."can_organization"("t"."organization_id", 'manage_vendors'::"text")))));

CREATE POLICY "authorized managers write vendor responses" ON "public"."vendor_responses" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "v"
  WHERE (("v"."id" = "vendor_responses"."invite_id") AND "private"."can_project"("v"."project_id", 'manage_vendors'::"text"))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "v"
  WHERE (("v"."id" = "vendor_responses"."invite_id") AND "private"."can_project"("v"."project_id", 'manage_vendors'::"text")))));

CREATE POLICY "authorized managers write vendor templates" ON "public"."vendor_requirement_templates" TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_vendors'::"text")) WITH CHECK ("private"."can_organization"("organization_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized managers write vendors" ON "public"."vendor_profiles" TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_vendors'::"text")) WITH CHECK ("private"."can_organization"("organization_id", 'manage_vendors'::"text"));

CREATE POLICY "authorized participants modify" ON "public"."project_participants" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_people'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_people'::"text"));

CREATE POLICY "authorized participants read" ON "public"."project_participants" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'view_people'::"text"));

CREATE POLICY "authorized people managers add companies" ON "public"."companies" FOR INSERT TO "authenticated" WITH CHECK ("private"."can_organization"("organization_id", 'manage_people'::"text"));

CREATE POLICY "authorized people managers add contacts" ON "public"."people" FOR INSERT TO "authenticated" WITH CHECK ("private"."can_organization"("organization_id", 'manage_people'::"text"));

CREATE POLICY "authorized people managers delete companies" ON "public"."companies" FOR DELETE TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_people'::"text"));

CREATE POLICY "authorized people managers delete contacts" ON "public"."people" FOR DELETE TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_people'::"text"));

CREATE POLICY "authorized people managers update companies" ON "public"."companies" FOR UPDATE TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_people'::"text")) WITH CHECK ("private"."can_organization"("organization_id", 'manage_people'::"text"));

CREATE POLICY "authorized people managers update contacts" ON "public"."people" FOR UPDATE TO "authenticated" USING ("private"."can_organization"("organization_id", 'manage_people'::"text")) WITH CHECK ("private"."can_organization"("organization_id", 'manage_people'::"text"));

CREATE POLICY "authorized people viewers read companies" ON "public"."companies" FOR SELECT TO "authenticated" USING ("private"."can_organization"("organization_id", 'view_people'::"text"));

CREATE POLICY "authorized people viewers read contacts" ON "public"."people" FOR SELECT TO "authenticated" USING ("private"."can_organization"("organization_id", 'view_people'::"text"));

CREATE POLICY "authorized read evidence connections" ON "public"."evidence_links" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."evidence" "e"
  WHERE (("e"."id" = "evidence_links"."evidence_id") AND "private"."can_project"("e"."project_id", 'view_documents'::"text")))));

CREATE POLICY "authorized read project modules" ON "public"."project_module_preferences" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'view_project'::"text"));

CREATE POLICY "authorized read project relationships" ON "public"."relationships" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'view_timeline'::"text"));

CREATE POLICY "authorized read project requirements" ON "public"."project_requirements" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'view_project'::"text"));

CREATE POLICY "authorized view candidate records" ON "public"."extraction_candidates" FOR SELECT TO "authenticated" USING ((("private"."can_project"("project_id", 'view_field'::"text") OR "private"."can_project"("project_id", 'view_documents'::"text")) AND ((NOT (EXISTS ( SELECT 1
   FROM ("public"."ingestion_jobs" "j"
     JOIN "public"."field_submissions" "fs" ON (("fs"."evidence_id" = "j"."evidence_id")))
  WHERE (("j"."id" = "extraction_candidates"."job_id") AND ("fs"."submission_type" = ANY (ARRAY['incident'::"text", 'safety'::"text", 'work_injury'::"text"])))))) OR "private"."can_project"("project_id", 'view_safety'::"text"))));

CREATE POLICY "authorized view ingestions" ON "public"."ingestion_jobs" FOR SELECT TO "authenticated" USING ((("private"."can_project"("project_id", 'view_field'::"text") OR "private"."can_project"("project_id", 'view_documents'::"text")) AND ((NOT (EXISTS ( SELECT 1
   FROM "public"."field_submissions" "fs"
  WHERE (("fs"."evidence_id" = "ingestion_jobs"."evidence_id") AND ("fs"."submission_type" = ANY (ARRAY['incident'::"text", 'safety'::"text", 'work_injury'::"text"])))))) OR "private"."can_project"("project_id", 'view_safety'::"text"))));

ALTER TABLE "public"."change_orders" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."clients" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."companies" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."consultation_audit_log" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."consultation_email_rules" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."consultation_pilot_feedback" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."consultation_workstream_milestones" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "creator bootstraps owner membership" ON "public"."organization_members" FOR INSERT TO "authenticated" WITH CHECK ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ("role" = 'owner'::"text") AND "private"."is_org_creator"("organization_id")));

ALTER TABLE "public"."daily_logs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."evidence" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."evidence_links" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."extraction_candidates" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "field contributors create candidates from own jobs" ON "public"."extraction_candidates" FOR INSERT TO "authenticated" WITH CHECK (("private"."is_field_contributor"("project_id") AND (EXISTS ( SELECT 1
   FROM "public"."ingestion_jobs" "j"
  WHERE (("j"."id" = "extraction_candidates"."job_id") AND ("j"."project_id" = "extraction_candidates"."project_id") AND ("j"."created_by" = ( SELECT "auth"."uid"() AS "uid")))))));

CREATE POLICY "field contributors create evidence" ON "public"."evidence" FOR INSERT TO "authenticated" WITH CHECK ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

CREATE POLICY "field contributors create own ingestion jobs" ON "public"."ingestion_jobs" FOR INSERT TO "authenticated" WITH CHECK ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

CREATE POLICY "field contributors insert own submissions" ON "public"."field_submissions" FOR INSERT TO "authenticated" WITH CHECK ((("submitted_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

CREATE POLICY "field contributors read assigned project" ON "public"."projects" FOR SELECT TO "authenticated" USING ("private"."is_field_contributor"("id"));

CREATE POLICY "field contributors read candidates from own jobs" ON "public"."extraction_candidates" FOR SELECT TO "authenticated" USING (("private"."is_field_contributor"("project_id") AND (EXISTS ( SELECT 1
   FROM "public"."ingestion_jobs" "j"
  WHERE (("j"."id" = "extraction_candidates"."job_id") AND ("j"."project_id" = "extraction_candidates"."project_id") AND ("j"."created_by" = ( SELECT "auth"."uid"() AS "uid")))))));

CREATE POLICY "field contributors read own access" ON "public"."project_field_contributors" FOR SELECT TO "authenticated" USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));

CREATE POLICY "field contributors read own evidence" ON "public"."evidence" FOR SELECT TO "authenticated" USING ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

CREATE POLICY "field contributors read own ingestion jobs" ON "public"."ingestion_jobs" FOR SELECT TO "authenticated" USING ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

CREATE POLICY "field contributors read own submissions" ON "public"."field_submissions" FOR SELECT TO "authenticated" USING ((("submitted_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

CREATE POLICY "field contributors update own ingestion jobs" ON "public"."ingestion_jobs" FOR UPDATE TO "authenticated" USING ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id"))) WITH CHECK ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

CREATE POLICY "field contributors update own submissions" ON "public"."field_submissions" FOR UPDATE TO "authenticated" USING ((("submitted_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id"))) WITH CHECK ((("submitted_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_field_contributor"("project_id")));

ALTER TABLE "public"."field_submissions" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."ingestion_jobs" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "invited vendor reads assigned requirements" ON "public"."vendor_requirements" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."template_id" = "vendor_requirements"."template_id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text")))))));

CREATE POLICY "invited vendor reads assigned template" ON "public"."vendor_requirement_templates" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."template_id" = "i"."id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text")))))));

CREATE POLICY "invited vendor reads own invite" ON "public"."vendor_invites" FOR SELECT TO "authenticated" USING (("lower"("invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text"))));

CREATE POLICY "invited vendor reads vendor profile" ON "public"."vendor_profiles" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."vendor_id" = "i"."id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text")))))));

CREATE POLICY "invited vendor updates own invite" ON "public"."vendor_invites" FOR UPDATE TO "authenticated" USING (("lower"("invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text")))) WITH CHECK (("lower"("invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text"))));

CREATE POLICY "invited vendor updates vendor profile" ON "public"."vendor_profiles" FOR UPDATE TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."vendor_id" = "i"."id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text"))))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."vendor_id" = "i"."id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text")))))));

CREATE POLICY "managers create access grants" ON "public"."project_access_grants" FOR INSERT TO "authenticated" WITH CHECK ("private"."can_assign_project_access"("project_id", "user_id", "role"));

CREATE POLICY "managers delete access grants" ON "public"."project_access_grants" FOR DELETE TO "authenticated" USING ("private"."can_assign_project_access"("project_id", "user_id", "role"));

CREATE POLICY "managers update access grants" ON "public"."project_access_grants" FOR UPDATE TO "authenticated" USING ("private"."can_assign_project_access"("project_id", "user_id", "role")) WITH CHECK ("private"."can_assign_project_access"("project_id", "user_id", "role"));

CREATE POLICY "members manage clients" ON "public"."clients" TO "authenticated" USING ("private"."is_org_member"("organization_id")) WITH CHECK ("private"."is_org_member"("organization_id"));

CREATE POLICY "members manage consultation email rules" ON "public"."consultation_email_rules" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."id" = "consultation_email_rules"."project_id") AND "private"."is_org_member"("p"."organization_id"))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."id" = "consultation_email_rules"."project_id") AND "private"."is_org_member"("p"."organization_id")))));

CREATE POLICY "members manage consultation milestones" ON "public"."consultation_workstream_milestones" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."id" = "consultation_workstream_milestones"."project_id") AND "private"."is_org_member"("p"."organization_id"))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."id" = "consultation_workstream_milestones"."project_id") AND "private"."is_org_member"("p"."organization_id")))));

CREATE POLICY "members read consultation audit log" ON "public"."consultation_audit_log" FOR SELECT TO "authenticated" USING ("private"."is_org_member"("organization_id"));

CREATE POLICY "members read consultation feedback" ON "public"."consultation_pilot_feedback" FOR SELECT TO "authenticated" USING ("private"."is_org_member"("organization_id"));

CREATE POLICY "members read organizations" ON "public"."organizations" FOR SELECT TO "authenticated" USING ("private"."is_org_member"("id"));

CREATE POLICY "members submit consultation feedback" ON "public"."consultation_pilot_feedback" FOR INSERT TO "authenticated" WITH CHECK ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."is_org_member"("organization_id") AND (("project_id" IS NULL) OR (EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."id" = "consultation_pilot_feedback"."project_id") AND ("p"."organization_id" = "consultation_pilot_feedback"."organization_id")))))));

ALTER TABLE "public"."organization_members" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."organizations" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."people" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "project access administrators read org members" ON "public"."organization_members" FOR SELECT TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."organization_id" = "organization_members"."organization_id") AND "private"."can_project"("p"."id", 'manage_access'::"text")))));

CREATE POLICY "project admins create projects" ON "public"."projects" FOR INSERT TO "authenticated" WITH CHECK ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND (EXISTS ( SELECT 1
   FROM "public"."organization_members" "om"
  WHERE (("om"."organization_id" = "projects"."organization_id") AND ("om"."user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ("om"."role" = ANY (ARRAY['owner'::"text", 'admin'::"text"])))))));

ALTER TABLE "public"."project_access_grants" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_activities" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_events" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_field_contributors" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_field_invites" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_module_preferences" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_participants" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_requirements" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."project_user_preferences" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."projects" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "read relevant access grants" ON "public"."project_access_grants" FOR SELECT TO "authenticated" USING ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) OR "private"."can_project"("project_id", 'manage_access'::"text")));

ALTER TABLE "public"."relationships" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "roles add evidence" ON "public"."evidence" FOR INSERT TO "authenticated" WITH CHECK ((("created_by" = ( SELECT "auth"."uid"() AS "uid")) AND ("private"."can_project"("project_id", 'upload_documents'::"text") OR "private"."can_project"("project_id", 'submit_field'::"text"))));

CREATE POLICY "roles delete evidence" ON "public"."evidence" FOR DELETE TO "authenticated" USING ("private"."can_project"("project_id", 'upload_documents'::"text"));

CREATE POLICY "roles delete timeline events" ON "public"."project_events" FOR DELETE TO "authenticated" USING (("private"."can_project"("project_id", 'edit_timeline'::"text") AND (("event_type" !~* '(injur|safety|accident|incident)'::"text") OR "private"."can_project"("project_id", 'view_safety'::"text"))));

CREATE POLICY "roles insert field submissions" ON "public"."field_submissions" FOR INSERT TO "authenticated" WITH CHECK ((("submitted_by" = ( SELECT "auth"."uid"() AS "uid")) AND "private"."can_project"("project_id", 'submit_field'::"text")));

CREATE POLICY "roles insert timeline events" ON "public"."project_events" FOR INSERT TO "authenticated" WITH CHECK (("private"."can_project"("project_id", 'edit_timeline'::"text") AND (("event_type" !~* '(injur|safety|accident|incident)'::"text") OR "private"."can_project"("project_id", 'view_safety'::"text"))));

CREATE POLICY "roles manage activity dependencies" ON "public"."activity_dependencies" TO "authenticated" USING ("private"."can_project"("project_id", 'edit_timeline'::"text")) WITH CHECK (("private"."can_project"("project_id", 'edit_timeline'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."project_activities" "a"
  WHERE (("a"."id" = "activity_dependencies"."predecessor_id") AND ("a"."project_id" = "activity_dependencies"."project_id")))) AND (EXISTS ( SELECT 1
   FROM "public"."project_activities" "a"
  WHERE (("a"."id" = "activity_dependencies"."successor_id") AND ("a"."project_id" = "activity_dependencies"."project_id"))))));

CREATE POLICY "roles manage change orders" ON "public"."change_orders" TO "authenticated" USING ("private"."can_project"("project_id", 'manage_project'::"text")) WITH CHECK ("private"."can_project"("project_id", 'manage_project'::"text"));

CREATE POLICY "roles manage daily logs" ON "public"."daily_logs" TO "authenticated" USING ("private"."can_project"("project_id", 'view_field'::"text")) WITH CHECK ("private"."can_project"("project_id", 'view_field'::"text"));

CREATE POLICY "roles manage project activities" ON "public"."project_activities" TO "authenticated" USING ("private"."can_project"("project_id", 'edit_timeline'::"text")) WITH CHECK ("private"."can_project"("project_id", 'edit_timeline'::"text"));

CREATE POLICY "roles read activity dependencies" ON "public"."activity_dependencies" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'view_timeline'::"text"));

CREATE POLICY "roles read change orders" ON "public"."change_orders" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'view_costs'::"text"));

CREATE POLICY "roles read evidence" ON "public"."evidence" FOR SELECT TO "authenticated" USING (("private"."can_project"("project_id", 'view_documents'::"text") AND ((NOT (("evidence_type" ~* '(safety|injur|incident)'::"text") OR (COALESCE(("metadata" ->> 'capture_type'::"text"), ''::"text") ~* '(safety|injur|incident)'::"text"))) OR "private"."can_project"("project_id", 'view_safety'::"text"))));

CREATE POLICY "roles read field submissions" ON "public"."field_submissions" FOR SELECT TO "authenticated" USING (("private"."can_project"("project_id", 'view_field'::"text") AND (("submission_type" <> ALL (ARRAY['incident'::"text", 'safety'::"text", 'work_injury'::"text"])) OR "private"."can_project"("project_id", 'view_safety'::"text"))));

CREATE POLICY "roles read project activities" ON "public"."project_activities" FOR SELECT TO "authenticated" USING ("private"."can_project"("project_id", 'view_timeline'::"text"));

CREATE POLICY "roles read projects" ON "public"."projects" FOR SELECT TO "authenticated" USING ("private"."can_project"("id", 'view_project'::"text"));

CREATE POLICY "roles read timeline events" ON "public"."project_events" FOR SELECT TO "authenticated" USING (("private"."can_project"("project_id", 'view_timeline'::"text") AND (("event_type" !~* '(injur|safety|accident|incident)'::"text") OR "private"."can_project"("project_id", 'view_safety'::"text"))));

CREATE POLICY "roles update evidence" ON "public"."evidence" FOR UPDATE TO "authenticated" USING ("private"."can_project"("project_id", 'upload_documents'::"text")) WITH CHECK ("private"."can_project"("project_id", 'upload_documents'::"text"));

CREATE POLICY "roles update field submissions" ON "public"."field_submissions" FOR UPDATE TO "authenticated" USING ("private"."can_project"("project_id", 'view_field'::"text")) WITH CHECK ("private"."can_project"("project_id", 'view_field'::"text"));

CREATE POLICY "roles update projects" ON "public"."projects" FOR UPDATE TO "authenticated" USING ("private"."can_project"("id", 'manage_project'::"text")) WITH CHECK ("private"."can_project"("id", 'manage_project'::"text"));

CREATE POLICY "roles update timeline events" ON "public"."project_events" FOR UPDATE TO "authenticated" USING (("private"."can_project"("project_id", 'edit_timeline'::"text") AND (("event_type" !~* '(injur|safety|accident|incident)'::"text") OR "private"."can_project"("project_id", 'view_safety'::"text")))) WITH CHECK (("private"."can_project"("project_id", 'edit_timeline'::"text") AND (("event_type" !~* '(injur|safety|accident|incident)'::"text") OR "private"."can_project"("project_id", 'view_safety'::"text"))));

CREATE POLICY "users create organizations" ON "public"."organizations" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "created_by"));

CREATE POLICY "users manage own project preferences" ON "public"."project_user_preferences" TO "authenticated" USING ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) AND (EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."id" = "project_user_preferences"."project_id") AND "private"."is_org_member"("p"."organization_id")))))) WITH CHECK ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) AND (EXISTS ( SELECT 1
   FROM "public"."projects" "p"
  WHERE (("p"."id" = "project_user_preferences"."project_id") AND "private"."is_org_member"("p"."organization_id"))))));

CREATE POLICY "users read own memberships" ON "public"."organization_members" FOR SELECT TO "authenticated" USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));

CREATE POLICY "vendor manages own documents" ON "public"."vendor_documents" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."id" = "vendor_documents"."invite_id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text"))))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."id" = "vendor_documents"."invite_id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text")))))));

CREATE POLICY "vendor manages own responses" ON "public"."vendor_responses" TO "authenticated" USING ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."id" = "vendor_responses"."invite_id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text"))))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "i"
  WHERE (("i"."id" = "vendor_responses"."invite_id") AND ("lower"("i"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text")))))));

ALTER TABLE "public"."vendor_documents" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."vendor_invites" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."vendor_profiles" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."vendor_project_assignments" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."vendor_requirement_templates" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."vendor_requirements" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "public"."vendor_responses" ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA "private" TO "authenticated";

GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";

REVOKE ALL ON FUNCTION "private"."accept_field_invite_impl"("invite_token" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."accept_field_invite_impl"("invite_token" "text") TO "authenticated";

GRANT ALL ON FUNCTION "private"."can_assign_project_access"("target_project" "uuid", "target_user" "uuid", "new_role" "text") TO "authenticated";

REVOKE ALL ON FUNCTION "private"."can_organization"("org_id" "uuid", "capability" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."can_organization"("org_id" "uuid", "capability" "text") TO "authenticated";

GRANT ALL ON FUNCTION "private"."can_project"("target_project" "uuid", "capability" "text") TO "authenticated";

REVOKE ALL ON FUNCTION "private"."capture_consultation_audit"() FROM PUBLIC;

REVOKE ALL ON FUNCTION "private"."is_field_contributor"("target_project" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."is_field_contributor"("target_project" "uuid") TO "authenticated";

REVOKE ALL ON FUNCTION "private"."is_org_creator"("org_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."is_org_creator"("org_id" "uuid") TO "authenticated";

REVOKE ALL ON FUNCTION "private"."is_org_member"("org_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."is_org_member"("org_id" "uuid") TO "authenticated";

REVOKE ALL ON FUNCTION "private"."project_access_directory_impl"("target_project" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."project_access_directory_impl"("target_project" "uuid") TO "authenticated";

REVOKE ALL ON FUNCTION "private"."project_role"("target_project" "uuid", "target_user" "uuid") FROM PUBLIC;

REVOKE ALL ON FUNCTION "public"."accept_field_invite"("invite_token" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."accept_field_invite"("invite_token" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."accept_field_invite"("invite_token" "text") TO "service_role";

GRANT ALL ON FUNCTION "public"."next_change_order_number"("p_project_id" "uuid") TO "anon";
GRANT ALL ON FUNCTION "public"."next_change_order_number"("p_project_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."next_change_order_number"("p_project_id" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."project_access_directory"("target_project" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."project_access_directory"("target_project" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."project_access_directory"("target_project" "uuid") TO "service_role";

REVOKE ALL ON FUNCTION "public"."project_permission_summary"("target_project" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."project_permission_summary"("target_project" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."project_permission_summary"("target_project" "uuid") TO "service_role";

GRANT ALL ON TABLE "public"."activity_dependencies" TO "anon";
GRANT ALL ON TABLE "public"."activity_dependencies" TO "authenticated";
GRANT ALL ON TABLE "public"."activity_dependencies" TO "service_role";

GRANT ALL ON TABLE "public"."change_orders" TO "anon";
GRANT ALL ON TABLE "public"."change_orders" TO "authenticated";
GRANT ALL ON TABLE "public"."change_orders" TO "service_role";

GRANT ALL ON TABLE "public"."clients" TO "anon";
GRANT ALL ON TABLE "public"."clients" TO "authenticated";
GRANT ALL ON TABLE "public"."clients" TO "service_role";

GRANT ALL ON TABLE "public"."companies" TO "anon";
GRANT ALL ON TABLE "public"."companies" TO "authenticated";
GRANT ALL ON TABLE "public"."companies" TO "service_role";

GRANT ALL ON TABLE "public"."consultation_audit_log" TO "authenticated";
GRANT ALL ON TABLE "public"."consultation_audit_log" TO "service_role";

GRANT ALL ON TABLE "public"."consultation_email_rules" TO "authenticated";
GRANT ALL ON TABLE "public"."consultation_email_rules" TO "service_role";

GRANT ALL ON TABLE "public"."consultation_pilot_feedback" TO "authenticated";
GRANT ALL ON TABLE "public"."consultation_pilot_feedback" TO "service_role";

GRANT ALL ON TABLE "public"."consultation_workstream_milestones" TO "authenticated";
GRANT ALL ON TABLE "public"."consultation_workstream_milestones" TO "service_role";

GRANT ALL ON TABLE "public"."daily_logs" TO "anon";
GRANT ALL ON TABLE "public"."daily_logs" TO "authenticated";
GRANT ALL ON TABLE "public"."daily_logs" TO "service_role";

GRANT ALL ON TABLE "public"."evidence" TO "anon";
GRANT ALL ON TABLE "public"."evidence" TO "authenticated";
GRANT ALL ON TABLE "public"."evidence" TO "service_role";

GRANT ALL ON TABLE "public"."evidence_links" TO "anon";
GRANT ALL ON TABLE "public"."evidence_links" TO "authenticated";
GRANT ALL ON TABLE "public"."evidence_links" TO "service_role";

GRANT ALL ON TABLE "public"."extraction_candidates" TO "anon";
GRANT ALL ON TABLE "public"."extraction_candidates" TO "authenticated";
GRANT ALL ON TABLE "public"."extraction_candidates" TO "service_role";

GRANT ALL ON TABLE "public"."field_submissions" TO "anon";
GRANT ALL ON TABLE "public"."field_submissions" TO "authenticated";
GRANT ALL ON TABLE "public"."field_submissions" TO "service_role";

GRANT ALL ON TABLE "public"."ingestion_jobs" TO "anon";
GRANT ALL ON TABLE "public"."ingestion_jobs" TO "authenticated";
GRANT ALL ON TABLE "public"."ingestion_jobs" TO "service_role";

GRANT ALL ON TABLE "public"."organization_members" TO "anon";
GRANT ALL ON TABLE "public"."organization_members" TO "authenticated";
GRANT ALL ON TABLE "public"."organization_members" TO "service_role";

GRANT ALL ON TABLE "public"."organizations" TO "anon";
GRANT ALL ON TABLE "public"."organizations" TO "authenticated";
GRANT ALL ON TABLE "public"."organizations" TO "service_role";

GRANT ALL ON TABLE "public"."people" TO "anon";
GRANT ALL ON TABLE "public"."people" TO "authenticated";
GRANT ALL ON TABLE "public"."people" TO "service_role";

GRANT ALL ON TABLE "public"."project_access_grants" TO "anon";
GRANT ALL ON TABLE "public"."project_access_grants" TO "authenticated";
GRANT ALL ON TABLE "public"."project_access_grants" TO "service_role";

GRANT ALL ON TABLE "public"."project_activities" TO "anon";
GRANT ALL ON TABLE "public"."project_activities" TO "authenticated";
GRANT ALL ON TABLE "public"."project_activities" TO "service_role";

GRANT ALL ON TABLE "public"."project_events" TO "anon";
GRANT ALL ON TABLE "public"."project_events" TO "authenticated";
GRANT ALL ON TABLE "public"."project_events" TO "service_role";

GRANT ALL ON TABLE "public"."project_field_contributors" TO "anon";
GRANT ALL ON TABLE "public"."project_field_contributors" TO "authenticated";
GRANT ALL ON TABLE "public"."project_field_contributors" TO "service_role";

GRANT ALL ON TABLE "public"."project_field_invites" TO "anon";
GRANT ALL ON TABLE "public"."project_field_invites" TO "authenticated";
GRANT ALL ON TABLE "public"."project_field_invites" TO "service_role";

GRANT ALL ON TABLE "public"."project_module_preferences" TO "anon";
GRANT ALL ON TABLE "public"."project_module_preferences" TO "authenticated";
GRANT ALL ON TABLE "public"."project_module_preferences" TO "service_role";

GRANT ALL ON TABLE "public"."project_participants" TO "anon";
GRANT ALL ON TABLE "public"."project_participants" TO "authenticated";
GRANT ALL ON TABLE "public"."project_participants" TO "service_role";

GRANT ALL ON TABLE "public"."project_requirements" TO "anon";
GRANT ALL ON TABLE "public"."project_requirements" TO "authenticated";
GRANT ALL ON TABLE "public"."project_requirements" TO "service_role";

GRANT ALL ON TABLE "public"."project_user_preferences" TO "anon";
GRANT ALL ON TABLE "public"."project_user_preferences" TO "authenticated";
GRANT ALL ON TABLE "public"."project_user_preferences" TO "service_role";

GRANT ALL ON TABLE "public"."projects" TO "anon";
GRANT ALL ON TABLE "public"."projects" TO "authenticated";
GRANT ALL ON TABLE "public"."projects" TO "service_role";

GRANT ALL ON TABLE "public"."relationships" TO "anon";
GRANT ALL ON TABLE "public"."relationships" TO "authenticated";
GRANT ALL ON TABLE "public"."relationships" TO "service_role";

GRANT ALL ON TABLE "public"."vendor_documents" TO "anon";
GRANT ALL ON TABLE "public"."vendor_documents" TO "authenticated";
GRANT ALL ON TABLE "public"."vendor_documents" TO "service_role";

GRANT ALL ON TABLE "public"."vendor_invites" TO "anon";
GRANT ALL ON TABLE "public"."vendor_invites" TO "authenticated";
GRANT ALL ON TABLE "public"."vendor_invites" TO "service_role";

GRANT ALL ON TABLE "public"."vendor_profiles" TO "anon";
GRANT ALL ON TABLE "public"."vendor_profiles" TO "authenticated";
GRANT ALL ON TABLE "public"."vendor_profiles" TO "service_role";

GRANT ALL ON TABLE "public"."vendor_project_assignments" TO "anon";
GRANT ALL ON TABLE "public"."vendor_project_assignments" TO "authenticated";
GRANT ALL ON TABLE "public"."vendor_project_assignments" TO "service_role";

GRANT ALL ON TABLE "public"."vendor_requirement_templates" TO "anon";
GRANT ALL ON TABLE "public"."vendor_requirement_templates" TO "authenticated";
GRANT ALL ON TABLE "public"."vendor_requirement_templates" TO "service_role";

GRANT ALL ON TABLE "public"."vendor_requirements" TO "anon";
GRANT ALL ON TABLE "public"."vendor_requirements" TO "authenticated";
GRANT ALL ON TABLE "public"."vendor_requirements" TO "service_role";

GRANT ALL ON TABLE "public"."vendor_responses" TO "anon";
GRANT ALL ON TABLE "public"."vendor_responses" TO "authenticated";
GRANT ALL ON TABLE "public"."vendor_responses" TO "service_role";

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";

-- Put back the session settings the dump changed, so a later migration in the same session starts clean.
RESET search_path;
RESET check_function_bodies;
RESET row_security;

-- Signed-out visitors (anon) have no access to these on live. A new Supabase project grants anon access to
-- everything in public by default, and a dump doesn't record the absence of a grant, so it is taken away here.
revoke all on table public.consultation_audit_log, public.consultation_email_rules,
  public.consultation_pilot_feedback, public.consultation_workstream_milestones from anon;
revoke all on function public.accept_field_invite(text), public.project_access_directory(uuid),
  public.project_permission_summary(uuid) from anon;

-- ====================================================================================================
-- Storage buckets (all private) and their policies
-- ====================================================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('field-capture', 'field-capture', false, 52428800, '{image/jpeg,image/png,image/webp,application/pdf,audio/webm,audio/mp4,audio/mpeg,audio/wav,video/mp4,video/webm}'::text[]),
  ('project-assets', 'project-assets', false, 10485760, '{image/jpeg,image/png,image/webp}'::text[]),
  ('project-evidence', 'project-evidence', false, 26214400, '{application/json,application/msword,application/pdf,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.wordprocessingml.document,audio/aac,audio/flac,audio/mp4,audio/mpeg,audio/ogg,audio/wav,audio/webm,audio/x-wav,image/jpeg,image/png,message/rfc822,text/csv,text/plain}'::text[]),
  ('vendor-compliance', 'vendor-compliance', false, 10485760, '{application/pdf,image/jpeg,image/png}'::text[])
on conflict (id) do nothing;

CREATE POLICY "authorized read linked evidence files" ON "storage"."objects" FOR SELECT TO "authenticated" USING ((("bucket_id" = 'project-evidence'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."evidence" "e"
  WHERE (("e"."storage_path" = "objects"."name") AND (("storage"."foldername"("objects"."name"))[1] = ("e"."project_id")::"text") AND "private"."can_project"("e"."project_id", 'view_documents'::"text") AND ((NOT (("e"."evidence_type" ~* '(safety|injur|incident)'::"text") OR (COALESCE(("e"."metadata" ->> 'capture_type'::"text"), ''::"text") ~* '(safety|injur|incident)'::"text"))) OR "private"."can_project"("e"."project_id", 'view_safety'::"text")))))));

CREATE POLICY "authorized read linked field files" ON "storage"."objects" FOR SELECT TO "authenticated" USING ((("bucket_id" = 'field-capture'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."field_submissions" "f"
  WHERE (("f"."storage_path" = "objects"."name") AND (("f"."submitted_by" = ( SELECT "auth"."uid"() AS "uid")) OR ("private"."can_project"("f"."project_id", 'view_field'::"text") AND (("f"."submission_type" <> ALL (ARRAY['safety'::"text", 'incident'::"text", 'work_injury'::"text"])) OR "private"."can_project"("f"."project_id", 'view_safety'::"text")))))))));

CREATE POLICY "authorized read project assets" ON "storage"."objects" FOR SELECT TO "authenticated" USING ((("bucket_id" = 'project-assets'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'view_project'::"text")));

CREATE POLICY "authorized read vendor files" ON "storage"."objects" FOR SELECT TO "authenticated" USING ((("bucket_id" = 'vendor-compliance'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "vi"
  WHERE (("objects"."name" ~~ (("vi"."id")::"text" || '/%'::"text")) AND "private"."can_project"("vi"."project_id", 'manage_vendors'::"text"))))));

CREATE POLICY "authorized update evidence files" ON "storage"."objects" FOR UPDATE TO "authenticated" USING ((("bucket_id" = 'project-evidence'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'upload_documents'::"text"))) WITH CHECK ((("bucket_id" = 'project-evidence'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'upload_documents'::"text")));

CREATE POLICY "authorized update project assets" ON "storage"."objects" FOR UPDATE TO "authenticated" USING ((("bucket_id" = 'project-assets'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'manage_project'::"text"))) WITH CHECK ((("bucket_id" = 'project-assets'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'manage_project'::"text")));

CREATE POLICY "authorized update vendor files" ON "storage"."objects" FOR UPDATE TO "authenticated" USING ((("bucket_id" = 'vendor-compliance'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "vi"
  WHERE (("objects"."name" ~~ (("vi"."id")::"text" || '/%'::"text")) AND "private"."can_project"("vi"."project_id", 'manage_vendors'::"text")))))) WITH CHECK ((("bucket_id" = 'vendor-compliance'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "vi"
  WHERE (("objects"."name" ~~ (("vi"."id")::"text" || '/%'::"text")) AND "private"."can_project"("vi"."project_id", 'manage_vendors'::"text"))))));

CREATE POLICY "authorized upload evidence files" ON "storage"."objects" FOR INSERT TO "authenticated" WITH CHECK ((("bucket_id" = 'project-evidence'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'upload_documents'::"text")));

CREATE POLICY "authorized upload field files" ON "storage"."objects" FOR INSERT TO "authenticated" WITH CHECK ((("bucket_id" = 'field-capture'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'submit_field'::"text")));

CREATE POLICY "authorized upload project assets" ON "storage"."objects" FOR INSERT TO "authenticated" WITH CHECK ((("bucket_id" = 'project-assets'::"text") AND "private"."can_project"((("storage"."foldername"("name"))[1])::"uuid", 'manage_project'::"text")));

CREATE POLICY "authorized upload vendor files" ON "storage"."objects" FOR INSERT TO "authenticated" WITH CHECK ((("bucket_id" = 'vendor-compliance'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "vi"
  WHERE (("objects"."name" ~~ (("vi"."id")::"text" || '/%'::"text")) AND "private"."can_project"("vi"."project_id", 'manage_vendors'::"text"))))));

CREATE POLICY "vendor reads own files" ON "storage"."objects" FOR SELECT TO "authenticated" USING ((("bucket_id" = 'vendor-compliance'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "vi"
  WHERE (("lower"("vi"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text"))) AND ("objects"."name" ~~ (("vi"."id")::"text" || '/%'::"text")))))));

CREATE POLICY "vendor uploads own files" ON "storage"."objects" FOR INSERT TO "authenticated" WITH CHECK ((("bucket_id" = 'vendor-compliance'::"text") AND (EXISTS ( SELECT 1
   FROM "public"."vendor_invites" "vi"
  WHERE (("lower"("vi"."invited_email") = "lower"(COALESCE(( SELECT ("auth"."jwt"() ->> 'email'::"text")), ''::"text"))) AND ("objects"."name" ~~ (("vi"."id")::"text" || '/%'::"text")))))));
