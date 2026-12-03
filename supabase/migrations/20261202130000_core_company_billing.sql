-- Core, Phase 9: company plans and seats. Adapted from LifePath 20261105033000_billing_purchases.sql @ f664ba8.
-- Stays off until the owner approves Stripe. Only the server (service_role) reads or writes the table, after Stripe signs
-- a delivery. Card details never reach BuildPath. It records purchases; it does not change what a company can do.
create table public.company_billing (
  checkout_session_id text primary key check (checkout_session_id ~ '^cs_[A-Za-z0-9_]{1,200}$'),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  plan text not null check (plan in ('crew','company')),
  seats integer not null check (seats between 1 and 500),
  stripe_customer_id text check (stripe_customer_id ~ '^cus_[A-Za-z0-9_]{1,200}$'),
  stripe_subscription_id text not null unique check (stripe_subscription_id ~ '^sub_[A-Za-z0-9_]{1,200}$'),
  status text not null check (status in ('active','trialing','past_due','unpaid','incomplete','incomplete_expired','canceled','paused')),
  current_period_end timestamptz,
  livemode boolean not null default false,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index idx_company_billing_org on public.company_billing(organization_id);
alter table public.company_billing enable row level security;
revoke all on public.company_billing from public, anon, authenticated;

-- For the billing page. Company owners only; no Stripe ids.
create function public.company_billing_status(p_org uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.organization_members m where m.organization_id=p_org and m.user_id=auth.uid() and m.role='owner') then
  raise exception 'Only the company owner can see billing.' using errcode='42501'; end if;
 return jsonb_build_object('people',(select count(*) from public.organization_members m where m.organization_id=p_org),
  'current',(select jsonb_build_object('plan',b.plan,'seats',b.seats,'status',b.status,'period_end',b.current_period_end)
    from public.company_billing b where b.organization_id=p_org and b.status in ('active','trialing','past_due','unpaid','paused','incomplete') order by b.created_at desc limit 1));
end $$;
-- Server only from here. Safe to call twice: Stripe can resend any event.
create function public.record_company_checkout(p_session text,p_org uuid,p_user uuid,p_plan text,p_seats integer,p_customer text,p_subscription text,p_status text,p_period_end timestamptz,p_livemode boolean)
returns void language sql security definer set search_path='' as $$
 insert into public.company_billing as b(checkout_session_id,organization_id,created_by,plan,seats,stripe_customer_id,stripe_subscription_id,status,current_period_end,livemode)
 values(p_session,p_org,p_user,p_plan,p_seats,p_customer,p_subscription,p_status,p_period_end,coalesce(p_livemode,false))
 on conflict (checkout_session_id) do update set plan=excluded.plan,seats=excluded.seats,status=excluded.status,current_period_end=excluded.current_period_end,updated_at=now() $$;
create function public.update_company_subscription(p_subscription text,p_plan text,p_status text,p_seats integer,p_period_end timestamptz)
returns void language sql security definer set search_path='' as $$
 update public.company_billing set plan=coalesce(p_plan,plan),status=p_status,seats=coalesce(p_seats,seats),current_period_end=coalesce(p_period_end,current_period_end),updated_at=now() where stripe_subscription_id=p_subscription $$;
create function public.company_billing_customer(p_org uuid) returns text language sql stable security definer set search_path='' as $$
 select stripe_customer_id from public.company_billing where organization_id=p_org and stripe_customer_id is not null order by created_at desc limit 1 $$;
revoke all on function public.company_billing_status(uuid) from public, anon;
grant execute on function public.company_billing_status(uuid) to authenticated;
revoke all on function public.record_company_checkout(text,uuid,uuid,text,integer,text,text,text,timestamptz,boolean),public.update_company_subscription(text,text,text,integer,timestamptz),public.company_billing_customer(uuid) from public, anon, authenticated;
grant execute on function public.record_company_checkout(text,uuid,uuid,text,integer,text,text,text,timestamptz,boolean),public.update_company_subscription(text,text,text,integer,timestamptz),public.company_billing_customer(uuid) to service_role;
