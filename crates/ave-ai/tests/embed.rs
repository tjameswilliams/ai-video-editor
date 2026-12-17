//! Asks a pretend service what texts mean.

mod common;

use ave_ai::{Cancel, Error, Protocol, embed};
use common::{Reply, Server};
use serde_json::json;

#[test]
fn directions_come_back_in_order() {
    let answer = json!({"data": [
        {"index": 1, "embedding": [0, 2.0]},
        {"index": 0, "embedding": [3.0, 4.0]},
    ]});
    let server = Server::new(vec![Reply::json(&answer)]);
    let model = server.model(Protocol::Auto);
    let cancel = Cancel::default();
    let all = embed(&model, "secret", &["a dog", "a car"], &cancel).unwrap();
    assert_eq!(all, [vec![0.6, 0.8], vec![0.0, 1.0]]);
    let asked = &server.asked.lock().unwrap()[0];
    assert_eq!(asked.path, "/v1/embeddings");
    assert!(asked.headers.contains("authorization: bearer secret"));
    assert_eq!(
        asked.body,
        json!({"model": "test-model", "input": ["a dog", "a car"]})
    );
}

#[test]
fn half_an_answer_is_none() {
    let answers = [
        json!({"data": [{"index": 0, "embedding": [1.0]}]}),
        json!({"data": [{"embedding": [1.0]}, {"embedding": [1.0, 2.0]}]}),
        json!({"data": [{"embedding": [1.0]}, {"embedding": [0.0]}]}),
        json!({"data": [{"index": 0, "embedding": [1.0]}, {"index": 9, "embedding": [1.0]}]}),
    ];
    let server = Server::new(answers.iter().map(Reply::json).collect());
    let model = server.model(Protocol::Auto);
    for _ in answers {
        let answer = embed(&model, "", &["a", "b"], &Cancel::default());
        assert!(matches!(answer, Err(Error::Broken(_))), "{answer:?}");
    }
}
