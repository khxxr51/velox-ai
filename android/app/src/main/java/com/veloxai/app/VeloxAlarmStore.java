package com.veloxai.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Iterator;
import java.util.Map;

/**
 * Persistent record of every armed one-shot alarm (id -&gt; atMs/title/body).
 *
 * AlarmManager alarms do not survive a reboot, and several OEM builds drop
 * them when the task is swiped away. Keeping the intent payloads here lets
 * VeloxAlarmScheduler.rearmAllSavedAlarms() re-create every still-future
 * alarm identically after BOOT_COMPLETED / QUICKBOOT_POWERON and after
 * VeloxKeepAliveService.onTaskRemoved.
 */
public final class VeloxAlarmStore {

    private static final String PREFS_NAME = "velox_alarms";
    private static final String KEY_PREFIX = "alarm_";

    private VeloxAlarmStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static void save(Context context, int id, long atMs, String title, String body) {
        if (context == null) return;
        try {
            JSONObject json = new JSONObject();
            json.put("id", id);
            json.put("atMs", atMs);
            json.put("title", title == null ? "" : title);
            json.put("body", body == null ? "" : body);
            prefs(context).edit().putString(KEY_PREFIX + id, json.toString()).apply();
        } catch (JSONException ignored) {
            // A malformed payload must never break scheduling.
        }
    }

    public static void remove(Context context, int id) {
        if (context == null) return;
        prefs(context).edit().remove(KEY_PREFIX + id).apply();
    }

    public static boolean hasFutureAlarm(Context context) {
        if (context == null) return false;
        long now = System.currentTimeMillis();
        Map<String, ?> all = prefs(context).getAll();
        for (Map.Entry<String, ?> entry : all.entrySet()) {
            if (!entry.getKey().startsWith(KEY_PREFIX)) continue;
            Alarm alarm = parse(String.valueOf(entry.getValue()));
            if (alarm != null && alarm.atMs > now) return true;
        }
        return false;
    }

    /** All saved alarms (including past ones; the caller re-arms only future ones). */
    public static java.util.List<Alarm> loadAll(Context context) {
        java.util.List<Alarm> result = new java.util.ArrayList<>();
        if (context == null) return result;
        Map<String, ?> all = prefs(context).getAll();
        for (Map.Entry<String, ?> entry : all.entrySet()) {
            if (!entry.getKey().startsWith(KEY_PREFIX)) continue;
            Alarm alarm = parse(String.valueOf(entry.getValue()));
            if (alarm != null) result.add(alarm);
        }
        return result;
    }

    public static void clearExpired(Context context) {
        if (context == null) return;
        long now = System.currentTimeMillis();
        SharedPreferences.Editor editor = prefs(context).edit();
        Iterator<Map.Entry<String, ?>> it = prefs(context).getAll().entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, ?> entry = it.next();
            if (!entry.getKey().startsWith(KEY_PREFIX)) continue;
            Alarm alarm = parse(String.valueOf(entry.getValue()));
            if (alarm == null || alarm.atMs <= now) {
                editor.remove(entry.getKey());
            }
        }
        editor.apply();
    }

    private static Alarm parse(String raw) {
        try {
            JSONObject json = new JSONObject(raw);
            Alarm alarm = new Alarm();
            alarm.id = json.optInt("id", -1);
            alarm.atMs = json.optLong("atMs", 0L);
            alarm.title = json.optString("title", "");
            alarm.body = json.optString("body", "");
            if (alarm.id < 0 || alarm.atMs <= 0) return null;
            return alarm;
        } catch (JSONException ignored) {
            return null;
        }
    }

    public static final class Alarm {
        public int id;
        public long atMs;
        public String title = "";
        public String body = "";
    }
}
