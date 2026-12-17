//! What the menu tells about the app itself.

use std::path::PathBuf;

use gpui_kit::App;

/// The window of the system with the icon, the version and `Credits.html`.
#[cfg(target_os = "macos")]
pub fn show() {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    // SAFETY: menus are handled on the main thread, where the app object lives,
    // and the method takes any sender or none.
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let nobody: *const AnyObject = std::ptr::null();
        let _: () = msg_send![app, orderFrontStandardAboutPanel: nobody];
    }
}

#[cfg(not(target_os = "macos"))]
pub fn show() {}

/// The licenses of what the app is made of. Only the packaged app has them.
pub fn licenses() -> Option<PathBuf> {
    let program = std::env::current_exe().ok()?;
    let file = program.parent()?.parent()?.join("Resources/Licenses.txt");
    file.is_file().then_some(file)
}

pub fn show_licenses(cx: &mut App) {
    if let Some(file) = licenses() {
        cx.open_with_system(&file);
    }
}
