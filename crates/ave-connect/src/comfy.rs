//! Talks to a ComfyUI server. All of this waits for the answer, so call it
//! from a thread that may be busy for long.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use ave_ai::Cancel;
use reqwest::multipart::{Form, Part};
use reqwest::{RequestBuilder, Response};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::time::sleep;

use crate::graph::Graph;

pub const USUAL_ADDRESS: &str = "http://localhost:8188";

const CONNECTING: Duration = Duration::from_secs(10);
/// A server that loads a large model can be quiet for a while.
const SILENCE: Duration = Duration::from_secs(60);
const SHORT: Duration = Duration::from_secs(5);
const FIRST_LOOK: Duration = Duration::from_millis(100);
const BETWEEN_LOOKS: Duration = Duration::from_secs(2);
/// Looks in a row without an answer before giving up, about two minutes.
const MOST_FAILURES: u32 = 60;
/// Looks in a row in which ComfyUI does not know the work.
const MOST_UNKNOWN: u32 = 5;
/// How long the list of nodes is good for.
const FRESH: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq)]
pub enum Error {
    Cancelled,
    Unreachable(String),
    /// It stopped answering while it was at work.
    Lost(String),
    /// What ComfyUI says is wrong.
    Refused(String),
    File(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => f.write_str("Stopped"),
            Self::Unreachable(address) => {
                write!(f, "Nothing answers at {address}. Is ComfyUI running there?")
            }
            Self::Lost(address) => {
                write!(
                    f,
                    "ComfyUI at {address} stopped answering while it was at work"
                )
            }
            Self::Refused(message) => write!(f, "ComfyUI: {message}"),
            Self::File(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Progress {
    /// So many others go first.
    Waiting(usize),
    Working,
}

/// A file that ComfyUI made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Made {
    pub name: String,
    folder: String,
    place: String,
}

/// Nodes, and when they were read.
type Known = (Instant, Arc<Value>);

#[derive(Clone, Debug, PartialEq)]
pub struct Comfy {
    address: String,
}

impl Comfy {
    /// An empty address is the usual one.
    pub fn new(address: &str) -> Self {
        let address = address.trim().trim_end_matches('/');
        // People paste what they find in the documentation.
        let address = address
            .strip_suffix("/prompt")
            .map_or(address, |a| a.strip_suffix("/api").unwrap_or(a));
        let address = match address {
            "" => USUAL_ADDRESS.into(),
            a if a.contains("://") => a.into(),
            a => format!("http://{a}"),
        };
        Self { address }
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    fn url(&self, path: &str) -> String {
        format!("{}/{path}", self.address)
    }

    /// Runs something until it is done or people stop it.
    fn wait<T>(
        &self,
        cancel: &Cancel,
        work: impl AsyncFnOnce(&reqwest::Client) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECTING)
            .read_timeout(SILENCE)
            .build()
            .map_err(|e| Error::File(e.to_string()))?;
        block_on(async {
            tokio::select! {
                biased;
                () = cancel.cancelled() => Err(Error::Cancelled),
                done = work(&client) => done,
            }
        })?
    }

    async fn send(&self, request: RequestBuilder) -> Result<Response, Error> {
        let response = request.send().await.map_err(|e| {
            // Servers that refuse a file hang up before all of it was sent.
            match e.is_connect() || e.is_timeout() {
                true => Error::Unreachable(self.address.clone()),
                false => Error::Refused(e.without_url().to_string()),
            }
        })?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let text = response.text().await.unwrap_or_default();
        Err(Error::Refused(refusal(status.as_u16(), &text)))
    }

    async fn json(&self, request: RequestBuilder) -> Result<Value, Error> {
        let response = self.send(request).await?;
        let wrong = |_| Error::Refused(format!("{} does not answer like ComfyUI", self.address));
        response.json().await.map_err(wrong)
    }

    /// Checks whether ComfyUI answers. Returns its version, if it tells.
    pub fn check(&self, cancel: &Cancel) -> Result<String, Error> {
        let stats = self.wait(cancel, async |client| {
            self.json(client.get(self.url("system_stats")).timeout(SHORT))
                .await
        })?;
        let version = stats["system"]["comfyui_version"].as_str();
        Ok(version.unwrap_or_default().into())
    }

    /// Gigabytes of memory that its largest graphics card has. 0 if it does not
    /// tell.
    pub fn memory(&self, cancel: &Cancel) -> Result<f64, Error> {
        let stats = self.wait(cancel, async |client| {
            self.json(client.get(self.url("system_stats")).timeout(SHORT))
                .await
        })?;
        let cards = stats["devices"].as_array().into_iter().flatten();
        let bytes = cards.filter_map(|card| card["vram_total"].as_f64());
        Ok(bytes.fold(0.0, f64::max) / f64::from(1 << 30))
    }

    /// Asks it to let go of the models it keeps in memory. If it cannot, the
    /// next run tells.
    pub fn free_memory(&self, cancel: &Cancel) {
        _ = self.wait(cancel, async |client| {
            let body = json!({"unload_models": true, "free_memory": true});
            let request = client.post(self.url("free")).json(&body);
            self.send(request.timeout(SHORT)).await.map(drop)
        });
    }

    /// Hands a file of any kind to ComfyUI. Returns what it is called there.
    pub fn upload(&self, path: &Path, cancel: &Cancel) -> Result<String, Error> {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let failed = |e: std::io::Error| Error::File(format!("{name} could not be read: {e}"));
        let answer = self.wait(cancel, async |client| {
            let file = Part::file(path).await.map_err(failed)?;
            // It takes every kind of file as an image.
            let form = Form::new().part("image", file);
            self.json(client.post(self.url("upload/image")).multipart(form))
                .await
        })?;
        match (answer["name"].as_str(), answer["subfolder"].as_str()) {
            (Some(name), Some(folder)) if !folder.is_empty() => Ok(format!("{folder}/{name}")),
            (Some(name), _) if !name.is_empty() => Ok(name.into()),
            _ => Err(Error::Refused(format!(
                "{name} was not accepted. It may be empty, or of a kind that ComfyUI does not know"
            ))),
        }
    }

    /// Runs a workflow and waits for what it makes. If people stop it, ComfyUI
    /// stops too.
    pub fn run(
        &self,
        graph: &Graph,
        output: Option<&str>,
        cancel: &Cancel,
        progress: &mut dyn FnMut(Progress),
    ) -> Result<Vec<Made>, Error> {
        let mut id = None;
        let done = self.wait(cancel, async |client| {
            let body = json!({"prompt": graph, "client_id": "ai-video-editor"});
            let queued = self
                .json(client.post(self.url("prompt")).json(&body))
                .await?;
            let queued = queued["prompt_id"].as_str();
            let queued = queued.ok_or_else(|| Error::Refused("it did not start".into()))?;
            id = Some(queued.to_string());
            self.follow(client, queued, output, progress).await
        });
        // A run that could not be followed any more is not wanted either.
        if let Some(id) = id
            && matches!(done, Err(Error::Cancelled | Error::Lost(_)))
        {
            let this = self.clone();
            thread::spawn(move || this.stop(&id));
        }
        done
    }

    async fn follow(
        &self,
        client: &reqwest::Client,
        id: &str,
        output: Option<&str>,
        progress: &mut dyn FnMut(Progress),
    ) -> Result<Vec<Made>, Error> {
        let (mut failures, mut unknown) = (0, 0);
        let mut pause = FIRST_LOOK;
        loop {
            sleep(pause).await;
            pause = (pause * 3 / 2).min(BETWEEN_LOOKS);
            let history = client
                .get(self.url(&format!("history/{id}")))
                .timeout(CONNECTING);
            let Ok(history) = self.json(history).await else {
                // An hour of work should survive a moment without network.
                failures += 1;
                if failures >= MOST_FAILURES {
                    return Err(Error::Lost(self.address.clone()));
                }
                continue;
            };
            failures = 0;
            if let Some(run) = history.get(id) {
                let status = &run["status"];
                if status["status_str"] == "error" {
                    return Err(Error::Refused(failure(status)));
                }
                let made = made(&run["outputs"], output);
                if !made.is_empty() {
                    return Ok(made);
                }
                if status["completed"] == true {
                    let nothing = "the workflow ended, but it did not save anything";
                    return Err(Error::Refused(nothing.into()));
                }
                continue;
            }
            let queue = client.get(self.url("queue")).timeout(CONNECTING);
            let Ok(queue) = self.json(queue).await else {
                continue;
            };
            if in_queue(&queue["queue_running"], id).is_some() {
                unknown = 0;
                progress(Progress::Working);
            } else if let Some(before) = in_queue(&queue["queue_pending"], id) {
                unknown = 0;
                let running = queue["queue_running"].as_array().map_or(0, Vec::len);
                progress(Progress::Waiting(before + running));
            } else {
                unknown += 1;
                if unknown >= MOST_UNKNOWN {
                    let gone = "it no longer knows about this. It may have been restarted";
                    return Err(Error::Refused(gone.into()));
                }
            }
        }
    }

    /// Takes work out of the queue, or interrupts it.
    fn stop(&self, id: &str) {
        _ = self.wait(&Cancel::default(), async |client| {
            let queue = client.get(self.url("queue")).timeout(SHORT);
            let queue = self.json(queue).await.unwrap_or_default();
            let is_running = in_queue(&queue["queue_running"], id).is_some();
            let request = if is_running {
                let body = json!({"prompt_id": id});
                client.post(self.url("interrupt")).json(&body)
            } else {
                client
                    .post(self.url("queue"))
                    .json(&json!({"delete": [id]}))
            };
            self.send(request.timeout(SHORT)).await.map(drop)
        });
    }

    /// Saves something that ComfyUI made.
    pub fn download(&self, made: &Made, to: &Path, cancel: &Cancel) -> Result<(), Error> {
        self.wait(cancel, async |client| {
            let failed =
                |e: std::io::Error| Error::File(format!("The result could not be saved: {e}"));
            let query = [
                ("filename", &made.name),
                ("subfolder", &made.folder),
                ("type", &made.place),
            ];
            let address = reqwest::Url::parse_with_params(&self.url("view"), query);
            let address = address.map_err(|_| Error::Unreachable(self.address.clone()))?;
            let mut response = self.send(client.get(address)).await?;
            let mut file = tokio::fs::File::create(to).await.map_err(failed)?;
            let lost = |_| Error::Lost(self.address.clone());
            while let Some(chunk) = response.chunk().await.map_err(lost)? {
                file.write_all(&chunk).await.map_err(failed)?;
            }
            file.flush().await.map_err(failed)
        })
    }

    /// All nodes that are installed, with their inputs, by the names of their
    /// classes.
    pub fn nodes(&self, cancel: &Cancel) -> Result<Arc<Value>, Error> {
        /// By the addresses of servers.
        static KNOWN: LazyLock<Mutex<HashMap<String, Known>>> = LazyLock::new(Mutex::default);
        let known = || KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((when, nodes)) = known().get(&self.address)
            && when.elapsed() < FRESH
        {
            return Ok(nodes.clone());
        }
        let nodes = self.wait(cancel, async |client| {
            self.json(client.get(self.url("object_info"))).await
        })?;
        let nodes = Arc::new(nodes);
        let entry = (Instant::now(), nodes.clone());
        known().insert(self.address.clone(), entry);
        Ok(nodes)
    }

    /// The kinds of models, or the files of one kind.
    pub fn models(&self, kind: &str, cancel: &Cancel) -> Result<Vec<String>, Error> {
        let is_name = |c: char| c.is_alphanumeric() || "_-".contains(c);
        if !kind.chars().all(is_name) {
            return Err(Error::Refused(format!(
                "there are no models of the kind {kind}"
            )));
        }
        let path = match kind {
            "" => "models".into(),
            kind => format!("models/{kind}"),
        };
        let names = self.wait(cancel, async |client| {
            self.json(client.get(self.url(&path)).timeout(SILENCE))
                .await
        })?;
        let names = names.as_array().into_iter().flatten();
        Ok(names
            .filter_map(|n| Some(n.as_str()?.to_string()))
            .collect())
    }
}

pub(crate) fn block_on<T>(work: impl Future<Output = T>) -> Result<T, Error> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| Error::File(e.to_string()))?;
    let done = runtime.block_on(work);
    // Looking up an address cannot be interrupted, and is not worth waiting for.
    runtime.shutdown_background();
    Ok(done)
}

/// The place in a queue, whose entries are lists with the id second.
fn in_queue(queue: &Value, id: &str) -> Option<usize> {
    queue.as_array()?.iter().position(|entry| entry[1] == id)
}

/// What was made: by the node that should, or else by any.
fn made(outputs: &Value, output: Option<&str>) -> Vec<Made> {
    let files = |node: &Value| -> Vec<Made> {
        let kinds = ["videos", "gifs", "images", "audio"];
        let mut files = kinds.iter().filter_map(|kind| node[kind].as_array());
        let files = files.find(|f| !f.is_empty()).into_iter().flatten();
        let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
        files
            .filter(|f| f["filename"].is_string())
            .map(|f| Made {
                name: text(&f["filename"]),
                folder: text(&f["subfolder"]),
                place: f["type"].as_str().unwrap_or("output").into(),
            })
            .collect()
    };
    if let Some(output) = output {
        let made = files(&outputs[output]);
        if !made.is_empty() {
            return made;
        }
    }
    let nodes = outputs.as_object().into_iter().flatten();
    let all: Vec<Vec<Made>> = nodes
        .map(|(_, node)| files(node))
        .filter(|f| !f.is_empty())
        .collect();
    // What is only shown in ComfyUI's window is worth less than what is saved.
    let saved = all.iter().find(|f| f[0].place == "output");
    saved.or(all.first()).cloned().unwrap_or_default()
}

/// Why a run failed, from its long report.
fn failure(status: &Value) -> String {
    let messages = status["messages"].as_array().into_iter().flatten();
    for message in messages {
        let details = &message[1];
        let node = details["node_type"].as_str().unwrap_or("a node");
        match message[0].as_str() {
            Some("execution_error") => {
                let reason = details["exception_message"].as_str().unwrap_or("it failed");
                let id = details["node_id"].as_str().unwrap_or_default();
                return format!("{node} (#{id}): {}", reason.trim());
            }
            Some("execution_interrupted") => return "someone stopped it in ComfyUI".into(),
            _ => {}
        }
    }
    "it failed without saying why".into()
}

/// Why a request was refused, in words.
fn refusal(status: u16, text: &str) -> String {
    let Ok(answer) = serde_json::from_str::<Value>(text) else {
        let text: String = text.trim().chars().take(300).collect();
        return match text.is_empty() || text.starts_with('<') {
            true => format!("error {status}"),
            false => format!("error {status}: {text}"),
        };
    };
    let words = |e: &Value| {
        let parts = [&e["message"], &e["details"]];
        let parts = parts.into_iter().filter_map(Value::as_str);
        let parts: Vec<&str> = parts.filter(|p| !p.is_empty()).collect();
        parts.join(": ")
    };
    let mut lines = vec![];
    let nodes = answer["node_errors"].as_object().into_iter().flatten();
    for (id, node) in nodes {
        let class = node["class_type"].as_str().unwrap_or("node");
        for error in node["errors"].as_array().into_iter().flatten() {
            lines.push(format!("{class} (#{id}): {}", words(error)));
        }
    }
    if lines.is_empty() {
        lines.push(match &answer["error"] {
            Value::String(error) => error.clone(),
            error => words(error),
        });
    }
    let message = lines.join("; ");
    match message.is_empty() {
        true => format!("error {status}"),
        false => message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_cleaned_up() {
        for (given, address) in [
            ("", USUAL_ADDRESS),
            (" http://a:8188/ ", "http://a:8188"),
            ("http://a:8188/prompt", "http://a:8188"),
            ("https://a/comfy/api/prompt/", "https://a/comfy"),
            ("192.168.1.5:8188", "http://192.168.1.5:8188"),
        ] {
            assert_eq!(Comfy::new(given).address(), address);
        }
    }

    #[test]
    fn refusals_name_the_node() {
        let answer = json!({
            "error": {"type": "prompt_outputs_failed_validation", "message": "Prompt outputs failed validation", "details": ""},
            "node_errors": {"4": {"class_type": "LoraLoader", "errors": [{"message": "Value not in list", "details": "lora_name: 'x' not in []"}]}}
        });
        let refused = refusal(400, &answer.to_string());
        assert_eq!(
            refused,
            "LoraLoader (#4): Value not in list: lora_name: 'x' not in []"
        );
        assert_eq!(
            refusal(405, "405: Method Not Allowed"),
            "error 405: 405: Method Not Allowed"
        );
        assert_eq!(refusal(502, "<html>"), "error 502");
    }

    #[test]
    fn the_right_result_is_taken() {
        let file =
            |name: &str, place: &str| json!([{"filename": name, "subfolder": "", "type": place}]);
        let outputs = json!({
            "1": {"images": file("preview.png", "temp")},
            "2": {"images": file("a.png", "output")},
            "3": {"gifs": file("b.mp4", "output"), "text": ["x"]}
        });
        let name = |output| made(&outputs, output)[0].name.clone();
        assert_eq!(name(Some("3")), "b.mp4");
        assert_eq!(name(None), "a.png");
        assert_eq!(name(Some("9")), "a.png");
        assert!(made(&json!({}), None).is_empty());
    }
}
