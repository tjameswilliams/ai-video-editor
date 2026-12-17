//! What graphics are made of. Sizes are in project pixels.

use taffy::prelude::{auto, length, percent};
use taffy::{AlignItems, FlexDirection, JustifyContent, LengthPercentageAuto, Position, Rect};
use vello_cpu::kurbo::{Affine, BezPath, Cap, Join};
use vello_cpu::peniko::Mix;

use crate::css::{Color, Shadow};
use crate::fill::{Fill, Length};

/// A box on the page, with what is inside it.
#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    pub(crate) layout: taffy::Style,
    pub(crate) look: Look,
    pub(crate) content: Content,
}

// SAFETY: lengths in a style are numbers packed into a pointer. They are only
// followed for `calc()` lengths, which are switched off in `Cargo.toml`.
unsafe impl Send for Node {}
unsafe impl Sync for Node {}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Content {
    Nodes(Vec<Node>),
    Text(Text),
    Picture {
        file: String,
        fit: Fit,
    },
    Drawing(Drawing),
    /// Random specks, as in film. The number decides which.
    Grain(u32),
}

/// Everything about a box that does not move its neighbors.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Look {
    /// The ones after cover the ones before.
    pub fills: Vec<Fill>,
    pub border: Option<(f32, Color)>,
    /// Of each corner, clockwise from the top left. Limited to what fits, so a
    /// huge one gives round ends.
    pub radius: [f32; 4],
    pub oval: bool,
    pub shadows: Vec<Shadow>,
    pub opacity: f64,
    pub shift: (Length, Length),
    pub scale: (f64, f64),
    /// In degrees, clockwise.
    pub turn: f64,
    /// In degrees, across and down.
    pub skew: (f64, f64),
    /// What stays in place when scaling and turning.
    pub origin: (Length, Length),
    /// Hides what sticks out.
    pub clip: bool,
    /// As in CSS: how far the softness reaches.
    pub blur: f32,
    /// Shadows in the shape of what is drawn, rather than of the box.
    pub outline_shadows: Vec<Shadow>,
    /// How it mixes with what is behind it in the same graphic.
    pub mix: Mix,
    /// Only shows where this does.
    pub mask: Option<Fill>,
}

impl Default for Look {
    fn default() -> Self {
        Self {
            fills: vec![],
            border: None,
            radius: [0.0; 4],
            oval: false,
            shadows: vec![],
            opacity: 1.0,
            shift: (Length::Pixels(0.0), Length::Pixels(0.0)),
            scale: (1.0, 1.0),
            turn: 0.0,
            skew: (0.0, 0.0),
            origin: (Length::Part(0.5), Length::Part(0.5)),
            clip: false,
            blur: 0.0,
            outline_shadows: vec![],
            mix: Mix::Normal,
            mask: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Text {
    pub spans: Vec<Span>,
    /// Names to try in order, as in CSS.
    pub font: String,
    pub size: f32,
    /// 100 to 900.
    pub weight: f32,
    pub italic: bool,
    /// As a multiple of the size. Nothing means whatever the font suggests.
    pub line_height: Option<f32>,
    pub letter_spacing: f32,
    pub align: Align,
    pub shadows: Vec<Shadow>,
    pub wrap: Wrap,
    /// Gives all digits the same width, so that counting does not shake.
    pub even_digits: bool,
    pub struck: bool,
    /// Drawn around the letters, behind them.
    pub outline: Option<(f32, Color)>,
}

/// A part of a text that looks different from the rest.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Span {
    pub text: String,
    /// Gradients run over the box of the whole text.
    pub fill: Fill,
    pub size: Option<f32>,
    pub weight: Option<f32>,
    pub italic: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Align {
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Wrap {
    /// Between words, and inside words that do not fit on a line.
    Words,
    Never,
    /// One line, with dots where it was cut off.
    Cut,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fit {
    Contain,
    Cover,
    Fill,
}

/// Lines drawn on a page of their own, which is stretched over the box.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Drawing {
    pub page: (f64, f64),
    /// Fill the box, even if that changes the shape of things.
    pub stretch: bool,
    pub lines: Vec<Line>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Line {
    pub path: BezPath,
    pub fill: Fill,
    pub color: Fill,
    pub width: f64,
    /// How much of the line shows, as a length from its start.
    pub shown: Option<f64>,
    /// Lengths of line and gap, and where in those to start.
    pub dashes: Option<([f64; 2], f64)>,
    pub cap: Cap,
    pub join: Join,
    pub opacity: f64,
    pub place: Affine,
}

impl Node {
    pub(crate) fn new(layout: taffy::Style, content: Content) -> Self {
        Self {
            layout,
            look: Look::default(),
            content,
        }
    }

    /// Places what is inside it from top to bottom.
    pub(crate) fn column() -> Self {
        let layout = taffy::Style {
            display: taffy::Display::Flex,
            flex_direction: FlexDirection::Column,
            ..Default::default()
        };
        Self::new(layout, Content::Nodes(vec![]))
    }

    /// Places what is inside it from left to right.
    pub(crate) fn row() -> Self {
        let mut node = Self::column();
        node.layout.flex_direction = FlexDirection::Row;
        node
    }

    /// A column that fills the graphic's whole box.
    pub(crate) fn page() -> Self {
        Self::column().full_width().full_height()
    }

    pub(crate) fn picture(file: &str, fit: Fit) -> Self {
        let file = file.to_owned();
        Self::new(taffy::Style::default(), Content::Picture { file, fit })
    }

    pub(crate) fn drawing(page: (f64, f64), stretch: bool, lines: Vec<Line>) -> Self {
        let drawing = Drawing {
            page,
            stretch,
            lines,
        };
        Self::new(taffy::Style::default(), Content::Drawing(drawing))
    }

    // What is inside.

    pub(crate) fn child(mut self, child: Node) -> Self {
        let Content::Nodes(nodes) = &mut self.content else {
            panic!("only rows and columns have children");
        };
        nodes.push(child);
        self
    }

    pub(crate) fn children(self, children: impl IntoIterator<Item = Node>) -> Self {
        children.into_iter().fold(self, Self::child)
    }

    // Size and place.

    pub(crate) fn width(mut self, pixels: f32) -> Self {
        self.layout.size.width = length(pixels);
        self
    }

    pub(crate) fn height(mut self, pixels: f32) -> Self {
        self.layout.size.height = length(pixels);
        self
    }

    /// `part` is from 0 to 1.
    pub(crate) fn part_width(mut self, part: f64) -> Self {
        self.layout.size.width = percent(part as f32);
        self
    }

    pub(crate) fn part_height(mut self, part: f64) -> Self {
        self.layout.size.height = percent(part as f32);
        self
    }

    pub(crate) fn full_width(self) -> Self {
        self.part_width(1.0)
    }

    pub(crate) fn full_height(self) -> Self {
        self.part_height(1.0)
    }

    pub(crate) fn min_height(mut self, pixels: f32) -> Self {
        self.layout.min_size.height = length(pixels);
        self
    }

    /// Takes an equal share of the room that is left.
    pub(crate) fn grow(mut self) -> Self {
        self.layout.flex_grow = 1.0;
        self.layout.flex_basis = percent(0.0);
        self
    }

    /// Keeps its size when there is not enough room.
    pub(crate) fn firm(mut self) -> Self {
        self.layout.flex_shrink = 0.0;
        self
    }

    pub(crate) fn padding(mut self, across: f32, down: f32) -> Self {
        self.layout.padding = Rect {
            left: length(across),
            right: length(across),
            top: length(down),
            bottom: length(down),
        };
        self
    }

    /// Padding on all sides, as a part of the width of what it is in.
    pub(crate) fn part_padding(mut self, part: f32) -> Self {
        self.layout.padding = Rect {
            left: percent(part),
            right: percent(part),
            top: percent(part),
            bottom: percent(part),
        };
        self
    }

    pub(crate) fn margin(mut self, top: f32, bottom: f32) -> Self {
        self.layout.margin.top = length(top);
        self.layout.margin.bottom = length(bottom);
        self
    }

    pub(crate) fn margin_left(mut self, pixels: f32) -> Self {
        self.layout.margin.left = length(pixels);
        self
    }

    /// Space between the things inside it.
    pub(crate) fn gap(mut self, pixels: f32) -> Self {
        self.layout.gap = taffy::Size {
            width: length(pixels),
            height: length(pixels),
        };
        self
    }

    pub(crate) fn part_gap(mut self, part: f32) -> Self {
        self.layout.gap = taffy::Size {
            width: percent(part),
            height: percent(part),
        };
        self
    }

    /// Takes no room, and starts at the top left of what it is in.
    pub(crate) fn floating(mut self) -> Self {
        self.layout.position = Position::Absolute;
        let start: LengthPercentageAuto = length(0.0);
        self.layout.inset = Rect {
            left: start,
            top: start,
            right: auto(),
            bottom: auto(),
        };
        self
    }

    /// Moves on to a new row when there is no more room.
    pub(crate) fn wrapping(mut self) -> Self {
        self.layout.flex_wrap = taffy::FlexWrap::Wrap;
        self
    }

    /// Where things go along its direction.
    pub(crate) fn spread(mut self, along: JustifyContent) -> Self {
        self.layout.justify_content = along;
        self
    }

    /// Where things go across its direction.
    pub(crate) fn align(mut self, across: AlignItems) -> Self {
        self.layout.align_items = across;
        self
    }

    pub(crate) fn centered(self) -> Self {
        self.spread(JustifyContent::CENTER)
            .align(AlignItems::CENTER)
    }

    // Looks.

    pub(crate) fn fill(mut self, color: Color) -> Self {
        self.look.fills = vec![color.into()];
        self
    }

    /// Drawn inside the box, and pushes in what it holds.
    pub(crate) fn border(mut self, width: f32, color: Color) -> Self {
        if width > 0.0 {
            self.look.border = Some((width, color));
            self.layout.border = Rect::length(width);
        }
        self
    }

    pub(crate) fn radius(mut self, pixels: f32) -> Self {
        self.look.radius = [pixels; 4];
        self
    }

    pub(crate) fn oval(mut self) -> Self {
        self.look.oval = true;
        self
    }

    pub(crate) fn shadow(mut self, shadow: Shadow) -> Self {
        self.look.shadows.push(shadow);
        self
    }

    pub(crate) fn opacity(mut self, opacity: f64) -> Self {
        self.look.opacity = opacity.clamp(0.0, 1.0);
        self
    }

    pub(crate) fn shift(mut self, x: f64, y: f64) -> Self {
        self.look.shift = (Length::Pixels(x), Length::Pixels(y));
        self
    }

    pub(crate) fn scale(mut self, scale: f64) -> Self {
        self.look.scale = (scale, scale);
        self
    }

    /// Makes it narrower. `origin` is the part of its width that stays put.
    pub(crate) fn scale_across(mut self, scale: f64, origin: f64) -> Self {
        self.look.scale = (scale, 1.0);
        self.look.origin.0 = Length::Part(origin);
        self
    }

    pub(crate) fn clip(mut self) -> Self {
        self.look.clip = true;
        self
    }
}

impl Text {
    pub(crate) fn new(text: impl Into<String>, size: f32, color: Color) -> Self {
        Self {
            spans: vec![Span::new(text, color)],
            font: "sans-serif".into(),
            size,
            weight: 400.0,
            italic: false,
            line_height: None,
            letter_spacing: 0.0,
            align: Align::Left,
            shadows: vec![],
            wrap: Wrap::Words,
            even_digits: false,
            struck: false,
            outline: None,
        }
    }

    pub(crate) fn font(mut self, font: &str) -> Self {
        self.font = font.into();
        self
    }

    pub(crate) fn weight(mut self, weight: f32) -> Self {
        self.weight = weight;
        self
    }

    pub(crate) fn line_height(mut self, times: f32) -> Self {
        self.line_height = Some(times);
        self
    }

    pub(crate) fn letter_spacing(mut self, pixels: f32) -> Self {
        self.letter_spacing = pixels;
        self
    }

    pub(crate) fn align(mut self, align: Align) -> Self {
        self.align = align;
        self
    }

    pub(crate) fn shadows(mut self, shadows: Vec<Shadow>) -> Self {
        self.shadows = shadows;
        self
    }

    pub(crate) fn wrap(mut self, wrap: Wrap) -> Self {
        self.wrap = wrap;
        self
    }

    pub(crate) fn even_digits(mut self) -> Self {
        self.even_digits = true;
        self
    }

    /// With a line through it.
    pub(crate) fn struck(mut self, struck: bool) -> Self {
        self.struck = struck;
        self
    }

    pub(crate) fn node(self) -> Node {
        let mut layout = taffy::Style::default();
        if self.wrap == Wrap::Cut {
            // Lets it become narrower than its words.
            layout.overflow.x = taffy::Overflow::Hidden;
        }
        Node::new(layout, Content::Text(self))
    }
}

impl Span {
    pub(crate) fn new(text: impl Into<String>, color: Color) -> Self {
        Self {
            text: text.into(),
            fill: color.into(),
            size: None,
            weight: None,
            italic: None,
        }
    }
}

impl Line {
    pub(crate) fn new(path: BezPath, color: Color, width: f64) -> Self {
        Self {
            path,
            fill: Fill::CLEAR,
            color: color.into(),
            width,
            shown: None,
            dashes: None,
            cap: Cap::Round,
            join: Join::Round,
            opacity: 1.0,
            place: Affine::IDENTITY,
        }
    }

    pub(crate) fn straight(from: (f64, f64), to: (f64, f64), color: Color, width: f64) -> Self {
        Self::through([from, to], color, width)
    }

    pub(crate) fn through(
        points: impl IntoIterator<Item = (f64, f64)>,
        color: Color,
        width: f64,
    ) -> Self {
        let mut path = BezPath::new();
        for (i, point) in points.into_iter().enumerate() {
            if i == 0 {
                path.move_to(point);
            } else {
                path.line_to(point);
            }
        }
        Self::new(path, color, width)
    }

    pub(crate) fn shown(mut self, length: f64) -> Self {
        self.shown = Some(length);
        self
    }
}
