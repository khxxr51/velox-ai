-- Velox Guardian: incident log + owner-only hot-config store.
-- service_role is the only role that can read/write these tables directly
-- (the API uses the service role key). Anon/authenticated get no grants and
-- RLS is forced on so a leaked anon key can never read incidents.

create table if not exists public.guardian_incidents (
  id            uuid primary key default gen_random_uuid(),
  scope         text not null default 'runtime',
  severity      text not null default 'low' check (severity in ('low', 'warning', 'critical')),
  message       text not null,
  diagnosis     text not null default '',
  action        text not null default 'log',
  path          text,
  stack         text,
  resolved      boolean not null default false,
  created_at    timestamptz not null default now()
);

create index if not exists guardian_incidents_created_idx
  on public.guardian_incidents (created_at desc);

create table if not exists public.guardian_config (
  id                     int primary key default 1 check (id = 1),
  auto_failover          boolean not null default true,
  force_cache_bump       boolean not null default false,
  cached_config_version  text,
  updated_at             timestamptz not null default now()
);

insert into public.guardian_config (id) values (1)
  on conflict (id) do nothing;

-- Probes written by the health-check action so GET /api/guardian can report
-- per-scope availability without making a third-party call.
create table if not exists public.guardian_probes (
  id          uuid primary key default gen_random_uuid(),
  scope       text not null check (scope in ('chat', 'image', 'server')),
  ok          boolean not null,
  created_at  timestamptz not null default now()
);

create index if not exists guardian_probes_scope_created_idx
  on public.guardian_probes (scope, created_at desc);

alter table public.guardian_incidents enable row level security;
alter table public.guardian_incidents force row level security;
alter table public.guardian_config enable row level security;
alter table public.guardian_config force row level security;
alter table public.guardian_probes enable row level security;
alter table public.guardian_probes force row level security;

revoke all on table public.guardian_incidents from public, anon, authenticated, service_role;
revoke all on table public.guardian_config from public, anon, authenticated, service_role;
revoke all on table public.guardian_probes from public, anon, authenticated, service_role;

grant select, insert on table public.guardian_incidents to service_role;
grant select, update on table public.guardian_config to service_role;
grant insert, select on table public.guardian_probes to service_role;