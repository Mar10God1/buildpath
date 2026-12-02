-- Core, Phase 2: the records index and locked fields.
-- Adapted from LifePath @ f664ba8 (entries / entry_links / entry_evidence, locked_fields, lock_findings,
-- guard_locked_fields, lock_paths, drop_record_locks). See docs/LIFEPATH_CORE_PORT.md.
--
-- 1. public.records: one row per job-level record (event, activity, change order, daily log, document) or
--    company-level record (person, company). The domain tables stay as they are and stay the source of truth;
--    `records` is the shared index the core (links, merging, Undo, sharing) points at. Triggers keep it in step,
--    and nothing else writes to it.
-- 2. relationships and evidence_links gain the records ids of both ends, kept in step with the type and id columns
--    they already had, and `generated`, so links made automatically can be told apart and undone.
-- 3. public.locked_fields: a field a manager marked as settled. Nothing changes a locked field: an automatic write
--    keeps the rest of its change and the refused value is kept in lock_findings; a person is told to unlock first.
--
-- Additive only: no existing column, row or policy is changed or removed.

-- 1. The index -------------------------------------------------------------------------------------------------------
create table public.records (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  kind text not null,
  source_table text not null,
  source_id uuid not null,
  title text not null default '',
  start_at timestamptz,
  end_at timestamptz,
  date_precision text not null default 'unknown',
  visibility text not null default 'standard',
  confidence_scores jsonb,
  merged_into_id uuid references public.records(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint records_one_scope check ((project_id is null) <> (organization_id is null)),
  constraint records_kind_check check (kind in ('event','activity','change_order','daily_log','document','person','company')),
  constraint records_visibility_check check (visibility in ('standard','safety')),
  constraint records_source_key unique (source_table, source_id)
);
create index idx_records_project on public.records (project_id, kind) where project_id is not null;
create index idx_records_organization on public.records (organization_id, kind) where organization_id is not null;
create index idx_records_merged_into on public.records (merged_into_id) where merged_into_id is not null;

comment on table public.records is 'Shared index of job-level and company-level records. Written only by triggers on the domain tables.';
comment on column public.records.visibility is 'standard, or safety: also needs view_safety, as the source table''s own policy does.';

-- The type names relationships and evidence_links already use, and the table each one means.
create or replace function private.record_source_table(entity_type text) returns text
language sql immutable set search_path='' as $$
 select case entity_type
  when 'project_event' then 'project_events' when 'event' then 'project_events' when 'project_events' then 'project_events'
  when 'project_activity' then 'project_activities' when 'activity' then 'project_activities' when 'project_activities' then 'project_activities'
  when 'change_order' then 'change_orders' when 'change_orders' then 'change_orders'
  when 'daily_log' then 'daily_logs' when 'daily_logs' then 'daily_logs'
  when 'evidence' then 'evidence' when 'document' then 'evidence'
  when 'person' then 'people' when 'people' then 'people'
  when 'company' then 'companies' when 'companies' then 'companies'
  else null end $$;

create or replace function private.record_entity_type(source_table text) returns text
language sql immutable set search_path='' as $$
 select case source_table
  when 'project_events' then 'project_event' when 'project_activities' then 'project_activity'
  when 'change_orders' then 'change_order' when 'daily_logs' then 'daily_log' when 'evidence' then 'evidence'
  when 'people' then 'person' when 'companies' then 'company' else null end $$;

-- What a source row looks like in the index.
create or replace function private.record_shape(tbl text, r jsonb) returns jsonb
language sql immutable set search_path='' as $$
 select case tbl
  when 'project_events' then jsonb_build_object('kind','event','project_id',r->'project_id','title',r->>'title',
    'start_at',r->'start_at','end_at',r->'end_at','date_precision',coalesce(r->>'date_precision','unknown'),
    'visibility',case when coalesce(r->>'event_type','') ~* '(injur|safety|accident|incident)' then 'safety' else 'standard' end)
  when 'project_activities' then jsonb_build_object('kind','activity','project_id',r->'project_id','title',r->>'name',
    'start_at',coalesce(r->'actual_start',r->'planned_start'),'end_at',coalesce(r->'actual_finish',r->'planned_finish'),'date_precision','day','visibility','standard')
  when 'change_orders' then jsonb_build_object('kind','change_order','project_id',r->'project_id',
    'title','Change order '||coalesce(r->>'number','')||': '||coalesce(r->>'title',''),
    'start_at',coalesce(nullif(r->'decided_at','null'::jsonb),nullif(r->'sent_at','null'::jsonb),r->'created_at'),'end_at',null,'date_precision','exact','visibility','standard')
  when 'daily_logs' then jsonb_build_object('kind','daily_log','project_id',r->'project_id','title','Daily log '||coalesce(r->>'log_date',''),
    'start_at',r->'log_date','end_at',null,'date_precision','day','visibility','standard')
  when 'evidence' then jsonb_build_object('kind','document','project_id',r->'project_id',
    'title',coalesce(nullif(r->>'title',''),replace(coalesce(r->>'evidence_type','document'),'_',' ')),
    'start_at',r->'occurred_at','end_at',null,'date_precision',case when (r->>'occurred_at') is null then 'unknown' else 'exact' end,
    'visibility',case when coalesce(r->>'evidence_type','') ~* '(safety|injur|incident)' or coalesce(r->'metadata'->>'capture_type','') ~* '(safety|injur|incident)' then 'safety' else 'standard' end)
  when 'people' then jsonb_build_object('kind','person','organization_id',r->'organization_id',
    'title',coalesce(nullif(trim(coalesce(r->>'first_name','')||' '||coalesce(r->>'last_name','')),''),nullif(r->>'email',''),'Unnamed person'),
    'date_precision','unknown','visibility','standard')
  when 'companies' then jsonb_build_object('kind','company','organization_id',r->'organization_id','title',coalesce(r->>'name',''),
    'date_precision','unknown','visibility','standard')
  else null end $$;

create or replace function private.sync_record() returns trigger
language plpgsql security definer set search_path='' as $$
declare r jsonb; s jsonb;
begin
 if tg_op='DELETE' then
  delete from public.records where source_table=tg_table_name and source_id=old.id;
  return old;
 end if;
 r:=to_jsonb(new); s:=private.record_shape(tg_table_name,r);
 if s is null then return new; end if;
 insert into public.records as x (project_id,organization_id,kind,source_table,source_id,title,start_at,end_at,date_precision,visibility,confidence_scores)
 values ((s->>'project_id')::uuid,(s->>'organization_id')::uuid,s->>'kind',tg_table_name,new.id,coalesce(s->>'title',''),
         (s->>'start_at')::timestamptz,(s->>'end_at')::timestamptz,coalesce(s->>'date_precision','unknown'),coalesce(s->>'visibility','standard'),
         nullif(r->'confidence_scores','null'::jsonb))
 on conflict (source_table,source_id) do update set
   project_id=excluded.project_id, organization_id=excluded.organization_id, kind=excluded.kind, title=excluded.title,
   start_at=excluded.start_at, end_at=excluded.end_at, date_precision=excluded.date_precision, visibility=excluded.visibility,
   confidence_scores=excluded.confidence_scores, updated_at=now()
 where (x.project_id,x.organization_id,x.kind,x.title,x.start_at,x.end_at,x.date_precision,x.visibility,x.confidence_scores)
   is distinct from (excluded.project_id,excluded.organization_id,excluded.kind,excluded.title,excluded.start_at,excluded.end_at,excluded.date_precision,excluded.visibility,excluded.confidence_scores);
 return new;
end $$;

create trigger zz_sync_record after insert or update or delete on public.project_events     for each row execute function private.sync_record();
create trigger zz_sync_record after insert or update or delete on public.project_activities for each row execute function private.sync_record();
create trigger zz_sync_record after insert or update or delete on public.change_orders      for each row execute function private.sync_record();
create trigger zz_sync_record after insert or update or delete on public.daily_logs         for each row execute function private.sync_record();
create trigger zz_sync_record after insert or update or delete on public.evidence           for each row execute function private.sync_record();
create trigger zz_sync_record after insert or update or delete on public.people             for each row execute function private.sync_record();
create trigger zz_sync_record after insert or update or delete on public.companies          for each row execute function private.sync_record();

-- Every record that exists today.
insert into public.records (project_id,organization_id,kind,source_table,source_id,title,start_at,end_at,date_precision,visibility,confidence_scores,created_at)
select (s->>'project_id')::uuid,(s->>'organization_id')::uuid,s->>'kind',t.tbl,(t.r->>'id')::uuid,coalesce(s->>'title',''),
       (s->>'start_at')::timestamptz,(s->>'end_at')::timestamptz,coalesce(s->>'date_precision','unknown'),coalesce(s->>'visibility','standard'),
       nullif(t.r->'confidence_scores','null'::jsonb),coalesce((t.r->>'created_at')::timestamptz,now())
from (
  select 'project_events' tbl, to_jsonb(x) r from public.project_events x
  union all select 'project_activities', to_jsonb(x) from public.project_activities x
  union all select 'change_orders', to_jsonb(x) from public.change_orders x
  union all select 'daily_logs', to_jsonb(x) from public.daily_logs x
  union all select 'evidence', to_jsonb(x) from public.evidence x
  union all select 'people', to_jsonb(x) from public.people x
  union all select 'companies', to_jsonb(x) from public.companies x
) t cross join lateral private.record_shape(t.tbl,t.r) s
on conflict (source_table,source_id) do nothing;

-- Who may read an index row: whoever may read the record it stands for.
create or replace function private.can_read_record(p_project uuid, p_organization uuid, p_kind text, p_visibility text) returns boolean
language sql stable set search_path='' as $$
 select case when p_project is not null then
   private.can_project(p_project, case p_kind when 'event' then 'view_timeline' when 'activity' then 'view_timeline'
     when 'change_order' then 'view_costs' when 'daily_log' then 'view_field' when 'document' then 'view_documents' else 'manage_project' end)
   and (p_visibility<>'safety' or private.can_project(p_project,'view_safety'))
  else private.can_organization(p_organization,'view_people') end $$;

alter table public.records enable row level security;
create policy "roles read records" on public.records for select to authenticated
  using (private.can_read_record(project_id, organization_id, kind, visibility));

-- 2. Links point at records --------------------------------------------------------------------------------------------
alter table public.relationships
  add column from_record_id uuid references public.records(id) on delete set null,
  add column to_record_id uuid references public.records(id) on delete set null,
  add column generated boolean not null default false;
alter table public.evidence_links
  add column record_id uuid references public.records(id) on delete set null,
  add column evidence_record_id uuid references public.records(id) on delete set null,
  add column generated boolean not null default false;
create index idx_relationships_from_record on public.relationships (from_record_id) where from_record_id is not null;
create index idx_relationships_to_record on public.relationships (to_record_id) where to_record_id is not null;
create index idx_evidence_links_record on public.evidence_links (record_id) where record_id is not null;
create index idx_evidence_links_evidence_record on public.evidence_links (evidence_record_id) where evidence_record_id is not null;

comment on column public.relationships.generated is 'True when an automatic writer made the link.';
comment on column public.evidence_links.generated is 'True when an automatic writer made the link.';

-- A link can be written by type and id (as before) or by records id; either way both are filled and agree.
create or replace function private.link_records() returns trigger
language plpgsql security definer set search_path='' as $$
declare w jsonb; rec record;
begin
 if tg_table_name='relationships' then
  if new.from_id is null and new.from_record_id is not null then
   select private.record_entity_type(source_table) t, source_id into rec from public.records where id=new.from_record_id;
   new.from_type:=rec.t; new.from_id:=rec.source_id;
  end if;
  if new.to_id is null and new.to_record_id is not null then
   select private.record_entity_type(source_table) t, source_id into rec from public.records where id=new.to_record_id;
   new.to_type:=rec.t; new.to_id:=rec.source_id;
  end if;
  new.from_record_id:=(select id from public.records where source_table=private.record_source_table(new.from_type) and source_id=new.from_id);
  new.to_record_id:=(select id from public.records where source_table=private.record_source_table(new.to_type) and source_id=new.to_id);
 else
  if new.entity_id is null and new.record_id is not null then
   select private.record_entity_type(source_table) t, source_id into rec from public.records where id=new.record_id;
   new.entity_type:=rec.t; new.entity_id:=rec.source_id;
  end if;
  new.record_id:=(select id from public.records where source_table=private.record_source_table(new.entity_type) and source_id=new.entity_id);
  new.evidence_record_id:=(select id from public.records where source_table='evidence' and source_id=new.evidence_id);
 end if;
 if tg_op='INSERT' and not new.generated then
  w:=private.declared_writer();
  if w is not null and w->>'mode'='auto' then new.generated:=true; end if;
 end if;
 return new;
end $$;

create trigger aaa_link_records before insert or update on public.relationships  for each row execute function private.link_records();
create trigger aaa_link_records before insert or update on public.evidence_links for each row execute function private.link_records();

-- Existing links: fill the records ids (the trigger does it), and mark the ones no person confirmed.
update public.relationships r set generated=(not r.is_user_confirmed
  and coalesce(r.confidence_score,private.confidence_link_legacy_score('relationships',to_jsonb(r)))<8);
update public.evidence_links set generated=false;

-- 3. Locked fields ---------------------------------------------------------------------------------------------------
create table public.locked_fields (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  source_table text not null,
  source_id uuid not null,
  field text not null,
  locked_by uuid,
  locked_at timestamptz not null default now(),
  constraint locked_fields_one_scope check ((project_id is null) <> (organization_id is null)),
  constraint locked_fields_key unique (source_table, source_id, field)
);
create index idx_locked_fields_project on public.locked_fields (project_id) where project_id is not null;
create index idx_locked_fields_organization on public.locked_fields (organization_id) where organization_id is not null;

create table public.lock_findings (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  source_table text not null,
  source_id uuid not null,
  field text not null,
  locked_value jsonb not null,
  found_value jsonb not null,
  found_source text,
  found_at timestamptz not null default now(),
  constraint lock_findings_one_scope check ((project_id is null) <> (organization_id is null)),
  constraint lock_findings_key unique (source_table, source_id, field)
);
create index idx_lock_findings_project on public.lock_findings (project_id) where project_id is not null;
create index idx_lock_findings_organization on public.lock_findings (organization_id) where organization_id is not null;

comment on table public.locked_fields is 'Fields a manager marked as settled. Nothing changes them until they are unlocked.';
comment on table public.lock_findings is 'The latest value an automatic write tried to put in a locked field.';

-- The columns one lock protects, per table. A company's lock also covers its vendor profile.
create or replace function private.lock_paths(tbl text, field text) returns text[]
language sql immutable set search_path='' as $$
 select case tbl||'.'||field
  when 'change_orders.amount' then array['amount']
  when 'change_orders.approved_date' then array['decided_at']
  when 'change_orders.scope' then array['title','description','line_items']
  when 'projects.contract_value' then array['original_budget']
  when 'projects.start_date' then array['baseline_start']
  when 'projects.end_date' then array['target_finish']
  when 'projects.address' then array['address','city','state']
  when 'companies.legal_name' then array['name']
  when 'companies.tax_id' then array[]::text[]
  when 'vendor_profiles.legal_name' then array['legal_name']
  when 'vendor_profiles.tax_id' then array['ein','tax_classification']
  else null end $$;

-- Set the lock's scope from the record itself, never from the caller.
create or replace function private.locked_fields_scope() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.source_table not in ('change_orders','projects','companies') or private.lock_paths(new.source_table,new.field) is null then
  raise exception 'That field cannot be locked.' using errcode='22023';
 end if;
 new.project_id:=null; new.organization_id:=null;
 if new.source_table='change_orders' then select c.project_id into new.project_id from public.change_orders c where c.id=new.source_id;
 elsif new.source_table='projects' then select p.id into new.project_id from public.projects p where p.id=new.source_id;
 else select c.organization_id into new.organization_id from public.companies c where c.id=new.source_id; end if;
 if new.project_id is null and new.organization_id is null then raise exception 'Record not found.' using errcode='P0002'; end if;
 new.locked_by:=(select auth.uid()); new.locked_at:=now();
 return new;
end $$;
create trigger aaa_locked_fields_scope before insert on public.locked_fields for each row execute function private.locked_fields_scope();

create or replace function private.guard_locked_fields() returns trigger
language plpgsql security definer set search_path='' as $$
declare
 lock_table text:=case when tg_table_name='vendor_profiles' then 'companies' else tg_table_name end;
 oldj jsonb:=to_jsonb(old); newj jsonb:=to_jsonb(new); lock_id uuid; l record; cols text[]; col text;
 was jsonb; found jsonb; w jsonb; hdr text; person boolean:=false; restored boolean:=false;
begin
 lock_id:=case when tg_table_name='vendor_profiles' then (oldj->>'company_id')::uuid else old.id end;
 if lock_id is null then return new; end if;
 for l in select * from public.locked_fields where source_table=lock_table and source_id=lock_id loop
  cols:=private.lock_paths(tg_table_name,l.field);
  if cols is null or cardinality(cols)=0 then continue; end if;
  was:='{}'::jsonb; found:='{}'::jsonb;
  foreach col in array cols loop
   if (newj->col) is distinct from (oldj->col) then was:=was||jsonb_build_object(col,oldj->col); found:=found||jsonb_build_object(col,newj->col); end if;
  end loop;
  if found='{}'::jsonb then continue; end if;
  if w is null and not person then
   w:=private.declared_writer();
   if w is null then
    begin hdr:=coalesce(nullif(current_setting('request.headers',true),'')::json->>'x-buildpath-edit','');
    exception when others then hdr:=''; end;
    person:=coalesce(current_setting('buildpath.user_edit',true),'')='on' or hdr='user' or (select auth.uid()) is not null;
   end if;
  end if;
  if person then
   raise exception 'This is locked (%). Unlock it before changing it.', replace(l.field,'_',' ') using errcode='P0001', hint='locked_field';
  end if;
  -- An automatic write (or an Undo): the locked value stays, the rest of the change goes through.
  foreach col in array cols loop newj:=jsonb_set(newj,array[col],coalesce(oldj->col,'null'::jsonb)); end loop;
  restored:=true;
  insert into public.lock_findings as f (project_id,organization_id,source_table,source_id,field,locked_value,found_value,found_source)
  values (l.project_id,l.organization_id,l.source_table,l.source_id,l.field,was,found,coalesce(w->>'source',w->>'mode','unknown'))
  on conflict (source_table,source_id,field) do update set locked_value=excluded.locked_value, found_value=excluded.found_value,
    found_source=excluded.found_source, found_at=now();
 end loop;
 if restored then new:=jsonb_populate_record(new,newj); end if;
 return new;
end $$;

create trigger aaa_guard_locked_fields before update on public.change_orders   for each row execute function private.guard_locked_fields();
create trigger aaa_guard_locked_fields before update on public.projects        for each row execute function private.guard_locked_fields();
create trigger aaa_guard_locked_fields before update on public.companies       for each row execute function private.guard_locked_fields();
create trigger aaa_guard_locked_fields before update on public.vendor_profiles for each row execute function private.guard_locked_fields();

-- A record's locks go with it.
create or replace function private.drop_record_locks() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 delete from public.locked_fields where source_table=tg_table_name and source_id=old.id;
 delete from public.lock_findings where source_table=tg_table_name and source_id=old.id;
 return old;
end $$;
create trigger zz_drop_record_locks after delete on public.change_orders for each row execute function private.drop_record_locks();
create trigger zz_drop_record_locks after delete on public.projects      for each row execute function private.drop_record_locks();
create trigger zz_drop_record_locks after delete on public.companies     for each row execute function private.drop_record_locks();

-- An answered finding goes when its lock goes.
create or replace function private.drop_lock_finding() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 delete from public.lock_findings where source_table=old.source_table and source_id=old.source_id and field=old.field;
 return old;
end $$;
create trigger zz_drop_lock_finding after delete on public.locked_fields for each row execute function private.drop_lock_finding();

-- The confidence gate's question (Phase 1 left it answering "no"): is this fact of this record locked?
-- `k` is the gate's name for the fact (amount, title, name, ...) or the lock's own name (scope, legal_name, ...).
create or replace function private.confidence_locked(tbl text, r jsonb, k text) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(
  select 1 from public.locked_fields l
   where l.source_table=tbl and l.source_id=(r->>'id')::uuid
     and (l.field=k or exists(select 1 from unnest(private.lock_paths(tbl,l.field)) c where c=k or private.confidence_field_key(tbl,c)=k))) $$;

alter table public.locked_fields enable row level security;
alter table public.lock_findings enable row level security;

create policy "roles read locks" on public.locked_fields for select to authenticated
  using (case when project_id is not null then private.can_project(project_id,'view_project') else private.can_organization(organization_id,'view_people') end);
create policy "managers lock fields" on public.locked_fields for insert to authenticated
  with check (case when project_id is not null then private.can_project(project_id,'manage_project') else private.can_organization(organization_id,'manage_project') end);
create policy "managers unlock fields" on public.locked_fields for delete to authenticated
  using (case when project_id is not null then private.can_project(project_id,'manage_project') else private.can_organization(organization_id,'manage_project') end);
create policy "managers read lock findings" on public.lock_findings for select to authenticated
  using (case when project_id is not null then private.can_project(project_id,'manage_project') else private.can_organization(organization_id,'manage_project') end);
create policy "managers dismiss lock findings" on public.lock_findings for delete to authenticated
  using (case when project_id is not null then private.can_project(project_id,'manage_project') else private.can_organization(organization_id,'manage_project') end);

-- 4. Access ----------------------------------------------------------------------------------------------------------
revoke all on table public.records, public.locked_fields, public.lock_findings from public, anon, authenticated;
grant select on table public.records to authenticated;
grant select, insert, delete on table public.locked_fields to authenticated;
grant select, delete on table public.lock_findings to authenticated;
grant all on table public.records, public.locked_fields, public.lock_findings to service_role;

revoke all on function private.record_source_table(text) from public, anon, authenticated, service_role;
revoke all on function private.record_entity_type(text) from public, anon, authenticated, service_role;
revoke all on function private.record_shape(text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.sync_record() from public, anon, authenticated, service_role;
revoke all on function private.can_read_record(uuid,uuid,text,text) from public, anon, authenticated, service_role;
revoke all on function private.link_records() from public, anon, authenticated, service_role;
revoke all on function private.lock_paths(text,text) from public, anon, authenticated, service_role;
revoke all on function private.locked_fields_scope() from public, anon, authenticated, service_role;
revoke all on function private.guard_locked_fields() from public, anon, authenticated, service_role;
revoke all on function private.drop_record_locks() from public, anon, authenticated, service_role;
revoke all on function private.drop_lock_finding() from public, anon, authenticated, service_role;
revoke all on function private.confidence_locked(text,jsonb,text) from public, anon, authenticated, service_role;
grant execute on function private.can_read_record(uuid,uuid,text,text) to authenticated, service_role;
grant execute on function private.confidence_locked(text,jsonb,text) to authenticated, service_role;
