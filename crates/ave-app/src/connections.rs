//! Agents outside of the app that may use it, over MCP.

use std::collections::HashMap;
use std::fs;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ave_ai::{Access, Cancel, Entry, Keys, Model, Output, Tool};
use ave_connect::{Caller, Links, Outside, Reach, Server};
use ave_core::model::Id;
use ave_store::Edit;
use ave_tools::{
    Host, Toolbox, guest_instructions, guest_tools, keep_picture, label, project_for,
    project_tools, run_for_guest,
};
use gpui_kit::{Context, Entity};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::ai::{Ai, access};
use crate::attachments::{Attachment, read};
use crate::chats::{Chat, Chats, Doing, Prompt};
use crate::exporter::State;
use crate::former;
use crate::host::{Ask, Far, GONE};

const SETTINGS: &str = "connections";
pub const USUAL_PORT: u16 = 47811;
/// Variables for `ave --mcp`, which passes on what agents ask.
pub const ADDRESS: &str = "AVE_ADDRESS";
pub const TOKEN: &str = "AVE_TOKEN";
/// The time of the last use is written down this often.
const MINUTE: u64 = 60;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub is_on: bool,
    /// Whether other computers in the network can reach the app too.
    pub in_network: bool,
    pub port: u16,
    pub all: Vec<Connection>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            is_on: false,
            in_network: false,
            port: USUAL_PORT,
            all: vec![],
        }
    }
}

/// One agent that may use the app.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Connection {
    pub id: Id,
    pub name: String,
    pub may: May,
    pub is_on: bool,
    /// Recognizes its token, which only the keychain has.
    pub mark: String,
    /// In seconds since 1970.
    pub last_used: Option<u64>,
}

/// What an agent may do.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum May {
    /// Edit with the same tools as the AI in the chat.
    #[default]
    Edit,
    /// Talk to the AI in the chat, which then edits.
    Ask,
    Both,
}

impl May {
    pub const ALL: [(&str, Self); 3] = [
        ("Edit projects", Self::Edit),
        ("Ask the AI chat", Self::Ask),
        ("Both", Self::Both),
    ];
}

/// Where the keychain has the token of a connection.
pub fn token_id(connection: &str) -> String {
    format!("connection:{connection}")
}

fn mark(token: &str) -> String {
    let hash = Sha256::digest(token.as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Makes a connection with a new token. The token has to be put in the keychain.
pub fn new_connection(name: &str) -> (Connection, String) {
    // Both are random, so nobody can guess them.
    let token = format!("ave_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let connection = Connection {
        id: Uuid::new_v4().to_string(),
        name: name.into(),
        is_on: true,
        mark: mark(&token),
        ..Connection::default()
    };
    (connection, token)
}

type Errand = Box<dyn FnOnce(&mut Connections, &mut Context<Connections>) + Send>;

pub struct Connections {
    chats: Entity<Chats>,
    ai: Entity<Ai>,
    pub keys: Arc<dyn Keys>,
    pub settings: Settings,
    /// The projects that agents chose, by their connections.
    chosen: HashMap<Id, Id>,
    /// Connections that are switched on, for the threads of the server.
    open: Arc<Mutex<Vec<Connection>>>,
    links: Arc<Links>,
    tell: async_channel::Sender<Errand>,
    server: Option<Server>,
    pub problem: Option<String>,
}

impl Connections {
    pub fn new(
        chats: Entity<Chats>,
        ai: Entity<Ai>,
        keys: Arc<dyn Keys>,
        cx: &mut Context<Self>,
    ) -> Self {
        let settings = chats.update(cx, |c, cx| c.setting(SETTINGS, cx));
        let (tell, told) = async_channel::unbounded::<Errand>();
        cx.spawn(async move |this, cx| {
            while let Ok(errand) = told.recv().await {
                if this.update(cx, errand).is_err() {
                    return;
                }
            }
        })
        .detach();
        let exporter = chats.read(cx).exporter.clone();
        cx.observe(&exporter, |this, exporter, cx| {
            if let State::Done(file) = &exporter.read(cx).state {
                let file = file.clone();
                this.exported(&file, cx);
            }
        })
        .detach();
        let mut this = Self {
            chats,
            ai,
            keys,
            settings: settings.unwrap_or_default(),
            chosen: HashMap::new(),
            open: Arc::default(),
            links: Arc::default(),
            tell,
            server: None,
            problem: None,
        };
        this.serve();
        this
    }

    /// Where the app answers, or would.
    pub fn address(&self) -> String {
        address(self.settings.port)
    }

    /// Where other computers reach it. Nothing if they may not.
    pub fn away_addresses(&self) -> Vec<String> {
        if !self.settings.in_network {
            return vec![];
        }
        let port = self.settings.port;
        let all = ave_connect::addresses().into_iter();
        all.map(|ip| address_at(ip, port)).collect()
    }

    pub fn is_serving(&self) -> bool {
        self.server.is_some()
    }

    pub fn set_settings(&mut self, settings: Settings, cx: &mut Context<Self>) {
        let moved =
            (settings.port, settings.in_network) != (self.settings.port, self.settings.in_network);
        if moved || !settings.is_on {
            self.server = None;
        }
        self.settings = settings;
        self.save(cx);
        self.serve();
        cx.notify();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let settings = self.settings.clone();
        self.chats
            .update(cx, |c, cx| c.set_setting(SETTINGS, &settings, cx));
    }

    /// Starts answering, if people want that.
    fn serve(&mut self) {
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.clone_from(&self.settings.all);
        open.retain(|c| c.is_on);
        self.links.retain(|who| open.iter().any(|c| c.id == who));
        drop(open);
        self.problem = None;
        if !self.settings.is_on || self.server.is_some() {
            return;
        }
        let reach = match self.settings.in_network {
            true => Reach::Network,
            false => Reach::Here,
        };
        match Server::start(self.settings.port, reach, self.door()) {
            Ok(server) => self.server = Some(server),
            Err(e) => {
                let port = self.settings.port;
                self.problem = Some(format!("Port {port} cannot be used: {e}"));
            }
        }
    }

    pub fn door(&self) -> Arc<dyn Outside> {
        Arc::new(Door {
            open: self.open.clone(),
            links: self.links.clone(),
            tell: self.tell.clone(),
        })
    }

    /// Agents can ask where finished exports are.
    fn exported(&mut self, file: &Path, cx: &mut Context<Self>) {
        let mut files = self.exports(cx);
        if former::remember(&mut files, file) {
            self.chats
                .update(cx, |c, cx| c.set_setting(former::EXPORTS, &files, cx));
        }
    }

    fn exports(&self, cx: &mut Context<Self>) -> Vec<PathBuf> {
        let files = self
            .chats
            .update(cx, |c, cx| c.setting(former::EXPORTS, cx));
        files.unwrap_or_default()
    }

    fn note_use(&mut self, who: &str, cx: &mut Context<Self>) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        let now = now.unwrap_or_default().as_secs();
        let Some(connection) = self.settings.all.iter_mut().find(|c| c.id == who) else {
            return;
        };
        let last = connection.last_used.unwrap_or(0);
        if now.saturating_sub(last) >= MINUTE {
            connection.last_used = Some(now);
            self.save(cx);
            cx.notify();
        }
    }
}

pub fn address(port: u16) -> String {
    address_at(Ipv4Addr::LOCALHOST, port)
}

fn address_at(ip: Ipv4Addr, port: u16) -> String {
    format!("http://{ip}:{port}/mcp")
}

/// Answers agents on the threads of the server.
struct Door {
    open: Arc<Mutex<Vec<Connection>>>,
    links: Arc<Links>,
    tell: async_channel::Sender<Errand>,
}

const ASKING: &str = "
# Asking the AI in the app

`ask_agent` hands work to the AI in the chat of a project, which edits by itself. `wait_for_agent` waits until it is done and returns what it said. It may ask you something: answer with `ask_agent`.
";

const AWAY: &str = "
# Files

You may be on another computer than the app. Then paths on yours mean nothing to it, and you cannot open paths on the one it runs on. \"This computer\" in the texts of tools is always the one with the app.

- To give it a file, get a link with `send_file` and upload the file there. Then use the path that you get with it, such as for `import_file` or the files of `ask_agent`. Other paths are refused.
- To fetch a finished export, get a link with `list_exports`. It also tells how far a running export is.
- Links work without a token, so only pass them on to people who may have the file.
";

fn away_tools() -> Vec<Tool> {
    vec![
        Tool {
            name: "send_file",
            description: "Gives a link to upload one file from your computer to the app, and the path that the file then has there.".into(),
            input: json!({
                "type": "object",
                "properties": {"name": {
                    "type": "string",
                    "description": "The name of the file with its ending, such as clip.mp4",
                }},
                "required": ["name"],
            }),
        },
        Tool {
            name: "list_exports",
            description: "Shows finished exports of all projects, the newest first, with links to download them. Also tells how far a running export is.".into(),
            input: json!({
                "type": "object",
                "properties": {"last": {"type": "number", "description": "How many. Usually 5"}},
            }),
        },
    ]
}

/// The longest that waiting may take, in seconds. Many agents give up later.
const LONGEST_WAIT: f64 = 300.0;

fn asking_tools() -> Vec<Tool> {
    let tool = |name: &'static str, about: &'static str, fields: Value, needed: &[&str]| {
        let mut fields = fields;
        fields["project"] = json!({
            "type": "string",
            "description": "The id or name of another project than the chosen one, just for this",
        });
        Tool {
            name,
            description: about.into(),
            input: json!({"type": "object", "properties": fields, "required": needed}),
        }
    };
    vec![
        tool(
            "ask_agent",
            "Asks the AI in the chat of the project to do something. If it is busy, it reads this when it is done. Returns at once.",
            json!({
                "message": {"type": "string", "description": "What it should do"},
                "files": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Whole paths of pictures, PDF files or texts on this computer to show it. Pictures are also added to the media of the project, so that it can use them",
                },
            }),
            &["message"],
        ),
        tool(
            "wait_for_agent",
            "Waits until the AI in the chat is done, and returns what it said. If it takes longer, returns what it is doing.",
            json!({
                "seconds": {"type": "number", "description": "How long to wait, at most 300. Usually 60"},
            }),
            &[],
        ),
        tool(
            "stop_agent",
            "Stops the AI in the chat of the project. What it did stays.",
            json!({}),
            &[],
        ),
        tool(
            "read_chat",
            "Shows the last messages in the chat of the project.",
            json!({
                "last": {"type": "number", "description": "How many. Usually 10"},
            }),
            &[],
        ),
    ]
}

impl Door {
    fn connection(&self, who: &str) -> Result<Connection, String> {
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        let found = open.iter().find(|c| c.id == who).cloned();
        found.ok_or_else(|| "This connection was switched off".into())
    }

    /// Runs something on the thread of the window and waits for it.
    fn there<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Connections, &mut Context<Connections>) -> T + Send + 'static,
    ) -> Result<T, String> {
        let (send, receive) = channel();
        let errand: Errand = Box::new(move |this, cx| _ = send.send(work(this, cx)));
        _ = self.tell.try_send(errand);
        receive.recv().map_err(|_| GONE.into())
    }

    /// The way to the projects for one call. Each can be undone by itself.
    fn host(&self, connection: &Connection, tool: &str) -> Far<impl Fn(Ask) + Send + use<>> {
        let words = format!("{} ({})", label(tool), connection.name);
        let group = Uuid::new_v4().to_string();
        let tell = self.tell.clone();
        Far(move |ask| {
            let (words, group) = (words.clone(), group.clone());
            let errand: Errand = Box::new(move |this, cx| {
                let label = Edit {
                    label: &words,
                    group: Some(&group),
                };
                this.chats.update(cx, |c, cx| c.answer(ask, label, cx));
            });
            _ = tell.try_send(errand);
        })
    }

    fn edit(
        &self,
        connection: &Connection,
        chosen: Id,
        tool: &str,
        input: Value,
        cancel: &Cancel,
    ) -> Result<Output, String> {
        let no_key = |model: Model| Access {
            model,
            key: String::new(),
        };
        let (writer, reviewer, keys) = self.there(|this, cx| {
            let ai = this.ai.read(cx);
            let reviewer = ai.reviews.then(|| ai.settings.reviewer().clone());
            (ai.settings.active().clone(), reviewer, ai.keys.clone())
        })?;
        let mut toolbox = Toolbox {
            host: Box::new(self.host(connection, tool)),
            project: chosen.clone(),
            off: Default::default(),
            plan: None,
            follows_plan: false,
            writer: no_key(writer.clone()),
            reviewer: None,
            helpers: None,
            crew: None,
            keys: keys.clone(),
        };
        // Reading keys can ask people for permission, so only if it is needed.
        if tool == "write_graphic" {
            toolbox.writer = access(writer, &*keys)?;
            toolbox.reviewer = reviewer.map(|m| access(m, &*keys)).transpose()?;
        }
        let (done, now) = run_for_guest(&mut toolbox, tool, input, cancel);
        if now != chosen {
            let who = connection.id.clone();
            self.there(move |this, _| this.chosen.insert(who, now))?;
        }
        done
    }

    /// Reads something from the chat of a project.
    fn chat<T: Send + 'static>(
        &self,
        project: &str,
        read: impl FnOnce(&Chat) -> T + Send + 'static,
    ) -> Result<T, String> {
        let project = project.to_string();
        let read = self.there(move |this, cx| {
            this.chats.update(cx, |chats, cx| {
                chats.load_of(&project, cx);
                chats.of(&project).map(read)
            })
        })?;
        read.ok_or_else(|| "The project is no longer there".into())
    }

    /// The whole address of something that the app serves.
    fn link(&self, caller: &Caller, file: &Path) -> String {
        format!("{}{}", caller.base, self.links.fetch(&caller.who, file))
    }

    /// Agents elsewhere only get to files that they sent. Otherwise a token would
    /// be enough to read what is on this computer.
    fn only_sent(&self, tool: &str, input: &Value) -> Result<(), String> {
        let files: Vec<&Value> = match tool {
            "import_file" => input.get("path").into_iter().collect(),
            "ask_agent" => input["files"].as_array().into_iter().flatten().collect(),
            _ => return Ok(()),
        };
        for file in files.into_iter().filter_map(Value::as_str) {
            if !self.links.was_sent(Path::new(file.trim())) {
                return Err(format!(
                    "{file:?} is not a file that was sent from your computer. Upload it first: send_file gives you a link for that, and the path to use here"
                ));
            }
        }
        Ok(())
    }

    fn send_file(&self, caller: &Caller, input: &Value) -> Result<Output, String> {
        let name = input["name"].as_str().unwrap_or_default();
        let (route, file) = self.links.send(&caller.who, name)?;
        let link = format!("{}{route}", caller.base);
        let text = format!(
            "Upload it within an hour with a PUT request, such as:\ncurl -T <your file> {link:?}\nThe link works once. Then the file is here, for tools that take a path:\n{}",
            file.display()
        );
        Ok(text.into())
    }

    fn list_exports(&self, caller: &Caller, input: &Value) -> Result<Output, String> {
        let last = input["last"].as_u64().unwrap_or(5).clamp(1, 100) as usize;
        let (state, files) = self.there(|this, cx| {
            let exporter = this.chats.read(cx).exporter.clone();
            let state = match &exporter.read(cx).state {
                State::Running(running) => {
                    let name = named(&running.output);
                    let done = (running.progress() * 100.0).floor();
                    Some(format!("{name} is being exported: {done}% is done."))
                }
                State::Failed(why) => Some(format!("The last export failed: {why}")),
                State::Idle | State::Done(_) => None,
            };
            (state, this.exports(cx))
        })?;
        let mut lines: Vec<String> = state.into_iter().collect();
        let files = files.iter().filter(|f| f.is_file()).take(last);
        lines.extend(files.map(|file| {
            let size = fs::metadata(file).map(|m| m.len()).unwrap_or_default();
            let size = size as f64 / 1e6;
            let link = self.link(caller, file);
            format!("{} ({size:.1} MB): {link}", named(file))
        }));
        if lines.is_empty() {
            lines.push("There are no finished exports.".into());
        }
        Ok(lines.join("\n").into())
    }

    fn ask(&self, host: &dyn Host, project: &str, input: &Value) -> Result<Output, String> {
        let mut text = input["message"].as_str().unwrap_or_default().to_string();
        if text.trim().is_empty() {
            return Err("`message` cannot be empty".into());
        }
        let files = input["files"].as_array().into_iter().flatten();
        let files: Vec<&Path> = files.filter_map(Value::as_str).map(Path::new).collect();
        // All are read before any is kept, so that a wrong path leaves nothing behind.
        let attachments = files.iter().map(|f| read(f));
        let attachments = attachments.collect::<Result<Vec<_>, _>>()?;
        text += &kept(host, project, &files, &attachments);
        let prompt = Prompt {
            text,
            attachments,
            ..Prompt::default()
        };
        let project = project.to_string();
        let was_busy = self.there(move |this, cx| {
            this.chats.update(cx, |chats, cx| {
                let was_busy = chats.is_working(&project);
                chats.send_to(&project, prompt, cx);
                was_busy
            })
        })?;
        let words = match was_busy {
            true => "It is busy, and reads this when it is done. Use wait_for_agent.",
            false => "It is at work. Use wait_for_agent to hear what it says.",
        };
        Ok(words.to_string().into())
    }

    fn wait(&self, project: &str, input: &Value, cancel: &Cancel) -> Result<Output, String> {
        let seconds = input["seconds"].as_f64().unwrap_or(60.0);
        let end = Instant::now() + Duration::from_secs_f64(seconds.clamp(0.0, LONGEST_WAIT));
        loop {
            let (is_done, text) = self.chat(project, |c| (c.run.is_none(), how_far(c)))?;
            if is_done || Instant::now() >= end {
                return Ok(text.into());
            }
            if cancel.is_cancelled() {
                return Err("Stopped".into());
            }
            thread::sleep(Duration::from_millis(200));
        }
    }
}

fn named(file: &Path) -> String {
    let name = file.file_name().unwrap_or_default();
    name.to_string_lossy().into_owned()
}

/// Adds pictures to the media, as workflows only take files from there. Tells the
/// AI which is which, by their numbers among all files that came along.
fn kept(host: &dyn Host, project: &str, files: &[&Path], attachments: &[Attachment]) -> String {
    let mut lines = String::new();
    for (at, (file, attachment)) in files.iter().zip(attachments).enumerate() {
        if !matches!(attachment, Attachment::Picture { .. }) {
            continue;
        }
        let number = at + 1;
        lines += &match keep_picture(host, project, file) {
            Ok(line) => format!("\nAttachment {number}: {line}"),
            Err(e) => format!("\nAttachment {number} could not be added to the media: {e}"),
        };
    }
    match lines.is_empty() {
        true => lines,
        false => format!("\n\nThe attached pictures as files in the media:{lines}"),
    }
}

/// What the AI in a chat is doing, or what it said last.
fn how_far(chat: &Chat) -> String {
    let mut lines = vec![];
    match &chat.run {
        None => {
            match &chat.problem {
                Some(problem) => lines.push(format!("It stopped: {problem}")),
                None if chat.can_go_on() => lines.push("It was stopped.".into()),
                None => {}
            }
            let last = chat.log.iter().rev().find_map(|entry| match entry {
                Entry::Answered(answer) if !answer.text.trim().is_empty() => Some(&answer.text),
                _ => None,
            });
            match last {
                Some(text) => lines.push(format!("It is done. It said:\n{text}")),
                None => lines.push("It said nothing yet.".into()),
            }
        }
        Some(run) => {
            lines.push(match &run.doing {
                Doing::Waiting => "It is still thinking.".into(),
                Doing::Writing { tool: None, .. } => "It is still writing.".into(),
                Doing::Writing {
                    tool: Some(tool), ..
                } => format!("It is still at work: {}.", label(tool)),
                Doing::Tools => "It is still at work with its tools.".into(),
                Doing::Summarizing => "It is making room in the chat.".into(),
            });
        }
    }
    if let Some(plan) = &chat.saved.plan {
        lines.push(plan.in_words());
    }
    lines.join("\n")
}

/// The end of a chat in words.
fn in_words(log: &[Entry], last: usize) -> String {
    let lines = log.iter().filter_map(|entry| match entry {
        Entry::Asked(asked) => Some(format!("People: {}", asked.text)),
        Entry::Answered(answer) => {
            let used: Vec<&str> = answer.calls.iter().map(|c| label(&c.name)).collect();
            let mut line = format!("AI: {}", answer.text.trim());
            if !used.is_empty() {
                line += &format!(" [{}]", used.join(", "));
            }
            Some(line)
        }
        Entry::Summary(summary) => Some(format!("What came before, in short: {}", summary.text)),
        Entry::Reminded(_) | Entry::Results(_) => None,
    });
    let lines: Vec<String> = lines.collect();
    match lines.is_empty() {
        true => "The chat is empty.".into(),
        false => lines[lines.len().saturating_sub(last)..].join("\n\n"),
    }
}

impl Outside for Door {
    fn who(&self, token: &str) -> Option<Id> {
        let mark = mark(token);
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        let found = open.iter().find(|c| c.mark == mark && !mark.is_empty());
        found.map(|c| c.id.clone())
    }

    fn instructions(&self, caller: &Caller) -> String {
        let away = if caller.is_away { AWAY } else { "" };
        guest_instructions() + ASKING + away
    }

    fn links(&self) -> &Links {
        &self.links
    }

    fn tools(&self, caller: &Caller) -> Vec<Tool> {
        let Ok(connection) = self.connection(&caller.who) else {
            return vec![];
        };
        let mut tools = match connection.may {
            May::Ask => project_tools(),
            May::Edit | May::Both => guest_tools(),
        };
        if connection.may != May::Edit {
            tools.extend(asking_tools());
        }
        if caller.is_away {
            tools.extend(away_tools());
        }
        tools
    }

    fn run(
        &self,
        caller: &Caller,
        tool: &str,
        mut input: Value,
        cancel: &Cancel,
    ) -> Result<Output, String> {
        let who = caller.who.as_str();
        if tool == "send_message" {
            former::unpack(&mut input, |name, data| self.links.keep(name, data))?;
        }
        if let Some((today, input)) = former::translate(tool, &input) {
            let output = self.run(caller, today, input.clone(), cancel)?;
            let project = input["project"].as_str().unwrap_or_default();
            return Ok(former::answer(tool, project, output));
        }
        let connection = self.connection(who)?;
        let read = || self.there(|this, cx| this.exports(cx));
        let link = |file: &Path| self.link(caller, file);
        if let Some(told) = former::exports(tool, &input, read, link) {
            return told;
        }
        if self.tools(caller).iter().all(|t| t.name != tool) {
            let is_for_chat = asking_tools().iter().any(|t| t.name == tool);
            return Err(match is_for_chat {
                true => "This connection may not ask the AI in the chat. People can allow that in AI Video Editor, under \"Agents and Tools (MCP)...\" in the app menu".into(),
                false => format!("There is no tool {tool}, or this connection may not use it"),
            });
        }
        if caller.is_away {
            self.only_sent(tool, &input)?;
        }
        let id = who.to_string();
        let chosen = self.there(move |this, cx| {
            this.note_use(&id, cx);
            this.chosen.get(&id).cloned().unwrap_or_default()
        })?;
        match tool {
            "send_file" => return self.send_file(caller, &input),
            "list_exports" => return self.list_exports(caller, &input),
            _ => {}
        }
        if asking_tools().iter().all(|t| t.name != tool) {
            return self.edit(&connection, chosen, tool, input, cancel);
        }
        let host = self.host(&connection, tool);
        let project = project_for(&host, input.get("project"), &chosen)?;
        match tool {
            "ask_agent" => self.ask(&host, &project, &input),
            "wait_for_agent" => self.wait(&project, &input, cancel),
            "stop_agent" => {
                let stop = move |this: &mut Connections, cx: &mut Context<Connections>| {
                    this.chats.update(cx, |c, cx| c.stop_in(&project, cx));
                };
                self.there(stop)?;
                Ok("It stops.".to_string().into())
            }
            _ => {
                let last = input["last"].as_u64().unwrap_or(10).max(1) as usize;
                let text = self.chat(&project, move |c| in_words(&c.log, last))?;
                Ok(text.into())
            }
        }
    }
}
