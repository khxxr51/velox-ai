-- User profiles and account tokens (password recovery, email verification, account deletion).
--
-- user_profiles: optional external email per auth.users row. The email is only set after
-- the user verifies ownership via a time-limited token. A pending_email column holds the
-- new address while verification is in flight; the verified external_email is untouched
-- until the token is consumed successfully.
--
-- account_tokens: one-way SHA-256 hashes of random tokens. Tokens are consumed atomically
-- via the consume_account_token RPC (advisory-xact-lock + consumed_at guard). Types:
--   recovery          — password reset link
--   deletion          — account deletion confirmation
--   email_verification — external email ownership proof
--
-- All access for anon/authenticated is revoked. Only service_role (the Vercel API) reads
-- or writes these tables. Run once in the Supabase SQL Editor. Idempotent.

-- ─── user_profiles ──────────────────────────────────────────────────────────

create table if not exists public.user_profiles (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  external_email   text unique,
  email_verified_at timestamptz,
  pending_email    text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint user_profiles_email_len    check (external_email is null or length(external_email) between 5 and 254),
  constraint user_profiles_email_fmt    check (external_email is null or external_email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'),
  constraint user_profiles_pending_len  check (pending_email is null or length(pending_email) between 5 and 254),
  constraint user_profiles_pending_fmt  check (pending_email is null or pending_email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$')
);

create index if not exists user_profiles_external_email_idx on public.user_profiles (external_email)
  where external_email is not null;

alter table public.user_profiles enable row level security;
alter table public.user_profiles force row level security;

drop policy if exists "user_profiles_select_own"    on public.user_profiles;
drop policy if exists "user_profiles_update_own"    on public.user_profiles;
drop policy if exists "user_profiles_insert_own"    on public.user_profiles;

create policy "user_profiles_select_own"
  on public.user_profiles for select to authenticated
  using (auth.uid() = user_id);

create policy "user_profiles_update_own"
  on public.user_profiles for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "user_profiles_insert_own"
  on public.user_profiles for insert to authenticated
  with check (auth.uid() = user_id);

-- Full revoke/grant: authenticated can only touch their own row; service_role gets everything.
revoke all on table public.user_profiles from anon;
revoke all on table public.user_profiles from authenticated;
grant select, insert, update on table public.user_profiles to authenticated;
grant all on table public.user_profiles to service_role;

-- ─── account_tokens ─────────────────────────────────────────────────────────

create table if not exists public.account_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  token_hash   text not null,
  token_type   text not null,
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  created_at   timestamptz not null default now(),
  constraint account_tokens_type_ck check (token_type in ('recovery', 'deletion', 'email_verification')),
  constraint account_tokens_hash_len check (length(token_hash) = 64)
);

create index if not exists account_tokens_user_type_idx
  on public.account_tokens (user_id, token_type)
  where consumed_at is null;
create unique index if not exists account_tokens_hash_idx
  on public.account_tokens (token_hash);

alter table public.account_tokens enable row level security;
alter table public.account_tokens force row level security;

-- No policies for anon/authenticated at all. All access goes through service_role.
revoke all on table public.account_tokens from anon;
revoke all on table public.account_tokens from authenticated;
grant all on table public.account_tokens to service_role;

-- ─── consume_account_token RPC ──────────────────────────────────────────────
-- Atomic token consumption: advisory xact lock per (user_id, token_type) prevents
-- concurrent requests from consuming the same token twice. Returns the user_id on
-- success, NULL if the token is invalid/expired/already consumed.

create or replace function public.consume_account_token(
  p_hash       text,
  p_type       text,
  p_user_id    uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext(p_user_id::text || ':' || p_type));

  update public.account_tokens
    set consumed_at = now()
  where token_hash = p_hash
    and token_type = p_type
    and user_id = p_user_id
    and consumed_at is null
    and expires_at > now()
  returning user_id into v_user_id;

  return v_user_id;
end;
$$;

revoke all on function public.consume_account_token(text, text, uuid) from public;
revoke all on function public.consume_account_token(text, text, uuid) from anon;
revoke all on function public.consume_account_token(text, text, uuid) from authenticated;
grant execute on function public.consume_account_token(text, text, uuid) to service_role;

-- ─── check_account_rate_limit RPC ───────────────────────────────────────────
-- Reuses the same fixed-window counter as check_rate_limit but is a separate
-- function so recovery/deletion limits don't share counters with chat/auth.

create or replace function public.check_account_rate_limit(
  p_key            text,
  p_limit          integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now    timestamptz;
  v_window interval;
  v_count  integer;
begin
  if p_key is null
     or length(btrim(p_key)) = 0
     or length(p_key) > 120
     or p_limit is null
     or p_limit <= 0
     or p_window_seconds is null
     or p_window_seconds <= 0 then
    raise exception 'invalid_rate_limit_params' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_key, 0));
  v_now    := clock_timestamp();
  v_window := make_interval(secs => p_window_seconds);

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

revoke all on function public.check_account_rate_limit(text, integer, integer) from public;
revoke all on function public.check_account_rate_limit(text, integer, integer) from anon;
revoke all on function public.check_account_rate_limit(text, integer, integer) from authenticated;
grant execute on function public.check_account_rate_limit(text, integer, integer) to service_role;
