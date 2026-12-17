//! Keeps the computer working during long jobs.

/// While this exists, macOS neither sleeps when nobody is at the keyboard nor
/// slows the app down when its window is covered.
#[cfg(target_os = "macos")]
pub struct Awake(
    objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_foundation::NSObjectProtocol>>,
);

#[cfg(target_os = "macos")]
impl Awake {
    pub fn new(reason: &str) -> Self {
        use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
        Self(
            NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                NSActivityOptions::UserInitiated,
                &NSString::from_str(reason),
            ),
        )
    }
}

#[cfg(target_os = "macos")]
impl Drop for Awake {
    fn drop(&mut self) {
        let info = objc2_foundation::NSProcessInfo::processInfo();
        // SAFETY: this is the token `beginActivity` gave, and it is ended once.
        unsafe { info.endActivity(&self.0) };
    }
}

#[cfg(not(target_os = "macos"))]
pub struct Awake;

#[cfg(not(target_os = "macos"))]
impl Awake {
    pub fn new(_: &str) -> Self {
        Self
    }
}
