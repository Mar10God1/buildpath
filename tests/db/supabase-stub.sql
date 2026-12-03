-- Ported from LifePath tests/db/supabase-stub.sql @ f664ba8
-- Just enough of Supabase (roles, auth, storage, pg_cron) to apply supabase/migrations to a plain
-- local Postgres, so the *.integration.sql tests can run without touching the live project.
create schema if not exists extensions;
do $$ begin
 if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
 if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
 if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

create schema if not exists extensions;
create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;
create table auth.users(
 id uuid primary key default gen_random_uuid(), email text, phone text,
 raw_user_meta_data jsonb not null default '{}', raw_app_meta_data jsonb not null default '{}',
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
 email_confirmed_at timestamptz, last_sign_in_at timestamptz, is_anonymous boolean not null default false,
 instance_id uuid, aud text, role text, encrypted_password text, confirmed_at timestamptz, banned_until timestamptz, deleted_at timestamptz,
 confirmation_token text, recovery_token text, email_change_token_new text, email_change text, phone_change text);
create table auth.identities(
 id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
 provider text not null, provider_id text not null, identity_data jsonb not null default '{}', email text,
 created_at timestamptz default now(), updated_at timestamptz default now(), last_sign_in_at timestamptz);
grant select on auth.users to authenticated, service_role;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),nullif(auth.jwt()->>'sub',''))::uuid $$; -- like Supabase: the legacy claim.sub setting first
create function auth.role() returns text language sql stable as $$ select coalesce(auth.jwt()->>'role',current_user::text) $$;
grant execute on all functions in schema auth to anon, authenticated, service_role;

create schema if not exists storage;
grant usage on schema storage to anon, authenticated, service_role;
create table storage.buckets(id text primary key, name text not null, owner uuid, public boolean default false,
 avif_autodetection boolean default false, file_size_limit bigint, allowed_mime_types text[],
 created_at timestamptz default now(), updated_at timestamptz default now(), type text default 'STANDARD');
create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id),
 name text, owner uuid, owner_id text, metadata jsonb, path_tokens text[] generated always as (string_to_array(name,'/')) stored,
 version text, user_metadata jsonb, created_at timestamptz default now(), updated_at timestamptz default now(), last_accessed_at timestamptz default now());
alter table storage.objects enable row level security;
alter table storage.buckets enable row level security;
grant all on storage.objects, storage.buckets to authenticated, service_role;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name,'/'))[1:array_length(string_to_array(name,'/'),1)-1] $$;
create function storage.filename(name text) returns text language sql immutable as $$ select (string_to_array(name,'/'))[array_length(string_to_array(name,'/'),1)] $$;
create function storage.extension(name text) returns text language sql immutable as $$ select reverse(split_part(reverse(name),'.',1)) $$;

-- pg_cron is not installed locally: its schedule calls succeed and do nothing.
create schema if not exists cron;
create table cron.job(jobid bigserial primary key, jobname text unique, schedule text, command text, active boolean default true, username text default current_user);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
 $$ insert into cron.job(jobname,schedule,command) values(job_name,schedule,command) on conflict(jobname) do update set schedule=excluded.schedule,command=excluded.command returning jobid $$;
create function cron.unschedule(job_name text) returns boolean language sql as $$ delete from cron.job where jobname=job_name returning true $$;

-- Supabase Realtime (broadcast authorization and realtime.send), enough for policies and triggers to compile.
create schema if not exists realtime;
create table if not exists realtime.messages(id bigserial primary key,topic text,extension text,payload jsonb,event text,private boolean,inserted_at timestamptz default now());
alter table realtime.messages enable row level security;
create or replace function realtime.topic() returns text language sql stable as $$ select current_setting('realtime.topic',true) $$;
create or replace function realtime.send(payload jsonb,event text,topic text,private boolean default true) returns void language sql as $$ select null::void $$;
