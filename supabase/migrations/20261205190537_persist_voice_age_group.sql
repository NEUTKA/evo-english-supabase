create table public.voice_age_preferences (
  user_id uuid primary key references auth.users (id) on delete cascade,
  age_group text not null check (age_group in ('adult', 'minor')),
  confirmed_at timestamptz not null default now()
);

alter table public.voice_age_preferences enable row level security;

revoke all on table public.voice_age_preferences from public, anon, authenticated, service_role;
grant select, insert on table public.voice_age_preferences to service_role;
