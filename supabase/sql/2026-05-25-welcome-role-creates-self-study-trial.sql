-- Evo-English welcome role selection: create self-study trial subscriptions.
-- Run after 2026-05-25-pricing-launch-trials.sql.

begin;

create or replace function public.evo_choose_account_type(_role text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  _user_id uuid := auth.uid();
  _current_role text;
  _teacher_sub public.teacher_subscriptions%rowtype;
  _learner_sub public.learner_subscriptions%rowtype;
  _redirect_to text;
  _subscription_row_count integer := 0;
  _evo_secret text;
  _request_id bigint;
begin
  if _user_id is null then
    raise exception 'Not authenticated';
  end if;

  if _role not in ('self_study', 'teacher') then
    raise exception 'Invalid account type';
  end if;

  select role
  into _current_role
  from public.profiles
  where id = _user_id;

  if not found then
    raise exception 'Profile not found';
  end if;

  -- Student accounts are managed through the teacher-student flow.
  if _current_role = 'student' then
    raise exception 'Student accounts cannot change account type here';
  end if;

  -- Do not let an existing teacher downgrade from the welcome page.
  if _current_role = 'teacher' and _role <> 'teacher' then
    raise exception 'This account is already a teacher account';
  end if;

  update public.profiles
  set role = _role
  where id = _user_id;

  if _role = 'teacher' then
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
    values (
      _user_id,
      'trialing',
      now(),
      now() + interval '14 days',
      now(),
      now() + interval '14 days',
      'role_selection_trial',
      'teacher-trial-' || _user_id::text,
      'teacher_starter',
      now(),
      now() + interval '14 days',
      false,
      false,
      now()
    )
    on conflict (teacher_id) do nothing;

    get diagnostics _subscription_row_count = row_count;

    select *
    into _teacher_sub
    from public.teacher_subscriptions
    where teacher_id = _user_id;

    if _subscription_row_count > 0 then
      select decrypted_secret
      into _evo_secret
      from vault.decrypted_secrets
      where name = 'EVO_CRON_SECRET'
      limit 1;

      if coalesce(_evo_secret, '') <> '' then
        select net.http_post(
          url := 'https://mwcvjqelccqgmvvydixi.supabase.co/functions/v1/evo-mailer',
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-evo-secret', _evo_secret
          ),
          body := jsonb_build_object(
            'type', 'teacher_account_created',
            'user_id', _user_id,
            'created_at', now(),
            'subscription_status', _teacher_sub.status,
            'trial_ends_at', _teacher_sub.trial_ends_at
          ),
          timeout_milliseconds := 2000
        )
        into _request_id;
      else
        raise warning 'EVO_CRON_SECRET was not found in Vault. Teacher notification skipped.';
      end if;
    end if;

    _redirect_to := '/teacher-dashboard';
  else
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
    values (
      _user_id,
      'self_study_monthly',
      'trialing',
      now(),
      now() + interval '14 days',
      now(),
      now() + interval '14 days',
      'role_selection_trial',
      'self-study-trial-' || _user_id::text,
      false,
      false,
      now()
    )
    on conflict (user_id) do nothing;

    select *
    into _learner_sub
    from public.learner_subscriptions
    where user_id = _user_id;

    _redirect_to := '/personal-account';
  end if;

  return jsonb_build_object(
    'ok', true,
    'role', _role,
    'redirect_to', _redirect_to,
    'subscription_kind', case when _role = 'teacher' then 'teacher' else 'learner' end,
    'trial_ends_at', case
      when _role = 'teacher' then _teacher_sub.trial_ends_at
      else _learner_sub.trial_ends_at
    end
  );
end;
$$;

revoke all on function public.evo_choose_account_type(text) from public;
grant execute on function public.evo_choose_account_type(text) to authenticated;

notify pgrst, 'reload schema';

commit;

-- Optional checks:
-- select proname from pg_proc where proname = 'evo_choose_account_type';
-- select status, count(*) from public.learner_subscriptions group by status;
