//! The open library and project, and everything that can be done to them.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ave_core::clipboard::{Copied, InTheWay};
use ave_core::edit::EditError;
use ave_core::effects::EffectOwner;
use ave_core::model::{Clip, Id, Overlay, Placement, Timeline, TrackKind};
use ave_core::overlays::{Motion, MotionKind};
use ave_core::time::FrameRate;
use ave_graphics::{Properties, graphic_of};
use ave_player::Player;
use ave_store::{
    BrandGraphic, Edit, Folder, Guide, Incoming, Library, MediaDetails, MediaItem, MediaKind,
    MediaSize, NewBrandFile, NewMedia, Opened, Origin, Project,
};
use ave_tools::{Style, bring_in, to_keep, to_use};
use gpui_kit::{Context, Task};
use serde::Serialize;
use serde::de::DeserializeOwned;

/// What made a file, for those recorded in the app.
const RECORDING: &str = "recording";

fn new_media(name: &str, tool: &str, kind: MediaKind, size: MediaSize) -> NewMedia {
    NewMedia {
        kind,
        details: MediaDetails {
            name: name.into(),
            ..MediaDetails::default()
        },
        size,
        origin: Origin {
            tool: tool.into(),
            ..Origin::default()
        },
        workflow: None,
    }
}

pub struct Session {
    library: Library,
    /// The ones changed last come first, as it was when the app was opened. New
    /// ones go on top. The order stays, so that nothing moves under the pointer.
    pub projects: Vec<Project>,
    /// By name.
    pub folders: Vec<Folder>,
    /// All style guides, by name.
    pub guides: Vec<Guide>,
    pub open: Option<OpenProject>,
    /// Files still being copied in.
    pub importing: usize,
    /// The last thing that went wrong, until something else is done.
    pub problem: Option<String>,
    /// Copied clips and graphics, and the project they are from.
    copied: Option<(Id, Copied)>,
    /// For tests, which must not make noise.
    silent: bool,
}

pub struct OpenProject {
    pub id: Id,
    pub name: String,
    /// What the window shows.
    pub timeline: Arc<Timeline>,
    /// The saved timeline, while `timeline` shows a change that is still being
    /// made. See [`Session::preview`].
    saved: Option<Arc<Timeline>>,
    /// Names of the steps that can be undone and redone.
    pub undo: Option<String>,
    pub redo: Option<String>,
    pub media: Vec<MediaItem>,
    /// The style guides that the project follows.
    pub follows: Vec<Id>,
    /// Selected clips and graphics, the last one clicked at the end.
    pub selected: Vec<Id>,
    /// The track whose effects are shown. Only without a selected clip.
    pub track: Option<Id>,
    pub player: Player,
    /// A clip that is shown without its zooms, while people point at something
    /// in its picture.
    pub plain: Option<Id>,
    /// What the player has.
    pub played: Arc<Timeline>,
    /// What the project uses that cannot be shown. Found in the background, as
    /// scripts have to be tried out for it.
    pub missing: Vec<String>,
    /// The timeline that `missing` is about, or will be soon.
    checked: Option<Arc<Timeline>>,
    checking: Task<()>,
    /// Redraws the window when the player has something new.
    _updates: Task<()>,
}

impl OpenProject {
    /// Brings the player up to date. Markers can be set while it plays, without
    /// a break.
    fn show_to_player(&mut self) {
        let mut timeline = self.timeline.clone();
        if let Some(id) = &self.plain {
            let timeline = Arc::make_mut(&mut timeline);
            let clips = timeline.tracks.iter_mut().flat_map(|t| &mut t.clips);
            for clip in clips.filter(|c| c.id == *id) {
                clip.zooms.clear();
                clip.hotspots.clear();
            }
        }
        if !self.played.plays_like(&timeline) {
            self.played = timeline.clone();
            self.player.set_timeline(timeline);
        }
    }

    /// What the settings panel is about: the only selected clip, or a track.
    pub fn target(&self) -> Option<EffectOwner> {
        match self.selected.as_slice() {
            [_] if self.graphic().is_some() => None,
            [clip] => Some(EffectOwner::Clip(clip.clone())),
            [] => self.track.clone().map(EffectOwner::Track),
            _ => None,
        }
    }

    /// The only selected item, if that is a graphic.
    pub fn graphic(&self) -> Option<&Overlay> {
        match self.selected.as_slice() {
            [id] => self.timeline.overlay(id),
            _ => None,
        }
    }

    /// The size of a clip's picture as seen, or the frame's when it is unknown.
    pub fn shape(&self, clip: &Clip) -> (f64, f64) {
        let item = self.media.iter().find(|m| m.file == clip.file);
        let size = item.and_then(|m| m.size.width.zip(m.size.height));
        let (width, height) = size.unwrap_or((self.timeline.width, self.timeline.height));
        (f64::from(width.max(1)), f64::from(height.max(1)))
    }
}

/// Where imported files go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// Only the project's media list.
    Media,
    /// Also the timeline, each file on a track of its own.
    NewTracks,
}

impl Session {
    pub fn new(library: Library, silent: bool) -> Self {
        let mut session = Self {
            library,
            projects: vec![],
            folders: vec![],
            guides: vec![],
            open: None,
            importing: 0,
            problem: None,
            copied: None,
            silent,
        };
        session.refresh_projects();
        session
    }

    /// Where clips' files are.
    pub fn media_folder(&self) -> PathBuf {
        self.library.file_path("")
    }

    /// Where something made from a media file is kept.
    pub fn preview_path(&self, file: &str, kind: &str) -> PathBuf {
        self.library.preview_path(file, kind)
    }

    /// Notes what went wrong, or clears the last problem.
    fn note<T, E: std::fmt::Display>(&mut self, result: Result<T, E>) -> Option<T> {
        match result {
            Ok(value) => {
                self.problem = None;
                Some(value)
            }
            Err(e) => {
                self.problem = Some(e.to_string());
                None
            }
        }
    }

    /// Reads the projects, folders and style guides again. Returns whether any
    /// changed.
    fn refresh_projects(&mut self) -> bool {
        let listed = self.library.projects();
        let listed = listed.and_then(|projects| {
            let follows = match &self.open {
                Some(open) => follows(&self.library, &open.id)?,
                None => vec![],
            };
            let (folders, guides) = (self.library.folders()?, self.library.guides()?);
            Ok((projects, folders, guides, follows))
        });
        let (mut projects, folders, guides, follows) = match listed {
            Ok(listed) => listed,
            Err(e) => {
                self.problem = Some(e.to_string());
                return true;
            }
        };
        let places = self.projects.iter().enumerate();
        let places: HashMap<&str, usize> = places.map(|(i, p)| (p.id.as_str(), i)).collect();
        // None, for new ones, sorts before the rest.
        projects.sort_by_key(|p| places.get(p.id.as_str()).copied());
        let mut changed = guides != self.guides;
        self.guides = guides;
        if let Some(open) = &mut self.open {
            changed |= open.follows != follows;
            open.follows = follows;
        }
        if projects == self.projects && folders == self.folders {
            return changed;
        }
        if let Some(open) = &mut self.open
            && let Some(project) = projects.iter().find(|p| p.id == open.id)
        {
            open.name.clone_from(&project.name);
        }
        (self.projects, self.folders) = (projects, folders);
        true
    }

    /// Changes projects, folders or style guides themselves, which cannot be
    /// undone.
    pub fn organize<T>(
        &mut self,
        change: impl FnOnce(&mut Library) -> ave_store::Result<T>,
        cx: &mut Context<Self>,
    ) -> Option<T> {
        cx.notify();
        let changed = change(&mut self.library);
        let changed = self.note(changed)?;
        self.refresh_projects();
        Some(changed)
    }

    pub fn create_project(
        &mut self,
        name: &str,
        folder: Option<&str>,
        size: (u32, u32),
        frame_rate: f64,
        cx: &mut Context<Self>,
    ) -> bool {
        let timeline = Timeline {
            width: size.0,
            height: size.1,
            frame_rate,
            ..Timeline::default()
        };
        let created = self.organize(|l| l.create_project(name, folder, &timeline), cx);
        if let Some(id) = &created {
            self.open_project(id, cx);
        }
        created.is_some()
    }

    pub fn rename_project(&mut self, id: &str, name: &str, cx: &mut Context<Self>) -> bool {
        self.organize(|l| l.rename_project(id, name), cx).is_some()
    }

    pub fn describe_project(&mut self, id: &str, description: &str, cx: &mut Context<Self>) {
        self.organize(|l| l.describe_project(id, description), cx);
    }

    /// Moves a project to a folder, or to the top level.
    pub fn move_project(&mut self, id: &str, folder: Option<&str>, cx: &mut Context<Self>) {
        self.organize(|l| l.move_project(id, folder), cx);
    }

    /// Copies a project and opens the copy.
    pub fn copy_project(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some(copy) = self.organize(|l| l.clone_project(id, None), cx) {
            self.open_project(&copy, cx);
        }
    }

    /// Deletes a project for good. Its files stay until
    /// [`Session::remove_unused_files`].
    pub fn delete_project(&mut self, id: &str, cx: &mut Context<Self>) -> bool {
        let is_deleted = self.organize(|l| l.delete_project(id), cx).is_some();
        if is_deleted {
            // The files of what was copied may be gone with it.
            self.copied.take_if(|(from, _)| from == id);
            self.open.take_if(|open| open.id == id);
        }
        is_deleted
    }

    /// Frees the space of files that nothing uses any more. Not while an export
    /// is running, which may still need them.
    pub fn remove_unused_files(&mut self) {
        // What goes wrong here can wait for the next time.
        if let Err(e) = self.library.remove_unused_files() {
            eprintln!("Unused files could not be removed: {e}");
        }
    }

    pub fn create_folder(&mut self, parent: Option<&str>, cx: &mut Context<Self>) -> Option<Id> {
        self.organize(|l| l.create_folder("New folder", parent), cx)
    }

    pub fn rename_folder(&mut self, id: &str, name: &str, cx: &mut Context<Self>) {
        self.organize(|l| l.rename_folder(id, name), cx);
    }

    pub fn move_folder(&mut self, id: &str, parent: Option<&str>, cx: &mut Context<Self>) {
        self.organize(|l| l.move_folder(id, parent), cx);
    }

    /// Deletes a folder. What it held moves to the top level.
    pub fn delete_folder(&mut self, id: &str, cx: &mut Context<Self>) {
        self.organize(|l| l.delete_folder(id), cx);
    }

    /// The folders that a folder is in, from the inside out, with itself first.
    pub fn folders_around(&self, folder: Option<&str>) -> Vec<&Folder> {
        let find = |id: &str| self.folders.iter().find(|f| f.id == id);
        let outwards = |f: &&Folder| f.parent.as_deref().and_then(find);
        std::iter::successors(folder.and_then(find), outwards).collect()
    }

    pub fn open_project(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.open.as_ref().is_some_and(|open| open.id == id) {
            return;
        }
        cx.notify();
        let loaded = self.library.project(id).and_then(|project| {
            let opened = self.library.open_project(id)?;
            Ok((
                project,
                opened,
                self.library.media(id)?,
                follows(&self.library, id)?,
            ))
        });
        let Some((project, opened, media, follows)) = self.note(loaded) else {
            return;
        };
        // The old player must be gone before a new one takes the speakers.
        self.open = None;
        let timeline = Arc::new(opened.timeline);
        let (wake, woken) = async_channel::bounded(1);
        let folder = self.media_folder();
        let locate = move |file: &str| folder.join(file);
        let wake = move || {
            // When one is waiting already, that one is enough.
            let _ = wake.try_send(());
        };
        let start = if self.silent {
            Player::new_silent
        } else {
            Player::new
        };
        let player = start(timeline.clone(), (2, 2), locate, wake);
        let updates = cx.spawn(async move |this, cx| {
            while woken.recv().await.is_ok() {
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    return;
                }
            }
        });
        let played = timeline.clone();
        self.open = Some(OpenProject {
            id: project.id,
            name: project.name,
            timeline,
            saved: None,
            undo: opened.undo,
            redo: opened.redo,
            media,
            follows,
            selected: vec![],
            track: None,
            player,
            plain: None,
            played,
            missing: vec![],
            checked: None,
            checking: Task::ready(()),
            _updates: updates,
        });
        self.look_for_missing(cx);
    }

    fn look_for_missing(&mut self, cx: &mut Context<Self>) {
        let Some(open) = &mut self.open else { return };
        let same = |t: &Arc<Timeline>| Arc::ptr_eq(t, &open.timeline);
        if open.checked.as_ref().is_some_and(same) {
            return;
        }
        let timeline = open.timeline.clone();
        open.checked = Some(timeline.clone());
        let work = async move { ave_render::unsupported(&timeline) };
        let work = cx.background_executor().spawn(work);
        open.checking = cx.spawn(async move |this, cx| {
            let missing = work.await;
            let _ = this.update(cx, |this, cx| {
                if let Some(open) = &mut this.open
                    && open.missing != missing
                {
                    open.missing = missing;
                    cx.notify();
                }
            });
        });
    }

    /// A choice that holds for the whole library.
    pub fn setting<T: DeserializeOwned>(&mut self, name: &str) -> Option<T> {
        let setting = self.library.setting(name);
        self.note(setting).flatten()
    }

    pub fn set_setting(&mut self, name: &str, value: &impl Serialize) {
        let set = self.library.set_setting(name, value);
        self.note(set);
    }

    /// Makes one undoable change to the timeline.
    pub fn edit<T>(
        &mut self,
        label: &str,
        change: impl FnOnce(&mut Timeline) -> Result<T, EditError>,
        cx: &mut Context<Self>,
    ) -> Option<T> {
        self.edit_in_group(Edit { label, group: None }, change, cx)
    }

    /// Like [`Session::edit`]. Edits in a row with the same group are undone
    /// together, such as every letter typed into a title.
    pub fn edit_in_group<T>(
        &mut self,
        label: Edit,
        change: impl FnOnce(&mut Timeline) -> Result<T, EditError>,
        cx: &mut Context<Self>,
    ) -> Option<T> {
        cx.notify();
        let id = self.open.as_ref()?.id.clone();
        let edited = self.library.edit(&id, label, change);
        let Some((value, opened)) = self.note(edited) else {
            self.end_preview();
            return None;
        };
        self.show(opened);
        self.look_for_missing(cx);
        Some(value)
    }

    /// Like [`Session::edit`], for work that took so long that another project
    /// may be open now.
    pub fn edit_project<T>(
        &mut self,
        project: &str,
        label: &str,
        change: impl FnOnce(&mut Timeline) -> Result<T, EditError>,
        cx: &mut Context<Self>,
    ) -> Option<T> {
        if self.open.as_ref().is_some_and(|open| open.id == project) {
            return self.edit(label, change, cx);
        }
        cx.notify();
        let edited = self.library.edit(project, label, change);
        self.note(edited).map(|(value, _)| value)
    }

    /// Makes a change for the AI. What goes wrong is for the AI to know, not for
    /// people. Changes in a row with the same group are undone together.
    pub fn edit_for_ai(
        &mut self,
        project: &str,
        label: Edit,
        change: ave_tools::Change,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let edited = self.library.edit(project, label, change);
        let ((), opened) = edited.map_err(|e| e.to_string())?;
        if self.open.as_ref().is_some_and(|open| open.id == project) {
            self.show(opened);
            self.look_for_missing(cx);
            let refreshed = self.refresh_media();
            self.note(refreshed);
            cx.notify();
        }
        Ok(())
    }

    /// Lets something in the background use the library for a moment.
    pub fn lend_library(
        &mut self,
        work: Box<dyn FnOnce(&mut Library) + Send>,
        cx: &mut Context<Self>,
    ) {
        let known = |l: &Library| (l.transcript_changes(), l.scene_changes());
        let before = known(&self.library);
        work(&mut self.library);
        if self.refresh_projects() || known(&self.library) != before {
            cx.notify();
        }
        let Some(open) = &mut self.open else { return };
        let media = self.library.media(&open.id);
        if let Ok(media) = media
            && media != open.media
        {
            open.media = media;
            cx.notify();
        }
    }

    /// For what is kept with projects but not shown by the session.
    pub fn library(&mut self) -> &mut Library {
        &mut self.library
    }

    /// Shows what a change would do without making it, such as while a slider is
    /// being dragged. The next edit replaces it. During playback nothing is
    /// shown, because starting over with every movement would stop the sound.
    pub fn preview(
        &mut self,
        change: impl FnOnce(&mut Timeline) -> Result<(), EditError>,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = &mut self.open else { return };
        if open.player.is_playing() {
            return;
        }
        let saved = open.saved.get_or_insert_with(|| open.timeline.clone());
        let mut after = (**saved).clone();
        if change(&mut after).is_ok() && after != *open.timeline {
            open.timeline = Arc::new(after);
            open.show_to_player();
            cx.notify();
        }
    }

    fn end_preview(&mut self) {
        if let Some(open) = &mut self.open
            && let Some(saved) = open.saved.take()
        {
            open.timeline = saved;
            open.show_to_player();
        }
    }

    /// Shows a clip without its zooms, or no clip any more.
    pub fn show_plain(&mut self, clip: Option<Id>, cx: &mut Context<Self>) {
        if let Some(open) = &mut self.open
            && open.plain != clip
        {
            open.plain = clip;
            open.show_to_player();
            cx.notify();
        }
    }

    pub fn undo(&mut self, cx: &mut Context<Self>) {
        self.step(Library::undo, cx);
    }

    pub fn redo(&mut self, cx: &mut Context<Self>) {
        self.step(Library::redo, cx);
    }

    fn step(
        &mut self,
        step: fn(&mut Library, &str) -> ave_store::Result<Option<Opened>>,
        cx: &mut Context<Self>,
    ) {
        cx.notify();
        let Some(open) = &self.open else { return };
        let done = step(&mut self.library, &open.id);
        if let Some(Some(opened)) = self.note(done) {
            self.show(opened);
            self.look_for_missing(cx);
        }
    }

    fn show(&mut self, opened: Opened) {
        let Some(open) = &mut self.open else { return };
        open.undo = opened.undo;
        open.redo = opened.redo;
        open.saved = None;
        let timeline = &opened.timeline;
        open.selected.retain(|id| timeline.span_of(id).is_some());
        open.track
            .take_if(|id| timeline.tracks.iter().all(|t| t.id != *id));
        if *open.timeline != *timeline {
            open.timeline = Arc::new(opened.timeline);
            open.show_to_player();
        }
    }

    /// Copies files into the library in the background.
    pub fn import(&mut self, paths: Vec<PathBuf>, place: Place, cx: &mut Context<Self>) {
        let Some(open) = &self.open else {
            self.problem = Some("Open or create a project first".into());
            cx.notify();
            return;
        };
        let project = open.id.clone();
        let importer = self.library.importer();
        self.importing += paths.len();
        self.problem = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let mut failed: Vec<String> = vec![];
            // One at a time, so that tracks end up in the order of the files.
            for path in paths {
                let importer = importer.clone();
                let name = file_name(&path);
                let copied = cx
                    .background_executor()
                    .spawn(async move { bring_in(&importer, &path) })
                    .await;
                let updated = this.update(cx, |session, cx| {
                    session.importing -= 1;
                    let added = copied.and_then(|(incoming, kind, size)| {
                        session
                            .add(&project, &name, incoming, (kind, size), place, cx)
                            .map_err(|e| e.to_string())
                    });
                    if let Err(e) = added {
                        failed.push(format!("{name}: {e}"));
                    }
                    // Files that follow must not hide what went wrong.
                    if !failed.is_empty() {
                        session.problem = Some(failed.join(". "));
                    }
                    cx.notify();
                });
                if updated.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    fn add(
        &mut self,
        project: &str,
        name: &str,
        incoming: Incoming,
        (kind, size): (MediaKind, MediaSize),
        place: Place,
        cx: &mut Context<Self>,
    ) -> ave_store::Result<()> {
        let media = new_media(name, "upload", kind, size);
        if self.projects.iter().all(|p| p.id != project) {
            // It was deleted meanwhile, so nobody misses the file.
            return Ok(());
        }
        let item = self.library.add_media(project, incoming, &media)?;
        if self.open.as_ref().is_none_or(|open| open.id != project) {
            // Another project was opened meanwhile. This one has it when it returns.
            return Ok(());
        }
        if place == Place::NewTracks && item.kind == MediaKind::Image {
            self.add_picture(&item.file, cx);
        } else if place == Place::NewTracks {
            let add = |timeline: &mut Timeline| {
                let track = timeline.add_track(track_kind(item.kind), name);
                timeline.append_clip(&track, &item.file, item.size.duration.unwrap_or(0.0))
            };
            self.edit(&format!("Add {name}"), add, cx);
        }
        self.refresh_media()
    }

    /// A second player, such as for a recording that is not in the library yet.
    /// `other` is a file outside of it, with the name that clips have for it.
    pub fn new_player(&self, timeline: Timeline, other: Option<(String, PathBuf)>) -> Player {
        let folder = self.media_folder();
        let locate = move |file: &str| match &other {
            Some((name, path)) if name == file => path.clone(),
            _ => folder.join(file),
        };
        let start = if self.silent {
            Player::new_silent
        } else {
            Player::new
        };
        start(Arc::new(timeline), (2, 2), locate, || {})
    }

    /// What the next recording in the open project is called.
    pub fn recording_name(&self) -> String {
        let media = self.open.iter().flat_map(|o| &o.media);
        let recordings = media.filter(|m| m.origin.tool == RECORDING).count();
        format!("Recording {}", recordings + 1)
    }

    /// Copies a recording into the library and then puts it on the timeline with
    /// `place`, which returns the clip to select.
    pub fn add_recording(
        &mut self,
        path: PathBuf,
        place: impl FnOnce(&mut Timeline, &MediaItem) -> Result<Id, EditError> + 'static,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), String>> {
        let Some(open) = &self.open else {
            return Task::ready(Err("Open or create a project first".into()));
        };
        let project = open.id.clone();
        let importer = self.library.importer();
        let ending = path.extension().unwrap_or_default().display().to_string();
        let name = format!("{}.{ending}", self.recording_name());
        let copied = cx
            .background_executor()
            .spawn(async move { bring_in(&importer, &path) });
        cx.spawn(async move |this, cx| {
            let (incoming, kind, size) = copied.await?;
            let added = this.update(cx, |session, cx| {
                let media = new_media(&name, RECORDING, kind, size);
                let item = session.library.add_media(&project, incoming, &media);
                let item = item.map_err(|e| e.to_string())?;
                let label = format!("Add {name}");
                let clip = session.edit_project(&project, &label, |t| place(t, &item), cx);
                session.refresh_media().map_err(|e| e.to_string())?;
                let clip = clip.ok_or("It is in the media, but not on the timeline")?;
                if let Some(open) = session.open.as_mut().filter(|o| o.id == project) {
                    open.selected = vec![clip];
                    open.track = None;
                }
                cx.notify();
                Ok(())
            });
            added.unwrap_or(Ok(()))
        })
    }

    fn refresh_media(&mut self) -> ave_store::Result<()> {
        if let Some(open) = &mut self.open {
            open.media = self.library.media(&open.id)?;
        }
        Ok(())
    }

    /// An item as it is now. What the timeline uses is only read again with the
    /// list, not after every edit.
    pub fn item_now(&mut self, id: &str) -> Option<MediaItem> {
        let read = self.refresh_media();
        self.note(read);
        let media = &self.open.as_ref()?.media;
        media.iter().find(|m| m.id == id).cloned()
    }

    /// Puts a new graphic at the playhead and selects it. `settings` are added to
    /// the ones it starts with. The playhead goes to where it has come in, as
    /// there would be nothing to see before that.
    pub fn add_graphic(
        &mut self,
        graphic: &ave_graphics::Graphic,
        settings: Properties,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = &self.open else { return };
        let start = frame_start(&open.timeline, open.player.position());
        let mut properties = graphic.start();
        properties.extend(settings);
        let [x, y, width, height] = graphic.place;
        let overlay = Overlay {
            component: graphic.id.into(),
            properties,
            start,
            end: start + graphic.seconds,
            placement: Placement {
                x,
                y,
                width,
                height,
            },
            enter: Motion::FADE,
            exit: Motion::FADE,
            ..Overlay::default()
        };
        let label = format!("Add {}", graphic.name.to_lowercase());
        self.add_at_playhead(&label, overlay, cx);
    }

    /// Puts a graphic of a style guide at the playhead.
    pub fn add_brand_graphic(&mut self, saved: &BrandGraphic, cx: &mut Context<Self>) {
        let Some(open) = &self.open else { return };
        let overlay = to_use(saved, frame_start(&open.timeline, open.player.position()));
        self.add_at_playhead(&format!("Add {}", saved.name), overlay, cx);
    }

    fn add_at_playhead(&mut self, label: &str, overlay: Overlay, cx: &mut Context<Self>) {
        // Graphics without a motion often come in by themselves.
        let comes_in = match overlay.enter.kind {
            MotionKind::None => 1.0,
            _ => overlay.enter.seconds,
        };
        let there = overlay.start + comes_in.min(overlay.duration() / 2.0);
        let added = self.edit(label, |t| t.add_overlay(overlay), cx);
        if let (Some(id), Some(open)) = (added, &mut self.open) {
            open.selected = vec![id];
            open.track = None;
            if !open.player.is_playing() {
                let there = frame_start(&open.timeline, there);
                self.seek(there, cx);
            }
        }
    }

    /// Keeps a graphic in a style guide, under a name that is free there.
    /// Returns that name.
    pub fn keep_graphic(
        &mut self,
        graphic: &Overlay,
        guide: &str,
        name: &str,
        cx: &mut Context<Self>,
    ) -> Option<String> {
        let kept = to_keep(graphic);
        let graphic = self.note(kept)?;
        self.organize(
            |library| {
                let taken = library.brand_graphics(guide)?;
                let taken: Vec<String> = taken.iter().map(|g| g.name.to_lowercase()).collect();
                let others = (2..).map(|n| format!("{name} {n}"));
                let mut names = std::iter::once(name.to_string()).chain(others);
                let name = names.find(|n| !taken.contains(&n.to_lowercase()));
                let name = name.unwrap_or_default();
                library.save_brand_graphic(guide, &name, "", &graphic)?;
                Ok(name)
            },
            cx,
        )
    }

    /// The style guides that a project follows, with all that is in them.
    pub fn styles(&self, project: &str) -> Vec<Style> {
        Style::of_project(&self.library, project).unwrap_or_default()
    }

    /// One style guide with all that is in it.
    pub fn style(&self, guide: &str) -> Option<Style> {
        let guide = self.library.guide(guide).ok()?;
        Style::read(&self.library, guide).ok()
    }

    /// Copies pictures into a style guide.
    pub fn add_brand_files(
        &mut self,
        guide: &str,
        paths: Vec<PathBuf>,
        role: &'static str,
        cx: &mut Context<Self>,
    ) {
        let (guide, importer) = (guide.to_string(), self.library.importer());
        self.importing += paths.len();
        self.problem = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let mut failed: Vec<String> = vec![];
            for path in paths {
                let importer = importer.clone();
                let name = file_name(&path);
                let work = async move { bring_in(&importer, &path) };
                let copied = cx.background_executor().spawn(work).await;
                let updated = this.update(cx, |session, cx| {
                    session.importing -= 1;
                    let added = copied.and_then(|(incoming, kind, size)| {
                        if kind != MediaKind::Image {
                            return Err("only pictures can be kept in a style guide".into());
                        }
                        let new = NewBrandFile {
                            name: name.clone(),
                            role: role.into(),
                            label: String::new(),
                            size: size.width.zip(size.height),
                        };
                        let added = session.library.add_brand_file(&guide, incoming, &new);
                        added.map_err(|e| e.to_string())
                    });
                    if let Err(e) = added {
                        failed.push(format!("{name}: {e}"));
                    }
                    session.refresh_projects();
                    if !failed.is_empty() {
                        session.problem = Some(failed.join(". "));
                    }
                    cx.notify();
                });
                if updated.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    /// Selects a graphic that was made in the background and goes to where it can
    /// be seen, unless people went on with something else.
    pub fn show_made(&mut self, project: &str, id: Id, cx: &mut Context<Self>) {
        let Some(open) = &mut self.open else { return };
        let Some((start, end)) = open.timeline.overlay(&id).map(|o| (o.start, o.end)) else {
            return;
        };
        let stayed = (open.player.position() - start).abs() < 0.001;
        if open.id != project || open.player.is_playing() || !stayed {
            return;
        }
        open.selected = vec![id];
        open.track = None;
        let there = start + f64::min(1.0, (end - start) / 2.0);
        let there = frame_start(&open.timeline, there);
        self.seek(there, cx);
    }

    fn add_picture(&mut self, file: &str, cx: &mut Context<Self>) {
        let image = ave_graphics::find("image.basic").expect("it is in the library");
        let settings = [("src".to_string(), file.into())].into_iter().collect();
        self.add_graphic(image, settings, cx);
    }

    /// Puts a media item after the last clip on the track of the selected clip,
    /// or else on the first track that takes it. Pictures go at the playhead.
    pub fn place(&mut self, media: &str, cx: &mut Context<Self>) {
        let Some(open) = &self.open else { return };
        let Some(item) = open.media.iter().find(|m| m.id == media).cloned() else {
            return;
        };
        if item.kind == MediaKind::Image {
            self.add_picture(&item.file, cx);
            let refreshed = self.refresh_media();
            self.note(refreshed);
            return;
        }
        let kind = track_kind(item.kind);
        let near = open.selected.last().cloned();
        let name = item.details.name.clone();
        let placed = self.edit(
            &format!("Add {name}"),
            |timeline| {
                let takes = |t: &&ave_core::model::Track| t.kind == kind && !t.locked;
                let mut tracks = timeline.tracks.iter().filter(takes);
                let beside = |id: &Id| tracks.clone().find(|t| t.clip(id).is_some());
                let track = near.as_ref().and_then(beside).or_else(|| tracks.next());
                let track = match track {
                    Some(track) => track.id.clone(),
                    None => timeline.add_track(kind, &name),
                };
                timeline.append_clip(&track, &item.file, item.size.duration.unwrap_or(0.0))
            },
            cx,
        );
        if let (Some(clip), Some(open)) = (placed, &mut self.open) {
            open.selected = vec![clip];
            open.track = None;
        }
        let refreshed = self.refresh_media();
        if let Err(e) = refreshed {
            self.problem = Some(e.to_string());
        }
    }

    /// Cuts the selected clips and graphics at the playhead, or every clip under
    /// it when nothing is selected.
    pub fn split(&mut self, cx: &mut Context<Self>) {
        let Some(open) = &self.open else { return };
        let time = frame_start(&open.timeline, open.player.position());
        let under = |id: &Id| {
            let span = open.timeline.span_of(id);
            span.is_some_and(|(start, end)| start < time && time < end)
        };
        let clips: Vec<Id> = if open.selected.is_empty() {
            let unlocked = open.timeline.tracks.iter().filter(|t| !t.locked);
            let all = unlocked.flat_map(|t| &t.clips);
            // Sound that is locked to a clip is cut along with it.
            let leading = all.filter(|c| c.leader().is_none());
            leading.map(|c| c.id.clone()).filter(under).collect()
        } else {
            let selected = open.selected.iter();
            selected.filter(|id| under(id)).cloned().collect()
        };
        if clips.is_empty() {
            let what = match open.selected.is_empty() {
                true => "Move the playhead over a clip to split it",
                false => "Move the playhead over what is selected to split it",
            };
            self.problem = Some(what.into());
            cx.notify();
            return;
        }
        self.edit(
            "Split",
            |timeline| {
                for id in &clips {
                    // An earlier cut may have cut this one too.
                    let span = timeline.span_of(id);
                    if span.is_some_and(|(start, end)| start < time && time < end) {
                        timeline.split(id, time)?;
                    }
                }
                Ok(())
            },
            cx,
        );
    }

    /// Holds the frame at the playhead, pushing back the rest of the track.
    pub fn freeze(&mut self, clip: &str, cx: &mut Context<Self>) {
        const LENGTH: f64 = 3.0;
        let Some(open) = &self.open else { return };
        let time = frame_start(&open.timeline, open.player.position());
        self.edit(
            "Freeze frame",
            |timeline| timeline.freeze_frame(clip, time, LENGTH),
            cx,
        );
    }

    pub fn delete_selected(&mut self, cx: &mut Context<Self>) {
        self.delete("Delete", cx);
    }

    fn delete(&mut self, label: &str, cx: &mut Context<Self>) {
        let Some(open) = &self.open else { return };
        if open.selected.is_empty() {
            return;
        }
        let doomed = open.selected.clone();
        self.edit(
            label,
            |timeline| {
                let ids: Vec<&str> = doomed.iter().map(Id::as_str).collect();
                timeline.delete(&ids)
            },
            cx,
        );
    }

    /// Remembers what is selected. Returns whether anything is.
    pub fn copy(&mut self) -> bool {
        let Some(open) = &self.open else { return false };
        let copied = open.timeline.copy(&open.selected);
        let Some(copied) = copied else { return false };
        self.copied = Some((open.id.clone(), copied));
        true
    }

    pub fn cut(&mut self, cx: &mut Context<Self>) {
        if self.copy() {
            self.delete("Cut", cx);
        }
    }

    /// Puts what was copied at the playhead, which moves to their end so that
    /// pasting again continues there.
    pub fn paste(&mut self, cx: &mut Context<Self>) {
        let (Some(open), Some((from, copied))) = (&self.open, self.copied.clone()) else {
            return;
        };
        let at = frame_start(&open.timeline, open.player.position());
        if from != open.id {
            let to = open.id.clone();
            let pictures = copied.overlays().flat_map(|overlay| {
                let graphic = graphic_of(&overlay.component, &overlay.properties);
                graphic.map_or(vec![], |g| g.files(&overlay.properties))
            });
            for file in copied.files().into_iter().chain(pictures) {
                let shared = self.library.share_media(&from, &to, file);
                if self.note(shared).is_none() {
                    cx.notify();
                    return;
                }
            }
        }
        let pasted = self.edit("Paste", |t| t.paste(&copied, at, InTheWay::Keep), cx);
        self.show_new(pasted, true, cx);
    }

    /// Copies what is selected to straight after itself.
    pub fn duplicate(&mut self, cx: &mut Context<Self>) {
        let Some(open) = &self.open else { return };
        let clips = open.selected.clone();
        if !clips.is_empty() {
            let copies = self.edit("Duplicate", |t| t.duplicate(&clips), cx);
            self.show_new(copies, false, cx);
        }
    }

    /// Selects clips and graphics that were just added.
    fn show_new(&mut self, clips: Option<Vec<Id>>, go_to_end: bool, cx: &mut Context<Self>) {
        let refreshed = self.refresh_media();
        if let Err(e) = refreshed {
            self.problem = Some(e.to_string());
        }
        let (Some(clips), Some(open)) = (clips, &mut self.open) else {
            return;
        };
        let timeline = &open.timeline;
        // Locked sound is edited through its video.
        let leads = |id: &Id| timeline.clip(id).is_none_or(|c| c.leader().is_none());
        let ends = clips.iter().filter_map(|id| timeline.span_of(id));
        let end = ends.map(|(_, end)| end).fold(0.0, f64::max);
        open.selected = clips.iter().filter(|id| leads(id)).cloned().collect();
        open.track = None;
        if go_to_end {
            self.seek(end, cx);
        }
    }

    /// Selects a clip or graphic, or with `also` adds it to or takes it from the
    /// selection.
    pub fn select(&mut self, clip: Option<Id>, also: bool, cx: &mut Context<Self>) {
        let Some(open) = &mut self.open else { return };
        match clip {
            Some(id) if also => match open.selected.iter().position(|s| *s == id) {
                Some(at) => drop(open.selected.remove(at)),
                None => open.selected.push(id),
            },
            Some(id) => open.selected = vec![id],
            None if also => return,
            None => open.selected.clear(),
        }
        open.track = None;
        cx.notify();
    }

    /// Selects everything that can be changed, or everything on one track.
    /// Locked sound is edited through its video.
    pub fn select_all(&mut self, track: Option<&str>, cx: &mut Context<Self>) {
        let Some(open) = &mut self.open else { return };
        let timeline = &open.timeline;
        let tracks = timeline.tracks.iter().filter(|t| !t.locked);
        let tracks = tracks.filter(|t| track.is_none_or(|id| id == t.id));
        let items = tracks.flat_map(|t| {
            let clips = t.clips.iter().filter(|c| c.leader().is_none());
            let clips = clips.map(|c| c.id.clone());
            clips.chain(t.overlays.iter().map(|o| o.id.clone()))
        });
        open.selected = items.collect();
        open.track = None;
        cx.notify();
    }

    /// Changes what is known about a file.
    pub fn describe_media(&mut self, id: &str, details: &MediaDetails, cx: &mut Context<Self>) {
        let Some(open) = &self.open else { return };
        let changed = self.library.update_media(&open.id, id, details);
        let changed = changed.and_then(|()| self.refresh_media());
        self.note(changed);
        cx.notify();
    }

    /// Takes a file out of the project that nothing on the timeline uses.
    pub fn remove_media(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(open) = &self.open else { return };
        let removed = self.library.remove_media(&open.id, id);
        let removed = removed.and_then(|()| self.refresh_media());
        self.note(removed);
        cx.notify();
    }

    /// Shows the settings of a track, or stops showing them.
    pub fn show_track(&mut self, track: &str, cx: &mut Context<Self>) {
        let Some(open) = &mut self.open else { return };
        let shown = open.track.as_deref() == Some(track);
        open.track = (!shown).then(|| track.into());
        open.selected.clear();
        cx.notify();
    }

    pub fn toggle_play(&mut self, cx: &mut Context<Self>) {
        if let Some(open) = &self.open {
            if open.player.is_playing() {
                open.player.pause();
            } else {
                open.player.play();
            }
            cx.notify();
        }
    }

    pub fn seek(&mut self, time: f64, cx: &mut Context<Self>) {
        if let Some(open) = &self.open {
            let at_end = time >= open.timeline.duration();
            let frame = frame_start(&open.timeline, time);
            open.player.seek(if at_end { time } else { frame });
            cx.notify();
        }
    }

    /// Goes to the first frame that begins at a time or after it, as the frame
    /// around it still belongs to what was before.
    pub fn go_to(&mut self, time: f64, cx: &mut Context<Self>) {
        let rate = self.open.as_ref().map_or(30.0, |o| o.timeline.frame_rate);
        let frame = (time * rate - 0.001).ceil();
        self.seek((frame + 0.001) / rate, cx);
    }

    /// Moves the playhead by whole frames.
    pub fn step_frames(&mut self, by: i64, cx: &mut Context<Self>) {
        if let Some(open) = &self.open {
            open.player.pause();
            let rate = FrameRate::new(open.timeline.frame_rate);
            let frame = rate.frame_at(open.player.position());
            let time = rate.time_of(frame.saturating_add_signed(by));
            open.player.seek(time);
            cx.notify();
        }
    }
}

/// The style guides that a project follows.
fn follows(library: &Library, project: &str) -> ave_store::Result<Vec<Id>> {
    let followed = library.project_guides(project)?;
    Ok(followed.into_iter().map(|g| g.id).collect())
}

/// When the frame on screen at `time` starts. The playhead stands on frames, so
/// that cuts land between them.
pub fn frame_start(timeline: &Timeline, time: f64) -> f64 {
    let rate = FrameRate::new(timeline.frame_rate);
    rate.time_of(rate.frame_at(time))
}

fn track_kind(kind: MediaKind) -> TrackKind {
    match kind {
        MediaKind::Audio => TrackKind::Audio,
        MediaKind::Video | MediaKind::Image => TrackKind::Video,
    }
}

fn file_name(path: &Path) -> String {
    let name = path.file_stem().unwrap_or(path.as_os_str());
    name.to_string_lossy().into_owned()
}
