-- Web Push Notifications: push_subscriptions + task_notifications.
--
-- Security model:
--   * push_subscriptions: RLS ensures each authenticated user manages only their own device
--     subscriptions. service_role can read and delete (for automatic cleanup of expired
--     subscriptions returning 410/404 from the push service).
--   * task_notifications: UNIQUE(run_id) prevents sending duplicate push notifications for the
--     same task execution. service_role-only inserts; no client writes at all.

-- ---------- push_subscriptions ----------

create table if not exists public.push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  endpoint    text not null,
  p256dh      text not null,
  auth        text not null,
  user_agent  text,
  created_at  timestamptz not null default now(),
  constraint push_subscriptions_endpoint_len check (length(endpoint) between 1 and 2048),
  constraint push_subscriptions_p256dh_len   check (length(p256dh) between 1 and 512),
  constraint push_subscriptions_auth_len     check (length(auth) between 1 and 512),
  constraint push_subscriptions_ua_len       check (user_agent is null or length(user_agent) <= 1024),
  constraint push_subscriptions_unique_ep    unique (user_id, endpoint)
);

create index if not exists push_subscriptions_user_idx
  on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;
alter table public.push_subscriptions force row level security;

drop policy if exists "push_subscriptions_select_own" on public.push_subscriptions;
drop policy if exists "push_subscriptions_insert_own" on public.push_subscriptions;
drop policy if exists "push_subscriptions_update_own" on public.push_subscriptions;
drop policy if exists "push_subscriptions_delete_own" on public.push_subscriptions;

create policy "push_subscriptions_select_own"
  on public.push_subscriptions for select to authenticated
  using (auth.uid() = user_id);

create policy "push_subscriptions_insert_own"
  on public.push_subscriptions for insert to authenticated
  with check (auth.uid() = user_id);

create policy "push_subscriptions_update_own"
  on public.push_subscriptions for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "push_subscriptions_delete_own"
  on public.push_subscriptions for delete to authenticated
  using (auth.uid() = user_id);

revoke all on table public.push_subscriptions from anon;
revoke all on table public.push_subscriptions from authenticated;
grant select, insert, update, delete on table public.push_subscriptions to authenticated;
grant select, delete on table public.push_subscriptions to service_role;

-- ---------- task_notifications ----------

create table if not exists public.task_notifications (
  id          uuid primary key default gen_random_uuid(),
  task_id     uuid not null references public.user_tasks(id) on delete cascade,
  run_id      uuid not null,
  status      text not null,
  created_at  timestamptz not null default now(),
  constraint task_notifications_status_ck check (status in ('sent', 'failed', 'no_subscriptions')),
  constraint task_notifications_run_unique unique (run_id)
);

create index if not exists task_notifications_task_idx
  on public.task_notifications (task_id);

alter table public.task_notifications enable row level security;
alter table public.task_notifications force row level security;

revoke all on table public.task_notifications from anon;
revoke all on table public.task_notifications from authenticated;
grant all on table public.task_notifications to service_role;
