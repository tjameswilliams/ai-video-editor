//! Graphics written as a script, mostly by AI.
//!
//! A script is a function from the time and its settings to the same tree of
//! nodes that all graphics are made of. The language is Rhai. Scripts cannot
//! reach anything outside: no files, no network, no clock. How long they run
//! and how much they make is limited, so a bad one cannot hold up the app.

mod api;
mod schema;
mod style;

use std::collections::HashMap;
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex, OnceLock};

use rhai::packages::{Package, StandardPackage};
use rhai::{
    AST, CallFnOptions, Dynamic, Engine, EvalAltResult, Map, ParseErrorType, Position, Scope,
};
use serde_json::Value;

use crate::Moment;
use crate::library::Graphic;
use crate::node::{Content, Node};
use crate::paint::Painter;
use crate::settings::{Properties, Settings};

/// The component that scripts have in the project file.
pub const SCRIPT: &str = "script";
/// The properties that hold the script itself, what people call it, and what
/// was asked for. The settings of a script are next to them, and cannot have a
/// name with a `$`.
pub const SOURCE: &str = "$script";
pub const NAME: &str = "$name";
pub const REQUEST: &str = "$request";

/// How to write one, for whoever does.
pub const REFERENCE: &str = include_str!("reference.md");

const LONGEST: usize = 60_000;
/// Enough for thousands of moving parts in every frame.
const MOST_STEPS: u64 = 400_000;
/// Kept ready to draw. More than this are not on screen at once.
const KEEP: usize = 64;

/// What is wrong with a script, in words that help to fix it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptError {
    pub line: Option<usize>,
    pub message: String,
}

impl std::error::Error for ScriptError {}

impl fmt::Display for ScriptError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self.line {
            Some(line) => write!(f, "Line {line}: {}", self.message),
            None => f.write_str(&self.message),
        }
    }
}

impl From<String> for ScriptError {
    fn from(message: String) -> Self {
        Self {
            line: None,
            message,
        }
    }
}

/// A script that is ready to run.
pub(crate) struct Script {
    engine: Engine,
    ast: AST,
    pub graphic: &'static Graphic,
}

type Compiled = Result<Arc<Script>, ScriptError>;

/// The script of a graphic, made ready the first time.
pub(crate) fn compiled(source: &str) -> Compiled {
    static READY: OnceLock<Mutex<HashMap<String, (Compiled, u64)>>> = OnceLock::new();
    let ready = READY.get_or_init(Mutex::default);
    let mut ready = ready.lock().expect("compiling cannot panic");
    let now = ready.values().map(|(_, used)| used + 1).max().unwrap_or(0);
    if let Some((script, used)) = ready.get_mut(source) {
        *used = now;
        return script.clone();
    }
    if ready.len() >= KEEP
        && let Some(oldest) = ready.iter().min_by_key(|(_, (_, used))| *used)
    {
        let oldest = oldest.0.clone();
        ready.remove(&oldest);
    }
    let script = Script::new(source).map(Arc::new);
    ready.insert(source.to_owned(), (script.clone(), now));
    script
}

/// The graphic that the script in these properties describes.
pub(crate) fn graphic(properties: &Properties) -> Result<&'static Graphic, ScriptError> {
    let source = properties.get(SOURCE).and_then(Value::as_str);
    let source = source.ok_or_else(|| ScriptError::from("there is no script".to_owned()))?;
    Ok(compiled(source)?.graphic)
}

/// Nothing at all is drawn if the script fails.
fn draw(settings: &Settings, moment: &Moment) -> Node {
    run(settings, moment).unwrap_or_else(|_| Node::page())
}

fn run(settings: &Settings, moment: &Moment) -> Result<Node, ScriptError> {
    let source = settings.given().get(SOURCE).and_then(Value::as_str);
    compiled(source.unwrap_or_default())?.run(settings, moment)
}

/// Draws a script at several moments and sizes, to find out whether it works.
pub fn check(
    source: &str,
    properties: &Properties,
    seconds: f64,
    size: (f32, f32),
) -> Result<(), ScriptError> {
    let graphic = compiled(source)?.graphic;
    let mut whole = graphic.start();
    whole.extend(properties.clone());
    whole.insert(SOURCE.into(), source.into());
    let mut painter = Painter::new();
    for part in [0.0, 0.03, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 0.97, 1.0] {
        let moment = Moment {
            time: seconds * part,
            duration: seconds,
            width: size.0,
            height: size.1,
        };
        let node = run(&Settings::new(graphic.fields, &whole), &moment);
        let node = node.map_err(|mut e| {
            let when = format!(" (at {:.2} of {seconds} seconds)", moment.time);
            e.message.push_str(&when);
            e
        })?;
        // Also finds anything that cannot be drawn.
        let output = (160, (160.0 * size.1 / size.0).clamp(1.0, 2000.0) as u16);
        let painted = catch_unwind(AssertUnwindSafe(|| {
            painter.paint(&node, size, output, None);
        }));
        if painted.is_err() {
            return Err("this cannot be drawn. Use simpler shapes and effects"
                .to_owned()
                .into());
        }
    }
    Ok(())
}

fn engine() -> Engine {
    static STANDARD: OnceLock<StandardPackage> = OnceLock::new();
    let mut engine = Engine::new_raw();
    STANDARD
        .get_or_init(StandardPackage::new)
        .register_into_engine(&mut engine);
    engine.register_global_module(api::module());
    // Or whole numbers would be divided without asking ours.
    engine.set_fast_operators(false);
    engine.disable_symbol("eval");
    engine.set_fail_on_invalid_map_property(true);
    engine.set_max_operations(MOST_STEPS);
    engine.set_max_call_levels(32);
    engine.set_max_expr_depths(256, 256);
    engine.set_max_string_size(20_000);
    engine.set_max_array_size(5_000);
    engine.set_max_map_size(500);
    engine
}

/// Functions do not see what is outside of them in this language, which nobody
/// expects. So everything at the top becomes a constant that they can see.
///
/// Also, `|x| ..` shares the variables it uses with what is around it. As the
/// language locks them while they are read, `s.items.map(|i| s.color)` would
/// fail. So once shared they are copied when read, and cannot be changed. The
/// copy is marked as shared too, for the same to happen inside the function.
fn see_through(engine: &mut Engine, constants: HashMap<String, Dynamic>) {
    #[expect(deprecated, reason = "it is only marked so because it may change")]
    engine.on_var(move |name, _, context| {
        Ok(match context.scope().get(name) {
            Some(value) if value.is_shared() => {
                Some(value.flatten_clone().into_read_only().into_shared())
            }
            Some(_) => None,
            None => constants.get(name).cloned(),
        })
    });
}

impl Script {
    fn new(source: &str) -> Result<Self, ScriptError> {
        if source.len() > LONGEST {
            return Err("the script is too long".to_owned().into());
        }
        let mut engine = engine();
        let ast = engine.compile(source).map_err(|e| {
            let hint = match e.err_type() {
                ParseErrorType::Reserved(word) => format!(" (`{word}` cannot be used)"),
                _ => String::new(),
            };
            ScriptError {
                line: e.position().line(),
                message: format!("{}{hint}", e.err_type()),
            }
        })?;
        let is_render = |f: &rhai::ScriptFnMetadata| f.name == "render" && f.params.len() == 1;
        if !ast.iter_functions().any(|f| is_render(&f)) {
            return Err("there is no `fn render(ctx)`".to_owned().into());
        }
        let mut scope = Scope::new();
        api::start_counting();
        let ran = engine.run_ast_with_scope(&mut scope, &ast);
        ran.map_err(explain)?;
        let constants = scope
            .iter()
            .map(|(name, _, value)| (name.into(), value.flatten()));
        see_through(&mut engine, constants.collect());
        let settings = scope.get("SETTINGS");
        let graphic = schema::graphic(settings).map_err(|problem| ScriptError {
            line: line_of(source, "SETTINGS"),
            message: problem,
        })?;
        Ok(Self {
            engine,
            ast,
            graphic,
        })
    }

    fn run(&self, settings: &Settings, moment: &Moment) -> Result<Node, ScriptError> {
        let mut ctx = Map::new();
        let duration = moment.duration.max(1e-3);
        for (name, value) in [
            ("time", moment.time),
            ("duration", duration),
            ("progress", (moment.time / duration).clamp(0.0, 1.0)),
            ("width", moment.width.into()),
            ("height", moment.height.into()),
        ] {
            ctx.insert(name.into(), value.into());
        }
        let values = schema::values(self.graphic.fields, settings);
        ctx.insert("settings".into(), values.into());
        api::start_counting();
        let options = CallFnOptions::new().eval_ast(false);
        let result: Dynamic = self
            .engine
            .call_fn_with_options(options, &mut Scope::new(), &self.ast, "render", (ctx,))
            .map_err(explain)?;
        let nodes = api::pieces(&result).map_err(|problem| ScriptError {
            line: None,
            message: format!("render() has to return what to draw: {problem}"),
        })?;
        if nodes.is_empty() && !result.is_array() {
            let message = "render() returns nothing. Its last line has to be what to draw";
            return Err(message.to_owned().into());
        }
        let mut page = Node::page();
        page.content = Content::Nodes(nodes.iter().map(|n| Node::clone(n)).collect());
        Ok(page)
    }
}

fn line_of(source: &str, word: &str) -> Option<usize> {
    let line = source.lines().position(|line| line.contains(word));
    line.map(|i| i + 1)
}

/// Finds out where a script really went wrong, and says it in plain words.
fn explain(error: Box<EvalAltResult>) -> ScriptError {
    let mut error = error;
    let mut outside = Position::NONE;
    while let EvalAltResult::ErrorInFunctionCall(_, _, inner, at) = *error {
        if !at.is_none() {
            outside = at;
        }
        error = inner;
    }
    let at = error.position();
    let at = if at.is_none() { outside } else { at };
    let message = match &*error {
        EvalAltResult::ErrorRuntime(value, _) => value.to_string(),
        EvalAltResult::ErrorFunctionNotFound(call, _) => unknown_function(call),
        EvalAltResult::ErrorVariableNotFound(name, _) => {
            format!(
                "there is no variable `{name}` here. A function only sees its own variables, \
                 its parameters and what is at the top of the script"
            )
        }
        EvalAltResult::ErrorPropertyNotFound(name, _) => {
            format!(
                "there is no `{name}` in this map. Settings are in ctx.settings, and only if \
                 they are in SETTINGS"
            )
        }
        EvalAltResult::ErrorAssignmentToConstant(..)
        | EvalAltResult::ErrorNonPureMethodCallOnConstant(..) => {
            "this cannot be changed: it is a constant, or it is used in a `|x| ..` function. \
             Build lists with a `for` loop, or with what `map` returns"
                .into()
        }
        EvalAltResult::ErrorTooManyOperations(_) => {
            "the script takes too long. Use fewer or shorter loops".into()
        }
        EvalAltResult::ErrorStackOverflow(_) => "functions call each other without end".into(),
        EvalAltResult::ErrorDataTooLarge(what, _) => format!("this gets too large: {what}"),
        other => {
            let text = other.to_string();
            // The line is told separately.
            text.split(" (line ").next().unwrap_or(&text).to_owned()
        }
    };
    ScriptError {
        line: at.line(),
        message,
    }
}

/// `call` is such as `text (i64, map)`.
fn unknown_function(call: &str) -> String {
    let name = call.split(" (").next().unwrap_or(call).trim();
    if let Some(usage) = api::usage(name) {
        return format!("`{name}` is used like this: {usage}. Here it was {call}");
    }
    let is_word = name.chars().all(|c| c.is_alphanumeric() || c == '_');
    let near = api::function_names().min_by_key(|known| style::distance(known, name));
    match near.filter(|near| is_word && style::distance(near, name) <= 2) {
        Some(near) => format!("there is no function `{name}`. Did you mean `{near}`?"),
        None => format!("there is no function {call}"),
    }
}
