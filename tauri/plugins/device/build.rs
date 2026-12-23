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
    "shortcuts",
    "colors",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").build();
}
