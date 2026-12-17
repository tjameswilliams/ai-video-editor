//! The projects in the library and the folders they are in.

use ave_ai::{Cancel, Output};
use ave_core::model::Id;
use ave_store::{Folder, Library, Project};
use serde::Deserialize;
use serde_json::Value;

use crate::describe::short;
use crate::input::{object, parse, text};
use crate::{Def, Group, Host, Toolbox, find, library};

type Done = Result<Output, String>;

/// Projects that are told about in one go.
const MOST_PROJECTS: usize = 200;
/// What stands for being in no folder.
const TOP: &str = "top level";

pub const TOOLS: &[Def] = &[
    Def {
        name: "list_projects",
        group: Group::Projects,
        about: "Shows the folders and the projects in them. You can only edit the one you work on, but you can rename and move all of them.",
        input: || {
            object(&[(
                "search",
                text("Only projects with these words in their name or description"),
            )])
        },
        run: list_projects,
        label: "Read the project list",
    },
    Def {
        name: "change_project",
        group: Group::Projects,
        about: "Renames a project, describes it, or moves it to another folder. Only what you give is changed. People cannot undo this with one click, so do it only when they ask. Projects cannot be deleted with tools.",
        input: || {
            object(&[
                (
                    "project",
                    text("The id or name of a project. Without it, the one you work on"),
                ),
                ("name", text("The new name")),
                ("description", text("What it is about")),
                (
                    "folder",
                    text(
                        "The id or name of the folder to move it to, or \"top level\" to take it out of its folder",
                    ),
                ),
            ])
        },
        run: change_project,
        label: "Change a project",
    },
    Def {
        name: "create_folder",
        group: Group::Projects,
        about: "Makes a folder for projects.",
        input: || {
            object(&[
                ("name*", text("What to call it")),
                (
                    "inside",
                    text(
                        "The id or name of the folder to make it in. Without it, at the top level",
                    ),
                ),
            ])
        },
        run: create_folder,
        label: "Make a folder",
    },
    Def {
        name: "change_folder",
        group: Group::Projects,
        about: "Renames a folder or moves it into another one. Only what you give is changed.",
        input: || {
            object(&[
                ("folder*", text("The id or name of a folder")),
                ("name", text("The new name")),
                (
                    "inside",
                    text("The id or name of the folder to move it into, or \"top level\""),
                ),
            ])
        },
        run: change_folder,
        label: "Change a folder",
    },
    Def {
        name: "delete_folder",
        group: Group::Projects,
        about: "Deletes a folder. The projects and folders in it are kept and move to the top level.",
        input: || object(&[("folder*", text("The id or name of a folder"))]),
        run: delete_folder,
        label: "Delete a folder",
    },
];

/// Everything there is, as it was a moment ago.
struct All {
    projects: Vec<Project>,
    folders: Vec<Folder>,
}

impl All {
    fn read(tools: &Toolbox) -> Result<Self, String> {
        tools.library(|l| {
            Ok(Self {
                projects: l.projects()?,
                folders: l.folders()?,
            })
        })
    }

    /// A folder by its id, the start of it, or its name. None for the top level.
    fn folder(&self, given: &str) -> Result<Option<Id>, String> {
        if given.trim().is_empty() || given.trim().eq_ignore_ascii_case(TOP) {
            return Ok(None);
        }
        let named = self.folders.iter().map(|f| (&f.id, f.name.as_str()));
        by_name("folder", given, named).map(Some)
    }

    fn real_folder(&self, given: &str) -> Result<Id, String> {
        let folder = self.folder(given)?;
        folder.ok_or_else(|| "`folder` has to be a folder".to_string())
    }

    fn project(&self, given: &str) -> Result<Id, String> {
        let named = self.projects.iter().map(|p| (&p.id, p.name.as_str()));
        by_name("project", given, named)
    }

    fn folder_name(&self, id: Option<&Id>) -> String {
        let folder = self.folders.iter().find(|f| Some(&f.id) == id);
        folder.map_or(TOP.into(), |f| {
            format!("folder {} {:?}", short(&f.id), f.name)
        })
    }

    fn project_line(&self, id: &str, current: &str) -> Option<String> {
        let project = self.projects.iter().find(|p| p.id == id)?;
        let mut line = format!("Project {} {:?}", short(id), project.name);
        if id == current {
            line += ", the one you work on";
        }
        if !project.description.is_empty() {
            line += &format!(": {}", project.description.replace('\n', " "));
        }
        Some(line)
    }

    /// Adds the lines of what is in a folder. With `only`, just these projects
    /// and the folders around them.
    fn tell(&self, folder: Option<&Id>, depth: usize, only: &Search, lines: &mut Vec<String>) {
        let indent = "  ".repeat(depth);
        for inner in self.folders.iter().filter(|f| f.parent.as_ref() == folder) {
            let heading = lines.len();
            lines.push(format!(
                "{indent}Folder {} {:?}",
                short(&inner.id),
                inner.name
            ));
            self.tell(Some(&inner.id), depth + 1, only, lines);
            if !only.words.is_empty() && lines.len() == heading + 1 {
                lines.pop();
            }
        }
        for project in self.projects.iter().filter(|p| p.folder.as_ref() == folder) {
            if only.finds(project)
                && let Some(line) = self.project_line(&project.id, only.current)
            {
                lines.push(format!("{indent}{line}"));
            }
        }
    }
}

struct Search<'a> {
    words: Vec<String>,
    current: &'a str,
}

impl Search<'_> {
    fn finds(&self, project: &Project) -> bool {
        let text = format!("{}\n{}", project.name, project.description).to_lowercase();
        self.words.iter().all(|word| text.contains(word))
    }
}

/// A project by its name, its id or the start of that.
pub(crate) fn find_project(host: &dyn Host, given: &str) -> Result<Id, String> {
    let projects = library(host, |l| l.projects())?;
    let folders = vec![];
    All { projects, folders }.project(given)
}

/// What a name, an id or the start of one stands for.
fn by_name<'a>(
    what: &str,
    given: &str,
    all: impl Iterator<Item = (&'a Id, &'a str)> + Clone,
) -> Result<Id, String> {
    let same = |(_, name): &(&Id, &str)| name.to_lowercase() == given.trim().to_lowercase();
    let mut named = all.clone().filter(same);
    match (named.next(), named.next()) {
        (Some((id, _)), None) => return Ok(id.clone()),
        (Some(_), Some(_)) => {
            return Err(format!(
                "More than one {what} is called {given}. Use its id from list_projects"
            ));
        }
        (None, _) => {}
    }
    let id = find(what, given, all.map(|(id, _)| id));
    id.map_err(|e| e.0.replace("get_timeline", "list_projects"))
}

/// Makes a change and tells about a folder or project as it is then.
fn change<T: Send + 'static>(
    tools: &Toolbox,
    work: impl FnOnce(&mut Library) -> ave_store::Result<T> + Send + 'static,
) -> Result<(T, All), String> {
    let done = tools.library(work)?;
    Ok((done, All::read(tools)?))
}

#[derive(Deserialize)]
struct ListProjects {
    #[serde(default)]
    search: String,
}

fn list_projects(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let ListProjects { search } = parse(input)?;
    let search = search.to_lowercase();
    let search = Search {
        words: search.split_whitespace().map(String::from).collect(),
        current: &tools.project,
    };
    let mut lines = vec![];
    All::read(tools)?.tell(None, 0, &search, &mut lines);
    if lines.is_empty() {
        return Ok("No project fits.".to_string().into());
    }
    let more = lines.len().saturating_sub(MOST_PROJECTS);
    lines.truncate(MOST_PROJECTS);
    if more > 0 {
        lines.push(format!("And {more} more. Use `search` to find them"));
    }
    Ok(lines.join("\n").into())
}

#[derive(Deserialize)]
struct ChangeProject {
    project: Option<String>,
    name: Option<String>,
    description: Option<String>,
    folder: Option<String>,
}

fn change_project(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: ChangeProject = parse(input)?;
    let all = All::read(tools)?;
    let id = match &wish.project {
        Some(given) => all.project(given)?,
        None if tools.project.is_empty() => return Err("Say which `project`".into()),
        None => tools.project.clone(),
    };
    let folder = wish.folder.map(|f| all.folder(&f)).transpose()?;
    let project = id.clone();
    let ((), all) = change(tools, move |l| {
        if let Some(name) = wish.name {
            l.rename_project(&project, &name)?;
        }
        if let Some(description) = wish.description {
            l.describe_project(&project, description.trim())?;
        }
        if let Some(folder) = folder {
            l.move_project(&project, folder.as_deref())?;
        }
        Ok(())
    })?;
    let line = all.project_line(&id, &tools.project);
    let folder = all.projects.iter().find(|p| p.id == id);
    let folder = all.folder_name(folder.and_then(|p| p.folder.as_ref()));
    let line = line.ok_or("The project is no longer there")?;
    Ok(format!("{line}\nIt is in: {folder}").into())
}

#[derive(Deserialize)]
struct CreateFolder {
    name: String,
    inside: Option<String>,
}

fn create_folder(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let CreateFolder { name, inside } = parse(input)?;
    let parent = All::read(tools)?.folder(&inside.unwrap_or_default())?;
    let (id, all) = change(tools, move |l| l.create_folder(&name, parent.as_deref()))?;
    Ok(tell_folder(&all, &id).into())
}

#[derive(Deserialize)]
struct ChangeFolder {
    folder: String,
    name: Option<String>,
    inside: Option<String>,
}

fn change_folder(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: ChangeFolder = parse(input)?;
    let all = All::read(tools)?;
    let id = all.real_folder(&wish.folder)?;
    let inside = wish.inside.map(|f| all.folder(&f)).transpose()?;
    if wish.name.as_ref().is_some_and(|n| n.trim().is_empty()) {
        return Err("`name` cannot be empty".into());
    }
    let folder = id.clone();
    let ((), all) = change(tools, move |l| {
        // Only moving can be refused now, so it is done first.
        if let Some(inside) = inside {
            l.move_folder(&folder, inside.as_deref())?;
        }
        if let Some(name) = wish.name {
            l.rename_folder(&folder, &name)?;
        }
        Ok(())
    })?;
    Ok(tell_folder(&all, &id).into())
}

fn tell_folder(all: &All, id: &Id) -> String {
    let parent = all.folders.iter().find(|f| f.id == *id);
    let parent = parent.and_then(|f| f.parent.as_ref());
    let (folder, parent) = (all.folder_name(Some(id)), all.folder_name(parent));
    format!("The {folder}\nIt is in: {parent}")
}

#[derive(Deserialize)]
struct DeleteFolder {
    folder: String,
}

fn delete_folder(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let DeleteFolder { folder } = parse(input)?;
    let all = All::read(tools)?;
    let id = all.real_folder(&folder)?;
    let name = all.folder_name(Some(&id));
    tools.library(move |l| l.delete_folder(&id))?;
    Ok(format!("Deleted the {name}. What was in it is at the top level now").into())
}
