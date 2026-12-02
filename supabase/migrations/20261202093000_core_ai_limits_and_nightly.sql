-- Core, Phase 6: limits on AI spending, an AI on/off setting per person, and nightly jobs. Adapted from LifePath
-- @ f664ba8 (use_ai_quota, spend caps, AI opt-out, maintenance). See docs/LIFEPATH_CORE_PORT.md.
-- The numbers match lib/core/spending-limits.ts; tests/ai-limits.integration.mjs checks that they agree.
create extension if not exists pg_cron;

-- 1. Limits: private tables that only the database reads ------------------------------------------------------------
create table private.account_roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role='owner')
);
create table private.ai_daily_limits (feature text primary key check (feature in ('text','documents','vision')), uses integer not null check (uses>=0));
create table private.spend_caps (service text primary key check (service in ('ai','storage','places')), monthly_cents integer not null check (monthly_cents>=0),
  account_cents integer check (account_cents>=0)); -- the most one account may use of it in a month
create table private.spend_unit_costs (unit text primary key, service text not null references private.spend_caps(service), cents numeric(10,3) not null check (cents>0));
create table private.ai_usage (
  user_id uuid not null references auth.users(id) on delete cascade, day date not null,
  feature text not null references private.ai_daily_limits(feature), uses integer not null default 0, primary key (user_id,day,feature)
);
create table private.spend_usage (
  month date not null, service text not null references private.spend_caps(service),
  cents numeric(12,3) not null default 0, uses integer not null default 0, primary key (month,service)
);
create table private.job_runs (id bigint generated always as identity primary key, job text not null, started_at timestamptz not null default clock_timestamp(), finished_at timestamptz, result jsonb);
insert into private.ai_daily_limits values ('text',150),('documents',40),('vision',200);
insert into private.spend_caps values ('ai',2500,500),('storage',1000,null),('places',1000,null);
insert into private.spend_unit_costs values ('ai:text','ai',5),('ai:documents','ai',8),('ai:vision','ai',10);

create table public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade default auth.uid(),
  ai_enabled boolean not null default true,
  updated_at timestamptz not null default now()
);
comment on table public.user_settings is 'A person''s own settings. ai_enabled=false: nothing they do is sent to AI.';

do $$ declare t text; begin
 foreach t in array array['account_roles','ai_daily_limits','spend_caps','spend_unit_costs','ai_usage','spend_usage','job_runs'] loop
  execute format('alter table private.%I enable row level security',t);
  execute format('revoke all on table private.%I from public, anon, authenticated, service_role',t);
 end loop;
end $$;
alter table public.user_settings enable row level security;
revoke all on table public.user_settings from public, anon, authenticated;
grant select, insert, update on table public.user_settings to authenticated;
grant all on table public.user_settings to service_role;
create policy "people read their settings" on public.user_settings for select to authenticated using (user_id=(select auth.uid()));
create policy "people add their settings" on public.user_settings for insert to authenticated with check (user_id=(select auth.uid()));
create policy "people change their settings" on public.user_settings for update to authenticated using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));

-- One use: the person's setting, their daily limit, then the monthly cap for everyone. A refusal is never counted.
-- One account may use only its share of the month, so no single account can pause AI for everyone.
-- The owner account has no daily limit or share; the monthly cap is about money, so it applies to every account.
create function public.use_ai(p_feature text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 u uuid:=(select auth.uid()); today date:=(now() at time zone 'America/Chicago')::date; m date:=date_trunc('month',now() at time zone 'America/Chicago')::date;
 lim integer; n integer; cost numeric; cap integer; share integer; spent numeric; is_owner boolean;
begin
 if u is null then raise exception 'Please sign in.' using errcode='42501'; end if;
 select l.uses into lim from private.ai_daily_limits l where l.feature=p_feature;
 select c.cents into cost from private.spend_unit_costs c where c.unit='ai:'||p_feature;
 select c.monthly_cents,c.account_cents into cap,share from private.spend_caps c where c.service='ai';
 if lim is null or cost is null or cap is null then raise exception 'Unknown AI feature.'; end if;
 is_owner:=exists(select 1 from private.account_roles r where r.user_id=u and r.role='owner');
 if exists(select 1 from public.user_settings s where s.user_id=u and not s.ai_enabled) then return jsonb_build_object('allowed',false,'reason','off'); end if;
 insert into private.ai_usage(user_id,day,feature) values(u,today,p_feature) on conflict do nothing;
 select a.uses into n from private.ai_usage a where a.user_id=u and a.day=today and a.feature=p_feature for update;
 if n>=lim and not is_owner then
  return jsonb_build_object('allowed',false,'reason','daily','limit',lim); end if;
 insert into private.spend_usage(month,service) values(m,'ai') on conflict do nothing;
 select s.cents into spent from private.spend_usage s where s.month=m and s.service='ai' for update;
 if not is_owner and share is not null and cost+coalesce((select sum(a.uses*c.cents) from private.ai_usage a join private.spend_unit_costs c on c.unit='ai:'||a.feature
   where a.user_id=u and a.day>=m),0)>share then return jsonb_build_object('allowed',false,'reason','account'); end if;
 if spent+cost>cap then return jsonb_build_object('allowed',false,'reason','paused'); end if;
 update private.spend_usage s set cents=s.cents+cost, uses=s.uses+1 where s.month=m and s.service='ai';
 update private.ai_usage a set uses=a.uses+1 where a.user_id=u and a.day=today and a.feature=p_feature;
 return jsonb_build_object('allowed',true);
end $$;

-- For the settings panel: on or off, today's use, and whether the month's budget is used up. Never anyone else's use.
create function public.ai_status() returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
  'enabled',coalesce((select s.ai_enabled from public.user_settings s where s.user_id=auth.uid()),true),
  'unlimited',exists(select 1 from private.account_roles r where r.user_id=auth.uid() and r.role='owner'),
  'paused',coalesce((select s.cents+(select min(c.cents) from private.spend_unit_costs c where c.service='ai')>(select c.monthly_cents from private.spend_caps c where c.service='ai')
    from private.spend_usage s where s.service='ai' and s.month=date_trunc('month',now() at time zone 'America/Chicago')::date),false),
  'today',(select jsonb_object_agg(l.feature,jsonb_build_object('limit',l.uses,'used',coalesce((select a.uses from private.ai_usage a
    where a.user_id=auth.uid() and a.feature=l.feature and a.day=(now() at time zone 'America/Chicago')::date),0))) from private.ai_daily_limits l))
 where auth.uid() is not null $$;

-- 2. Nightly jobs --------------------------------------------------------------------------------------------------
-- Only copies that say exactly the same thing. Close matches (ABC Electric / ABC Electrical LLC) are handled when a
-- person opens the job (lib/core/record-auto-merge.ts). Each merge goes through merge_records: logged, with Undo.
create function private.nightly_duplicates() returns integer
language plpgsql security definer set search_path='' as $$
declare g record; n integer:=0; prior text:=coalesce(current_setting('request.jwt.claims',true),'');
begin
 perform set_config('request.jwt.claims','{"role":"service_role"}',true);
 for g in
  with c as (
   select 'companies'::text t, x.organization_id::text||'|'||lower(regexp_replace(btrim(x.name),'\s+',' ','g')) k, x.id, x.created_at,
     (x.company_type is not null)::int filled, jsonb_build_array(nullif(x.company_type,'')) facts, 1 grp
    from public.companies x where x.merged_into_id is null and btrim(coalesce(x.name,''))<>''
   union all
   select 'people', x.organization_id::text||'|'||lower(btrim(x.email))||'|'||lower(regexp_replace(btrim(coalesce(x.first_name,'')||' '||coalesce(x.last_name,'')),'\s+',' ','g')), x.id, x.created_at,
     num_nonnulls(x.phone,x.title,x.company_id), jsonb_build_array(nullif(regexp_replace(coalesce(x.phone,''),'\D','','g'),''),x.company_id), 2
    from public.people x where x.merged_into_id is null and btrim(coalesce(x.email,''))<>'' and btrim(coalesce(x.first_name,''))<>'' and btrim(coalesce(x.last_name,''))<>''
   union all
   select 'project_events', concat_ws('|',x.project_id,x.event_type,lower(regexp_replace(btrim(x.title),'\s+',' ','g')),(x.start_at at time zone 'UTC')::date,x.date_precision), x.id, x.created_at,
     num_nonnulls(x.description,x.end_at,x.cost_impact,x.schedule_impact_days),
     jsonb_build_array(nullif(lower(btrim(x.description)),''),x.end_at,x.cost_impact,x.schedule_impact_days,x.status), 3
    from public.project_events x where x.merged_into_id is null and x.event_type<>'meeting' and x.start_at is not null and btrim(coalesce(x.title,''))<>''
  )
  select t, grp, array_agg(id order by exists(select 1 from public.locked_fields l where l.source_table=c.t and l.source_id=c.id) desc, filled desc, created_at, id) ids
   from c group by t,grp,k having count(*) between 2 and 21
    -- Where two copies both say something, they say the same thing.
    and count(distinct nullif(facts->0,'null'))<=1 and count(distinct nullif(facts->1,'null'))<=1 and count(distinct nullif(facts->2,'null'))<=1
    and count(distinct nullif(facts->3,'null'))<=1 and count(distinct nullif(facts->4,'null'))<=1
   order by grp limit 500
 loop
  begin
   if public.merge_records(g.t,g.ids[1],g.ids[2:],true,'Exactly the same') is not null then n:=n+1; end if;
  exception when others then null; -- locked or changed meanwhile: it stays as it is
  end;
 end loop;
 perform set_config('request.jwt.claims',prior,true);
 return n;
end $$;

-- A document whose reading was cut off goes back in line; the app finishes it the next time
-- the person who uploaded it opens the job, with their own access to the file.
create function private.requeue_extractions() returns integer
language plpgsql security definer set search_path='' as $$
declare n integer;
begin
 update public.ingestion_jobs j set status='queued'
  where j.status='processing' and j.created_at<now()-interval '1 hour' and j.storage_path like j.project_id::text||'/%'
   and coalesce(j.mime_type,'')<>'application/x-buildpath-field'
   -- Only plain document uploads: recordings and captures have their own readers.
   and exists(select 1 from public.evidence e where e.id=j.evidence_id and e.project_id=j.project_id and e.storage_path=j.storage_path
    and e.source_system='file_upload' and e.created_by=j.created_by)
   and not exists(select 1 from public.field_submissions f where f.evidence_id=j.evidence_id);
 get diagnostics n=row_count;
 return n;
end $$;

create function private.nightly() returns void
language plpgsql security definer set search_path='' as $$
declare r bigint; out jsonb:='{}'::jsonb;
begin
 if not pg_try_advisory_xact_lock(hashtext('buildpath-nightly')) then return; end if;
 insert into private.job_runs(job) values('nightly') returning id into r;
 begin out:=out||jsonb_build_object('merged',private.nightly_duplicates()); exception when others then out:=out||jsonb_build_object('merge_error',sqlerrm); end;
 begin out:=out||jsonb_build_object('requeued',private.requeue_extractions()); exception when others then out:=out||jsonb_build_object('requeue_error',sqlerrm); end;
 delete from private.ai_usage where day<current_date-60;
 delete from private.job_runs where started_at<now()-interval '90 days';
 update private.job_runs set finished_at=clock_timestamp(), result=out where id=r;
end $$;
select cron.schedule('buildpath-nightly','30 8 * * *','select private.nightly()'); -- 2:30 am Central

-- 3. "What changed on your jobs": worked out when asked, as the person asking, so it only ever shows what they may see.
create function public.what_changed(p_since timestamptz)
returns table (project_id uuid, project_name text, kind text, added integer, changed integer, titles text[])
language sql stable security invoker set search_path='' as $$
 select r.project_id, p.name, r.kind, count(*) filter (where r.created_at>=p_since)::int, count(*) filter (where r.created_at<p_since)::int,
  (array_agg(left(r.title,120) order by r.updated_at desc) filter (where r.title<>''))[1:3]
 from public.records r join public.projects p on p.id=r.project_id
 where r.updated_at>=greatest(p_since,now()-interval '31 days') group by 1,2,3 order by p.name, r.kind $$;

revoke all on function public.use_ai(text), public.ai_status(), public.what_changed(timestamptz) from public, anon;
grant execute on function public.use_ai(text), public.ai_status(), public.what_changed(timestamptz) to authenticated;
revoke all on function private.nightly_duplicates(), private.requeue_extractions(), private.nightly() from public, anon, authenticated, service_role;
