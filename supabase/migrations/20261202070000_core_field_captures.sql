-- Core, Phase 4: file field captures automatically. Adapted from LifePath @ f664ba8. See docs/LIFEPATH_CORE_PORT.md.
-- Additive: new columns on field_submissions, the gate and the change log cover two of its columns, and the type
-- check accepts the two types the Field Capture page already offers (they failed to save).

alter table public.field_submissions
  add column taken_at timestamptz,
  add column latitude double precision check (latitude between -90 and 90),
  add column longitude double precision check (longitude between -180 and 180),
  add column content_hash text check (content_hash ~ '^[0-9a-f]{64}$'),
  add column job_chosen boolean not null default true,
  add column confidence_scores jsonb,
  add column site_project_id uuid,
  add column site_by uuid;
comment on column public.field_submissions.site_project_id is 'Set by the database: the job a person picked when this was saved. A job''s location is learned only from these.';
comment on column public.field_submissions.job_chosen is 'False when nobody picked the job, so the photo''s GPS may file it.';
create index idx_field_submissions_hash on public.field_submissions (project_id, content_hash) where content_hash is not null;
create index idx_field_submissions_taken on public.field_submissions (project_id, occurred_at);

alter table public.field_submissions drop constraint field_submissions_submission_type_check;
alter table public.field_submissions add constraint field_submissions_submission_type_check check (submission_type in
  ('photo','receipt','invoice','incident','safety','delivery','progress','voice_note','other','weather','delay'));

create or replace function private.confidence_field_key(tbl text, col text) returns text
language sql immutable set search_path='' as $$
 select case
  when tbl='project_events' then case
    when col in ('start_at','date_precision') then 'start'
    when col='end_at' then 'end'
    when col in ('title','description','event_type','cost_impact','schedule_impact_days') then col end
  when tbl='change_orders' then case
    when col in ('title','description','reason','amount','schedule_impact_days','line_items','requested_by') then col end
  when tbl='daily_logs' then case
    when col in ('log_date','summary','work_completed','deliveries','issues','safety','weather','open_items') then col end
  when tbl='extraction_candidates' then case when col='proposed_value' then col end
  when tbl='field_submissions' then case when col='project_id' then 'job' when col='occurred_at' then 'taken' end
  when tbl='people' then case when col in ('first_name','last_name','email','phone','title','company_id') then col end
  when tbl='companies' then case when col in ('name','company_type') then col end
 end
$$;

-- A job nobody picked, and a time nobody gave, are rough guesses (2): a photo's own details (5) may replace them.
create or replace function private.field_submission_scores() returns trigger
language plpgsql security definer set search_path='' as $$
declare t text:=to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"');
begin
 if private.declared_writer() is null and new.confidence_scores is not null then
  if not new.job_chosen then new.confidence_scores:=new.confidence_scores||jsonb_build_object('job',jsonb_build_object('s',2,'src','approximate','at',t)); end if;
  new.confidence_scores:=new.confidence_scores||jsonb_build_object('taken',jsonb_build_object('s',2,'src','approximate','at',t));
 end if;
 return new;
end $$;
revoke all on function private.field_submission_scores() from public, anon, authenticated, service_role;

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
 bookkeeping text[]:=array['updated_at','created_at','confidence_scores','processing_status','confidence_score','confidence_source','from_record_id','to_record_id','record_id','evidence_record_id','generated'];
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
  when tg_table_name='field_submissions' then coalesce(nullif(j->>'title',''),replace(j->>'submission_type','_',' '))
  when tg_table_name='extraction_candidates' then coalesce(nullif(pv->>'title',''),nullif(pv->>'name',''),nullif(pv->>'summary',''),replace(coalesce(j->>'candidate_type','suggestion'),'_',' '))
  when tg_table_name='relationships' then replace(coalesce(j->>'relationship_type','link'),'_',' ')
  else replace(coalesce(j->>'relationship','link'),'_',' ') end;
 needs:=case tg_table_name when 'change_orders' then 'view_costs' when 'daily_logs' then 'view_field' when 'field_submissions' then 'view_field'
  when 'extraction_candidates' then 'view_documents' when 'evidence_links' then 'view_documents' else 'view_timeline' end;
 -- Safety-restricted now, or before this change: the Undo holds the old values.
 safety:=coalesce(shape->>'visibility','')='safety' or coalesce(private.record_shape(tg_table_name,oldj)->>'visibility','')='safety';
 if tg_table_name='field_submissions' then
  safety:=coalesce(j->>'submission_type','') in ('incident','safety','work_injury') or coalesce(oldj->>'submission_type','') in ('incident','safety','work_injury');
 end if;
 if tg_table_name='extraction_candidates' then
  safety:=coalesce(pv::text,'')||coalesce(oldj->>'proposed_value','') ~* '(injur|accident|safety incident)'
   or exists(select 1 from public.ingestion_jobs jb join public.field_submissions fs on fs.evidence_id=jb.evidence_id
             where jb.id in ((j->>'job_id')::uuid,(oldj->>'job_id')::uuid) and fs.submission_type in ('incident','safety','work_injury'));
 end if;

 raw:=nullif(coalesce(current_setting('buildpath.batch',true),''),'');
 if raw ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then batch:=raw::uuid;
 else batch:=md5(txid_current()::text||':'||pg_backend_pid()::text||':'||transaction_timestamp()::text)::uuid; end if;

 insert into public.automation_log(project_id,organization_id,user_id,kind,title,detail,source,batch_id,record_table,record_id,needs,safety,undo,feedback_kind,feedback_key)
 values(proj,org,me,tg_table_name||'.'||lower(tg_op),left(coalesce(nullif(title,''),'Automatic change'),300),detail,w->>'source',batch,
        tg_table_name,case when j ? 'id' then (j->>'id')::uuid end,needs,safety,undo,
        case when tg_op='INSERT' and private.automation_feedback_key(tg_table_name,j) is not null then tg_table_name end,
        case when tg_op='INSERT' then private.automation_feedback_key(tg_table_name,j) end);
 return coalesce(new,old);
end $$;

create trigger aab_confidence_gate before insert or update on public.field_submissions for each row execute function private.confidence_gate();
create trigger aac_field_submission_scores before insert on public.field_submissions for each row execute function private.field_submission_scores();
create trigger zy_track_changes after insert or update or delete on public.field_submissions for each row execute function private.track_changes();

-- A capture that changes jobs (or back, on Undo) takes its own document and what was read from it along. Only the
-- document made with the capture: same submitter, same file, and still on the job the capture is leaving.
create or replace function private.move_capture_document() returns trigger
language plpgsql security definer set search_path='' as $$
declare moved uuid;
begin
 if new.project_id is not distinct from old.project_id or new.evidence_id is null or new.evidence_id is distinct from old.evidence_id then return new; end if;
 if (select organization_id from public.projects where id=new.project_id) is distinct from (select organization_id from public.projects where id=old.project_id) then
  raise exception 'A capture can only move between jobs of the same company.';
 end if;
 -- The link to a document can be edited by a reviewer, so moving one needs the same access as moving it directly.
 if auth.uid() is not null and not (private.can_project(old.project_id,'upload_documents') and private.can_project(new.project_id,'upload_documents')) then
  raise exception 'Moving this capture also moves its document, which needs upload access on both jobs.';
 end if;
 update public.evidence e set project_id=new.project_id
  where e.id=old.evidence_id and e.project_id=old.project_id and e.created_by=old.submitted_by and e.storage_path is not distinct from old.storage_path
  returning e.id into moved;
 if moved is not null then
  update public.extraction_candidates c set project_id=new.project_id from public.ingestion_jobs j
   where c.job_id=j.id and j.evidence_id=moved and c.project_id=old.project_id and c.status='pending';
  update public.ingestion_jobs set project_id=new.project_id where evidence_id=moved and project_id=old.project_id;
 end if;
 return new;
end $$;
revoke all on function private.move_capture_document() from public, anon, authenticated, service_role;
create trigger zx_move_capture_document after update of project_id on public.field_submissions for each row execute function private.move_capture_document();

-- What a job's location is learned from. The database stamps it when a person saves a capture on a job they picked;
-- nobody can set or change the stamp, or the coordinates, afterwards.
create or replace function private.stamp_capture_site() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='INSERT' then
  new.site_project_id:=case when new.job_chosen and auth.uid() is not null and private.declared_writer() is null then new.project_id end;
  new.site_by:=case when new.site_project_id is not null then auth.uid() end;
 else
  new.site_project_id:=old.site_project_id; new.site_by:=old.site_by;
  new.latitude:=old.latitude; new.longitude:=old.longitude;
 end if;
 return new;
end $$;
revoke all on function private.stamp_capture_site() from public, anon, authenticated, service_role;
create trigger aad_stamp_capture_site before insert or update on public.field_submissions for each row execute function private.stamp_capture_site();

-- Filing to another job changes who can see a capture, so one person's photos never steer another's. Counted: the
-- caller's own, and those of a company owner or admin, who already sees every job.
create or replace function public.job_site_points(p_projects uuid[])
returns table(project_id uuid, latitude double precision, longitude double precision)
language sql stable security definer set search_path='' as $$
 select f.project_id, f.latitude, f.longitude
 from public.field_submissions f join public.projects p on p.id=f.project_id
 where f.project_id=any(p_projects) and (select auth.uid()) is not null and private.can_project(f.project_id,'view_field')
  and f.submission_type not in ('incident','safety','work_injury') and f.site_project_id=f.project_id and f.latitude is not null and f.longitude is not null
  and (f.site_by=(select auth.uid()) or exists(select 1 from public.organization_members m
       where m.organization_id=p.organization_id and m.user_id=f.site_by and m.role in ('owner','admin')))
 order by f.created_at desc limit 1000
$$;
revoke all on function public.job_site_points(uuid[]) from public, anon;
grant execute on function public.job_site_points(uuid[]) to authenticated;

-- Who may undo a filing: whoever may see the job's captures.
create or replace function private.can_edit_fact(p_project uuid, p_organization uuid, p_table text) returns boolean
language sql stable set search_path='' as $$
 select case when p_project is not null then
   private.can_project(p_project, case p_table when 'project_events' then 'edit_timeline' when 'relationships' then 'edit_timeline'
     when 'daily_logs' then 'view_field' when 'field_submissions' then 'view_field' when 'extraction_candidates' then 'upload_documents' when 'evidence_links' then 'upload_documents'
     else 'manage_project' end)
  else private.can_organization(p_organization,'manage_people') end $$;
