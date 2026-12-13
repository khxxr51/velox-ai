# Velox AI — R8/ProGuard keep rules.
#
# Capacitor instantiates plugins reflectively by class name (registered via
# capacitor.plugins.json / @CapacitorPlugin annotations), so obfuscation must
# never rename plugin classes or their annotated methods. The Capacitor
# library ships its own consumer rules, but the app module's plugin
# (VeloxKeystorePlugin) is ours and needs explicit keeps.
-keep class com.veloxai.app.VeloxKeystorePlugin { *; }
-keep class com.veloxai.app.VeloxAlarmPlugin { *; }
-keep class com.veloxai.app.VeloxAlarmReceiver { public <init>(...); }
-keep class com.veloxai.app.VeloxAlarmService { public <init>(...); }
-keep class com.veloxai.app.VeloxAlarmScheduler { *; }
-keep class com.veloxai.app.VeloxKeepAliveService { public <init>(...); }
-keep class com.veloxai.app.VeloxBootReceiver { public <init>(...); }
-keep class com.veloxai.app.VeloxAlarmStore { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.annotation.PluginMethod <methods>;
}
-keepattributes Signature
-keepattributes RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations
-dontwarn com.getcapacitor.**
