-- Global rate limiting shared by every Vercel serverless instance.
-- Run this once in the Supabase SQL editor (or via `supabase db push`).
--
-- Security model:
--   * check_rate_limit() is executable ONLY by service_role. Execute was revoked from
--     public, anon and authenticated, so a browser holding the anon key can no longer burn
--     or probe other users' counters.
--   * The API calls this RPC with SUPABASE_SERVICE_ROLE_KEY. When the key is absent the
--     APIs fall back to their strict in-memory limit (fail-closed), never to "unlimited".
--   * Invalid parameters raise invalid_rate_limit_params (SQLSTATE 22023). PostgREST answers
--     non-2xx, so the API maps it to 503 Service Unavailable instead of allowing the call.
--   * Keys are length-checked and rows older than one hour are pruned on every call.

create table if not exists public.rate_limits (
  key          text primary key,
  window_start timestamptz not null default now(),
  count        integer not null default 0
);

create index if not exists rate_limits_window_start_idx on public.rate_limits (window_start);

alter table public.rate_limits enable row level security;
alter table public.rate_limits force row level security;

revoke all on table public.rate_limits from anon, authenticated;

-- Atomic fixed-window counter. Returns true while the key is under p_limit
-- inside the current p_window_seconds window, false once the limit is reached.
-- Invalid input raises an exception instead of returning true: PostgREST answers non-2xx,
-- the API maps that to 'unavailable' and fails closed with 503 Service Unavailable.
create or replace function public.check_rate_limit(
  p_key text,
  p_limit integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now   timestamptz := clock_timestamp();
  v_count integer;
begin
  -- Reject malformed input (empty key, over-long key, non-positive limit/window).
  -- Never silently allow the request: a caller bug must surface as a safe failure.
  if p_key is null
     or length(btrim(p_key)) = 0
     or length(p_key) > 120
     or p_limit is null
     or p_limit <= 0
     or p_window_seconds is null
     or p_window_seconds <= 0 then
    raise exception 'invalid_rate_limit_params' using errcode = '22023';
  end if;

  -- Keep the table bounded: counters whose window ended over an hour ago are never read
  -- again, so they are removed on every call.
  delete from public.rate_limits where window_start < v_now - interval '1 hour';

  insert into public.rate_limits as rl (key, window_start, count)
  values (p_key, v_now, 1)
  on conflict (key) do update
    set count = case
          when rl.window_start + make_interval(secs => p_window_seconds) <= v_now then 1
          else rl.count + 1
        end,
        window_start = case
          when rl.window_start + make_interval(secs => p_window_seconds) <= v_now then v_now
          else rl.window_start
        end
  returning rl.count into v_count;

  return v_count <= p_limit;
end;
$$;

-- Service-role only: the browser can no longer call the counter directly.
revoke all on function public.check_rate_limit(text, integer, integer) from public;
revoke all on function public.check_rate_limit(text, integer, integer) from anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;
