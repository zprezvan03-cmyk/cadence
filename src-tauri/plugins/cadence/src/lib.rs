//! Cadence mobile bridge plugin (Android).
//!
//! The Rust half only registers the Kotlin plugin class; every command is implemented in
//! `android/src/main/java/app/cadence/player/mobile/CadenceMobilePlugin.kt` and reached from the
//! renderer as `invoke("plugin:cadence|<command>")` (Tauri routes unhandled mobile plugin
//! commands straight to Kotlin).

use serde::de::DeserializeOwned;
use tauri::{
    plugin::{Builder, PluginApi, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "app.cadence.player.mobile";

/// Loads the Kotlin plugin class on Android; a no-op everywhere else so the crate stays
/// buildable standalone.
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &tauri::AppHandle<R>,
    api: PluginApi<R, C>,
) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    api.register_android_plugin(PLUGIN_IDENTIFIER, "CadenceMobilePlugin")?;
    Ok(())
}

/// Plugin registration entry point used by `src-tauri/src/lib.rs` on Android.
pub fn builder<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("cadence")
        .setup(|app, api| {
            init(app, api)?;
            Ok(())
        })
        .build()
}
