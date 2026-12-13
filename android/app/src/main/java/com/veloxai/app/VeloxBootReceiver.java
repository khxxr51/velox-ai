package com.veloxai.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

/**
 * Re-arms every saved alarm after reboot/quick-boot, then restarts the
 * keep-alive foreground service if any future alarm remains.
 *
 * Handles BOOT_COMPLETED, LOCKED_BOOT_COMPLETED (direct boot), and the
 * QUICKBOOT_POWERON variants used by HTC/Samsung/Xiaomi-family OEMs.
 * Safe to receive before the device is unlocked via directBootAware.
 */
public class VeloxBootReceiver extends BroadcastReceiver {

    private static final String TAG = "VeloxBootReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        Log.i(TAG, "boot/quickboot received action=" + action);
        try {
            VeloxAlarmStore.clearExpired(context);
            int rearmed = VeloxAlarmScheduler.rearmAllSavedAlarms(context);
            Log.i(TAG, "re-armed " + rearmed + " saved alarm(s) after boot");
        } catch (Exception e) {
            Log.w(TAG, "boot re-arm failed", e);
        }
        try {
            if (VeloxAlarmStore.hasFutureAlarm(context)) {
                Intent serviceIntent = new Intent(context, VeloxKeepAliveService.class);
                serviceIntent.setAction(VeloxKeepAliveService.ACTION_START);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(serviceIntent);
                } else {
                    context.startService(serviceIntent);
                }
            }
        } catch (Exception e) {
            // Background FGS start restrictions vary by Android version/OEM;
            // the re-armed alarms themselves still fire on schedule.
            Log.w(TAG, "keep-alive restart after boot failed", e);
        }
    }
}
