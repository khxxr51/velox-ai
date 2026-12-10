-- Scheduled AI Tasks (public.user_tasks) + atomic claim/finish RPCs.
--
-- Run this once in the Supabase SQL Editor (or via `supabase db push`). It is idempotent and
-- safe to re-run.
--
-- Security model:
--   * RLS: every row is readable/writable only by its owner (auth.uid() = user_id).
--   * Column-level grants: `authenticated` may insert only user-owned task definitions and may
--     update only the human-editable columns. Execution internals (is_running, run_id,
--     locked_until, last_run_at, last_status, last_result, ...) can never be written from the
--     browser, even if an API bug ever forwarded them.
--   * claim_due_task / claim_task_run / finish_task_run are executable ONLY by service_role.
--     They use FOR UPDATE SKIP LOCKED so parallel cron invocations never run a task twice, and
--     finish_task_run only applies when the caller's run_id still owns the task, so a retried
--     or late invocation cannot overwrite newer results.
--   * The 5-minute lock (locked_until) expires on its own, so a crashed invocation is
--     recoverable without manual intervention and is never re-executed while its lock holds.

create extension if not exists pgcrypto;

create table if not exists public.user_tasks (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  title              text not null,
  instructions       text not null,
  task_type          text not null default 'text',
  schedule           text not null default 'daily',
  timezone           text not null default 'UTC',
  webhook_url        text,
  is_active          boolean not null default true,
  is_running         boolean not null default false,
  run_id             uuid,
  locked_until       timestamptz,
  next_run_at        timestamptz not null default now(),
  last_run_at        timestamptz,
  last_status        text,
  last_result        text,
  last_result_image  text,
  last_error         text,
  last_webhook_status text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint user_tasks_title_len        check (length(title) between 1 and 120),
  constraint user_tasks_instructions_len check (length(instructions) between 1 and 1500),
  constraint user_tasks_type_ck          check (task_type in ('text', 'text_image')),
  constraint user_tasks_schedule_ck      check (schedule in ('daily', 'weekly', 'once')),
  constraint user_tasks_status_ck        check (last_status is null or last_status in ('running', 'completed', 'failed', 'timeout')),
  constraint user_tasks_webhook_len      check (webhook_url is null or length(webhook_url) <= 2048),
  constraint user_tasks_result_len       check (last_result is null or length(last_result) <= 8000),
  constraint user_tasks_image_len        check (last_result_image is null or length(last_result_image) <= 4000000)
);

-- Re-running against a partially created table must still converge.
alter table public.user_tasks add column if not exists webhook_url text;
alter table public.user_tasks add column if not exists is_running boolean not null default false;
alter table public.user_tasks add column if not exists run_id uuid;
alter table public.user_tasks add column if not exists locked_until timestamptz;
alter table public.user_tasks add column if not exists last_webhook_status text;

create index if not exists user_tasks_owner_idx on public.user_tasks (user_id, created_at desc);
create index if not exists user_tasks_due_idx on public.user_tasks (next_run_at) where is_active;
create unique index if not exists user_tasks_run_id_key on public.user_tasks (run_id) where run_id is not null;

alter table public.user_tasks enable row level security;
alter table public.user_tasks force row level security;

drop policy if exists "user_tasks_select_own" on public.user_tasks;
drop policy if exists "user_tasks_insert_own" on public.user_tasks;
drop policy if exists "user_tasks_update_own" on public.user_tasks;
drop policy if exists "user_tasks_delete_own" on public.user_tasks;
drop policy if exists "user_tasks_owner" on public.user_tasks;

create policy "user_tasks_select_own"
  on public.user_tasks for select to authenticated
  using (auth.uid() = user_id);

create policy "user_tasks_insert_own"
  on public.user_tasks for insert to authenticated
  with check (auth.uid() = user_id);

create policy "user_tasks_update_own"
  on public.user_tasks for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "user_tasks_delete_own"
  on public.user_tasks for delete to authenticated
  using (auth.uid() = user_id);

-- Table-wide privileges are rebuilt from scratch; writes are granted column by column so the
-- execution internals are not writable by authenticated users at all.
revoke all on table public.user_tasks from anon;
revoke all on table public.user_tasks from authenticated;
grant select, delete on table public.user_tasks to authenticated;
grant insert (user_id, title, instructions, task_type, schedule, timezone, webhook_url, is_active)
  on table public.user_tasks to authenticated;
grant update (title, instructions, task_type, schedule, timezone, webhook_url, is_active)
  on table public.user_tasks to authenticated;
grant all on table public.user_tasks to service_role;

-- ---------- triggers ----------

create or replace function public.user_tasks_normalize()
returns trigger
language plpgsql
as $$
begin
  new.title := btrim(new.title);
  new.instructions := btrim(new.instructions);
  new.timezone := coalesce(nullif(btrim(new.timezone), ''), 'UTC');
  if new.webhook_url is not null then
    new.webhook_url := nullif(btrim(new.webhook_url), '');
  end if;
  new.updated_at := clock_timestamp();
  if tg_op = 'UPDATE' then
    if new.schedule is distinct from old.schedule
       or (new.is_active and not old.is_active) then
      -- Re-enabling or re-scheduling makes the task immediately eligible for the next cron run.
      new.next_run_at := clock_timestamp();
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists user_tasks_normalize_before on public.user_tasks;
create trigger user_tasks_normalize_before
  before insert or update on public.user_tasks
  for each row execute function public.user_tasks_normalize();

-- Hard cap: at most 3 active tasks per user, enforced inside the database.
create or replace function public.enforce_active_task_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if new.is_active then
    perform pg_advisory_xact_lock(hashtext('user_tasks:' || new.user_id::text));
    select count(*) into v_count
      from public.user_tasks
     where user_id = new.user_id
       and is_active = true
       and id <> new.id;
    if v_count >= 3 then
      raise exception 'task_limit_reached' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists user_tasks_active_limit_before on public.user_tasks;
create trigger user_tasks_active_limit_before
  before insert or update of is_active on public.user_tasks
  for each row execute function public.enforce_active_task_limit();

-- ---------- atomic execution RPCs (service_role only) ----------

-- Claims one due task: locks it with FOR UPDATE SKIP LOCKED, stamps a fresh run_id and a
-- 5-minute lease. Returns null when nothing is due (or every due task is currently locked).
create or replace function public.claim_due_task(p_lock_seconds integer default 300)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row   public.user_tasks%rowtype;
  v_run   uuid := gen_random_uuid();
  v_now   timestamptz := clock_timestamp();
  v_lease timestamptz;
begin
  if p_lock_seconds is null or p_lock_seconds < 30 or p_lock_seconds > 900 then
    raise exception 'invalid_lock_seconds' using errcode = '22023';
  end if;
  v_lease := v_now + make_interval(secs => p_lock_seconds);

  select * into v_row
    from public.user_tasks
   where is_active = true
     and next_run_at <= v_now
     and (is_running = false or locked_until is null or locked_until <= v_now)
   order by next_run_at asc
   limit 1
   for update skip locked;

  if not found then
    return null;
  end if;

  update public.user_tasks
     set is_running   = true,
         run_id       = v_run,
         locked_until = v_lease,
         last_status  = 'running',
         last_error   = null,
         last_run_at  = v_now,
         updated_at   = v_now
   where id = v_row.id;

  return jsonb_build_object(
    'id', v_row.id,
    'user_id', v_row.user_id,
    'title', v_row.title,
    'instructions', v_row.instructions,
    'task_type', v_row.task_type,
    'schedule', v_row.schedule,
    'timezone', v_row.timezone,
    'webhook_url', v_row.webhook_url,
    'run_id', v_run,
    'locked_until', v_lease
  );
end;
$$;

-- Claims one specific task for an immediate, user-triggered run. Ownership is verified inside
-- the function, so another user's id simply returns null (no information leak, no IDOR).
create or replace function public.claim_task_run(
  p_task_id uuid,
  p_user_id uuid,
  p_lock_seconds integer default 300
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row   public.user_tasks%rowtype;
  v_run   uuid := gen_random_uuid();
  v_now   timestamptz := clock_timestamp();
  v_lease timestamptz;
begin
  if p_task_id is null or p_user_id is null then
    raise exception 'invalid_task_claim' using errcode = '22023';
  end if;
  if p_lock_seconds is null or p_lock_seconds < 30 or p_lock_seconds > 900 then
    raise exception 'invalid_lock_seconds' using errcode = '22023';
  end if;
  v_lease := v_now + make_interval(secs => p_lock_seconds);

  select * into v_row
    from public.user_tasks
   where id = p_task_id
     and user_id = p_user_id
     and is_active = true
     and (is_running = false or locked_until is null or locked_until <= v_now)
   for update;

  if not found then
    return null;
  end if;

  update public.user_tasks
     set is_running   = true,
         run_id       = v_run,
         locked_until = v_lease,
         last_status  = 'running',
         last_error   = null,
         last_run_at  = v_now,
         updated_at   = v_now
   where id = v_row.id;

  return jsonb_build_object(
    'id', v_row.id,
    'user_id', v_row.user_id,
    'title', v_row.title,
    'instructions', v_row.instructions,
    'task_type', v_row.task_type,
    'schedule', v_row.schedule,
    'timezone', v_row.timezone,
    'webhook_url', v_row.webhook_url,
    'run_id', v_run,
    'locked_until', v_lease
  );
end;
$$;

-- Finishes a claimed run. The run_id guard makes this idempotent: a stale, duplicated or
-- retried invocation whose lease was already replaced writes nothing and returns false.
create or replace function public.finish_task_run(
  p_task_id uuid,
  p_run_id uuid,
  p_status text,
  p_result text default null,
  p_result_image text default null,
  p_error text default null,
  p_next_run_at timestamptz default null,
  p_deactivate boolean default false,
  p_webhook_status text default null
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result text := p_result;
  v_image  text := p_result_image;
  v_error  text := p_error;
begin
  if p_task_id is null or p_run_id is null then
    raise exception 'invalid_task_finish' using errcode = '22023';
  end if;
  if p_status is null or p_status not in ('completed', 'failed', 'timeout') then
    raise exception 'invalid_task_status' using errcode = '22023';
  end if;

  if v_result is not null then v_result := left(v_result, 8000); end if;
  if v_image is not null and length(v_image) > 4000000 then v_image := null; end if;
  if v_error is not null then v_error := left(v_error, 500); end if;

  update public.user_tasks
     set is_running          = false,
         locked_until        = null,
         run_id              = null,
         last_status         = p_status,
         last_result         = v_result,
         last_result_image   = v_image,
         last_error          = v_error,
         last_webhook_status = case when p_status = 'completed' then p_webhook_status else null end,
         next_run_at         = coalesce(p_next_run_at, next_run_at),
         is_active           = case when p_deactivate then false else is_active end,
         updated_at          = clock_timestamp()
   where id = p_task_id
     and run_id = p_run_id;

  return found;
end;
$$;

revoke all on function public.claim_due_task(integer) from public;
revoke all on function public.claim_due_task(integer) from anon, authenticated;
grant execute on function public.claim_due_task(integer) to service_role;

revoke all on function public.claim_task_run(uuid, uuid, integer) from public;
revoke all on function public.claim_task_run(uuid, uuid, integer) from anon, authenticated;
grant execute on function public.claim_task_run(uuid, uuid, integer) to service_role;

revoke all on function public.finish_task_run(uuid, uuid, text, text, text, text, timestamptz, boolean, text) from public;
revoke all on function public.finish_task_run(uuid, uuid, text, text, text, text, timestamptz, boolean, text) from anon, authenticated;
grant execute on function public.finish_task_run(uuid, uuid, text, text, text, text, timestamptz, boolean, text) to service_role;
