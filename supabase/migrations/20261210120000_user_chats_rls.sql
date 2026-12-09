-- Owner-only access to the synced chat history.
--
-- user_chats is read and written through /api/auth with the caller's Supabase access
-- token, so PostgREST runs these statements as `authenticated`. The API additionally
-- verifies that the token owner equals the requested user_id (defence in depth), but the
-- database itself must enforce ownership even if a request ever reaches it directly.
--
-- Idempotent: safe to re-run against an existing project.

create table if not exists public.user_chats (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  chats_data jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_chats enable row level security;
alter table public.user_chats force row level security;

-- Remove the older catch-all policy and any previous versions of these policies.
drop policy if exists "user_chats_owner" on public.user_chats;
drop policy if exists "user_chats_select_own" on public.user_chats;
drop policy if exists "user_chats_insert_own" on public.user_chats;
drop policy if exists "user_chats_update_own" on public.user_chats;
drop policy if exists "user_chats_delete_own" on public.user_chats;

create policy "user_chats_select_own"
  on public.user_chats
  for select
  to authenticated
  using (auth.uid() = user_id);

create policy "user_chats_insert_own"
  on public.user_chats
  for insert
  to authenticated
  with check (auth.uid() = user_id);

create policy "user_chats_update_own"
  on public.user_chats
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "user_chats_delete_own"
  on public.user_chats
  for delete
  to authenticated
  using (auth.uid() = user_id);

-- Anonymous callers get no table privileges at all.
revoke all on table public.user_chats from anon;
grant select, insert, update, delete on table public.user_chats to authenticated;
