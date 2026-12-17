//! Checks services that are there, and ones that are not.

#[path = "../../ave-ai/tests/common/mod.rs"]
mod fake_ai;

mod common;

use ave_ai::{Cancel, Keys, MemoryKeys, Protocol};
use ave_connect::pretend;
use ave_store::Library;
use ave_tools::{
    COMFY, ComfySettings, Health, LISTENING, Listening, MEANING, MODELS, Meaning, Service, Setup,
    TRACKING, Tracking, WEB, Web,
};
use common::{has, setup};
use fake_ai::{Reply, Server};
use serde_json::json;

const NOWHERE: &str = "http://127.0.0.1:1";

fn check(library: &Library, service: Service, keys: &dyn Keys) -> (Health, String) {
    let setup = Setup::read(library).unwrap();
    let found = setup.check(service, keys, &Cancel::default());
    (found.health, found.words)
}

#[test]
fn a_new_library_needs_everything() {
    let folder = tempfile::tempdir().unwrap();
    let library = Library::open(folder.path()).unwrap();
    for service in [Service::Ai, Service::Listening, Service::Meaning] {
        let (health, words) = check(&library, service, &MemoryKeys::default());
        assert_eq!(health, Health::Missing, "{words}");
    }
}

#[test]
fn services_are_asked_with_the_key_of_the_ai() {
    let folder = tempfile::tempdir().unwrap();
    let mut library = Library::open(folder.path()).unwrap();
    let list = json!({"data": [{"id": "hears"}, {"id": "knows:latest"}]});
    let server = Server::new(vec![
        Reply::json(&list),
        Reply::json(&list),
        Reply::error(404, "No such page"),
        Reply::error(401, "Who are you"),
        Reply::chat("yes", &[]),
    ]);
    let address = server.model(Protocol::Chat).address;
    let keys = MemoryKeys::default();
    let mut models = ave_ai::Settings::default();
    let id = models.connect("Mine", &address, "tiny", true);
    keys.set(&id, "secret").unwrap();
    library.set_setting(MODELS, &models).unwrap();
    let mut listening = Listening {
        address: address.clone(),
        model: "hears".into(),
        ..Listening::default()
    };
    library.set_setting(LISTENING, &listening).unwrap();
    let meaning = Meaning {
        address,
        model: "knows".into(),
        has_key: false,
    };
    library.set_setting(MEANING, &meaning).unwrap();

    let found = check(&library, Service::Listening, &keys);
    assert_eq!(
        found,
        (Health::Ready, "127.0.0.1 answers, and has hears".into())
    );
    assert!(
        server.asked.lock().unwrap()[0]
            .headers
            .contains("bearer secret")
    );
    assert_eq!(check(&library, Service::Meaning, &keys).0, Health::Ready);
    // Without a list it may still work.
    let found = check(&library, Service::Meaning, &keys);
    has(&found.1, "does not tell whether it has knows");
    assert_eq!(found.0, Health::Ready);
    let found = check(&library, Service::Meaning, &keys);
    assert_eq!(found.0, Health::Broken);
    has(&found.1, "did not accept the API key");
    let found = check(&library, Service::Ai, &keys);
    assert_eq!(found, (Health::Ready, "tiny answers at 127.0.0.1".into()));

    listening.model = "other".into();
    library.set_setting(LISTENING, &listening).unwrap();
    let server = Server::new(vec![Reply::json(&list)]);
    listening.address = server.model(Protocol::Chat).address;
    library.set_setting(LISTENING, &listening).unwrap();
    let found = check(&library, Service::Listening, &keys);
    assert_eq!(found.0, Health::Broken);
    has(&found.1, "has no model other");
}

#[test]
fn the_ai_hears_what_to_set_up_and_where() {
    let mut setup = setup();
    let server = pretend::Server::new(&[]);
    {
        let mut library = setup.here.library.lock().unwrap();
        let comfy = |address: &str| ComfySettings {
            address: address.into(),
        };
        library.set_setting(COMFY, &comfy(&server.address)).unwrap();
        let listening = Listening {
            address: NOWHERE.into(),
            ..Listening::default()
        };
        library.set_setting(LISTENING, &listening).unwrap();
        // Not the one that may be on this computer.
        let web = Web {
            downloader: Some("/nowhere/yt-dlp".into()),
            ..Web::default()
        };
        library.set_setting(WEB, &web).unwrap();
        let tracking = Tracking {
            python: "/nowhere/python".into(),
            ..Tracking::default()
        };
        library.set_setting(TRACKING, &tracking).unwrap();
    }
    let told = setup.run("check_setup", json!({}));
    let lines: Vec<_> = told.lines().collect();
    assert_eq!(lines.len(), 6, "{told}");
    has(lines[0], "Transcription: does not work. Nothing answers at");
    has(lines[0], "AI Video Editor > Transcription...");
    has(
        lines[1],
        "Search by meaning: not set up. It needs an API key",
    );
    has(lines[2], "ComfyUI: not set up.");
    has(lines[2], "no workflow was added yet");
    has(
        lines[3],
        "Pictures by Google: not set up. It needs an API key",
    );
    has(lines[4], "Web: not set up. DuckDuckGo searches");
    has(lines[4], "AI Video Editor > Web...");
    has(lines[5], "Following objects: does not work.");
}
