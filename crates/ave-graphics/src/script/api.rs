//! The functions that scripts can use, besides those of the language.

use std::cell::Cell;
use std::sync::{Arc, OnceLock};

use rhai::{Array, Dynamic, EvalAltResult, FuncRegistration, Map, Module, Shared};
use taffy::Position;
use vello_cpu::kurbo::{BezPath, Circle, Ellipse, Rect, RoundedRect, Shape as _};

use super::style::{self, Result, number, string};
use crate::css::Color;
use crate::motion;
use crate::node::{Content, Drawing, Fit, Line, Node, Span};

/// How much one drawing may hold. Plenty for anything that can be told apart.
const MOST_NODES: usize = 20_000;
const DEEPEST: usize = 60;
const MOST_LETTERS: usize = 20_000;
const MOST_POINTS: usize = 100_000;
const TOLERANCE: f64 = 0.05;

/// How each function is used, to help when it is used in another way.
const USES: &[(&str, &str)] = &[
    ("column", "column(#{ style }, [children])"),
    ("row", "row(#{ style }, [children])"),
    ("layer", "layer(#{ style }, [children])"),
    (
        "text",
        "text(\"words\", #{ style }) or text([\"words \", span(\"more\", #{ style })], #{ style })",
    ),
    ("span", "span(\"words\", #{ style })"),
    ("image", "image(file, #{ style })"),
    ("grain", "grain(#{ seed: 1, opacity: 0.1 })"),
    ("drawing", "drawing(#{ view: [width, height] }, [shapes])"),
    ("group", "group(#{ style }, [shapes])"),
    ("path", "path(\"M0 0 L10 10\", #{ style })"),
    ("circle", "circle(x, y, radius, #{ style })"),
    ("ellipse", "ellipse(x, y, radius_x, radius_y, #{ style })"),
    ("rect", "rect(x, y, width, height, #{ style })"),
    ("line", "line(x1, y1, x2, y2, #{ style })"),
    ("polyline", "polyline([[x, y], ..], #{ style })"),
    ("polygon", "polygon([[x, y], ..], #{ style })"),
    (
        "interpolate",
        "interpolate(value, [0, 1], [from, to]) or interpolate(value, [0, 1], [from, to], \"ease_out\")",
    ),
    (
        "spring",
        "spring(seconds) or spring(seconds, #{ damping: 10, stiffness: 100, mass: 1 })",
    ),
    ("ease", "ease(\"ease_out\", progress)"),
    ("clamp", "clamp(value, least, most)"),
    ("lerp", "lerp(from, to, progress)"),
    ("random", "random(seed)"),
    ("wiggle", "wiggle(seed, seconds)"),
    ("alpha", "alpha(\"#ff5600\", 0.5)"),
    ("mix", "mix(\"#ff5600\", \"#ffffff\", 0.5)"),
    ("format_number", "format_number(value, decimals)"),
];

pub(super) fn usage(function: &str) -> Option<&'static str> {
    USES.iter()
        .find(|(name, _)| *name == function)
        .map(|(_, usage)| *usage)
}

pub(super) fn function_names() -> impl Iterator<Item = &'static str> {
    USES.iter().map(|(name, _)| *name)
}

thread_local! {
    /// How many nodes the script that is running has made, copies included.
    static MADE: Cell<usize> = const { Cell::new(0) };
}

/// To be called before running a script.
pub(super) fn start_counting() {
    MADE.set(0);
}

fn count(more: usize) -> Result<()> {
    let made = MADE.get().saturating_add(more.max(1));
    MADE.set(made);
    if made > MOST_NODES {
        return Err(format!("the script makes more than {MOST_NODES} things"));
    }
    Ok(())
}

/// A node while a script passes it around.
#[derive(Clone)]
pub(super) struct Piece {
    pub node: Arc<Node>,
    /// It and everything in it.
    size: usize,
    depth: usize,
}

impl Piece {
    fn wrap(node: Node, inside: &[Piece]) -> Result<Dynamic> {
        let size = 1 + inside.iter().map(|p| p.size).sum::<usize>();
        let depth = 1 + inside.iter().map(|p| p.depth).max().unwrap_or(0);
        if depth > DEEPEST {
            return Err(format!("things are in each other more than {DEEPEST} deep"));
        }
        count(size)?;
        let node = Arc::new(node);
        Ok(Dynamic::from(Self { node, size, depth }))
    }
}

/// Shapes in a drawing.
#[derive(Clone)]
struct Shapes(Arc<Vec<Line>>);

impl Shapes {
    fn wrap(lines: Vec<Line>) -> Result<Dynamic> {
        count(lines.len())?;
        Ok(Dynamic::from(Self(Arc::new(lines))))
    }
}

/// Everything in a list, and in the lists in it. Nothing at all is skipped, so
/// that `if` without `else` can be used in a list.
fn flat<T: Clone + Send + Sync + 'static>(
    list: &Array,
    expected: &str,
    into: &mut Vec<T>,
) -> Result<()> {
    for item in list {
        if let Some(item) = item.read_lock::<T>() {
            into.push(item.clone());
        } else if let Some(items) = item.read_lock::<Array>() {
            flat(&items, expected, into)?;
        } else if !item.is_unit() {
            return Err(match item.is_string() {
                true => format!("\"{item}\" in the list is not {expected}. Put words in text()"),
                false => format!(
                    "there is a {} in the list, which is not {expected}",
                    item.type_name()
                ),
            });
        }
    }
    Ok(())
}

/// The result of a script's `render`.
pub(super) fn pieces(result: &Dynamic) -> Result<Vec<Arc<Node>>> {
    let expected = "a column(), row(), layer(), text(), image() or drawing()";
    let mut all: Vec<Piece> = vec![];
    flat(&vec![result.clone()], expected, &mut all)?;
    Ok(all.into_iter().map(|p| p.node).collect())
}

fn holder(name: &str, map: &Map, children: &Array) -> Result<Dynamic> {
    let mut node = match name {
        "row" => Node::row(),
        "layer" => {
            let mut node = Node::column();
            node.layout.position = Position::Absolute;
            node.layout.inset = taffy::Rect::zero();
            node
        }
        _ => Node::column(),
    };
    style::apply(&mut node, map, &format!("{name}()"))?;
    let expected = "a column(), row(), layer(), text(), image() or drawing()";
    let mut inside: Vec<Piece> = vec![];
    flat(children, expected, &mut inside)?;
    let nodes = inside.iter().map(|p| Node::clone(&p.node));
    node.content = Content::Nodes(nodes.collect());
    Piece::wrap(node, &inside)
}

/// Words, or a list of words and `span()`s.
fn text(words: &Dynamic, map: &Map) -> Result<Dynamic> {
    let mut spans: Vec<(Span, bool)> = vec![];
    let mut add = |part: &Dynamic| -> Result<()> {
        if let Some(span) = part.read_lock::<(Span, bool)>() {
            spans.push(span.clone());
        } else if part.is_unit() || part.is_map() || part.is_array() {
            return Err(format!("text() takes words, not a {}", part.type_name()));
        } else {
            spans.push((Span::new(part.to_string(), Color::WHITE), false));
        }
        Ok(())
    };
    match words.read_lock::<Array>() {
        Some(parts) => parts.iter().try_for_each(&mut add)?,
        None => add(words)?,
    }
    let letters: usize = spans.iter().map(|(span, _)| span.text.len()).sum();
    if letters > MOST_LETTERS {
        return Err("that is too much text".into());
    }
    // Long text takes longer to lay out.
    count(letters / 20)?;
    Piece::wrap(style::text(spans, map)?, &[])
}

fn image(file: &Dynamic, mut map: Map) -> Result<Dynamic> {
    let fit = style::take(&mut map, "object_fit");
    let fit = fit.map_or(Ok(Fit::Contain), |fit| style::fit(&fit))?;
    let mut node = Node::picture(&string(file)?, fit);
    style::apply(&mut node, &map, "image()")?;
    Piece::wrap(node, &[])
}

fn grain(mut map: Map) -> Result<Dynamic> {
    let seed = style::take(&mut map, "seed");
    let seed = seed.map_or(Ok(0.0), |seed| number(&seed))?;
    let mut node = Node::new(taffy::Style::default(), Content::Grain(seed as i64 as u32));
    // Covers everything, unless told otherwise.
    node.layout.position = Position::Absolute;
    node.layout.inset = taffy::Rect::zero();
    style::apply(&mut node, &map, "grain()")?;
    Piece::wrap(node, &[])
}

fn drawing(mut map: Map, shapes: &Array) -> Result<Dynamic> {
    let view = style::take(&mut map, "view").or_else(|| style::take(&mut map, "view_box"));
    let view = view.ok_or("drawing() needs a `view`, such as [100, 100]: its width and height")?;
    let view = view.into_array().unwrap_or_default();
    let view = view.iter().map(number).collect::<Result<Vec<_>>>()?;
    let page = match view[..] {
        [width, height] if width > 0.0 && height > 0.0 => (width, height),
        _ => return Err("`view`: give a width and height, such as [100, 100]".into()),
    };
    let stretch = style::take(&mut map, "stretch").is_some_and(|s| s.as_bool() == Ok(true));
    let mut inside: Vec<Shapes> = vec![];
    flat(
        shapes,
        "a path(), circle(), rect(), line() or other shape",
        &mut inside,
    )?;
    let lines: Vec<Line> = inside.iter().flat_map(|s| s.0.iter().cloned()).collect();
    let points: usize = lines.iter().map(|l| l.path.elements().len()).sum();
    if points > MOST_POINTS {
        return Err("the shapes have too many points".into());
    }
    count(lines.len())?;
    let mut node = Node::new(
        taffy::Style {
            size: taffy::Size {
                width: taffy::prelude::length(page.0 as f32),
                height: taffy::prelude::length(page.1 as f32),
            },
            ..Default::default()
        },
        Content::Drawing(Drawing {
            page,
            stretch,
            lines,
        }),
    );
    style::apply(&mut node, &map, "drawing()")?;
    Piece::wrap(node, &[])
}

fn group(map: &Map, shapes: &Array) -> Result<Dynamic> {
    let mut inside: Vec<Shapes> = vec![];
    flat(
        shapes,
        "a path(), circle(), rect(), line() or other shape",
        &mut inside,
    )?;
    let mut lines: Vec<Line> = inside.iter().flat_map(|s| s.0.iter().cloned()).collect();
    style::group(map, &mut lines)?;
    Shapes::wrap(lines)
}

fn shape(path: BezPath, map: &Map, of: &str) -> Result<Dynamic> {
    let line = Line::new(path, Color::CLEAR, 1.0);
    Shapes::wrap(vec![style::shape(line, map, of)?])
}

fn path(outline: &Dynamic, map: &Map) -> Result<Dynamic> {
    let text = string(outline)?;
    let path = BezPath::from_svg(&text);
    let path = path.map_err(|e| format!("\"{text}\" is not a path: {e}"))?;
    if !path.is_finite() {
        return Err("the path has endless or undefined numbers in it".into());
    }
    shape(path, map, "path()")
}

fn rect([x, y, width, height]: [f64; 4], mut map: Map) -> Result<Dynamic> {
    let radius = style::take(&mut map, "border_radius");
    let radius = radius.map_or(Ok(0.0), |r| number(&r))?.max(0.0);
    let rect = Rect::from_origin_size((x, y), (width.max(0.0), height.max(0.0)));
    let path = match radius {
        0.0 => rect.to_path(TOLERANCE),
        radius => RoundedRect::from_rect(rect, radius).to_path(TOLERANCE),
    };
    shape(path, &map, "rect()")
}

fn through(points: &Array, closed: bool, map: &Map, of: &str) -> Result<Dynamic> {
    let points = style::points(points)?;
    let mut path = BezPath::new();
    for (i, point) in points.into_iter().enumerate() {
        match i {
            0 => path.move_to(point),
            _ => path.line_to(point),
        }
    }
    if closed && !path.elements().is_empty() {
        path.close_path();
    }
    shape(path, map, of)
}

/// How something speeds up and slows down, for a part of the way from 0 to 1.
fn ease(how: &Dynamic, part: f64) -> Result<f64> {
    let part = part.clamp(0.0, 1.0);
    if let Some(curve) = how.read_lock::<Array>() {
        let curve = curve.iter().map(number).collect::<Result<Vec<_>>>()?;
        return match curve[..] {
            [x1, y1, x2, y2] => Ok(motion::bezier([x1, y1, x2, y2], part)),
            _ => Err("a curve is written like [0.16, 1, 0.3, 1]".into()),
        };
    }
    let name = string(how)?.trim().replace('-', "_").to_lowercase();
    motion::ease(&name, part).ok_or_else(|| {
        format!(
            "there is no easing \"{name}\". There is: {}, or a curve like [0.16, 1, 0.3, 1]",
            motion::EASINGS.join(", ")
        )
    })
}

fn interpolate(value: f64, from: &Array, to: &Array, how: Option<&Dynamic>) -> Result<Dynamic> {
    let from = from.iter().map(number).collect::<Result<Vec<_>>>()?;
    if from.len() < 2 || from.len() != to.len() {
        return Err("interpolate() needs two lists of the same length, of at least 2".into());
    }
    if from.windows(2).any(|w| w[0] > w[1]) {
        return Err(format!(
            "interpolate(): the first list has to go up, not {from:?}"
        ));
    }
    // The last step that has begun.
    let step = from[1..from.len() - 1]
        .iter()
        .filter(|f| value >= **f)
        .count();
    let part = motion::ramp(value, from[step], from[step + 1]);
    let part = match how {
        Some(how) => ease(how, part)?,
        None => part,
    };
    let (start, end) = (&to[step], &to[step + 1]);
    if start.is_string() {
        return mix(start, end, part);
    }
    Ok(motion::between(number(start)?, number(end)?, part).into())
}

fn color(value: &Dynamic) -> Result<Color> {
    let text = string(value)?;
    Color::parse(&text).ok_or_else(|| format!("\"{text}\" is not a color"))
}

fn mix(from: &Dynamic, to: &Dynamic, part: f64) -> Result<Dynamic> {
    let (from, to) = (color(from)?.0, color(to)?.0);
    let part = part.clamp(0.0, 1.0);
    let mixed =
        std::array::from_fn(|i| motion::between(f64::from(from[i]), f64::from(to[i]), part) as f32);
    Ok(Color(mixed).css().into())
}

fn spring(time: f64, how: &Map) -> Result<f64> {
    let names = ["damping", "stiffness", "mass"];
    if let Some(other) = how.keys().find(|k| !names.contains(&k.as_str())) {
        return Err(format!(
            "spring() has no `{other}`. It has: {}",
            names.join(", ")
        ));
    }
    let get = |name: &str, usual: f64| how.get(name).map_or(Ok(usual), number);
    let mass = get("mass", 1.0)?.max(0.01);
    let damping = get("damping", 10.0)?.max(0.1) / mass;
    let stiffness = get("stiffness", 100.0)?.max(0.1) / mass;
    Ok(motion::spring(time, damping, stiffness))
}

/// The same for the same seed, from 0 to 1.
fn random(seed: &str) -> f64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in seed.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
    }
    // Spreads seeds that are close to each other.
    hash = (hash ^ (hash >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    hash = (hash ^ (hash >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    (hash >> 11) as f64 / (1u64 << 53) as f64
}

/// Wanders smoothly between -1 and 1, about once per second.
fn wiggle(seed: &str, time: f64) -> f64 {
    let at = |second: f64| random(&format!("{seed}/{second}")) * 2.0 - 1.0;
    let (second, part) = (time.floor(), time.fract().rem_euclid(1.0));
    let smooth = part * part * (3.0 - 2.0 * part);
    motion::between(at(second), at(second + 1.0), smooth)
}

/// With a comma between thousands.
fn format_number(value: f64, decimals: i64) -> String {
    let text = format!("{:.*}", decimals.clamp(0, 10) as usize, value.abs());
    let (whole, rest) = text.split_at(text.find('.').unwrap_or(text.len()));
    let mut out = String::new();
    for (i, digit) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(digit);
    }
    let is_zero = text.chars().all(|c| matches!(c, '0' | '.'));
    let sign = if value < 0.0 && !is_zero { "-" } else { "" };
    format!("{sign}{out}{rest}")
}

type Outcome = std::result::Result<Dynamic, Box<EvalAltResult>>;

fn outcome(result: Result<impl Into<Dynamic>>) -> Outcome {
    result.map(Into::into).map_err(Into::into)
}

/// Made once, and shared by all scripts.
pub(super) fn module() -> Shared<Module> {
    static MODULE: OnceLock<Shared<Module>> = OnceLock::new();
    Shared::clone(MODULE.get_or_init(|| {
        let mut module = Module::new();
        register(&mut module);
        module.build_index();
        module.into()
    }))
}

fn register(module: &mut Module) {
    let m = module;
    macro_rules! add {
        ($name:expr, $function:expr) => {
            FuncRegistration::new($name)
                .in_global_namespace()
                .set_into_module(m, $function);
        };
    }
    for name in ["column", "row", "layer"] {
        add!(name, move || outcome(holder(name, &Map::new(), &vec![])));
        add!(name, move |s: Map| outcome(holder(name, &s, &vec![])));
        add!(name, move |c: Array| outcome(holder(name, &Map::new(), &c)));
        add!(name, move |s: Map, c: Array| outcome(holder(name, &s, &c)));
    }
    add!("text", |w: Dynamic| outcome(text(&w, &Map::new())));
    add!("text", |w: Dynamic, s: Map| outcome(text(&w, &s)));
    add!("span", |w: Dynamic, s: Map| -> Outcome {
        let span = style::span(w.to_string(), &s);
        outcome(span.map(Dynamic::from))
    });
    add!("image", |f: Dynamic, s: Map| outcome(image(&f, s)));
    add!("image", |f: Dynamic| outcome(image(&f, Map::new())));
    add!("grain", |s: Map| outcome(grain(s)));
    add!("drawing", |s: Map, shapes: Array| outcome(drawing(
        s, &shapes
    )));

    add!("group", |s: Map, shapes: Array| outcome(group(&s, &shapes)));
    add!("path", |d: Dynamic, s: Map| outcome(path(&d, &s)));
    add!("circle", |x: Dynamic, y: Dynamic, r: Dynamic, s: Map| {
        let make = || {
            let circle = Circle::new((number(&x)?, number(&y)?), number(&r)?.max(0.0));
            shape(circle.to_path(TOLERANCE), &s, "circle()")
        };
        outcome(make())
    });
    add!("ellipse", |x: Dynamic,
                     y: Dynamic,
                     rx: Dynamic,
                     ry: Dynamic,
                     s: Map| {
        let make = || {
            let radii = (number(&rx)?.max(0.0), number(&ry)?.max(0.0));
            let ellipse = Ellipse::new((number(&x)?, number(&y)?), radii, 0.0);
            shape(ellipse.to_path(TOLERANCE), &s, "ellipse()")
        };
        outcome(make())
    });
    add!("rect", |x: Dynamic,
                  y: Dynamic,
                  w: Dynamic,
                  h: Dynamic,
                  s: Map| {
        let make = || rect([number(&x)?, number(&y)?, number(&w)?, number(&h)?], s);
        outcome(make())
    });
    add!("line", |x1: Dynamic,
                  y1: Dynamic,
                  x2: Dynamic,
                  y2: Dynamic,
                  s: Map| {
        let make = || {
            let mut path = BezPath::new();
            path.move_to((number(&x1)?, number(&y1)?));
            path.line_to((number(&x2)?, number(&y2)?));
            shape(path, &s, "line()")
        };
        outcome(make())
    });
    add!("polyline", |p: Array, s: Map| outcome(through(
        &p,
        false,
        &s,
        "polyline()"
    )));
    add!("polygon", |p: Array, s: Map| outcome(through(
        &p,
        true,
        &s,
        "polygon()"
    )));

    add!("interpolate", |v: Dynamic, from: Array, to: Array| {
        outcome(number(&v).and_then(|v| interpolate(v, &from, &to, None)))
    });
    add!("interpolate", |v: Dynamic,
                         from: Array,
                         to: Array,
                         how: Dynamic| {
        outcome(number(&v).and_then(|v| interpolate(v, &from, &to, Some(&how))))
    });
    add!("spring", |t: Dynamic| outcome(
        number(&t).and_then(|t| spring(t, &Map::new()))
    ));
    add!("spring", |t: Dynamic, how: Map| outcome(
        number(&t).and_then(|t| spring(t, &how))
    ));
    add!("ease", |how: Dynamic, part: Dynamic| outcome(
        number(&part).and_then(|p| ease(&how, p))
    ));
    add!("clamp", |v: Dynamic, least: Dynamic, most: Dynamic| {
        let clamp = || {
            let (least, most) = (number(&least)?, number(&most)?);
            Ok(number(&v)?.max(least).min(most.max(least)))
        };
        outcome(clamp())
    });
    add!("lerp", |from: Dynamic, to: Dynamic, part: Dynamic| {
        let lerp = || {
            Ok(motion::between(
                number(&from)?,
                number(&to)?,
                number(&part)?,
            ))
        };
        outcome(lerp())
    });
    add!("random", |seed: Dynamic| random(&seed.to_string()));
    add!("wiggle", |seed: Dynamic, time: Dynamic| {
        outcome(number(&time).map(|time| wiggle(&seed.to_string(), time)))
    });
    add!("alpha", |c: Dynamic, part: Dynamic| {
        let fade = || Ok(color(&c)?.faded(number(&part)?.clamp(0.0, 1.0)).css());
        outcome(fade())
    });
    add!("mix", |from: Dynamic, to: Dynamic, part: Dynamic| {
        outcome(number(&part).and_then(|p| mix(&from, &to, p)))
    });
    add!("format_number", |v: Dynamic, decimals: i64| {
        outcome(number_of_any_size(&v).map(|v| format_number(v, decimals)))
    });
    add!("format_number", |v: Dynamic| {
        outcome(number_of_any_size(&v).map(|v| format_number(v, 0)))
    });

    // Half of three is one and a half, also for whole numbers.
    add!("/", |a: i64, b: i64| a as f64 / b as f64);
    add!("min", |a: i64, b: f64| b.min(a as f64));
    add!("min", |a: f64, b: i64| a.min(b as f64));
    add!("max", |a: i64, b: f64| b.max(a as f64));
    add!("max", |a: f64, b: i64| a.max(b as f64));
    macro_rules! also_whole {
        ($($name:literal => $function:expr),*) => {
            $(add!($name, |x: i64| { let f: fn(f64) -> f64 = $function; f(x as f64) });)*
        };
    }
    also_whole!(
        "sin" => f64::sin, "cos" => f64::cos, "tan" => f64::tan, "sqrt" => f64::sqrt,
        "exp" => f64::exp, "ln" => f64::ln, "floor" => f64::floor, "ceiling" => f64::ceil,
        "round" => f64::round
    );
    add!("ceil", |x: f64| x.ceil());
    add!("ceil", |x: i64| x as f64);
    add!("pow", |a: Dynamic, b: Dynamic| {
        outcome(number(&a).and_then(|a| Ok(a.powf(number(&b)?))))
    });
    m.set_var("PI", std::f64::consts::PI);
    m.set_var("TAU", std::f64::consts::TAU);
}

/// Numbers to show may be larger than sizes can be.
fn number_of_any_size(value: &Dynamic) -> Result<f64> {
    match (value.as_float(), value.as_int()) {
        (Ok(number), _) if number.is_finite() => Ok(number),
        (_, Ok(number)) => Ok(number as f64),
        _ => number(value),
    }
}
