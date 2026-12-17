//! The window with the style guides: their rules, pictures and graphics. All
//! changes are kept at once, as a guide can be changed by the AI as well.

use std::path::PathBuf;

use ave_core::model::Id;
use ave_store::Guide;
use ave_tools::{ROLES, Style};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::text::TextView;
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, Context, Div, Entity, EventEmitter, ExternalPaths, PathPromptOptions, PromptButton,
    PromptLevel, SharedString, Stateful, Subscription, TestSupportExt, Window, div, px, rgb,
};

use crate::brander::{Brander, Made};
use crate::maker::Study;
use crate::session::Session;
use crate::theme;
use crate::thumbnails::{Drawing, Thumbnails, WIDTH};
use crate::widgets::{caption, choice, dialog, note, options, picker, row};

const HEIGHT: f32 = 380.0;
const NEW: &str = "New style guide";

pub struct Closed;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Page {
    Rules,
    Pictures,
    Graphics,
}

/// Something in a guide that can be removed.
enum Part {
    Picture(Id),
    Graphic(Id),
}

/// The fields on the card of a picture or graphic.
struct Card {
    id: Id,
    /// What a picture is, or the name of a graphic.
    first: Entity<InputState>,
    /// When to use a graphic.
    second: Option<Entity<InputState>>,
    _subscriptions: Vec<Subscription>,
}

pub struct GuideForm {
    session: Entity<Session>,
    /// All guides, as last read.
    seen: Vec<Guide>,
    shown: Option<Style>,
    page: Page,
    /// Shows the rules as they are meant instead of as they are written.
    reads: bool,
    /// What new pictures are for.
    role: &'static str,
    name: Entity<InputState>,
    about: Entity<InputState>,
    text: Entity<TextareaState>,
    cards: Vec<Card>,
    thumbnails: Entity<Thumbnails>,
    brander: Entity<Brander>,
    /// Whether people see where to enter a website instead of a guide.
    from_site: bool,
    address: Entity<InputState>,
    _subscriptions: Vec<Subscription>,
}

impl EventEmitter<Closed> for GuideForm {}

impl GuideForm {
    pub fn new(
        session: Entity<Session>,
        brander: Entity<Brander>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut field = |placeholder: &'static str| {
            cx.new(|cx| InputState::new(window, cx).placeholder(placeholder))
        };
        let (name, about) = (field("Name"), field("What it is for"));
        let address = field("example.com");
        let text = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(21, 21)
                .placeholder("Colors, fonts, tone of voice, what to do and what to avoid. The AI follows this. Markdown works")
        });
        let folder = session.read(cx).media_folder();
        let thumbnails = cx.new(|cx| Thumbnails::new(folder, cx));
        let save = |this: &mut Self, event: &InputEvent, cx: &mut Context<Self>| {
            if matches!(event, InputEvent::Change) {
                this.save(cx);
            }
        };
        let subscriptions = vec![
            cx.subscribe(&name, move |this, _, event, cx| save(this, event, cx)),
            cx.subscribe(&about, move |this, _, event, cx| save(this, event, cx)),
            cx.subscribe(&text, move |this, _, event, cx| save(this, event, cx)),
            cx.observe(&thumbnails, |_, _, cx| cx.notify()),
            cx.observe(&brander, |_, _, cx| cx.notify()),
            cx.subscribe_in(&brander, window, |this, _, Made(guide), window, cx| {
                // People may be writing in another guide meanwhile.
                if this.from_site {
                    this.page = Page::Rules;
                    this.reads = true;
                    this.select(guide, window, cx);
                }
            }),
            cx.subscribe(&address, |this, _, event, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.write_from_site(cx);
                }
                cx.notify();
            }),
            cx.observe_in(&session, window, |this, _, window, cx| {
                this.refresh(window, cx);
            }),
        ];
        let first = {
            let session = session.read(cx);
            let followed = session.open.as_ref().and_then(|o| o.follows.first());
            let first = followed.or(session.guides.first().map(|g| &g.id));
            first.cloned()
        };
        let from_site = brander.read(cx).study.is_some();
        let mut this = Self {
            session,
            brander,
            from_site,
            address,
            seen: vec![],
            shown: None,
            page: Page::Rules,
            reads: false,
            role: ROLES[0].0,
            name,
            about,
            text,
            cards: vec![],
            thumbnails,
            _subscriptions: subscriptions,
        };
        if let Some(first) = first {
            this.select(&first, window, cx);
        }
        this.from_site = from_site;
        this
    }

    fn select(&mut self, guide: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.seen = self.session.read(cx).guides.clone();
        self.from_site = false;
        self.cards.clear();
        self.show(guide, window, cx);
    }

    fn ask_for_site(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.from_site = true;
        self.address.update(cx, |a, cx| a.focus(window, cx));
        cx.notify();
    }

    fn write_from_site(&mut self, cx: &mut Context<Self>) {
        let address = self.address.read(cx).value().trim().to_string();
        if !address.is_empty() {
            self.brander.update(cx, |b, cx| b.start(address, cx));
        }
    }

    /// Shows what others changed, such as the AI.
    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // This is also called for every frame that is played.
        cx.notify();
        if self.session.read(cx).guides == self.seen {
            return;
        }
        self.seen = self.session.read(cx).guides.clone();
        let shown = self.shown.as_ref().map(|s| s.guide.id.clone());
        let first = self.seen.first().map(|g| g.id.clone());
        match shown.or(first) {
            Some(id) => self.show(&id, window, cx),
            None => self.shown = None,
        }
    }

    /// Reads a guide and puts it in the fields, where it differs from them.
    fn show(&mut self, guide: &str, window: &mut Window, cx: &mut Context<Self>) {
        cx.notify();
        self.shown = self.session.read(cx).style(guide);
        let Some(style) = &self.shown else {
            self.cards.clear();
            return;
        };
        let mut put = |field: &Entity<InputState>, text: &str| {
            if field.read(cx).value().trim() != text {
                field.update(cx, |f, cx| f.set_value(text.to_string(), window, cx));
            }
        };
        put(&self.name, &style.guide.name);
        put(&self.about, &style.guide.description);
        let of_files = style.files.iter().map(|f| (&f.id, &f.label, None));
        let of_graphics = style.graphics.iter();
        let of_graphics = of_graphics.map(|g| (&g.id, &g.name, Some(&g.description)));
        let wanted: Vec<_> = of_files.chain(of_graphics).collect();
        let mut missing = vec![];
        for (id, first, second) in &wanted {
            match self.cards.iter().find(|c| &c.id == *id) {
                Some(card) => {
                    put(&card.first, first);
                    if let (Some(field), Some(text)) = (&card.second, second) {
                        put(field, text);
                    }
                }
                None => missing.push(((*id).clone(), (*first).clone(), second.cloned())),
            }
        }
        self.cards
            .retain(|c| wanted.iter().any(|(id, ..)| **id == c.id));
        if self.text.read(cx).value() != style.guide.text.as_str() {
            let text = style.guide.text.clone();
            self.text
                .update(cx, |field, cx| field.set_value(text, window, cx));
        }
        self.thumbnails.update(cx, |thumbnails, _| {
            for file in &style.files {
                thumbnails.ask(Drawing::of_file(file));
            }
            for graphic in &style.graphics {
                thumbnails.ask(Drawing::of_graphic(graphic));
            }
        });
        for (id, first, second) in missing {
            let card = Self::card(id, first, second, window, cx);
            self.cards.push(card);
        }
    }

    fn card(
        id: Id,
        first: String,
        second: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Card {
        let is_graphic = second.is_some();
        let mut subscriptions = vec![];
        let mut field = |placeholder: &'static str, text: String| {
            let field = cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(placeholder)
                    .default_value(text)
            });
            let id = id.clone();
            subscriptions.push(cx.subscribe(&field, move |this, _, event, cx| {
                if matches!(event, InputEvent::Change) {
                    this.save_card(&id, cx);
                }
            }));
            field
        };
        let first = field(if is_graphic { "Name" } else { "More about it" }, first);
        let second = second.map(|text| field("When to use it", text));
        Card {
            id,
            first,
            second,
            _subscriptions: subscriptions,
        }
    }

    /// Keeps what is in the fields.
    fn save(&mut self, cx: &mut Context<Self>) {
        let Some(Style { guide, .. }) = &self.shown else {
            return;
        };
        let value = |field: &Entity<InputState>| field.read(cx).value().trim().to_string();
        let mut name = value(&self.name);
        if name.is_empty() {
            // Somebody is typing another one.
            name.clone_from(&guide.name);
        }
        let about = value(&self.about);
        let text = self.text.read(cx).value().to_string();
        if (&name, &about, &text) == (&guide.name, &guide.description, &guide.text) {
            return;
        }
        let id = guide.id.clone();
        self.session.update(cx, |s, cx| {
            s.organize(|l| l.change_guide(&id, &name, &about, &text), cx);
        });
    }

    fn save_card(&mut self, id: &str, cx: &mut Context<Self>) {
        let (Some(style), Some(card)) = (&self.shown, self.cards.iter().find(|c| c.id == id))
        else {
            return;
        };
        let value = |field: &Entity<InputState>| field.read(cx).value().trim().to_string();
        let first = value(&card.first);
        if let Some(file) = style.files.iter().find(|f| f.id == id) {
            if file.label != first {
                let role = file.role.clone();
                self.session.update(cx, |s, cx| {
                    s.organize(|l| l.change_brand_file(id, &role, &first), cx);
                });
            }
            return;
        }
        let second = card.second.as_ref().map(value).unwrap_or_default();
        let Some(saved) = style.graphics.iter().find(|g| g.id == id) else {
            return;
        };
        if first.is_empty() || (&first, &second) == (&saved.name, &saved.description) {
            return;
        }
        self.session.update(cx, |s, cx| {
            s.organize(|l| l.change_brand_graphic(id, &first, &second), cx);
        });
    }

    fn create(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let taken = |name: &str| self.seen.iter().any(|g| g.name == name);
        let others = (2..).map(|n| format!("{NEW} {n}"));
        let mut names = std::iter::once(NEW.to_string()).chain(others);
        let name = names.find(|n| !taken(n)).unwrap_or_default();
        let created = self.session.update(cx, |s, cx| {
            let project = s.open.as_ref().map(|o| o.id.clone());
            s.organize(
                |l| {
                    let id = l.create_guide(&name)?;
                    if let Some(project) = project {
                        l.follow_guide(&project, &id, true)?;
                    }
                    Ok(id)
                },
                cx,
            )
        });
        if let Some(id) = created {
            self.page = Page::Rules;
            self.reads = false;
            self.select(&id, window, cx);
            self.name.update(cx, |n, cx| {
                n.focus(window, cx);
                n.select_all(window, cx);
            });
        }
    }

    /// Asks before something is gone for good.
    fn ask(
        &mut self,
        title: &str,
        text: &str,
        then: impl FnOnce(&mut Self, &mut Window, &mut Context<Self>) + 'static,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let buttons = [PromptButton::ok("Delete"), PromptButton::cancel("Cancel")];
        let answer = window.prompt(PromptLevel::Warning, title, Some(text), &buttons, cx);
        cx.spawn_in(window, async move |this, cx| {
            if answer.await == Ok(0) {
                let _ = this.update_in(cx, then);
            }
        })
        .detach();
    }

    fn delete(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Style { guide, .. }) = &self.shown else {
            return;
        };
        let id = guide.id.clone();
        let title = format!("Delete the style guide \"{}\"?", guide.name);
        let text = "This cannot be undone. What is on timelines already stays there.";
        let delete = move |this: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
            // So that the next one is shown.
            this.shown = None;
            this.session.update(cx, |s, cx| {
                s.organize(|l| l.delete_guide(&id), cx);
            });
            this.refresh(window, cx);
        };
        self.ask(&title, text, delete, window, cx);
    }

    fn remove(&mut self, part: Part, window: &mut Window, cx: &mut Context<Self>) {
        let text = "This cannot be undone. Where it is on a timeline, it stays.";
        let title = match &part {
            Part::Picture(_) => "Delete this picture from the style guide?",
            Part::Graphic(_) => "Delete this graphic from the style guide?",
        };
        let remove = move |this: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
            this.session.update(cx, |s, cx| {
                let remove = |l: &mut ave_store::Library| match &part {
                    Part::Picture(id) => l.remove_brand_file(id),
                    Part::Graphic(id) => l.remove_brand_graphic(id),
                };
                s.organize(remove, cx);
            });
        };
        self.ask(title, text, remove, window, cx);
    }

    #[cfg(test)]
    pub fn thumbnails(&self, cx: &gpui_kit::App) -> usize {
        self.thumbnails.read(cx).count()
    }

    /// Copies pictures into the guide.
    pub fn add(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        let shown = self.shown.as_ref().filter(|_| !self.from_site);
        let Some(style) = shown else { return };
        self.page = Page::Pictures;
        let role = self.role;
        self.session.update(cx, |s, cx| {
            s.add_brand_files(&style.guide.id, paths, role, cx);
        });
        cx.notify();
    }

    fn choose_files(&mut self, cx: &mut Context<Self>) {
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Add".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = chosen.await {
                let _ = this.update(cx, |this, cx| this.add(paths, cx));
            }
        })
        .detach();
    }

    fn list(&self, cx: &mut Context<Self>) -> Div {
        let session = self.session.read(cx);
        let follows = session.open.as_ref().map(|o| o.follows.as_slice());
        let follows = follows.unwrap_or_default();
        let shown = self.shown.as_ref().map(|s| &s.guide.id);
        let shown = shown.filter(|_| !self.from_site);
        let items = self.seen.iter().enumerate().map(|(i, guide)| {
            let id = guide.id.clone();
            let is_followed = follows.contains(&id);
            choice(Button::new(("style-guide", i)), shown == Some(&id))
                .small()
                .w_full()
                .label(guide.name.clone())
                .when(is_followed, |b| b.icon(IconName::Check))
                .on_click(cx.listener(move |this, _, window, cx| this.select(&id, window, cx)))
        });
        let items: Vec<_> = items.collect();
        div()
            .flex_none()
            .w(px(200.0))
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .id("style-guides")
                    .max_h(px(HEIGHT + 90.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .children(items),
            )
            .child(
                Button::new("new-style-guide")
                    .outline()
                    .small()
                    .icon(IconName::Plus)
                    .label("New style guide")
                    .on_click(cx.listener(|this, _, window, cx| this.create(window, cx))),
            )
            .child(
                choice(Button::new("guide-from-site"), self.from_site)
                    .small()
                    .icon(IconName::Globe)
                    .label("From a website...")
                    .on_click(cx.listener(|this, _, window, cx| this.ask_for_site(window, cx))),
            )
    }

    /// Where people enter the website of a brand.
    fn site(&self, cx: &mut Context<Self>) -> Div {
        let brander = self.brander.read(cx);
        let (doing, problem) = match &brander.study {
            Some(Study::Working { doing, cancel }) => match cancel.is_cancelled() {
                true => (Some("Stopping".to_string()), None),
                false => (Some(doing.clone()), None),
            },
            Some(Study::Failed(problem)) => (None, Some(problem.clone())),
            None => (None, None),
        };
        let is_empty = self.address.read(cx).value().trim().is_empty();
        let field = Input::new(&self.address)
            .id("brand-address")
            .aria_label("Address of the website")
            .small()
            .disabled(doing.is_some());
        let about = format!(
            "The app reads the colors, fonts, buttons and logos of the page. From them {} writes the \
             rules and picks the logos to keep. That takes a few minutes, and goes on when you close \
             this.",
            brander.model(cx)
        );
        let below = match doing {
            Some(doing) => div()
                .flex()
                .items_center()
                .gap_2()
                .child(Spinner::new().xsmall())
                .child(caption(format!("{doing}...")).flex_1().min_w_0().truncate())
                .child(
                    Button::new("stop-brand")
                        .ghost()
                        .xsmall()
                        .label("Stop")
                        .accessibility_label("Stop writing the style guide")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.brander.update(cx, |b, cx| b.stop(cx));
                        })),
                ),
            None => div().flex().child(
                Button::new("write-brand")
                    .primary()
                    .small()
                    .label("Write the style guide")
                    .disabled(is_empty)
                    .on_click(cx.listener(|this, _, _, cx| this.write_from_site(cx))),
            ),
        };
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap_3()
            .child(row("Website", div().child(field)))
            .child(caption(about))
            .children(problem.map(|p| note(theme::PLAYHEAD, p)))
            .child(below)
    }

    fn rules(&self, style: &Style, cx: &mut Context<Self>) -> AnyElement {
        let content = if self.reads {
            let text = match style.guide.text.trim() {
                "" => "Nothing is written yet".to_string(),
                text => text.to_string(),
            };
            div()
                .id("rules-read")
                .h(px(HEIGHT - 34.0))
                .overflow_y_scroll()
                .p_2()
                .border_1()
                .border_color(rgb(theme::LINE))
                .rounded(px(4.0))
                .child(TextView::markdown("rules", text).selectable(true))
                .into_any_element()
        } else {
            div()
                .id("rules-text")
                .test_support()
                .child(Textarea::new(&self.text).aria_label("Rules").small())
                .into_any_element()
        };
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(content)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(caption(
                        "The AI in the chat can write this too, from a website or pictures you attach",
                    ))
                    .child(
                        Button::new("read-rules")
                            .ghost()
                            .xsmall()
                            .label(if self.reads { "Write" } else { "Read" })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.reads = !this.reads;
                                cx.notify();
                            })),
                    ),
            )
            .into_any_element()
    }

    fn card_of(&self, id: &str, names: (&str, &str)) -> Vec<Input> {
        let Some(card) = self.cards.iter().find(|c| c.id == id) else {
            return vec![];
        };
        let field = |field: &Entity<InputState>, key: &str, name: &str| {
            Input::new(field)
                .id(SharedString::from(format!("{key}-{id}")))
                .aria_label(name.to_string())
                .xsmall()
        };
        let mut fields = vec![field(&card.first, "brand-first", names.0)];
        if let Some(second) = &card.second {
            fields.push(field(second, "brand-second", names.1));
        }
        fields
    }

    fn pictures(&self, style: &Style, cx: &mut Context<Self>) -> AnyElement {
        let roles: Vec<_> = ROLES.iter().map(|&(role, name)| (name, role)).collect();
        let cards = style.files.iter().map(|file| {
            let (this, id, label) = (cx.entity(), file.id.clone(), file.label.clone());
            let now = ROLES.iter().map(|r| r.0).find(|r| *r == file.role);
            let role = picker(
                SharedString::from(format!("brand-role-{id}")),
                "What it is for",
                options(&roles),
                now.as_ref(),
                move |role, _, cx| {
                    let (id, label) = (id.clone(), label.clone());
                    this.update(cx, |this, cx| {
                        this.session.update(cx, |s, cx| {
                            s.organize(|l| l.change_brand_file(&id, role, &label), cx);
                        });
                    });
                },
            );
            let id = file.id.clone();
            let bar = div()
                .child(role)
                .child(div().flex_1())
                .child(
                    bin(&file.id).on_click(cx.listener(move |this, _, window, cx| {
                        this.remove(Part::Picture(id.clone()), window, cx);
                    })),
                );
            let name = caption(file.name.clone()).truncate();
            let fields = self.card_of(&file.id, ("More about it", ""));
            let picture = self.thumbnails.read(cx).show(&file.file);
            card(picture, bar).child(below().child(name).children(fields))
        });
        let cards: Vec<_> = cards.collect();
        let this = cx.entity();
        let upload = picker(
            "new-brand-role",
            "What new pictures are for",
            options(&roles),
            Some(&self.role),
            move |role, _, cx| {
                this.update(cx, |this, cx| {
                    this.role = role;
                    cx.notify();
                });
            },
        );
        let importing = self.session.read(cx).importing;
        let hint = match importing {
            0 => "Or drop pictures here".to_string(),
            1 => "Adding 1 picture...".into(),
            n => format!("Adding {n} pictures..."),
        };
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("add-brand-files")
                            .outline()
                            .xsmall()
                            .icon(IconName::Plus)
                            .label("Add pictures...")
                            .on_click(cx.listener(|this, _, _, cx| this.choose_files(cx))),
                    )
                    .child(caption("as"))
                    .child(upload)
                    .child(caption(hint)),
            )
            .child(grid("brand-files", cards))
            .into_any_element()
    }

    fn graphics(&self, style: &Style, cx: &mut Context<Self>) -> AnyElement {
        let has_project = self.session.read(cx).open.is_some();
        let cards = style.graphics.iter().map(|saved| {
            let id = saved.id.clone();
            let add = has_project.then(|| {
                let saved = saved.clone();
                Button::new(SharedString::from(format!("use-{id}")))
                    .outline()
                    .xsmall()
                    .label("Add to project")
                    .tooltip("Puts it at the playhead")
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.session
                            .update(cx, |s, cx| s.add_brand_graphic(&saved, cx));
                        cx.emit(Closed);
                    }))
            });
            let bar = div()
                .children(add)
                .child(div().flex_1())
                .child(
                    bin(&saved.id).on_click(cx.listener(move |this, _, window, cx| {
                        this.remove(Part::Graphic(id.clone()), window, cx);
                    })),
                );
            let fields = self.card_of(&saved.id, ("Name", "When to use it"));
            let picture = self.thumbnails.read(cx).show(&saved.id);
            card(picture, bar).child(below().children(fields))
        });
        let cards: Vec<_> = cards.collect();
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(caption(
                "To keep one here, select it on the timeline and click Save to style guide",
            ))
            .child(grid("brand-graphics", cards))
            .into_any_element()
    }

    fn editor(&self, style: &Style, cx: &mut Context<Self>) -> Div {
        let text = |label: &'static str, id: &'static str, input: &Entity<InputState>| {
            let input = Input::new(input).id(id).aria_label(label).small();
            row(label, div().child(input))
        };
        let page = |id: &'static str, name: String, page: Page, cx: &mut Context<Self>| {
            choice(Button::new(id), self.page == page)
                .small()
                .label(name)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.page = page;
                    cx.notify();
                }))
        };
        let counted = |name: &str, n: usize| match n {
            0 => name.to_string(),
            n => format!("{name} ({n})"),
        };
        let pictures = counted("Pictures", style.files.len());
        let graphics = counted("Graphics", style.graphics.len());
        let pages = div()
            .flex()
            .gap_1()
            .child(page("guide-rules", "Rules".into(), Page::Rules, cx))
            .child(page("guide-pictures", pictures, Page::Pictures, cx))
            .child(page("guide-graphics", graphics, Page::Graphics, cx));
        let content = match self.page {
            Page::Rules => self.rules(style, cx),
            Page::Pictures => self.pictures(style, cx),
            Page::Graphics => self.graphics(style, cx),
        };
        let open = self.session.read(cx).open.as_ref();
        let follow = open.map(|open| {
            let (project, guide) = (open.id.clone(), style.guide.id.clone());
            Checkbox::new("follow-style-guide")
                .label(format!("Follow it in {}", open.name))
                .small()
                .checked(open.follows.contains(&guide))
                .on_click(cx.listener(move |this, on: &bool, _, cx| {
                    this.session.update(cx, |s, cx| {
                        s.organize(|l| l.follow_guide(&project, &guide, *on), cx);
                    });
                }))
        });
        let used = match style.guide.projects {
            0 => "No project follows it yet".to_string(),
            1 => "1 project follows it".into(),
            n => format!("{n} projects follow it"),
        };
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap_2()
            .child(text("Name", "guide-name", &self.name))
            .child(text("Description", "guide-about", &self.about))
            .child(row("", div().children(follow).child(caption(used))))
            .child(pages)
            .child(div().h(px(HEIGHT)).child(content))
    }
}

/// A picture with a bar of controls under it.
fn card(picture: Div, bar: Div) -> Div {
    div()
        .flex_none()
        .w(px(WIDTH + 2.0))
        .rounded(px(6.0))
        .border_1()
        .border_color(rgb(theme::LINE))
        .overflow_hidden()
        .child(picture)
        .child(bar.flex().items_center().gap_1().px_1p5().pt_1p5())
}

fn below() -> Div {
    div().p_1p5().flex().flex_col().gap_1()
}

fn bin(id: &str) -> Button {
    Button::new(SharedString::from(format!("remove-brand-{id}")))
        .ghost()
        .xsmall()
        .icon(IconName::Close)
        .tooltip("Delete from the style guide...")
        .accessibility_label("Delete from the style guide")
}

fn grid(id: &'static str, cards: Vec<Div>) -> Stateful<Div> {
    div()
        .id(id)
        .max_h(px(HEIGHT - 30.0))
        .overflow_y_scroll()
        .flex()
        .flex_wrap()
        .gap_2()
        .children(cards)
}

impl Render for GuideForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let list = self.list(cx);
        let editor = match &self.shown {
            _ if self.from_site => self.site(cx),
            Some(style) => self.editor(style, cx),
            None => div().flex_1().child(caption(
                "A style guide holds the rules, logos and graphics of a brand or a series. The AI \
                 follows it in every project that you choose it for. If the brand has a website, an AI can \
                 write one from it.",
            )),
        };
        let has_guide = self.shown.is_some() && !self.from_site;
        let problem = self.session.read(cx).problem.clone();
        dialog("Style guides", px(860.0), |panel| {
            panel
                .child(div().flex().gap_4().child(list).child(editor))
                .children(problem.map(|p| note(theme::PLAYHEAD, p)))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .when(has_guide, |row| {
                            row.child(
                                Button::new("delete-style-guide")
                                    .ghost()
                                    .small()
                                    .label("Delete...")
                                    .accessibility_label("Delete this style guide")
                                    .on_click(
                                        cx.listener(|this, _, window, cx| this.delete(window, cx)),
                                    ),
                            )
                        })
                        .child(
                            Button::new("close-style-guides")
                                .primary()
                                .small()
                                .label("Done")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        ),
                )
        })
        .on_drop(cx.listener(|this, dropped: &ExternalPaths, _, cx| {
            // Or the window would put it on the timeline.
            cx.stop_propagation();
            this.add(dropped.paths().to_vec(), cx);
        }))
    }
}
