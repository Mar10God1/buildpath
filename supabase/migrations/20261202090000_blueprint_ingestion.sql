-- Blueprint ingestion, Phase 1: plan sets and their sheets, and a private bucket for the files.
-- Additive: two new tables, one new bucket. Nothing existing changes.
-- A set is one drawing package (an uploaded PDF, or later a folder synced from Drive, Procore and so on); a sheet is
-- one drawing in it. Access follows the job's document permissions: view_documents reads, upload_documents writes.

create table public.blueprint_sets (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  source_provider text not null check (source_provider in ('upload','google_drive','sharepoint','procore','autodesk_acc','bluebeam')),
  external_set_id text,
  name text not null check (length(btrim(name)) between 1 and 300),
  status text not null default 'pending' check (status in ('pending','processing','ready','failed')),
  file_format text not null check (file_format in ('pdf','dwg','dxf','rvt','ifc')),
  raw_file_path text,
  file_name text,
  file_size bigint check (file_size is null or file_size >= 0),
  error text,
  processing_started_at timestamptz,
  synced_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
comment on table public.blueprint_sets is 'One drawing package on a job: an uploaded plan set, or one synced from an outside source.';
comment on column public.blueprint_sets.organization_id is 'Set by the database from the job. The company the set belongs to.';
comment on column public.blueprint_sets.raw_file_path is 'Key in the project-plans bucket: <project_id>/<set_id>/source.<ext>.';
comment on column public.blueprint_sets.processing_started_at is 'When a worker last took this set. A worker that died leaves this stale, and another may take over.';
create index idx_blueprint_sets_project on public.blueprint_sets (project_id, created_at desc);
-- Syncing the same outside package twice finds the same set.
create unique index uq_blueprint_sets_external on public.blueprint_sets (project_id, source_provider, external_set_id)
  where external_set_id is not null;

create table public.blueprint_sheets (
  id uuid primary key default gen_random_uuid(),
  set_id uuid not null references public.blueprint_sets(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  source_provider text not null,
  external_sheet_id text,
  page_number integer check (page_number is null or page_number >= 1),
  sheet_number text not null,
  sheet_title text not null default '',
  discipline text not null default 'Other' check (discipline in ('Architectural','Structural','MEP','Civil','Landscape','Other')),
  revision text not null default '',
  revision_date text,
  file_format text not null check (file_format in ('pdf','dwg','dxf','rvt','ifc')),
  raw_file_path text not null,
  web_viewable_path text,
  title_block_status text not null default 'pending' check (title_block_status in ('pending','read','unreadable','skipped')),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Splitting the same file again finds the same pages.
  constraint uq_blueprint_sheets_page unique (set_id, page_number)
);
comment on table public.blueprint_sheets is 'One drawing in a plan set: a page of a PDF, or a CAD/BIM model.';
comment on column public.blueprint_sheets.project_id is 'Set by the database from the set, with source_provider.';
comment on column public.blueprint_sheets.web_viewable_path is 'Key in the project-plans bucket of the copy a browser can show. Null until one exists.';
comment on column public.blueprint_sheets.title_block_status is 'pending: not read yet. read: number and title came from the title block. unreadable: tried, found none. skipped: no reader for this file.';
create index idx_blueprint_sheets_set on public.blueprint_sheets (set_id, page_number);
create index idx_blueprint_sheets_project on public.blueprint_sheets (project_id, sheet_number);
-- Syncing the same outside sheet at the same revision twice never makes a second sheet.
create unique index uq_blueprint_sheets_external on public.blueprint_sheets (project_id, source_provider, external_sheet_id, revision)
  where external_sheet_id is not null;

-- The company comes from the job, and a set never changes job or company.
create function private.blueprint_set_defaults() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='UPDATE' then
  if new.project_id is distinct from old.project_id then raise exception 'A plan set stays on its job' using errcode='check_violation'; end if;
  new.organization_id:=old.organization_id; new.created_by:=old.created_by; new.created_at:=old.created_at;
  new.updated_at:=now();
  return new;
 end if;
 select p.organization_id into new.organization_id from public.projects p where p.id=new.project_id;
 if new.organization_id is null then raise exception 'Unknown job' using errcode='foreign_key_violation'; end if;
 return new;
end $$;
create trigger blueprint_set_defaults before insert or update on public.blueprint_sets
  for each row execute function private.blueprint_set_defaults();

-- A sheet takes its job and source from its set, and never changes set.
create function private.blueprint_sheet_defaults() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='UPDATE' then
  if new.set_id is distinct from old.set_id then raise exception 'A sheet stays in its plan set' using errcode='check_violation'; end if;
  new.project_id:=old.project_id; new.source_provider:=old.source_provider; new.created_at:=old.created_at;
  new.updated_at:=now();
  return new;
 end if;
 select s.project_id, s.source_provider into new.project_id, new.source_provider from public.blueprint_sets s where s.id=new.set_id;
 if new.project_id is null then raise exception 'Unknown plan set' using errcode='foreign_key_violation'; end if;
 return new;
end $$;
create trigger blueprint_sheet_defaults before insert or update on public.blueprint_sheets
  for each row execute function private.blueprint_sheet_defaults();
revoke all on function private.blueprint_set_defaults(), private.blueprint_sheet_defaults() from public, anon, authenticated, service_role;

alter table public.blueprint_sets enable row level security;
alter table public.blueprint_sheets enable row level security;

create policy "roles read plan sets" on public.blueprint_sets for select to authenticated
  using (private.can_project(project_id, 'view_documents'));
create policy "uploaders add plan sets" on public.blueprint_sets for insert to authenticated
  with check (private.can_project(project_id, 'upload_documents'));
create policy "uploaders change plan sets" on public.blueprint_sets for update to authenticated
  using (private.can_project(project_id, 'upload_documents')) with check (private.can_project(project_id, 'upload_documents'));
create policy "uploaders remove plan sets" on public.blueprint_sets for delete to authenticated
  using (private.can_project(project_id, 'upload_documents'));

create policy "roles read plan sheets" on public.blueprint_sheets for select to authenticated
  using (private.can_project(project_id, 'view_documents'));
-- On insert the trigger has already replaced project_id with the set's own job, so this checks the real job.
create policy "uploaders add plan sheets" on public.blueprint_sheets for insert to authenticated
  with check (private.can_project(project_id, 'upload_documents'));
create policy "uploaders change plan sheets" on public.blueprint_sheets for update to authenticated
  using (private.can_project(project_id, 'upload_documents')) with check (private.can_project(project_id, 'upload_documents'));
create policy "uploaders remove plan sheets" on public.blueprint_sheets for delete to authenticated
  using (private.can_project(project_id, 'upload_documents'));

revoke all on table public.blueprint_sets, public.blueprint_sheets from public, anon;
grant select, insert, update, delete on table public.blueprint_sets, public.blueprint_sheets to authenticated;
grant all on table public.blueprint_sets, public.blueprint_sheets to service_role;

-- Files: <project_id>/<set_id>/source.<ext> and <project_id>/<set_id>/sheets/<page>.pdf. CAD and BIM files arrive
-- as application/octet-stream because browsers have no type for them.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('project-plans', 'project-plans', false, 209715200, '{application/pdf,application/octet-stream}'::text[])
on conflict (id) do nothing;

create policy "authorized read plan files" on storage.objects for select to authenticated
  using (bucket_id = 'project-plans' and private.can_project(((storage.foldername(name))[1])::uuid, 'view_documents'));
create policy "authorized upload plan files" on storage.objects for insert to authenticated
  with check (bucket_id = 'project-plans' and private.can_project(((storage.foldername(name))[1])::uuid, 'upload_documents'));
create policy "authorized update plan files" on storage.objects for update to authenticated
  using (bucket_id = 'project-plans' and private.can_project(((storage.foldername(name))[1])::uuid, 'upload_documents'))
  with check (bucket_id = 'project-plans' and private.can_project(((storage.foldername(name))[1])::uuid, 'upload_documents'));
