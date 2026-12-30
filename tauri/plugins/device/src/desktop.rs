// The device commands on the desktop. The Mac gets notifications, login items, the Dock menu and
// the menu bar from macos.rs. Linux, used for development, gets the network checks and no-ops.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::ToSocketAddrs;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime};

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkState {
    has_network: bool,
    has_vpn: bool,
}

/// A Dock menu entry, as the web app sends them for Android's launcher shortcuts.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct Shortcut {
    pub title: String,
    pub waiting: bool,
    pub link: String,
}

pub fn setup<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    // There's no change callback for interfaces without more native code, and a poll is cheap.
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut last = network_state();
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let now = network_state();
            if now != last {
                last = now;
                let _ = handle.emit("device://network", now);
            }
        }
    });
    #[cfg(target_os = "macos")]
    crate::macos::setup(app)?;
    Ok(())
}

/// Whether there's a network, and whether this computer is on the tailnet: an interface has a
/// Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48).
fn network_state() -> NetworkState {
    let (mut has_network, mut has_vpn) = (false, false);
    unsafe {
        let mut addrs: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut addrs) != 0 {
            // Unknown, so don't stop the app from trying.
            return NetworkState { has_network: true, has_vpn: true };
        }
        let mut p = addrs;
        while !p.is_null() {
            let a = &*p;
            p = a.ifa_next;
            let flags = a.ifa_flags as u32;
            if a.ifa_addr.is_null() || flags & libc::IFF_UP as u32 == 0 || flags & libc::IFF_LOOPBACK as u32 != 0 {
                continue;
            }
            match (*a.ifa_addr).sa_family as i32 {
                libc::AF_INET => {
                    let sin = &*(a.ifa_addr as *const libc::sockaddr_in);
                    let ip = u32::from_be(sin.sin_addr.s_addr);
                    if ip & 0xFFC0_0000 == 0x6440_0000 {
                        has_vpn = true;
                    } else if ip & 0xFFFF_0000 != 0xA9FE_0000 {
                        has_network = true;
                    }
                }
                libc::AF_INET6 => {
                    let sin6 = &*(a.ifa_addr as *const libc::sockaddr_in6);
                    let b = sin6.sin6_addr.s6_addr;
                    if b[..6] == [0xFD, 0x7A, 0x11, 0x5C, 0xA1, 0xE0] {
                        has_vpn = true;
                    } else if b[0] & 0xE0 == 0x20 {
                        has_network = true;
                    }
                }
                _ => {}
            }
        }
        libc::freeifaddrs(addrs);
    }
    NetworkState { has_network, has_vpn }
}

#[tauri::command]
pub fn network() -> NetworkState {
    network_state()
}

/// Whether a server's MagicDNS name resolves, which needs Tailscale's DNS.
#[tauri::command]
pub async fn resolve(host: String) -> Value {
    let resolves = tauri::async_runtime::spawn_blocking(move || {
        (host.as_str(), 443).to_socket_addrs().map(|mut a| a.next().is_some()).unwrap_or(false)
    })
    .await
    .unwrap_or(true);
    json!({ "resolves": resolves })
}

/// What the OS allows, as the `actual` values of this device's settings.
#[tauri::command]
pub async fn state() -> Value {
    #[cfg(target_os = "macos")]
    return crate::macos::state().await;
    #[cfg(not(target_os = "macos"))]
    json!({})
}

#[tauri::command]
pub async fn request_notifications() -> Value {
    #[cfg(target_os = "macos")]
    let granted = crate::macos::request_notifications().await;
    #[cfg(not(target_os = "macos"))]
    let granted = false;
    json!({ "granted": granted })
}

/// Shows a notification that opens `link` when clicked. One per link: a newer one replaces it.
#[tauri::command]
pub fn notify(title: String, body: String, link: String) {
    #[cfg(target_os = "macos")]
    crate::macos::notify(&title, &body, &link);
    #[cfg(not(target_os = "macos"))]
    let _ = (title, body, link);
}

#[tauri::command]
pub fn open_screen(screen: String) {
    #[cfg(target_os = "macos")]
    crate::macos::open_screen(&screen);
    #[cfg(not(target_os = "macos"))]
    let _ = screen;
}

/// Opens a web, mail or VS Code link in the app that handles it.
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let scheme = url.split(':').next().unwrap_or_default().to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https" | "mailto" | "vscode") {
        return Err("Not a web, mail or VS Code link".into());
    }
    #[cfg(target_os = "macos")]
    crate::macos::open_url(&url);
    #[cfg(not(target_os = "macos"))]
    std::process::Command::new("xdg-open").arg(&url).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_tailscale() {
    #[cfg(target_os = "macos")]
    crate::macos::open_tailscale();
}

/// The Dock menu on a Mac: New Session, then these sessions.
#[tauri::command]
pub fn shortcuts<R: Runtime>(app: AppHandle<R>, items: Vec<Shortcut>) -> Value {
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(move || crate::macos::set_dock_menu(items));
    #[cfg(not(target_os = "macos"))]
    let _ = (app, items);
    json!({ "ok": true })
}

/// A menu entry; no title makes a separator.
#[derive(Deserialize)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct ContextItem {
    pub title: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub checked: bool,
    #[serde(default)]
    pub header: bool,
}

fn default_true() -> bool {
    true
}

/// Where a menu opened from a button goes, in the page's CSS pixels: below the button's left
/// edge, or above it when `up`.
#[derive(Deserialize)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct MenuAnchor {
    pub x: f64,
    pub top: f64,
    pub bottom: f64,
    #[serde(default)]
    pub up: bool,
}

/// Shows a native menu, at the anchor or else at the pointer, and answers the index of the item
/// picked, if any. Mac only.
#[tauri::command]
pub async fn context_menu<R: Runtime>(app: AppHandle<R>, items: Vec<ContextItem>, anchor: Option<MenuAnchor>) -> Option<usize> {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(crate::macos::context_menu(&items, anchor.as_ref()));
        })
        .ok()?;
        tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.ok().flatten()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, items, anchor);
        None
    }
}

/// Shows the share sheet for a link, below the anchor. Mac only.
#[tauri::command]
pub fn share<R: Runtime>(app: AppHandle<R>, text: String, anchor: MenuAnchor) {
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(move || crate::macos::share(&text, &anchor));
    #[cfg(not(target_os = "macos"))]
    let _ = (app, text, anchor);
}

#[tauri::command]
pub fn set_launch_at_login(enabled: bool) {
    #[cfg(target_os = "macos")]
    crate::macos::set_launch_at_login(enabled);
    #[cfg(not(target_os = "macos"))]
    let _ = enabled;
}
