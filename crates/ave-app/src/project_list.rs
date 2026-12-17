//! The list of projects and the folders they are in.

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::rc::Rc;

use ave_core::model::Id;
use ave_store::{Folder, Project};
use gpui_kit::accesskit::Role;
use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{ContextMenuExt, PopupMenu, PopupMenuItem};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Icon, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, App, Context, DragMoveEvent, Entity, EventEmitter, FocusHandle, FontWeight, Pixels,
    Point, PromptButton, PromptLevel, ScrollStrategy, SharedString, Subscription, TestSupportExt,
    UniformListScrollHandle, Window, div, px, rgb, uniform_list,
};

use crate::Cancel;
use crate::ai::Ai;
use crate::chats::Chats;
use crate::exporter::Exporter;
use crate::listener::Listener;
use crate::maker::Maker;
use crate::session::Session;
use crate::theme::{self, faded};
use crate::viewer::Viewer;
use crate::works::Works;
use crate::zoomer::Zoomer;

pub const ROW: Pixels = px(26.0);
const INDENT: f32 = 14.0;

/// What goes on in the projects, which ends when one is deleted.
pub struct Others {
    pub chats: Entity<Chats>,
    pub ai: Entity<Ai>,
    pub exporter: Entity<Exporter>,
    pub maker: Entity<Maker>,
    pub listener: Entity<Listener>,
    pub viewer: Entity<Viewer>,
    pub zoomer: Entity<Zoomer>,
    pub works: Entity<Works>,
}

pub struct ProjectList {
    session: Entity<Session>,
    pub chats: Entity<Chats>,
    ai: Entity<Ai>,
    exporter: Entity<Exporter>,
    maker: Entity<Maker>,
    listener: Entity<Listener>,
    viewer: Entity<Viewer>,
    zoomer: Entity<Zoomer>,
    works: Entity<Works>,
    window_focus: FocusHandle,
    search: Entity<InputState>,
    /// Folders that people opened or closed. The others are closed, except
    /// around the open project.
    folded: HashMap<Id, bool>,
    renaming: Option<Renaming>,
    /// Where the dragged row would go now, to show it.
    target: Option<Target>,
    scroll: UniformListScrollHandle,
    /// The open project when the list was drawn last, to scroll to a new one.
    shown: Option<Id>,
    _subscriptions: Vec<Subscription>,
}

struct Renaming {
    item: Item,
    input: Entity<InputState>,
    _subscription: Subscription,
}

/// Something in the list. Also what is dragged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Item {
    Project(Id),
    Folder(Id),
}

/// A folder to drop something in, or the top level.
type Target = Option<Id>;

pub enum Event {
    /// A new project is wanted, in this folder or at the top level.
    New(Option<Id>),
    /// The settings of the open project are wanted.
    Settings,
}

impl EventEmitter<Event> for ProjectList {}

#[derive(Debug, Clone, PartialEq)]
enum Row {
    Folder {
        id: Id,
        name: String,
        depth: usize,
        is_open: bool,
        /// Projects in it, also those in folders inside it.
        count: usize,
        is_working: bool,
    },
    Project {
        project: Project,
        depth: usize,
    },
    /// Stands in an open folder that has nothing in it.
    Nothing {
        folder: Id,
        depth: usize,
    },
}

impl Row {
    /// Where something goes that is dropped on this row.
    fn target(&self) -> Target {
        match self {
            Self::Folder { id, .. } => Some(id.clone()),
            Self::Project { project, .. } => project.folder.clone(),
            Self::Nothing { folder, .. } => Some(folder.clone()),
        }
    }
}

/// What to list: folders first, then the projects that are in none.
struct Tree<'a> {
    folders: &'a [Folder],
    projects: Vec<&'a Project>,
    is_open: &'a dyn Fn(&str) -> bool,
    is_working: &'a dyn Fn(&str) -> bool,
    is_searching: bool,
}

impl<'a> Tree<'a> {
    fn rows(&self) -> Vec<Row> {
        self.inside(None, 0).0
    }

    /// The rows of what is in a folder, how many projects those are, and whether
    /// the AI works on one.
    fn inside(&self, folder: Option<&str>, depth: usize) -> (Vec<Row>, usize, bool) {
        let (mut rows, mut count, mut is_working) = (vec![], 0, false);
        for inner in self
            .folders
            .iter()
            .filter(|f| f.parent.as_deref() == folder)
        {
            let (mut held, amount, works) = self.inside(Some(&inner.id), depth + 1);
            if self.is_searching && amount == 0 {
                continue;
            }
            let is_open = self.is_searching || (self.is_open)(&inner.id);
            rows.push(Row::Folder {
                id: inner.id.clone(),
                name: inner.name.clone(),
                depth,
                is_open,
                count: amount,
                is_working: works,
            });
            if is_open && held.is_empty() {
                held.push(Row::Nothing {
                    folder: inner.id.clone(),
                    depth: depth + 1,
                });
            }
            if is_open {
                rows.append(&mut held);
            }
            count += amount;
            is_working |= works;
        }
        let here = self
            .projects
            .iter()
            .filter(|p| p.folder.as_deref() == folder);
        for &project in here {
            count += 1;
            is_working |= (self.is_working)(&project.id);
            rows.push(Row::Project {
                project: project.clone(),
                depth,
            });
        }
        (rows, count, is_working)
    }
}

/// Whether every word of a search is in a name.
fn matches(name: &str, search: &str) -> bool {
    let (name, search) = (name.to_lowercase(), search.to_lowercase());
    search.split_whitespace().all(|word| name.contains(word))
}

/// What is under the pointer while something is dragged.
struct Dragged(SharedString);

impl Render for Dragged {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px_2()
            .py_1()
            .rounded(px(4.0))
            .bg(rgb(theme::RAISED))
            .border_1()
            .border_color(rgb(theme::LINE_STRONG))
            .text_sm()
            .text_color(rgb(theme::TEXT))
            .child(self.0.clone())
    }
}

impl ProjectList {
    pub fn new(
        session: Entity<Session>,
        others: Others,
        window_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let Others {
            chats,
            ai,
            exporter,
            maker,
            listener,
            viewer,
            zoomer,
            works,
        } = others;
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search projects"));
        let typed = cx.subscribe_in(&search, window, |this, _, event, window, cx| match event {
            InputEvent::Change => {
                this.scroll.scroll_to_item(0, ScrollStrategy::Top);
                cx.notify();
            }
            InputEvent::PressEnter { .. } => this.open_first(window, cx),
            InputEvent::Focus | InputEvent::Blur => {}
        });
        Self {
            _subscriptions: vec![
                typed,
                cx.observe(&session, |_, _, cx| cx.notify()),
                cx.observe(&chats, |_, _, cx| cx.notify()),
            ],
            session,
            chats,
            ai,
            exporter,
            maker,
            listener,
            viewer,
            zoomer,
            works,
            window_focus,
            search,
            folded: HashMap::new(),
            renaming: None,
            target: None,
            scroll: UniformListScrollHandle::new(),
            shown: None,
        }
    }

    pub fn focus_search(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.search.update(cx, |s, cx| {
            s.focus(window, cx);
            s.select_all(window, cx);
        });
    }

    fn rows(&self, cx: &App) -> Vec<Row> {
        let session = self.session.read(cx);
        let chats = self.chats.read(cx);
        let search = self.search.read(cx).value();
        let open = session.open.as_ref().map(|o| o.id.as_str());
        let current = session
            .projects
            .iter()
            .find(|p| Some(p.id.as_str()) == open);
        let around = session.folders_around(current.and_then(|p| p.folder.as_deref()));
        let around: HashSet<&str> = around.into_iter().map(|f| f.id.as_str()).collect();
        let found = session
            .projects
            .iter()
            .filter(|p| matches(&p.name, &search));
        Tree {
            folders: &session.folders,
            projects: found.collect(),
            is_open: &|id| {
                let chosen = self.folded.get(id).map(|folded| !folded);
                chosen.unwrap_or_else(|| around.contains(id))
            },
            is_working: &|id| chats.is_working(id),
            is_searching: !search.trim().is_empty(),
        }
        .rows()
    }

    fn open(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.session.update(cx, |s, cx| s.open_project(id, cx));
        self.window_focus.focus(window, cx);
    }

    /// Opens the first project that was found.
    fn open_first(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let first = self.rows(cx).into_iter().find_map(|row| match row {
            Row::Project { project, .. } => Some(project.id),
            _ => None,
        });
        if let Some(id) = first {
            self.open(&id, window, cx);
        }
    }

    fn create_folder(&mut self, parent: Option<Id>, window: &mut Window, cx: &mut Context<Self>) {
        self.search.update(cx, |s, cx| s.set_value("", window, cx));
        let created = self
            .session
            .update(cx, |s, cx| s.create_folder(parent.as_deref(), cx));
        let Some(id) = created else { return };
        self.folded.extend(parent.map(|parent| (parent, false)));
        let new = Item::Folder(id);
        self.rename(new.clone(), window, cx);
        let is_new = |row: &Row| matches!((row, &new), (Row::Folder { id, .. }, Item::Folder(new)) if id == new);
        if let Some(row) = self.rows(cx).iter().position(is_new) {
            self.scroll.scroll_to_item(row, ScrollStrategy::Nearest);
        }
    }

    fn name_of(&self, item: &Item, cx: &App) -> Option<String> {
        let session = self.session.read(cx);
        match item {
            Item::Project(id) => {
                let project = session.projects.iter().find(|p| p.id == *id);
                project.map(|p| p.name.clone())
            }
            Item::Folder(id) => {
                let folder = session.folders.iter().find(|f| f.id == *id);
                folder.map(|f| f.name.clone())
            }
        }
    }

    /// Turns a row into a field with its name in it.
    fn rename(&mut self, item: Item, window: &mut Window, cx: &mut Context<Self>) {
        let Some(name) = self.name_of(&item, cx) else {
            return;
        };
        let input = cx.new(|cx| InputState::new(window, cx).default_value(name));
        let typed = cx.subscribe_in(&input, window, |this, input, event, window, cx| {
            // A field that was left can still have something to say.
            if this.renaming.as_ref().is_none_or(|r| r.input != *input) {
                return;
            }
            match event {
                InputEvent::PressEnter { .. } => {
                    this.finish_renaming(cx);
                    this.window_focus.focus(window, cx);
                }
                InputEvent::Blur => this.finish_renaming(cx),
                InputEvent::Change | InputEvent::Focus => {}
            }
        });
        input.update(cx, |input, cx| {
            input.focus(window, cx);
            input.select_all(window, cx);
        });
        self.renaming = Some(Renaming {
            item,
            input,
            _subscription: typed,
        });
        cx.notify();
    }

    fn finish_renaming(&mut self, cx: &mut Context<Self>) {
        let Some(Renaming { item, input, .. }) = self.renaming.take() else {
            return;
        };
        cx.notify();
        let name = input.read(cx).value().trim().to_string();
        if name.is_empty() || self.name_of(&item, cx).is_none_or(|old| old == name) {
            return;
        }
        self.session.update(cx, |s, cx| match &item {
            Item::Project(id) => _ = s.rename_project(id, &name, cx),
            Item::Folder(id) => s.rename_folder(id, &name, cx),
        });
    }

    /// Leaves the name as it was, or else stops searching.
    fn cancel(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.renaming.take().is_none() {
            self.search.update(cx, |s, cx| s.set_value("", window, cx));
        }
        self.window_focus.focus(window, cx);
        cx.notify();
    }

    /// Asks first, as this cannot be undone.
    fn delete_project(&mut self, id: Id, window: &mut Window, cx: &mut Context<Self>) {
        let Some(name) = self.name_of(&Item::Project(id.clone()), cx) else {
            return;
        };
        let answer = window.prompt(
            PromptLevel::Warning,
            &format!("Delete \"{name}\"?"),
            Some(
                "This cannot be undone. Its chat, and media that no other project uses, are \
                 deleted too. The files you imported stay where they came from.",
            ),
            &[PromptButton::ok("Delete"), PromptButton::cancel("Cancel")],
            cx,
        );
        cx.spawn(async move |this, cx| {
            if answer.await == Ok(0) {
                let _ = this.update(cx, |this, cx| this.delete_now(&id, cx));
            }
        })
        .detach();
    }

    fn delete_now(&mut self, project: &str, cx: &mut Context<Self>) {
        let is_exporting = self.exporter.read(cx).running().is_some();
        let is_deleted = self.session.update(cx, |s, cx| {
            let is_deleted = s.delete_project(project, cx);
            // An export still needs its files. They go when the app starts again.
            if is_deleted && !is_exporting {
                s.remove_unused_files();
            }
            is_deleted
        });
        if is_deleted {
            self.chats.update(cx, |c, cx| c.forget(project, cx));
            self.ai.update(cx, |ai, cx| ai.forget(project, cx));
            self.maker.update(cx, |m, cx| m.forget(project, cx));
            self.listener.update(cx, |l, cx| l.forget(project, cx));
            self.viewer.update(cx, |v, cx| v.forget(project, cx));
            self.zoomer.update(cx, |z, cx| z.forget(project, cx));
            self.works.update(cx, |w, cx| w.forget(project, cx));
        }
    }

    /// Asks first if there is anything in the folder.
    fn delete_folder(&mut self, id: Id, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.session.read(cx);
        let in_it = |folder: &Option<Id>| folder.as_ref() == Some(&id);
        let is_empty = !session.projects.iter().any(|p| in_it(&p.folder))
            && !session.folders.iter().any(|f| in_it(&f.parent));
        let Some(name) = self.name_of(&Item::Folder(id.clone()), cx) else {
            return;
        };
        if is_empty {
            self.session.update(cx, |s, cx| s.delete_folder(&id, cx));
            return;
        }
        let answer = window.prompt(
            PromptLevel::Warning,
            &format!("Delete the folder \"{name}\"?"),
            Some("What is in it is kept, and moves to the top level."),
            &[PromptButton::ok("Delete"), PromptButton::cancel("Cancel")],
            cx,
        );
        cx.spawn(async move |this, cx| {
            if answer.await == Ok(0) {
                let _ = this.update(cx, |this, cx| {
                    this.session.update(cx, |s, cx| s.delete_folder(&id, cx));
                });
            }
        })
        .detach();
    }

    /// Moves something to a folder or to the top level.
    fn move_to(&mut self, item: &Item, target: Target, cx: &mut Context<Self>) {
        // So that people see where it went.
        self.folded.extend(target.clone().map(|id| (id, false)));
        self.session.update(cx, |s, cx| match item {
            Item::Project(id) => s.move_project(id, target.as_deref(), cx),
            Item::Folder(id) => s.move_folder(id, target.as_deref(), cx),
        });
    }

    /// Whether something can go there, and is not there already.
    fn can_move(&self, item: &Item, target: &Target, cx: &App) -> bool {
        let session = self.session.read(cx);
        match item {
            Item::Project(id) => {
                let project = session.projects.iter().find(|p| p.id == *id);
                project.is_some_and(|p| p.folder != *target)
            }
            Item::Folder(id) => {
                let folder = session.folders.iter().find(|f| f.id == *id);
                let around = session.folders_around(target.as_deref());
                folder.is_some_and(|f| f.parent != *target) && around.iter().all(|f| f.id != *id)
            }
        }
    }

    /// Where a row would go that is let go of here. None if it cannot go there.
    fn target_at(&self, at: Point<Pixels>, item: &Item, cx: &App) -> Option<Target> {
        let scroll = &self.scroll.0.borrow().base_handle;
        let list = scroll.bounds();
        if !list.contains(&at) {
            return None;
        }
        let row = (at.y - list.top() - scroll.offset().y) / ROW;
        let rows = self.rows(cx);
        let target = rows.get(row.max(0.0) as usize).and_then(Row::target);
        self.can_move(item, &target, cx).then_some(target)
    }

    fn drag_over(&mut self, moved: &DragMoveEvent<Item>, cx: &mut Context<Self>) {
        let target = self.target_at(moved.event.position, moved.drag(cx), cx);
        if self.target != target {
            self.target = target;
            cx.notify();
        }
    }

    /// Every folder with the ones it is in, such as "Work / Client".
    fn paths(&self, cx: &App) -> Vec<(Id, String)> {
        let session = self.session.read(cx);
        let path = |folder: &Folder| {
            let around = session.folders_around(Some(&folder.id));
            let names: Vec<&str> = around.iter().rev().map(|f| f.name.as_str()).collect();
            (folder.id.clone(), names.join(" / "))
        };
        let mut paths: Vec<_> = session.folders.iter().map(path).collect();
        paths.sort_by_key(|(_, path)| path.to_lowercase());
        paths
    }

    /// What a right click on a row offers.
    fn menu(
        this: &Entity<Self>,
        item: &Item,
        menu: PopupMenu,
        window: &mut Window,
        cx: &mut Context<PopupMenu>,
    ) -> PopupMenu {
        let entry = |name: &str, act: Act| {
            let (this, item) = (this.clone(), item.clone());
            PopupMenuItem::new(name.to_string()).on_click(move |_, window, cx| {
                this.update(cx, |this, cx| act(this, item.clone(), window, cx));
            })
        };
        let rename = entry("Rename", |this, item, window, cx| {
            this.rename(item, window, cx);
        });
        let delete = entry("Delete...", |this, item, window, cx| match item {
            Item::Project(id) => this.delete_project(id, window, cx),
            Item::Folder(id) => this.delete_folder(id, window, cx),
        });
        let menu = match item {
            Item::Project(_) => menu
                .item(rename)
                .item(entry("Duplicate", |this, item, _, cx| {
                    if let Item::Project(id) = item {
                        this.session.update(cx, |s, cx| s.copy_project(&id, cx));
                    }
                })),
            Item::Folder(_) => menu
                .item(entry("New project in it...", |_, item, _, cx| {
                    if let Item::Folder(id) = item {
                        cx.emit(Event::New(Some(id)));
                    }
                }))
                .item(entry("New folder in it", |this, item, window, cx| {
                    if let Item::Folder(id) = item {
                        this.create_folder(Some(id), window, cx);
                    }
                }))
                .separator()
                .item(rename),
        };
        let list = this.read(cx);
        let mut places: Vec<(Target, String)> = vec![(None, "Top level".into())];
        places.extend(
            list.paths(cx)
                .into_iter()
                .map(|(id, path)| (Some(id), path)),
        );
        let is_place = |(target, _): &(Target, String)| list.can_move(item, target, cx);
        let places: Vec<_> = places.into_iter().filter(is_place).collect();
        let menu = if places.is_empty() {
            menu
        } else {
            let (this, item) = (this.clone(), item.clone());
            menu.submenu("Move to", window, cx, move |menu, _, _| {
                let menu = menu.max_h(px(320.0)).scrollable(true);
                places.iter().fold(menu, |menu, (target, path)| {
                    let (this, item, target) = (this.clone(), item.clone(), target.clone());
                    let place = PopupMenuItem::new(path.clone());
                    menu.item(place.on_click(move |_, _, cx| {
                        this.update(cx, |this, cx| this.move_to(&item, target.clone(), cx));
                    }))
                })
            })
        };
        let menu = match item {
            Item::Project(_) => menu.item(entry("Settings...", |this, item, window, cx| {
                if let Item::Project(id) = item {
                    this.open(&id, window, cx);
                    cx.emit(Event::Settings);
                }
            })),
            Item::Folder(_) => menu,
        };
        menu.separator().item(delete.danger())
    }

    fn row(&self, row: &Row, cx: &mut Context<Self>) -> AnyElement {
        let (item, name, depth) = match row {
            Row::Folder {
                id, name, depth, ..
            } => (Item::Folder(id.clone()), name, *depth),
            Row::Project { project, depth } => {
                (Item::Project(project.id.clone()), &project.name, *depth)
            }
            Row::Nothing { depth, .. } => {
                return div()
                    .h(ROW)
                    .pl(px(12.0 + INDENT * *depth as f32))
                    .flex()
                    .items_center()
                    .text_xs()
                    .text_color(rgb(theme::FAINT))
                    .child("Drop projects here")
                    .into_any_element();
            }
        };
        let is_current = matches!(&item, Item::Project(id) if self.shown.as_ref() == Some(id));
        let is_target = cx.has_active_drag()
            && matches!(&item, Item::Folder(id) if self.target == Some(Some(id.clone())));
        let key = match &item {
            Item::Project(id) => format!("project-{id}"),
            Item::Folder(id) => format!("folder-{id}"),
        };
        let content = div()
            .id(SharedString::from(key.clone()))
            .size_full()
            .pl(px(6.0 + INDENT * depth as f32))
            .pr_1p5()
            .rounded(px(4.0))
            .border_1()
            .border_color(gpui_kit::transparent_black())
            .flex()
            .items_center()
            .gap_1p5();
        let renaming = self.renaming.as_ref().filter(|r| r.item == item);
        let is_renaming = renaming.is_some();
        let label = match renaming {
            Some(renaming) => div().flex_1().min_w_0().child(
                Input::new(&renaming.input)
                    .id("rename")
                    .aria_label("New name")
                    .xsmall(),
            ),
            None => div()
                .flex_1()
                .min_w_0()
                .truncate()
                .child(SharedString::from(name.clone())),
        };
        let mut content = content;
        let is_working = match row {
            Row::Folder {
                is_open,
                count,
                is_working,
                ..
            } => {
                let icon = match is_open {
                    true => IconName::FolderOpen,
                    false => IconName::Folder,
                };
                content = content
                    .child(Icon::new(icon).xsmall().text_color(rgb(theme::MUTED)))
                    .child(label)
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::FAINT))
                            .child(count.to_string()),
                    );
                *is_working && !is_open
            }
            _ => {
                content = content.child(label);
                matches!(&item, Item::Project(id) if self.chats.read(cx).is_working(id))
            }
        };
        let content = content.when(is_working, |row| row.child(Spinner::new().xsmall()));
        let wrapper = div()
            .id(SharedString::from(format!("{key}-row")))
            .w_full()
            .h(ROW)
            .px_1p5();
        if is_renaming {
            // Clicks and drags belong to the field now.
            return wrapper.child(content).into_any_element();
        }
        let this = cx.entity();
        let (menu_item, dragged) = (item.clone(), SharedString::from(name.clone()));
        let is_folder_open = matches!(row, Row::Folder { is_open: true, .. });
        let content = content
            .role(Role::Button)
            .aria_label(name.clone())
            .cursor_pointer()
            .when(is_current, |r| r.bg(rgb(theme::RAISED)))
            .when(is_target, |r| {
                r.bg(faded(theme::ACCENT, 0.2))
                    .border_color(rgb(theme::ACCENT))
            })
            .hover(|r| r.bg(rgb(theme::RAISED)))
            .on_drag(item.clone(), move |_, _, _, cx| {
                cx.new(|_| Dragged(dragged.clone()))
            })
            .on_click(cx.listener(move |this, _, window, cx| match &item {
                Item::Project(id) => this.open(id, window, cx),
                Item::Folder(id) => {
                    this.folded.insert(id.clone(), is_folder_open);
                    cx.notify();
                }
            }))
            .test_support();
        wrapper
            .child(content)
            .context_menu(move |menu, window, cx| Self::menu(&this, &menu_item, menu, window, cx))
            .into_any_element()
    }

    fn header(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let button = |id: &'static str, icon: Icon, name: &'static str| {
            Button::new(id)
                .ghost()
                .xsmall()
                .icon(icon)
                .tooltip(name)
                .accessibility_label(name)
        };
        div()
            .flex()
            .flex_none()
            .items_center()
            .pl_3()
            .pr_1p5()
            .py_1p5()
            .child(
                div()
                    .flex_1()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(theme::MUTED))
                    .child("PROJECTS"),
            )
            .child(
                button("new-folder", Lucide::FolderPlus.into(), "New folder").on_click(
                    cx.listener(|this, _, window, cx| {
                        this.create_folder(None, window, cx);
                    }),
                ),
            )
            .child(
                button("new-project", IconName::Plus.into(), "New project")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::New(None)))),
            )
    }
}

type Act = fn(&mut ProjectList, Item, &mut Window, &mut Context<ProjectList>);

impl Render for ProjectList {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let rows = Rc::new(self.rows(cx));
        let current = self.session.read(cx).open.as_ref().map(|o| o.id.clone());
        if self.shown != current {
            let is_current = |row: &Row| matches!(row, Row::Project { project, .. } if Some(&project.id) == current.as_ref());
            if let Some(row) = rows.iter().position(is_current) {
                self.scroll.scroll_to_item(row, ScrollStrategy::Nearest);
            }
            self.shown = current;
        }
        let is_searching = !self.search.read(cx).value().trim().is_empty();
        let hint = match rows.is_empty() {
            true if is_searching => Some("No project has that in its name"),
            true => Some("Projects you create show up here"),
            false => None,
        };
        let is_root = cx.has_active_drag() && self.target == Some(None);
        let drawn = cx.processor({
            let rows = rows.clone();
            move |this: &mut Self, range: Range<usize>, _, cx| {
                let rows = rows[range].iter();
                rows.map(|row| this.row(row, cx)).collect::<Vec<_>>()
            }
        });
        div()
            .size_full()
            .flex()
            .flex_col()
            .on_action(cx.listener(|this, _: &Cancel, window, cx| this.cancel(window, cx)))
            .child(self.header(cx))
            .child(
                div().flex_none().px_1p5().pb_1p5().child(
                    Input::new(&self.search)
                        .id("search-projects")
                        .aria_label("Search projects")
                        .prefix(Icon::new(IconName::Search).xsmall())
                        .cleanable(true)
                        .small(),
                ),
            )
            .children(hint.map(|hint| {
                div()
                    .px_3()
                    .text_xs()
                    .text_color(rgb(theme::FAINT))
                    .child(hint)
            }))
            .child(
                div()
                    .id("projects")
                    .test_support()
                    .flex_1()
                    .min_h_0()
                    .when(is_root, |list| list.bg(faded(theme::ACCENT, 0.1)))
                    .on_drag_move(cx.listener(|this, moved, _, cx| this.drag_over(moved, cx)))
                    .on_drop(cx.listener(|this, item: &Item, window, cx| {
                        this.target = None;
                        if let Some(target) = this.target_at(window.mouse_position(), item, cx) {
                            this.move_to(item, target, cx);
                        }
                    }))
                    .child(
                        uniform_list("project-rows", rows.len(), drawn)
                            .track_scroll(&self.scroll)
                            .size_full(),
                    ),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(id: &str, parent: Option<&str>) -> Folder {
        Folder {
            id: id.into(),
            name: id.to_uppercase(),
            parent: parent.map(Into::into),
        }
    }

    fn project(id: &str, folder: Option<&str>) -> Project {
        Project {
            id: id.into(),
            name: id.into(),
            description: String::new(),
            folder: folder.map(Into::into),
            created_at: 0,
            updated_at: 0,
        }
    }

    /// The list in letters: what is in a folder is indented.
    fn drawn(search: &str, open: &[&str]) -> Vec<String> {
        let folders = [
            folder("work", None),
            folder("client", Some("work")),
            folder("empty", None),
        ];
        let projects = [
            project("ad", Some("client")),
            project("film", None),
            project("talk", Some("work")),
        ];
        let tree = Tree {
            folders: &folders,
            projects: projects
                .iter()
                .filter(|p| matches(&p.name, search))
                .collect(),
            is_open: &|id| open.contains(&id),
            is_working: &|id| id == "ad",
            is_searching: !search.is_empty(),
        };
        let line = |row: &Row| match row {
            Row::Folder {
                name,
                depth,
                count,
                is_working,
                ..
            } => {
                let works = if *is_working { "*" } else { "" };
                format!("{}{name} {count}{works}", " ".repeat(*depth))
            }
            Row::Project { project, depth } => format!("{}{}", " ".repeat(*depth), project.name),
            Row::Nothing { depth, .. } => format!("{}-", " ".repeat(*depth)),
        };
        tree.rows().iter().map(line).collect()
    }

    #[test]
    fn folders_come_first_and_show_what_is_in_them() {
        assert_eq!(drawn("", &[]), ["WORK 2*", "EMPTY 0", "film"]);
        assert_eq!(
            drawn("", &["work", "empty"]),
            ["WORK 2*", " CLIENT 1*", " talk", "EMPTY 0", " -", "film"]
        );
    }

    #[test]
    fn searching_opens_folders_and_hides_the_rest() {
        assert_eq!(drawn("AD", &[]), ["WORK 1*", " CLIENT 1*", "  ad"]);
        assert_eq!(drawn("l", &[]), ["WORK 1", " talk", "film"]);
        assert!(drawn("x", &[]).is_empty());
    }
}
