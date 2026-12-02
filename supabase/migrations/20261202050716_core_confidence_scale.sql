-- Core: the 10-point confidence scale (docs/LIFEPATH_CORE_PORT.md, Phase 1).
-- Ported from LifePath supabase/migrations/20270102100000_confidence_scale.sql @ f664ba8, with its follow-ups
-- 20270102100200 (rough dates read as 2) and 20270102100400 (a precision on its own is not a value) folded in.
-- Additive only: new nullable columns, new functions and triggers. Nothing is dropped; the old `confidence`,
-- `is_user_confirmed` and `ai_generated` columns stay and stay filled.
--
-- One integer, 1 to 10, per fact. 10 locked by a person, 9 typed in or confirmed by the team, 8 confirmed by the
-- client or a subcontractor, 7 official record, 6 trusted import, 5 read from the file, 4 sources agree, 3 worked
-- out from one source, 2 approximate, 1 an AI draft nobody has looked at. A fact with no score reads as 3.
--
-- Where the score lives
--  * Records (project_events, change_orders, daily_logs, extraction_candidates, people, companies): a per-field map
--    `confidence_scores` = {"<field>": {"s": 9, "src": "team", "at": "...", "prev": {"s": 3, "src": "..."}}}.
--    "start" covers start_at and date_precision. "*" is the record's default, used for fields without an entry.
--  * Links (relationships, evidence_links): one `confidence_score` per row plus `confidence_source`.
--
-- The gate (trigger `aab_confidence_gate`). Who is writing:
--  * An automatic writer declares itself with the request header `x-buildpath-writer: <source>`
--    (lib/core/automatic-writer.ts) or, inside the database, set_config('buildpath.writer','<source>',true). The
--    rules then apply to each fact the write changes: lower never overwrites higher; 9 and 10 are never changed
--    automatically; an equal score only replaces a value with a strictly more specific one, or one from the very
--    same source (a redraft, a re-sync); a second independent source agreeing raises 1–3 to 4. Its score comes from the table below and is never above 8.
--  * A signed-in person who declares nothing is a person: the team scores 9, anyone else on the project 8. A row
--    marked ai_generated, and every extraction candidate, starts at 1 whoever's request made it, and becomes the
--    person's when they send, approve, finalize or accept it.
--  * `x-buildpath-writer: undo` (or buildpath.undo = 'on') puts back the score a change replaced.
--  * A write with no signed-in user that declares nothing (service role, migrations) behaves exactly as before.
-- Locked fields (Phase 2) and the record of refused values (Phase 3) plug into private.confidence_locked and
-- private.confidence_note_disagreement, which do nothing yet.

-- 1. Columns ---------------------------------------------------------------------------------------------------------
alter table public.project_events        add column if not exists confidence_scores jsonb;
alter table public.change_orders         add column if not exists confidence_scores jsonb;
alter table public.daily_logs            add column if not exists confidence_scores jsonb;
alter table public.extraction_candidates add column if not exists confidence_scores jsonb;
alter table public.people                add column if not exists confidence_scores jsonb;
alter table public.companies             add column if not exists confidence_scores jsonb;

alter table public.relationships  add column if not exists confidence_score smallint;
alter table public.relationships  add column if not exists confidence_source text;
alter table public.evidence_links add column if not exists confidence_score smallint;
alter table public.evidence_links add column if not exists confidence_source text;
alter table public.relationships  add constraint relationships_confidence_score_check  check (confidence_score is null or confidence_score between 1 and 10);
alter table public.evidence_links add constraint evidence_links_confidence_score_check check (confidence_score is null or confidence_score between 1 and 10);

-- 2. The scale -------------------------------------------------------------------------------------------------------
-- Mirrors SOURCE_SCORES in lib/core/confidence-scale.ts (tests/confidence-scale.integration.mjs checks every row).
create or replace function private.confidence_source_score(src text) returns integer
language sql immutable set search_path='' as $$
 select case split_part(lower(coalesce(src,'')),':',1)
  when 'lock' then 10
  when 'team' then 9 when 'team_confirm' then 9
  when 'client' then 8 when 'subcontractor' then 8
  when 'signed_contract' then 7 when 'permit' then 7 when 'inspection_report' then 7 when 'signed_change_order' then 7 when 'signed_document' then 7
  when 'supplier_invoice' then 6 when 'receipt' then 6 when 'sub_invoice' then 6 when 'quickbooks' then 6 when 'spreadsheet' then 6 when 'buildertrend' then 6 when 'jobtread' then 6 when 'document' then 6 when 'carrier_record' then 6
  when 'photo_metadata' then 5 when 'document_metadata' then 5 when 'instrument' then 5
  when 'agreement' then 4
  when 'email' then 3 when 'text_message' then 3 when 'call_note' then 3 when 'voice_note' then 3 when 'field_note' then 3 when 'place_lookup' then 3 when 'auto_merge' then 3 when 'inferred' then 3
  when 'approximate' then 2
  when 'ai_draft' then 1 when 'nightly_ai' then 1 when 'ai_guess' then 1
  else 1 end
$$;

-- A 0–100 percentage as a score. Mirrors scoreFromPercent(); a 0–1 `confidence` column is this after ×100.
create or replace function private.confidence_score_from_percent(p numeric) returns integer
language sql immutable set search_path='' as $$
 select case when p is null then 3 when p>=100 then 9 when p>=97 then 7 when p>=91 then 6 when p>=85 then 5
  when p>=70 then 4 when p>=50 then 3 when p>=30 then 2 else 1 end
$$;

-- The writer this statement declared: {"source": "...", "score": n, "mode": "auto"} or {"mode": "undo"}, or null
-- when it declared nothing. "<source>;<cap>" lowers the score to the cap (a worked-out fact inherits its weakest
-- input, rule 6).
create or replace function private.declared_writer() returns jsonb
language plpgsql stable set search_path='' as $$
declare raw text; src text; cap int; s int;
begin
 raw:=nullif(trim(coalesce(current_setting('buildpath.writer',true),'')),'');
 if raw is null then
  begin raw:=nullif(trim(coalesce(nullif(current_setting('request.headers',true),'')::json->>'x-buildpath-writer','')),'');
  exception when others then raw:=null; end;
 end if;
 if coalesce(current_setting('buildpath.undo',true),'')='on' or raw='undo' then return jsonb_build_object('mode','undo'); end if;
 if raw is null then return null; end if;
 src:=left(lower(split_part(raw,';',1)),60);
 if src !~ '^[a-z_]+(:[a-z0-9_.-]+)?$' then src:='ai_guess'; end if;
 s:=private.confidence_source_score(src);
 begin cap:=nullif(split_part(raw,';',2),'')::int; exception when others then cap:=null; end;
 if cap is not null then s:=greatest(1,least(s,cap)); end if;
 -- An automatic writer never claims to be a person: 9 and 10 come only from a person's own save.
 if s>=9 then s:=8; end if;
 return jsonb_build_object('source',src,'score',s,'mode','auto');
end $$;

-- The person behind this request and what their word scores: the team 9, anyone else with access 8.
-- Null when nobody is signed in.
create or replace function private.confidence_person(r jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare uid uuid:=(select auth.uid()); proj uuid; org uuid; role text;
begin
 if uid is null then return null; end if;
 begin
  proj:=nullif(r->>'project_id','')::uuid; org:=nullif(r->>'organization_id','')::uuid;
  if proj is null and org is null and r ? 'evidence_id' then
   select e.project_id into proj from public.evidence e where e.id=(r->>'evidence_id')::uuid;
  end if;
 exception when others then proj:=null; org:=null; end;
 if proj is not null then
  role:=private.project_role(proj,uid);
  if role is null then return jsonb_build_object('source','client','score',8); end if;
  if role='field' then return jsonb_build_object('source','subcontractor','score',8); end if;
  return jsonb_build_object('source','team','score',9);
 end if;
 if org is not null and not exists(select 1 from public.organization_members om where om.organization_id=org and om.user_id=uid) then
  return jsonb_build_object('source','client','score',8);
 end if;
 return jsonb_build_object('source','team','score',9);
end $$;

-- Which fact a stored column belongs to, or null when the column is not a scored fact (ids, status, bookkeeping).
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
  when tbl='people' then case when col in ('first_name','last_name','email','phone','title','company_id') then col end
  when tbl='companies' then case when col in ('name','company_type') then col end
 end
$$;

-- Nothing stored. A date's precision on its own (date_precision defaults to 'exact') is not a value.
create or replace function private.confidence_blank(v jsonb) returns boolean
language sql immutable set search_path='' as $$
 select v is null or v='null'::jsonb or (jsonb_typeof(v)='string' and btrim(v#>>'{}')='')
  or (jsonb_typeof(v)='array' and jsonb_array_length(v)=0)
  or (jsonb_typeof(v)='object' and not exists(select 1 from jsonb_each(v) e
       where e.key !~ '_precision$'
         and not (e.value='null'::jsonb or (jsonb_typeof(e.value)='string' and btrim(e.value#>>'{}')='')
                  or (jsonb_typeof(e.value)='array' and jsonb_array_length(e.value)=0)
                  or (jsonb_typeof(e.value)='object' and e.value='{}'::jsonb))))
$$;

-- A value as comparable text: blank parts dropped, text trimmed, lower case, single spaces, keys in order.
create or replace function private.confidence_norm(v jsonb) returns text
language sql immutable set search_path='' as $$
 select case
  when private.confidence_blank(v) then ''
  when jsonb_typeof(v)='string' then regexp_replace(lower(btrim(v#>>'{}')),'\s+',' ','g')
  when jsonb_typeof(v)='object' then coalesce((select string_agg(e.key||'='||private.confidence_norm(e.value),'|' order by e.key)
     from jsonb_each(v) e where not private.confidence_blank(e.value)),'')
  when jsonb_typeof(v)='array' then (select string_agg(private.confidence_norm(x),'|' order by o) from jsonb_array_elements(v) with ordinality a(x,o))
  else v#>>'{}' end
$$;

-- How specific a value is. Dates: a year or an unknown/range date 1, a month or week 2, a day 3. Text: its
-- comma-separated parts.
create or replace function private.confidence_specificity(v jsonb) returns integer
language sql immutable set search_path='' as $$
 with o as (select case when jsonb_typeof(v)='object' then v else jsonb_build_object('v',v) end j),
 d as (select (select e.value#>>'{}' from o, jsonb_each(o.j) e where (e.key ~ '(_date|_at)$' or e.key='taken_on') and not private.confidence_blank(e.value) order by e.key limit 1) dv,
              (select e.value#>>'{}' from o, jsonb_each(o.j) e where e.key ~ '_year$' and not private.confidence_blank(e.value) order by e.key limit 1) yv,
              (select e.value#>>'{}' from o, jsonb_each(o.j) e where e.key ~ '_precision$' and jsonb_typeof(e.value)='string' order by e.key limit 1) pv)
 select case
  when private.confidence_blank(v) then 0
  when d.dv is not null then case d.pv when 'year' then 1 when 'season' then 1 when 'unknown' then 1 when 'range' then 1
                                       when 'month' then 2 when 'week' then 2 else 3 end
  when d.yv is not null then 1
  when jsonb_typeof(v)='string' and btrim(v#>>'{}') ~ '^\d{4}$' then 1
  when jsonb_typeof(v)='string' and btrim(v#>>'{}') ~ '^\d{4}-\d{2}$' then 2
  when jsonb_typeof(v)='string' and btrim(v#>>'{}') ~ '^\d{4}-\d{2}-\d{2}' then 3
  else coalesce((select sum(case when jsonb_typeof(e.value)='string'
                    then (select count(*) from regexp_split_to_table(btrim(e.value#>>'{}'),'\s*,\s*') p where p<>'')
                    else 1 end)::int
         from o, jsonb_each(o.j) e where not private.confidence_blank(e.value)),0) end
 from d
$$;

-- True when `nxt` says everything `cur` says, and more (an exact day inside the stored month; a street address
-- that contains the stored city). Mirrors moreSpecific() in lib/core/confidence-scale.ts.
create or replace function private.confidence_more_specific(nxt jsonb, cur jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
declare a int; b int; cj jsonb; nj jsonb; cd text; cy text; cp text; nd text; ntext text; part text; n int;
begin
 if private.confidence_blank(cur) then return not private.confidence_blank(nxt); end if;
 a:=private.confidence_specificity(nxt); b:=private.confidence_specificity(cur);
 if a<=b then return false; end if;
 cj:=case when jsonb_typeof(cur)='object' then cur else jsonb_build_object('v',cur) end;
 nj:=case when jsonb_typeof(nxt)='object' then nxt else jsonb_build_object('v',nxt) end;
 select e.value#>>'{}' into cd from jsonb_each(cj) e where (e.key ~ '(_date|_at)$' or e.key='taken_on') and not private.confidence_blank(e.value) order by e.key limit 1;
 select e.value#>>'{}' into cy from jsonb_each(cj) e where e.key ~ '_year$' and not private.confidence_blank(e.value) order by e.key limit 1;
 select e.value#>>'{}' into cp from jsonb_each(cj) e where e.key ~ '_precision$' and jsonb_typeof(e.value)='string' order by e.key limit 1;
 select e.value#>>'{}' into nd from jsonb_each(nj) e where (e.key ~ '(_date|_at)$' or e.key='taken_on') and not private.confidence_blank(e.value) order by e.key limit 1;
 if cd is not null or cy is not null then
  if nd is null then return false; end if;
  if cd is not null then
   n:=case coalesce(cp,'day') when 'year' then 4 when 'month' then 7 else 10 end;
   return left(nd,n)=left(cd,n);
  end if;
  return left(nd,4)=left(cy,4);
 end if;
 -- Bare date strings ("2026", "2026-06").
 if jsonb_typeof(cur)='string' and btrim(cur#>>'{}') ~ '^\d{4}(-\d{2})?$' then
  return jsonb_typeof(nxt)='string' and starts_with(btrim(nxt#>>'{}'),btrim(cur#>>'{}'));
 end if;
 ntext:=private.confidence_norm(nxt);
 for part in select p from jsonb_each(cj) e, regexp_split_to_table(case when jsonb_typeof(e.value)='string' then lower(btrim(e.value#>>'{}')) else private.confidence_norm(e.value) end,'\s*,\s*') p
   where not private.confidence_blank(e.value) and p<>'' loop
  if strpos(ntext,regexp_replace(part,'\s+',' ','g'))=0 then return false; end if;
 end loop;
 return true;
end $$;

-- Two sources are independent when they are different kinds of evidence (a receipt and an email, not two emails).
create or replace function private.confidence_independent(a text, b text) returns boolean
language sql immutable set search_path='' as $$
 select coalesce(nullif(btrim(split_part(split_part(lower(a),':',1),';',1)),''),'#a')
     <> coalesce(nullif(btrim(split_part(split_part(lower(b),':',1),';',1)),''),'#a')
    and nullif(btrim(coalesce(a,'')),'') is not null and nullif(btrim(coalesce(b,'')),'') is not null
    and split_part(lower(a),':',1)<>'agreement' and split_part(lower(b),':',1)<>'agreement'
$$;

-- The gate's decision (rules 1–4 and 7). Mirrors decide() in lib/core/confidence-scale.ts.
--  'write' store the incoming value and its score · 'raise' they agree, raise to 4 · 'keep' change nothing ·
--  'disagree' change nothing and note the refused value.
create or replace function private.confidence_decide(cur jsonb, cur_score integer, cur_src text, nxt jsonb, nxt_score integer, nxt_src text)
returns text language plpgsql immutable set search_path='' as $$
declare c int:=greatest(1,least(10,coalesce(cur_score,3))); n int:=greatest(1,least(10,coalesce(nxt_score,1)));
begin
 if private.confidence_blank(nxt) then return 'keep'; end if;
 if private.confidence_blank(cur) then return 'write'; end if;
 if private.confidence_norm(cur)=private.confidence_norm(nxt) then
  if c<4 and n<9 and private.confidence_independent(cur_src,nxt_src) then return 'raise'; end if;
  return 'keep';
 end if;
 if c>=9 then return 'disagree'; end if;
 if n>c then return 'write'; end if;
 if n=c and private.confidence_more_specific(nxt,cur) then return 'write'; end if;
 -- Rule 3b: a source may correct itself (an AI redrafting its untouched draft, an import syncing its own figure).
 if n=c and nullif(btrim(split_part(lower(coalesce(cur_src,'')),';',1)),'') = btrim(split_part(lower(coalesce(nxt_src,'')),';',1)) then return 'write'; end if;
 return 'disagree';
end $$;

-- The score an older row implies when it has no stored score. Takes the same facts as legacyScore() in
-- lib/core/confidence-scale.ts and mirrors it: {locked, manual_override, userCorrected, is_user_confirmed,
-- ai_generated, approximate, precision, percent, confidence (0–1 number or a word), status, source, source_type}.
create or replace function private.confidence_legacy_score(f jsonb) returns integer
language plpgsql immutable set search_path='' as $$
declare rough boolean; n int; word text; st text;
 yes constant text[]:=array['true'];
begin
 if (f->>'locked')=any(yes) then return 10; end if;
 if (f->>'manual_override')=any(yes) or (f->>'userCorrected')=any(yes) or (f->>'is_user_confirmed')=any(yes) then return 9; end if;
 rough:=coalesce((f->>'approximate')=any(yes),false) or coalesce(f->>'precision','') in ('week','month','range','unknown','year','season');
 if (f->>'ai_generated')=any(yes) then return 1; end if;
 if jsonb_typeof(f->'percent')='number' then n:=private.confidence_score_from_percent((f->>'percent')::numeric);
 elsif jsonb_typeof(f->'confidence')='number' then n:=private.confidence_score_from_percent(round((f->>'confidence')::numeric*100));
 else
  word:=lower(coalesce(nullif(case when jsonb_typeof(f->'confidence')='string' then f->>'confidence' end,''),nullif(f->>'status',''),''));
  n:=case word
   when 'confirmed' then 9 when 'verified' then 9 when 'exact' then 9 when 'user' then 9
   when 'documented' then 7
   when 'inferred' then 3 when 'unknown' then 3
   when 'approximate' then 2 when 'estimated' then 2 when 'uncertain' then 2
   when 'low' then 1 when 'guess' then 1 when 'candidate' then 1
   else null end;
  if n is null then
   st:=lower(coalesce(nullif(f->>'source_type',''),split_part(coalesce(f->>'source',''),':',1)));
   n:=case st
    when 'user' then 9 when 'manual' then 9 when 'user_correction' then 9 when 'team' then 9
    when 'client' then 8 when 'subcontractor' then 8 when 'vendor' then 8
    when 'signed_document' then 7 when 'contract' then 7 when 'permit' then 7 when 'inspection' then 7 when 'inspection_report' then 7 when 'change_order' then 7
    when 'document' then 6 when 'invoice' then 6 when 'receipt' then 6 when 'carrier_record' then 6 when 'quickbooks' then 6 when 'spreadsheet' then 6 when 'import' then 6 when 'buildertrend' then 6 when 'jobtread' then 6
    when 'photo' then 5 when 'photo_metadata' then 5 when 'exif' then 5 when 'instrument' then 5
    when 'email' then 3 when 'text_message' then 3 when 'call_note' then 3 when 'voice_note' then 3 when 'text' then 3 when 'call' then 3 when 'sync' then 3 when 'inferred' then 3 when 'derived' then 3 when 'auto' then 3
    when 'ai' then 1 when 'ai_draft' then 1 when 'nightly' then 1
    else null end;
  end if;
 end if;
 n:=coalesce(n,3);
 return case when rough then least(n,2) else n end;
end $$;

-- A date the record only knows roughly (a week, a month, a range, unknown). The scale scores these 2 unless a
-- person's own entry says otherwise, so a receipt or photo can still refine a month into a day.
create or replace function private.confidence_rough_date(tbl text, k text, r jsonb) returns boolean
language sql immutable set search_path='' as $$
 select k in ('start','end') and r is not null
   and coalesce(r->>(k||'_precision'),r->>'date_precision','') in ('week','month','range','unknown','year','season')
$$;

-- A record's score when it has no stored one: its old 0–1 confidence, or 1 for an AI draft, else 3.
create or replace function private.confidence_row_legacy(tbl text, r jsonb) returns integer
language sql immutable set search_path='' as $$
 select private.confidence_legacy_score(jsonb_strip_nulls(jsonb_build_object(
   'confidence',r->'confidence','source',r->'source','source_type',r->'source_type','ai_generated',r->'ai_generated')))
$$;

-- A link row's score when it has none stored. Mirrors linkScore().
create or replace function private.confidence_link_legacy_score(tbl text, r jsonb) returns integer
language sql immutable set search_path='' as $$
 select private.confidence_legacy_score(jsonb_strip_nulls(jsonb_build_object(
   'confidence',r->'confidence','source',r->'confidence_source','is_user_confirmed',r->'is_user_confirmed')))
$$;

-- Phase 2 replaces this with a lookup in locked_fields.
create or replace function private.confidence_locked(tbl text, r jsonb, k text) returns boolean
language sql stable set search_path='' as $$ select false $$;

-- Phase 3 replaces this with an insert into fact_disagreements (rule 7).
create or replace function private.confidence_note_disagreement(tbl text, r jsonb, k text, cur jsonb, cur_score integer, cur_src text, nxt jsonb, nxt_score integer, nxt_src text)
returns void language plpgsql set search_path='' as $$ begin return; end $$;

-- 3. The record gate -------------------------------------------------------------------------------------------------
create or replace function private.confidence_gate() returns trigger
language plpgsql security definer set search_path='' as $$
declare
 w jsonb:=private.declared_writer();
 mode text; hdr text; p jsonb; oldj jsonb; newj jsonb:=to_jsonb(new); scores jsonb; k text; cols text[]; col text;
 cur jsonb; nxt jsonb; cur_s int; cur_src text; d text; entry jsonb; star int; rough boolean;
 now_s text:=to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"');
 inc_s int; inc_src text; explicit boolean; draft boolean; restored boolean:=false;
begin
 if w is not null then mode:=w->>'mode';
 else
  begin hdr:=coalesce(nullif(current_setting('request.headers',true),'')::json->>'x-buildpath-edit','');
  exception when others then hdr:=''; end;
  if coalesce(current_setting('buildpath.user_edit',true),'')='on' or hdr='user' or (select auth.uid()) is not null then mode:='person'; end if;
 end if;
 if mode is null then return new; end if;  -- nobody signed in and nothing declared: exactly as before
 if mode='person' then
  p:=coalesce(private.confidence_person(newj),jsonb_build_object('source','team','score',9));
  inc_s:=(p->>'score')::int; inc_src:=p->>'source';
 else
  inc_s:=coalesce((w->>'score')::int,1); inc_src:=coalesce(w->>'source','ai_guess');
 end if;

 if tg_op='INSERT' then
  if mode='undo' then return new; end if;
  -- Only an automatic writer's own code may hand in per-field scores; a browser's are ignored.
  scores:=case when mode='auto' and jsonb_typeof(new.confidence_scores)='object' then new.confidence_scores else '{}'::jsonb end;
  if not scores ? '*' then
   draft:=mode='person' and (coalesce((newj->>'ai_generated')::boolean,false)
            or (tg_table_name='extraction_candidates' and coalesce(newj->>'status','pending')='pending'));
   scores:=scores||jsonb_build_object('*',jsonb_build_object('s',case when draft then 1 else inc_s end,
            'src',case when draft then 'ai_draft' else inc_src end,'at',now_s));
  end if;
  new.confidence_scores:=scores;
  return new;
 end if;

 oldj:=to_jsonb(old);
 -- An Undo that restores the whole score map itself is trusted as it is.
 if mode='undo' and new.confidence_scores is distinct from old.confidence_scores then return new; end if;
 scores:=coalesce(old.confidence_scores,'{}'::jsonb);
 if jsonb_typeof(scores)<>'object' then scores:='{}'::jsonb; end if;

 -- A person sending, approving, finalizing or accepting a draft has looked at it: the record becomes theirs.
 if mode='person' and tg_table_name in ('change_orders','daily_logs','extraction_candidates')
    and (newj->>'status') is distinct from (oldj->>'status') and (newj->>'status') in ('sent','approved','final','accepted','merged') then
  star:=case when (scores->'*'->>'s') ~ '^\d+$' then (scores->'*'->>'s')::int else private.confidence_row_legacy(tg_table_name,oldj) end;
  if star<inc_s then
   scores:=scores||jsonb_build_object('*',jsonb_build_object('s',inc_s,'src',case when inc_src='team' then 'team_confirm' else inc_src end,'at',now_s,
     'prev',case when scores ? '*' then jsonb_build_object('s',scores->'*'->'s','src',scores->'*'->'src') else jsonb_build_object('s',star,'src','legacy') end));
  end if;
 end if;

 for k, cols in
  select private.confidence_field_key(tg_table_name,e.key) fk, array_agg(e.key order by e.key)
    from jsonb_each(newj) e
   where private.confidence_field_key(tg_table_name,e.key) is not null and (oldj ? e.key)
   group by 1
 loop
  -- What this write changes for the fact, and what is stored now.
  cur:='{}'::jsonb; nxt:='{}'::jsonb;
  foreach col in array cols loop cur:=cur||jsonb_build_object(col,oldj->col); nxt:=nxt||jsonb_build_object(col,newj->col); end loop;
  if cur=nxt then continue; end if;
  entry:=scores->k;

  if mode='person' then
   rough:=private.confidence_rough_date(tg_table_name,k,newj);
   scores:=scores||jsonb_build_object(k,jsonb_build_object(
     's',case when rough then least(2,inc_s) else inc_s end,'src',case when rough then 'approximate' else inc_src end,'at',now_s,
     'prev',case when entry is null then null else jsonb_build_object('s',entry->'s','src',entry->'src') end));
   continue;
  end if;
  if mode='undo' then
   if entry is not null and jsonb_typeof(entry->'prev')='object' then scores:=jsonb_set(scores,array[k],(entry->'prev')||jsonb_build_object('at',now_s));
   elsif entry is not null then scores:=scores-k; end if;
   continue;
  end if;

  -- An automatic writer. What is stored now: locked (10), the field's own score, the record default, the old
  -- columns, else 3. A rough date is a 2 unless one of the first two says otherwise.
  cur_s:=null; cur_src:=null; explicit:=false;
  if private.confidence_locked(tg_table_name,oldj,k) then cur_s:=10; cur_src:='lock'; explicit:=true; end if;
  if cur_s is null and entry is not null and (entry->>'s') ~ '^\d+$' then cur_s:=(entry->>'s')::int; cur_src:=entry->>'src'; explicit:=true; end if;
  if cur_s is null and (scores->'*'->>'s') ~ '^\d+$' then cur_s:=(scores->'*'->>'s')::int; cur_src:=scores->'*'->>'src'; end if;
  if cur_s is null then cur_s:=private.confidence_row_legacy(tg_table_name,oldj); cur_src:='legacy'; end if;
  if not explicit and private.confidence_rough_date(tg_table_name,k,oldj) and cur_s>2 then cur_s:=2; end if;

  d:=private.confidence_decide(cur,cur_s,cur_src,nxt,inc_s,inc_src);
  if d='write' then
   scores:=scores||jsonb_build_object(k,jsonb_build_object('s',inc_s,'src',inc_src,'at',now_s,'prev',jsonb_build_object('s',cur_s,'src',cur_src)));
   continue;
  end if;
  if d='raise' then
   scores:=scores||jsonb_build_object(k,jsonb_build_object('s',greatest(cur_s,4),'src','agreement:'||split_part(cur_src,':',1)||'+'||split_part(inc_src,':',1),'at',now_s,'prev',jsonb_build_object('s',cur_s,'src',cur_src)));
  end if;
  -- keep, raise or disagree: the stored value stays.
  foreach col in array cols loop newj:=jsonb_set(newj,array[col],coalesce(oldj->col,'null'::jsonb)); end loop;
  restored:=true;
  if d='disagree' then perform private.confidence_note_disagreement(tg_table_name,oldj,k,cur,cur_s,cur_src,nxt,inc_s,inc_src); end if;
 end loop;

 if restored then new:=jsonb_populate_record(new,newj); end if;
 new.confidence_scores:=case when scores='{}'::jsonb and old.confidence_scores is null then null else scores end;
 return new;
end $$;

-- 4. The link gate ---------------------------------------------------------------------------------------------------
-- One score per row. An automatic writer may create links (scored with its source) and may change a link only when
-- its score is higher than the link's; a person's own save scores 9 (8 for someone outside the team).
create or replace function private.confidence_link_gate() returns trigger
language plpgsql security definer set search_path='' as $$
declare w jsonb:=private.declared_writer(); mode text; hdr text; p jsonb; cur_s int; inc_s int; inc_src text; oldj jsonb; newj jsonb;
 bookkeeping text[]:=array['updated_at','created_at','confidence_score','confidence_source'];
begin
 if w is not null then mode:=w->>'mode';
 else
  begin hdr:=coalesce(nullif(current_setting('request.headers',true),'')::json->>'x-buildpath-edit','');
  exception when others then hdr:=''; end;
  if coalesce(current_setting('buildpath.user_edit',true),'')='on' or hdr='user' or (select auth.uid()) is not null then mode:='person'; end if;
 end if;
 if mode is null or mode='undo' then return new; end if;
 if mode='person' then
  p:=coalesce(private.confidence_person(to_jsonb(new)),jsonb_build_object('source','team','score',9));
  inc_s:=(p->>'score')::int; inc_src:=p->>'source';
 else
  inc_s:=coalesce((w->>'score')::int,1); inc_src:=coalesce(w->>'source','ai_guess');
 end if;
 if tg_op='INSERT' then
  if mode='person' then new.confidence_score:=inc_s; new.confidence_source:=inc_src;
  else new.confidence_score:=least(inc_s,coalesce(new.confidence_score,inc_s)); new.confidence_source:=coalesce(new.confidence_source,inc_src); end if;
  return new;
 end if;
 oldj:=to_jsonb(old)-bookkeeping; newj:=to_jsonb(new)-bookkeeping;
 if oldj=newj then
  -- Nothing but the score changed: an automatic writer does not rescore a link on its own say-so.
  if mode='auto' then new.confidence_score:=old.confidence_score; new.confidence_source:=old.confidence_source; end if;
  return new;
 end if;
 if mode='person' then new.confidence_score:=inc_s; new.confidence_source:=inc_src; return new; end if;
 cur_s:=coalesce(old.confidence_score,private.confidence_link_legacy_score(tg_table_name,to_jsonb(old)));
 -- Equal score: only filling blanks counts as more specific (rule 3).
 if cur_s>=9 or inc_s<cur_s or (inc_s=cur_s and exists(select 1 from jsonb_each(newj) e
      where (oldj->e.key) is distinct from e.value and not private.confidence_blank(oldj->e.key))) then
  perform private.confidence_note_disagreement(tg_table_name,to_jsonb(old),'row',oldj,cur_s,coalesce(old.confidence_source,'legacy'),newj,inc_s,inc_src);
  return old;  -- the stored link stays exactly as it was
 end if;
 new.confidence_score:=inc_s; new.confidence_source:=inc_src;
 return new;
end $$;

-- 5. Backfill --------------------------------------------------------------------------------------------------------
-- Every existing row gets a record default from its old values. The gate triggers do not exist yet, and the audit
-- triggers are switched off for these two statements so a score-only backfill does not fill the audit log.
alter table public.project_events        disable trigger consultation_audit_project_events;
alter table public.extraction_candidates disable trigger consultation_audit_extraction_candidates;

-- Events: the old 0–1 confidence where there is one (a figure read from a document); otherwise typed by the team.
update public.project_events set confidence_scores=jsonb_build_object('*',
   case when confidence is not null then jsonb_build_object('s',private.confidence_score_from_percent(round(confidence*100)),'src','legacy')
        else jsonb_build_object('s',9,'src','team') end || jsonb_build_object('at',to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')))
 where confidence_scores is null;
-- Change orders and daily logs: an AI draft still in draft is 1; anything a person wrote, sent or finalized is 9.
update public.change_orders set confidence_scores=jsonb_build_object('*',
   case when ai_generated and status='draft' then jsonb_build_object('s',1,'src','ai_draft')
        when ai_generated then jsonb_build_object('s',9,'src','team_confirm')
        else jsonb_build_object('s',9,'src','team') end || jsonb_build_object('at',to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')))
 where confidence_scores is null;
update public.daily_logs set confidence_scores=jsonb_build_object('*',
   case when ai_generated and status='draft' then jsonb_build_object('s',1,'src','ai_draft')
        when ai_generated then jsonb_build_object('s',9,'src','team_confirm')
        else jsonb_build_object('s',9,'src','team') end || jsonb_build_object('at',to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')))
 where confidence_scores is null;
-- Extraction candidates: AI drafts (1) until a person accepted them (9).
update public.extraction_candidates set confidence_scores=jsonb_build_object('*',
   case when status in ('accepted','merged') then jsonb_build_object('s',9,'src','team_confirm')
        else jsonb_build_object('s',1,'src','ai_draft') end || jsonb_build_object('at',to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')))
 where confidence_scores is null;
-- People and companies were all added by the team (typed in, or accepted from a document).
update public.people    set confidence_scores=jsonb_build_object('*',jsonb_build_object('s',9,'src','team','at',to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'))) where confidence_scores is null;
update public.companies set confidence_scores=jsonb_build_object('*',jsonb_build_object('s',9,'src','team','at',to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'))) where confidence_scores is null;
-- Links: confirmed by a person 9, else the old 0–1 confidence, else 3.
update public.relationships set confidence_score=private.confidence_link_legacy_score('relationships',to_jsonb(relationships)),
   confidence_source=case when is_user_confirmed then 'team' else 'legacy' end
 where confidence_score is null;
update public.evidence_links set confidence_score=3, confidence_source='legacy' where confidence_score is null;

alter table public.project_events        enable trigger consultation_audit_project_events;
alter table public.extraction_candidates enable trigger consultation_audit_extraction_candidates;

-- 6. Triggers --------------------------------------------------------------------------------------------------------
create trigger aab_confidence_gate before insert or update on public.project_events        for each row execute function private.confidence_gate();
create trigger aab_confidence_gate before insert or update on public.change_orders         for each row execute function private.confidence_gate();
create trigger aab_confidence_gate before insert or update on public.daily_logs            for each row execute function private.confidence_gate();
create trigger aab_confidence_gate before insert or update on public.extraction_candidates for each row execute function private.confidence_gate();
create trigger aab_confidence_gate before insert or update on public.people                for each row execute function private.confidence_gate();
create trigger aab_confidence_gate before insert or update on public.companies             for each row execute function private.confidence_gate();
create trigger aab_confidence_gate before insert or update on public.relationships         for each row execute function private.confidence_link_gate();
create trigger aab_confidence_gate before insert or update on public.evidence_links        for each row execute function private.confidence_link_gate();

-- 7. Reading a score -------------------------------------------------------------------------------------------------
-- The score of one field of a record the caller can see: locked (10), the field's stored score, the record default,
-- the old columns, else 3; a rough date reads as 2. Security invoker: row level security decides what it can see.
create or replace function public.fact_confidence(p_table text, p_id uuid, p_field text) returns integer
language plpgsql stable set search_path='' as $$
declare r jsonb; s jsonb; v integer;
begin
 if p_table not in ('project_events','change_orders','daily_logs','extraction_candidates','people','companies') then raise exception 'Unknown record type'; end if;
 execute format('select to_jsonb(x) from public.%I x where id=$1',p_table) into r using p_id;
 if r is null then return null; end if;
 if private.confidence_locked(p_table,r,p_field) then return 10; end if;
 s:=r->'confidence_scores';
 if (s->p_field->>'s') ~ '^\d+$' then return (s->p_field->>'s')::int; end if;
 if (s->'*'->>'s') ~ '^\d+$' then v:=(s->'*'->>'s')::int;
 else v:=private.confidence_row_legacy(p_table,r); end if;
 if v>2 and private.confidence_rough_date(p_table,p_field,r) then v:=2; end if;
 return v;
end $$;

-- 8. Access ----------------------------------------------------------------------------------------------------------
revoke all on function private.confidence_source_score(text) from public, anon, authenticated, service_role;
revoke all on function private.confidence_score_from_percent(numeric) from public, anon, authenticated, service_role;
revoke all on function private.declared_writer() from public, anon, authenticated, service_role;
revoke all on function private.confidence_person(jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_field_key(text,text) from public, anon, authenticated, service_role;
revoke all on function private.confidence_blank(jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_norm(jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_specificity(jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_more_specific(jsonb,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_independent(text,text) from public, anon, authenticated, service_role;
revoke all on function private.confidence_decide(jsonb,integer,text,jsonb,integer,text) from public, anon, authenticated, service_role;
revoke all on function private.confidence_legacy_score(jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_rough_date(text,text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_row_legacy(text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_link_legacy_score(text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.confidence_locked(text,jsonb,text) from public, anon, authenticated, service_role;
revoke all on function private.confidence_note_disagreement(text,jsonb,text,jsonb,integer,text,jsonb,integer,text) from public, anon, authenticated, service_role;
revoke all on function private.confidence_gate() from public, anon, authenticated, service_role;
revoke all on function private.confidence_link_gate() from public, anon, authenticated, service_role;
revoke all on function public.fact_confidence(text,uuid,text) from public, anon, authenticated, service_role;
-- The read helper runs as the caller and needs the private helpers it calls.
grant execute on function private.confidence_score_from_percent(numeric) to authenticated, service_role;
grant execute on function private.confidence_legacy_score(jsonb) to authenticated, service_role;
grant execute on function private.confidence_rough_date(text,text,jsonb) to authenticated, service_role;
grant execute on function private.confidence_row_legacy(text,jsonb) to authenticated, service_role;
grant execute on function private.confidence_locked(text,jsonb,text) to authenticated, service_role;
grant execute on function public.fact_confidence(text,uuid,text) to authenticated, service_role;
