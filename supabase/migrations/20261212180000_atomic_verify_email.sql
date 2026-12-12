-- Atomic email verification: consume the verification token and activate the
-- pending email in a single PostgreSQL transaction.
--
-- Previously /api/verify-email consumed the token via consume_account_token and
-- only then read pending_email and PATCHed user_profiles in separate HTTP calls.
-- If activation failed after the consume, the token stayed burned and neither
-- the old nor the new email was usable. This function performs the whole
-- sequence inside one transaction: the profile row is locked FOR UPDATE first
-- (pending_email must exist before anything is consumed), the token is consumed,
-- and any failure after that point raises an exception that rolls the entire
-- transaction back — the token is never burned without activation.
--
-- Lock order matches consume_account_token: the per-user advisory transaction
-- lock (hashtext(user_id || ':email_verification')) is taken before the profile
-- row lock, so concurrent retries serialize instead of deadlocking or
-- double-consuming. consume_account_token itself is NOT modified; recovery and
-- deletion keep using it exactly as before.
--
-- The two business rejections raise P0001 with a machine-readable DETAIL so the
-- API can map them back to the existing 400 responses:
--   DETAIL = 'NO_PENDING_EMAIL'  -> no pending email to activate
--   DETAIL = 'TOKEN_INVALID'     -> invalid, expired, or already consumed token
-- Any other failure (e.g. unique violation on external_email) aborts with its
-- native SQLSTATE and likewise rolls back the token consumption.
--
-- Run once in the Supabase SQL Editor (or via supabase db push). Idempotent.
-- WARNING: creating this file does not apply it to the live database.

create or replace function public.consume_and_verify_email(
  p_hash    text,
  p_user_id uuid
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_pending text;
  v_now     timestamptz := pg_catalog.now();
begin
  -- Same advisory lock as consume_account_token for email_verification.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_user_id::text || ':email_verification'));

  -- Lock the profile row first: nothing is consumed unless there is a
  -- pending_email to activate.
  select pending_email
    into v_pending
    from public.user_profiles
   where user_id = p_user_id
   for update;

  if not found or v_pending is null or v_pending = '' then
    raise exception 'no pending email for user %', p_user_id
      using errcode = 'P0001', detail = 'NO_PENDING_EMAIL';
  end if;

  -- Consume the token (same guards as consume_account_token).
  update public.account_tokens
     set consumed_at = v_now
   where token_hash = p_hash
     and token_type = 'email_verification'
     and user_id = p_user_id
     and consumed_at is null
     and expires_at > v_now;

  if not found then
    raise exception 'invalid, expired, or already consumed email_verification token for user %', p_user_id
      using errcode = 'P0001', detail = 'TOKEN_INVALID';
  end if;

  -- Activate. Any failure here (constraint, trigger, ...) aborts the
  -- transaction and rolls back the token consumption above.
  update public.user_profiles
     set external_email    = v_pending,
         email_verified_at = v_now,
         pending_email     = null,
         updated_at        = v_now
   where user_id = p_user_id;

  return v_pending;
end;
$$;

revoke all on function public.consume_and_verify_email(text, uuid) from public;
revoke all on function public.consume_and_verify_email(text, uuid) from anon;
revoke all on function public.consume_and_verify_email(text, uuid) from authenticated;
grant execute on function public.consume_and_verify_email(text, uuid) to service_role;
