set local lock_timeout = '5s';

alter table evo_course_launch.voice_sessions
  add column registered_trial boolean not null default false,
  add column billing_payment_id uuid references public.evo_payments(id),
  add constraint voice_sessions_single_allowance check (
    num_nonnulls(payment_id, billing_payment_id) <= 1
    and (not registered_trial or (payment_id is null and billing_payment_id is null))
  );

create index voice_registered_trial_user_idx
  on evo_course_launch.voice_sessions(user_id) where registered_trial;
create index voice_billing_payment_idx
  on evo_course_launch.voice_sessions(billing_payment_id) where billing_payment_id is not null;

create function evo_course_launch.voice_seconds_used(
  item evo_course_launch.voice_sessions, at_time timestamptz
)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when item.started_at is null then 0 else
    least(item.seconds_budget, greatest(0, ceil(extract(epoch from
      (least(item.deadline, item.reserved_until, item.ended_at, at_time) - item.started_at)))))::integer
  end;
$$;

create function evo_course_launch.voice_registration_balance(p_user uuid, p_at timestamptz)
returns integer
language sql
stable
set search_path = ''
as $$
  select greatest(0, 180
    - (select coalesce(sum(180 - f.voice_remaining), 0) from evo_course_launch.first_lessons f where f.user_id = p_user)
    - coalesce((select 180 - t.voice_remaining from evo_course_launch.trials t where t.user_id = p_user), 0)
    - (select coalesce(sum(evo_course_launch.voice_seconds_used(s, p_at)), 0)
       from evo_course_launch.voice_sessions s
       where s.user_id = p_user and (s.registered_trial or
         (s.ended_at is null and s.payment_id is null and s.billing_payment_id is null)))
  )::integer;
$$;

create function evo_course_launch.voice_allowance(
  p_user uuid, p_product text, p_session uuid, p_at timestamptz
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  account_role text := evo_billing_private.resolve_access(p_user, p_at)->>'role';
  purchase evo_course_launch.purchases;
  payment public.evo_payments;
  lease evo_course_launch.voice_sessions;
  product_code text;
  quota_kind text;
  seconds_limit integer;
  remaining integer;
  access_until timestamptz;
  eligible boolean := true;
begin
  if account_role is null or account_role not in ('student', 'self_study', 'teacher') then
    return null;
  end if;

  if p_session is not null then
    select * into lease from evo_course_launch.voice_sessions
    where id = p_session and user_id = p_user;
    if not found then return null; end if;
    select * into purchase from evo_course_launch.purchases where payment_id = lease.payment_id;
    select * into payment from public.evo_payments where id = lease.billing_payment_id;
  else
    if account_role <> 'teacher' then
      select g.* into purchase from evo_course_launch.products p
      cross join lateral evo_course_launch.current_purchase(p_user, p.code, p_at) g
      where (p_product is null or p.code = p_product) and g.payment_id is not null
      order by (g.voice_remaining > 0) desc, g.starts_at desc, p.code
      limit 1;
    end if;
    if purchase.payment_id is null then
      select e.* into payment from public.evo_payments e
      where e.user_id = p_user and e.status = 'paid' and e.amount > 0
        and e.refunded_at is null and e.processed_at is not null
        and e.provider_environment = 'production'
        and coalesce(e.billing_cycle_start, e.paid_at) <= p_at and e.billing_cycle_end > p_at
        and (
          (account_role = 'teacher' and e.subscription_kind = 'teacher'
            and e.plan_key in ('teacher_starter', 'teacher_pro'))
          or (account_role in ('student', 'self_study') and e.subscription_kind = 'learner'
            and e.plan_key = 'self_study_monthly' and (p_product is null or p_product = 'self-study'))
        )
      order by e.billing_cycle_end desc, e.id
      limit 1;
    end if;
  end if;

  if purchase.payment_id is not null then
    product_code := purchase.product;
    quota_kind := case when product_code = 'self-study' then 'self-study' else 'course' end;
    access_until := purchase.ends_at;
    seconds_limit := purchase.voice_seconds;
    remaining := purchase.voice_remaining;
    eligible := account_role <> 'teacher' and exists (
      select 1 from public.evo_payments e where e.id = purchase.payment_id
        and e.status = 'paid' and e.refunded_at is null and e.processed_at is not null
    );
    if lease.id is null then
      select * into lease from evo_course_launch.voice_sessions
      where payment_id = purchase.payment_id and ended_at is null;
    end if;
    if lease.ended_at is null then
      remaining := greatest(0, remaining - evo_course_launch.voice_seconds_used(lease, p_at));
    end if;
  elsif payment.id is not null then
    product_code := coalesce(lease.product, p_product, 'self-study');
    quota_kind := case when payment.subscription_kind = 'teacher' then 'teacher' else 'self-study' end;
    seconds_limit := case when quota_kind = 'teacher' then 1800 else 7200 end;
    access_until := payment.billing_cycle_end;
    eligible := payment.status = 'paid' and payment.refunded_at is null and payment.processed_at is not null
      and (account_role = 'teacher') = (quota_kind = 'teacher');
    select greatest(0, seconds_limit - coalesce(sum(evo_course_launch.voice_seconds_used(s, p_at)), 0))
    into remaining from evo_course_launch.voice_sessions s
    where s.billing_payment_id = payment.id;
  else
    product_code := coalesce(lease.product, p_product, 'self-study');
    quota_kind := 'registered-trial';
    seconds_limit := 180;
    remaining := evo_course_launch.voice_registration_balance(p_user, p_at);
  end if;

  return jsonb_build_object(
    'product', product_code, 'quota_kind', quota_kind,
    'course_product', case when quota_kind in ('course', 'self-study') then product_code end,
    'payment_id', purchase.payment_id, 'billing_payment_id', payment.id,
    'seconds_limit', seconds_limit, 'seconds_left', remaining, 'seconds_used', seconds_limit - remaining,
    'access_until', access_until, 'registered', true, 'time_unlimited', false, 'lesson_context_supported', true,
    'allowed', remaining > 0 and coalesce(access_until > p_at, true) and eligible
      and coalesce((select voice_enabled from evo_course_launch.release where singleton), false)
  );
end;
$$;

revoke all on function evo_course_launch.voice_seconds_used(evo_course_launch.voice_sessions, timestamptz),
  evo_course_launch.voice_registration_balance(uuid, timestamptz),
  evo_course_launch.voice_allowance(uuid, text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function evo_course_launch.voice_seconds_used(evo_course_launch.voice_sessions, timestamptz),
  evo_course_launch.voice_registration_balance(uuid, timestamptz),
  evo_course_launch.voice_allowance(uuid, text, uuid, timestamptz) to service_role;

create or replace function public.evo_course_voice_panel_meter(p_user uuid, p_product text, p_session uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select evo_course_launch.voice_allowance(p_user, p_product, p_session, statement_timestamp())
    - 'product' - 'payment_id' - 'billing_payment_id';
$$;

create or replace function public.evo_course_launch_voice_reserve(p_user uuid, p_product text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  allowance jsonb;
  session_id uuid;
  at_time timestamptz;
  access_until timestamptz;
  budget integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('evo-launch-voice:' || p_user::text, 0));
  at_time := clock_timestamp();

  update evo_course_launch.voice_sessions set ended_at = at_time
  where user_id = p_user and ended_at is null and provider_id is null and reserved_until <= at_time;

  if exists (select 1 from evo_course_launch.voice_sessions where user_id = p_user and ended_at is null) then
    raise exception 'voice_already_running';
  end if;

  if p_product is not null and not exists (select 1 from evo_course_launch.products where code = p_product) then
    raise exception 'voice_unavailable';
  end if;
  allowance := evo_course_launch.voice_allowance(p_user, p_product, null, at_time);
  if allowance is null then raise exception 'account_not_ready'; end if;
  if not (allowance->>'allowed')::boolean then
    if (allowance->>'seconds_left')::integer = 0 then raise exception 'voice_limit_reached'; end if;
    raise exception 'voice_unavailable';
  end if;

  access_until := coalesce((allowance->>'access_until')::timestamptz, 'infinity'::timestamptz);
  budget := (allowance->>'seconds_left')::integer;
  if isfinite(access_until) then
    budget := least(budget, floor(extract(epoch from (access_until - at_time)))::integer);
  end if;
  if budget < 1 then raise exception 'voice_limit_reached'; end if;

  insert into evo_course_launch.voice_sessions (
    user_id, product, payment_id, billing_payment_id, registered_trial,
    reserved_until, access_until, seconds_budget
  ) values (
    p_user, allowance->>'product', (allowance->>'payment_id')::uuid,
    (allowance->>'billing_payment_id')::uuid, allowance->>'quota_kind' = 'registered-trial',
    at_time + interval '45 seconds', access_until, budget
  ) returning id into session_id;
  return jsonb_build_object('id', session_id);
end;
$$;

create or replace function public.evo_course_launch_voice_heartbeat(p_user uuid, p_id uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare at_time timestamptz := clock_timestamp();
begin
  update evo_course_launch.voice_sessions s
  set reserved_until = least(s.deadline, at_time + interval '40 seconds')
  where s.user_id = p_user and s.id = p_id and s.ended_at is null and s.provider_id is not null
    and s.deadline > at_time and s.reserved_until > at_time
    and coalesce((evo_course_launch.voice_allowance(p_user, null, p_id, at_time)->>'allowed')::boolean, false);
  return found;
end;
$$;

create or replace function evo_course_launch.finish_voice_session(p_id uuid, p_hangup_confirmed boolean)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  item evo_course_launch.voice_sessions;
  used integer;
  at_time timestamptz := clock_timestamp();
begin
  update evo_course_launch.voice_sessions
  set ended_at = at_time,
      next_close_attempt = case when p_hangup_confirmed then null else next_close_attempt end
  where id = p_id and ended_at is null
    and (p_hangup_confirmed or (
      provider_id is not null and next_close_attempt is not null
      and least(deadline, reserved_until) <= at_time - interval '20 seconds'
    ))
  returning * into item;

  if not found then
    if p_hangup_confirmed then
      update evo_course_launch.voice_sessions set next_close_attempt = null
      where id = p_id and ended_at is not null and next_close_attempt is not null;
    end if;
    return false;
  end if;

  -- These allowances derive consumption from their persisted session timestamps.
  if item.started_at is null or item.registered_trial or item.billing_payment_id is not null then
    return true;
  end if;
  used := evo_course_launch.voice_seconds_used(item, at_time);
  if item.payment_id is not null then
    update evo_course_launch.purchases set voice_remaining = greatest(0, voice_remaining - used)
    where payment_id = item.payment_id;
  elsif item.product = 'self-study' then
    update evo_course_launch.trials set voice_remaining = greatest(0, voice_remaining - used)
    where user_id = item.user_id;
  else
    update evo_course_launch.first_lessons set voice_remaining = greatest(0, voice_remaining - used)
    where user_id = item.user_id and product = item.product;
  end if;
  return true;
end;
$$;

CREATE OR REPLACE FUNCTION evo_course_launch.public_state(p_user uuid, p_product text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  t evo_course_launch.trials;
  g evo_course_launch.purchases;
  l evo_course_launch.first_lessons;
  is_trial boolean;
  eligible boolean;
  now_at timestamptz:=now();
  text_limit integer;
  used integer;
begin
  if not exists (select 1 from evo_course_launch.products where code=p_product) then
    return jsonb_build_object('ok',false,'error','invalid_product');
  end if;
  eligible:=evo_course_launch.eligible_account(p_user);
  if eligible then
    select * into g from evo_course_launch.current_purchase(p_user,p_product,now_at);
    if p_product='self-study' then
      select * into t from evo_course_launch.trials where user_id=p_user;
    else
      select * into l from evo_course_launch.first_lessons where user_id=p_user and product=p_product;
    end if;
  end if;
  is_trial:=coalesce(t.ends_at>now_at,false) and g.payment_id is null;
  text_limit:=case when is_trial then 10 when l.started_at is not null and g.payment_id is null then 5 else 0 end;
  select count(*) into used from evo_course_launch.text_requests a
  where a.user_id=p_user and a.product=p_product and a.answered_at is not null;
  return jsonb_build_object('ok',true,'product',p_product,'registered',eligible,
    'paid',g.payment_id is not null,'first_started',l.started_at is not null,'first_complete',l.completed_at is not null,
    'trial_active',is_trial,'trial_activated',t.started_at is not null,
    'can_activate',eligible and p_product='self-study' and t.started_at is null and g.payment_id is null
      and evo_course_launch.is_new_learner(p_user) and exists(select 1 from evo_course_launch.placement where user_id=p_user and level='C1'),
    'ends_at',coalesce(g.ends_at,t.ends_at),'server_now',now_at,
    'text_remaining',greatest(0,text_limit-used),
    'voice_remaining',coalesce(g.voice_remaining,case when is_trial or l.started_at is not null then evo_course_launch.voice_registration_balance(p_user,now_at) end,0),
    'sales_enabled',(select sales_enabled from evo_course_launch.release));
end;
$function$;
