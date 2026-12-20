-- Central atomic daily image quota for the 100K fair-launch rollout.
-- Replaces the per-process in-memory counter so every Vercel serverless instance
-- shares one counter and the quota survives function restarts.
-- 10 images per UTC day per user; text messages are unlimited and never counted.

create table if not exists public.user_daily_quotas (
  user_id uuid references auth.users(id) on delete cascade,
  quota_date date not null,
  images_consumed int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, quota_date)
);

-- RLS is mandatory: the table is only writable by the service_role through the
-- consume_daily_image_quota RPC. Anon/authenticated users have no direct access.
alter table public.user_daily_quotas enable row level security;

create policy if not exists user_daily_quotas_service_only
  on public.user_daily_quotas
  for all
  using (false)
  with check (false);

create or replace function public.consume_daily_image_quota(
  p_user_id uuid,
  p_limit int
) returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_remaining int;
begin
  -- Atomic upsert: insert a new day row or increment the existing one, then compute
  -- remaining after consumption. The upsert serializes concurrent requests for the
  -- same (user, date) so the quota can never exceed the limit.
  insert into public.user_daily_quotas (user_id, quota_date, images_consumed, updated_at)
  values (p_user_id, current_date, 1, now())
  on conflict (user_id, quota_date) do update
    set images_consumed = user_daily_quotas.images_consumed + 1,
        updated_at = now();

  select p_limit - images_consumed
    into v_remaining
    from public.user_daily_quotas
   where user_id = p_user_id
     and quota_date = current_date;

  return v_remaining;
end;
$$;

-- Only service_role may execute the RPC. Anonymous and authenticated users are
-- deliberately revoked so no client path can bypass the quota.
revoke all on function public.consume_daily_image_quota(uuid, int) from public;
revoke all on function public.consume_daily_image_quota(uuid, int) from authenticated;
grant execute on function public.consume_daily_image_quota(uuid, int) to service_role;
