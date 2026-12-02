-- Core, Phase 8: open the job to outsiders. Adapted from LifePath @ f664ba8 (sharing levels, item_shares).
-- Guests are never organization members (a member sees every job). They get no access to any table: one function
-- returns exactly the fields their level allows. Additive only.

create table public.project_guests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  email text not null check (email=lower(btrim(email)) and length(email) between 3 and 320),
  name text check (length(name)<=120),
  kind text not null check (kind in ('client','sub','inspector','other')),
  level text not null check (level in ('basics','selections','money','custom')),
  sections text[] not null default '{}' check (sections <@ array['progress','schedule','photos','selections','change_orders','contract']),
  trade text check (length(trade)<=120),
  token_hash text unique,
  expires_at timestamptz not null default now()+interval '14 days',
  status text not null default 'invited' check (status in ('invited','active','revoked')),
  user_id uuid references auth.users(id) on delete cascade,
  created_by uuid,
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  unique (project_id,email),
  -- A sub never sees money or selections, and needs a trade to see a slice.
  constraint project_guests_sub check (kind<>'sub' or (not sections && array['change_orders','contract','selections'] and nullif(btrim(trade),'') is not null))
);
create index idx_project_guests_user on public.project_guests(user_id) where user_id is not null;
create table public.guest_item_shares (
  id uuid primary key default gen_random_uuid(),
  guest_id uuid not null references public.project_guests(id) on delete cascade,
  kind text not null check (kind in ('change_order','document')),
  item_id uuid not null,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (guest_id,kind,item_id)
);
alter table public.project_guests enable row level security;
alter table public.guest_item_shares enable row level security;
revoke all on public.project_guests, public.guest_item_shares from public, anon, authenticated;
-- The invite token is never readable, not even hashed.
grant select (id,project_id,email,name,kind,level,sections,trade,expires_at,status,created_by,created_at,accepted_at) on public.project_guests to authenticated;
grant select on public.guest_item_shares to authenticated;
create policy "access managers read guests" on public.project_guests for select to authenticated using (private.can_project(project_id,'manage_access'));
create policy "access managers read shares" on public.guest_item_shares for select to authenticated
 using (exists(select 1 from public.project_guests g where g.id=guest_id and private.can_project(g.project_id,'manage_access')));

create or replace function private.guest_sections(p_level text, p_kind text) returns text[] language sql immutable set search_path='' as $$
 select case when p_kind='sub' then array['progress','schedule']
  when p_level='basics' then array['progress','schedule','photos']
  when p_level='selections' then array['progress','schedule','photos','selections']
  when p_level='money' then array['progress','schedule','photos','selections','change_orders','contract'] else '{}'::text[] end $$;
revoke all on function private.guest_sections(text,text) from public, anon;

-- Returns the link's token once. Inviting the same email again makes a fresh link and stops the old one.
create or replace function public.invite_guest(p_project uuid,p_email text,p_name text,p_kind text,p_level text,p_sections text[] default null,p_trade text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare t text:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-',''); g uuid; s text[];
begin
 if not private.can_project(p_project,'manage_access') then raise exception 'You do not have access to invite people.' using errcode='42501'; end if;
 if coalesce(btrim(p_email),'') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter an email address.'; end if;
 s:=case when p_level='custom' then coalesce(p_sections,'{}') else private.guest_sections(p_level,p_kind) end;
 insert into public.project_guests as x(project_id,email,name,kind,level,sections,trade,token_hash,created_by)
 values(p_project,lower(btrim(p_email)),nullif(btrim(p_name),''),p_kind,p_level,s,nullif(btrim(p_trade),''),encode(sha256(convert_to(t,'UTF8')),'hex'),auth.uid())
 on conflict (project_id,email) do update set name=excluded.name,kind=excluded.kind,level=excluded.level,sections=excluded.sections,trade=excluded.trade,
  token_hash=excluded.token_hash,created_by=excluded.created_by,expires_at=now()+interval '14 days',status='invited',user_id=null,accepted_at=null
 returning x.id into g;
 return jsonb_build_object('id',g,'token',t);
end $$;

create or replace function public.set_guest_access(p_guest uuid,p_level text,p_sections text[] default null) returns void
language plpgsql security definer set search_path='' as $$
declare g public.project_guests;
begin
 select * into g from public.project_guests where id=p_guest for update;
 if g.id is null or not private.can_project(g.project_id,'manage_access') then raise exception 'That person could not be found.' using errcode='42501'; end if;
 update public.project_guests set level=p_level,sections=case when p_level='custom' then coalesce(p_sections,'{}') else private.guest_sections(p_level,g.kind) end where id=g.id;
end $$;

create or replace function public.revoke_guest(p_guest uuid) returns void language plpgsql security definer set search_path='' as $$
declare g public.project_guests;
begin
 select * into g from public.project_guests where id=p_guest for update;
 if g.id is null or not private.can_project(g.project_id,'manage_access') then raise exception 'That person could not be found.' using errcode='42501'; end if;
 update public.project_guests set status='revoked',token_hash=null where id=g.id;
end $$;

-- Only the person whose confirmed email was invited can use a link, and only once.
create or replace function public.accept_guest_invite(p_token text) returns uuid language plpgsql security definer set search_path='' as $$
declare g public.project_guests; me text;
begin
 select lower(u.email) into me from auth.users u where u.id=auth.uid() and u.email_confirmed_at is not null;
 select * into g from public.project_guests where token_hash=encode(sha256(convert_to(coalesce(p_token,''),'UTF8')),'hex') for update;
 if me is null or g.id is null or g.status<>'invited' or g.expires_at<now() or g.email<>me then raise exception 'This link is not valid for your account.' using errcode='42501'; end if;
 update public.project_guests set status='active',user_id=auth.uid(),accepted_at=now(),token_hash=null where id=g.id;
 return g.id;
end $$;

-- Safety records (marked any of the ways BuildPath marks them), bids, sub pricing, internal notes and conversations are
-- never shared. Checked when sharing and on every read, so a file re-labelled later stops showing.
-- People can write any storage_path on their own rows, so a row never proves who owns a file. The file's folder does:
-- storage only lets a job's own people upload into it. Labels that block a file count only from the same company.
create or replace function private.guest_path_ok(p_project uuid,p_path text) returns boolean language sql stable security definer set search_path='' as $$
 select p_path is not null and p_path !~ '(^|/)\.\.?(/|$)' and split_part(p_path,'/',1)=p_project::text
  and not exists(select 1 from public.evidence e join public.projects p on p.id=e.project_id where e.storage_path=p_path and p.organization_id=(select o.organization_id from public.projects o where o.id=p_project)
   and (e.evidence_type ~* '(safety|injur|incident|bid|quote|proposal|estimate|invoice|receipt|transcript|call|text_message|email|note|sow|subcontract|margin|cost|budget)'
    or coalesce(e.metadata->>'capture_type','') ~* '(safety|injur|incident|invoice|receipt|voice_note)'))
  and not exists(select 1 from public.field_submissions f join public.projects p on p.id=f.project_id where f.storage_path=p_path and p.organization_id=(select o.organization_id from public.projects o where o.id=p_project)
   and f.submission_type in ('incident','safety','work_injury','invoice','receipt','voice_note')) $$;
create or replace function private.guest_shareable(p_evidence uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.evidence e where e.id=p_evidence and private.guest_path_ok(e.project_id,e.storage_path)
  and not exists(select 1 from public.field_submissions f where f.evidence_id=e.id and f.project_id=e.project_id and f.submission_type in ('incident','safety','work_injury','invoice','receipt','voice_note'))) $$;
-- A selection often has no file, so its labels are checked without one.
create or replace function private.guest_selection_ok(p_evidence uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.evidence e where e.id=p_evidence and e.evidence_type='selection'
  and coalesce(e.metadata->>'capture_type','') !~* '(safety|injur|incident|invoice|receipt|voice_note)'
  and (e.storage_path is null or private.guest_path_ok(e.project_id,e.storage_path))
  and not exists(select 1 from public.field_submissions f where f.evidence_id=e.id and f.project_id=e.project_id and f.submission_type in ('incident','safety','work_injury','invoice','receipt','voice_note'))) $$;
revoke all on function private.guest_path_ok(uuid,text), private.guest_shareable(uuid), private.guest_selection_ok(uuid) from public, anon, authenticated;

create or replace function public.share_item(p_guest uuid,p_kind text,p_item uuid,p_on boolean) returns void
language plpgsql security definer set search_path='' as $$
declare g public.project_guests; ok boolean;
begin
 select * into g from public.project_guests where id=p_guest for update;
 if g.id is null or not private.can_project(g.project_id,'manage_access') then raise exception 'That person could not be found.' using errcode='42501'; end if;
 if not p_on then delete from public.guest_item_shares where guest_id=g.id and kind=p_kind and item_id=p_item; return; end if;
 ok:=case p_kind when 'change_order' then exists(select 1 from public.change_orders c where c.id=p_item and c.project_id=g.project_id and c.status in ('sent','approved','declined'))
  when 'document' then exists(select 1 from public.evidence e where e.id=p_item and e.project_id=g.project_id) and private.guest_shareable(p_item) else false end;
 if not ok then raise exception 'That item cannot be shared.'; end if;
 insert into public.guest_item_shares(guest_id,kind,item_id,created_by) values(g.id,p_kind,p_item,auth.uid()) on conflict do nothing;
end $$;

create or replace function private.my_guest(p_guest uuid) returns public.project_guests language sql stable security definer set search_path='' as $$
 select g from public.project_guests g where g.id=p_guest and g.user_id=auth.uid() and g.status='active' $$;
revoke all on function private.my_guest(uuid) from public, anon, authenticated;

create or replace function public.my_guest_jobs() returns table(guest_id uuid,project_name text,kind text) language sql stable security definer set search_path='' as $$
 select g.id,p.name,g.kind from public.project_guests g join public.projects p on p.id=g.project_id where g.user_id=auth.uid() and g.status='active' order by p.name $$;

-- Named fields only. Never here: notes, line items, costs, reasons, vendors, other bids, people or safety records.
create or replace function public.guest_view(p_guest uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare g public.project_guests:=private.my_guest(p_guest); out jsonb;
begin
 if g.id is null then raise exception 'This job is not shared with you.' using errcode='42501'; end if;
 select jsonb_build_object('name',p.name,'kind',g.kind,'sections',to_jsonb(g.sections)) into out from public.projects p where p.id=g.project_id;
 if 'progress'=any(g.sections) then out:=out||jsonb_build_object('progress',(select round(avg(a.percent_complete)) from public.project_activities a where a.project_id=g.project_id and (g.kind<>'sub' or lower(btrim(a.trade))=lower(btrim(g.trade))))); end if;
 if 'schedule'=any(g.sections) then out:=out||jsonb_build_object('schedule',(select coalesce(jsonb_agg(jsonb_build_object('name',a.name,'start',a.planned_start,'finish',a.planned_finish,'percent',a.percent_complete) order by a.planned_start,a.name),'[]')
  from public.project_activities a where a.project_id=g.project_id and (g.kind<>'sub' or lower(btrim(a.trade))=lower(btrim(g.trade))))); end if;
 if 'photos'=any(g.sections) then out:=out||jsonb_build_object('photos',(select coalesce(jsonb_agg(x.j),'[]') from (select jsonb_build_object('path',f.storage_path,'taken',coalesce(f.taken_at,f.occurred_at)) j
  from public.field_submissions f where f.project_id=g.project_id and f.submission_type='progress' and f.media_type like 'image%' and private.guest_path_ok(f.project_id,f.storage_path) order by f.created_at desc limit 200) x)); end if;
 if 'selections'=any(g.sections) then out:=out||jsonb_build_object('selections',(select coalesce(jsonb_agg(jsonb_build_object('title',e.title,'date',e.occurred_at) order by e.occurred_at),'[]') from public.evidence e where e.project_id=g.project_id and e.evidence_type='selection' and private.guest_selection_ok(e.id))); end if;
 if 'contract'=any(g.sections) then out:=out||jsonb_build_object('contract',(select p.original_budget from public.projects p where p.id=g.project_id)); end if;
 out:=out||jsonb_build_object('change_orders',(select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'number',c.number,'title',c.title,'description',c.description,'amount',c.amount,'days',c.schedule_impact_days,'status',c.status) order by c.number),'[]')
  from public.change_orders c where c.project_id=g.project_id and c.status in ('sent','approved','declined')
   and ('change_orders'=any(g.sections) or exists(select 1 from public.guest_item_shares s where s.guest_id=g.id and s.kind='change_order' and s.item_id=c.id))));
 out:=out||jsonb_build_object('documents',(select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'title',e.title,'path',e.storage_path,'bucket',case when e.source_system='field_capture' then 'field-capture' else 'project-evidence' end) order by e.created_at),'[]')
  from public.guest_item_shares s join public.evidence e on e.id=s.item_id and e.project_id=g.project_id where s.guest_id=g.id and s.kind='document' and private.guest_shareable(e.id)));
 return out;
end $$;

-- The files behind what they can see, and nothing else.
create or replace function private.guest_document(p_path text,p_field boolean) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.evidence e join public.guest_item_shares s on s.kind='document' and s.item_id=e.id join public.project_guests g on g.id=s.guest_id and g.project_id=e.project_id
  where e.storage_path=p_path and (coalesce(e.source_system,'')='field_capture')=p_field and g.user_id=auth.uid() and g.status='active' and private.guest_shareable(e.id)) $$;
revoke all on function private.guest_document(text,boolean) from public, anon, authenticated;
create or replace function private.guest_file(p_bucket text,p_path text) returns boolean language sql stable security definer set search_path='' as $$
 select case p_bucket
  when 'field-capture' then exists(select 1 from public.field_submissions f join public.project_guests g on g.project_id=f.project_id
   where f.storage_path=p_path and g.user_id=auth.uid() and g.status='active' and 'photos'=any(g.sections) and f.submission_type='progress' and f.media_type like 'image%' and private.guest_path_ok(f.project_id,p_path))
   or private.guest_document(p_path,true)
  when 'project-evidence' then private.guest_document(p_path,false)
  else false end $$;
revoke all on function private.guest_file(text,text) from public, anon;
grant execute on function private.guest_file(text,text) to authenticated;
create policy "guests read shared files" on storage.objects for select to authenticated using (bucket_id in ('field-capture','project-evidence') and private.guest_file(bucket_id,name));

revoke all on function public.invite_guest(uuid,text,text,text,text,text[],text), public.set_guest_access(uuid,text,text[]), public.revoke_guest(uuid), public.accept_guest_invite(text),
 public.share_item(uuid,text,uuid,boolean), public.my_guest_jobs(), public.guest_view(uuid) from public, anon;
grant execute on function public.invite_guest(uuid,text,text,text,text,text[],text), public.set_guest_access(uuid,text,text[]), public.revoke_guest(uuid), public.accept_guest_invite(text),
 public.share_item(uuid,text,uuid,boolean), public.my_guest_jobs(), public.guest_view(uuid) to authenticated;
