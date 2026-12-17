//! Keeps background work arriving while the window animates.
//!
//! The toolkit runs its tasks on macOS's main dispatch queue. On macOS 26 the
//! run loop sometimes misses that queue's wake-up while a display link is
//! active, and then nothing on it runs until the animation stops: an import
//! finishing during playback could wait for many seconds. Running the queue
//! once per drawn frame puts an upper limit on that.

/// Runs what is waiting as soon as the frame being drawn is done. Call this from
/// the main thread while drawing.
#[cfg(target_os = "macos")]
pub fn run_after_frame() {
    use std::ffi::c_void;
    use std::ptr;

    use block2::RcBlock;
    use objc2_core_foundation::{CFRunLoop, kCFRunLoopCommonModes};

    unsafe extern "C" {
        /// What the run loop itself calls when the wake-up arrives. It is not in
        /// the public headers. It does nothing when the queue is already running.
        fn _dispatch_main_queue_callback_4CF(message: *mut c_void);
    }

    let Some(run_loop) = CFRunLoop::main() else {
        return;
    };
    // Not right now: tasks may need the window that is being drawn.
    let run = RcBlock::new(|| {
        // SAFETY: the main run loop runs this on the main thread, as the queue
        // requires, and the message is never read.
        unsafe { _dispatch_main_queue_callback_4CF(ptr::null_mut()) }
    });
    // SAFETY: the mode is a constant string, and the run loop keeps a copy of
    // the block.
    unsafe { run_loop.perform_block(kCFRunLoopCommonModes.map(AsRef::as_ref), Some(&run)) };
}

#[cfg(not(target_os = "macos"))]
pub fn run_after_frame() {}
