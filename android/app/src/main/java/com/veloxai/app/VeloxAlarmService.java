package com.veloxai.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;

import androidx.core.app.NotificationCompat;

/**
 * One-shot foreground-service alarm target.
 *
 * On several OEM builds (notably Infinix XOS) an alarm delivered via
 * PendingIntent.getBroadcast cannot start a fresh process after the task was
 * swiped away, so the notification only appears when the app is reopened.
 * AlarmManager.setAlarmClock with PendingIntent.getForegroundService is
 * exempt from that restriction: the system starts this service, we post the
 * full alert as the foreground notification within the 5-second window, play
 * the default ringtone, then stop ourselves while detaching the notification
 * so the alert stays visible.
 */
public class VeloxAlarmService extends Service {

    private static final String TAG = "VeloxAlarmService";

    public static final String ACTION_FIRE = "com.veloxai.app.ALARM_FIRE_SERVICE";
    public static final String EXTRA_ID = VeloxAlarmReceiver.EXTRA_ID;
    public static final String EXTRA_TITLE = VeloxAlarmReceiver.EXTRA_TITLE;
    public static final String EXTRA_BODY = VeloxAlarmReceiver.EXTRA_BODY;

    private PowerManager.WakeLock wakeLock;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        int id = 1;
        String title = "Velox AI";
        String body = "";
        if (intent != null) {
            id = intent.getIntExtra(EXTRA_ID, 1);
            String t = intent.getStringExtra(EXTRA_TITLE);
            if (t != null && !t.isEmpty()) title = t;
            String b = intent.getStringExtra(EXTRA_BODY);
            if (b != null) body = b;
        }
        Log.i(TAG, "onStartCommand FIRED id=" + id + " now=" + System.currentTimeMillis()
                + " title=" + title);
        // One-shot: the saved record is spent once the alarm fires.
        VeloxAlarmStore.remove(this, id);

        // Must be called within ~5s of startForegroundService, before anything
        // else, or Android kills the process with ForegroundServiceDidNotStartInTime.
        Notification notification = buildNotification(id, title, body);
        startForegroundWithType(id, notification);

        playDefaultNotificationSound();
        acquireWakeLock();

        // Detach (do not remove) the notification, then stop: the alert stays
        // posted in the shade while the service process goes away.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_DETACH);
        } else {
            stopForeground(true);
        }
        stopSelf(startId);
        return START_NOT_STICKY;
    }

    private void startForegroundWithType(int id, Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(id, notification);
            }
        } catch (Exception e) {
            // Fallback: the plain two-arg overload works on every API level.
            try {
                startForeground(id, notification);
            } catch (Exception fallbackError) {
                Log.e(TAG, "startForeground failed for id=" + id, fallbackError);
            }
        }
    }

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                    "veloxai:alarm-service");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(10_000L);
        } catch (Exception ignored) {
            // Best-effort; the foreground notification above is the real alert.
        }
    }

    private void playDefaultNotificationSound() {
        try {
            Uri soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            if (soundUri == null) soundUri = Settings.System.DEFAULT_NOTIFICATION_URI;
            if (soundUri == null) {
                Log.w(TAG, "no default notification sound URI");
                return;
            }
            Ringtone ringtone = RingtoneManager.getRingtone(this, soundUri);
            if (ringtone == null) {
                Log.w(TAG, "RingtoneManager returned null ringtone");
                return;
            }
            if (!ringtone.isPlaying()) {
                ringtone.play();
                Log.i(TAG, "ringtone playing uri=" + soundUri);
            }
        } catch (Exception e) {
            Log.w(TAG, "ringtone playback failed", e);
        }
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (manager.getNotificationChannel(VeloxAlarmReceiver.CHANNEL_ID) != null) return;

        NotificationChannel channel = new NotificationChannel(
                VeloxAlarmReceiver.CHANNEL_ID, "تنبيهات المهام", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("إشعارات اكتمال المهام المجدولة وفشلها");
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        channel.enableVibration(true);
        channel.enableLights(true);
        channel.setLightColor(Color.parseColor("#10B981"));
        channel.setSound(
                Settings.System.DEFAULT_NOTIFICATION_URI,
                new AudioAttributes.Builder()
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .build());
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification(int id, String title, String body) {
        ensureChannel();

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, id, openIntent, flags);
        PendingIntent fullScreenIntent = PendingIntent.getActivity(this, id + 1, openIntent, flags);

        int smallIcon = getResources().getIdentifier(
                "ic_stat_velox", "drawable", getPackageName());
        if (smallIcon == 0) {
            smallIcon = getApplicationInfo().icon;
        }

        return new NotificationCompat.Builder(this, VeloxAlarmReceiver.CHANNEL_ID)
                .setSmallIcon(smallIcon)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setDefaults(Notification.DEFAULT_SOUND
                        | Notification.DEFAULT_VIBRATE
                        | Notification.DEFAULT_LIGHTS)
                .setAutoCancel(true)
                .setOngoing(false)
                .setContentIntent(contentIntent)
                .setFullScreenIntent(fullScreenIntent, true)
                .build();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
        }
        super.onDestroy();
    }
}
