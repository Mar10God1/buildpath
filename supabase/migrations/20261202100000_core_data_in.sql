-- Core, Phase 7: bring data in. Adapted from LifePath @ f664ba8 (spreadsheet round trip, document_facts).
-- 1. spreadsheet_imports: what each import changed, so the person who ran it can undo it.
-- 2. apply_spreadsheet_import / undo_spreadsheet_import run as the signed-in person: row level security, locks and
--    the confidence gate all still apply. An import is all or nothing, and never deletes.
-- 3. extraction_candidates: the page and words each extracted fact came from.
-- Additive only.

create table public.spreadsheet_imports (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  user_id uuid not null default auth.uid(),
  source text not null check (source in ('spreadsheet','buildertrend','jobtread')),
  file_name text,
  changes jsonb not null,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  constraint spreadsheet_imports_one_scope check ((project_id is null) <> (organization_id is null))
);
create index idx_spreadsheet_imports_user on public.spreadsheet_imports (user_id, created_at desc);
alter table public.spreadsheet_imports enable row level security;
-- Only the person who ran it: Undo runs with their own access, so nobody can plant one for another person to press.
create policy "own imports" on public.spreadsheet_imports to authenticated
 using (user_id=(select auth.uid()) and case when project_id is not null then private.can_project(project_id,'view_project') else private.can_organization(organization_id,'view_people') end)
 with check (user_id=(select auth.uid()) and case when project_id is not null then private.can_project(project_id,'view_project') else private.can_organization(organization_id,'view_people') end);
revoke all on public.spreadsheet_imports from anon, authenticated;
grant select, insert on public.spreadsheet_imports to authenticated;
grant update (undone_at) on public.spreadsheet_imports to authenticated;

-- The columns an import may write. Mirrors SHEETS in lib/core/spreadsheet-roundtrip.ts (the test checks they agree).
create or replace function private.spreadsheet_columns(t text) returns text[] language sql immutable set search_path='' as $$
 select case t
  when 'projects' then array['name','address','city','state','project_type','baseline_start','target_finish','original_budget']
  when 'project_activities' then array['name','trade','planned_start','planned_finish','actual_start','actual_finish','percent_complete','notes']
  when 'project_events' then array['title','event_type','start_at','end_at','description','cost_impact','schedule_impact_days']
  when 'change_orders' then array['title','description','reason','amount','schedule_impact_days','requested_by']
  when 'daily_logs' then array['summary','work_completed','deliveries','issues','safety','weather','open_items']
  when 'companies' then array['name','company_type']
  when 'people' then array['first_name','last_name','title','email','phone']
  when 'vendor_profiles' then array['legal_name','dba_name','vendor_type','contact_name','contact_email','contact_phone','notes']
 end $$;

-- The saved row's dates, when the import wrote one of them: the file may be fine while the ticked part of it is not.
create or replace function private.spreadsheet_dates_ok(t text, p_row jsonb, p_cols text[]) returns boolean language sql stable set search_path='' as $$
 select not exists(select 1 from (values('project_activities','planned_start','planned_finish'),('project_activities','actual_start','actual_finish'),
  ('project_events','start_at','end_at'),('projects','baseline_start','target_finish')) r(tab,a,b)
  where r.tab=t and (r.a=any(p_cols) or r.b=any(p_cols)) and (p_row->>r.b)::timestamptz<(p_row->>r.a)::timestamptz) $$;

-- Whether anything points at a record an import added, so Undo never takes someone else's work with it.
create or replace function private.record_in_use(t text, p_id uuid) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare c record; hit boolean;
begin
 if private.spreadsheet_columns(t) is null then return true; end if;
 for c in select k.conrelid::regclass tab, a.attname col from pg_catalog.pg_constraint k join pg_catalog.pg_attribute a on a.attrelid=k.conrelid and a.attnum=k.conkey[1]
  where k.contype='f' and k.confrelid=('public.'||t)::regclass and k.conrelid<>'public.records'::regclass and array_length(k.conkey,1)=1
 loop
  execute format('select exists(select 1 from %s where %I=$1)',c.tab,c.col) into hit using p_id;
  if hit then return true; end if;
 end loop;
 return exists(select 1 from public.relationships r where r.from_id=p_id or r.to_id=p_id)
  or exists(select 1 from public.evidence_links l where l.entity_id=p_id)
  or exists(select 1 from public.locked_fields f where f.source_table=t and f.source_id=p_id);
end $$;
revoke all on function private.spreadsheet_dates_ok(text,jsonb,text[]), private.record_in_use(text,uuid), private.spreadsheet_columns(text) from public, anon;
grant execute on function private.spreadsheet_dates_ok(text,jsonb,text[]), private.record_in_use(text,uuid), private.spreadsheet_columns(text) to authenticated;

-- p_changes: [{table,id|null,set:{col:value},was:{col:value},confirmed:[col]}]. "confirmed" columns are ones a person
-- ticked over a value that would otherwise be kept, so they are saved as that person's own edit.
create or replace function public.apply_spreadsheet_import(p_project uuid, p_organization uuid, p_source text, p_file text, p_changes jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
 c jsonb; t text; rid uuid; cols text[]; col text; part text[]; cur jsonb; typed jsonb; aft jsonb; done jsonb:='[]'; skipped int:=0; n int; imp uuid;
 scope_col text; scope_id uuid; pass int; was jsonb; landed jsonb;
begin
 if auth.uid() is null or (p_project is null)=(p_organization is null) or p_source not in ('spreadsheet','buildertrend','jobtread')
  or jsonb_typeof(p_changes)<>'array' or jsonb_array_length(p_changes)>8000 then raise exception 'That import is not valid.'; end if;
 for c in select * from jsonb_array_elements(p_changes) loop
  t:=c->>'table'; cols:=private.spreadsheet_columns(t);
  if cols is null then raise exception 'That import is not valid.'; end if;
  if t in ('companies','people','vendor_profiles') then scope_col:='organization_id'; scope_id:=p_organization; else scope_col:=case when t='projects' then 'id' else 'project_id' end; scope_id:=p_project; end if;
  if scope_id is null then raise exception 'That import is not valid.'; end if;
  if jsonb_typeof(c->'set') is distinct from 'object' or exists(select 1 from jsonb_object_keys(c->'set') k where not (k=any(cols)))
   or not exists(select 1 from jsonb_object_keys(c->'set')) then raise exception 'That import is not valid.'; end if;
  execute format('select to_jsonb(jsonb_populate_record(null::public.%I,$1))',t) into typed using c->'set';
  select array_agg(k order by k) into cols from jsonb_object_keys(c->'set') k;
  if c->>'id' is null then
   if t not in ('project_activities','project_events','companies','people') then raise exception 'Rows cannot be added there.'; end if;
   rid:=gen_random_uuid();
   perform set_config('buildpath.writer',p_source,true);
   execute format('insert into public.%I (id,%I,%s) select $1,$2,%s from jsonb_populate_record(null::public.%I,$3)',t,scope_col,
    (select string_agg(format('%I',k),',') from unnest(cols) k),(select string_agg(format('%I',k),',') from unnest(cols) k),t) using rid,scope_id,c->'set';
   execute format('select to_jsonb(x)-array[''updated_at''] from public.%I x where id=$1',t) into aft using rid;
   if not private.spreadsheet_dates_ok(t,aft,cols) then raise exception 'An end date would be before its start date.'; end if;
   done:=done||jsonb_build_object('table',t,'id',rid,'op','insert','after',aft);
   continue;
  end if;
  rid:=(c->>'id')::uuid;
  execute format('select to_jsonb(x) from public.%I x where id=$1 and %I=$2 for update',t,scope_col) into cur using rid,scope_id;
  if cur is null or (t='change_orders' and cur->>'status'<>'draft') or (t='daily_logs' and cur->>'status'<>'draft') then skipped:=skipped+1; continue; end if;
  -- Someone changed it since the preview: leave this row alone.
  execute format('select to_jsonb(jsonb_populate_record(null::public.%I,$1))',t) into was using coalesce(c->'was','{}');
  if exists(select 1 from unnest(cols) k where not (c->'was' ? k) or (cur->k) is distinct from (was->k)) then skipped:=skipped+1; continue; end if;
  for pass in 1..2 loop
   select array_agg(k) into part from unnest(cols) k where (coalesce(c->'confirmed','[]') ? k)=(pass=2);
   if part is null then continue; end if;
   perform set_config('buildpath.writer',case when pass=1 then p_source else '' end,true);
   execute format('update public.%I x set (%s)=row(%s) from jsonb_populate_record(null::public.%I,$2) v where x.id=$1',t,
    (select string_agg(format('%I',k),',') from unnest(part) k),(select string_agg(format('v.%I',k),',') from unnest(part) k),t) using rid,c->'set';
   get diagnostics n=row_count; if n=0 then raise exception 'You do not have access to change that.'; end if;
  end loop;
  execute format('select to_jsonb(x) from public.%I x where id=$1',t) into aft using rid;
  if not private.spreadsheet_dates_ok(t,aft,cols) then raise exception 'An end date would be before its start date.'; end if;
  select jsonb_object_agg(k,cur->k), jsonb_object_agg(k,aft->k) into was, landed from unnest(cols) k where (cur->k) is distinct from (aft->k);
  if was is null then skipped:=skipped+1; else done:=done||jsonb_build_object('table',t,'id',rid,'op','update','before',was,'after',landed); end if;
 end loop;
 perform set_config('buildpath.writer','',true);
 if jsonb_array_length(done)=0 then return jsonb_build_object('import',null,'changed',0,'skipped',skipped); end if;
 insert into public.spreadsheet_imports(project_id,organization_id,source,file_name,changes) values(p_project,p_organization,p_source,left(p_file,200),done) returning id into imp;
 return jsonb_build_object('import',imp,'changed',jsonb_array_length(done),'skipped',skipped);
end $$;

-- Anything changed since the import keeps its newer value.
create or replace function public.undo_spreadsheet_import(p_import uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare i public.spreadsheet_imports; c jsonb; t text; cols text[]; cur jsonb; n int; undone int:=0; kept int:=0; same text[];
begin
 select * into i from public.spreadsheet_imports where id=p_import and user_id=auth.uid() for update;
 if i.id is null then raise exception 'That import could not be found.'; end if;
 if i.undone_at is not null then raise exception 'That import has already been undone.'; end if;
 perform set_config('buildpath.writer','undo',true);
 for c in select e from jsonb_array_elements(i.changes) with ordinality x(e,o) order by o desc loop
  t:=c->>'table'; cols:=private.spreadsheet_columns(t);
  if cols is null then kept:=kept+1; continue; end if;
  execute format('select to_jsonb(x)-array[''updated_at''] from public.%I x where id=$1 for update',t) into cur using (c->>'id')::uuid;
  if cur is null or (t in ('change_orders','daily_logs') and cur->>'status'<>'draft') then kept:=kept+1; continue; end if;
  begin
   if c->>'op'='insert' then
    if cur-array['confidence_scores'] is distinct from (c->'after')-array['confidence_scores'] or private.record_in_use(t,(c->>'id')::uuid) then kept:=kept+1; continue; end if;
    execute format('delete from public.%I where id=$1',t) using (c->>'id')::uuid;
   else
    select array_agg(k) into same from jsonb_object_keys(c->'before') k where k=any(cols) and (cur->k) is not distinct from (c->'after'->k);
    if same is null then kept:=kept+1; continue; end if;
    execute format('update public.%I x set (%s)=row(%s) from jsonb_populate_record(null::public.%I,$2) v where x.id=$1',t,
     (select string_agg(format('%I',k),',') from unnest(same) k),(select string_agg(format('v.%I',k),',') from unnest(same) k),t) using (c->>'id')::uuid,c->'before';
   end if;
   get diagnostics n=row_count;
   -- One of two dates put back beside one a person has edited since: the record stays as it is.
   if c->>'op'<>'insert' then
    execute format('select to_jsonb(x) from public.%I x where id=$1',t) into cur using (c->>'id')::uuid;
    if not private.spreadsheet_dates_ok(t,cur,same) then raise exception 'An end date would be before its start date.'; end if;
   end if;
   if n=0 then kept:=kept+1; else undone:=undone+1; end if;
  exception when raise_exception or unique_violation or check_violation or not_null_violation or foreign_key_violation or insufficient_privilege then kept:=kept+1;
  end;
 end loop;
 perform set_config('buildpath.writer','',true);
 -- Nothing could be put back, so it stays undoable (after unlocking a field, say).
 if undone>0 then update public.spreadsheet_imports set undone_at=now() where id=p_import; end if;
 return jsonb_build_object('undone',undone,'kept',kept);
end $$;
revoke all on function public.apply_spreadsheet_import(uuid,uuid,text,text,jsonb), public.undo_spreadsheet_import(uuid) from public, anon;
grant execute on function public.apply_spreadsheet_import(uuid,uuid,text,text,jsonb), public.undo_spreadsheet_import(uuid) to authenticated;

-- Where in the document each extracted fact was found.
alter table public.extraction_candidates
 add column source_page integer check (source_page>0),
 add column source_excerpt text check (length(source_excerpt)<=1000),
 add column match_status text check (match_status in ('exact','approximate','not_found'));
comment on column public.extraction_candidates.match_status is 'Whether source_excerpt was found in the document''s own text: exact, approximate (spacing or case differs), or not_found.';
