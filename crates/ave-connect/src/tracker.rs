//! Follows objects through videos with SAM 2, which runs in people's own Python.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{MAIN_SEPARATOR_STR, Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use ave_ai::Cancel;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::programs::{SEARCH_PATH, on_path};

const SCRIPT: &str = include_str!("tracker.py");
/// Quick, as it only looks whether they are there.
const CHECK: &str = "import sys; from importlib.util import find_spec; \
    sys.exit(0 if all(find_spec(m) for m in ('numpy', 'torch', 'transformers', 'PIL')) else 3)";

/// The model that is used unless people chose another. It is downloaded by the
/// library itself when it is first used.
pub const TRACKING_MODEL: &str = "facebook/sam2.1-hiera-large";
/// How to get what is missing.
pub const TRACKING_SETUP: &str = "python3 -m pip install torch transformers pillow";

/// Frames have at most this many pixels on a side, as the model makes them this
/// large itself.
pub const TRACKING_SIDE: u32 = 1024;

/// A Python that can follow objects.
#[derive(Debug, Clone, PartialEq)]
pub struct Tracker {
    pub python: PathBuf,
    pub model: String,
}

/// What to follow, in percent of the frame it is on.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Target {
    Point {
        x: f64,
        y: f64,
    },
    Box {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    },
}

/// Where the object is: the middle of it and the size of the box around it, in
/// percent of the frame.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Seen {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Tracker {
    /// Finds a Python with everything that is needed, or takes the one that
    /// people chose. Takes a moment.
    pub fn find(own: &str, model: &str) -> Result<Self, String> {
        let model = match model.trim() {
            "" => TRACKING_MODEL,
            own => own,
        };
        let found = |python| Self {
            python,
            model: model.into(),
        };
        let own = own.trim();
        if !own.is_empty() {
            let python = match Path::new(own).is_absolute() {
                true => Some(PathBuf::from(own)),
                false => on_path(own),
            };
            let python = python.filter(|p| p.is_file());
            let python = python.ok_or_else(|| format!("{own} is not on this computer"))?;
            return match can_track(&python) {
                true => Ok(found(python)),
                false => Err(format!(
                    "{own} does not have everything that is needed to follow objects. To add it: {own} -m pip install torch transformers pillow"
                )),
            };
        }
        let python = candidates().into_iter().find(|p| can_track(p));
        python.map(found).ok_or_else(|| {
            format!(
                "Following objects needs Python with the packages torch and transformers. To add them, run this in a terminal: {TRACKING_SETUP}"
            )
        })
    }

    /// Loads the model. The first time that can take minutes, as it is
    /// downloaded.
    pub fn start(
        &self,
        (width, height): (u32, u32),
        target: Target,
        cancel: &Cancel,
    ) -> Result<Following, String> {
        let (w, h) = (f64::from(width) / 100.0, f64::from(height) / 100.0);
        let mut wish = json!({"width": width, "height": height, "model": self.model});
        match target {
            Target::Point { x, y } => wish["point"] = json!([x * w, y * h]),
            Target::Box {
                x,
                y,
                width,
                height,
            } => wish["box"] = json!([x * w, y * h, (x + width) * w, (y + height) * h]),
        }
        let mut command = self.command(SCRIPT);
        command
            // Not everything works on the graphics processors of Macs.
            .env("PYTORCH_ENABLE_MPS_FALLBACK", "1")
            .env("HF_HUB_DISABLE_TELEMETRY", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|e| format!("Python could not be started: {e}"))?;
        let (send, answers) = channel();
        let output = child.stdout.take().expect("it is piped");
        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        let complaints = Arc::new(Mutex::new(vec![]));
        let errors = child.stderr.take().expect("it is piped");
        let hear = {
            let complaints = complaints.clone();
            thread::spawn(move || listen(errors, &complaints))
        };
        let mut following = Following {
            input: child.stdin.take(),
            child,
            answers,
            complaints,
            hear: Some(hear),
            size: width as usize * height as usize * 3,
        };
        following.send(format!("{wish}\n").as_bytes())?;
        let answer = following.answer(cancel)?;
        if let Some(missing) = answer["missing"].as_str() {
            return Err(format!(
                "Something is missing to follow objects: {missing}. To add it: {TRACKING_SETUP}"
            ));
        }
        Ok(following)
    }

    fn command(&self, script: &str) -> Command {
        command(&self.python, script)
    }
}

fn command(python: &Path, script: &str) -> Command {
    let mut command = Command::new(python);
    command
        .args(["-c", script])
        // Python also loads what is in the folder it starts in.
        .current_dir(MAIN_SEPARATOR_STR)
        .env("PATH", &*SEARCH_PATH);
    command
}

fn can_track(python: &Path) -> bool {
    let mut command = command(python, CHECK);
    let quiet = command.stdin(Stdio::null()).stdout(Stdio::null());
    let status = quiet.stderr(Stdio::null()).status();
    status.is_ok_and(|s| s.success())
}

/// Every Python that is usually somewhere.
fn candidates() -> Vec<PathBuf> {
    let names = [
        "python3",
        "python",
        "python3.13",
        "python3.12",
        "python3.11",
    ];
    let mut all: Vec<PathBuf> = names.into_iter().filter_map(on_path).collect();
    let home = std::env::home_dir().unwrap_or_default();
    for folder in ["anaconda3", "miniconda3", "miniforge3"] {
        for place in [&home, Path::new("/opt"), Path::new("/opt/homebrew")] {
            all.push(place.join(folder).join("bin/python3"));
        }
    }
    let mut seen = vec![];
    all.retain(|python| {
        let is_new = python.is_file() && !seen.contains(python);
        seen.push(python.clone());
        is_new
    });
    all
}

/// Keeps the last lines that a program wrote.
fn listen(errors: impl Read, complaints: &Mutex<Vec<String>>) {
    const MOST: usize = 8;
    // Bars that show progress go back to the start of their line.
    for line in BufReader::new(errors).split(b'\n').map_while(Result::ok) {
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end().rsplit('\r').next().unwrap_or_default();
        if line.is_empty() || line.contains("%|") {
            continue;
        }
        let mut all = complaints.lock().unwrap_or_else(PoisonError::into_inner);
        all.push(line.to_string());
        let extra = all.len().saturating_sub(MOST);
        all.drain(..extra);
    }
}

/// An object that is being followed, until this is dropped.
pub struct Following {
    child: Child,
    input: Option<ChildStdin>,
    answers: Receiver<String>,
    complaints: Arc<Mutex<Vec<String>>>,
    hear: Option<thread::JoinHandle<()>>,
    /// Bytes of a frame.
    size: usize,
}

impl Following {
    /// Finds the object in the next frame: three bytes a pixel, red first.
    pub fn next(&mut self, frame: &[u8], cancel: &Cancel) -> Result<Option<Seen>, String> {
        assert_eq!(frame.len(), self.size, "the frame has another size");
        self.send(frame)?;
        let answer = self.answer(cancel)?;
        if answer["gone"] == true {
            return Ok(None);
        }
        let seen = serde_json::from_value(answer);
        seen.map(Some).map_err(|e| e.to_string())
    }

    fn send(&mut self, bytes: &[u8]) -> Result<(), String> {
        let input = self.input.as_mut().expect("only dropping takes it");
        let sent = input.write_all(bytes).and_then(|()| input.flush());
        sent.map_err(|_| self.ended())
    }

    fn answer(&mut self, cancel: &Cancel) -> Result<Value, String> {
        loop {
            if cancel.is_cancelled() {
                return Err("Stopped".into());
            }
            match self.answers.recv_timeout(Duration::from_millis(50)) {
                Ok(line) => {
                    let answer = serde_json::from_str(&line);
                    return answer.map_err(|_| format!("Python said something odd: {line}"));
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(self.ended()),
            }
        }
    }

    /// Why it ended before its time.
    fn ended(&mut self) -> String {
        _ = self.child.kill();
        if let Some(hear) = self.hear.take() {
            _ = hear.join();
        }
        let complaints = self.complaints.lock();
        let complaints = complaints.unwrap_or_else(PoisonError::into_inner);
        match complaints.is_empty() {
            true => "Following the object failed, and Python did not say why".into(),
            false => format!("Following the object failed:\n{}", complaints.join("\n")),
        }
    }
}

impl Drop for Following {
    fn drop(&mut self) {
        // Also stops it while it downloads or loads the model.
        drop(self.input.take());
        _ = self.child.kill();
        _ = self.child.wait();
    }
}
