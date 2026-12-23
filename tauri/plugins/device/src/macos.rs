// The Mac: notifications through UNUserNotificationCenter that open their session when clicked,
// launch at login through SMAppService, System Settings, the Tailscale app, the Dock menu and the
// menu bar.

use std::cell::RefCell;
use std::ptr::NonNull;
use std::sync::{mpsc, OnceLock};
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool, NSObject, NSObjectProtocol, ProtocolObject, Sel};
use objc2::{define_class, msg_send, sel, AnyThread, ClassType, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSApplication, NSControlStateValueOn, NSEvent, NSMenu, NSMenuItem, NSSharingServicePicker, NSWorkspace};
use objc2_foundation::{NSArray, NSBundle, NSError, NSPoint, NSRect, NSRectEdge, NSSize, NSString, NSURL};
use objc2_service_management::{SMAppService, SMAppServiceStatus};
use objc2_user_notifications::{
    UNAlertStyle, UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse, UNNotificationSettings,
    UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::desktop::{ContextItem, MenuAnchor, Shortcut};

/// Opens a `confidence://` link in the web app and brings the window back. Set once at setup.
static OPEN_LINK: OnceLock<Box<dyn Fn(String) + Send + Sync>> = OnceLock::new();

fn open_link(link: String) {
    if let Some(open) = OPEN_LINK.get() {
        open(link);
    }
}

fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// UNUserNotificationCenter throws outside an app bundle, as in a plain `cargo run`.
fn bundled() -> bool {
    NSBundle::mainBundle().bundleIdentifier().is_some()
}

pub fn setup<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let handle = app.clone();
    let _ = OPEN_LINK.set(Box::new(move |link| {
        let _ = handle.emit("open-urls", vec![link]);
        show_main(&handle);
    }));

    if bundled() {
        let delegate: Retained<NotificationDelegate> = unsafe { msg_send![NotificationDelegate::class(), new] };
        UNUserNotificationCenter::currentNotificationCenter().setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The centre holds its delegate weakly, and this one lives as long as the app.
        let _ = Retained::into_raw(delegate);
    }

    menu_bar(app)?;
    let mtm = MainThreadMarker::new().expect("plugin setup runs on the main thread");
    install_dock_menu(mtm);
    Ok(())
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "ConfidenceNotificationDelegate"]
    struct NotificationDelegate;

    unsafe impl NSObjectProtocol for NotificationDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for NotificationDelegate {
        // Show it even while the app is in front: the server only sends one when the session
        // isn't the one on screen.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            handler.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::Sound,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            handler: &block2::DynBlock<dyn Fn()>,
        ) {
            // The request's identifier is the session's link.
            open_link(response.notification().request().identifier().to_string());
            handler.call(());
        }
    }
);

// The blocks aren't Send, so they're made and handed over here, outside the async functions.
fn ask_notification_settings() -> mpsc::Receiver<(bool, &'static str)> {
    let (tx, rx) = mpsc::channel();
    if bundled() {
        let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            let s = unsafe { settings.as_ref() };
            let status = s.authorizationStatus();
            let enabled = status == UNAuthorizationStatus::Authorized || status == UNAuthorizationStatus::Provisional;
            let style = match s.alertStyle() {
                UNAlertStyle::Alert => "alerts",
                UNAlertStyle::Banner => "banners",
                _ => "none",
            };
            let _ = tx.send((enabled, style));
        });
        UNUserNotificationCenter::currentNotificationCenter().getNotificationSettingsWithCompletionHandler(&block);
    }
    rx
}

fn ask_permission() -> mpsc::Receiver<bool> {
    let (tx, rx) = mpsc::channel();
    let block = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
        let _ = tx.send(granted.as_bool());
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &block);
    rx
}

pub async fn state() -> Value {
    let rx = ask_notification_settings();
    let (enabled, style) = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(5)).unwrap_or((false, "none")))
        .await
        .unwrap_or((false, "none"));
    json!({
        "notifications.enabled": enabled,
        "notifications.alertStyle": if enabled { style } else { "none" },
        "app.launchAtLogin": unsafe { SMAppService::mainAppService().status() } == SMAppServiceStatus::Enabled,
    })
}

pub async fn request_notifications() -> bool {
    if !bundled() {
        return false;
    }
    let rx = ask_permission();
    // The first time, this waits for the user to answer the system's prompt.
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(300)).unwrap_or(false))
        .await
        .unwrap_or(false)
}

pub fn notify(title: &str, body: &str, link: &str) {
    if !bundled() {
        return;
    }
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(title));
    content.setBody(&NSString::from_str(body));
    content.setSound(Some(&UNNotificationSound::defaultSound()));
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(link), &content, None);
    UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(&request, None);
}

/// Registers or unregisters the app as a login item. Fails quietly (an unsigned build can't): the
/// setting shows what is in force.
pub fn set_launch_at_login(on: bool) {
    unsafe {
        let service = SMAppService::mainAppService();
        let enabled = service.status() == SMAppServiceStatus::Enabled;
        if on && !enabled {
            let _ = service.registerAndReturnError();
        } else if !on && enabled {
            let _ = service.unregisterAndReturnError();
        }
    }
}

pub fn open_url(url: &str) {
    if let Some(url) = NSURL::URLWithString(&NSString::from_str(url)) {
        NSWorkspace::sharedWorkspace().openURL(&url);
    }
}

/// The System Settings pane for a setting's `systemScreen`.
pub fn open_screen(screen: &str) {
    match screen {
        "loginItemsSettings" => unsafe { SMAppService::openSystemSettingsLoginItems() },
        _ => {
            let id = NSBundle::mainBundle().bundleIdentifier().map(|s| s.to_string()).unwrap_or_else(|| "com.johnbillion.confidence".into());
            open_url(&format!("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={id}"));
        }
    }
}

/// Opens the Tailscale app (the standalone or the App Store one), or its download page.
pub fn open_tailscale() {
    let workspace = NSWorkspace::sharedWorkspace();
    for id in ["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"] {
        if let Some(url) = workspace.URLForApplicationWithBundleIdentifier(&NSString::from_str(id)) {
            workspace.openURL(&url);
            return;
        }
    }
    open_url("https://tailscale.com/download/mac");
}

/// App, File, Edit, View and Window menus. New Session and Settings go to the web app as
/// `device://menu`; the Edit menu is what makes Cmd-C and Cmd-V work in the web view.
fn menu_bar<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let sep = || PredefinedMenuItem::separator(app);
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?;
    let new_session = MenuItem::with_id(app, "newSession", "New Session", true, Some("CmdOrCtrl+N"))?;
    let app_menu = Submenu::with_items(
        app,
        "Confidence",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &sep()?,
            &settings,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let file = Submenu::with_items(app, "File", true, &[&new_session, &sep()?, &PredefinedMenuItem::close_window(app, None)?])?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(app, "View", true, &[&PredefinedMenuItem::fullscreen(app, None)?])?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, None)?],
    )?;
    app.set_menu(Menu::with_items(app, &[&app_menu, &file, &edit, &view, &window])?)?;
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if id == "newSession" || id == "settings" {
            show_main(app);
            let _ = app.emit("device://menu", id);
        }
    });
    Ok(())
}

thread_local! {
    static DOCK_MENU: RefCell<Option<Retained<NSMenu>>> = const { RefCell::new(None) };
    static DOCK_TARGET: RefCell<Option<Retained<DockTarget>>> = const { RefCell::new(None) };
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ConfidenceDockTarget"]
    struct DockTarget;

    unsafe impl NSObjectProtocol for DockTarget {}

    impl DockTarget {
        #[unsafe(method(open:))]
        fn open(&self, sender: &NSMenuItem) {
            NSApplication::sharedApplication(self.mtm()).activate();
            if let Some(link) = sender.representedObject().and_then(|o| o.downcast::<NSString>().ok()) {
                open_link(link.to_string());
            }
        }
    }
);

thread_local! {
    static CHOSEN: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ConfidenceContextMenuTarget"]
    struct ContextMenuTarget;

    unsafe impl NSObjectProtocol for ContextMenuTarget {}

    impl ContextMenuTarget {
        #[unsafe(method(choose:))]
        fn choose(&self, sender: &NSMenuItem) {
            CHOSEN.with(|c| c.set(usize::try_from(sender.tag()).ok()));
        }
    }
);

/// Pops up a menu and waits until it closes. Runs on the main thread.
pub fn context_menu(items: &[ContextItem], anchor: Option<&MenuAnchor>) -> Option<usize> {
    let mtm = MainThreadMarker::new()?;
    let target: Retained<ContextMenuTarget> = unsafe { msg_send![ContextMenuTarget::alloc(mtm), init] };
    let menu = NSMenu::new(mtm);
    menu.setAutoenablesItems(false);
    for (i, entry) in items.iter().enumerate() {
        let Some(title) = &entry.title else {
            menu.addItem(&NSMenuItem::separatorItem(mtm));
            continue;
        };
        if entry.header {
            menu.addItem(&NSMenuItem::sectionHeaderWithTitle(&NSString::from_str(title), mtm));
            continue;
        }
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm), &NSString::from_str(title), Some(sel!(choose:)), &NSString::new())
        };
        unsafe { item.setTarget(Some(&target)) };
        item.setTag(i as isize);
        item.setEnabled(entry.enabled);
        if entry.checked {
            item.setState(NSControlStateValueOn);
        }
        menu.addItem(&item);
    }
    CHOSEN.with(|c| c.set(None));
    // The menu runs its own event loop, so this returns once it closes, after any action has run.
    match anchor.and_then(|a| Some((a, NSApplication::sharedApplication(mtm).keyWindow()?.contentView()?))) {
        Some((a, view)) => {
            let height = view.frame().size.height;
            let menu_height = menu.size().height;
            // Page y grows downwards; the menu's top-left corner goes at the point.
            let y = match (view.isFlipped(), a.up) {
                (true, false) => a.bottom,
                (true, true) => a.top - menu_height,
                (false, false) => height - a.bottom,
                (false, true) => height - a.top + menu_height,
            };
            menu.popUpMenuPositioningItem_atLocation_inView(None, NSPoint::new(a.x, y), Some(&view));
        }
        None => {
            menu.popUpMenuPositioningItem_atLocation_inView(None, NSEvent::mouseLocation(), None);
        }
    }
    CHOSEN.with(|c| c.take())
}

/// Shows the share sheet for a URL under the anchor, or above it when there's no room.
pub fn share(url: &str, anchor: &MenuAnchor) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let Some(view) = NSApplication::sharedApplication(mtm).keyWindow().and_then(|w| w.contentView()) else { return };
    let Some(url) = NSURL::URLWithString(&NSString::from_str(url)) else { return };
    let items: Retained<NSArray> = NSArray::from_retained_slice(&[url.into_super().into_super()]);
    let picker = unsafe { NSSharingServicePicker::initWithItems(NSSharingServicePicker::alloc(), &items) };
    let height = anchor.bottom - anchor.top;
    let (y, edge) = if view.isFlipped() {
        (anchor.top, NSRectEdge::MaxY)
    } else {
        (view.frame().size.height - anchor.bottom, NSRectEdge::MinY)
    };
    let rect = NSRect::new(NSPoint::new(anchor.x, y), NSSize::new(1.0, height));
    picker.showRelativeToRect_ofView_preferredEdge(rect, &view, edge);
}

/// AppKit asks the app delegate for the Dock menu. Tauri's delegate (tao's) doesn't answer, so the
/// method is added to its class.
unsafe extern "C-unwind" fn dock_menu(_this: &AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> *mut NSMenu {
    DOCK_MENU.with(|m| m.borrow().as_ref().map_or(std::ptr::null_mut(), |m| Retained::as_ptr(m) as *mut NSMenu))
}

fn install_dock_menu(mtm: MainThreadMarker) {
    let Some(delegate) = NSApplication::sharedApplication(mtm).delegate() else { return };
    let object: &AnyObject = unsafe { &*(Retained::as_ptr(&delegate) as *const AnyObject) };
    let class: *const AnyClass = object.class();
    unsafe {
        let imp: objc2::runtime::Imp = std::mem::transmute(
            dock_menu as unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> *mut NSMenu,
        );
        objc2::ffi::class_addMethod(class as *mut AnyClass, sel!(applicationDockMenu:), imp, c"@@:@".as_ptr());
    }
    DOCK_TARGET.with(|t| *t.borrow_mut() = Some(unsafe { msg_send![DockTarget::alloc(mtm), init] }));
    set_dock_menu(Vec::new());
}

/// New Session, then the sessions waiting for you or working.
pub fn set_dock_menu(items: Vec<Shortcut>) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let menu = NSMenu::new(mtm);
    let add = |title: &str, link: &str| {
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm), &NSString::from_str(title), Some(sel!(open:)), &NSString::new())
        };
        DOCK_TARGET.with(|t| unsafe { item.setTarget(t.borrow().as_deref().map(|t| t.as_ref())) });
        unsafe { item.setRepresentedObject(Some(&NSString::from_str(link))) };
        menu.addItem(&item);
    };
    add("New Session", "confidence://new");
    if !items.is_empty() {
        menu.addItem(&NSMenuItem::separatorItem(mtm));
    }
    for s in items.iter().take(8) {
        add(&format!("{}{}", if s.waiting { "Waiting: " } else { "Working: " }, s.title), &s.link);
    }
    DOCK_MENU.with(|m| *m.borrow_mut() = Some(menu));
}
