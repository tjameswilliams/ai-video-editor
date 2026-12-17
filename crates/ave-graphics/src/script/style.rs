//! Turns the styles in scripts into what is drawn. They have the names that
//! CSS has for them, with underscores.

use rhai::{Array, Dynamic, Map};
use taffy::prelude::{auto, length, percent};
use taffy::{
    AlignItems, FlexDirection, FlexWrap, JustifyContent, LengthPercentage, LengthPercentageAuto,
    Position,
};
use vello_cpu::kurbo::{Affine, Cap, Join, Shape};
use vello_cpu::peniko::Mix;

use crate::css::{Color, Shadow, split_outside_brackets};
use crate::fill::{Fill, Length, place};
use crate::node::{Align, Fit, Line, Look, Node, Span, Text, Wrap};

pub(super) type Result<T> = std::result::Result<T, String>;

/// Nothing needs to be larger than this, in pixels.
const LARGEST: f64 = 100_000.0;
const LARGEST_FONT: f64 = 4000.0;
/// Softer than this only takes longer.
const MOST_BLUR: f64 = 300.0;

pub(super) const BOX: &[&str] = &[
    "align_items",
    "align_self",
    "aspect_ratio",
    "background",
    "blend",
    "blur",
    "border",
    "border_radius",
    "bottom",
    "box_shadow",
    "drop_shadow",
    "flex_direction",
    "flex_grow",
    "flex_shrink",
    "flex_wrap",
    "gap",
    "height",
    "inset",
    "justify_content",
    "left",
    "margin",
    "margin_bottom",
    "margin_left",
    "margin_right",
    "margin_top",
    "mask",
    "max_height",
    "max_width",
    "min_height",
    "min_width",
    "opacity",
    "overflow",
    "padding",
    "padding_bottom",
    "padding_left",
    "padding_right",
    "padding_top",
    "position",
    "right",
    "rotate",
    "scale",
    "skew",
    "top",
    "transform_origin",
    "width",
    "x",
    "y",
];
pub(super) const TEXT: &[&str] = &[
    "color",
    "font_family",
    "font_size",
    "font_style",
    "font_weight",
    "letter_spacing",
    "line_height",
    "tabular_numbers",
    "text_align",
    "text_overflow",
    "text_shadow",
    "text_stroke",
    "text_transform",
    "white_space",
];
pub(super) const SPAN: &[&str] = &[
    "color",
    "font_size",
    "font_style",
    "font_weight",
    "text_transform",
];
pub(super) const SHAPE: &[&str] = &[
    "border_radius",
    "draw",
    "fill",
    "opacity",
    "rotate",
    "scale",
    "stroke",
    "stroke_dasharray",
    "stroke_dashoffset",
    "stroke_linecap",
    "stroke_linejoin",
    "stroke_width",
    "transform_origin",
    "x",
    "y",
];
pub(super) const GROUP: &[&str] = &["opacity", "rotate", "scale", "transform_origin", "x", "y"];

/// What to use instead of some things that exist in CSS.
const INSTEAD: &[(&str, &str)] = &[
    (
        "transform",
        "use x, y, scale, rotate, skew and transform_origin",
    ),
    ("translate", "use x and y"),
    ("filter", "use blur and drop_shadow"),
    (
        "backdrop_filter",
        "the video behind a graphic cannot be blurred, so use a see-through background",
    ),
    ("z_index", "later things in a list cover earlier ones"),
    ("display", "use row() or column()"),
    ("background_color", "use background"),
    ("background_image", "use background"),
    ("border_color", "use border, such as \"2px solid #fff\""),
    ("border_width", "use border, such as \"2px solid #fff\""),
    ("border_left", "put a thin box next to it"),
    ("border_right", "put a thin box next to it"),
    ("border_top", "put a thin box above it"),
    ("border_bottom", "put a thin box below it"),
    ("radius", "use border_radius"),
    ("size", "use font_size, or width and height"),
    ("font", "use font_family"),
    ("weight", "use font_weight"),
    ("align", "use align_items, or text_align for text"),
    ("justify", "use justify_content"),
    ("shadow", "use box_shadow, or text_shadow for text"),
    ("mix_blend_mode", "use blend"),
    ("mask_image", "use mask"),
    ("clip_path", "use overflow: \"hidden\" or mask"),
    ("flex", "use flex_grow"),
    ("grid_template_columns", "use rows and columns"),
    ("webkit_text_stroke", "use text_stroke"),
    ("font_variant_numeric", "use tabular_numbers: true"),
    ("stroke_opacity", "use a see-through color"),
    ("fill_opacity", "use a see-through color"),
    ("transition", "everything moves by being drawn for ctx.time"),
    ("animation", "everything moves by being drawn for ctx.time"),
];

/// The styles in a map, with their names as they are here.
fn styles(map: &Map) -> impl Iterator<Item = (String, &Dynamic)> {
    map.iter().map(|(name, value)| (as_here(name), value))
}

/// `fontSize` and `font-size` are `font_size`.
fn as_here(name: &str) -> String {
    let mut here = String::new();
    for c in name.chars() {
        match c {
            '-' => here.push('_'),
            c if c.is_uppercase() => {
                here.push('_');
                here.extend(c.to_lowercase());
            }
            c => here.push(c),
        }
    }
    here.trim_start_matches('_').to_owned()
}

fn unknown(name: &str, of: &str, known: &[&[&str]]) -> String {
    let all = || known.iter().flat_map(|k| k.iter());
    if let Some((_, instead)) = INSTEAD.iter().find(|(other, _)| *other == name) {
        return format!("{of} has no style `{name}`: {instead}");
    }
    let near = all().min_by_key(|k| distance(k, name));
    match near.filter(|k| distance(k, name) <= 2) {
        Some(near) => format!("{of} has no style `{name}`. Did you mean `{near}`?"),
        None => {
            let all: Vec<_> = all().copied().collect();
            format!("{of} has no style `{name}`. It has: {}", all.join(", "))
        }
    }
}

/// How many letters to change to get from one word to the other.
pub(super) fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.chars().enumerate() {
        let mut corner = row[0];
        row[0] = i + 1;
        for (j, y) in b.iter().enumerate() {
            let change = corner + usize::from(x != *y);
            corner = row[j + 1];
            row[j + 1] = change.min(row[j] + 1).min(corner + 1);
        }
    }
    row[b.len()]
}

/// Adds which style a problem is about.
fn about<T>(name: &str, result: Result<T>) -> Result<T> {
    result.map_err(|problem| format!("`{name}`: {problem}"))
}

pub(super) fn number(value: &Dynamic) -> Result<f64> {
    let number = match (value.as_float(), value.as_int()) {
        (Ok(number), _) => number,
        (_, Ok(number)) => number as f64,
        _ => return Err(format!("{} is not a number", shown(value))),
    };
    if !number.is_finite() {
        return Err("the number is endless or undefined, such as after dividing by zero".into());
    }
    Ok(number.clamp(-LARGEST, LARGEST))
}

fn positive(value: &Dynamic) -> Result<f64> {
    number(value).map(|n| n.max(0.0))
}

/// A value as it is written, for messages.
fn shown(value: &Dynamic) -> String {
    if value.is_unit() {
        return "nothing ()".into();
    }
    if value.is_string() {
        return format!("\"{value}\"");
    }
    if value.is_int() || value.is_float() || value.is_bool() {
        return value.to_string();
    }
    format!("a {}", value.type_name())
}

pub(super) fn string(value: &Dynamic) -> Result<String> {
    let text = value.clone().into_immutable_string();
    text.map(|t| t.to_string())
        .map_err(|_| format!("{} is not text in quotes", shown(value)))
}

fn list(value: &Dynamic) -> Option<Vec<Dynamic>> {
    value
        .is_array()
        .then(|| value.clone().into_array().unwrap_or_default())
}

/// Pixels as a number or like "20px", or a part like "50%".
fn size(value: &Dynamic) -> Result<Length> {
    if !value.is_string() {
        return number(value).map(Length::Pixels);
    }
    let text = string(value)?;
    let length = Length::parse(&text);
    let wrong = || format!("\"{text}\" is not a size: use a number of pixels, or \"50%\"");
    match length.ok_or_else(wrong)? {
        Length::Pixels(p) => Ok(Length::Pixels(p.clamp(-LARGEST, LARGEST))),
        Length::Part(p) => Ok(Length::Part(p.clamp(-1000.0, 1000.0))),
    }
}

fn is_auto(value: &Dynamic) -> bool {
    value.is_string() && string(value).is_ok_and(|t| t.trim() == "auto")
}

fn padding(value: &Dynamic) -> Result<LengthPercentage> {
    Ok(match size(value)? {
        Length::Pixels(pixels) => length(pixels.max(0.0) as f32),
        Length::Part(part) => percent(part.max(0.0) as f32),
    })
}

fn margin(value: &Dynamic) -> Result<LengthPercentageAuto> {
    if is_auto(value) {
        return Ok(auto());
    }
    Ok(match size(value)? {
        Length::Pixels(pixels) => length(pixels as f32),
        Length::Part(part) => percent(part as f32),
    })
}

fn dimension(value: &Dynamic) -> Result<taffy::Dimension> {
    if is_auto(value) {
        return Ok(auto());
    }
    Ok(match size(value)? {
        Length::Pixels(pixels) => length(pixels.max(0.0) as f32),
        Length::Part(part) => percent(part.max(0.0) as f32),
    })
}

fn limit(value: &Dynamic) -> Result<LengthPercentageAuto> {
    if is_auto(value) || size(value)?.of(1.0) >= 0.0 {
        return margin(value);
    }
    Ok(length(0.0))
}

/// One value for all sides, or two or four as in CSS.
fn sides<T: Copy>(value: &Dynamic, read: impl Fn(&Dynamic) -> Result<T>) -> Result<taffy::Rect<T>> {
    let all = match list(value) {
        Some(values) => values.iter().map(&read).collect::<Result<Vec<_>>>()?,
        None if value.is_string() => {
            let text = string(value)?;
            let words = text
                .split_whitespace()
                .map(|word| read(&word.to_owned().into()));
            words.collect::<Result<Vec<_>>>()?
        }
        None => vec![read(value)?],
    };
    let (top, right, bottom, left) = match all[..] {
        [all] => (all, all, all, all),
        [down, across] => (down, across, down, across),
        [top, across, bottom] => (top, across, bottom, across),
        [top, right, bottom, left] => (top, right, bottom, left),
        _ => {
            return Err(
                "give one value, [vertical, horizontal] or [top, right, bottom, left]".into(),
            );
        }
    };
    Ok(taffy::Rect {
        left,
        right,
        top,
        bottom,
    })
}

fn pair(value: &Dynamic) -> Result<(f64, f64)> {
    match list(value).as_deref() {
        Some([x, y]) => Ok((number(x)?, number(y)?)),
        Some(_) => Err("give one number, or two like [1, 0.5]".into()),
        None => number(value).map(|n| (n, n)),
    }
}

pub(super) fn fill(value: &Dynamic) -> Result<Fill> {
    if value.is_string() {
        let text = string(value)?;
        return match text.trim() {
            "none" | "" => Ok(Fill::CLEAR),
            text => Fill::parse(text),
        };
    }
    Err(format!(
        "{} is not a color, such as \"#ff5600\"",
        shown(value)
    ))
}

/// The last one given covers the others here, unlike in CSS.
fn fills(value: &Dynamic) -> Result<Vec<Fill>> {
    let mut fills = match list(value) {
        Some(values) => values.iter().map(fill).collect::<Result<Vec<_>>>()?,
        None => {
            let text = string(value)?;
            let parts = split_outside_brackets(&text, |c| c == ',');
            let parts = parts.into_iter().map(|p| fill(&p.trim().to_owned().into()));
            parts.collect::<Result<Vec<_>>>()?
        }
    };
    fills.reverse();
    Ok(fills)
}

fn shadows(value: &Dynamic) -> Result<Vec<Shadow>> {
    let text = string(value)?;
    if matches!(text.trim(), "" | "none") {
        return Ok(vec![]);
    }
    let count = split_outside_brackets(&text, |c| c == ',').len();
    let mut shadows = Shadow::parse_list(&text);
    if shadows.len() != count {
        return Err(format!(
            "\"{text}\" is not a shadow, such as \"0 4px 12px rgba(0,0,0,0.5)\""
        ));
    }
    if count > 12 {
        return Err("that is more than 12 shadows".into());
    }
    for shadow in &mut shadows {
        shadow.blur = shadow.blur.min(2.0 * MOST_BLUR as f32);
    }
    Ok(shadows)
}

/// Such as `2px solid #fff`. The order does not matter.
fn border(value: &Dynamic) -> Result<Option<(f32, Color)>> {
    let text = string(value)?;
    let (mut width, mut color) = (None, None);
    for word in split_outside_brackets(&text, char::is_whitespace) {
        match (word, Length::parse(word)) {
            ("none", _) => return Ok(None),
            ("solid", _) => {}
            (_, Some(Length::Pixels(pixels))) => width = Some(pixels.clamp(0.0, LARGEST) as f32),
            _ => {
                color = Some(Color::parse(word).ok_or_else(|| {
                    format!("\"{text}\" is not a border, such as \"2px solid #fff\"")
                })?);
            }
        }
    }
    match (width, color) {
        (Some(width), Some(color)) => Ok((width > 0.0).then_some((width, color))),
        _ => Err(format!(
            "\"{text}\" needs a width and a color, such as \"2px solid #fff\""
        )),
    }
}

/// One of some words, with dashes or underscores.
fn one_of<T: Copy>(value: &Dynamic, options: &[(&str, T)]) -> Result<T> {
    let text = string(value)?.trim().replace('_', "-").to_lowercase();
    let found = options.iter().find(|(name, _)| *name == text);
    found.map(|(_, option)| *option).ok_or_else(|| {
        let names: Vec<_> = options
            .iter()
            .map(|(name, _)| format!("\"{name}\""))
            .collect();
        format!("\"{text}\" is not one of {}", names.join(", "))
    })
}

const ALIGN: &[(&str, AlignItems)] = &[
    ("flex-start", AlignItems::FLEX_START),
    ("start", AlignItems::FLEX_START),
    ("center", AlignItems::CENTER),
    ("flex-end", AlignItems::FLEX_END),
    ("end", AlignItems::FLEX_END),
    ("stretch", AlignItems::STRETCH),
    ("baseline", AlignItems::BASELINE),
];

fn origin(value: &Dynamic) -> Result<(Length, Length)> {
    if let Some([x, y]) = list(value).as_deref() {
        return Ok((size(x)?, size(y)?));
    }
    let text = string(value)?;
    place(&text).ok_or_else(|| {
        format!("\"{text}\" is not a place: use words like \"left center\", or \"50% 100%\"")
    })
}

/// Sets one style that all nodes have. Returns whether there is such a style.
fn set_box(node: &mut Node, name: &str, value: &Dynamic) -> Result<bool> {
    let (layout, look): (_, &mut Look) = (&mut node.layout, &mut node.look);
    match name {
        "width" => layout.size.width = dimension(value)?,
        "height" => layout.size.height = dimension(value)?,
        "min_width" => layout.min_size.width = limit(value)?,
        "min_height" => layout.min_size.height = limit(value)?,
        "max_width" => layout.max_size.width = limit(value)?,
        "max_height" => layout.max_size.height = limit(value)?,
        "aspect_ratio" => layout.aspect_ratio = Some(number(value)?.max(1e-3) as f32),
        // Giving a place is enough to make it one that floats.
        "left" | "right" | "top" | "bottom" | "inset" => {
            layout.position = Position::Absolute;
            match name {
                "left" => layout.inset.left = margin(value)?,
                "right" => layout.inset.right = margin(value)?,
                "top" => layout.inset.top = margin(value)?,
                "bottom" => layout.inset.bottom = margin(value)?,
                _ => layout.inset = sides(value, margin)?,
            }
        }
        // Comes after the ones above, as they go by the alphabet.
        "position" => {
            let positions = [
                ("absolute", Position::Absolute),
                ("relative", Position::Relative),
            ];
            layout.position = one_of(value, &positions)?;
        }
        "padding" => layout.padding = sides(value, padding)?,
        "padding_left" => layout.padding.left = padding(value)?,
        "padding_right" => layout.padding.right = padding(value)?,
        "padding_top" => layout.padding.top = padding(value)?,
        "padding_bottom" => layout.padding.bottom = padding(value)?,
        "margin" => layout.margin = sides(value, margin)?,
        "margin_left" => layout.margin.left = margin(value)?,
        "margin_right" => layout.margin.right = margin(value)?,
        "margin_top" => layout.margin.top = margin(value)?,
        "margin_bottom" => layout.margin.bottom = margin(value)?,
        "gap" => {
            layout.gap = taffy::Size {
                width: padding(value)?,
                height: padding(value)?,
            }
        }
        "align_items" => layout.align_items = one_of(value, ALIGN)?,
        "align_self" => layout.align_self = Some(one_of(value, ALIGN)?),
        "justify_content" => {
            let options = [
                ("flex-start", JustifyContent::FLEX_START),
                ("start", JustifyContent::FLEX_START),
                ("center", JustifyContent::CENTER),
                ("flex-end", JustifyContent::FLEX_END),
                ("end", JustifyContent::FLEX_END),
                ("space-between", JustifyContent::SPACE_BETWEEN),
                ("space-around", JustifyContent::SPACE_AROUND),
                ("space-evenly", JustifyContent::SPACE_EVENLY),
            ];
            layout.justify_content = one_of(value, &options)?;
        }
        "flex_direction" => {
            let options = [
                ("row", FlexDirection::Row),
                ("column", FlexDirection::Column),
                ("row-reverse", FlexDirection::RowReverse),
                ("column-reverse", FlexDirection::ColumnReverse),
            ];
            layout.flex_direction = one_of(value, &options)?;
        }
        "flex_grow" => {
            layout.flex_grow = positive(value)? as f32;
            layout.flex_basis = percent(0.0);
        }
        "flex_shrink" => layout.flex_shrink = positive(value)? as f32,
        "flex_wrap" => {
            let options = [("wrap", FlexWrap::Wrap), ("nowrap", FlexWrap::NoWrap)];
            layout.flex_wrap = one_of(value, &options)?;
        }
        "background" => look.fills = fills(value)?,
        "border" => {
            look.border = border(value)?;
            layout.border = taffy::Rect::length(look.border.map_or(0.0, |(width, _)| width));
        }
        "border_radius" => match size_of_corners(value)? {
            Some(corners) => look.radius = corners,
            None => look.oval = true,
        },
        "box_shadow" => look.shadows = shadows(value)?,
        "drop_shadow" => look.outline_shadows = shadows(value)?,
        "blur" => look.blur = positive(value)?.min(MOST_BLUR) as f32,
        "opacity" => look.opacity = number(value)?.clamp(0.0, 1.0),
        "x" => look.shift.0 = size(value)?,
        "y" => look.shift.1 = size(value)?,
        "rotate" => look.turn = number(value)?,
        "scale" => look.scale = pair(value)?,
        "skew" => {
            let limit = |degrees: f64| degrees.clamp(-85.0, 85.0);
            let (x, y) = match list(value) {
                Some(_) => pair(value)?,
                None => (number(value)?, 0.0),
            };
            look.skew = (limit(x), limit(y));
        }
        "transform_origin" => look.origin = origin(value)?,
        "overflow" => {
            look.clip = one_of(value, &[("hidden", true), ("visible", false)])?;
            if look.clip {
                // Lets it become smaller than what is in it, as in CSS.
                layout.overflow = taffy::Point {
                    x: taffy::Overflow::Hidden,
                    y: taffy::Overflow::Hidden,
                };
            }
        }
        "blend" => {
            let options = [
                ("normal", Mix::Normal),
                ("screen", Mix::Screen),
                ("multiply", Mix::Multiply),
                ("overlay", Mix::Overlay),
                ("soft-light", Mix::SoftLight),
                ("hard-light", Mix::HardLight),
                ("color-dodge", Mix::ColorDodge),
                ("lighten", Mix::Lighten),
                ("darken", Mix::Darken),
            ];
            look.mix = one_of(value, &options)?;
        }
        "mask" => look.mask = Some(fill(value)?),
        _ => return Ok(false),
    }
    Ok(true)
}

/// The size of each corner, or nothing for an oval.
fn size_of_corners(value: &Dynamic) -> Result<Option<[f32; 4]>> {
    let corner = |value: &Dynamic| number(value).map(|n| n.max(0.0) as f32);
    if let Some(values) = list(value) {
        let corners = values.iter().map(corner).collect::<Result<Vec<_>>>()?;
        let corners = corners.try_into();
        return corners.map(Some).map_err(|_| {
            "give one number, or four like [top left, top right, bottom right, bottom left]".into()
        });
    }
    match size(value)? {
        Length::Pixels(pixels) => Ok(Some([pixels.max(0.0) as f32; 4])),
        Length::Part(part) if part >= 0.5 => Ok(None),
        Length::Part(_) => Err("use a number of pixels, or \"50%\" for a circle".into()),
    }
}

pub(super) fn apply(node: &mut Node, map: &Map, of: &str) -> Result<()> {
    for (name, value) in styles(map) {
        if !about(&name, set_box(node, &name, value))? {
            return Err(unknown(&name, of, &[BOX]));
        }
    }
    Ok(())
}

pub(super) fn weight(value: &Dynamic) -> Result<f32> {
    if value.is_string() {
        let names = [
            ("normal", 400.0),
            ("medium", 500.0),
            ("semibold", 600.0),
            ("bold", 700.0),
        ];
        let text = string(value)?;
        let number = text.trim().parse().ok();
        return match number {
            Some(number) => Ok(f32::clamp(number, 1.0, 1000.0)),
            None => one_of(value, &names),
        };
    }
    Ok(number(value)?.clamp(1.0, 1000.0) as f32)
}

fn font_size(value: &Dynamic) -> Result<f32> {
    match size(value)? {
        Length::Pixels(pixels) => Ok(pixels.clamp(0.1, LARGEST_FONT) as f32),
        Length::Part(_) => Err("use a number of pixels".into()),
    }
}

fn is_italic(value: &Dynamic) -> Result<bool> {
    one_of(value, &[("italic", true), ("normal", false)])
}

#[derive(Clone, Copy)]
enum Case {
    Upper,
    Lower,
    Same,
}

fn case(value: &Dynamic) -> Result<Case> {
    let cases = [
        ("uppercase", Case::Upper),
        ("lowercase", Case::Lower),
        ("none", Case::Same),
    ];
    one_of(value, &cases)
}

fn in_case(text: &mut String, case: Case) {
    match case {
        Case::Upper => *text = text.to_uppercase(),
        Case::Lower => *text = text.to_lowercase(),
        Case::Same => {}
    }
}

/// Text with some parts that have a look of their own. Parts without a color
/// get the color of the text.
pub(super) fn text(spans: Vec<(Span, bool)>, map: &Map) -> Result<Node> {
    let mut text = Text::new("", 32.0, Color::WHITE);
    let mut all = Fill::Color(Color::WHITE);
    let mut letters = Case::Same;
    // Once the size of the letters is known.
    let mut spacing: Option<Dynamic> = None;
    let mut rest = vec![];
    for (name, value) in styles(map) {
        let set = || -> Result<bool> {
            match name.as_str() {
                "color" => all = fill(value)?,
                "font_family" => text.font = string(value)?,
                "font_size" => text.size = font_size(value)?,
                "font_weight" => text.weight = weight(value)?,
                "font_style" => text.italic = is_italic(value)?,
                "line_height" => {
                    let times = positive(value)?;
                    if times > 8.0 {
                        return Err("it is a multiple of font_size, such as 1.2".into());
                    }
                    text.line_height = Some(times as f32);
                }
                "letter_spacing" => spacing = Some(value.clone()),
                "text_align" => {
                    let options = [
                        ("left", Align::Left),
                        ("center", Align::Center),
                        ("right", Align::Right),
                    ];
                    text.align = one_of(value, &options)?;
                }
                "text_shadow" => text.shadows = shadows(value)?,
                "text_stroke" => text.outline = border(value)?,
                "text_transform" => letters = case(value)?,
                "white_space" => {
                    let options = [("nowrap", Wrap::Never), ("normal", Wrap::Words)];
                    text.wrap = one_of(value, &options)?;
                }
                "text_overflow" => {
                    if one_of(value, &[("ellipsis", true), ("clip", false)])? {
                        text.wrap = Wrap::Cut;
                    }
                }
                "tabular_numbers" => {
                    text.even_digits = value.as_bool().map_err(|_| "use true or false")?;
                }
                _ => return Ok(false),
            }
            Ok(true)
        };
        let mut set = set;
        if !about(&name, set())? {
            rest.push((name, value));
        }
    }
    if let Some(value) = spacing {
        let em = match string(&value) {
            Ok(words) => words
                .trim()
                .strip_suffix("em")
                .and_then(|n| n.trim().parse::<f32>().ok()),
            Err(_) => None,
        };
        text.letter_spacing = match em.filter(|n| n.is_finite()) {
            Some(times) => times.clamp(-5.0, 50.0) * text.size,
            None => match about("letter_spacing", size(&value))? {
                Length::Pixels(pixels) => pixels as f32,
                Length::Part(_) => return Err("`letter_spacing`: use pixels, or \"0.1em\"".into()),
            },
        };
    }
    text.spans = spans
        .into_iter()
        .map(|(mut span, has_color)| {
            if !has_color {
                span.fill = all.clone();
            }
            in_case(&mut span.text, letters);
            span
        })
        .collect();
    let mut node = text.node();
    for (name, value) in rest {
        if !about(&name, set_box(&mut node, &name, value))? {
            return Err(unknown(&name, "text()", &[TEXT, BOX]));
        }
    }
    Ok(node)
}

/// Also tells whether it has a color of its own.
pub(super) fn span(text: String, map: &Map) -> Result<(Span, bool)> {
    let mut span = Span::new(text, Color::WHITE);
    let mut has_color = false;
    for (name, value) in styles(map) {
        let mut set = || -> Result<bool> {
            match name.as_str() {
                "color" => {
                    span.fill = fill(value)?;
                    has_color = true;
                }
                "font_size" => span.size = Some(font_size(value)?),
                "font_weight" => span.weight = Some(weight(value)?),
                "font_style" => span.italic = Some(is_italic(value)?),
                "text_transform" => in_case(&mut span.text, case(value)?),
                _ => return Ok(false),
            }
            Ok(true)
        };
        if !about(&name, set())? {
            return Err(unknown(&name, "span()", &[SPAN]));
        }
    }
    Ok((span, has_color))
}

/// Takes a style out that only one kind of node has.
pub(super) fn take(map: &mut Map, wanted: &str) -> Option<Dynamic> {
    let name = map.keys().find(|name| as_here(name) == wanted)?.clone();
    map.remove(&name)
}

pub(super) fn fit(value: &Dynamic) -> Result<Fit> {
    let options = [
        ("contain", Fit::Contain),
        ("cover", Fit::Cover),
        ("fill", Fit::Fill),
    ];
    about("object_fit", one_of(value, &options))
}

/// Where moving and turning puts a shape.
#[derive(Default)]
struct Placing {
    shift: (f64, f64),
    turn: f64,
    scale: Option<(f64, f64)>,
    origin: Option<(f64, f64)>,
}

impl Placing {
    fn set(&mut self, name: &str, value: &Dynamic) -> Result<bool> {
        match name {
            "x" => self.shift.0 = number(value)?,
            "y" => self.shift.1 = number(value)?,
            "rotate" => self.turn = number(value)?,
            "scale" => self.scale = Some(pair(value)?),
            "transform_origin" => {
                if !value.is_array() {
                    return Err("give a point in the drawing, such as [50, 50]".into());
                }
                self.origin = Some(pair(value)?);
            }
            _ => return Ok(false),
        }
        Ok(true)
    }

    fn finish(self, middle: (f64, f64)) -> Affine {
        let still = self.origin.unwrap_or(middle);
        let scale = self.scale.unwrap_or((1.0, 1.0));
        Affine::translate((self.shift.0 + still.0, self.shift.1 + still.1))
            * Affine::rotate(self.turn.to_radians())
            * Affine::scale_non_uniform(scale.0, scale.1)
            * Affine::translate((-still.0, -still.1))
    }
}

/// `border_radius` is left for the caller, as only rectangles have it.
pub(super) fn shape(mut line: Line, map: &Map, of: &str) -> Result<Line> {
    line.width = 1.0;
    line.cap = Cap::Butt;
    line.join = Join::Miter;
    let mut placing = Placing::default();
    let (mut drawn, mut dashes, mut dash_start) = (None, None, 0.0);
    for (name, value) in styles(map) {
        let mut set = || -> Result<bool> {
            match name.as_str() {
                "fill" => line.fill = fill(value)?,
                "stroke" => line.color = fill(value)?,
                "stroke_width" => line.width = positive(value)?,
                "stroke_linecap" => {
                    let caps = [
                        ("butt", Cap::Butt),
                        ("round", Cap::Round),
                        ("square", Cap::Square),
                    ];
                    line.cap = one_of(value, &caps)?;
                }
                "stroke_linejoin" => {
                    let joins = [
                        ("miter", Join::Miter),
                        ("round", Join::Round),
                        ("bevel", Join::Bevel),
                    ];
                    line.join = one_of(value, &joins)?;
                }
                "stroke_dasharray" => dashes = Some(pair(value)?),
                "stroke_dashoffset" => dash_start = number(value)?,
                "draw" => drawn = Some(number(value)?.clamp(0.0, 1.0)),
                "opacity" => line.opacity = number(value)?.clamp(0.0, 1.0),
                _ => return placing.set(&name, value),
            }
            Ok(true)
        };
        if !about(&name, set())? {
            return Err(unknown(&name, of, &[SHAPE]));
        }
    }
    if let Some((on, off)) = dashes {
        // Shorter ones cannot be seen, and there would be a great many.
        if on < 0.0 || off < 0.0 || on + off < 0.2 {
            return Err(
                "`stroke_dasharray`: give the lengths of line and gap, such as [4, 8]".into(),
            );
        }
        line.dashes = Some(([on, off], dash_start));
    }
    if let Some(part) = drawn.filter(|part| *part < 1.0) {
        line.shown = Some(line.path.perimeter(0.1) * part);
    }
    if line.fill.is_clear() && line.color.is_clear() && !has_paint(map) {
        return Err(format!(
            "{of} cannot be seen: give it a `fill` or a `stroke`"
        ));
    }
    line.place = placing.finish(middle(&line));
    Ok(line)
}

/// Something may be clear on purpose, such as while it fades.
fn has_paint(map: &Map) -> bool {
    styles(map).any(|(name, _)| name == "fill" || name == "stroke")
}

fn middle(line: &Line) -> (f64, f64) {
    if line.path.elements().is_empty() {
        return (0.0, 0.0);
    }
    let center = line.path.bounding_box().center();
    (center.x, center.y)
}

pub(super) fn group(map: &Map, lines: &mut [Line]) -> Result<()> {
    let mut placing = Placing::default();
    let mut opacity = 1.0;
    for (name, value) in styles(map) {
        let set = if name == "opacity" {
            number(value)
                .map(|n| opacity = n.clamp(0.0, 1.0))
                .map(|()| true)
        } else {
            placing.set(&name, value)
        };
        if !about(&name, set)? {
            return Err(unknown(&name, "group()", &[GROUP]));
        }
    }
    let boxes = lines.iter().filter(|l| !l.path.elements().is_empty());
    let reach = boxes
        .map(|l| l.place.transform_rect_bbox(l.path.bounding_box()))
        .reduce(|a, b| a.union(b));
    let middle = reach.map_or((0.0, 0.0), |r| (r.center().x, r.center().y));
    let place = placing.finish(middle);
    for line in lines {
        line.place = place * line.place;
        line.opacity *= opacity;
    }
    Ok(())
}

pub(super) fn points(value: &Array) -> Result<Vec<(f64, f64)>> {
    let point = |p: &Dynamic| match list(p).as_deref() {
        Some([x, y]) => Ok((number(x)?, number(y)?)),
        _ => Err("points are written like [[0, 0], [100, 50]]".to_owned()),
    };
    value.iter().map(point).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The lists of names are only used for messages, so they could go stale.
    #[test]
    fn every_listed_style_exists() {
        let tried: [Dynamic; 8] = [
            1.into(),
            "#fff".into(),
            "2px solid #fff".into(),
            "0 1px 2px red".into(),
            "center".into(),
            "normal".into(),
            true.into(),
            vec![Dynamic::from(4), 8.into()].into(),
        ];
        let map = |name: &str, value: &Dynamic| -> Map {
            [(name.into(), value.clone())].into_iter().collect()
        };
        let line = || Line::straight((0.0, 0.0), (9.0, 9.0), Color::WHITE, 1.0);
        let is_known = |outcome: Result<()>| !outcome.is_err_and(|e| e.contains("has no style"));
        for value in &tried {
            for name in BOX {
                let mut node = Node::row();
                assert!(
                    is_known(apply(&mut node, &map(name, value), "row()")),
                    "{name}"
                );
            }
            for name in TEXT.iter().chain(BOX) {
                assert!(
                    is_known(text(vec![], &map(name, value)).map(drop)),
                    "{name}"
                );
            }
            for name in SPAN {
                let made = span(String::new(), &map(name, value)).map(drop);
                assert!(is_known(made), "{name}");
            }
            for name in GROUP {
                assert!(is_known(group(&map(name, value), &mut [line()])), "{name}");
            }
            for name in SHAPE.iter().filter(|name| **name != "border_radius") {
                let made = shape(line(), &map(name, value), "line()").map(drop);
                assert!(is_known(made), "{name}");
            }
        }
        // And each can be set to something.
        for name in BOX {
            let more = ["absolute", "row", "wrap", "hidden", "screen"].map(Dynamic::from);
            let works = |v: &Dynamic| apply(&mut Node::row(), &map(name, v), "row()").is_ok();
            assert!(tried.iter().chain(&more).any(works), "{name}");
        }
    }

    #[test]
    fn names_may_be_written_as_in_css_or_javascript() {
        assert_eq!(as_here("fontSize"), "font_size");
        assert_eq!(as_here("font-size"), "font_size");
        assert_eq!(as_here("WebkitTextStroke"), "webkit_text_stroke");
        assert_eq!(distance("colr", "color"), 1);
        assert_eq!(distance("", "abc"), 3);
    }
}
