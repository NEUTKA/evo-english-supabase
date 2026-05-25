-- Evo-English pricing launch setup
-- Run this in Supabase SQL Editor before announcing paid plans.
--
-- Launch date: 2026-05-25
-- 14-day free access ends: 2026-06-08

begin;

-- 1) Public pricing configuration.
-- This lets the app/billing code use one source of truth later instead of hard-coded prices.
create table if not exists public.evo_pricing_plans (
  plan_key text primary key,
  audience text not null check (audience in ('teacher', 'self_study_student')),
  name text not null,
  description text not null default '',
  amd_amount integer not null default 0,
  usd_amount numeric(10, 2) not null,
  rub_amount integer not null,
  billing_period text not null default 'month' check (billing_period in ('month')),
  student_limit integer,
  is_active boolean not null default true,
  features jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.evo_pricing_plans enable row level security;
grant select on public.evo_pricing_plans to anon, authenticated;

alter table public.evo_pricing_plans
  add column if not exists amd_amount integer not null default 0;

drop policy if exists "Public can read active pricing plans" on public.evo_pricing_plans;
create policy "Public can read active pricing plans"
  on public.evo_pricing_plans
  for select
  to anon, authenticated
  using (is_active = true);

insert into public.evo_pricing_plans (
  plan_key,
  audience,
  name,
  description,
  amd_amount,
  usd_amount,
  rub_amount,
  billing_period,
  student_limit,
  is_active,
  features,
  updated_at
)
values
  (
    'teacher_starter',
    'teacher',
    'Teacher Starter',
    'Teacher workspace for up to 5 active students.',
    13900,
    37.00,
    2700,
    'month',
    5,
    true,
    '[
      "All teacher dashboard tools",
      "Up to 5 active students",
      "Assignments and templates",
      "Teacher vocabulary card modules",
      "Weekly plans and student notes",
      "Reteaching workflow",
      "Live lesson tools where available"
    ]'::jsonb,
    now()
  ),
  (
    'teacher_pro',
    'teacher',
    'Teacher Pro',
    'Teacher workspace for 6 or more active students.',
    19900,
    54.00,
    3950,
    'month',
    null,
    true,
    '[
      "All teacher dashboard tools",
      "6+ active students",
      "Assignments and templates",
      "Teacher vocabulary card modules",
      "Weekly plans and student notes",
      "Reteaching workflow",
      "Live lesson tools where available"
    ]'::jsonb,
    now()
  ),
  (
    'self_study_monthly',
    'self_study_student',
    'Self-study student',
    'Independent learner subscription.',
    3900,
    10.00,
    790,
    'month',
    null,
    true,
    '[
      "Personal account",
      "Grammar, vocabulary, reading and listening materials",
      "Personal vocabulary cards",
      "AI assistant access where available"
    ]'::jsonb,
    now()
  )
on conflict (plan_key) do update
set
  audience = excluded.audience,
  name = excluded.name,
  description = excluded.description,
  amd_amount = excluded.amd_amount,
  usd_amount = excluded.usd_amount,
  rub_amount = excluded.rub_amount,
  billing_period = excluded.billing_period,
  student_limit = excluded.student_limit,
  is_active = excluded.is_active,
  features = excluded.features,
  updated_at = now();

-- 2) Teacher subscription metadata for pricing launch.
alter table public.teacher_subscriptions
  add column if not exists plan_key text,
  add column if not exists launch_trial_started_at timestamptz,
  add column if not exists launch_trial_ends_at timestamptz,
  add column if not exists launch_notice_sent_at timestamptz,
  add column if not exists auto_renews boolean not null default false,
  add column if not exists cancel_at_period_end boolean not null default false,
  add column if not exists canceled_at timestamptz,
  add column if not exists cancel_reason text;

-- 3) Self-study subscription table.
-- Students connected to a teacher are intentionally not inserted here; their teacher-assigned area remains free.
create table if not exists public.learner_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  plan_key text not null default 'self_study_monthly',
  status text not null default 'trialing'
    check (status in ('trialing', 'active', 'past_due', 'canceled', 'expired')),
  trial_started_at timestamptz not null default now(),
  trial_ends_at timestamptz not null default (now() + interval '14 days'),
  current_period_start timestamptz,
  current_period_end timestamptz,
  provider text,
  provider_customer_id text,
  provider_subscription_id text,
  launch_notice_sent_at timestamptz,
  auto_renews boolean not null default false,
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  cancel_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint learner_subscriptions_user_id_key unique (user_id)
);

alter table public.learner_subscriptions enable row level security;
grant select on public.learner_subscriptions to authenticated;

alter table public.learner_subscriptions
  add column if not exists auto_renews boolean not null default false,
  add column if not exists cancel_at_period_end boolean not null default false,
  add column if not exists canceled_at timestamptz,
  add column if not exists cancel_reason text;

drop policy if exists "Users can read own learner subscription" on public.learner_subscriptions;
create policy "Users can read own learner subscription"
  on public.learner_subscriptions
  for select
  to authenticated
  using (auth.uid() = user_id);

-- 4) Subscription event log for audit, cancellation and renewal history.
create table if not exists public.evo_subscription_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete set null,
  subscription_kind text not null check (subscription_kind in ('teacher', 'learner')),
  subscription_id uuid,
  event_type text not null,
  previous_status text,
  next_status text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.evo_subscription_events enable row level security;

-- 5) Email campaign log.
-- Edge Functions write here with the service-role key to avoid sending duplicate notices.
create table if not exists public.evo_email_campaign_log (
  id uuid primary key default gen_random_uuid(),
  campaign_key text not null,
  user_id uuid references public.profiles(id) on delete set null,
  email text not null,
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'skipped', 'failed')),
  error text,
  sent_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint evo_email_campaign_log_campaign_user_key unique (campaign_key, user_id)
);

alter table public.evo_email_campaign_log enable row level security;

-- 6) Start the launch trial for existing teacher accounts.
-- Active paid subscriptions are not downgraded.
insert into public.teacher_subscriptions (
  teacher_id,
  status,
  trial_started_at,
  trial_ends_at,
  current_period_start,
  current_period_end,
  provider,
  provider_subscription_id,
  plan_key,
  launch_trial_started_at,
  launch_trial_ends_at,
  auto_renews,
  cancel_at_period_end,
  updated_at
)
select
  p.id,
  'trialing',
  now(),
  now() + interval '14 days',
  now(),
  now() + interval '14 days',
  'launch_trial',
  'launch-trial-2026-05-25-' || p.id::text,
  'teacher_starter',
  now(),
  now() + interval '14 days',
  false,
  false,
  now()
from public.profiles p
where p.role = 'teacher'
  and coalesce(p.email, '') not like 'deleted-teacher-%'
on conflict (teacher_id) do update
set
  status = 'trialing',
  trial_started_at = now(),
  trial_ends_at = now() + interval '14 days',
  current_period_start = now(),
  current_period_end = now() + interval '14 days',
  provider = 'launch_trial',
  provider_subscription_id = 'launch-trial-2026-05-25-' || excluded.teacher_id::text,
  plan_key = coalesce(public.teacher_subscriptions.plan_key, 'teacher_starter'),
  launch_trial_started_at = now(),
  launch_trial_ends_at = now() + interval '14 days',
  auto_renews = false,
  cancel_at_period_end = false,
  canceled_at = null,
  cancel_reason = null,
  updated_at = now()
where
  public.teacher_subscriptions.status is distinct from 'active'
  or public.teacher_subscriptions.current_period_end is null
  or public.teacher_subscriptions.current_period_end < now();

-- 7) Start the launch trial for existing self-study learners.
insert into public.learner_subscriptions (
  user_id,
  plan_key,
  status,
  trial_started_at,
  trial_ends_at,
  current_period_start,
  current_period_end,
  provider,
  provider_subscription_id,
  auto_renews,
  cancel_at_period_end,
  updated_at
)
select
  p.id,
  'self_study_monthly',
  'trialing',
  now(),
  now() + interval '14 days',
  now(),
  now() + interval '14 days',
  'launch_trial',
  'launch-trial-2026-05-25-' || p.id::text,
  false,
  false,
  now()
from public.profiles p
where coalesce(p.role, 'self_study') = 'self_study'
  and coalesce(p.email, '') not like 'deleted-%'
on conflict (user_id) do update
set
  plan_key = 'self_study_monthly',
  status = 'trialing',
  trial_started_at = now(),
  trial_ends_at = now() + interval '14 days',
  current_period_start = now(),
  current_period_end = now() + interval '14 days',
  provider = 'launch_trial',
  provider_subscription_id = 'launch-trial-2026-05-25-' || excluded.user_id::text,
  auto_renews = false,
  cancel_at_period_end = false,
  canceled_at = null,
  cancel_reason = null,
  updated_at = now()
where
  public.learner_subscriptions.status is distinct from 'active'
  or public.learner_subscriptions.current_period_end is null
  or public.learner_subscriptions.current_period_end < now();

-- 8) Refresh PostgREST schema cache.
notify pgrst, 'reload schema';

commit;

-- Optional checks after running:
-- select * from public.evo_pricing_plans order by audience, usd_amount;
-- select status, count(*) from public.teacher_subscriptions group by status;
-- select status, count(*) from public.learner_subscriptions group by status;
