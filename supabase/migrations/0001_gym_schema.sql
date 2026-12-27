-- gym-log 用スキーマ。何度実行しても壊れない。
create schema if not exists gym;

create table if not exists gym.machines (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40),
  part text not null default '' check (char_length(part) <= 10),
  kind text not null default 'strength' check (kind in ('strength','cardio')),
  created_at bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists gym.sets (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  machine_id text not null references gym.machines(id) on delete cascade,
  weight numeric,
  reps int,
  distance numeric,
  calories numeric,
  ts bigint not null,
  updated_at timestamptz not null default now(),
  check (
    (weight is not null and reps is not null and distance is null and calories is null
      and weight >= 0 and weight <= 2000 and reps > 0 and reps <= 1000)
    or
    (distance is not null and calories is not null and weight is null and reps is null
      and distance >= 0 and distance <= 1000 and calories >= 0 and calories <= 20000)
  )
);
create index if not exists sets_user_ts on gym.sets (user_id, ts desc);
create index if not exists sets_machine on gym.sets (machine_id);

create table if not exists gym.menus (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  date date not null,
  items jsonb not null,
  source text not null default 'manual',
  created_at timestamptz not null default now()
);
create index if not exists menus_user_date on gym.menus (user_id, date desc, created_at desc);

create table if not exists gym.proposals_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  date date not null,
  menu_id uuid references gym.menus(id) on delete set null,
  diff jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table gym.machines enable row level security;
alter table gym.sets enable row level security;
alter table gym.menus enable row level security;
alter table gym.proposals_log enable row level security;

drop policy if exists machines_own on gym.machines;
create policy machines_own on gym.machines
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists sets_own on gym.sets;
create policy sets_own on gym.sets
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists menus_own on gym.menus;
create policy menus_own on gym.menus
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists proposals_log_own on gym.proposals_log;
create policy proposals_log_own on gym.proposals_log
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

grant usage on schema gym to authenticated;
grant select, insert, update, delete on all tables in schema gym to authenticated;
