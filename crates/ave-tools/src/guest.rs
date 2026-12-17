//! The tools for agents outside of the app, which can work on any project.

use ave_ai::{Cancel, Output, Tool, Tools};
use ave_core::model::{Id, Timeline};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::describe::short;
use crate::input::{check, number, object, parse, text};
use crate::projects::find_project;
use crate::{Group, Host, Toolbox, all, library, tools_without};

type Done = Result<Output, String>;

const NOT_FOR_GUESTS: [Group; 2] = [Group::Outside, Group::Helping];

const PROJECT: &str = "The id or name of another project than the chosen one, just for this";

struct Own {
    name: &'static str,
    about: &'static str,
    input: fn() -> Value,
    run: fn(&mut Toolbox, Value) -> Done,
}

/// Tools that choose the project to work on.
const OWN: &[Own] = &[
    Own {
        name: "use_project",
        about: "Chooses the project that the other tools work on from now on.",
        input: || object(&[("project*", text("The id or name of a project"))]),
        run: use_project,
    },
    Own {
        name: "create_project",
        about: "Makes an empty project and chooses it. Answers with its id.",
        input: || {
            object(&[
                ("name*", text("What to call it")),
                ("description", text("What it is about")),
                ("width", number("Pixels. Usually 1920")),
                ("height", number("Pixels. Usually 1080")),
                ("frame_rate", number("Frames per second. Usually 30")),
            ])
        },
        run: create_project,
    },
    Own {
        name: "copy_project",
        about: "Copies a project with all that is in it and its chat, and chooses the copy. Answers with the id of the copy. Use this to try something out without touching the original.",
        input: || {
            object(&[
                (
                    "project",
                    text("The id or name of a project. Without it, the chosen one"),
                ),
                ("name", text("What to call the copy")),
            ])
        },
        run: copy_project,
    },
];

/// Tools that work without a project.
const FREE: [&str; 16] = [
    "check_setup",
    "read_style_guide",
    "write_style_guide",
    "patch_style_guide",
    "change_brand_file",
    "read_site_look",
    "add_site_picture",
    "remove_brand_graphic",
    "list_workflows",
    "read_workflow",
    "search_nodes",
    "explain_node",
    "list_models",
    "search_web",
    "read_webpage",
    "read_subtitles",
];

fn takes_project(tool: &str) -> bool {
    let def = all().find(|d| d.name == tool);
    def.is_some_and(|d| d.group != Group::Projects) && !FREE.contains(&tool)
}

/// What an agent outside of the app should know.
pub fn guest_instructions() -> String {
    let shared = include_str!("instructions.md");
    let part = |heading: &str| {
        let (_, rest) = shared.split_once(heading).unwrap_or_default();
        let (part, _) = rest.split_once("\n# ").unwrap_or((rest, ""));
        format!("\n{heading}{part}")
    };
    let own = include_str!("guest.md");
    let (media, speech) = (part("# New media"), part("# What is said"));
    let (clips, seen) = (part("# Clips"), part("# What can be seen"));
    let graphics = part("# Graphics");
    let web = part("# The web");
    let style = part("# Style guides");
    let edits = part("# What makes a good edit");
    format!("{own}{style}{media}{web}{speech}{seen}{clips}{graphics}{edits}")
}

/// The tools to find and choose projects.
pub fn project_tools() -> Vec<Tool> {
    let list = all().find(|d| d.name == "list_projects");
    let list = list.map(|d| Tool {
        name: d.name,
        description: "Shows the folders and the projects in them.".into(),
        input: (d.input)(),
    });
    let own = OWN.iter().map(|own| Tool {
        name: own.name,
        description: own.about.into(),
        input: (own.input)(),
    });
    list.into_iter().chain(own).collect()
}

/// Everything that an agent outside of the app can use to edit. Plans are for
/// the chat, other programs are for agents to connect with themselves, and
/// they have helpers of their own.
pub fn guest_tools() -> Vec<Tool> {
    let mut tools = project_tools();
    for mut tool in tools_without(&NOT_FOR_GUESTS.into()) {
        if tool.name == "update_plan" || tools.iter().any(|t| t.name == tool.name) {
            continue;
        }
        if takes_project(tool.name)
            && let Some(fields) = tool.input["properties"].as_object_mut()
        {
            fields.insert("project".into(), text(PROJECT));
        }
        tools.push(tool);
    }
    tools
}

/// Runs a tool for an agent outside of the app. `project` in the toolbox is the
/// one that the agent chose, or nothing. Returns what it chose last.
pub fn run_for_guest(
    tools: &mut Toolbox,
    name: &str,
    mut input: Value,
    cancel: &Cancel,
) -> (Done, Id) {
    if let Some(own) = OWN.iter().find(|own| own.name == name) {
        let done = check(input, &(own.input)()).and_then(|input| (own.run)(tools, input));
        return (done, tools.project.clone());
    }
    let chosen = tools.project.clone();
    let mut run = || {
        if name == "update_plan" {
            return Err("There is no tool update_plan".into());
        }
        if takes_project(name) {
            let given = input.as_object_mut().and_then(|i| i.remove("project"));
            tools.project = project_for(&*tools.host, given.as_ref(), &chosen)?;
        }
        tools.run(name, input.take(), cancel)
    };
    (run(), chosen)
}

/// The project that a call is about.
pub fn project_for(host: &dyn Host, given: Option<&Value>, chosen: &str) -> Result<Id, String> {
    let given = given.and_then(Value::as_str).unwrap_or_default().trim();
    if !given.is_empty() {
        return find_project(host, given);
    }
    if chosen.is_empty() {
        return Err(
            "No project is chosen. Find one with list_projects and choose it with use_project"
                .into(),
        );
    }
    let id = chosen.to_string();
    let found = library(host, move |l| l.project(&id));
    found.map(|p| p.id).map_err(|_| {
        "The chosen project is no longer there. Choose another with use_project".into()
    })
}

/// Tells which project was chosen.
fn chose(tools: &mut Toolbox, id: Id) -> Done {
    let project = id.clone();
    let (project, timeline) = library(&*tools.host, move |l| {
        Ok((l.project(&project)?, l.open_project(&project)?.timeline))
    })?;
    let followed = {
        let project = id.clone();
        library(&*tools.host, move |l| l.project_guides(&project))?
    };
    let mut text = format!(
        "Your tools now work on project {} {:?}: {} x {}, {} frames per second, {} seconds long.",
        short(&id),
        project.name,
        timeline.width,
        timeline.height,
        timeline.frame_rate,
        crate::describe::num(timeline.duration()),
    );
    if !followed.is_empty() {
        let names: Vec<String> = followed.iter().map(|g| format!("{:?}", g.name)).collect();
        let names = names.join(" and ");
        text += &format!(
            " It follows the style guide {names}: read it with read_style_guide before you make or choose anything."
        );
    }
    tools.project = id;
    Ok(text.into())
}

/// Chooses a new project and answers in JSON, so that programs without an AI can
/// read which one it is. The id is as short as list_projects shows it.
fn made(tools: &mut Toolbox, id: Id) -> Done {
    let project = id.clone();
    let name = library(&*tools.host, move |l| l.project(&project))?.name;
    let note = chose(tools, id.clone())?.text;
    let answer = json!({"id": short(&id), "name": name, "note": note});
    Ok(answer.to_string().into())
}

fn use_project(tools: &mut Toolbox, input: Value) -> Done {
    let id = project_for(&*tools.host, input.get("project"), "")?;
    chose(tools, id)
}

#[derive(Deserialize)]
struct Create {
    name: String,
    #[serde(default)]
    description: String,
    width: Option<f64>,
    height: Option<f64>,
    frame_rate: Option<f64>,
}

fn create_project(tools: &mut Toolbox, input: Value) -> Done {
    let wish: Create = parse(input)?;
    let side = |given: Option<f64>, usual: f64| {
        let side = given.unwrap_or(usual).round();
        let fits = (16.0..=8192.0).contains(&side) && side % 2.0 == 0.0;
        fits.then_some(side as u32)
            .ok_or("Sizes are even, from 16 to 8192")
    };
    let frame_rate = wish.frame_rate.unwrap_or(30.0);
    if !(1.0..=120.0).contains(&frame_rate) {
        return Err("The frame rate is from 1 to 120".into());
    }
    let timeline = Timeline {
        width: side(wish.width, 1920.0)?,
        height: side(wish.height, 1080.0)?,
        frame_rate,
        ..Timeline::default()
    };
    let id = library(&*tools.host, move |l| {
        let id = l.create_project(&wish.name, None, &timeline)?;
        if !wish.description.trim().is_empty() {
            l.describe_project(&id, wish.description.trim())?;
        }
        Ok(id)
    })?;
    made(tools, id)
}

fn copy_project(tools: &mut Toolbox, input: Value) -> Done {
    let id = project_for(&*tools.host, input.get("project"), &tools.project)?;
    let name = input["name"].as_str().map(String::from);
    let copy = library(&*tools.host, move |l| l.clone_project(&id, name.as_deref()))?;
    made(tools, copy)
}
