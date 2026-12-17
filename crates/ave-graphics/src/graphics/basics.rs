//! Plain text, shapes and pictures.

use taffy::JustifyContent;

use crate::library::{Category, Graphic};
use crate::node::{Fit, Node, Text};
use crate::settings::{Field, Kind, Settings};

pub const ALIGN: &[(&str, &str)] = &[("left", "Left"), ("center", "Center"), ("right", "Right")];

pub const TEXT: Graphic = Graphic {
    id: "text.basic",
    name: "Text",
    category: Category::Basics,
    about: "Plain text, such as a headline, a caption or a label.",
    seconds: 5.0,
    place: [50.0, 80.0, 60.0, 10.0],
    fields: &[
        Field::new("text", "Text", Kind::LongText("")),
        Field::size("fontSize", "Size", 24.0),
        Field::color("color", "Color", "#ffffff"),
        Field::new("fontFamily", "Font", Kind::Font("sans-serif")),
        Field::new("fontWeight", "Weight", Kind::Weight("normal")),
        Field::choice(
            "fontStyle",
            "Style",
            "normal",
            &[("normal", "Upright"), ("italic", "Italic")],
        ),
        Field::choice("textAlign", "Align", "center", ALIGN),
        Field::choice(
            "verticalAlign",
            "Position",
            "center",
            &[("top", "Top"), ("center", "Middle"), ("bottom", "Bottom")],
        ),
        Field::number("lineHeight", "Line spacing", 1.2, (0.1, 5.0), 0.05),
        Field::new("shadow", "Shadow", Kind::Shadow("")),
        Field::color("backgroundColor", "Background", "transparent"),
        Field::pixels("padding", "Padding", 0.0),
        Field::pixels("borderRadius", "Corners", 0.0),
    ],
    example: r#"{
        "text": "New text", "fontSize": 48, "shadow": "2px 2px 4px rgba(0,0,0,0.9)",
        "padding": 8, "borderRadius": 4
    }"#,
    draw: |s, _| {
        let words = Text {
            italic: s.choice("fontStyle") == "italic",
            ..Text::new(s.text("text"), s.size("fontSize"), s.color("color"))
        };
        let words = words
            .font(s.text("fontFamily"))
            .weight(s.weight("fontWeight"))
            .align(s.align("textAlign"))
            .line_height(s.size("lineHeight"))
            .shadows(s.shadows("shadow"));
        let padding = s.size("padding");
        Node::page()
            .fill(s.color("backgroundColor"))
            .radius(s.size("borderRadius"))
            .padding(padding, padding)
            .clip()
            .spread(match s.choice("verticalAlign") {
                "top" => JustifyContent::FLEX_START,
                "bottom" => JustifyContent::FLEX_END,
                _ => JustifyContent::CENTER,
            })
            .child(words.node().full_width())
    },
};

const FILL: Field = Field::color("fillColor", "Fill", "transparent");
const STROKE: Field = Field::color("strokeColor", "Outline", "#ffffff");
const STROKE_WIDTH: Field = Field::pixels("strokeWidth", "Outline width", 0.0);

fn shape(s: &Settings) -> Node {
    Node::page()
        .fill(s.color("fillColor"))
        .border(s.size("strokeWidth"), s.color("strokeColor"))
}

pub const RECTANGLE: Graphic = Graphic {
    id: "shape.rect",
    name: "Rectangle",
    category: Category::Basics,
    about: "A filled or outlined rectangle. Good as a background, a divider or a simple block.",
    seconds: 5.0,
    place: [50.0, 50.0, 30.0, 20.0],
    fields: &[
        FILL,
        STROKE,
        STROKE_WIDTH,
        Field::pixels("borderRadius", "Corners", 0.0),
    ],
    example: r##"{
        "fillColor": "#3b82f680", "strokeColor": "#3b82f6", "strokeWidth": 2, "borderRadius": 8
    }"##,
    draw: |s, _| shape(s).radius(s.size("borderRadius")),
};

pub const CIRCLE: Graphic = Graphic {
    id: "shape.circle",
    name: "Circle",
    category: Category::Basics,
    about: "A filled or outlined circle or oval that fills its box.",
    seconds: 5.0,
    place: [50.0, 50.0, 15.0, 26.67],
    fields: &[FILL, STROKE, STROKE_WIDTH],
    example: r##"{ "strokeColor": "#ff0000", "strokeWidth": 6 }"##,
    draw: |s, _| shape(s).oval(),
};

pub const IMAGE: Graphic = Graphic {
    id: "image.basic",
    name: "Image",
    category: Category::Basics,
    about: "A picture from a file.",
    seconds: 5.0,
    place: [50.0, 50.0, 30.0, 30.0],
    fields: &[
        Field::new("src", "File", Kind::Picture),
        Field::choice(
            "objectFit",
            "Fit",
            "contain",
            &[
                ("contain", "Show all of it"),
                ("cover", "Fill the box"),
                ("fill", "Stretch"),
            ],
        ),
    ],
    example: "{}",
    draw: |s, _| {
        let fit = match s.choice("objectFit") {
            "cover" => Fit::Cover,
            "fill" => Fit::Fill,
            _ => Fit::Contain,
        };
        Node::picture(s.text("src"), fit).full_width().full_height()
    },
};
