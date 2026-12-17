//! Markers on the timeline.

use ave_ai::{Cancel, Output};
use ave_core::markers::USUAL_COLOR;
use serde::Deserialize;
use serde_json::Value;

use crate::effects::color_of;
use crate::input::{number, object, parse, text};
use crate::{Def, Group, Toolbox, find_marker};

type Done = Result<Output, String>;

const COLOR: &str = "A color such as #22c55e, to tell kinds of markers apart";

pub const TOOLS: &[Def] = &[
    Def {
        name: "add_marker",
        group: Group::Editing,
        about: "Marks a moment on the timeline with a name, so that people find it again. Markers are only seen while editing, never in the video. Clips line up with them when people drag them. get_timeline shows the markers there are.",
        input: || {
            object(&[
                ("time*", number("Seconds on the timeline")),
                ("name", text("What is there, in a few words")),
                ("color", text(COLOR)),
            ])
        },
        run: add_marker,
        label: "Add a marker",
    },
    Def {
        name: "change_marker",
        group: Group::Editing,
        about: "Moves or renames a marker, or gives it another color. What you leave out stays.",
        input: || {
            object(&[
                ("marker*", text("The id of a marker")),
                ("time", number("Seconds on the timeline")),
                ("name", text("What is there, in a few words")),
                ("color", text(COLOR)),
            ])
        },
        run: change_marker,
        label: "Change a marker",
    },
    Def {
        name: "delete_marker",
        group: Group::Editing,
        about: "Takes a marker off the timeline. Nothing else changes.",
        input: || object(&[("marker*", text("The id of a marker"))]),
        run: delete_marker,
        label: "Delete a marker",
    },
];

#[derive(Deserialize)]
struct Add {
    time: f64,
    #[serde(default)]
    name: String,
    color: Option<String>,
}

fn add_marker(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Add { time, name, color } = parse(input)?;
    tools.edit(move |t| {
        let color = color.as_deref().map(color_of).transpose()?;
        t.add_marker(time, &name, color.unwrap_or(USUAL_COLOR))?;
        Ok(())
    })
}

#[derive(Deserialize)]
struct Change {
    marker: String,
    time: Option<f64>,
    name: Option<String>,
    color: Option<String>,
}

fn change_marker(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Change = parse(input)?;
    tools.edit(move |t| {
        let id = find_marker(t, &wish.marker)?;
        let color = wish.color.as_deref().map(color_of).transpose()?;
        t.change_marker(&id, |m| {
            m.time = wish.time.unwrap_or(m.time);
            m.color = color.unwrap_or(m.color);
            if let Some(name) = wish.name {
                m.name = name;
            }
        })?;
        Ok(())
    })
}

#[derive(Deserialize)]
struct Delete {
    marker: String,
}

fn delete_marker(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Delete { marker } = parse(input)?;
    tools.edit(move |t| {
        let id = find_marker(t, &marker)?;
        t.delete_marker(&id)?;
        Ok(())
    })
}
