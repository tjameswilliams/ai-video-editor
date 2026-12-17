//! Uses the tools of other programs, over MCP.

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::io::Cursor;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::Duration;

use ave_ai::{Cancel, Output};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use rmcp::model::{CallToolRequestParams, CallToolResult, ContentBlock, ResourceContents};
use rmcp::service::RunningService;
use rmcp::transport::TokioChildProcess;
use rmcp::{RoleClient, ServiceExt};
use serde_json::{Map, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::runtime::Runtime;

/// The first start of a program can download it.
const STARTING: Duration = Duration::from_secs(180);
/// Some tools generate videos.
const WORKING: Duration = Duration::from_secs(30 * 60);
/// Lines of what a program complains about that are worth showing.
const MOST_COMPLAINTS: usize = 12;

/// A program with tools, and how to start it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Program {
    pub id: String,
    pub name: String,
    pub command: String,
    pub arguments: Vec<String>,
    pub variables: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OutsideTool {
    pub name: String,
    pub about: String,
    pub input: Value,
}

struct Started {
    program: Program,
    service: RunningService<RoleClient, ()>,
    complaints: Complaints,
}

type Complaints = Arc<Mutex<Vec<String>>>;

/// Programs that run. They are started when their tools are first needed, and
/// stopped when this is dropped.
pub struct Programs {
    runtime: Option<Runtime>,
    started: Mutex<HashMap<String, Arc<Started>>>,
}

impl Default for Programs {
    fn default() -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build();
        Self {
            runtime: runtime.ok(),
            started: Mutex::default(),
        }
    }
}

impl Drop for Programs {
    fn drop(&mut self) {
        self.started().clear();
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

impl Programs {
    /// The tools that a program has.
    pub fn tools(&self, program: &Program, cancel: &Cancel) -> Result<Vec<OutsideTool>, String> {
        let started = self.start(program, cancel)?;
        let listed = self.wait(cancel, STARTING, started.service.list_all_tools())?;
        let tools = listed.map_err(|e| self.failed(&started, &e))?;
        let tools = tools.into_iter().map(|tool| OutsideTool {
            name: tool.name.into_owned(),
            about: tool.description.unwrap_or_default().into_owned(),
            input: Value::Object((*tool.input_schema).clone()),
        });
        Ok(tools.collect())
    }

    pub fn run(
        &self,
        program: &Program,
        tool: &str,
        input: Map<String, Value>,
        cancel: &Cancel,
    ) -> Result<Output, String> {
        let started = self.start(program, cancel)?;
        let request = CallToolRequestParams::new(tool.to_string()).with_arguments(input);
        let done = self.wait(cancel, WORKING, started.service.call_tool(request))?;
        match done {
            Ok(result) => output(result),
            // The program itself is fine.
            Err(rmcp::ServiceError::McpError(e)) => Err(format!("{}: {}", program.name, e.message)),
            Err(e) => Err(self.failed(&started, &e)),
        }
    }

    /// Stops a program. It starts again when it is needed.
    pub fn stop(&self, id: &str) {
        self.started().remove(id);
    }

    fn started(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Started>>> {
        self.started.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn wait<T>(
        &self,
        cancel: &Cancel,
        most: Duration,
        work: impl Future<Output = T>,
    ) -> Result<T, String> {
        let runtime = self.runtime.as_ref().ok_or("Programs cannot be started")?;
        runtime.block_on(async {
            tokio::select! {
                biased;
                () = cancel.cancelled() => Err("Stopped".into()),
                done = work => Ok(done),
                () = tokio::time::sleep(most) => {
                    Err(format!("It did not answer within {} minutes", most.as_secs() / 60))
                }
            }
        })
    }

    fn start(&self, program: &Program, cancel: &Cancel) -> Result<Arc<Started>, String> {
        let is_usable =
            |s: &&Arc<Started>| s.program == *program && !s.service.is_transport_closed();
        if let Some(started) = self.started().get(&program.id).filter(is_usable) {
            return Ok(started.clone());
        }
        self.stop(&program.id);
        let complaints = Complaints::default();
        let wrong = |why: String| {
            let mut text = format!("{} could not be started: {why}", program.name);
            let complaints = complaints.lock().unwrap_or_else(PoisonError::into_inner);
            if !complaints.is_empty() {
                text += &format!(". It said:\n{}", complaints.join("\n"));
            }
            text
        };
        let service = self.wait(cancel, STARTING, async {
            let mut command = Command::new(program.command.trim());
            command
                .args(&program.arguments)
                .env("PATH", &*SEARCH_PATH)
                .envs(&program.variables);
            let (transport, errors) = TokioChildProcess::builder(command)
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::NotFound => {
                        format!("{} is not on this computer", program.command)
                    }
                    _ => e.to_string(),
                })?;
            if let Some(errors) = errors {
                let complaints = complaints.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(errors).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let mut all = complaints.lock().unwrap_or_else(PoisonError::into_inner);
                        all.push(line);
                        let extra = all.len().saturating_sub(MOST_COMPLAINTS);
                        all.drain(..extra);
                    }
                });
            }
            let service = ().serve(transport).await;
            if service.is_err() {
                // What it says about that may come a moment later.
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            service.map_err(|e| e.to_string())
        });
        let service = service
            .map_err(|why| match why.as_str() {
                "Stopped" => why,
                _ => wrong(why),
            })?
            .map_err(wrong)?;
        let started = Arc::new(Started {
            program: program.clone(),
            service,
            complaints,
        });
        self.started().insert(program.id.clone(), started.clone());
        Ok(started)
    }

    /// Explains why a program does not answer, and has it start again next time.
    fn failed(&self, started: &Arc<Started>, error: &rmcp::ServiceError) -> String {
        self.started()
            .retain(|_, other| !Arc::ptr_eq(other, started));
        let mut text = format!("{} stopped answering: {error}", started.program.name);
        let complaints = started.complaints.lock();
        let complaints = complaints.unwrap_or_else(PoisonError::into_inner);
        if !complaints.is_empty() {
            text += &format!(". It said:\n{}", complaints.join("\n"));
        }
        text
    }
}

fn output(result: CallToolResult) -> Result<Output, String> {
    let mut output = Output::default();
    let mut lines = vec![];
    for block in result.content {
        match block {
            ContentBlock::Text(text) => lines.push(text.text),
            ContentBlock::Image(image) => match jpeg(&image.data) {
                Some(jpeg) => output.pictures.push(jpeg.into()),
                None => lines.push("(a picture that cannot be opened)".into()),
            },
            ContentBlock::Resource(resource) => match resource.resource {
                ResourceContents::TextResourceContents { text, .. } => lines.push(text),
                _ => lines.push("(a file)".into()),
            },
            ContentBlock::ResourceLink(link) => lines.push(link.uri.clone()),
            _ => lines.push("(something that cannot be shown)".into()),
        }
    }
    if lines.is_empty()
        && let Some(value) = &result.structured_content
    {
        lines.push(value.to_string());
    }
    output.text = lines.join("\n");
    if result.is_error == Some(true) {
        return Err(match output.text.is_empty() {
            true => "It failed, but did not say why".into(),
            false => output.text,
        });
    }
    Ok(output)
}

fn jpeg(data: &str) -> Option<Vec<u8>> {
    let bytes = BASE64_STANDARD.decode(data).ok()?;
    if bytes.starts_with(&[0xff, 0xd8]) {
        return Some(bytes);
    }
    let picture = image::load_from_memory(&bytes).ok()?.to_rgb8();
    let mut jpeg = Cursor::new(vec![]);
    picture.write_to(&mut jpeg, image::ImageFormat::Jpeg).ok()?;
    Some(jpeg.into_inner())
}

/// Where programs are. Apps that are not started from a terminal only know the
/// folders of the system itself.
pub(crate) static SEARCH_PATH: LazyLock<String> = LazyLock::new(|| {
    let mut folders: Vec<PathBuf> = vec![];
    let mut add = |path: &str| {
        for folder in env::split_paths(path) {
            if !folders.contains(&folder) {
                folders.push(folder);
            }
        }
    };
    add(&env::var("PATH").unwrap_or_default());
    if cfg!(unix) {
        add(&path_of_shell().unwrap_or_default());
        let home = env::var("HOME").unwrap_or_default();
        add(&format!(
            "/opt/homebrew/bin:/usr/local/bin:{home}/.local/bin:{home}/.cargo/bin:{home}/.bun/bin"
        ));
    }
    let joined = env::join_paths(folders).unwrap_or_default();
    joined.to_string_lossy().into_owned()
});

pub(crate) fn on_path(program: &str) -> Option<PathBuf> {
    let name = format!("{program}{}", env::consts::EXE_SUFFIX);
    let folders = env::split_paths(&*SEARCH_PATH);
    let mut files = folders.map(|folder| folder.join(&name));
    files.find(|file| file.is_file())
}

/// The folders that people's own shell knows.
fn path_of_shell() -> Option<String> {
    const MARK: &str = "ave-path=";
    let shell = env::var("SHELL").ok()?;
    let output = std::process::Command::new(shell)
        .args(["-lc", &format!("echo \"{MARK}$PATH\"")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().find_map(|line| line.strip_prefix(MARK));
    line.map(String::from)
}
