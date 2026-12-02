-- Core, Phase 5: merge duplicates, with Unmerge. Adapted from LifePath @ f664ba8 (record_merge_history,
-- consolidate_life_records, undo_life_record_merge). See docs/LIFEPATH_CORE_PORT.md.
-- Nothing is deleted by a merge except a link that became an exact repeat, and that link is kept in
-- record_merge_history. The extra copy stays in its table, hidden, pointing at the record that was kept.

alter table public.people add column merged_into_id uuid references public.people(id) on delete set null;
alter table public.companies add column merged_into_id uuid references public.companies(id) on delete set null;
alter table public.project_events add column merged_into_id uuid references public.project_events(id) on delete set null;
create index idx_people_merged on public.people (merged_into_id) where merged_into_id is not null;
create index idx_companies_merged on public.companies (merged_into_id) where merged_into_id is not null;
create index idx_project_events_merged on public.project_events (merged_into_id) where merged_into_id is not null;

create policy "merged copies stay hidden" on public.people as restrictive for all to authenticated using (merged_into_id is null);
create policy "merged copies stay hidden" on public.companies as restrictive for all to authenticated using (merged_into_id is null);
create policy "merged copies stay hidden" on public.project_events as restrictive for all to authenticated using (merged_into_id is null);
create policy "merged copies stay hidden" on public.records as restrictive for select to authenticated using (merged_into_id is null);

-- Only the merge functions (and the foreign key) set it: they run as the owner, a request runs as authenticated.
create or replace function private.guard_merged_into() returns trigger
language plpgsql set search_path='' as $$
begin
 if current_user in ('authenticated','anon','service_role') then
  if tg_op='INSERT' then new.merged_into_id:=null; else new.merged_into_id:=old.merged_into_id; end if;
 end if;
 return new;
end $$;
create trigger aaa_guard_merged_into before insert or update on public.people for each row execute function private.guard_merged_into();
create trigger aaa_guard_merged_into before insert or update on public.companies for each row execute function private.guard_merged_into();
create trigger aaa_guard_merged_into before insert or update on public.project_events for each row execute function private.guard_merged_into();

create table public.record_merge_history (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  source_table text not null check (source_table in ('people','companies','project_events')),
  keep_id uuid not null,
  record_ids uuid[] not null,
  title text not null default '',
  reason text,
  automatic boolean not null default false,
  kept_apart boolean not null default false,
  safety boolean not null default false,
  before_state jsonb not null default '[]'::jsonb,
  after_state jsonb not null default '[]'::jsonb,
  created_by uuid,
  created_at timestamptz not null default clock_timestamp(),
  undone_at timestamptz,
  undone_by uuid,
  constraint record_merge_history_one_scope check ((project_id is null) <> (organization_id is null))
);
create index idx_record_merge_history_project on public.record_merge_history (project_id) where project_id is not null;
create index idx_record_merge_history_organization on public.record_merge_history (organization_id) where organization_id is not null;
create index idx_record_merge_history_ids on public.record_merge_history using gin (record_ids);
comment on table public.record_merge_history is 'Every merge with the rows it changed, before and after (same order; null after = removed repeat). kept_apart = a person said these are different.';
alter table public.record_merge_history enable row level security;
create policy "roles read merges" on public.record_merge_history for select to authenticated using (
  case when project_id is not null then private.can_project(project_id,'view_timeline') and (not safety or private.can_project(project_id,'view_safety'))
  else private.can_organization(organization_id,'view_people') end);
revoke all on table public.record_merge_history from public, anon, authenticated;
-- The saved rows can come from jobs a reader cannot open, so only the functions below read them.
grant select (id,project_id,organization_id,source_table,keep_id,record_ids,title,reason,automatic,kept_apart,safety,created_by,created_at,undone_at,undone_by) on public.record_merge_history to authenticated;
grant all on table public.record_merge_history to service_role;

-- Who may merge, unmerge or keep apart this kind of record.
create or replace function private.can_merge(p_table text, r jsonb) returns boolean
language sql stable security definer set search_path='' as $$
 select coalesce((select auth.role())='service_role',false) or case when p_table='project_events'
  then private.can_project((r->>'project_id')::uuid,'edit_timeline') and (coalesce(r->>'event_type','') !~* '(injur|safety|accident|incident)' or private.can_project((r->>'project_id')::uuid,'view_safety'))
  else private.can_organization((r->>'organization_id')::uuid,'manage_people') end $$;

-- Moving a link needs the same access as editing it, on every job it is on.
create or replace function private.can_move_link(t text, r jsonb) returns boolean
language sql stable security definer set search_path='' as $$
 select coalesce((select auth.role())='service_role',false) or case t
  when 'project_participants' then private.can_project((r->>'project_id')::uuid,'manage_people')
  when 'relationships' then private.can_project((r->>'project_id')::uuid,'edit_timeline')
  when 'evidence_links' then private.can_project((select e.project_id from public.evidence e where e.id=(r->>'evidence_id')::uuid),'upload_documents')
  when 'vendor_profiles' then private.can_organization((r->>'organization_id')::uuid,'manage_vendors')
  else true end $$;

create or replace function public.merge_records(p_table text, p_keep uuid, p_others uuid[], p_automatic boolean default false, p_reason text default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare
 me uuid:=(select auth.uid()); svc boolean:=coalesce((select auth.role())='service_role',false);
 ids uuid[]; k jsonb; k2 jsonb; o jsonb; rec record; row_j jsonb; nxt jsonb; scope uuid; prior text; h uuid; ptr text; col text; fill text[];
 b jsonb:='[]'::jsonb; a jsonb:='[]'::jsonb; keep_rec uuid; scores jsonb; safe boolean:=false;
begin
 if me is null and not svc then raise exception 'Please sign in.'; end if;
 if p_table not in ('people','companies','project_events') then raise exception 'That kind of record cannot be merged.'; end if;
 p_others:=array(select distinct x from unnest(p_others) x where x is not null and x<>p_keep);
 if p_keep is null or cardinality(p_others) not between 1 and 20 then raise exception 'Choose the copies to merge.'; end if;
 ids:=array[p_keep]||p_others;
 for rec in execute format('select to_jsonb(x) j from public.%I x where id=any($1) order by id for update',p_table) using ids loop
  if not private.can_merge(p_table,rec.j) then raise exception 'You do not have access to merge these.'; end if;
  if rec.j->>'merged_into_id' is not null then raise exception 'One of these is already merged.'; end if;
  if (rec.j->>'id')::uuid=p_keep then k:=rec.j; end if;
  if p_table='project_events' and coalesce(rec.j->>'event_type','') ~* '(injur|safety|accident|incident)' then safe:=true; end if;
  if scope is null then scope:=coalesce(rec.j->>'project_id',rec.j->>'organization_id')::uuid;
  elsif scope<>coalesce(rec.j->>'project_id',rec.j->>'organization_id')::uuid then raise exception 'These belong to different jobs or companies.'; end if;
  b:=b||jsonb_build_array(jsonb_build_object('t',p_table,'row',rec.j));
 end loop;
 if jsonb_array_length(b)<>cardinality(ids) then raise exception 'One of these is gone.'; end if;
 if exists(select 1 from public.locked_fields l where l.source_table=p_table and l.source_id=any(p_others)) then
  raise exception 'A copy has a locked field. Keep that copy, or unlock it first.'; end if;
 if p_table='companies' and exists(select 1 from public.locked_fields l where l.source_table='companies' and l.source_id=p_keep and l.field in ('legal_name','tax_id'))
  and exists(select 1 from public.vendor_profiles v where v.company_id=any(p_others)) then
  raise exception 'The company''s legal name or tax id is locked, so a vendor profile cannot be moved onto it.'; end if;
 if p_automatic then
  -- Undone once, or marked different by a person: never again. Two vendor profiles need a person.
  if exists(select 1 from public.record_merge_history m where (m.undone_at is not null or m.kept_apart) and m.source_table=p_table
     and (select count(*) from unnest(m.record_ids) x where x=any(ids))>=2)
   or (p_table='companies' and (select count(*) from public.vendor_profiles v where v.company_id=any(ids))>1) then return null; end if;
 end if;

 prior:=coalesce(current_setting('buildpath.writer',true),'');
 -- Moving a link does not change how sure BuildPath is of it, so nothing is rescored.
 perform set_config('buildpath.writer','undo',true);

 if p_table in ('people','companies') then
  ptr:=case p_table when 'people' then 'person_id' else 'company_id' end;
  for rec in execute format('select id, to_jsonb(x) j from public.project_participants x where %I=any($1) for update',ptr) using p_others loop
   if not private.can_move_link('project_participants',rec.j) then raise exception 'A copy is used on a job you cannot edit.'; end if;
   b:=b||jsonb_build_array(jsonb_build_object('t','project_participants','row',rec.j));
   nxt:=rec.j||jsonb_build_object(ptr,p_keep);
   if exists(select 1 from public.project_participants y where y.id<>rec.id and y.project_id=(nxt->>'project_id')::uuid
     and y.company_id is not distinct from (nxt->>'company_id')::uuid and y.person_id is not distinct from (nxt->>'person_id')::uuid and y.role is not distinct from nxt->>'role') then
    delete from public.project_participants where id=rec.id; a:=a||jsonb_build_array(null::jsonb);
   else
    execute format('update public.project_participants set %I=$1 where id=$2',ptr) using p_keep,rec.id;
    a:=a||jsonb_build_array(jsonb_build_object('t','project_participants','row',nxt));
   end if;
  end loop;
 end if;
 if p_table='companies' then
  for rec in select id, organization_id, company_id from public.vendor_profiles where company_id=any(p_others) for update loop
   if not private.can_move_link('vendor_profiles',to_jsonb(rec)) then raise exception 'A copy has a vendor profile you cannot edit.'; end if;
   b:=b||jsonb_build_array(jsonb_build_object('t','vendor_profiles','row',to_jsonb(rec)));
   update public.vendor_profiles set company_id=p_keep where id=rec.id;
   a:=a||jsonb_build_array(jsonb_build_object('t','vendor_profiles','row',to_jsonb(rec)||jsonb_build_object('company_id',p_keep)));
  end loop;
  for rec in select id, company_id from public.people where company_id=any(p_others) for update loop
   b:=b||jsonb_build_array(jsonb_build_object('t','people_company','row',to_jsonb(rec)));
   update public.people set company_id=p_keep where id=rec.id;
   a:=a||jsonb_build_array(jsonb_build_object('t','people_company','row',to_jsonb(rec)||jsonb_build_object('company_id',p_keep)));
  end loop;
 end if;
 for rec in select r.id, to_jsonb(r) j from public.relationships r
   where (private.record_source_table(r.from_type)=p_table and r.from_id=any(p_others)) or (private.record_source_table(r.to_type)=p_table and r.to_id=any(p_others)) for update loop
  if not private.can_move_link('relationships',rec.j) then raise exception 'A copy is linked on a job you cannot edit.'; end if;
  nxt:=rec.j;
  if private.record_source_table(nxt->>'from_type')=p_table and (nxt->>'from_id')::uuid=any(p_others) then nxt:=nxt||jsonb_build_object('from_id',p_keep); end if;
  if private.record_source_table(nxt->>'to_type')=p_table and (nxt->>'to_id')::uuid=any(p_others) then nxt:=nxt||jsonb_build_object('to_id',p_keep); end if;
  b:=b||jsonb_build_array(jsonb_build_object('t','relationships','row',rec.j));
  if (nxt->>'from_id'=nxt->>'to_id' and private.record_source_table(nxt->>'from_type') is not distinct from private.record_source_table(nxt->>'to_type'))
   or exists(select 1 from public.relationships y where y.id<>rec.id and y.project_id=(nxt->>'project_id')::uuid and y.from_type=nxt->>'from_type' and y.from_id=(nxt->>'from_id')::uuid
     and y.relationship_type=nxt->>'relationship_type' and y.to_type=nxt->>'to_type' and y.to_id=(nxt->>'to_id')::uuid) then
   delete from public.relationships where id=rec.id; a:=a||jsonb_build_array(null::jsonb);
  else
   update public.relationships set from_id=(nxt->>'from_id')::uuid, to_id=(nxt->>'to_id')::uuid where id=rec.id;
   a:=a||jsonb_build_array(jsonb_build_object('t','relationships','row',nxt));
  end if;
 end loop;
 for rec in select to_jsonb(l) j from public.evidence_links l where private.record_source_table(l.entity_type)=p_table and l.entity_id=any(p_others) for update loop
  if not private.can_move_link('evidence_links',rec.j) then raise exception 'A copy has documents on a job you cannot edit.'; end if;
  nxt:=rec.j||jsonb_build_object('entity_id',p_keep);
  b:=b||jsonb_build_array(jsonb_build_object('t','evidence_links','row',rec.j));
  if exists(select 1 from public.evidence_links y where y.evidence_id=(nxt->>'evidence_id')::uuid and y.entity_type=nxt->>'entity_type' and y.entity_id=p_keep and y.relationship=nxt->>'relationship') then
   delete from public.evidence_links where evidence_id=(rec.j->>'evidence_id')::uuid and entity_type=rec.j->>'entity_type' and entity_id=(rec.j->>'entity_id')::uuid and relationship=rec.j->>'relationship';
   a:=a||jsonb_build_array(null::jsonb);
  else
   update public.evidence_links set entity_id=p_keep where evidence_id=(rec.j->>'evidence_id')::uuid and entity_type=rec.j->>'entity_type' and entity_id=(rec.j->>'entity_id')::uuid and relationship=rec.j->>'relationship';
   a:=a||jsonb_build_array(jsonb_build_object('t','evidence_links','row',nxt));
  end if;
 end loop;

 -- Blank fields on the kept copy are filled from the others, each keeping its own score.
 fill:=case p_table when 'people' then array['first_name','last_name','email','phone','title','company_id'] when 'companies' then array['company_type']
  else array['description','end_at','cost_impact','schedule_impact_days'] end;
 k2:=k; scores:=case when jsonb_typeof(k->'confidence_scores')='object' then k->'confidence_scores' else '{}'::jsonb end;
 for rec in select e.value->'row' j from jsonb_array_elements(b) e where e.value->>'t'=p_table and (e.value->'row'->>'id')::uuid<>p_keep loop
  o:=rec.j;
  if p_table='people' and (o->>'company_id')::uuid is not null and exists(select 1 from public.companies c where c.id=(o->>'company_id')::uuid and c.merged_into_id is not null) then o:=o||jsonb_build_object('company_id',null); end if;
  foreach col in array fill loop
   if coalesce(k2->>col,'')='' and coalesce(o->>col,'')<>'' then
    k2:=k2||jsonb_build_object(col,o->col);
    if private.confidence_field_key(p_table,col) is not null then
     scores:=scores||jsonb_build_object(private.confidence_field_key(p_table,col),
      coalesce(o->'confidence_scores'->private.confidence_field_key(p_table,col),o->'confidence_scores'->'*',
       jsonb_build_object('s',private.confidence_row_legacy(p_table,o),'src','legacy')));
    end if;
   end if;
  end loop;
 end loop;
 if k2<>k then
  k2:=k2||jsonb_build_object('confidence_scores',scores);
  for col in select unnest(fill||array['confidence_scores']) loop
   if (k2->col) is distinct from (k->col) then
    execute format('update public.%I t set %I=(jsonb_populate_record(null::public.%I,$1)).%I where id=$2',p_table,col,p_table,col) using k2,p_keep;
   end if;
  end loop;
  execute format('select to_jsonb(x) from public.%I x where id=$1',p_table) into k2 using p_keep;
  update public.record_fact_history set via='auto' where source_table=p_table and source_id=p_keep and via='undo' and created_at>=transaction_timestamp();
 end if;

 execute format('update public.%I set merged_into_id=$1 where id=any($2)',p_table) using p_keep,p_others;
 select id into keep_rec from public.records where source_table=p_table and source_id=p_keep;
 update public.records set merged_into_id=keep_rec where source_table=p_table and source_id=any(p_others);
 perform set_config('buildpath.writer',prior,true);

 insert into public.record_merge_history(project_id,organization_id,source_table,keep_id,record_ids,title,reason,automatic,safety,before_state,after_state,created_by)
 values(case when p_table='project_events' then scope end,case when p_table<>'project_events' then scope end,p_table,p_keep,ids,
  left(coalesce(private.record_shape(p_table,k2)->>'title',''),300),left(p_reason,300),p_automatic,safe,b,
  -- The kept copy as it is now, then the moved links in the same order as before_state.
  jsonb_build_object('keep',k2,'rows',a),me) returning id into h;
 if p_automatic then
  insert into public.automation_log(project_id,organization_id,user_id,kind,title,detail,source,record_table,record_id,needs,safety,undo)
  values(case when p_table='project_events' then scope end,case when p_table<>'project_events' then scope end,me,'record.merge',
   left('Merged '||cardinality(ids)||' copies of '||coalesce(private.record_shape(p_table,k2)->>'title','a record'),300),left(p_reason,300),'auto_merge',p_table,p_keep,'view_timeline',safe,
   jsonb_build_array(jsonb_build_object('op','rpc','fn','undo_record_merge','args',jsonb_build_object('p_id',h))));
 end if;
 return h;
end $$;

create or replace function public.undo_record_merge(p_id uuid) returns void
language plpgsql security definer set search_path='' as $$
declare
 me uuid:=(select auth.uid()); svc boolean:=coalesce((select auth.role())='service_role',false); h public.record_merge_history%rowtype;
 rec record; t text; bj jsonb; aj jsonb; cur jsonb; keep_b jsonb; keep_a jsonb; col text; others uuid[]; prior text; n int; names text; restored boolean:=false;
begin
 if me is null and not svc then raise exception 'Please sign in.'; end if;
 select * into h from public.record_merge_history where id=p_id and not kept_apart for update;
 if not found then raise exception 'That merge could not be found.'; end if;
 select e.value->'row' into keep_b from jsonb_array_elements(h.before_state) e where e.value->>'t'=h.source_table and (e.value->'row'->>'id')::uuid=h.keep_id;
 if not private.can_merge(h.source_table,keep_b) or (h.safety and not svc and not private.can_project(h.project_id,'view_safety')) then raise exception 'You do not have access to undo that merge.'; end if;
 if h.undone_at is not null then raise exception 'That merge has already been undone.'; end if;
 others:=array_remove(h.record_ids,h.keep_id);
 execute format('select to_jsonb(x) from public.%I x where id=$1 for update',h.source_table) into cur using h.keep_id;
 if cur is null then raise exception 'The record these were merged into is gone.'; end if;
 -- Newest first: a later merge that moved the same link or person is undone before this one, or a link would be left behind.
 if exists(select 1 from public.record_merge_history m, jsonb_array_elements(m.before_state) l, jsonb_array_elements(h.before_state) e
   where m.id<>h.id and m.undone_at is null and not m.kept_apart and m.created_at>h.created_at
    and coalesce(m.organization_id,(select p.organization_id from public.projects p where p.id=m.project_id))
      =coalesce(h.organization_id,(select p.organization_id from public.projects p where p.id=h.project_id))
    and l.value->'row'->>'id'=e.value->'row'->>'id'
    and replace(l.value->>'t','people_company','people')=replace(e.value->>'t','people_company','people')) then
  raise exception 'A later merge changed the same records. Undo that one first.'; end if;
 -- As they are now too: an event can have become a safety incident since.
 if not private.can_merge(h.source_table,cur) then raise exception 'You do not have access to undo that merge.'; end if;
 for rec in execute format('select to_jsonb(x) j from public.%I x where id=any($1) order by id for update',h.source_table) using others loop
  if not private.can_merge(h.source_table,rec.j) then raise exception 'You do not have access to undo that merge.'; end if;
 end loop;
 if cur->>'merged_into_id' is not null then raise exception 'This was merged again later. Undo that merge first.'; end if;
 execute format('select count(*) from (select 1 from public.%I where id=any($1) and merged_into_id=$2 for update) x',h.source_table) into n using others,h.keep_id;
 if n<>cardinality(others) then raise exception 'One of the merged copies is gone, so this cannot be undone.'; end if;
 for rec in select e.value v from jsonb_array_elements(h.before_state) e where e.value->>'t' not in (h.source_table,'people_company') loop
  if not private.can_move_link(rec.v->>'t',rec.v->'row') then raise exception 'This merge moved links on a job you cannot edit.'; end if;
 end loop;
 for rec in select e.value v from jsonb_array_elements(h.before_state) e where e.value->>'t' in ('project_participants','vendor_profiles','relationships','people_company') loop
  t:=case rec.v->>'t' when 'people_company' then 'people' else rec.v->>'t' end;
  execute format('select to_jsonb(x) from public.%I x where id=$1 for update',t) into bj using (rec.v->'row'->>'id')::uuid;
  if bj is not null and not (case when t='people' then private.can_merge('people',bj) else private.can_move_link(t,bj) end) then
   raise exception 'This merge moved links on a job you cannot edit.'; end if;
 end loop;

 prior:=coalesce(current_setting('buildpath.writer',true),'');
 perform set_config('buildpath.writer','undo',true);
 execute format('update public.%I set merged_into_id=null where id=any($1)',h.source_table) using others;
 update public.records set merged_into_id=null where source_table=h.source_table and source_id=any(others);

 -- Every moved link back where it was, unless someone has pointed it somewhere else since.
 for rec in
  select b.v bv, h.after_state->'rows'->((row_number() over (order by b.n)-1)::int) av
   from (select e.value v, e.ordinality n from jsonb_array_elements(h.before_state) with ordinality e
          where e.ordinality>cardinality(h.record_ids)) b order by b.n
 loop
  t:=rec.bv->>'t'; bj:=rec.bv->'row'; aj:=rec.av->'row';
  begin
   if rec.av is null or jsonb_typeof(rec.av)='null' then
    select string_agg(quote_ident(a.attname),',') into names from pg_catalog.pg_attribute a where a.attrelid=format('public.%I',t)::regclass and a.attnum>0 and not a.attisdropped and a.attgenerated='';
    execute format('insert into public.%I(%s) select %s from jsonb_populate_record(null::public.%I,$1) on conflict do nothing',t,names,names,t) using bj;
   elsif t='project_participants' then
    update public.project_participants x set company_id=(bj->>'company_id')::uuid, person_id=(bj->>'person_id')::uuid
     where x.id=(bj->>'id')::uuid and x.company_id is not distinct from (aj->>'company_id')::uuid and x.person_id is not distinct from (aj->>'person_id')::uuid;
   elsif t='vendor_profiles' then
    update public.vendor_profiles x set company_id=(bj->>'company_id')::uuid where x.id=(bj->>'id')::uuid and x.company_id=(aj->>'company_id')::uuid;
   elsif t='people_company' then
    update public.people x set company_id=(bj->>'company_id')::uuid where x.id=(bj->>'id')::uuid and x.company_id=(aj->>'company_id')::uuid;
   elsif t='relationships' then
    update public.relationships x set from_id=(bj->>'from_id')::uuid, to_id=(bj->>'to_id')::uuid
     where x.id=(bj->>'id')::uuid and x.from_id=(aj->>'from_id')::uuid and x.to_id=(aj->>'to_id')::uuid;
   elsif t='evidence_links' then
    update public.evidence_links x set entity_id=(bj->>'entity_id')::uuid
     where x.evidence_id=(aj->>'evidence_id')::uuid and x.entity_type=aj->>'entity_type' and x.entity_id=(aj->>'entity_id')::uuid and x.relationship=aj->>'relationship';
   end if;
  exception when foreign_key_violation then null; -- the document or job it belonged to has since been deleted
  when unique_violation then null; -- someone has made that same link again
  end;
 end loop;

 -- Fields the merge filled in go back to blank, unless a person has changed them.
 keep_a:=h.after_state->'keep';
 for col in select e.key from jsonb_each(keep_a) e where (keep_b->e.key) is distinct from e.value and e.key not in ('confidence_scores','merged_into_id','updated_at') loop
  if (cur->col) is not distinct from (keep_a->col) then
   execute format('update public.%I t set %I=(jsonb_populate_record(null::public.%I,$1)).%I where id=$2',h.source_table,col,h.source_table,col) using keep_b,h.keep_id;
   restored:=true;
  end if;
 end loop;
 if restored and (cur->'confidence_scores') is not distinct from (keep_a->'confidence_scores') then
  execute format('update public.%I t set confidence_scores=(jsonb_populate_record(null::public.%I,$1)).confidence_scores where id=$2',h.source_table,h.source_table) using keep_b,h.keep_id;
 end if;
 perform set_config('buildpath.writer',prior,true);
 update public.record_merge_history set undone_at=now(), undone_by=me where id=h.id;
 update public.automation_log set undone_at=now() where undone_at is null and record_table=h.source_table and record_id=h.keep_id
  and undo=jsonb_build_array(jsonb_build_object('op','rpc','fn','undo_record_merge','args',jsonb_build_object('p_id',h.id)));
end $$;

-- "These are different": never merged automatically or suggested again.
create or replace function public.keep_records_apart(p_table text, p_ids uuid[]) returns void
language plpgsql security definer set search_path='' as $$
declare rec record; n int:=0; scope uuid; first uuid; safe boolean:=false;
begin
 if p_table not in ('people','companies','project_events') then raise exception 'That kind of record cannot be merged.'; end if;
 p_ids:=array(select distinct x from unnest(p_ids) x where x is not null);
 if cardinality(p_ids) not between 2 and 20 then raise exception 'Choose the copies.'; end if;
 for rec in execute format('select to_jsonb(x) j from public.%I x where id=any($1)',p_table) using p_ids loop
  if not private.can_merge(p_table,rec.j) then raise exception 'You do not have access to change these.'; end if;
  if scope is not null and scope<>coalesce(rec.j->>'project_id',rec.j->>'organization_id')::uuid then raise exception 'These belong to different jobs or companies.'; end if;
  scope:=coalesce(rec.j->>'project_id',rec.j->>'organization_id')::uuid; first:=coalesce(first,(rec.j->>'id')::uuid); n:=n+1;
  safe:=safe or (p_table='project_events' and coalesce(rec.j->>'event_type','') ~* '(injur|safety|accident|incident)');
 end loop;
 if n<>cardinality(p_ids) then raise exception 'One of these is gone.'; end if;
 insert into public.record_merge_history(project_id,organization_id,source_table,keep_id,record_ids,kept_apart,safety,created_by)
 values(case when p_table='project_events' then scope end,case when p_table<>'project_events' then scope end,p_table,first,p_ids,true,safe,(select auth.uid()));
end $$;

revoke all on function private.guard_merged_into() from public, anon, authenticated, service_role;
revoke all on function private.can_merge(text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.can_move_link(text,jsonb) from public, anon, authenticated, service_role;
revoke all on function public.merge_records(text,uuid,uuid[],boolean,text) from public, anon;
revoke all on function public.undo_record_merge(uuid) from public, anon;
revoke all on function public.keep_records_apart(text,uuid[]) from public, anon;
grant execute on function public.merge_records(text,uuid,uuid[],boolean,text), public.undo_record_merge(uuid), public.keep_records_apart(text,uuid[]) to authenticated, service_role;
