-- AI content reports (Google Play AI-generated content / UGC policy):
-- users flag offensive AI-generated messages or images; every report lands in
-- this table for manual review. There is intentionally NO client read path:
-- authenticated users may only insert their own reports (via /api/report,
-- which verifies the token and forces user_id = token owner), and only
-- service_role can read/update/delete rows for moderation.
--
-- Run this once in the Supabase SQL Editor (or via `supabase db push`). Idempotent.

create table if not exists public.ai_content_reports (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  message_id    text not null,
  session_id    text,
  content_type  text not null default 'text',
  reason        text not null,
  details       text,
  status        text not null default 'pending',
  created_at    timestamptz not null default now(),
  constraint ai_content_reports_message_len  check (length(message_id) between 1 and 128),
  constraint ai_content_reports_session_len  check (session_id is null or length(session_id) between 1 and 128),
  constraint ai_content_reports_type_ck      check (content_type in ('text', 'image')),
  constraint ai_content_reports_reason_ck    check (reason in (
    'offensive', 'hateful', 'sexual', 'violent', 'misinformation',
    'spam', 'privacy', 'copyright', 'other'
  )),
  constraint ai_content_reports_details_len  check (details is null or length(details) <= 1000),
  constraint ai_content_reports_status_ck    check (status in ('pending', 'reviewed', 'actioned', 'dismissed'))
);

-- Prevent the same user from reporting the same message twice.
-- The API also catches PostgreSQL 23505 (unique_violation) and answers 409.
create unique index if not exists ai_content_reports_user_message_idx
  on public.ai_content_reports (user_id, message_id);
create index if not exists ai_content_reports_status_idx on public.ai_content_reports (status, created_at asc);

alter table public.ai_content_reports enable row level security;
alter table public.ai_content_reports force row level security;

drop policy if exists "ai_content_reports_insert_own" on public.ai_content_reports;

create policy "ai_content_reports_insert_own"
  on public.ai_content_reports for insert to authenticated
  with check (auth.uid() = user_id);

-- No select/update/delete policies for authenticated: reports are write-only
-- for clients. Moderation happens with service_role (Supabase dashboard).
revoke all on table public.ai_content_reports from anon;
revoke all on table public.ai_content_reports from authenticated;
grant insert on table public.ai_content_reports to authenticated;
grant all on table public.ai_content_reports to service_role;
