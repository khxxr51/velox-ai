-- Fix rate_limits security and align both counters with the lock-then-
-- timestamp upsert design. No automatic DELETE inside either function:
-- expired rows are reused safely by ON CONFLICT, and no active window
-- (including the 3600s taskrun/deletion windows) can ever be pruned.
--
-- Live drift corrected by this migration (verified 2026-12-13):
--   * check_rate_limit had no SET search_path (session-inherited).
--   * check_account_rate_limit referenced a non-existent created_ms column.
--   * rate_limits had FORCE ROW LEVEL SECURITY off and residual
--     TRUNCATE/REFERENCES/TRIGGER grants for anon/authenticated.
-- Both functions run as owner postgres (rolbypassrls = true), so FORCE
-- ROW LEVEL SECURITY does not affect them; with no policies defined,
-- anon/authenticated/service_role direct access is denied by default.
-- service_role reaches the table only through EXECUTE on the functions.

set search_path = pg_catalog, public;

alter table public.rate_limits enable row level security;
alter table public.rate_limits force row level security;

revoke all on table public.rate_limits from public, anon, authenticated, service_role;

create index if not exists rate_limits_window_start_idx
  on public.rate_limits (window_start);

create or replace function public.check_rate_limit(
  p_key            text,
  p_limit          integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now    timestamptz;
  v_window interval;
  v_count  integer;
begin
  if p_key is null
     or length(pg_catalog.btrim(p_key)) = 0
     or length(p_key) > 120
     or p_limit is null
     or p_limit <= 0
     or p_window_seconds is null
     or p_window_seconds <= 0 then
    raise exception 'invalid_rate_limit_params' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_key, 0));
  v_now    := pg_catalog.clock_timestamp();
  v_window := pg_catalog.make_interval(secs => p_window_seconds);

  insert into public.rate_limits as rl (key, window_start, count)
  values (p_key, v_now, 1)
  on conflict (key) do update
    set count = case
          when rl.window_start + v_window <= v_now then 1
          else rl.count + 1
        end,
        window_start = case
          when rl.window_start + v_window <= v_now then v_now
          else rl.window_start
        end
  returning rl.count into v_count;

  return v_count <= p_limit;
end;
$$;

create or replace function public.check_account_rate_limit(
  p_key            text,
  p_limit          integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now    timestamptz;
  v_window interval;
  v_count  integer;
begin
  if p_key is null
     or length(pg_catalog.btrim(p_key)) = 0
     or length(p_key) > 120
     or p_limit is null
     or p_limit <= 0
     or p_window_seconds is null
     or p_window_seconds <= 0 then
    raise exception 'invalid_rate_limit_params' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_key, 0));
  v_now    := pg_catalog.clock_timestamp();
  v_window := pg_catalog.make_interval(secs => p_window_seconds);

  insert into public.rate_limits as rl (key, window_start, count)
  values (p_key, v_now, 1)
  on conflict (key) do update
    set count = case
          when rl.window_start + v_window <= v_now then 1
          else rl.count + 1
        end,
        window_start = case
          when rl.window_start + v_window <= v_now then v_now
          else rl.window_start
        end
  returning rl.count into v_count;

  return v_count <= p_limit;
end;
$$;

revoke all on function public.check_rate_limit(text, integer, integer) from public, anon, authenticated;
revoke all on function public.check_account_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;
grant execute on function public.check_account_rate_limit(text, integer, integer) to service_role;
