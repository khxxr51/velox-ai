package com.veloxai.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * QA/test bridge for the native exact-alarm path.
 *
 * The production task-reminder path is VeloxAlarmScheduler (AlarmManager
 * .setAlarmClock -&gt; VeloxAlarmReceiver), which needs no bridge because the
 * one-shot alarm is already in the manifest. This plugin exists so the
 * in-app "test alarm in 10 seconds" button can drive the exact same native
 * path from JS and report back whether the POST_NOTIFICATIONS and
 * SCHEDULE_EXACT_ALARM/USE_EXACT_ALARM permissions are actually granted.
 */
@CapacitorPlugin(name = "VeloxAlarm")
public class VeloxAlarmPlugin extends Plugin {

    /**
     * Production arming: absolute epoch-millis trigger (JS number, read via
     * getDouble — getInt/getLong only accept Integer/Long bridge values).
     */
    @PluginMethod
    public void scheduleAlarm(PluginCall call) {
        try {
            Integer idValue = call.getInt("id");
            Double atValue = call.getDouble("atMs");
            if (idValue == null || atValue == null) {
                call.reject("id and atMs are required");
                return;
            }
            String title = call.getString("title", "Velox AI");
            String body = call.getString("body", "");
            long requestedAtMs = atValue.longValue();
            // Android's own clock is authoritative: a JS/server timestamp that
            // is already past here would never fire, so clamp it to a short
            // future delay instead of silently dropping the reminder.
            long effectiveAtMs = VeloxAlarmScheduler.resolveTriggerAtMs(requestedAtMs);
            boolean ok = VeloxAlarmScheduler.scheduleExactAlarm(getContext(), idValue, effectiveAtMs, title, body);
            if (!ok) {
                call.reject("scheduleAlarm failed");
                return;
            }
            JSObject result = new JSObject();
            result.put("id", idValue);
            result.put("atMs", effectiveAtMs);
            result.put("requestedAtMs", requestedAtMs);
            result.put("nowMs", System.currentTimeMillis());
            result.put("driftMs", System.currentTimeMillis() - requestedAtMs);
            result.put("scheduled", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("scheduleAlarm failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void scheduleTestAlarm(PluginCall call) {
        try {
            long delayMs = 10_000L;
            Double delayValue = call.getDouble("delayMs");
            if (delayValue != null && delayValue > 0) {
                delayMs = delayValue.longValue();
            }
            String title = call.getString("title", "Velox AI — اختبار");
            String body = call.getString("body",
                    "اختبار التنبيه بعد 10 ثوانٍ. أغلق التطبيق الآن وتأكد من الوصول.");
            Integer idValue = call.getInt("id");
            int id = idValue != null ? idValue : 2000000001;

            Context context = getContext();
            boolean canPost = VeloxAlarmReceiver.canPostNotifications(context);
            AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            boolean canExact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S
                    || (alarms != null && alarms.canScheduleExactAlarms());

            Intent intent = new Intent(context, VeloxAlarmService.class);
            intent.setAction(VeloxAlarmService.ACTION_FIRE);
            intent.putExtra(VeloxAlarmService.EXTRA_ID, id);
            intent.putExtra(VeloxAlarmService.EXTRA_TITLE, title);
            intent.putExtra(VeloxAlarmService.EXTRA_BODY, body);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pending = foregroundServicePendingIntent(context, id, intent, flags);
            // Android clock anchored: the delay is measured from Android's own
            // now, never from a JS/server timestamp that may drift minutes.
            long triggerAt = System.currentTimeMillis() + delayMs;

            // setAlarmClock: exempt from Doze/app-standby/battery killers, wakes
            // the screen, and shows the alarm affordance in the status bar.
            alarms.setAlarmClock(new AlarmManager.AlarmClockInfo(triggerAt, pending), pending);
            VeloxAlarmStore.save(context, id, triggerAt, title, body);

            JSObject result = new JSObject();
            result.put("id", id);
            result.put("delayMs", delayMs);
            result.put("triggerAtMs", triggerAt);
            result.put("canPostNotifications", canPost);
            result.put("canScheduleExactAlarms", canExact);
            result.put("scheduled", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("VeloxAlarm schedule failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void cancelAlarm(PluginCall call) {
        try {
            Integer idValue = call.getInt("id");
            if (idValue == null) {
                call.reject("id is required");
                return;
            }
            int id = idValue;
            Context context = getContext();
            AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            Intent intent = new Intent(context, VeloxAlarmService.class);
            intent.setAction(VeloxAlarmService.ACTION_FIRE);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pending = foregroundServicePendingIntent(context, id, intent, flags);
            if (alarms != null) {
                alarms.cancel(pending);
            }
            VeloxAlarmStore.remove(context, id);
            JSObject result = new JSObject();
            result.put("id", id);
            result.put("cancelled", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("VeloxAlarm cancel failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void startKeepAlive(PluginCall call) {
        try {
            Context context = getContext();
            Intent intent = new Intent(context, VeloxKeepAliveService.class);
            intent.setAction(VeloxKeepAliveService.ACTION_START);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
            JSObject result = new JSObject();
            result.put("started", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("startKeepAlive failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void stopKeepAlive(PluginCall call) {
        try {
            Context context = getContext();
            Intent intent = new Intent(context, VeloxKeepAliveService.class);
            intent.setAction(VeloxKeepAliveService.ACTION_START);
            context.stopService(intent);
            JSObject result = new JSObject();
            result.put("stopped", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("stopKeepAlive failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void diagnose(PluginCall call) {
        Context context = getContext();
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        JSObject result = new JSObject();
        result.put("canPostNotifications", VeloxAlarmReceiver.canPostNotifications(context));
        result.put("canScheduleExactAlarms",
                Build.VERSION.SDK_INT < Build.VERSION_CODES.S
                        || (alarms != null && alarms.canScheduleExactAlarms()));
        result.put("sdkInt", Build.VERSION.SDK_INT);
        result.put("nowMs", System.currentTimeMillis());
        call.resolve(result);
    }

    /** Alarm target as a foreground service (see VeloxAlarmScheduler). */
    private static PendingIntent foregroundServicePendingIntent(Context context, int id, Intent intent, int flags) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return PendingIntent.getForegroundService(context, id, intent, flags);
        }
        return PendingIntent.getService(context, id, intent, flags);
    }
}
