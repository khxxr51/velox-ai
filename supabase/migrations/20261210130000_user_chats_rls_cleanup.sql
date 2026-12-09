-- Final, strict RLS cleanup for public.user_chats.
--
-- Run this once in the Supabase SQL Editor (or via `supabase db push`). It is idempotent.
-- 1) Drops EVERY existing policy on public.user_chats dynamically (including legacy,
--    permissive or accidentally public policies created by earlier setups).
-- 2) Re-creates exactly four owner-only policies: auth.uid() = user_id on
--    select / insert / update / delete, granted to `authenticated` only.
-- 3) Removes all table privileges from `anon`.

create table if not exists public.user_chats (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  chats_data jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_chats enable row level security;
alter table public.user_chats force row level security;

-- Drop every policy currently attached to the table, whatever its name.
do $$
declare
  policy_row record;
begin
  for policy_row in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'user_chats'
  loop
    execute format('drop policy if exists %I on public.user_chats', policy_row.policyname);
  end loop;
end;
$$;

-- Exactly four strict policies — one per command.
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

revoke all on table public.user_chats from anon;
grant select, insert, update, delete on table public.user_chats to authenticated;
