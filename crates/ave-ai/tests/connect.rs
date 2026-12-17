//! Asks a pretend service what it has.

mod common;

use ave_ai::{Cancel, Error, Protocol, models, try_out};
use common::{Reply, Server};
use serde_json::json;

#[test]
fn services_tell_what_they_have() {
    let list = json!({"data": [{"id": "old", "created": 1}, {"id": "new", "created": 2}]});
    let refusal = Reply::error(401, "Wrong key");
    let server = Server::new(vec![Reply::json(&list), Reply::json(&list), refusal]);
    let cancel = Cancel::default();
    let found = models(&server.model(Protocol::Auto), "secret", &cancel).unwrap();
    let names: Vec<_> = found.iter().map(|o| o.name.as_str()).collect();
    assert_eq!(names, ["new", "old"]);
    models(&server.model(Protocol::Anthropic), "secret", &cancel).unwrap();
    {
        let asked = server.asked.lock().unwrap();
        assert_eq!(asked[0].path, "/v1/models");
        assert!(asked[0].headers.contains("authorization: bearer secret"));
        assert_eq!(asked[1].path, "/v1/models?limit=1000");
        assert!(asked[1].headers.contains("x-api-key: secret"));
    }
    let refused = models(&server.model(Protocol::Auto), "", &cancel);
    let Err(Error::Failed { status, message }) = refused else {
        panic!("{refused:?}");
    };
    assert_eq!((status, message.as_str()), (401, "Wrong key"));
}

#[test]
fn a_page_is_not_a_list_of_models() {
    let page = Reply {
        body: "<html>".into(),
        ..Reply::json(&json!(null))
    };
    let server = Server::new(vec![page]);
    let found = models(&server.model(Protocol::Auto), "", &Cancel::default());
    assert!(matches!(found, Err(Error::Broken(_))), "{found:?}");
}

#[test]
fn a_short_question_shows_whether_a_model_answers() {
    let server = Server::new(vec![Reply::chat("yes", &[]), Reply::error(404, "No x")]);
    let model = server.model(Protocol::Chat);
    assert_eq!(try_out(&model, "", &Cancel::default()), Ok(()));
    assert!(try_out(&model, "", &Cancel::default()).is_err());
}
