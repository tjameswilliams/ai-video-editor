//! A pretend site, and a pretend model that writes a style guide from it.

mod common;
#[path = "../../ave-ai/tests/common/mod.rs"]
mod fake_ai;

use ave_ai::{Access, Cancel, Protocol};
use ave_connect::pretend::Site;
use ave_tools::{Branded, guide_from_site};
use common::{Setup, has, setup};
use fake_ai::{Reply, Server};
use serde_json::{Value, json};

fn png(color: [u8; 4]) -> Vec<u8> {
    let picture = image::RgbaImage::from_fn(96, 48, |x, _| {
        image::Rgba(if x < 48 { color } else { [0; 4] })
    });
    let mut file = std::io::Cursor::new(vec![]);
    let kind = image::ImageFormat::Png;
    picture.write_to(&mut file, kind).unwrap();
    file.into_inner()
}

/// The site of a brand, with a logo in the page and one in a file.
fn site() -> Site {
    let site = Site::default();
    let about = "We lend boats to people who have never been at sea. ".repeat(6);
    let page = format!(
        r##"<html><head><title>Harbor | Boats</title><link rel="stylesheet" href="/look.css">
        <link rel="apple-touch-icon" href="/gone.png"></head><body><header><a href="/">
        <svg class="logo" viewBox="0 0 20 10"><rect width="9" height="9" fill="#0a2540"/></svg></a></header>
        <h1>Every boat has a story</h1><p>{about}</p><a class="btn" href="/about">About us</a>
        <footer><img src="/white.png" alt="Harbor logo"></footer></body></html>"##
    );
    site.put("/", 200, "text/html", page);
    let css =
        "@import 'base.css'; h1 { color: var(--brand) } .btn { background: #ff5a1f; color: #fff }";
    site.put("/look.css", 200, "text/css", css);
    let base = ":root { --brand: #0a2540 } body { font-family: Inter; background: #fdfbf7 }";
    site.put("/base.css", 200, "text/css", base);
    site.put("/white.png", 200, "image/png", png([255; 4]));
    let more =
        format!("<html><body><h1 style='color:#123456'>About</h1><p>{about}</p></body></html>");
    site.put("/about", 200, "text/html", more);
    site
}

/// The id of a picture, from what a model was told.
fn id_of(words: &str, part: &str) -> String {
    let line = words.lines().find(|l| l.contains(part));
    let line = line.unwrap_or_else(|| panic!("{part:?} is not in\n{words}"));
    line.trim_start_matches("- ")
        .split(':')
        .next()
        .unwrap()
        .into()
}

#[test]
fn sites_are_looked_at() {
    let (mut s, site) = (setup(), site());
    let address = json!({"address": site.address});
    let seen = s.try_to("read_site_look", address).unwrap();
    for part in [
        "Name: Harbor | Boats",
        "- #0a2540: --brand",
        "- #fdfbf7: the page",
        "- #ff5a1f: 1 button",
        "Main heading: font Inter, color #0a2540",
        "About us: ",
        "never been at sea",
        "from the top of the page, 2048 x 1024, without a background, dark, so only for light",
        "from the bottom of the page, 96 x 48, without a background, light, so only for dark",
    ] {
        has(&seen.text, part);
    }
    assert!(!seen.text.contains("icon for phones"), "it cannot be read");
    assert_eq!(seen.pictures.len(), 2);

    s.run(
        "write_style_guide",
        json!({"name": "Harbor", "rules": "Navy."}),
    );
    let logo = id_of(&seen.text, "from the top");
    let wish = json!({"guide": "harbor", "address": site.address, "picture": logo,
        "role": "primary-logo", "label": "for light backgrounds"});
    let line = s.run("add_site_picture", wish.clone());
    has(
        &line,
        "\"Harbor primary logo\", primary-logo, for light backgrounds, 2048 x 1024",
    );
    has(
        &s.run("read_style_guide", json!({"guide": "Harbor"})),
        "Harbor primary logo",
    );
    let mut other = wish;
    other["picture"] = json!("abc");
    has(&s.fails("add_site_picture", other), "no picture \"abc\"");
    let gone = json!({"address": format!("{}/nowhere", site.address)});
    has(&s.fails("read_site_look", gone), "nothing at this address");
}

fn write(s: &Setup, server: &Server, address: &str) -> (Result<Branded, String>, Vec<String>) {
    let model = Access {
        model: server.model(Protocol::Chat),
        key: String::new(),
    };
    let mut heard = vec![];
    let mut tell = |what| heard.push(what);
    let cancel = Cancel::default();
    let made = guide_from_site(address, &s.here, &model, None, &cancel, &mut tell);
    (made, heard)
}

fn save(rules: &str, pictures: Value) -> Reply {
    let wish = json!({"name": "Harbor", "description": "Boats for everyone",
        "rules": rules, "pictures": pictures});
    Reply::chat("", &[("save_style_guide", wish)])
}

#[test]
fn a_guide_is_written_from_a_site() {
    let (mut s, site) = (setup(), site());
    s.run(
        "write_style_guide",
        json!({"name": "harbor", "rules": "An old one."}),
    );
    let seen = s.run("read_site_look", json!({"address": site.address}));
    let logo = json!([{"id": id_of(&seen, "from the top"), "role": "primary-logo",
        "label": "for light backgrounds"}]);

    let rules = "## Colors\nText is #0A2540 on #fdfbf7, and #123456 for what matters. ".repeat(6);
    let about = format!("{}/about", site.address);
    let server = Server::new(vec![
        Reply::chat("", &[("read_site_look", json!({"address": about}))]),
        save("Too short", json!([])),
        save(&rules, json!([{"id": "nothing", "role": "icon"}])),
        save(&format!("{rules} Also #ff00ff."), logo.clone()),
        Reply::chat("I think that is all.", &[]),
        save(&rules, logo),
        Reply::chat("This is not asked for any more.", &[]),
    ]);
    let (made, heard) = write(&s, &server, &site.address);
    let made = made.unwrap();
    assert_eq!(made.name, "Harbor 2", "the other one stays as it is");
    assert_eq!(server.count(), 6, "it ends when the guide is there");
    let steps = [
        "Reading the website",
        "Thinking",
        &format!("Reading {about}"),
        "Saving the style guide",
    ];
    assert_eq!(heard, steps);
    // It sees the pictures, and what is wrong with its work.
    assert_eq!(
        server
            .body(0)
            .to_string()
            .matches("data:image/jpeg")
            .count(),
        2
    );
    for (i, part) in [
        (1, "#123456"),
        (2, "the whole rules"),
        (3, "There is no picture"),
        (4, "not on the site: #ff00ff"),
        (5, "not saved yet"),
    ] {
        has(&server.body(i).to_string(), part);
    }
    let guide = s.run("read_style_guide", json!({"guide": "Harbor 2"}));
    for part in [
        "Boats for everyone",
        "#123456",
        "Written from http",
        "Harbor primary logo",
    ] {
        has(&guide, part);
    }
}

#[test]
fn nothing_is_left_behind_when_it_fails() {
    let (mut s, site) = (setup(), site());
    let server = Server::new(vec![Reply::error(400, "broken")]);
    let (made, _) = write(&s, &server, &site.address);
    assert!(made.is_err());
    let (made, _) = write(&s, &server, "not an address");
    assert!(made.is_err());
    has(&s.run("read_style_guide", json!({})), "no style guides");
}
