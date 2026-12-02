-- Core, Phase 3: automatic changes made safe.
-- Adapted from LifePath @ f664ba8 (automation_log, automation_feedback, record_fact_evidence, record_fact_history,
-- fact_disagreements). See docs/LIFEPATH_CORE_PORT.md.
--
-- 1. automation_log: one row per automatic change, with the steps that undo it. The database writes these rows
--    itself (private.track_changes), from the write it just saw. LifePath's app code writes them, which is safe
--    with one owner; on a job with several people an app-written Undo could be planted by one person for another
--    to press. So nobody can insert here: an Undo only ever reverses a write that really happened.
-- 2. automation_feedback: what a person undid or corrected on a job, so the same guess is not made twice.
-- 3. record_fact_history / record_fact_evidence: every change to a scored field, with who or what made it, its score
--    and the document it came from; and the current standing of each field.
-- 4. fact_disagreements: a different value the confidence gate refused, kept for a person to pick from. This
--    replaces the do-nothing private.confidence_note_disagreement from Phase 1.
--
-- Additive only.

-- 1. The log ---------------------------------------------------------------------------------------------------------
create table public.automation_log (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  user_id uuid,
  kind text not null,
  title text not null,
  detail text,
  href text,
  source text,
  batch_id uuid,
  record_table text,
  record_id uuid,
  needs text not null default 'view_timeline',
  safety boolean not null default false,
  undo jsonb not null default '[]'::jsonb,
  feedback_kind text,
  feedback_key text,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by uuid,
  constraint automation_log_one_scope check ((project_id is null) <> (organization_id is null))
);
create index idx_automation_log_project on public.automation_log (project_id, created_at desc) where project_id is not null;
create index idx_automation_log_organization on public.automation_log (organization_id, created_at desc) where organization_id is not null;
create index idx_automation_log_batch on public.automation_log (batch_id) where batch_id is not null;
comment on table public.automation_log is 'Every automatic change, with the steps that undo it. Written only by the database (private.track_changes).';
comment on column public.automation_log.needs is 'The capability the changed record needs to be read; the log row needs it too.';

create table public.automation_feedback (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid default auth.uid(),
  kind text not null,
  subject_key text not null,
  decision text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint automation_feedback_decision_check check (decision in ('rejected','corrected','accepted','skipped')),
  constraint automation_feedback_key unique (project_id, kind, subject_key)
);
comment on table public.automation_feedback is 'What people undid or corrected on a job, so the same automatic guess is not repeated.';

-- 2. Field history ---------------------------------------------------------------------------------------------------
create table public.record_fact_history (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  source_table text not null,
  source_id uuid not null,
  field text not null,
  before_value jsonb,
  after_value jsonb,
  before_score smallint,
  before_source text,
  after_score smallint,
  after_source text,
  via text not null,
  document_id uuid references public.evidence(id) on delete set null,
  changed_by uuid,
  created_at timestamptz not null default now(),
  constraint record_fact_history_one_scope check ((project_id is null) <> (organization_id is null)),
  constraint record_fact_history_via_check check (via in ('person','auto','undo','service'))
);
create index idx_record_fact_history_record on public.record_fact_history (source_table, source_id, created_at desc);
create index idx_record_fact_history_project on public.record_fact_history (project_id, created_at desc) where project_id is not null;
comment on table public.record_fact_history is 'Every change to a scored field: the value before and after, who or what made it, its score and its document.';

create table public.record_fact_evidence (
  source_table text not null,
  source_id uuid not null,
  field text not null,
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  value jsonb,
  score smallint,
  source text,
  document_id uuid references public.evidence(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (source_table, source_id, field),
  constraint record_fact_evidence_one_scope check ((project_id is null) <> (organization_id is null))
);
comment on table public.record_fact_evidence is 'Where each scored field''s current value came from: its source, score and document.';

create table public.fact_disagreements (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  source_table text not null,
  source_id uuid not null,
  field text not null,
  stored_value jsonb,
  stored_score smallint not null check (stored_score between 1 and 10),
  stored_source text,
  incoming_value jsonb,
  incoming_score smallint not null check (incoming_score between 1 and 10),
  incoming_source text not null,
  found_at timestamptz not null default now(),
  dismissed_at timestamptz,
  dismissed_value jsonb,
  dismissed_by uuid,
  constraint fact_disagreements_one_scope check ((project_id is null) <> (organization_id is null)),
  constraint fact_disagreements_key unique (source_table, source_id, field, incoming_source)
);
create index idx_fact_disagreements_project on public.fact_disagreements (project_id, found_at desc) where project_id is not null;
comment on table public.fact_disagreements is 'A different value an automatic writer offered and the confidence gate refused, kept for a person to pick from.';

-- 3. What the database sees ------------------------------------------------------------------------------------------
-- A stable key for "this guess about these things", so a rejected guess is not repeated.
-- Mirrors feedbackKeyFor in lib/core/automation.ts.
create or replace function private.automation_feedback_key(tbl text, r jsonb) returns text
language sql immutable set search_path='' as $$
 select left(case tbl
  when 'project_events' then lower(btrim(coalesce(r->>'title','')))||'|'||left(coalesce(r->>'start_at',''),10)
  when 'extraction_candidates' then coalesce(nullif(r->>'candidate_key',''),r->>'candidate_type','')||'|'||
    lower(btrim(coalesce(nullif(r->'proposed_value'->>'title',''),nullif(r->'proposed_value'->>'name',''),nullif(r->'proposed_value'->>'summary',''),'')))
  when 'relationships' then coalesce(r->>'from_type','')||':'||coalesce(r->>'from_id','')||'|'||coalesce(r->>'relationship_type','')||'|'||coalesce(r->>'to_type','')||':'||coalesce(r->>'to_id','')
  when 'evidence_links' then coalesce(r->>'evidence_id','')||'|'||coalesce(r->>'entity_type','')||':'||coalesce(r->>'entity_id','')||'|'||coalesce(r->>'relationship','')
  else null end,500) $$;

create or replace function private.track_changes() returns trigger
language plpgsql security definer set search_path='' as $$
declare
 w jsonb:=private.declared_writer(); mode text; hdr text; me uuid:=(select auth.uid());
 scored boolean:=tg_table_name in ('project_events','change_orders','daily_logs','people','companies');
 j jsonb:=case when tg_op='DELETE' then to_jsonb(old) else to_jsonb(new) end;
 oldj jsonb:=case when tg_op='INSERT' then null else to_jsonb(old) end;
 proj uuid; org uuid; ident jsonb; src text; doc uuid; batch uuid; raw text;
 scores jsonb; oscores jsonb; k text; cols text[]; col text; cur jsonb; nxt jsonb;
 changed text[]:='{}'; restore jsonb:='{}'::jsonb; became jsonb:='{}'::jsonb; gate jsonb:='{}'::jsonb; undo jsonb; title text; detail text; needs text; safety boolean:=false; pv jsonb; shape jsonb;
 b_s int; b_src text; a_s int; a_src text;
 bookkeeping text[]:=array['updated_at','created_at','confidence_scores','confidence_score','confidence_source','from_record_id','to_record_id','record_id','evidence_record_id','generated'];
begin
 if w is not null then mode:=w->>'mode';
 else
  begin hdr:=coalesce(nullif(current_setting('request.headers',true),'')::json->>'x-buildpath-edit','');
  exception when others then hdr:=''; end;
  mode:=case when coalesce(current_setting('buildpath.user_edit',true),'')='on' or hdr='user' or me is not null then 'person' else 'service' end;
 end if;
 src:=coalesce(w->>'source',case mode when 'person' then 'team' else mode end);

 -- Where it belongs.
 proj:=(j->>'project_id')::uuid; org:=case when proj is null then (j->>'organization_id')::uuid end;
 if tg_table_name='evidence_links' then select e.project_id into proj from public.evidence e where e.id=(j->>'evidence_id')::uuid; end if;

 -- A record's history goes with it.
 if tg_op='DELETE' and scored then
  delete from public.record_fact_history where source_table=tg_table_name and source_id=old.id;
  delete from public.record_fact_evidence where source_table=tg_table_name and source_id=old.id;
  delete from public.fact_disagreements where source_table=tg_table_name and source_id=old.id;
 end if;
 if proj is null and org is null then return coalesce(new,old); end if;
 -- A job or company being deleted takes its records with it: nothing to note, and nothing to note it against.
 if proj is not null and not exists(select 1 from public.projects x where x.id=proj) then return coalesce(new,old); end if;
 if org is not null and not exists(select 1 from public.organizations x where x.id=org) then return coalesce(new,old); end if;

 -- The document an automatic writer named ("document:<evidence id>"), when it is one.
 if w->>'source' ~ ':[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
  select e.id into doc from public.evidence e where e.id=right(w->>'source',36)::uuid;
 end if;

 -- Field history: every scored field this write changed.
 if scored and tg_op<>'DELETE' then
  scores:=coalesce(j->'confidence_scores','{}'::jsonb); if jsonb_typeof(scores)<>'object' then scores:='{}'::jsonb; end if;
  if tg_op='INSERT' then
   insert into public.record_fact_history(project_id,organization_id,source_table,source_id,field,after_score,after_source,via,document_id,changed_by)
   values(proj,org,tg_table_name,new.id,'*',case when (scores->'*'->>'s') ~ '^\d+$' then (scores->'*'->>'s')::int end,coalesce(scores->'*'->>'src',src),mode,doc,me);
  else
   oscores:=coalesce(oldj->'confidence_scores','{}'::jsonb); if jsonb_typeof(oscores)<>'object' then oscores:='{}'::jsonb; end if;
   for k, cols in
    select private.confidence_field_key(tg_table_name,e.key) fk, array_agg(e.key order by e.key)
      from jsonb_each(j) e where private.confidence_field_key(tg_table_name,e.key) is not null and (oldj ? e.key) group by 1
   loop
    cur:='{}'::jsonb; nxt:='{}'::jsonb;
    foreach col in array cols loop cur:=cur||jsonb_build_object(col,oldj->col); nxt:=nxt||jsonb_build_object(col,j->col); end loop;
    if cur=nxt then continue; end if;
    b_s:=case when (oscores->k->>'s') ~ '^\d+$' then (oscores->k->>'s')::int when (oscores->'*'->>'s') ~ '^\d+$' then (oscores->'*'->>'s')::int end;
    b_src:=coalesce(oscores->k->>'src',oscores->'*'->>'src');
    a_s:=case when (scores->k->>'s') ~ '^\d+$' then (scores->k->>'s')::int when (scores->'*'->>'s') ~ '^\d+$' then (scores->'*'->>'s')::int end;
    a_src:=coalesce(scores->k->>'src',scores->'*'->>'src',src);
    insert into public.record_fact_history(project_id,organization_id,source_table,source_id,field,before_value,after_value,before_score,before_source,after_score,after_source,via,document_id,changed_by)
    values(proj,org,tg_table_name,new.id,k,cur,nxt,b_s,b_src,a_s,a_src,mode,doc,me);
    insert into public.record_fact_evidence as f (source_table,source_id,field,project_id,organization_id,value,score,source,document_id)
    values(tg_table_name,new.id,k,proj,org,nxt,a_s,a_src,doc)
    on conflict (source_table,source_id,field) do update set value=excluded.value,score=excluded.score,source=excluded.source,document_id=excluded.document_id,updated_at=now();
    -- A person changing what an automatic writer put there is a correction worth remembering.
    if mode='person' and proj is not null and b_s is not null and b_s<8 and coalesce(b_src,'') not in ('team','team_confirm','client','subcontractor','legacy') then
     insert into public.automation_feedback as fb (project_id,user_id,kind,subject_key,decision,detail)
     values(proj,me,'correction:'||tg_table_name||'.'||k,new.id::text,'corrected',jsonb_build_object('before',cur,'after',nxt,'before_source',b_src))
     on conflict (project_id,kind,subject_key) do update set decision='corrected',detail=excluded.detail,user_id=excluded.user_id,created_at=now();
    end if;
   end loop;
  end if;
 end if;

 -- The log: only what an automatic writer did.
 if mode<>'auto' then return coalesce(new,old); end if;
 ident:=case when tg_table_name='evidence_links'
  then jsonb_build_object('evidence_id',j->'evidence_id','entity_type',j->'entity_type','entity_id',j->'entity_id','relationship',j->'relationship')
  else jsonb_build_object('id',j->'id') end;
 -- Once a person has sent, approved, finalized or accepted it, an Undo no longer applies.
 if tg_table_name in ('change_orders','daily_logs','extraction_candidates') then gate:=jsonb_build_object('only_if',jsonb_build_object('status',j->'status')); end if;
 if tg_op='INSERT' then
  undo:=jsonb_build_array(jsonb_build_object('op','delete','table',tg_table_name,'match',ident)||gate);
 elsif tg_op='DELETE' then
  undo:=jsonb_build_array(jsonb_build_object('op','insert','table',tg_table_name,'row',oldj-array['from_record_id','to_record_id','record_id','evidence_record_id']));
 else
  for col in select e.key from jsonb_each(j) e where not (e.key=any(bookkeeping)) and (oldj->e.key) is distinct from e.value order by e.key loop
   changed:=changed||col; restore:=restore||jsonb_build_object(col,oldj->col); became:=became||jsonb_build_object(col,j->col);
  end loop;
  if cardinality(changed)=0 then return new; end if;  -- the gate kept everything: nothing happened
  undo:=jsonb_build_array(jsonb_build_object('op','update','table',tg_table_name,'match',ident,'set',restore,'expect',became)||gate);
  detail:='Changed: '||replace(array_to_string(changed,', '),'_',' ');
 end if;

 shape:=private.record_shape(tg_table_name,j); pv:=j->'proposed_value';
 title:=case
  when shape is not null then shape->>'title'
  when tg_table_name='extraction_candidates' then coalesce(nullif(pv->>'title',''),nullif(pv->>'name',''),nullif(pv->>'summary',''),replace(coalesce(j->>'candidate_type','suggestion'),'_',' '))
  when tg_table_name='relationships' then replace(coalesce(j->>'relationship_type','link'),'_',' ')
  else replace(coalesce(j->>'relationship','link'),'_',' ') end;
 needs:=case tg_table_name when 'change_orders' then 'view_costs' when 'daily_logs' then 'view_field'
  when 'extraction_candidates' then 'view_documents' when 'evidence_links' then 'view_documents' else 'view_timeline' end;
 safety:=coalesce(shape->>'visibility','')='safety' or (tg_table_name='extraction_candidates' and coalesce(pv::text,'') ~* '(injur|accident|safety incident)');

 raw:=nullif(coalesce(current_setting('buildpath.batch',true),''),'');
 if raw is null then
  begin raw:=nullif(coalesce(nullif(current_setting('request.headers',true),'')::json->>'x-buildpath-batch',''),'');
  exception when others then raw:=null; end;
 end if;
 if raw ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then batch:=raw::uuid;
 else batch:=md5(txid_current()::text||':'||pg_backend_pid()::text||':'||transaction_timestamp()::text)::uuid; end if;

 insert into public.automation_log(project_id,organization_id,user_id,kind,title,detail,source,batch_id,record_table,record_id,needs,safety,undo,feedback_kind,feedback_key)
 values(proj,org,me,tg_table_name||'.'||lower(tg_op),left(coalesce(nullif(title,''),'Automatic change'),300),detail,w->>'source',batch,
        tg_table_name,case when j ? 'id' then (j->>'id')::uuid end,needs,safety,undo,
        case when tg_op='INSERT' and private.automation_feedback_key(tg_table_name,j) is not null then tg_table_name end,
        case when tg_op='INSERT' then private.automation_feedback_key(tg_table_name,j) end);
 return coalesce(new,old);
end $$;

create trigger zy_track_changes after insert or update or delete on public.project_events        for each row execute function private.track_changes();
create trigger zy_track_changes after insert or update or delete on public.change_orders         for each row execute function private.track_changes();
create trigger zy_track_changes after insert or update or delete on public.daily_logs            for each row execute function private.track_changes();
create trigger zy_track_changes after insert or update or delete on public.extraction_candidates for each row execute function private.track_changes();
create trigger zy_track_changes after insert or update or delete on public.people                for each row execute function private.track_changes();
create trigger zy_track_changes after insert or update or delete on public.companies             for each row execute function private.track_changes();
create trigger zy_track_changes after insert or update or delete on public.relationships         for each row execute function private.track_changes();
create trigger zy_track_changes after insert or update or delete on public.evidence_links        for each row execute function private.track_changes();

-- Marking a change undone: only that, only once, and stamped with who did it.
create or replace function private.automation_log_undone() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if old.undone_at is not null then new.undone_at:=old.undone_at; new.undone_by:=old.undone_by;
 elsif new.undone_at is not null then new.undone_at:=now(); new.undone_by:=(select auth.uid()); end if;
 return new;
end $$;
create trigger aaa_automation_log_undone before update on public.automation_log for each row execute function private.automation_log_undone();

-- 4. Disagreements (rule 7): Phase 1 left this doing nothing ------------------------------------------------------------
create or replace function private.confidence_note_disagreement(tbl text, r jsonb, k text, cur jsonb, cur_score integer, cur_src text, nxt jsonb, nxt_score integer, nxt_src text)
returns void language plpgsql security definer set search_path='' as $$
declare proj uuid:=(r->>'project_id')::uuid; org uuid;
begin
 if tbl not in ('project_events','change_orders','daily_logs','people','companies') or private.confidence_blank(nxt) or (r->>'id') is null then return; end if;
 if proj is null then org:=(r->>'organization_id')::uuid; end if;
 if proj is null and org is null then return; end if;
 insert into public.fact_disagreements as d (project_id,organization_id,source_table,source_id,field,stored_value,stored_score,stored_source,incoming_value,incoming_score,incoming_source)
 values(proj,org,tbl,(r->>'id')::uuid,k,cur,greatest(1,least(10,coalesce(cur_score,3))),cur_src,nxt,greatest(1,least(10,coalesce(nxt_score,1))),coalesce(nxt_src,'ai_guess'))
 on conflict (source_table,source_id,field,incoming_source) do update
  set stored_value=excluded.stored_value,stored_score=excluded.stored_score,stored_source=excluded.stored_source,
      incoming_value=excluded.incoming_value,incoming_score=excluded.incoming_score,found_at=now();
end $$;

-- Answering one: stamped with who and when.
create or replace function private.fact_disagreement_answered() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.dismissed_at is null then new.dismissed_by:=null;
 elsif new.dismissed_at is distinct from old.dismissed_at then new.dismissed_at:=now(); new.dismissed_by:=(select auth.uid()); end if;
 return new;
end $$;
create trigger aaa_fact_disagreement_answered before update on public.fact_disagreements for each row execute function private.fact_disagreement_answered();

-- 5. Access ----------------------------------------------------------------------------------------------------------
create or replace function private.can_read_change(p_project uuid, p_organization uuid, p_needs text, p_safety boolean) returns boolean
language sql stable set search_path='' as $$
 select case when p_project is not null then
   private.can_project(p_project,'view_timeline') and private.can_project(p_project,p_needs) and (not p_safety or private.can_project(p_project,'view_safety'))
  else private.can_organization(p_organization,'view_people') end $$;

-- Who may answer a disagreement or undo a change: whoever may edit the kind of record it is about.
create or replace function private.can_edit_fact(p_project uuid, p_organization uuid, p_table text) returns boolean
language sql stable set search_path='' as $$
 select case when p_project is not null then
   private.can_project(p_project, case p_table when 'project_events' then 'edit_timeline' when 'relationships' then 'edit_timeline'
     when 'daily_logs' then 'view_field' when 'extraction_candidates' then 'upload_documents' when 'evidence_links' then 'upload_documents'
     else 'manage_project' end)
  else private.can_organization(p_organization,'manage_people') end $$;

alter table public.automation_log enable row level security;
alter table public.automation_feedback enable row level security;
alter table public.record_fact_history enable row level security;
alter table public.record_fact_evidence enable row level security;
alter table public.fact_disagreements enable row level security;

create policy "roles read changes" on public.automation_log for select to authenticated
  using (private.can_read_change(project_id, organization_id, needs, safety));
-- The steps of an Undo run as the person pressing it, under their own access; this only records that it was done.
create policy "editors mark changes undone" on public.automation_log for update to authenticated
  using (private.can_read_change(project_id, organization_id, needs, safety)
    and (user_id=(select auth.uid()) or private.can_edit_fact(project_id, organization_id, coalesce(record_table,''))))
  with check (private.can_read_change(project_id, organization_id, needs, safety));

create policy "roles read feedback" on public.automation_feedback for select to authenticated
  using (private.can_project(project_id,'view_project') or private.is_field_contributor(project_id));
create policy "roles add feedback" on public.automation_feedback for insert to authenticated
  with check (user_id=(select auth.uid()) and (private.can_project(project_id,'view_project') or private.is_field_contributor(project_id)));
create policy "roles change feedback" on public.automation_feedback for update to authenticated
  using (private.can_project(project_id,'view_project') or private.is_field_contributor(project_id))
  with check (user_id=(select auth.uid()) and (private.can_project(project_id,'view_project') or private.is_field_contributor(project_id)));
create policy "editors forget feedback" on public.automation_feedback for delete to authenticated
  using (private.can_project(project_id,'edit_timeline'));

-- A fact's history is read by whoever can read the record (the index row carries the record's own access rule).
create policy "roles read fact history" on public.record_fact_history for select to authenticated
  using (exists(select 1 from public.records r where r.source_table=record_fact_history.source_table and r.source_id=record_fact_history.source_id));
create policy "roles read fact evidence" on public.record_fact_evidence for select to authenticated
  using (exists(select 1 from public.records r where r.source_table=record_fact_evidence.source_table and r.source_id=record_fact_evidence.source_id));
create policy "roles read disagreements" on public.fact_disagreements for select to authenticated
  using (exists(select 1 from public.records r where r.source_table=fact_disagreements.source_table and r.source_id=fact_disagreements.source_id));
create policy "editors answer disagreements" on public.fact_disagreements for update to authenticated
  using (private.can_edit_fact(project_id, organization_id, source_table)
    and exists(select 1 from public.records r where r.source_table=fact_disagreements.source_table and r.source_id=fact_disagreements.source_id))
  with check (private.can_edit_fact(project_id, organization_id, source_table));

revoke all on table public.automation_log, public.automation_feedback, public.record_fact_history, public.record_fact_evidence, public.fact_disagreements
  from public, anon, authenticated;
grant select on table public.automation_log, public.record_fact_history, public.record_fact_evidence, public.fact_disagreements to authenticated;
grant update (undone_at) on table public.automation_log to authenticated;
grant update (dismissed_at, dismissed_value) on table public.fact_disagreements to authenticated;
grant select, insert, update, delete on table public.automation_feedback to authenticated;
grant all on table public.automation_log, public.automation_feedback, public.record_fact_history, public.record_fact_evidence, public.fact_disagreements to service_role;

revoke all on function private.automation_feedback_key(text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.track_changes() from public, anon, authenticated, service_role;
revoke all on function private.fact_disagreement_answered() from public, anon, authenticated, service_role;
revoke all on function private.automation_log_undone() from public, anon, authenticated, service_role;
revoke all on function private.confidence_note_disagreement(text,jsonb,text,jsonb,integer,text,jsonb,integer,text) from public, anon, authenticated, service_role;
revoke all on function private.can_read_change(uuid,uuid,text,boolean) from public, anon, authenticated, service_role;
revoke all on function private.can_edit_fact(uuid,uuid,text) from public, anon, authenticated, service_role;
grant execute on function private.can_read_change(uuid,uuid,text,boolean) to authenticated, service_role;
grant execute on function private.can_edit_fact(uuid,uuid,text) to authenticated, service_role;
