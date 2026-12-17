//! Tells people when there is a newer version of the app.

use std::path::Path;

use ave_connect::{FEED, Update, newer};
use gpui_kit::component::Sizable;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Window};

use crate::away::{Look, away};

#[derive(Default)]
pub struct Updates {
    found: Option<Update>,
    look: Option<Look>,
}

/// Where to look. Only the app that people download looks, and not the one that
/// `cargo run` starts, unless `AVE_UPDATE_FEED` says where.
pub fn feed() -> Option<String> {
    let given = std::env::var("AVE_UPDATE_FEED").ok();
    let is_app = || std::env::current_exe().is_ok_and(|program| is_in_app(&program));
    given.or_else(|| is_app().then(|| FEED.into()))
}

fn is_in_app(program: &Path) -> bool {
    let folder = program.parent();
    folder.is_some_and(|f| f.ends_with("Contents/MacOS"))
}

impl Updates {
    /// Looks once. Without internet nothing is said about it.
    pub fn look(&mut self, feed: String, window: &Window, cx: &mut Context<Self>) {
        let look = away(
            move |cancel| newer(&feed, env!("CARGO_PKG_VERSION"), cancel),
            |this: &mut Self, found, _, _| {
                this.found = found.unwrap_or_default();
                this.look = None;
            },
            window,
            cx,
        );
        self.look = Some(look);
    }
}

impl Render for Updates {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let button = |update: &Update| {
            let page = update.page.clone();
            Button::new("update")
                .small()
                .ghost()
                .label(format!("Version {} is out", update.version))
                .tooltip("Opens the page to download it")
                .on_click(move |_, _, cx| cx.open_url(&page))
        };
        gpui_kit::div().children(self.found.as_ref().map(button))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_app_itself_looks_for_updates() {
        let app = "/Applications/AI Video Editor.app/Contents/MacOS/ave";
        assert!(is_in_app(Path::new(app)));
        assert!(!is_in_app(Path::new("/work/target/release/ave")));
    }
}
