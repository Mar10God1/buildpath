-- Blueprint ingestion: a plan set's and a sheet's file paths must stay inside that set's own folder,
-- <project_id>/<set_id>/. Before this, anyone who could upload documents to a job could point a set or sheet at
-- another job's file; a person with access to both jobs who then re-read or removed that set would have copied the
-- other job's drawings into this one, or deleted them. Replaces the two trigger functions from
-- 20261202090000_blueprint_ingestion.sql; nothing else changes.

create or replace function private.plan_path_in_set(path text, project uuid, set_id uuid) returns boolean
language sql immutable set search_path='' as $$
 -- Inside the folder, and every part of the rest starts with a letter, digit, - or _ (so never "." or "..").
 select path is not null
  and left(path, 74) = project::text || '/' || set_id::text || '/'
  and substr(path, 75) ~ '^[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$'
$$;
revoke all on function private.plan_path_in_set(text, uuid, uuid) from public, anon, authenticated, service_role;

create or replace function private.blueprint_set_defaults() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='UPDATE' then
  if new.project_id is distinct from old.project_id then raise exception 'A plan set stays on its job' using errcode='check_violation'; end if;
  new.id:=old.id; new.organization_id:=old.organization_id; new.created_by:=old.created_by; new.created_at:=old.created_at;
  new.updated_at:=now();
 else
  select p.organization_id into new.organization_id from public.projects p where p.id=new.project_id;
  if new.organization_id is null then raise exception 'Unknown job' using errcode='foreign_key_violation'; end if;
 end if;
 if new.raw_file_path is not null and new.raw_file_path <> new.project_id::text||'/'||new.id::text||'/source.'||new.file_format then
  raise exception 'A plan set''s file is kept in its own folder' using errcode='check_violation';
 end if;
 return new;
end $$;

create or replace function private.blueprint_sheet_defaults() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='UPDATE' then
  if new.set_id is distinct from old.set_id then raise exception 'A sheet stays in its plan set' using errcode='check_violation'; end if;
  new.project_id:=old.project_id; new.source_provider:=old.source_provider; new.created_at:=old.created_at;
  new.updated_at:=now();
 else
  select s.project_id, s.source_provider into new.project_id, new.source_provider from public.blueprint_sets s where s.id=new.set_id;
  if new.project_id is null then raise exception 'Unknown plan set' using errcode='foreign_key_violation'; end if;
 end if;
 if not private.plan_path_in_set(new.raw_file_path, new.project_id, new.set_id)
  or (new.web_viewable_path is not null and not private.plan_path_in_set(new.web_viewable_path, new.project_id, new.set_id)) then
  raise exception 'A sheet''s files are kept in its plan set''s folder' using errcode='check_violation';
 end if;
 return new;
end $$;
revoke all on function private.blueprint_set_defaults(), private.blueprint_sheet_defaults() from public, anon, authenticated, service_role;
