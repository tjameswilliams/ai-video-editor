//! Work that must not hold up the window.

use std::thread;

use ave_ai::Cancel;
use gpui_kit::{Context, Task, Window};

/// Something that goes on as long as this is kept.
pub struct Look {
    cancel: Cancel,
    _task: Task<()>,
}

impl Look {
    pub fn new(cancel: Cancel, task: Task<()>) -> Self {
        Self {
            cancel,
            _task: task,
        }
    }
}

impl Drop for Look {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Runs something on another thread, such as asking a service, and tells `O`
/// what came of it.
pub fn away<T: Send + 'static, O: 'static>(
    work: impl FnOnce(&Cancel) -> Result<T, String> + Send + 'static,
    done: impl FnOnce(&mut O, Result<T, String>, &mut Window, &mut Context<O>) + 'static,
    window: &Window,
    cx: &mut Context<O>,
) -> Look {
    let cancel = Cancel::default();
    let (tell, told) = async_channel::bounded(1);
    thread::spawn({
        let cancel = cancel.clone();
        move || _ = tell.try_send(work(&cancel))
    });
    let task = cx.spawn_in(window, async move |this, cx| {
        let ended = told.recv().await;
        // Nothing arrives if the other thread panicked.
        let ended = ended.unwrap_or_else(|_| Err("Something went wrong in the app itself".into()));
        let _ = this.update_in(cx, |this, window, cx| {
            done(this, ended, window, cx);
            cx.notify();
        });
    });
    Look::new(cancel, task)
}
