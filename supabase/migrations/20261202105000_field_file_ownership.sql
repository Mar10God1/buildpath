-- A Field Capture row could name any file, and the read rule trusted the row. So a person could write a row pointing at
-- another company's file and open it. Now a row may only name a file its own submitter uploaded, and the read rule
-- checks the uploader and the company too. A capture moved between one company's jobs still opens.
create or replace function private.same_company_file(p_project uuid,p_path text) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.projects a join public.projects b on b.organization_id=a.organization_id where a.id=p_project and b.id::text=split_part(p_path,'/',1)) $$;
revoke all on function private.same_company_file(uuid,text) from public, anon;
grant execute on function private.same_company_file(uuid,text) to authenticated;

create or replace function private.guard_field_file() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is null then return new; end if;
 if tg_op='UPDATE' then
  if new.storage_path is distinct from old.storage_path or new.submitted_by is distinct from old.submitted_by then
   raise exception 'The file and sender of a capture cannot be changed.' using errcode='42501'; end if;
  if new.project_id is distinct from old.project_id and new.storage_path is not null and not private.same_company_file(new.project_id,new.storage_path) then
   raise exception 'A capture can only move to a job at the same company.' using errcode='42501'; end if;
 elsif new.storage_path is not null and not (private.same_company_file(new.project_id,new.storage_path)
  and exists(select 1 from storage.objects o where o.bucket_id='field-capture' and o.name=new.storage_path and o.owner_id=new.submitted_by::text)) then
  raise exception 'That file was not uploaded by you to this job.' using errcode='42501';
 end if;
 return new;
end $$;
revoke all on function private.guard_field_file() from public, anon, authenticated;
create trigger aaa_guard_field_file before insert or update on public.field_submissions for each row execute function private.guard_field_file();

alter policy "authorized read linked field files" on storage.objects using (bucket_id='field-capture' and exists(select 1 from public.field_submissions f
 where f.storage_path=objects.name and f.submitted_by::text=objects.owner_id and private.same_company_file(f.project_id,objects.name)
  and (f.submitted_by=(select auth.uid()) or (private.can_project(f.project_id,'view_field') and (f.submission_type<>all(array['safety','incident','work_injury']) or private.can_project(f.project_id,'view_safety'))))));
