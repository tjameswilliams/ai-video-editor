//! Lets agents outside of the editor use it, over MCP.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use ave_ai::{Cancel, Output, Tool};
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use futures_util::StreamExt;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, DiscoverResult,
    Implementation, InitializeRequestParams, InitializeResult, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig,
};
use rmcp::service::{RequestContext, RunningService};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::streamable_http_server::session::local::{LocalSessionManager, SessionConfig};
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ErrorData, RoleClient, RoleServer, ServerHandler, ServiceExt};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::runtime::Runtime;
use tokio::sync::Mutex;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt as _;
use tower_http::services::ServeFile;

use crate::links::Links;

/// Sessions of agents that went away are kept this long.
const IDLE: Duration = Duration::from_secs(30 * 60);
/// Pictures are sent as text, so requests can be large.
const LARGEST_REQUEST: usize = 64 << 20;
/// A file that an agent sends can be this large.
const LARGEST_FILE: u64 = 50 << 30;
/// Sending a file ends when nothing comes for this long.
const STALLED: Duration = Duration::from_secs(60);

/// An agent that asks for something.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Caller {
    /// Whose token it has.
    pub who: String,
    /// Where it reaches the app, such as `http://192.168.1.5:47811`.
    pub base: String,
    /// Whether it may be on another computer, where paths of this one mean nothing.
    pub is_away: bool,
}

/// What agents can do. All of this is called from many threads, and may take
/// long.
pub trait Outside: Send + Sync + 'static {
    /// Whose token this is. Nothing if it is not valid, or not any more.
    fn who(&self, token: &str) -> Option<String>;

    /// What an agent should know.
    fn instructions(&self, caller: &Caller) -> String;

    fn tools(&self, caller: &Caller) -> Vec<Tool>;

    fn run(
        &self,
        caller: &Caller,
        tool: &str,
        input: Value,
        cancel: &Cancel,
    ) -> Result<Output, String>;

    /// The files on their way.
    fn links(&self) -> &Links;
}

/// Who can reach the app. Everybody still needs a token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    /// Only programs on this computer.
    Here,
    /// Other computers too.
    Network,
}

/// Where this computer is in its networks. The most likely one for other
/// computers at home or at work comes first.
pub fn addresses() -> Vec<Ipv4Addr> {
    let all = if_addrs::get_if_addrs().unwrap_or_default();
    let all = all.into_iter().filter_map(|one| match one.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_link_local() => Some((one.name, ip)),
        _ => None,
    });
    let mut all: Vec<_> = all.collect();
    // Cables and Wi-Fi are called en0, eth0 or wlan0. Others are made by programs.
    let is_made = |name: &str| !name.starts_with('e') && !name.starts_with('w');
    all.sort_by_key(|(name, ip)| (!ip.is_private(), is_made(name)));
    all.dedup_by_key(|(_, ip)| *ip);
    all.into_iter().map(|(_, ip)| ip).collect()
}

/// Answers agents until it is dropped.
pub struct Server {
    port: u16,
    stop: CancellationToken,
    thread: Option<JoinHandle<()>>,
}

impl Server {
    /// Port 0 takes any that is free.
    pub fn start(port: u16, reach: Reach, outside: Arc<dyn Outside>) -> std::io::Result<Self> {
        let host = match reach {
            Reach::Here => Ipv4Addr::LOCALHOST,
            Reach::Network => Ipv4Addr::UNSPECIFIED,
        };
        let address = SocketAddr::from((host, port));
        let listener = TcpListener::bind(address)?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let runtime = runtime()?;
        let stop = CancellationToken::new();
        let stopped = stop.clone();
        let thread = thread::spawn(move || {
            if let Err(e) = runtime.block_on(serve(listener, reach, outside, stopped)) {
                eprintln!("Agents cannot connect any more: {e}");
            }
            runtime.shutdown_background();
        });
        Ok(Self {
            port,
            stop,
            thread: Some(thread),
        })
    }

    pub fn address(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.port)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.cancel();
        // Then the port is free again.
        if let Some(thread) = self.thread.take() {
            _ = thread.join();
        }
    }
}

fn runtime() -> std::io::Result<Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
}

async fn serve(
    listener: TcpListener,
    reach: Reach,
    outside: Arc<dyn Outside>,
    stop: CancellationToken,
) -> std::io::Result<()> {
    let mut sessions = LocalSessionManager::default();
    let mut config = SessionConfig::default();
    config.keep_alive = Some(IDLE);
    sessions.session_config = config;
    // Pages in a browser must not reach this, except from this computer.
    let origins = ["localhost", "127.0.0.1", "[::1]"];
    let origins = origins
        .iter()
        .flat_map(|host| ["http", "https"].map(|scheme| format!("{scheme}://{host}:*")));
    let mut config = StreamableHttpServerConfig::default()
        .with_allowed_origins(origins.collect::<Vec<_>>())
        .with_max_request_body_bytes(LARGEST_REQUEST)
        .with_cancellation_token(stop.child_token());
    if reach == Reach::Network {
        // This computer has many names there, which it does not know. Pages are
        // still kept out by their origin, and by the token that they do not have.
        config = config.disable_allowed_hosts();
    }
    let desk = Desk(outside.clone());
    let service = StreamableHttpService::new(move || Ok(desk.clone()), sessions.into(), config);
    let app = axum::Router::new()
        .route_service("/mcp", service)
        .layer(from_fn_with_state(outside.clone(), only_known))
        .route("/files/{secret}/{name}", get(give).put(take))
        .with_state(outside);
    let app = app.into_make_service_with_connect_info::<SocketAddr>();
    let listener = tokio::net::TcpListener::from_std(listener)?;
    tokio::select! {
        done = axum::serve(listener, app) => done,
        () = stop.cancelled() => Ok(()),
    }
}

/// Lets only requests with a valid token through.
async fn only_known(
    State(outside): State<Arc<dyn Outside>>,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
    mut request: Request,
    next: Next,
) -> Response {
    let given = request.headers().get(header::AUTHORIZATION);
    let given = given.and_then(|value| value.to_str().ok());
    let token = given.and_then(|value| {
        let (scheme, token) = value.split_once(' ')?;
        scheme.eq_ignore_ascii_case("bearer").then(|| token.trim())
    });
    match token.and_then(|token| outside.who(token)) {
        Some(who) => {
            let host = request.headers().get(header::HOST);
            let host = host.and_then(|h| h.to_str().ok()).unwrap_or_default();
            let caller = Caller {
                who,
                base: format!("http://{host}"),
                is_away: !from.ip().is_loopback(),
            };
            request.extensions_mut().insert(caller);
            next.run(request).await
        }
        None => {
            let wrong = "This needs the token of a connection that is switched on in AI Video Editor, under MCP in the settings";
            let header = [(header::WWW_AUTHENTICATE, "Bearer")];
            (StatusCode::UNAUTHORIZED, header, wrong).into_response()
        }
    }
}

const ENDED: &str = "This link is not valid, or not any more. Ask for another one";

/// Gives a file to an agent that has the link to it. Parts of it can be asked for.
async fn give(
    State(outside): State<Arc<dyn Outside>>,
    Path((secret, _)): Path<(String, String)>,
    request: Request,
) -> Response {
    let Some(file) = outside.links().outgoing(&secret) else {
        return (StatusCode::NOT_FOUND, ENDED).into_response();
    };
    let Ok(answer) = ServeFile::new(file).oneshot(request).await;
    let mut answer = answer.into_response();
    let headers = answer.headers_mut();
    // To save, not for a browser to open.
    let save = HeaderValue::from_static("attachment");
    headers.insert(header::CONTENT_DISPOSITION, save);
    let as_told = HeaderValue::from_static("nosniff");
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, as_told);
    answer
}

/// Takes the file that an agent sends.
async fn take(
    State(outside): State<Arc<dyn Outside>>,
    Path((secret, _)): Path<(String, String)>,
    body: Body,
) -> Response {
    let Some(incoming) = outside.links().incoming(&secret) else {
        return (StatusCode::NOT_FOUND, ENDED).into_response();
    };
    let written = write(&incoming.part, body).await;
    let name = incoming.file.to_string_lossy().into_owned();
    let done = written.and_then(|()| {
        let wrong = |e: std::io::Error| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        incoming.finish().map_err(wrong)
    });
    match done {
        Ok(()) => (
            StatusCode::CREATED,
            format!("It is there. Its path is {name}\n"),
        )
            .into_response(),
        Err((status, why)) => (status, format!("The file did not arrive: {why}\n")).into_response(),
    }
}

async fn write(to: &std::path::Path, body: Body) -> Result<(), (StatusCode, String)> {
    let wrong = |e: std::io::Error| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    let mut file = tokio::fs::File::create(to).await.map_err(wrong)?;
    let mut parts = body.into_data_stream();
    let mut size = 0;
    loop {
        let part = match timeout(STALLED, parts.next()).await {
            Ok(Some(Ok(part))) => part,
            Ok(Some(Err(e))) => return Err((StatusCode::BAD_REQUEST, e.to_string())),
            Ok(None) => break,
            Err(_) => return Err((StatusCode::REQUEST_TIMEOUT, "nothing came any more".into())),
        };
        size += part.len() as u64;
        if size > LARGEST_FILE {
            let most = LARGEST_FILE >> 30;
            let why = format!("it is larger than {most} GB");
            return Err((StatusCode::PAYLOAD_TOO_LARGE, why));
        }
        file.write_all(&part).await.map_err(wrong)?;
    }
    if size == 0 {
        return Err((StatusCode::BAD_REQUEST, "it is empty".into()));
    }
    file.flush().await.map_err(wrong)
}

fn config(instructions: String) -> ServerConfig {
    let mut about = Implementation::new("ai-video-editor", env!("CARGO_PKG_VERSION"));
    about.title = Some("AI Video Editor".into());
    ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
        .with_server_info(about)
        .with_instructions(instructions)
}

#[derive(Clone)]
struct Desk(Arc<dyn Outside>);

impl Desk {
    fn caller(context: &RequestContext<RoleServer>) -> Result<Caller, ErrorData> {
        let parts = context.extensions.get::<Parts>();
        let caller = parts.and_then(|parts| parts.extensions.get::<Caller>());
        caller
            .cloned()
            .ok_or_else(|| ErrorData::internal_error("It is not known who asks", None))
    }
}

impl ServerHandler for Desk {
    fn get_info(&self) -> ServerConfig {
        config(self.0.instructions(&Caller::default()))
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, ErrorData> {
        let caller = Self::caller(&context)?;
        context.peer.set_peer_info(request.clone());
        let mut result = self.negotiate_initialize(&request)?;
        result.instructions = Some(self.0.instructions(&caller));
        Ok(result)
    }

    async fn discover(
        &self,
        context: RequestContext<RoleServer>,
    ) -> Result<DiscoverResult, ErrorData> {
        let versions = self.supported_protocol_versions().into_owned();
        let instructions = self.0.instructions(&Self::caller(&context)?);
        Ok(DiscoverResult::from_server_info(
            versions,
            config(instructions),
        ))
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let (caller, outside) = (Self::caller(&context)?, self.0.clone());
        let tools = tokio::task::spawn_blocking(move || outside.tools(&caller)).await;
        let tools = tools.map_err(|_| ErrorData::internal_error("Something went wrong", None))?;
        let tools = tools.into_iter().map(|tool| {
            let input = tool.input.as_object().cloned().unwrap_or_default();
            rmcp::model::Tool::new(tool.name, tool.description, Arc::new(input))
        });
        Ok(ListToolsResult::with_all_items(tools.collect()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let (caller, outside) = (Self::caller(&context)?, self.0.clone());
        let cancel = Cancel::default();
        let work = tokio::task::spawn_blocking({
            let cancel = cancel.clone();
            let input = Value::Object(request.arguments.unwrap_or_default());
            move || outside.run(&caller, &request.name, input, &cancel)
        });
        tokio::pin!(work);
        let done = tokio::select! {
            done = &mut work => done,
            () = context.ct.cancelled() => {
                cancel.cancel();
                work.await
            }
        };
        let done = done.unwrap_or_else(|_| Err("Something went wrong in the app itself".into()));
        let result = match done {
            Ok(output) => {
                let mut content = vec![ContentBlock::text(output.text)];
                content.extend(output.pictures.iter().map(|picture| {
                    ContentBlock::image(BASE64_STANDARD.encode(&picture.jpeg), "image/jpeg")
                }));
                CallToolResult::success(content)
            }
            Err(e) => CallToolResult::error(vec![ContentBlock::text(e)]),
        };
        Ok(result.into())
    }
}

/// For agents that can only start a program: answers on the standard input and
/// output, and passes everything on to the editor, until the input ends.
pub fn bridge(address: &str, token: &str) -> Result<(), String> {
    let bridge = Bridge {
        address: address.into(),
        token: token.into(),
        editor: Arc::default(),
    };
    let runtime = runtime().map_err(|e| e.to_string())?;
    let done = runtime.block_on(async {
        let serving = bridge.serve(rmcp::transport::stdio()).await;
        let serving = serving.map_err(|e| e.to_string())?;
        serving.waiting().await.map_err(|e| e.to_string())
    });
    runtime.shutdown_background();
    done.map(|_| ())
}

type Editor = RunningService<RoleClient, ()>;

struct Bridge {
    address: String,
    token: String,
    /// Connected when it is first needed, and again after the app was closed.
    editor: Arc<Mutex<Option<Arc<Editor>>>>,
}

impl Bridge {
    async fn editor(&self) -> Result<Arc<Editor>, ErrorData> {
        let mut editor = self.editor.lock().await;
        if let Some(editor) = editor.as_ref().filter(|e| !e.is_transport_closed()) {
            return Ok(editor.clone());
        }
        let config = StreamableHttpClientTransportConfig::with_uri(self.address.as_str())
            .auth_header(self.token.as_str());
        let transport = StreamableHttpClientTransport::from_config(config);
        let connected = ().serve(transport).await.map_err(|e| {
            let why = format!("AI Video Editor does not answer. It has to be open, with this connection switched on. {e}");
            ErrorData::internal_error(why, None)
        })?;
        let connected = Arc::new(connected);
        *editor = Some(connected.clone());
        Ok(connected)
    }

    async fn forget(&self, old: &Arc<Editor>) {
        let mut editor = self.editor.lock().await;
        editor.take_if(|editor| Arc::ptr_eq(editor, old));
    }
}

impl ServerHandler for Bridge {
    fn get_info(&self) -> ServerConfig {
        config(String::new())
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, ErrorData> {
        context.peer.set_peer_info(request.clone());
        let mut result = self.negotiate_initialize(&request)?;
        // Without the app the tools will say what is wrong.
        if let Ok(editor) = self.editor().await {
            result.instructions = editor
                .peer_info()
                .and_then(|info| info.instructions.clone());
        }
        Ok(result)
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let editor = self.editor().await?;
        match editor.list_all_tools().await {
            Ok(tools) => Ok(ListToolsResult::with_all_items(tools)),
            Err(e) => {
                self.forget(&editor).await;
                Err(ErrorData::internal_error(e.to_string(), None))
            }
        }
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let editor = self.editor().await?;
        let done = tokio::select! {
            done = editor.call_tool_once(request) => done,
            () = context.ct.cancelled() => {
                return Err(ErrorData::internal_error("Stopped", None));
            }
        };
        match done {
            Ok(result) => Ok(result),
            Err(rmcp::ServiceError::McpError(e)) => Err(e),
            Err(e) => {
                self.forget(&editor).await;
                Err(ErrorData::internal_error(e.to_string(), None))
            }
        }
    }
}
