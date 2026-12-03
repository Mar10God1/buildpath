-- Core, Phase 9: read-only demo account. Adapted from LifePath 20270107100000 and 20270107100100 @ f664ba8.
-- The public demo signs visitors in as one made-up account whose auth app_metadata carries bp_read_only. Only the
-- database or the server can set that, and every token for the account carries it.
-- Unlike LifePath: changes are refused with an error (never silently skipped), so anything that must record a use first,
-- such as AI limits, fails closed; the account has no password, so there is no exception for one; and nobody can add it
-- to their own company or job to put something in front of visitors.
-- Undo: update auth.users set raw_app_meta_data=raw_app_meta_data-'bp_read_only' where email='demo@buildpath-demo.invalid';

create function private.read_only_session() returns boolean language sql stable set search_path='' as $$
 select coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb #>> '{app_metadata,bp_read_only}','')='true' $$;
revoke all on function private.read_only_session() from public, anon;
grant execute on function private.read_only_session() to authenticated, service_role;
create function private.is_read_only_user(p_user uuid) returns boolean language sql stable security definer set search_path='' as $$
 select coalesce((select raw_app_meta_data->>'bp_read_only'='true' from auth.users where id=p_user),false) $$;
revoke all on function private.is_read_only_user(uuid) from public, anon, authenticated;

-- 1. Every table. Triggers also fire inside security definer functions. A new table needs this trigger too
--    (tests/read-only-demo.integration.mjs fails without it).
create function private.read_only_write_guard() returns trigger language plpgsql set search_path='' as $$
begin
 if private.read_only_session() then raise exception 'This is a read-only demo, so nothing here can be changed.' using errcode='42501'; end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end $$;
revoke all on function private.read_only_write_guard() from public, anon, authenticated;
do $$ declare t record; begin
 for t in select n.nspname s,c.relname r from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private') and c.relkind in ('r','p') and not c.relispartition loop
  execute format('create trigger aaa_read_only_guard before insert or update or delete on %I.%I for each row execute function private.read_only_write_guard()',t.s,t.r);
 end loop;
end $$;

-- 2. Files: look only.
create policy read_only_no_upload on storage.objects as restrictive for insert to authenticated with check (not (select private.read_only_session()));
create policy read_only_no_update on storage.objects as restrictive for update to authenticated using (not (select private.read_only_session()));
create policy read_only_no_delete on storage.objects as restrictive for delete to authenticated using (not (select private.read_only_session()));

-- 3. Nobody signed in can add the demo account to a company or a job.
create function private.read_only_user_no_access() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is not null and private.is_read_only_user(new.user_id) then raise exception 'That account cannot be added.' using errcode='42501'; end if;
 return new;
end $$;
revoke all on function private.read_only_user_no_access() from public, anon, authenticated;
do $$ declare t text; begin
 foreach t in array array['organization_members','project_access_grants','project_field_contributors','project_guests'] loop
  execute format('create trigger aab_read_only_no_access before insert or update on public.%I for each row execute function private.read_only_user_no_access()',t);
 end loop;
end $$;

-- 4. The account's own sign-in details. A visitor can call Supabase Auth directly, past the tables above.
create function private.read_only_user_lock() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if coalesce(old.raw_app_meta_data->>'bp_read_only','')<>'true' then if tg_op='DELETE' then return old; end if; return new; end if;
 if tg_op='DELETE' then raise exception 'The demo account is read-only'; end if;
 if coalesce(new.raw_app_meta_data->>'bp_read_only','')<>'true' then return new; end if; -- being unlocked on purpose
 if coalesce(new.encrypted_password,'')<>coalesce(old.encrypted_password,'') or coalesce(new.email,'')<>coalesce(old.email,'')
  or coalesce(to_jsonb(new)->>'email_change','')<>coalesce(to_jsonb(old)->>'email_change','')
  or coalesce(new.phone,'')<>coalesce(old.phone,'') or coalesce(to_jsonb(new)->>'phone_change','')<>coalesce(to_jsonb(old)->>'phone_change','')
  or new.is_anonymous is distinct from old.is_anonymous or new.deleted_at is distinct from old.deleted_at
  or (coalesce(new.raw_user_meta_data,'{}')-'email_verified') is distinct from (coalesce(old.raw_user_meta_data,'{}')-'email_verified') then
  raise exception 'The demo account is read-only'; end if;
 return new;
end $$;
create function private.read_only_user_child_lock() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if private.is_read_only_user(case when tg_op='DELETE' then old.user_id else new.user_id end) then raise exception 'The demo account is read-only'; end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end $$;
revoke all on function private.read_only_user_lock(), private.read_only_user_child_lock() from public, anon, authenticated;
create trigger aaa_read_only_user_lock before update or delete on auth.users for each row execute function private.read_only_user_lock();
create trigger aaa_read_only_identity_lock before insert or delete on auth.identities for each row execute function private.read_only_user_child_lock();
do $$ begin if to_regclass('auth.mfa_factors') is not null then
 create trigger aaa_read_only_mfa_lock before insert or update or delete on auth.mfa_factors for each row execute function private.read_only_user_child_lock();
end if; end $$;
