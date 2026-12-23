// The Android side of the app: push, device state, network and launcher shortcuts. All of it is in
// the Kotlin plugin; `plugin:device|<command>` from the web app goes straight to DevicePlugin,
// since no Rust command has those names.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("device")
        .setup(|_app, api| {
            #[cfg(target_os = "android")]
            api.register_android_plugin("com.johnbillion.confidence.device", "DevicePlugin")?;
            #[cfg(not(target_os = "android"))]
            let _ = api;
            Ok(())
        })
        .build()
}
