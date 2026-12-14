package com.veloxai.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

/**
 * Fires a heads-up/lock-screen notification when a VeloxAlarmPlugin alarm goes off.
 *
 * Runs in the app process as a manifest BroadcastReceiver, so it works after the
 * WebView/bridge is destroyed (swipe-away) and while the device is locked. It only
 * builds and posts a notification; all scheduling lives in VeloxAlarmPlugin.
 */
public class VeloxAlarmReceiver extends BroadcastReceiver {

    public static final String ACTION_FIRE = "com.veloxai.app.ALARM_FIRE";
    public static final String EXTRA_ID = "id";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";
    public static final String CHANNEL_ID = "velox_alarm_sound_v3";

    private static final String CHANNEL_NAME = "تنبيهات المهام";
    private static final String CHANNEL_DESC = "إشعارات اكتمال المهام المجدولة وفشلها";

    private static final String TAG = "VeloxAlarmReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        int id = intent.getIntExtra(EXTRA_ID, 1);
        String title = intent.getStringExtra(EXTRA_TITLE);
        if (title == null || title.isEmpty()) title = "Velox AI";
        String body = intent.getStringExtra(EXTRA_BODY);
        if (body == null) body = "";
        // Immediate background proof: Logcat line + audible ringtone, so a
        // fired alarm is observable even if the notification is suppressed.
        Log.i(TAG, "onReceive FIRED id=" + id + " now=" + System.currentTimeMillis()
                + " title=" + title + " foregroundIntent="
                + ((intent.getFlags() & Intent.FLAG_RECEIVER_FOREGROUND) != 0));
        playDefaultNotificationSound(context);

        // Wake the screen briefly so the heads-up is visible on the lock screen.
        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(
                        PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                        "veloxai:alarm");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(10_000L);
            }
        } catch (Exception ignored) {
            // Wake lock is best-effort; the notification below still posts.
        }

        try {
            ensureChannel(context);
            Notification notification = buildNotification(context, id, title, body);
            NotificationManager manager =
                    (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.notify(id, notification);
                Log.i(TAG, "notify posted id=" + id);
            } else {
                Log.w(TAG, "NotificationManager unavailable for id=" + id);
            }
        } finally {
            if (wakeLock != null && wakeLock.isHeld()) {
                try { wakeLock.release(); } catch (Exception ignored) {}
            }
        }
    }

    private static void playDefaultNotificationSound(Context context) {
        try {
            Uri soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (soundUri == null) soundUri = Settings.System.DEFAULT_ALARM_ALERT_URI;
            if (soundUri == null) {
                soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                if (soundUri == null) soundUri = Settings.System.DEFAULT_NOTIFICATION_URI;
            }
            if (soundUri == null) {
                Log.w(TAG, "no alarm sound URI");
                return;
            }
            Ringtone ringtone = RingtoneManager.getRingtone(context, soundUri);
            if (ringtone == null) {
                Log.w(TAG, "RingtoneManager returned null ringtone");
                return;
            }
            ringtone.setAudioAttributes(
                    new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ALARM)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build());
            if (!ringtone.isPlaying()) {
                ringtone.play();
                Log.i(TAG, "alarm ringtone playing uri=" + soundUri);
            }
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                try {
                    if (ringtone.isPlaying()) ringtone.stop();
                } catch (Exception ignored) {}
            }, 3000);
        } catch (Exception e) {
            Log.w(TAG, "alarm ringtone playback failed", e);
        }
    }

    private static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return;

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(CHANNEL_DESC);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        channel.enableVibration(true);
        channel.enableLights(true);
        channel.setLightColor(Color.parseColor("#10B981"));
        Uri alarmSoundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (alarmSoundUri == null) alarmSoundUri = Settings.System.DEFAULT_ALARM_ALERT_URI;
        channel.setSound(
                alarmSoundUri,
                new AudioAttributes.Builder()
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .build());
        manager.createNotificationChannel(channel);
        // Note: Android never updates an existing channel's sound/importance/
        // vibration after first creation. The v3 id guarantees a clean channel.
    }

    private static Notification buildNotification(Context context, int id, String title, String body) {
        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent =
                PendingIntent.getActivity(context, id, openIntent, flags);
        // Full-screen intent: lets the alert take over the lock screen on devices
        // that honor it, instead of hiding behind the keyguard.
        PendingIntent fullScreenIntent =
                PendingIntent.getActivity(context, id + 1, openIntent, flags);

        int smallIcon = context.getResources().getIdentifier(
                "ic_stat_velox", "drawable", context.getPackageName());
        if (smallIcon == 0) {
            smallIcon = context.getApplicationInfo().icon;
        }

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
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
                .setContentIntent(contentIntent)
                .setFullScreenIntent(fullScreenIntent, true);
        return builder.build();
    }

    /** Permission check kept here so the plugin and receiver share one definition. */
    static boolean canPostNotifications(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                    context, android.Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }
}
