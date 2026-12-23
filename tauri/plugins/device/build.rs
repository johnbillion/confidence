const COMMANDS: &[&str] = &[
    "token",
    "state",
    "network",
    "resolve",
    "on_screen",
    "ready",
    "request_notifications",
    "open_screen",
    "open_tailscale",
    "open_url",
    "shortcuts",
    "servers",
    "colors",
    "register_listener",
    "remove_listener",
    // Desktop only.
    "notify",
    "set_launch_at_login",
    "context_menu",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").build();
}
