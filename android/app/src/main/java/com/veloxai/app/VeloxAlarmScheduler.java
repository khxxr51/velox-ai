package com.veloxai.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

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

    private VeloxAlarmScheduler() {}

    public static boolean scheduleExactAlarm(
            Context context, int id, long triggerAtMs, String title, String body) {
        if (context == null || triggerAtMs <= 0) return false;
        try {
            AlarmManager alarms =
                    (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (alarms == null) return false;

            Intent intent = new Intent(context, VeloxAlarmReceiver.class);
            intent.setAction(VeloxAlarmReceiver.ACTION_FIRE);
            intent.putExtra(VeloxAlarmReceiver.EXTRA_ID, id);
            intent.putExtra(VeloxAlarmReceiver.EXTRA_TITLE, title);
            intent.putExtra(VeloxAlarmReceiver.EXTRA_BODY, body);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pending = PendingIntent.getBroadcast(context, id, intent, flags);
            alarms.setAlarmClock(new AlarmManager.AlarmClockInfo(triggerAtMs, pending), pending);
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
