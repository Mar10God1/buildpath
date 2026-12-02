-- Core, Phase 8: guest upload links. Adapted from LifePath @ f664ba8 (event guestbook).
-- A link and a first name add photos and a note. Only the server (service_role) writes, through the functions below,
-- which lock the link first. Guests have no database or storage access. Additive only.

create table public.guest_upload_links (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  label text not null check (length(btrim(label)) between 1 and 80),
  token_hash text not null unique,
  closed_at timestamptz,
  expires_at timestamptz not null default now()+interval '90 days',
  created_by uuid,
  created_at timestamptz not null default now()
);
create index idx_guest_upload_links_project on public.guest_upload_links(project_id);
create table public.guest_uploads (
  id uuid primary key default gen_random_uuid(),
  link_id uuid not null references public.guest_upload_links(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  submission_id uuid not null,
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  name text not null check (length(btrim(name)) between 1 and 80),
  note text check (length(note)<=2000),
  photos text[] not null default '{}' check (cardinality(photos)<=5),
  status text not null default 'reserved' check (status in ('reserved','published','removed')),
  attempt_id uuid,
  attempt_at timestamptz,
  removed_by uuid,
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (link_id,submission_id)
);
create index idx_guest_uploads_project on public.guest_uploads(project_id,created_at desc);
create table public.guest_upload_attempts (
  id bigint generated always as identity primary key,
  link_id uuid not null references public.guest_upload_links(id) on delete cascade,
  bytes bigint not null default 0,
  created_at timestamptz not null default now()
);
create index idx_guest_upload_attempts_link on public.guest_upload_attempts(link_id,created_at);

alter table public.guest_upload_links enable row level security;
alter table public.guest_uploads enable row level security;
alter table public.guest_upload_attempts enable row level security;
revoke all on public.guest_upload_links, public.guest_uploads, public.guest_upload_attempts from public, anon, authenticated;
grant select (id,project_id,label,closed_at,expires_at,created_by,created_at) on public.guest_upload_links to authenticated;
grant select (id,link_id,project_id,name,note,photos,status,removed_at,created_at) on public.guest_uploads to authenticated;
grant select on public.guest_upload_links to service_role;
create policy "access managers read upload links" on public.guest_upload_links for select to authenticated using (private.can_project(project_id,'manage_access'));
create policy "field reviewers read guest uploads" on public.guest_uploads for select to authenticated using (status='published' and private.can_project(project_id,'view_field'));

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types) values ('guest-uploads','guest-uploads',false,3145728,array['image/jpeg']) on conflict (id) do nothing;
create or replace function private.guest_upload_file(p_path text) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.guest_uploads u where u.status='published' and p_path=any(u.photos) and private.can_project(u.project_id,'view_field')) $$;
revoke all on function private.guest_upload_file(text) from public, anon;
grant execute on function private.guest_upload_file(text) to authenticated;
create policy "field reviewers read guest photos" on storage.objects for select to authenticated using (bucket_id='guest-uploads' and private.guest_upload_file(name));

create or replace function public.create_guest_upload_link(p_project uuid,p_label text,p_token_hash text) returns uuid language plpgsql security definer set search_path='' as $$
declare l uuid;
begin
 if not private.can_project(p_project,'manage_access') then raise exception 'You do not have access to make upload links.' using errcode='42501'; end if;
 if coalesce(p_token_hash,'') !~ '^[0-9a-f]{64}$' then raise exception 'That link could not be made.'; end if;
 insert into public.guest_upload_links(project_id,label,token_hash,created_by) values(p_project,btrim(p_label),p_token_hash,auth.uid()) returning id into l;
 return l;
end $$;
create or replace function public.close_guest_upload_link(p_link uuid) returns void language plpgsql security definer set search_path='' as $$
declare l public.guest_upload_links;
begin
 select * into l from public.guest_upload_links where id=p_link for update;
 if l.id is null or not private.can_project(l.project_id,'manage_access') then raise exception 'That link could not be found.' using errcode='42501'; end if;
 update public.guest_upload_links set closed_at=coalesce(closed_at,now()) where id=l.id;
end $$;
-- Hidden at once; the row and files stay, so it can be put back.
create or replace function public.set_guest_upload_removed(p_upload uuid,p_removed boolean) returns void language plpgsql security definer set search_path='' as $$
declare u public.guest_uploads;
begin
 select * into u from public.guest_uploads where id=p_upload for update;
 if u.id is null or u.status='reserved' or not private.can_project(u.project_id,'manage_project') or not private.can_project(u.project_id,'view_field') then raise exception 'That upload could not be found.' using errcode='42501'; end if;
 update public.guest_uploads set status=case when p_removed then 'removed' else 'published' end,removed_by=case when p_removed then auth.uid() end,removed_at=case when p_removed then now() end where id=u.id;
end $$;

-- Server only from here. Limits: 500 entries, 30 tries in 10 minutes, 1500 tries and 256 MiB over the link's life.
create or replace function public.guest_upload_reserve(p_token_hash text,p_submission uuid,p_payload_hash text,p_name text,p_note text,p_bytes bigint) returns jsonb
language plpgsql security definer set search_path='' as $$
declare l public.guest_upload_links; u public.guest_uploads; a uuid:=gen_random_uuid();
begin
 select * into l from public.guest_upload_links where token_hash=p_token_hash for update;
 if l.id is null or l.closed_at is not null or l.expires_at<now() then raise exception 'guest_upload_closed'; end if;
 if p_bytes is null or p_bytes not between 0 and 4194304 then raise exception 'guest_upload_invalid'; end if;
 select * into u from public.guest_uploads where link_id=l.id and submission_id=p_submission;
 if u.id is not null then
  if u.payload_hash<>p_payload_hash then raise exception 'guest_upload_invalid'; end if;
  if u.status='removed' then raise exception 'guest_upload_removed'; end if;
  if u.status='published' then return jsonb_build_object('id',u.id,'status','published'); end if;
  if u.attempt_id is not null and u.attempt_at>now()-interval '2 minutes' then raise exception 'guest_upload_busy'; end if;
 elsif (select count(*) from public.guest_uploads where link_id=l.id)>=500 then raise exception 'guest_upload_capacity_limit'; end if;
 if (select count(*) from public.guest_upload_attempts where link_id=l.id and created_at>now()-interval '10 minutes')>=30 then raise exception 'guest_upload_rate_limit'; end if;
 if (select count(*)>=1500 or coalesce(sum(bytes),0)+p_bytes>268435456 from public.guest_upload_attempts where link_id=l.id) then raise exception 'guest_upload_capacity_limit'; end if;
 insert into public.guest_upload_attempts(link_id,bytes) values(l.id,p_bytes);
 if u.id is null then
  insert into public.guest_uploads(link_id,project_id,submission_id,payload_hash,name,note,attempt_id,attempt_at)
  values(l.id,l.project_id,p_submission,p_payload_hash,btrim(p_name),nullif(btrim(p_note),''),a,now()) returning * into u;
 else update public.guest_uploads set attempt_id=a,attempt_at=now() where id=u.id; end if;
 return jsonb_build_object('id',u.id,'status','reserved','attempt',a,'prefix',l.project_id||'/'||l.id||'/'||u.id||'/'||a||'/');
end $$;
create or replace function public.guest_upload_publish(p_upload uuid,p_attempt uuid,p_photos text[]) returns void language plpgsql security definer set search_path='' as $$
declare l public.guest_upload_links; u public.guest_uploads; pre text;
begin
 select x.* into l from public.guest_upload_links x join public.guest_uploads g on g.link_id=x.id where g.id=p_upload for update of x;
 select * into u from public.guest_uploads where id=p_upload for update;
 if u.id is null or u.status<>'reserved' or u.attempt_id is distinct from p_attempt then raise exception 'guest_upload_invalid'; end if;
 if l.closed_at is not null or l.expires_at<now() then raise exception 'guest_upload_closed'; end if;
 pre:=u.project_id||'/'||l.id||'/'||u.id||'/'||p_attempt||'/';
 if exists(select 1 from unnest(p_photos) x where x is null or x !~ '/[0-4]\.jpg$' or left(x,length(pre))<>pre or length(x)<>length(pre)+5) then raise exception 'guest_upload_invalid'; end if;
 if u.note is null and coalesce(cardinality(p_photos),0)=0 then raise exception 'guest_upload_invalid'; end if;
 update public.guest_uploads set status='published',photos=coalesce(p_photos,'{}'),attempt_id=null,attempt_at=null where id=u.id;
end $$;
create or replace function public.guest_upload_release(p_upload uuid,p_attempt uuid) returns void language sql security definer set search_path='' as $$
 update public.guest_uploads set attempt_id=null,attempt_at=null where id=p_upload and attempt_id=p_attempt and status='reserved' $$;
-- What the upload page may show: the label, the job's name and whether it is open.
create or replace function public.guest_upload_page(p_token_hash text) returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('label',l.label,'job',p.name,'open',l.closed_at is null and l.expires_at>now()) from public.guest_upload_links l join public.projects p on p.id=l.project_id where l.token_hash=p_token_hash $$;
-- Removed uploads, so one can be put back.
create or replace function public.removed_guest_uploads(p_project uuid) returns table(id uuid,name text,note text,removed_at timestamptz) language sql stable security definer set search_path='' as $$
 select u.id,u.name,u.note,u.removed_at from public.guest_uploads u where u.project_id=p_project and u.status='removed' and private.can_project(p_project,'manage_project') and private.can_project(p_project,'view_field') order by u.removed_at desc limit 50 $$;

revoke all on function public.create_guest_upload_link(uuid,text,text), public.close_guest_upload_link(uuid), public.set_guest_upload_removed(uuid,boolean), public.removed_guest_uploads(uuid) from public, anon;
grant execute on function public.create_guest_upload_link(uuid,text,text), public.close_guest_upload_link(uuid), public.set_guest_upload_removed(uuid,boolean), public.removed_guest_uploads(uuid) to authenticated;
revoke all on function public.guest_upload_reserve(text,uuid,text,text,text,bigint), public.guest_upload_publish(uuid,uuid,text[]), public.guest_upload_release(uuid,uuid), public.guest_upload_page(text) from public, anon, authenticated;
grant execute on function public.guest_upload_reserve(text,uuid,text,text,text,bigint), public.guest_upload_publish(uuid,uuid,text[]), public.guest_upload_release(uuid,uuid), public.guest_upload_page(text) to service_role;
