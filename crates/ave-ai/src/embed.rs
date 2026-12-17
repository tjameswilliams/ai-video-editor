//! Having a service turn texts into numbers that tell what they are about.

use std::time::Duration;

use serde_json::{Value, json};
use tokio::time::sleep;

use crate::ask::{
    Cancel, Error, RETRIES, client, is_busy, message_in, run, unreachable, wait_before_retry,
    with_bearer,
};
use crate::settings::Model;

const SILENCE: Duration = Duration::from_secs(120);

/// Asks a service that works like `embeddings` of OpenAI for the meaning of each
/// text, as a direction of length 1: the closer two texts are in meaning, the
/// larger the product of theirs. Send at most about 100 at once, none empty.
pub fn embed(
    model: &Model,
    key: &str,
    texts: &[&str],
    cancel: &Cancel,
) -> Result<Vec<Vec<f32>>, Error> {
    run(cancel, async {
        let client = client(SILENCE).map_err(|e| unreachable(model, e))?;
        let address = model.address_of("embeddings");
        let question = json!({"model": model.model, "input": texts});
        let mut retries = 0;
        loop {
            let post = client.post(&address).json(&question);
            let response = with_bearer(post, key).send().await;
            let response = response.map_err(|e| unreachable(model, e))?;
            let status = response.status();
            let wait = wait_before_retry(&response, retries);
            let text = response.text().await.map_err(|e| unreachable(model, e))?;
            if status.is_success() {
                let answer = serde_json::from_str(&text).ok();
                let read = answer.as_ref().and_then(|a| read(a, texts.len()));
                return read.ok_or_else(|| Error::Broken("it does not fit the question".into()));
            }
            match wait.filter(|_| is_busy(status) && retries < RETRIES) {
                Some(wait) => sleep(wait).await,
                None => {
                    return Err(Error::Failed {
                        status: status.as_u16(),
                        message: message_in(&text),
                    });
                }
            }
            retries += 1;
        }
    })
}

/// One direction for each text. Nothing if any is missing.
fn read(answer: &Value, count: usize) -> Option<Vec<Vec<f32>>> {
    let mut all = vec![vec![]; count];
    for (i, item) in answer["data"].as_array()?.iter().enumerate() {
        let index = item["index"].as_u64().map_or(i, |index| index as usize);
        let numbers = item["embedding"].as_array()?.iter();
        let numbers: Option<Vec<f64>> = numbers.map(Value::as_f64).collect();
        *all.get_mut(index)? = direction(&numbers?)?;
    }
    let size = all.first().map_or(0, Vec::len);
    all.iter()
        .all(|one| one.len() == size && size > 0)
        .then_some(all)
}

fn direction(numbers: &[f64]) -> Option<Vec<f32>> {
    let length = numbers.iter().map(|n| n * n).sum::<f64>().sqrt();
    let is_real = length.is_finite() && length > 0.0;
    is_real.then(|| numbers.iter().map(|n| (n / length) as f32).collect())
}
