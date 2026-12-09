-- Global rate limiting shared by every Vercel serverless instance.
-- Run this once in the Supabase SQL editor (or via `supabase db push`).
-- The APIs call /rest/v1/rpc/check_rate_limit and fall back to their in-memory
-- bucket whenever this function is unreachable or missing.

create table if not exists public.rate_limits (
  key          text primary key,
  window_start timestamptz not null default now(),
  count        integer not null default 0
);

alter table public.rate_limits enable row level security;

-- Atomic fixed-window counter. Returns true while the key is under p_limit
-- inside the current p_window_seconds window, false once the limit is reached.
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
  if p_key is null or p_key = '' or p_limit <= 0 or p_window_seconds <= 0 then
    return true;
  end if;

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

revoke all on function public.check_rate_limit(text, integer, integer) from public;
grant execute on function public.check_rate_limit(text, integer, integer) to anon, authenticated;
