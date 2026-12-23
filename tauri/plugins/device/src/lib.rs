// What a browser tab can't do, for the web app inside the Tauri shell. On Android it is all in the
// Kotlin plugin: `plugin:device|<command>` goes straight to DevicePlugin, since no Rust command is
// registered there. On the desktop the same commands are the Rust functions in desktop.rs.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(desktop)]
mod desktop;
#[cfg(target_os = "macos")]
mod macos;

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("device");
    #[cfg(desktop)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        desktop::state,
        desktop::network,
        desktop::resolve,
        desktop::request_notifications,
        desktop::notify,
        desktop::open_screen,
        desktop::open_tailscale,
        desktop::open_url,
        desktop::share,
        desktop::shortcuts,
        desktop::set_launch_at_login,
        desktop::context_menu,
    ]);
    builder
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                api.register_android_plugin("com.johnbillion.confidence.device", "DevicePlugin")?;
            }
            #[cfg(desktop)]
            {
                let _ = api;
                desktop::setup(app)?;
            }
            Ok(())
        })
        .build()
}
