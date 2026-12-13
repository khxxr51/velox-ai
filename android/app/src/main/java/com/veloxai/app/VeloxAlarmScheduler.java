package com.veloxai.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;

/**
 * Schedules one-shot task alarms on AlarmManager.setAlarmClock.
 *
 * setAlarmClock is the strongest alarm type: it is exempt from Doze/app-standby,
 * survives swipe-away, wakes the screen, and displays an alarm affordance.
 * The alarm target is a foreground service (VeloxAlarmService), not a
 * broadcast receiver: on several OEM builds (e.g. Infinix XOS) a
 * PendingIntent.getBroadcast alarm cannot start a fresh process after the
 * task is swiped away, while setAlarmClock + getForegroundService can. The
 * Capacitor LocalNotifications plugin path (setExactAndAllowWhileIdle) can
 * also be deferred/killed on those builds, which is why production reminders
 * use this scheduler and only fall back to LocalNotifications when it is
 * unavailable.
 */
public final class VeloxAlarmScheduler {

    private static final String TAG = "VeloxAlarmScheduler";
    /** Past/near-past triggers are pushed this far ahead instead of firing in the past silently. */
    private static final long MIN_DELAY_MS = 5_000L;

    private VeloxAlarmScheduler() {}

    /**
     * Normalizes a JS/server absolute trigger onto Android's own clock.
     * JS Date.now() and the phone clock can differ by minutes; a trigger that
     * is already past on Android never fires usefully, so it is clamped to a
     * short future delay and logged. Returns the effective trigger time.
     */
    public static long resolveTriggerAtMs(long triggerAtMs) {
        long now = System.currentTimeMillis();
        if (triggerAtMs <= now) {
            long clamped = now + MIN_DELAY_MS;
            Log.w(TAG, "triggerAtMs=" + triggerAtMs + " already past (now=" + now
                    + ", driftMs=" + (now - triggerAtMs) + ") — clamped to " + clamped);
            return clamped;
        }
        return triggerAtMs;
    }

    public static boolean scheduleExactAlarm(
            Context context, int id, long triggerAtMs, String title, String body) {
        if (context == null || triggerAtMs <= 0) return false;
        try {
            long effectiveTriggerAtMs = resolveTriggerAtMs(triggerAtMs);
            AlarmManager alarms =
                    (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (alarms == null) return false;

            Intent intent = new Intent(context, VeloxAlarmService.class);
            intent.setAction(VeloxAlarmService.ACTION_FIRE);
            intent.putExtra(VeloxAlarmService.EXTRA_ID, id);
            intent.putExtra(VeloxAlarmService.EXTRA_TITLE, title);
            intent.putExtra(VeloxAlarmService.EXTRA_BODY, body);
            PendingIntent pending = pendingIntent(context, id, intent);
            alarms.setAlarmClock(new AlarmManager.AlarmClockInfo(effectiveTriggerAtMs, pending), pending);
            // Persist for reboot / swipe-away recovery (VeloxAlarmStore).
            VeloxAlarmStore.save(context, id, effectiveTriggerAtMs, title, body);
            Log.i(TAG, "setAlarmClock id=" + id + " requested=" + triggerAtMs
                    + " effective=" + effectiveTriggerAtMs
                    + " now=" + System.currentTimeMillis()
                    + " elapsed=" + SystemClock.elapsedRealtime());
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    /**
     * Re-creates every still-future saved alarm on AlarmManager. Called after
     * reboot (VeloxBootReceiver) and from VeloxKeepAliveService.onTaskRemoved.
     * Returns how many alarms were re-armed; expired entries are pruned.
     */
    public static int rearmAllSavedAlarms(Context context) {
        if (context == null) return 0;
        int rearmed = 0;
        long now = System.currentTimeMillis();
        for (VeloxAlarmStore.Alarm alarm : VeloxAlarmStore.loadAll(context)) {
            if (alarm.atMs <= now) {
                VeloxAlarmStore.remove(context, alarm.id);
                continue;
            }
            try {
                AlarmManager alarms =
                        (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
                if (alarms == null) break;
                Intent intent = new Intent(context, VeloxAlarmService.class);
                intent.setAction(VeloxAlarmService.ACTION_FIRE);
                intent.putExtra(VeloxAlarmService.EXTRA_ID, alarm.id);
                intent.putExtra(VeloxAlarmService.EXTRA_TITLE, alarm.title);
                intent.putExtra(VeloxAlarmService.EXTRA_BODY, alarm.body);
                PendingIntent pending = pendingIntent(context, alarm.id, intent);
                alarms.setAlarmClock(new AlarmManager.AlarmClockInfo(alarm.atMs, pending), pending);
                rearmed++;
            } catch (Exception e) {
                Log.w(TAG, "rearm failed id=" + alarm.id, e);
            }
        }
        Log.i(TAG, "rearmAllSavedAlarms rearmed=" + rearmed);
        return rearmed;
    }

    public static boolean cancelExactAlarm(Context context, int id) {
        if (context == null) return false;
        try {
            AlarmManager alarms =
                    (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (alarms == null) return false;
            Intent intent = new Intent(context, VeloxAlarmService.class);
            intent.setAction(VeloxAlarmService.ACTION_FIRE);
            PendingIntent pending = pendingIntent(context, id, intent);
            alarms.cancel(pending);
            VeloxAlarmStore.remove(context, id);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    /**
     * Alarm target as a foreground service. getForegroundService exists since
     * API 26 (the app minSdk), so it is always available here; getService is
     * kept as the defensive fallback for any OEM quirk on the hand-off.
     */
    private static PendingIntent pendingIntent(Context context, int id, Intent intent) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return PendingIntent.getForegroundService(context, id, intent, flags);
        }
        return PendingIntent.getService(context, id, intent, flags);
    }
}
