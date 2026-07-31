create or replace view public.writing_ai_cost_summary
with (security_invoker = true)
as
select
  count(*)::bigint as attempts_all_time,
  count(*) filter (where outcome = 'success')::bigint as successful_checks_all_time,
  count(*) filter (where created_at >= date_trunc('day', now()))::bigint as attempts_today,
  count(*) filter (where outcome = 'success' and created_at >= date_trunc('day', now()))::bigint as successful_checks_today,
  count(*) filter (where created_at >= date_trunc('month', now()))::bigint as attempts_this_month,
  count(*) filter (where outcome = 'success' and created_at >= date_trunc('month', now()))::bigint as successful_checks_this_month,

  coalesce(sum(total_cost_usd), 0)::numeric(18,10) as cost_all_time_usd,
  coalesce(sum(total_cost_usd) filter (where created_at >= date_trunc('day', now())), 0)::numeric(18,10) as cost_today_usd,
  coalesce(sum(total_cost_usd) filter (where created_at >= date_trunc('month', now())), 0)::numeric(18,10) as cost_this_month_usd,

  coalesce(avg(total_cost_usd) filter (where outcome = 'success'), 0)::numeric(18,10) as avg_cost_per_successful_check_usd,

  coalesce(sum(prompt_tokens), 0)::bigint as prompt_tokens_all_time,
  coalesce(sum(cached_input_tokens), 0)::bigint as cached_input_tokens_all_time,
  coalesce(sum(completion_tokens), 0)::bigint as completion_tokens_all_time,
  coalesce(sum(total_tokens), 0)::bigint as total_tokens_all_time,

  case
    when count(*) = 0 then 0
    else round((count(*) filter (where outcome = 'success'))::numeric * 100 / count(*), 2)
  end as success_rate_percent,

  max(created_at) as last_check_at
from public.writing_ai_usage;

create or replace view public.writing_ai_cost_by_level
with (security_invoker = true)
as
select
  level,
  count(*)::bigint as attempts,
  count(*) filter (where outcome = 'success')::bigint as successful_checks,
  coalesce(sum(total_cost_usd), 0)::numeric(18,10) as total_cost_usd,
  coalesce(avg(total_cost_usd) filter (where outcome = 'success'), 0)::numeric(18,10) as avg_cost_per_successful_check_usd,
  coalesce(sum(total_tokens), 0)::bigint as total_tokens,
  coalesce(sum(prompt_tokens), 0)::bigint as prompt_tokens,
  coalesce(sum(completion_tokens), 0)::bigint as completion_tokens,
  case
    when count(*) = 0 then 0
    else round((count(*) filter (where outcome = 'success'))::numeric * 100 / count(*), 2)
  end as success_rate_percent,
  max(created_at) as last_check_at
from public.writing_ai_usage
group by level;

create or replace view public.writing_ai_cost_by_lesson
with (security_invoker = true)
as
select
  lesson_slug,
  level,
  count(*)::bigint as attempts,
  count(*) filter (where outcome = 'success')::bigint as successful_checks,
  coalesce(sum(total_cost_usd), 0)::numeric(18,10) as total_cost_usd,
  coalesce(avg(total_cost_usd) filter (where outcome = 'success'), 0)::numeric(18,10) as avg_cost_per_successful_check_usd,
  coalesce(avg(word_count), 0)::numeric(10,2) as avg_word_count,
  coalesce(sum(total_tokens), 0)::bigint as total_tokens,
  case
    when count(*) = 0 then 0
    else round((count(*) filter (where outcome = 'success'))::numeric * 100 / count(*), 2)
  end as success_rate_percent,
  max(created_at) as last_check_at
from public.writing_ai_usage
group by lesson_slug, level;

revoke all on public.writing_ai_cost_summary from anon, authenticated;
revoke all on public.writing_ai_cost_by_level from anon, authenticated;
revoke all on public.writing_ai_cost_by_lesson from anon, authenticated;

grant select on public.writing_ai_cost_summary to service_role;
grant select on public.writing_ai_cost_by_level to service_role;
grant select on public.writing_ai_cost_by_lesson to service_role;
