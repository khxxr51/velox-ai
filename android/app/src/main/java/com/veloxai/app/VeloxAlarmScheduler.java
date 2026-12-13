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
 * survives swipe-away (the receiver is a manifest BroadcastReceiver), wakes the
 * screen, and displays an alarm affordance. The Capacitor LocalNotifications
 * plugin path (setExactAndAllowWhileIdle) can be deferred/killed on some OEM
 * builds after the app is swiped away, which is why production reminders use
 * this scheduler and only fall back to LocalNotifications when it is unavailable.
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

            Intent intent = new Intent(context, VeloxAlarmReceiver.class);
            intent.setAction(VeloxAlarmReceiver.ACTION_FIRE);
            intent.addFlags(Intent.FLAG_RECEIVER_FOREGROUND);
            intent.putExtra(VeloxAlarmReceiver.EXTRA_ID, id);
            intent.putExtra(VeloxAlarmReceiver.EXTRA_TITLE, title);
            intent.putExtra(VeloxAlarmReceiver.EXTRA_BODY, body);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pending = PendingIntent.getBroadcast(context, id, intent, flags);
            alarms.setAlarmClock(new AlarmManager.AlarmClockInfo(effectiveTriggerAtMs, pending), pending);
            Log.i(TAG, "setAlarmClock id=" + id + " requested=" + triggerAtMs
                    + " effective=" + effectiveTriggerAtMs
                    + " now=" + System.currentTimeMillis()
                    + " elapsed=" + SystemClock.elapsedRealtime());
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    public static boolean cancelExactAlarm(Context context, int id) {
        if (context == null) return false;
        try {
            AlarmManager alarms =
                    (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (alarms == null) return false;
            Intent intent = new Intent(context, VeloxAlarmReceiver.class);
            intent.setAction(VeloxAlarmReceiver.ACTION_FIRE);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pending = PendingIntent.getBroadcast(context, id, intent, flags);
            alarms.cancel(pending);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }
}
