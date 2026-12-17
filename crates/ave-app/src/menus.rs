//! The menus for clips and tracks on the timeline, and for the preview.

use ave_core::edit::EditError;
use ave_core::model::{Clip, Id, Timeline, Track, TrackKind};
use ave_core::settings::ClipSetting;
use ave_core::tracks::TrackSetting;
use ave_store::MediaItem;
use ave_tools::Where;
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::{App, Context, Entity, SharedString, Window};

use crate::session::{OpenProject, Session, frame_start};
use crate::works::{Works, larger_than, sizes};

/// What the menus work on.
#[derive(Clone)]
pub struct Hands {
    pub session: Entity<Session>,
    pub works: Entity<Works>,
}

/// What a click on an item does.
type Act = fn(&mut Session, &mut Context<Session>);

impl Hands {
    fn open<'a>(&self, cx: &'a App) -> Option<&'a OpenProject> {
        self.session.read(cx).open.as_ref()
    }

    fn act(&self, name: &str, can: bool, act: Act) -> PopupMenuItem {
        let session = self.session.clone();
        let item = PopupMenuItem::new(SharedString::from(name.to_string())).disabled(!can);
        item.on_click(move |_, _, cx| session.update(cx, act))
    }

    /// One undoable change.
    fn edit(
        &self,
        name: &str,
        can: bool,
        label: &'static str,
        change: impl Fn(&mut Timeline) -> Result<(), EditError> + 'static,
    ) -> PopupMenuItem {
        let session = self.session.clone();
        let item = PopupMenuItem::new(SharedString::from(name.to_string())).disabled(!can);
        item.on_click(move |_, _, cx| {
            session.update(cx, |s, cx| s.edit(label, &change, cx));
        })
    }

    /// Offers smaller copies of the videos on some clips.
    fn smaller(
        &self,
        menu: PopupMenu,
        clips: &[Clip],
        window: &mut Window,
        cx: &mut Context<PopupMenu>,
    ) -> PopupMenu {
        let Some(open) = self.open(cx) else {
            return menu;
        };
        let sizes = sizes(open).map(|(name, size)| {
            let items = larger_than(open, clips.iter(), size);
            let ids: Vec<Id> = items.iter().map(|m| m.id.clone()).collect();
            let is_free = !items.is_empty() && !self.works.read(cx).has(&ids);
            (name, size, items, is_free)
        });
        if sizes.iter().all(|(_, _, items, _)| items.is_empty()) {
            return menu;
        }
        let works = self.works.clone();
        menu.submenu("Use a smaller copy", window, cx, move |menu, _, _| {
            sizes
                .iter()
                .fold(menu, |menu, (name, size, items, is_free)| {
                    let (works, size, items) = (works.clone(), *size, items.clone());
                    let item = PopupMenuItem::new(SharedString::from(name.clone()));
                    menu.item(item.disabled(!is_free).on_click(move |_, _, cx| {
                        works.update(cx, |w, cx| w.shrink(items.clone(), size, cx));
                    }))
                })
        })
    }
}

/// The size of a clip's picture, before it is turned.
fn shape(timeline: &Timeline, media: &[MediaItem], clip: &Clip) -> (u32, u32) {
    let item = media.iter().find(|m| m.file == clip.file);
    let size = item.and_then(|m| m.size.width.zip(m.size.height));
    size.unwrap_or((timeline.width, timeline.height))
}

/// Why clips cannot be joined, if so.
pub fn cannot_join(open: &OpenProject, clips: &[Id]) -> Option<EditError> {
    let timeline = &open.timeline;
    let joined = timeline.joined(clips, |c| shape(timeline, &open.media, c));
    joined.err()
}

/// For what is selected. `silence` opens the form for that.
pub fn for_selection(
    hands: &Hands,
    menu: PopupMenu,
    silence: impl Fn(Where, &mut Window, &mut App) + 'static,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let Some(open) = hands.open(cx) else {
        return menu;
    };
    let timeline = open.timeline.clone();
    let ids = open.selected.clone();
    let now = frame_start(&timeline, open.player.position());
    let is_under = |id: &Id| {
        let span = timeline.span_of(id);
        span.is_some_and(|(start, end)| start < now && now < end)
    };
    let on_locked = |id: &Id| timeline.track_of(id).is_some_and(|t| t.locked);
    let can_change = !ids.is_empty() && !ids.iter().any(on_locked);
    let clips: Vec<Clip> = ids
        .iter()
        .filter_map(|id| timeline.clip(id))
        .cloned()
        .collect();
    let can_split = can_change && ids.iter().any(is_under);
    let cannot_join = cannot_join(open, &ids);

    let mut menu = menu;
    if clips.len() > 1 {
        let is_free = !hands.works.read(cx).has(&ids);
        let (works, of) = (hands.works.clone(), ids.clone());
        let item = PopupMenuItem::new(format!("Join {} clips", ids.len()));
        let item = item.disabled(cannot_join.is_some() || !is_free);
        menu = menu.item(item.on_click(move |_, _, cx| {
            works.update(cx, |w, cx| w.join(of.clone(), cx));
        }));
        if let Some(problem) = cannot_join {
            menu = menu.label(problem.to_string());
        }
        menu = menu.separator();
    }
    menu = menu
        .item(hands.act("Split at the playhead", can_split, Session::split))
        .item(hands.act("Cut", can_change, Session::cut))
        .item(hands.act("Copy", true, |s, _| _ = s.copy()))
        .item(hands.act("Duplicate", can_change, Session::duplicate))
        .item(hands.act("Delete", can_change, Session::delete_selected));
    let ([clip], [_]) = (clips.as_slice(), ids.as_slice()) else {
        return match clips.is_empty() {
            true => menu,
            false => hands.smaller(menu.separator(), &clips, window, cx),
        };
    };

    let id = clip.id.clone();
    let track = timeline.track_of(&id);
    let is_video = track.is_some_and(|t| t.kind == TrackKind::Video);
    let plays = clip.freeze_at.is_none();
    menu = menu.separator();
    if plays && (!is_video || !clip.audio_muted) {
        let can = can_change && clip.leader().is_none();
        let place = Where::Clip(id.clone());
        let item = PopupMenuItem::new("Remove silence...").disabled(!can);
        menu = menu.item(item.on_click(move |_, window, cx| silence(place.clone(), window, cx)));
        let (works, span) = (hands.works.clone(), (clip.start, clip.end()));
        let track = track.map(|t| t.id.clone());
        let item = PopupMenuItem::new("Add an audiogram");
        menu = menu.item(item.on_click(move |_, _, cx| {
            works.update(cx, |w, cx| w.add_audiogram(track.clone(), span, cx));
        }));
    }
    if let Some(item) = sound_item(hands, open_media(hands, cx), clip, is_video, can_change) {
        menu = menu.item(item);
    }
    if is_video && plays {
        let session = hands.session.clone();
        let can = can_change && is_under(&id);
        let item = PopupMenuItem::new("Freeze this frame").disabled(!can);
        menu = menu.item(item.on_click(move |_, _, cx| {
            session.update(cx, |s, cx| s.freeze(&id, cx));
        }));
        menu = hands.smaller(menu, &clips, window, cx);
    }
    menu
}

fn open_media<'a>(hands: &Hands, cx: &'a App) -> &'a [MediaItem] {
    hands.open(cx).map_or(&[], |o| &o.media)
}

/// Takes the sound out of a video clip, or the other way around, or lets it go.
fn sound_item(
    hands: &Hands,
    media: &[MediaItem],
    clip: &Clip,
    is_video: bool,
    can: bool,
) -> Option<PopupMenuItem> {
    let id = clip.id.clone();
    if is_video {
        if clip.freeze_at.is_some() {
            return None;
        }
        if clip.audio_muted {
            let back = move |t: &mut Timeline| t.restore_audio(&id);
            return Some(hands.edit("Put the sound back", can, "Put the sound back", back));
        }
        let name = sound_name(media, clip);
        let take = move |t: &mut Timeline| t.extract_audio(&id, &name).map(drop);
        return Some(hands.edit("Extract the sound", can, "Extract the sound", take));
    }
    clip.linked_clip.as_ref()?;
    let locked = clip.locked;
    let (name, label) = match locked {
        true => ("Unlock from its video", "Unlock the sound"),
        false => ("Lock to its video", "Lock the sound"),
    };
    let lock = move |t: &mut Timeline| t.set_clip_lock(&id, !locked);
    Some(hands.edit(name, can, label, lock))
}

/// What a track for the sound of a clip is called.
pub fn sound_name(media: &[MediaItem], clip: &Clip) -> String {
    let item = media.iter().find(|m| m.file == clip.file);
    let name = item.map_or("Sound", |m| m.details.name.as_str());
    format!("{name} (audio)")
}

/// Sets the same on every clip of a track.
pub fn set_all(timeline: &mut Timeline, ids: &[Id], setting: ClipSetting) -> Result<(), EditError> {
    ids.iter().try_for_each(|id| timeline.set_clip(id, setting))
}

/// Makes every picture cover the frame.
pub fn fill_all(timeline: &mut Timeline, media: &[MediaItem], ids: &[Id]) -> Result<(), EditError> {
    for id in ids {
        let clip = timeline.clip(id).ok_or(EditError::ClipNotFound)?;
        let (width, height) = shape(timeline, media, clip);
        let shape = (f64::from(width.max(1)), f64::from(height.max(1)));
        let frame = (timeline.width, timeline.height);
        let at = ave_core::model::Placement::filling(clip.rotation.turn(shape), frame);
        timeline.set_clip(id, ClipSetting::Placement(at))?;
    }
    Ok(())
}

pub fn clips_of(track: &Track) -> Vec<Id> {
    track.clips.iter().map(|c| c.id.clone()).collect()
}

/// For a track. `silence` opens the form for that.
pub fn for_track(
    hands: &Hands,
    menu: PopupMenu,
    index: usize,
    silence: impl Fn(Where, &mut Window, &mut App) + 'static,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let Some(open) = hands.open(cx) else {
        return menu;
    };
    let Some(track) = open.timeline.tracks.get(index).cloned() else {
        return menu;
    };
    let count = open.timeline.tracks.len();
    let is_shown = open.track.as_ref() == Some(&track.id);
    let id = track.id.clone();
    let can = !track.locked;
    let has_clips = can && !track.clips.is_empty();
    let has_any = has_clips || can && !track.overlays.is_empty();
    let ids = clips_of(&track);

    let on_session = |name: &str, can: bool, act: fn(&mut Session, &str, &mut Context<Session>)| {
        let (session, id) = (hands.session.clone(), id.clone());
        let item = PopupMenuItem::new(SharedString::from(name.to_string())).disabled(!can);
        item.on_click(move |_, _, cx| session.update(cx, |s, cx| act(s, &id, cx)))
    };
    let to = |name: &str, can: bool, to: usize| {
        let id = id.clone();
        hands.edit(name, can, "Move track", move |t| t.move_track(&id, to))
    };
    let lock = {
        let (id, locked) = (id.clone(), track.locked);
        let name = if locked { "Unlock" } else { "Lock" };
        hands.edit(name, true, "Lock track", move |t| {
            t.set_track(&id, TrackSetting::Locked(!locked))
        })
    };
    let mut menu = menu
        .item(on_session("Settings", !is_shown, Session::show_track))
        .item(lock)
        .item(on_session(
            "Select everything on it",
            has_any,
            |s, id, cx| {
                s.select_all(Some(id), cx);
            },
        ))
        .separator()
        .item(to("Move up", index > 0, index.saturating_sub(1)))
        .item(to("Move down", index + 1 < count, index + 1));
    if track.kind != TrackKind::Graphics {
        let of = id.clone();
        let place = Where::Track(id.clone());
        let item = PopupMenuItem::new("Remove silence...").disabled(!has_clips);
        menu = menu
            .separator()
            .item(
                hands.edit("Close the gaps", has_clips, "Close gaps", move |t| {
                    t.close_gaps(&of, Some(0.0))
                }),
            )
            .item(item.on_click(move |_, window, cx| silence(place.clone(), window, cx)));
    }
    if track.kind == TrackKind::Video {
        let (fit, fill, media) = (ids.clone(), ids, open_media(hands, cx).to_vec());
        menu = menu
            .item(
                hands.edit("Fit all pictures", has_clips, "Fit pictures", move |t| {
                    let whole = ClipSetting::Placement(ave_core::model::Placement::FULL);
                    set_all(t, &fit, whole)
                }),
            )
            .item(
                hands.edit("Fill the frame", has_clips, "Fill the frame", move |t| {
                    fill_all(t, &media, &fill)
                }),
            );
        if can {
            menu = hands.smaller(menu, &track.clips, window, cx);
        }
    }
    menu.separator()
        .item(hands.edit("Delete track", can, "Delete track", move |t| {
            t.delete_track(&id)
        }))
}

/// For a place on the preview, with everything that is there, the frontmost
/// first.
pub fn for_preview(
    hands: &Hands,
    menu: PopupMenu,
    here: Vec<(Id, SharedString)>,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let Some(open) = hands.open(cx) else {
        return menu;
    };
    let selected = open.selected.clone();
    let has_picture = open.timeline.duration() > 0.0;
    let on_works = |name: &'static str, act: fn(&mut Works, &mut Context<Works>)| {
        let works = hands.works.clone();
        let item = PopupMenuItem::new(name).disabled(!has_picture);
        item.on_click(move |_, _, cx| works.update(cx, act))
    };
    let mut menu = menu;
    if !here.is_empty() {
        menu = menu.label("Select");
        for (id, name) in here {
            let session = hands.session.clone();
            let item = PopupMenuItem::new(name).checked(selected.contains(&id));
            menu = menu.item(item.on_click(move |_, _, cx| {
                session.update(cx, |s, cx| s.select(Some(id.clone()), false, cx));
            }));
        }
        menu = menu.separator();
    }
    menu.item(on_works("Save this frame...", Works::export_frame))
        .item(on_works("Add this frame to the media", Works::keep_frame))
}
