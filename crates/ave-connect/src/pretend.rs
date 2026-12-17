//! A server that acts like ComfyUI, but always makes the same files. For tests.

mod site;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

pub use site::{Pages, Site};

pub struct Server {
    pub address: String,
    state: Arc<Mutex<State>>,
}

#[derive(Default)]
pub struct State {
    /// Names and contents of what every run makes.
    pub makes: Vec<(String, Vec<u8>)>,
    /// How long a run takes.
    pub takes: Duration,
    /// Runs of others that go first. They never end.
    pub others: usize,
    /// The status and answer to every new run, if it is refused.
    pub refuses: Option<(u16, Value)>,
    /// Why every run fails.
    pub fails: Option<String>,
    /// What nodes there are.
    pub nodes: Value,
    pub models: Vec<String>,
    /// Bytes of memory of its graphics card.
    pub memory: u64,
    /// How many runs fail as there is too little memory, before one works.
    pub too_large: usize,

    /// What it was asked to run.
    pub runs: Vec<Value>,
    /// Names and contents of the files it was given.
    pub uploads: Vec<(String, Vec<u8>)>,
    /// Paths and bodies of requests to stop something.
    pub stops: Vec<(String, Value)>,
    started: Vec<Instant>,
}

impl Server {
    pub fn new(makes: &[(&str, &[u8])]) -> Self {
        Self::at("127.0.0.1:0", makes)
    }

    pub fn at(address: &str, makes: &[(&str, &[u8])]) -> Self {
        let listener = TcpListener::bind(address).unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let makes = makes.iter().map(|(n, b)| (n.to_string(), b.to_vec()));
        let state = State {
            makes: makes.collect(),
            nodes: json!({}),
            ..State::default()
        };
        let state = Arc::new(Mutex::new(state));
        let shared = state.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let state = shared.clone();
                thread::spawn(move || _ = serve(stream, &state));
            }
        });
        Self { address, state }
    }

    /// What it knows, to look at or to change.
    pub fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn serve(mut stream: TcpStream, state: &Mutex<State>) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let path = line.split(' ').nth(1).unwrap_or_default().to_string();
    let mut headers = String::new();
    while reader.read_line(&mut headers)? > 2 {}
    let headers = headers.to_lowercase();
    let mut body = vec![];
    if let Some(length) = headers.split("content-length: ").nth(1) {
        let length = length.lines().next().and_then(|l| l.trim().parse().ok());
        body = vec![0; length.unwrap_or(0)];
        reader.read_exact(&mut body)?;
    } else if headers.contains("chunked") {
        loop {
            let mut size = String::new();
            reader.read_line(&mut size)?;
            let size = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
            let mut chunk = vec![0; size + 2];
            reader.read_exact(&mut chunk)?;
            if size == 0 {
                break;
            }
            body.extend(&chunk[..size]);
        }
    }
    let mut state = state.lock().unwrap_or_else(PoisonError::into_inner);
    let (status, answer) = state.answer(&path, &body);
    drop(state);
    let length = answer.len();
    let head =
        format!("HTTP/1.1 {status} X\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(&answer)
}

impl State {
    fn answer(&mut self, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
        let json = || serde_json::from_slice::<Value>(body).unwrap_or_default();
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let parts: Vec<&str> = path.trim_matches('/').split('/').collect();
        let answer = match parts[..] {
            ["system_stats"] => json!({
                "system": {"comfyui_version": "0.9.0"},
                "devices": [{"vram_total": self.memory}],
            }),
            ["object_info"] => self.nodes.clone(),
            ["models"] => json!(["checkpoints", "loras"]),
            ["models", _] => json!(self.models),
            ["upload", "image"] => {
                let (name, file) = part(body);
                self.uploads.push((name.clone(), file));
                json!({"name": name, "subfolder": "", "type": "input"})
            }
            ["prompt"] => {
                if let Some((status, why)) = &self.refuses {
                    return (*status, why.to_string().into_bytes());
                }
                self.runs.push(json()["prompt"].clone());
                self.started.push(Instant::now());
                json!({"prompt_id": format!("run{}", self.runs.len() - 1)})
            }
            ["history", id] => match self.run(id) {
                Some(true) => json!({id: self.result()}),
                _ => json!({}),
            },
            ["queue"] if !body.is_empty() => {
                self.stops.push((path.into(), json()));
                json!({})
            }
            ["queue"] => {
                let mut all: Vec<Value> = (0..self.others)
                    .map(|n| json!([n, format!("other{n}")]))
                    .collect();
                let runs =
                    (0..self.runs.len()).filter(|n| self.run(&format!("run{n}")) == Some(false));
                all.extend(runs.map(|n| json!([n, format!("run{n}")])));
                let waiting = all.split_off(all.len().min(1));
                json!({"queue_running": all, "queue_pending": waiting})
            }
            ["interrupt" | "free"] => {
                self.stops.push((path.into(), json()));
                json!({})
            }
            ["view"] => {
                let is_asked = |name: &str| query.contains(&format!("filename={name}&"));
                let file = self.makes.iter().find(|(name, _)| is_asked(name));
                return file.map_or((404, vec![]), |(_, file)| (200, file.clone()));
            }
            _ => return (404, b"404: Not Found".to_vec()),
        };
        (200, answer.to_string().into_bytes())
    }

    /// Whether a run is done. Nothing if there is no such run.
    fn run(&self, id: &str) -> Option<bool> {
        let number: usize = id.strip_prefix("run")?.parse().ok()?;
        let started = self.started.get(number)?;
        Some(self.others == 0 && started.elapsed() >= self.takes)
    }

    fn result(&mut self) -> Value {
        let too_large = (self.too_large > 0).then(|| "CUDA out of memory. Tried to".into());
        self.too_large = self.too_large.saturating_sub(1);
        if let Some(why) = &too_large.or(self.fails.clone()) {
            let error = json!({"node_id": "3", "node_type": "KSampler", "exception_message": why});
            return json!({
                "outputs": {},
                "status": {"status_str": "error", "completed": false, "messages": [["execution_start", {}], ["execution_error", error]]}
            });
        }
        let files = self.makes.iter();
        let files =
            files.map(|(name, _)| json!({"filename": name, "subfolder": "", "type": "output"}));
        json!({
            "outputs": {"9": {"images": files.collect::<Vec<_>>()}},
            "status": {"status_str": "success", "completed": true, "messages": []}
        })
    }
}

/// The name and contents of the file in a form.
fn part(body: &[u8]) -> (String, Vec<u8>) {
    let find = |what: &[u8], from: usize| {
        let found = body[from..].windows(what.len()).position(|w| w == what);
        found.map(|at| from + at)
    };
    let start = find(b"\r\n\r\n", 0).map_or(body.len(), |at| at + 4);
    let head = String::from_utf8_lossy(&body[..start]).into_owned();
    let boundary = head.lines().next().unwrap_or_default();
    let end = find(format!("\r\n{boundary}").as_bytes(), start).unwrap_or(body.len());
    let name = head.split("filename=\"").nth(1);
    let name = name.and_then(|n| n.split('"').next()).unwrap_or_default();
    (name.into(), body[start..end].to_vec())
}
