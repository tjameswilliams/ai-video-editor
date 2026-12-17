//! The button for a newer version.

use std::time::Duration;

use ave_ai::Protocol;
use serde_json::json;

use super::fake_ai::{Reply, Server};
use super::*;

#[gpui_kit::test]
fn newer_versions_show_in_the_title_bar(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let announced =
        |version: &str| Reply::json(&json!({"version": version, "url": "https://example.com/get"}));
    let server = Server::new(vec![
        announced(env!("CARGO_PKG_VERSION")),
        Reply::error(404, "Gone"),
        announced("99.0.1"),
    ]);
    let feed = server.model(Protocol::Chat).address;
    let look = |cx: &mut VisualTestContext| {
        let feed = feed.clone();
        cx.update(|window, cx| {
            let window_view = test.window.clone();
            window_view.update(cx, |w, cx| w.look_for_updates(feed, window, cx));
        });
        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(10));
            cx.run_until_parked();
        }
        test.has_row("Version 99.0.1 is out", cx)
    };
    assert!(!look(cx), "this very version was offered");
    assert!(!look(cx), "an error was taken for a version");
    assert!(look(cx));
}
