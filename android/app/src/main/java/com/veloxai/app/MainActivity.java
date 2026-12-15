package com.veloxai.app;

import android.os.Bundle;
import android.view.View;
import androidx.activity.EdgeToEdge;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Local plugins must be registered before the bridge starts.
        registerPlugin(VeloxKeystorePlugin.class);
        registerPlugin(VeloxAlarmPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // Edge-to-edge alone lets the WebView slide under the clock/battery on
        // some OEMs (Infinix/XOS) where ident reports 0 top inset. Pad the root
        // by the real system-bar + cutout insets instead (pixel-exact per device);
        // the bottom keeps the larger of nav-bar vs IME so the composer rides
        // above the keyboard without being clipped.
        View root = getWindow().getDecorView().findViewById(android.R.id.content);
        if (root != null) {
            ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
                Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
                Insets cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout());
                Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
                int top = Math.max(bars.top, cutout.top);
                int bottom = Math.max(bars.bottom, ime.bottom);
                if (cutout.top > 0) bottom = Math.max(bottom, cutout.bottom);
                view.setPadding(view.getPaddingLeft(), top, view.getPaddingRight(), bottom);
                return insets;
            });
            ViewCompat.requestApplyInsets(root);
        }
    }
}
