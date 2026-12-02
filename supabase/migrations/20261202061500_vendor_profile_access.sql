-- Vendor profiles: close access across companies.
-- The baseline's two invited-vendor policies on vendor_profiles compared an invite with itself, not with the profile
-- row: they never matched a real invite, and matched every profile for anyone who made an invite whose vendor_id was
-- its own id. The template policy had the same mistake.
--
-- Invited vendors now reach their own profile only through two functions, limited to the onboarding fields. An invite
-- must belong to one company throughout, and only people who manage vendors may change more than its progress.

drop policy "invited vendor reads vendor profile" on public.vendor_profiles;
drop policy "invited vendor updates vendor profile" on public.vendor_profiles;
drop policy "invited vendor reads assigned template" on public.vendor_requirement_templates;
create policy "invited vendor reads assigned template" on public.vendor_requirement_templates for select to authenticated
  using (exists(select 1 from public.vendor_invites i where i.template_id=vendor_requirement_templates.id
    and lower(i.invited_email)=lower(coalesce((select auth.jwt()->>'email'),''))));

create or replace function private.guard_vendor_invite() returns trigger
language plpgsql security definer set search_path='' as $$
declare org uuid; oldj jsonb; newj jsonb; progress text[]:=array['status','opened_at','submitted_at'];
begin
 if tg_op='UPDATE' and (select auth.uid()) is not null and not private.can_project(old.project_id,'manage_vendors') then
  oldj:=to_jsonb(old)-progress; newj:=to_jsonb(new)-progress;
  if oldj is distinct from newj or (new.status is distinct from old.status and not
     (old.status in ('sent','opened','in_progress','submitted') and new.status in ('opened','in_progress','submitted'))) then
   raise exception 'Only the project team can change this invitation.' using errcode='42501';
  end if;
 end if;
 if tg_op='INSERT' or (new.project_id,new.vendor_id,new.template_id) is distinct from (old.project_id,old.vendor_id,old.template_id) then
  select p.organization_id into org from public.projects p where p.id=new.project_id;
  if not exists(select 1 from public.vendor_profiles v where v.id=new.vendor_id and v.organization_id=org)
   or not exists(select 1 from public.vendor_requirement_templates t where t.id=new.template_id and t.organization_id=org) then
   raise exception 'The vendor and its requirements must belong to the same company as the job.' using errcode='42501';
  end if;
 end if;
 return new;
end $$;
create trigger aaa_guard_vendor_invite before insert or update on public.vendor_invites for each row execute function private.guard_vendor_invite();
revoke all on function private.guard_vendor_invite() from public, anon, authenticated, service_role;

-- The signed-in vendor's own profile for one invite: the onboarding fields and nothing else.
create or replace function public.vendor_onboarding_profile(p_invite uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('id',v.id,'legal_name',v.legal_name,'dba_name',v.dba_name,'ein',v.ein,'tax_classification',v.tax_classification,
   'contact_name',v.contact_name,'contact_email',v.contact_email,'contact_phone',v.contact_phone,
   'payment_enrollment_status',v.payment_enrollment_status,'compliance_status',v.compliance_status)
 from public.vendor_invites i join public.projects p on p.id=i.project_id
  join public.vendor_profiles v on v.id=i.vendor_id and v.organization_id=p.organization_id
 where i.id=p_invite and (select auth.uid()) is not null and i.status not in ('draft','expired','revoked')
  and lower(i.invited_email)=lower(nullif((select auth.jwt()->>'email'),'')) $$;

create or replace function public.submit_vendor_onboarding(p_invite uuid, p_fields jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare v uuid;
begin
 select vp.id into v from public.vendor_invites i join public.projects p on p.id=i.project_id
  join public.vendor_profiles vp on vp.id=i.vendor_id and vp.organization_id=p.organization_id
 where i.id=p_invite and (select auth.uid()) is not null and i.status in ('sent','opened','in_progress','submitted')
  and lower(i.invited_email)=lower(nullif((select auth.jwt()->>'email'),''));
 if v is null then raise exception 'This invitation is not open for changes.' using errcode='42501'; end if;
 update public.vendor_profiles t set
  legal_name=case when p_fields ? 'legal_name' then nullif(p_fields->>'legal_name','') else t.legal_name end,
  dba_name=case when p_fields ? 'dba_name' then nullif(p_fields->>'dba_name','') else t.dba_name end,
  ein=case when p_fields ? 'ein' then nullif(p_fields->>'ein','') else t.ein end,
  tax_classification=case when p_fields ? 'tax_classification' then nullif(p_fields->>'tax_classification','') else t.tax_classification end,
  contact_name=case when p_fields ? 'contact_name' then nullif(p_fields->>'contact_name','') else t.contact_name end,
  contact_email=case when p_fields ? 'contact_email' then nullif(p_fields->>'contact_email','') else t.contact_email end,
  contact_phone=case when p_fields ? 'contact_phone' then nullif(p_fields->>'contact_phone','') else t.contact_phone end,
  compliance_status='submitted', updated_at=now()
 where t.id=v;
 update public.vendor_invites set status='submitted', submitted_at=now() where id=p_invite;
end $$;
revoke all on function public.vendor_onboarding_profile(uuid) from public, anon;
revoke all on function public.submit_vendor_onboarding(uuid,jsonb) from public, anon;
grant execute on function public.vendor_onboarding_profile(uuid), public.submit_vendor_onboarding(uuid,jsonb) to authenticated, service_role;
