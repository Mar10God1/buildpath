-- Core, Phases 2 and 3: close access gaps found in review of the two migrations before this one.
--
-- 1. A correction's values follow the record they came from (prices stay with people who may see costs).
-- 2. A rejection is written only by the database, when someone allowed to undo a change really undoes it. Writers ask
--    which of their own keys were rejected (public.rejected_automation_keys) and see nothing else.
-- 3. A batch is one database transaction, never an id a browser chose.
-- 4. A change to a safety-restricted record needs safety access to read.
--    Each log row has its own moment, so changes in one transaction are undone newest first.
-- 5. A vendor profile cannot be moved off or deleted from a company whose locked fields cover it.
-- 6. A lock finding copied from a vendor profile needs vendor access to read.

-- 1 and 2 -------------------------------------------------------------------------------------------------------------
drop policy "roles read feedback" on public.automation_feedback;
drop policy "roles add feedback" on public.automation_feedback;
drop policy "roles change feedback" on public.automation_feedback;
revoke insert, update on table public.automation_feedback from authenticated;
create policy "roles read feedback" on public.automation_feedback for select to authenticated
  using (private.can_project(project_id,'view_timeline') and case when kind like 'correction:%'
    then exists(select 1 from public.records r where r.source_id::text=automation_feedback.subject_key
      and r.source_table=split_part(substr(automation_feedback.kind,12),'.',1))
    else private.can_project(project_id,'upload_documents') end);

drop policy "editors mark changes undone" on public.automation_log;
create policy "editors mark changes undone" on public.automation_log for update to authenticated
  using (private.can_read_change(project_id, organization_id, needs, safety) and private.can_edit_fact(project_id, organization_id, coalesce(record_table,'')))
  with check (private.can_read_change(project_id, organization_id, needs, safety));

create or replace function private.automation_log_undone() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if old.undone_at is not null then new.undone_at:=old.undone_at; new.undone_by:=old.undone_by;
 elsif new.undone_at is not null then
  new.undone_at:=now(); new.undone_by:=(select auth.uid());
  -- The same guess is not made again on this job.
  if old.project_id is not null and old.feedback_kind is not null and old.feedback_key is not null then
   insert into public.automation_feedback as fb (project_id,user_id,kind,subject_key,decision,detail)
   values(old.project_id,new.undone_by,old.feedback_kind,old.feedback_key,'rejected',jsonb_build_object('automation_id',old.id))
   on conflict (project_id,kind,subject_key) do update set decision='rejected',detail=excluded.detail,user_id=excluded.user_id,created_at=now();
  end if;
 end if;
 return new;
end $$;

create or replace function public.rejected_automation_keys(p_project uuid, p_kind text, p_keys text[]) returns setof text
language sql stable security definer set search_path='' as $$
 select f.subject_key from public.automation_feedback f
 where f.project_id=p_project and f.kind=p_kind and f.subject_key=any(p_keys) and f.decision in ('rejected','skipped')
  and (private.can_project(p_project,'upload_documents') or private.can_project(p_project,'submit_field') or private.is_field_contributor(p_project)
       or (select auth.role())='service_role') $$;
revoke all on function public.rejected_automation_keys(uuid,text,text[]) from public, anon;
grant execute on function public.rejected_automation_keys(uuid,text,text[]) to authenticated, service_role;

alter table public.automation_log alter column created_at set default clock_timestamp();
alter table public.record_fact_history alter column created_at set default clock_timestamp();

-- 3 and 4 -------------------------------------------------------------------------------------------------------------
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
 -- Safety-restricted now, or before this change: the Undo holds the old values.
 safety:=coalesce(shape->>'visibility','')='safety' or coalesce(private.record_shape(tg_table_name,oldj)->>'visibility','')='safety';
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

-- 5 -------------------------------------------------------------------------------------------------------------------
create or replace function private.guard_locked_company() returns trigger
language plpgsql security definer set search_path='' as $$
declare w jsonb;
begin
 if tg_op='UPDATE' and new.company_id is not distinct from old.company_id then return new; end if;
 if not exists(select 1 from public.locked_fields l join public.companies c on c.id=l.source_id
   where l.source_table='companies' and l.field in ('legal_name','tax_id')
    and (l.source_id=old.company_id or (tg_op='UPDATE' and l.source_id=new.company_id)))
  then return case when tg_op='DELETE' then old else new end; end if;
 -- A whole company record going away takes its vendor profiles with it.
 if tg_op='DELETE' and not exists(select 1 from public.organizations o where o.id=old.organization_id) then return old; end if;
 w:=private.declared_writer();
 if w is null and (select auth.uid()) is null and tg_op='DELETE' then return old; end if;
 if tg_op='UPDATE' and w is not null then new.company_id:=old.company_id; return new; end if;
 raise exception 'This is locked (legal name or tax id). Unlock it before changing it.' using errcode='P0001', hint='locked_field';
end $$;
create trigger aaa_guard_locked_company before update or delete on public.vendor_profiles for each row execute function private.guard_locked_company();
revoke all on function private.guard_locked_company() from public, anon, authenticated, service_role;

-- 6 -------------------------------------------------------------------------------------------------------------------
drop policy "managers read lock findings" on public.lock_findings;
create policy "managers read lock findings" on public.lock_findings for select to authenticated
  using (case when project_id is not null then private.can_project(project_id,'manage_project')
    else private.can_organization(organization_id,'manage_project') and (source_table<>'companies' or private.can_organization(organization_id,'manage_vendors')) end);
