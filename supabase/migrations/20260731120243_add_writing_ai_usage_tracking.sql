create table if not exists public.writing_ai_usage (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),

  user_id uuid null references auth.users(id) on delete set null,
  user_role text null,

  lesson_slug text not null,
  level text not null check (level in ('A1','A2','B1','B2','C1','C2')),
  word_count integer not null default 0 check (word_count >= 0),

  model text not null,
  openai_request_id text null,
  outcome text not null default 'success',

  prompt_tokens integer not null default 0 check (prompt_tokens >= 0),
  cached_input_tokens integer not null default 0 check (cached_input_tokens >= 0),
  completion_tokens integer not null default 0 check (completion_tokens >= 0),
  total_tokens integer not null default 0 check (total_tokens >= 0),

  input_rate_usd_per_million numeric(14,6) null,
  cached_input_rate_usd_per_million numeric(14,6) null,
  output_rate_usd_per_million numeric(14,6) null,

  input_cost_usd numeric(18,10) null,
  cached_input_cost_usd numeric(18,10) null,
  output_cost_usd numeric(18,10) null,
  total_cost_usd numeric(18,10) null,

  metadata jsonb not null default '{}'::jsonb
);

create index if not exists writing_ai_usage_created_at_idx
  on public.writing_ai_usage (created_at desc);

create index if not exists writing_ai_usage_lesson_slug_idx
  on public.writing_ai_usage (lesson_slug);

create index if not exists writing_ai_usage_user_id_idx
  on public.writing_ai_usage (user_id)
  where user_id is not null;

alter table public.writing_ai_usage enable row level security;

comment on table public.writing_ai_usage is
  'Server-side usage and cost telemetry for Evo-English Writing AI feedback. Learner text is intentionally not stored.';

comment on column public.writing_ai_usage.total_cost_usd is
  'Calculated from actual OpenAI usage token counts and the pricing rates stored on the same row.';
