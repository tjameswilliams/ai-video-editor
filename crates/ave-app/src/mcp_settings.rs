//! The form about MCP: agents that may use the app, and programs whose tools
//! the AI in the chat can use.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use ave_ai::Cancel;
use ave_core::model::Id;
use ave_tools::{COMFY_HELPER, Helper};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    ClipboardItem, Context, Div, Entity, EventEmitter, SharedString, Subscription, Window, div, px,
};
use serde_json::json;
use uuid::Uuid;

use crate::connections::{
    ADDRESS, Connection, Connections, May, Settings, TOKEN, new_connection, token_id,
};
use crate::maker::{Maker, variables};
use crate::theme;
use crate::widgets::{caption, choice, dialog, note, options, picker, row};

/// Stands for a value that the keychain has.
const SAVED: &str = "(saved)";
/// Computers can be in many networks, also in ones that programs make.
const MOST_PLACES: usize = 3;

pub struct Closed;

#[derive(Clone, Copy, PartialEq)]
enum Page {
    Agents,
    Programs,
}

pub struct McpSettings {
    connections: Entity<Connections>,
    maker: Entity<Maker>,
    page: Page,
    port: Entity<InputState>,
    new_name: Entity<InputState>,
    /// Programs as they will be saved.
    programs: Vec<Helper>,
    /// What was typed into variables, by the ids of programs.
    secrets: BTreeMap<Id, BTreeMap<String, String>>,
    /// The program in the fields.
    shown: Option<Helper>,
    name: Entity<InputState>,
    command: Entity<InputState>,
    variables: Entity<TextareaState>,
    problem: Option<String>,
    /// What went well.
    news: Option<String>,
    trial: Option<Cancel>,
    _subscriptions: Vec<Subscription>,
}

impl EventEmitter<Closed> for McpSettings {}

impl Drop for McpSettings {
    fn drop(&mut self) {
        self.stop_trial();
    }
}

/// Copies what an agent needs to connect.
#[derive(Clone, Copy)]
pub enum Setup {
    ClaudeCode,
    Address,
    Program,
    Token,
}

impl Setup {
    const ALL: [(&str, Self); 4] = [
        ("Command for Claude Code", Self::ClaudeCode),
        ("Settings with the address (JSON)", Self::Address),
        ("Settings that start a program (JSON)", Self::Program),
        ("Only the token", Self::Token),
    ];
    /// Those that make sense on another computer, which may not have this app.
    const AWAY: [(&str, Self); 2] = [Self::ALL[0], Self::ALL[1]];

    fn text(self, address: &str, token: &str) -> String {
        let program = std::env::current_exe().unwrap_or_else(|_| "ave".into());
        let json = |server| {
            let all = json!({"mcpServers": {"ai-video-editor": server}});
            serde_json::to_string_pretty(&all).unwrap_or_default()
        };
        match self {
            Self::ClaudeCode => format!(
                "claude mcp add --transport http ai-video-editor {address} --header \"Authorization: Bearer {token}\""
            ),
            Self::Address => json(json!({
                "type": "http",
                "url": address,
                "headers": {"Authorization": format!("Bearer {token}")},
            })),
            Self::Program => json(json!({
                "command": program,
                "args": ["--mcp"],
                "env": {ADDRESS: address, TOKEN: token},
            })),
            Self::Token => token.into(),
        }
    }
}

impl McpSettings {
    pub fn new(
        connections: Entity<Connections>,
        maker: Entity<Maker>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut field = |placeholder: &'static str| {
            cx.new(|cx| InputState::new(window, cx).placeholder(placeholder))
        };
        let port = field("47811");
        let new_name = field("Name of the agent, such as Claude Code");
        let name = field("Name");
        let command = field("uvx some-mcp-server --option");
        let variables = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 5)
                .placeholder("NAME=value, one on each line")
        });
        let number = connections.read(cx).settings.port.to_string();
        port.update(cx, |i, cx| i.set_value(number, window, cx));
        let programs = maker.read(cx).programs.clone();
        let mut this = Self {
            _subscriptions: vec![
                cx.observe(&connections, |_, _, cx| cx.notify()),
                cx.subscribe_in(&port, window, |this, _, event, _, cx| {
                    if let InputEvent::PressEnter { .. } | InputEvent::Blur = event {
                        this.set_port(cx);
                    }
                }),
                cx.subscribe_in(&new_name, window, |this, _, event, window, cx| {
                    if let InputEvent::PressEnter { .. } = event {
                        this.add_connection(window, cx);
                    }
                }),
            ],
            connections,
            maker,
            page: Page::Agents,
            port,
            new_name,
            shown: None,
            programs: programs.clone(),
            secrets: BTreeMap::new(),
            name,
            command,
            variables,
            problem: None,
            news: None,
            trial: None,
        };
        if let Some(first) = programs.into_iter().next() {
            this.show(first, window, cx);
        }
        this
    }

    fn change(&mut self, change: impl FnOnce(&mut Settings), cx: &mut Context<Self>) {
        self.connections.update(cx, |c, cx| {
            let mut settings = c.settings.clone();
            change(&mut settings);
            if settings != c.settings {
                c.set_settings(settings, cx);
            }
        });
        cx.notify();
    }

    fn set_port(&mut self, cx: &mut Context<Self>) {
        match self.port.read(cx).value().trim().parse::<u16>() {
            Ok(port) if port >= 1024 => {
                self.problem = None;
                self.change(|s| s.port = port, cx);
            }
            _ => {
                self.problem = Some("The port is a number from 1024 to 65535".into());
                cx.notify();
            }
        }
    }

    fn add_connection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let name = self.new_name.read(cx).value().trim().to_string();
        if name.is_empty() {
            self.problem = Some("Give the connection a name first".into());
            cx.notify();
            return;
        }
        let (connection, token) = new_connection(&name);
        let saved = self.connections.read(cx).keys.clone();
        if let Err(e) = saved.set(&token_id(&connection.id), &token) {
            self.problem = Some(e);
            cx.notify();
            return;
        }
        self.problem = None;
        self.news = Some(format!("Copy the setup of {name} and give it to the agent"));
        self.new_name
            .update(cx, |i, cx| i.set_value("", window, cx));
        self.change(
            |s| {
                s.all.push(connection);
                s.is_on = true;
            },
            cx,
        );
    }

    fn remove_connection(&mut self, id: &str, cx: &mut Context<Self>) {
        let keys = self.connections.read(cx).keys.clone();
        self.change(|s| s.all.retain(|c| c.id != id), cx);
        self.problem = keys.set(&token_id(id), "").err();
    }

    /// `address` is where the agent reaches the app.
    pub fn copy(&mut self, id: &str, setup: Setup, address: &str, cx: &mut Context<Self>) {
        cx.notify();
        let connections = self.connections.read(cx);
        match connections.keys.get(&token_id(id)) {
            Ok(token) if !token.is_empty() => {
                let text = setup.text(address, &token);
                cx.write_to_clipboard(ClipboardItem::new_string(text));
                self.problem = None;
                self.news =
                    Some("Copied. It has a token in it, so treat it like a password".into());
            }
            Ok(_) => {
                self.problem =
                    Some("Its token is not in the keychain. Remove it and add another".into());
            }
            Err(e) => self.problem = Some(e),
        }
    }

    /// Puts a program in the fields.
    fn show(&mut self, program: Helper, window: &mut Window, cx: &mut Context<Self>) {
        self.stop_trial();
        self.problem = None;
        self.news = None;
        let typed = self.secrets.get(&program.id);
        let lines = program.variables.iter().map(|name| {
            let typed = typed.and_then(|t| t.get(name)).map(String::as_str);
            format!("{name}={}", typed.unwrap_or(SAVED))
        });
        let lines = lines.collect::<Vec<_>>().join("\n");
        let mut words = vec![program.command.clone()];
        words.extend(program.arguments.iter().cloned());
        words.retain(|w| !w.is_empty());
        let name = program.name.clone();
        self.name.update(cx, |i, cx| i.set_value(name, window, cx));
        self.command
            .update(cx, |i, cx| i.set_value(join_words(&words), window, cx));
        self.variables
            .update(cx, |i, cx| i.set_value(lines, window, cx));
        self.shown = Some(program);
        cx.notify();
    }

    /// Reads the fields into the programs. Returns whether they make sense.
    fn keep(&mut self, cx: &mut Context<Self>) -> bool {
        cx.notify();
        let Some(mut program) = self.shown.clone() else {
            return true;
        };
        self.problem = None;
        let name = self.name.read(cx).value().trim().to_string();
        let mut words = match split_words(&self.command.read(cx).value()) {
            Ok(words) if !words.is_empty() => words,
            Ok(_) => return self.refuse("Enter the command that starts the program"),
            Err(e) => return self.refuse(e),
        };
        let mut others = self.programs.iter().filter(|p| p.id != program.id);
        if name.is_empty() {
            return self.refuse("Enter a name");
        }
        if others.any(|p| p.name.eq_ignore_ascii_case(&name)) {
            return self.refuse("Another program has this name already");
        }
        let text = self.variables.read(cx).value().to_string();
        let mut values = BTreeMap::new();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            match line.split_once('=') {
                Some((name, value)) if !name.trim().is_empty() => {
                    values.insert(name.trim().to_string(), value.trim().to_string());
                }
                _ => return self.refuse("Variables are written as NAME=value, one on each line"),
            }
        }
        let names = values.keys().cloned().collect();
        let is_same = program.variables == names && values.values().all(|v| v == SAVED);
        if !is_same {
            let mut known = self.secrets.get(&program.id).cloned().unwrap_or_default();
            if values
                .iter()
                .any(|(n, v)| v == SAVED && !known.contains_key(n))
            {
                match variables(&*self.maker.read(cx).keys, &program.id) {
                    Ok(saved) => known.extend(saved),
                    Err(e) => return self.refuse(&e),
                }
            }
            for (name, value) in values.iter_mut().filter(|(_, v)| *v == SAVED) {
                *value = known.get(name).cloned().unwrap_or_default();
            }
            self.secrets.insert(program.id.clone(), values);
        }
        program.variables = names;
        program.name = name;
        program.command = words.remove(0);
        program.arguments = words;
        match self.programs.iter_mut().find(|p| p.id == program.id) {
            Some(old) => *old = program.clone(),
            None => self.programs.push(program.clone()),
        }
        self.shown = Some(program);
        true
    }

    fn refuse(&mut self, problem: &str) -> bool {
        self.problem = Some(problem.into());
        false
    }

    fn select(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.keep(cx)
            && let Some(program) = self.programs.iter().find(|p| p.id == id).cloned()
        {
            self.show(program, window, cx);
        }
    }

    pub fn add_program(&mut self, comfy: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        let mut program = match comfy {
            true => Helper::comfy(),
            false => Helper {
                id: Uuid::new_v4().to_string(),
                ..Helper::default()
            },
        };
        program.is_on = true;
        self.show(program, window, cx);
    }

    fn remove_program(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(shown) = self.shown.take() else {
            return;
        };
        self.programs.retain(|p| p.id != shown.id);
        self.secrets.remove(&shown.id);
        self.problem = None;
        if let Some(first) = self.programs.first().cloned() {
            self.show(first, window, cx);
        }
        cx.notify();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        let (programs, secrets) = (self.programs.clone(), &self.secrets);
        let saved = self
            .maker
            .update(cx, |m, cx| m.set_programs(programs, secrets, cx));
        match saved {
            Ok(()) => cx.emit(Closed),
            Err(e) => self.problem = Some(e),
        }
    }

    fn stop_trial(&mut self) {
        if let Some(cancel) = self.trial.take() {
            cancel.cancel();
        }
    }

    /// Starts the program shown and looks which tools it has.
    fn try_out(&mut self, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        let Some(helper) = self.shown.clone() else {
            return;
        };
        self.stop_trial();
        self.news = None;
        let cancel = Cancel::default();
        self.trial = Some(cancel.clone());
        let typed = self.secrets.get(&helper.id).cloned();
        let (keys, comfy) = {
            let maker = self.maker.read(cx);
            (maker.keys.clone(), maker.comfy_address())
        };
        let (tell, told) = async_channel::bounded(1);
        thread::spawn({
            let cancel = cancel.clone();
            move || {
                let secrets = match typed {
                    Some(typed) => Ok(typed),
                    None if helper.variables.is_empty() => Ok(BTreeMap::new()),
                    None => variables(&*keys, &helper.id),
                };
                // Started just for this, as it may be set up differently later.
                let programs = Arc::new(ave_connect::Programs::default());
                let answer = secrets
                    .and_then(|s| programs.tools(&helper.program(s, &comfy), &cancel))
                    .map(|tools| tools.len());
                _ = tell.try_send(answer);
            }
        });
        cx.spawn(async move |this, cx| {
            let Ok(answer) = told.recv().await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if cancel.is_cancelled() {
                    return;
                }
                this.trial = None;
                match answer {
                    Ok(1) => this.news = Some("It works, and has 1 tool".into()),
                    Ok(count) => this.news = Some(format!("It works, and has {count} tools")),
                    Err(e) => this.problem = Some(e),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn connection_row(&self, at: usize, connection: &Connection, cx: &mut Context<Self>) -> Div {
        let id = connection.id.clone();
        let used = match connection.last_used {
            Some(time) => format!("Used {}", ago(time)),
            None => "Never used".into(),
        };
        let (this, for_may, for_copy) = (cx.entity(), id.clone(), id.clone());
        let for_on = id.clone();
        let copying = this.clone();
        let connections = self.connections.read(cx);
        let (here, away) = (connections.address(), connections.away_addresses());
        div()
            .flex()
            .items_center()
            .gap_2()
            .child(
                Checkbox::new(("mcp-on", at))
                    .checked(connection.is_on)
                    .accessibility_label(format!("Let {} in", connection.name))
                    .on_click(cx.listener(move |this, on: &bool, _, cx| {
                        let on = *on;
                        this.change_one(&for_on, |c| c.is_on = on, cx);
                    })),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(SharedString::from(connection.name.clone())),
            )
            .child(caption(used).flex_none())
            .child(picker(
                ("mcp-may", at),
                format!("What {} may do", connection.name),
                options(&May::ALL),
                Some(&connection.may),
                move |may, _, cx| {
                    this.update(cx, |this, cx| {
                        this.change_one(&for_may, |c| c.may = may, cx);
                    });
                },
            ))
            .child(
                Button::new(("mcp-copy", at))
                    .outline()
                    .xsmall()
                    .label("Copy setup")
                    .accessibility_label(format!("Copy the setup of {}", connection.name))
                    .dropdown_caret(true)
                    .dropdown_menu(move |menu, _, _| {
                        let item = |(name, setup): (&'static str, Setup), address: &str| {
                            let (this, id) = (copying.clone(), for_copy.clone());
                            let address = address.to_string();
                            PopupMenuItem::new(name).on_click(move |_, _, cx| {
                                this.update(cx, |this, cx| this.copy(&id, setup, &address, cx));
                            })
                        };
                        let all = Setup::ALL.into_iter();
                        let menu = all.fold(menu, |menu, one| menu.item(item(one, &here)));
                        away.iter().take(MOST_PLACES).fold(menu, |menu, address| {
                            let place = format!("On another computer, at {}", short(address));
                            let menu = menu.separator().label(place);
                            let all = Setup::AWAY.into_iter();
                            all.fold(menu, |menu, one| menu.item(item(one, address)))
                        })
                    }),
            )
            .child(
                Button::new(("mcp-remove", at))
                    .ghost()
                    .xsmall()
                    .icon(IconName::Delete)
                    .tooltip("Remove. The agent cannot connect any more")
                    .accessibility_label(format!("Remove {}", connection.name))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.remove_connection(&id, cx);
                    })),
            )
    }

    fn change_one(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut Connection),
        cx: &mut Context<Self>,
    ) {
        self.change(
            |s| {
                if let Some(connection) = s.all.iter_mut().find(|c| c.id == id) {
                    change(connection);
                }
            },
            cx,
        );
    }

    fn agents(&self, cx: &mut Context<Self>) -> Div {
        let connections = self.connections.read(cx);
        let settings = connections.settings.clone();
        let state = match &connections.problem {
            Some(problem) => note(theme::PLAYHEAD, problem.clone()),
            None if connections.is_serving() => note(
                theme::AUDIO,
                format!("Answers at {}", connections.address()),
            ),
            None => note(theme::MUTED, "Switched off".to_string()),
        };
        let away = connections.away_addresses();
        let is_away = connections.is_serving() && settings.in_network;
        let rows = settings.all.iter().enumerate();
        let rows: Vec<_> = rows.map(|(i, c)| self.connection_row(i, c, cx)).collect();
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(caption(
                "Agents such as Claude Code can edit your projects while the app is open. Each one gets a token of its own, and you can undo what it does.",
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        Checkbox::new("mcp-serve")
                            .label("Let agents on this computer use the app")
                            .small()
                            .checked(settings.is_on)
                            .on_click(cx.listener(|this, on: &bool, _, cx| {
                                let on = *on;
                                this.change(|s| s.is_on = on, cx);
                            })),
                    )
                    .child(div().flex_1())
                    .child(caption("Port"))
                    .child(
                        div().w(px(72.0)).child(
                            Input::new(&self.port)
                                .id("mcp-port")
                                .aria_label("Port")
                                .xsmall(),
                        ),
                    ),
            )
            .when(settings.is_on, |form| {
                form.child(
                    Checkbox::new("mcp-network")
                        .label("Also let agents on other computers in your network use it")
                        .small()
                        .checked(settings.in_network)
                        .on_click(cx.listener(|this, on: &bool, _, cx| {
                            let on = *on;
                            this.change(|s| s.in_network = on, cx);
                        })),
                )
            })
            .child(state)
            .when(is_away, |form| {
                let places = match away.as_slice() {
                    [] => note(
                        theme::MUTED,
                        "This computer is in no network right now".to_string(),
                    ),
                    all => note(
                        theme::AUDIO,
                        format!("For other computers: {}", all.join(", ")),
                    ),
                };
                form.child(places).child(caption(
                    "Anyone in your network who has a token can work on your projects. Tokens and files are sent without encryption, so switch this on only in networks you trust.",
                ))
            })
            .children(rows)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div().flex_1().child(
                            Input::new(&self.new_name)
                                .id("mcp-new-name")
                                .aria_label("Name of a new agent")
                                .small(),
                        ),
                    )
                    .child(
                        Button::new("mcp-add")
                            .outline()
                            .small()
                            .icon(IconName::Plus)
                            .label("Add agent")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.add_connection(window, cx);
                            })),
                    ),
            )
    }

    fn programs(&self, cx: &mut Context<Self>) -> Div {
        let shown = self.shown.as_ref().map(|p| p.id.as_str());
        let is_new = |id: &str| self.programs.iter().all(|p| p.id != id);
        let unsaved = self.shown.iter().filter(|p| is_new(&p.id));
        let all = self.programs.iter().chain(unsaved).enumerate();
        let all: Vec<_> = all
            .map(|(i, program)| {
                let id = program.id.clone();
                let name = match program.name.as_str() {
                    "" => "New program".to_string(),
                    name => name.into(),
                };
                choice(Button::new(("program", i)), shown == Some(id.as_str()))
                    .small()
                    .w_full()
                    .label(name)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.select(&id, window, cx);
                    }))
            })
            .collect();
        let has_comfy = !is_new(COMFY_HELPER) || shown == Some(COMFY_HELPER);
        let this = cx.entity();
        let add = Button::new("add-program")
            .ghost()
            .small()
            .icon(IconName::Plus)
            .label("Add")
            .dropdown_menu(move |menu, _, _| {
                let item = |name: &'static str, comfy: bool| {
                    let this = this.clone();
                    PopupMenuItem::new(name).on_click(move |_, window, cx| {
                        this.update(cx, |this, cx| this.add_program(comfy, window, cx));
                    })
                };
                menu.when(!has_comfy, |m| m.item(item("ComfyUI", true)))
                    .item(item("Another program", false))
            });
        let list = div()
            .flex_none()
            .w(px(150.0))
            .flex()
            .flex_col()
            .gap_1()
            .children(all)
            .child(add);
        let fields = match &self.shown {
            Some(program) => self.program_fields(program, cx),
            None => div().flex_1().child(caption(
                "The AI in the chat can use the tools of any program that speaks MCP. Add one to start.",
            )),
        };
        div().flex().gap_4().child(list).child(fields)
    }

    fn program_fields(&self, program: &Helper, cx: &mut Context<Self>) -> Div {
        let switch = |id: &'static str,
                      label: &'static str,
                      on: bool,
                      set: fn(&mut Helper, bool),
                      cx: &mut Context<Self>| {
            Checkbox::new(id)
                .label(label)
                .small()
                .checked(on)
                .on_click(cx.listener(move |this, on: &bool, _, cx| {
                    if let Some(shown) = &mut this.shown {
                        set(shown, *on);
                    }
                    cx.notify();
                }))
        };
        let text = |label: &'static str, id: &'static str, input: &Entity<InputState>| {
            let input = Input::new(input).id(id).aria_label(label).small();
            row(label, div().child(input))
        };
        let is_comfy = program.id == COMFY_HELPER;
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap_2()
            .child(text("Name", "program-name", &self.name))
            .child(text("Command", "program-command", &self.command))
            .child(row(
                "Variables",
                div().child(
                    Textarea::new(&self.variables)
                        .aria_label("Variables")
                        .small(),
                ),
            ))
            .child(switch(
                "program-on",
                "The AI can use it",
                program.is_on,
                |p, on| p.is_on = on,
                cx,
            ))
            .when(is_comfy, |fields| {
                fields.child(switch(
                    "program-trusted",
                    "It may also install things, start and stop ComfyUI, and use paid services",
                    program.is_trusted,
                    |p, on| p.is_trusted = on,
                    cx,
                ))
            })
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(
                        Button::new("try-program")
                            .outline()
                            .xsmall()
                            .label("Try it")
                            .tooltip("Starts it and looks which tools it has")
                            .disabled(self.trial.is_some())
                            .on_click(cx.listener(|this, _, _, cx| this.try_out(cx))),
                    )
                    .child(
                        Button::new("remove-program")
                            .ghost()
                            .xsmall()
                            .label("Remove")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.remove_program(window, cx);
                            })),
                    ),
            )
            .child(caption(
                "Programs run on this computer with your rights, so add only ones you trust. What is in the variables is kept in the keychain.",
            ))
    }
}

impl Render for McpSettings {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let page = |id: &'static str, label: &'static str, page: Page, cx: &mut Context<Self>| {
            choice(Button::new(id), self.page == page)
                .small()
                .label(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.page = page;
                    (this.problem, this.news) = (None, None);
                    cx.notify();
                }))
        };
        let pages = div()
            .flex()
            .gap_2()
            .child(page(
                "mcp-agents",
                "Agents that use this app",
                Page::Agents,
                cx,
            ))
            .child(page(
                "mcp-programs",
                "Programs the AI can use",
                Page::Programs,
                cx,
            ));
        let content = match self.page {
            Page::Agents => self.agents(cx),
            Page::Programs => self.programs(cx),
        };
        let has_changes = self.page == Page::Programs;
        let news = match &self.trial {
            Some(_) => Some(note(
                theme::MUTED,
                "Starting it. The first time can take minutes...".to_string(),
            )),
            None => self.news.clone().map(|n| note(theme::AUDIO, n)),
        };
        dialog("Agents and tools (MCP)", px(680.0), |panel| {
            panel
                .child(pages)
                .child(content)
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .children(news)
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .when(has_changes, |buttons| {
                            buttons
                                .child(
                                    Button::new("cancel-mcp")
                                        .ghost()
                                        .small()
                                        .label("Cancel")
                                        .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                                )
                                .child(
                                    Button::new("save-mcp")
                                        .primary()
                                        .small()
                                        .label("Save")
                                        .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                                )
                        })
                        .when(!has_changes, |buttons| {
                            buttons.child(
                                Button::new("close-mcp")
                                    .primary()
                                    .small()
                                    .label("Done")
                                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                            )
                        }),
                )
        })
    }
}

/// An address without what is the same in all of them.
fn short(address: &str) -> &str {
    let address = address.trim_start_matches("http://");
    address.split(':').next().unwrap_or(address)
}

/// How long ago a time in seconds since 1970 was.
fn ago(time: u64) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    let seconds = now.unwrap_or_default().as_secs().saturating_sub(time);
    let count = |n: u64, what: &str| match n {
        1 => format!("1 {what} ago"),
        n => format!("{n} {what}s ago"),
    };
    match seconds {
        0..120 => "just now".into(),
        120..7200 => count(seconds / 60, "minute"),
        7200..172_800 => count(seconds / 3600, "hour"),
        _ => count(seconds / 86_400, "day"),
    }
}

/// Splits a command like a shell does, with quotes and backslashes.
fn split_words(text: &str) -> Result<Vec<String>, &'static str> {
    let mut words = vec![];
    let mut word: Option<String> = None;
    let mut quote = None;
    let mut letters = text.chars();
    while let Some(letter) = letters.next() {
        match (letter, quote) {
            (c, Some(q)) if c == q => quote = None,
            ('\\', None | Some('"')) => {
                let next = letters.next().ok_or("The command ends with a backslash")?;
                word.get_or_insert_default().push(next);
            }
            (c, Some(_)) => word.get_or_insert_default().push(c),
            ('"' | '\'', None) => {
                quote = Some(letter);
                word.get_or_insert_default();
            }
            (c, None) if c.is_whitespace() => words.extend(word.take()),
            (c, None) => word.get_or_insert_default().push(c),
        }
    }
    if quote.is_some() {
        return Err("A quote in the command is not closed");
    }
    words.extend(word);
    Ok(words)
}

/// The opposite of [`split_words`].
fn join_words(words: &[String]) -> String {
    let is_plain = |c: char| c.is_alphanumeric() || "-_./:@=+,%~".contains(c);
    let quoted = words.iter().map(|word| {
        if !word.is_empty() && word.chars().all(is_plain) {
            return word.clone();
        }
        format!("\"{}\"", word.replace('\\', "\\\\").replace('"', "\\\""))
    });
    quoted.collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_split_like_in_a_shell() {
        let words = |text| split_words(text).map(|w| w.join("|"));
        assert_eq!(words(" uvx  a-b "), Ok("uvx|a-b".into()));
        let with = r#"uvx --with "comfy-cli>=1.14.0" 'a "b"' c\ d """#;
        assert_eq!(
            words(with),
            Ok(r#"uvx|--with|comfy-cli>=1.14.0|a "b"|c d|"#.into())
        );
        assert!(words("a 'b").is_err() && words("a\\").is_err());
        let all = split_words(with).unwrap();
        assert_eq!(split_words(&join_words(&all)), Ok(all));
        assert_eq!(join_words(&["npx".into(), "-y".into()]), "npx -y");
    }
}
