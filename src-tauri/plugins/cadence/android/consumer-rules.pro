# Tauri discovers @Command methods on plugin classes through reflection, and R8 would
# otherwise strip or rename them in release builds (unlike app.tauri.* plugins, our classes
# live outside the wry keep rules).
-keep class app.cadence.player.mobile.** { *; }
-keepclassmembers class app.cadence.player.mobile.** { *; }
-keepattributes *Annotation*
