//! Pictures from a pretend Google.

mod common;

use std::io::Cursor;
use std::sync::Arc;

use ave_ai::{Cancel, Keys, MemoryKeys};
use ave_connect::pretend::Site;
use ave_tools::{Health, PAINTING, Painting, Service, Setup as Services};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use common::{Setup, has, setup};
use serde_json::{Value, json};

const INTERACTIONS: &str = "/v1beta/interactions";

fn ready() -> (Setup, Site) {
    let mut s = setup();
    let site = Site::default();
    let painting = Painting {
        has_key: true,
        address: Some(site.address.clone()),
        ..Painting::default()
    };
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(PAINTING, &painting).unwrap();
    drop(library);
    let keys = MemoryKeys::default();
    keys.set(PAINTING, "secret").unwrap();
    s.tools.keys = Arc::new(keys);
    paints(&site);
    (s, site)
}

fn paints(site: &Site) {
    let mut png = Cursor::new(vec![]);
    let picture = image::RgbImage::from_pixel(32, 18, image::Rgb([20, 250, 20]));
    picture.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let data = STANDARD.encode(png.into_inner());
    let picture = json!({"type": "image", "mime_type": "image/png", "data": data});
    let answer = json!({"status": "completed", "steps": [
        {"type": "model_output", "content": [picture]},
    ]});
    site.put(INTERACTIONS, 200, "application/json", answer.to_string());
}

fn asked(site: &Site, index: usize) -> Value {
    serde_json::from_slice(&site.state().posted[index]).unwrap()
}

#[test]
fn pictures_are_made_and_changed() {
    let (mut s, site) = ready();
    let told = s.run(
        "make_picture",
        json!({"prompt": "A green fox in the snow."}),
    );
    has(&told, "\"A green fox in the snow\": picture, 32 x 18");
    let sent = asked(&site, 0);
    assert_eq!(sent["input"][0]["text"], "A green fox in the snow.");
    assert_eq!(sent["model"], "gemini-nano-banana-3");
    assert_eq!(sent["store"], false);
    let format = json!({"type": "image", "aspect_ratio": "16:9", "image_size": "2K"});
    assert_eq!(sent["response_format"], format);
    let headers = site.state().asked[0].1.clone();
    has(&headers, "x-goog-api-key: secret");
    assert!(!site.state().asked[0].0.contains("secret"));

    // Changing pictures keeps their shape, and remembers what they are from.
    let wish = json!({
        "prompt": "Make the first picture blue", "pictures": ["logo.png", "talk.mp4@2"],
        "transparent": true, "name": "Blue logo",
    });
    s.run("make_picture", wish);
    let sent = asked(&site, 1);
    assert_eq!(sent["input"].as_array().unwrap().len(), 3);
    assert_eq!(sent["input"][1]["mime_type"], "image/jpeg");
    assert_eq!(sent["response_format"]["background"], "transparent");
    assert_eq!(sent["response_format"].get("aspect_ratio"), None);

    // Made again, it takes the place of the old one on the timeline.
    let graphic = json!({"graphic": "image.basic", "start": 0, "settings": {"src": "Blue logo"}});
    s.run("add_graphic", graphic);
    let inputs = json!({"prompt": "Make the first picture red", "size": "4K"});
    let told = s.run(
        "generate_again",
        json!({"of": "Blue logo", "inputs": inputs}),
    );
    has(&told, "Blue logo 2");
    has(&told, "It took the place of the old one");
    let sent = asked(&site, 2);
    assert_eq!(sent["input"][0]["text"], "Make the first picture red");
    assert_eq!(sent["input"].as_array().unwrap().len(), 3);
    assert_eq!(sent["response_format"]["image_size"], "4K");
    assert_eq!(sent["response_format"]["background"], "transparent");
    let wrong = json!({"of": "Blue logo", "inputs": {"seed": 3}});
    has(&s.fails("generate_again", wrong), "There is no input seed");
}

#[test]
fn what_google_says_is_told() {
    let (mut s, site) = ready();
    let wish = json!({"prompt": "A fox"});
    let wrong = json!({"prompt": "A fox", "shape": "2:1"});
    has(&s.fails("make_picture", wrong), "2:1");
    let error = json!({"error": {"code": 400, "message": "API key not valid"}});
    site.put(INTERACTIONS, 400, "application/json", error.to_string());
    has(&s.fails("make_picture", wish.clone()), "API key not valid");

    let check = |s: &Setup| {
        let setup = Services::read(&s.here.library.lock().unwrap()).unwrap();
        setup.check(Service::Painting, &*s.tools.keys, &Cancel::default())
    };
    assert_eq!(check(&s).health, Health::Broken);
    let model = "/v1beta/models/gemini-nano-banana-3";
    site.put(model, 200, "application/json", "{}");
    let found = check(&s);
    assert_eq!(found.health, Health::Ready, "{}", found.words);

    s.tools.keys = Arc::new(MemoryKeys::default());
    has(&s.fails("make_picture", wish), "Pictures by Google...");
    assert_eq!(check(&s).health, Health::Missing);
}
