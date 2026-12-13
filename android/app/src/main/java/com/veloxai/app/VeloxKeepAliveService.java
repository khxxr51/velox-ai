package com.veloxai.app;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;

/**
 * Silent sticky foreground service that keeps scheduled task alarms alive.
 *
 * Shows one IMPORTANCE_MIN, silent notification ("منبه المهام المجدولة نشط")
 * so the process stays foreground-exempt on every OEM build. When the user
 * swipes the app away, onTaskRemoved re-arms every saved alarm and reschedules
 * this service itself via an exact alarm 1s later (fresh-process restart),
 * so neither the service nor the alarms are lost to task-removal cleanup.
 */
public class VeloxKeepAliveService extends Service {

    private static final String TAG = "VeloxKeepAliveService";
    public static final String CHANNEL_ID = "velox_keep_alive_channel";
    public static final String ACTION_START = "com.veloxai.app.KEEP_ALIVE_START";
    private static final int NOTIFICATION_ID = 2000000002;

    private final Handler handler = new Handler(Looper.getMainLooper());

    @Override
    public void onCreate() {
        super.onCreate();
        ensureKeepAliveChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification notification = buildNotification();
        startForegroundWithType(NOTIFICATION_ID, notification);
        Log.i(TAG, "keep-alive foreground started");
        // Sticky: the system recreates the service after killing it (low memory).
        return START_STICKY;
    }

    private void startForegroundWithType(int id, Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(id, notification);
            }
        } catch (Exception e) {
            try {
                startForeground(id, notification);
            } catch (Exception fallbackError) {
                Log.e(TAG, "startForeground failed", fallbackError);
            }
        }
    }

    private void ensureKeepAliveChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return;

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Velox AI — منبه المهام", NotificationManager.IMPORTANCE_MIN);
        channel.setDescription("إشعار صامت يبقي منبهات المهام المجدولة نشطة");
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.enableLights(false);
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        ensureKeepAliveChannel();
        int smallIcon = getResources().getIdentifier(
                "ic_stat_velox", "drawable", getPackageName());
        if (smallIcon == 0) {
            smallIcon = getApplicationInfo().icon;
        }
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(smallIcon)
                .setContentTitle("Velox AI")
                .setContentText("منبه المهام المجدولة نشط")
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setOngoing(true)
                .setShowWhen(false)
                .setSilent(true)
                .build();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        Log.i(TAG, "onTaskRemoved: re-arming saved alarms + rescheduling keep-alive");
        try {
            VeloxAlarmScheduler.rearmAllSavedAlarms(this);
        } catch (Exception e) {
            Log.w(TAG, "onTaskRemoved rearm failed", e);
        }
        // Reschedule ourselves in 1s so a fresh process comes back even though
        // the task removal is about to kill this one (works on stock Android;
        // OEM builds that kill the alarm on removal still honor the boot path).
        scheduleSelfRestart();
        // Delayed re-check: some OEMs clear AlarmManager entries seconds after
        // removal; re-arm once more after 1.5s while this process may linger.
        handler.postDelayed(() -> {
            try {
                VeloxAlarmScheduler.rearmAllSavedAlarms(this);
            } catch (Exception ignored) {
            }
        }, 1500L);
    }

    private void scheduleSelfRestart() {
        try {
            AlarmManager alarms = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (alarms == null) return;
            Intent intent = new Intent(this, VeloxKeepAliveService.class);
            intent.setAction(ACTION_START);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pending = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
                    ? PendingIntent.getForegroundService(this, NOTIFICATION_ID, intent, flags)
                    : PendingIntent.getService(this, NOTIFICATION_ID, intent, flags);
            long triggerAt = System.currentTimeMillis() + 1000L;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !alarms.canScheduleExactAlarms()) {
                alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending);
            } else {
                alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending);
            }
        } catch (Exception e) {
            // Exact alarms denied on some builds; the sticky restart + boot
            // receiver still cover the keep-alive lifecycle.
            Log.w(TAG, "keep-alive self-restart scheduling failed", e);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
