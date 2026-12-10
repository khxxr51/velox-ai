-- V7.1: per-task preferred execution time (HH:MM) in the task's own timezone.
--
-- Adds public.user_tasks.preferred_time, keeps the column-level grant model intact (the
-- execution internals stay unwritable from the browser), makes the normalize trigger schedule
-- the first/re-enabled/re-zoned run at the preferred local time, and returns preferred_time from
-- both claim RPCs so /api/tasks can compute the next run in the correct zone.
--
-- Weekly scheduling intent:
--   The trigger below schedules the FIRST run (on INSERT, re-enable, re-schedule, or
--   timezone change) at the nearest upcoming occurrence of preferred_time in the task's
--   timezone. For weekly tasks, subsequent runs are computed by the nextRunAt() utility
--   in api/tasks.ts, which advances exactly 7 local days from the current run — preserving
--   the wall-clock hour across DST transitions. The trigger is NOT re-fired by the
--   next_run_at update from finish_task_run, so there is no double-scheduling loop.
--
-- Idempotent and safe to re-run. Apply after 20261210150000_scheduled_ai_tasks.sql.

alter table public.user_tasks add column if not exists preferred_time text;

alter table public.user_tasks drop constraint if exists user_tasks_preferred_time_ck;
alter table public.user_tasks add constraint user_tasks_preferred_time_ck
  check (preferred_time is null or preferred_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');

grant insert (user_id, title, instructions, task_type, schedule, timezone, preferred_time, webhook_url, is_active)
  on table public.user_tasks to authenticated;
grant update (title, instructions, task_type, schedule, timezone, preferred_time, webhook_url, is_active)
  on table public.user_tasks to authenticated;

-- Normalize + schedule: when a preferred time is set, a new task (or a rescheduled/re-enabled/
-- re-zoned one) becomes due at the next occurrence of HH:MM in the task's timezone instead of
-- instantly. The occurrence is always rebuilt from the local wall clock and the day is advanced
-- in local time (not as a fixed 24h timestamptz interval), so the preferred hour survives DST
-- transitions. An unusable stored zone falls back to the previous immediate behaviour.
create or replace function public.user_tasks_normalize()
returns trigger
language plpgsql
as $$
declare
  v_local_day timestamp;
begin
  new.title := btrim(new.title);
  new.instructions := btrim(new.instructions);
  new.timezone := coalesce(nullif(btrim(new.timezone), ''), 'UTC');
  new.preferred_time := nullif(btrim(new.preferred_time), '');
  if new.webhook_url is not null then
    new.webhook_url := nullif(btrim(new.webhook_url), '');
  end if;
  new.updated_at := clock_timestamp();
  -- OLD is only assigned on UPDATE, so the INSERT branch must never reference it.
  if tg_op = 'INSERT' then
    if new.preferred_time is not null then
      begin
        v_local_day := date_trunc('day', clock_timestamp() at time zone new.timezone);
        loop
          new.next_run_at := (v_local_day + new.preferred_time::time) at time zone new.timezone;
          exit when new.next_run_at > clock_timestamp();
          v_local_day := v_local_day + interval '1 day';
        end loop;
      exception when others then
        new.next_run_at := clock_timestamp();
      end;
    end if;
  elsif new.schedule is distinct from old.schedule
     or new.preferred_time is distinct from old.preferred_time
     or (new.is_active and not old.is_active)
     -- A zone change re-anchors the preferred local time; without one the zone cannot affect
     -- the interval schedule, so it must not make the task immediately eligible.
     or (new.timezone is distinct from old.timezone and new.preferred_time is not null) then
    if new.preferred_time is not null then
      begin
        v_local_day := date_trunc('day', clock_timestamp() at time zone new.timezone);
        loop
          new.next_run_at := (v_local_day + new.preferred_time::time) at time zone new.timezone;
          exit when new.next_run_at > clock_timestamp();
          v_local_day := v_local_day + interval '1 day';
        end loop;
      exception when others then
        new.next_run_at := clock_timestamp();
      end;
    else
      -- Re-enabling or re-scheduling without a preferred time stays immediately eligible.
      new.next_run_at := clock_timestamp();
    end if;
  end if;
  return new;
end;
$$;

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
    'preferred_time', v_row.preferred_time,
    'webhook_url', v_row.webhook_url,
    'run_id', v_run,
    'locked_until', v_lease
  );
end;
$$;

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
    'preferred_time', v_row.preferred_time,
    'webhook_url', v_row.webhook_url,
    'run_id', v_run,
    'locked_until', v_lease
  );
end;
$$;

revoke all on function public.claim_due_task(integer) from public;
revoke all on function public.claim_due_task(integer) from anon, authenticated;
grant execute on function public.claim_due_task(integer) to service_role;

revoke all on function public.claim_task_run(uuid, uuid, integer) from public;
revoke all on function public.claim_task_run(uuid, uuid, integer) from anon, authenticated;
grant execute on function public.claim_task_run(uuid, uuid, integer) to service_role;
