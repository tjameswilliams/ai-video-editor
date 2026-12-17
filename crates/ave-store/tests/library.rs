use std::convert::Infallible;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use ave_core::edit::EditError;
use ave_core::model::{Clip, Overlay, Timeline, Track, TrackKind, new_id};
use ave_store::{
    BrandFile, Edit, Error, Freed, Guide, Library, MAX_STEPS, MediaDetails, MediaItem, MediaKind,
    MediaSize, NewBrandFile, NewMedia, Origin,
};
use rusqlite::Connection;
use tempfile::TempDir;

struct Setup {
    library: Library,
    dir: TempDir,
}

fn setup() -> Setup {
    let dir = TempDir::new().unwrap();
    Setup {
        library: Library::open(dir.path().join("library")).unwrap(),
        dir,
    }
}

impl Setup {
    fn reopen(self) -> Setup {
        let Setup { library, dir } = self;
        drop(library);
        let folder = dir.path().join("library");
        let mut opened = Library::open(&folder);
        // A process that another test is starting holds on to the lock for a
        // moment, as it begins as a copy of this one.
        for _ in 0..100 {
            if !matches!(opened, Err(Error::InUse)) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
            opened = Library::open(&folder);
        }
        Setup {
            library: opened.unwrap(),
            dir,
        }
    }

    /// Adds a file holding `contents` to a project.
    fn add(&mut self, project: &str, name: &str, contents: &str) -> MediaItem {
        add(&mut self.library, self.dir.path(), project, name, contents)
    }

    fn project(&mut self, name: &str) -> String {
        self.library.create_project(name, None, &empty()).unwrap()
    }

    fn stored(&self) -> usize {
        fs::read_dir(self.dir.path().join("library/media"))
            .unwrap()
            .count()
    }
}

fn add(library: &mut Library, dir: &Path, project: &str, name: &str, contents: &str) -> MediaItem {
    let source = dir.join(name);
    fs::write(&source, contents).unwrap();
    let incoming = library.importer().copy(&source).unwrap();
    library
        .add_media(project, incoming, &new_media(name))
        .unwrap()
}

fn new_media(name: &str) -> NewMedia {
    NewMedia {
        kind: MediaKind::Video,
        details: MediaDetails {
            name: name.into(),
            ..Default::default()
        },
        size: MediaSize {
            duration: Some(1.5),
            width: Some(1920),
            height: Some(1080),
        },
        origin: Origin {
            tool: "upload".into(),
            ..Default::default()
        },
        workflow: None,
    }
}

fn empty() -> Timeline {
    Timeline {
        tracks: vec![Track {
            id: "v".into(),
            ..Track::default()
        }],
        ..Timeline::default()
    }
}

fn clip(id: &str, file: &str) -> Clip {
    Clip {
        id: id.into(),
        file: file.into(),
        trim_end: 10.0,
        media_duration: 10.0,
        ..Clip::default()
    }
}

/// An edit that cannot fail.
fn change(library: &mut Library, project: &str, edit: Edit, f: impl FnOnce(&mut Timeline)) {
    let f = |t: &mut Timeline| {
        f(t);
        Ok::<_, Infallible>(())
    };
    library.edit(project, edit, f).unwrap();
}

fn rename_track(library: &mut Library, project: &str, name: &str) {
    change(library, project, name.into(), |t| {
        t.tracks[0].name = name.into()
    });
}

fn track_name(library: &Library, project: &str) -> String {
    library.open_project(project).unwrap().timeline.tracks[0]
        .name
        .clone()
}

#[test]
fn projects_and_folders() {
    let mut s = setup();
    let l = &mut s.library;
    let work = l.create_folder(" Work ", None).unwrap();
    let client = l.create_folder("client", Some(&work)).unwrap();
    let a = l.create_project("First", Some(&client), &empty()).unwrap();
    let b = l.create_project("Second", None, &empty()).unwrap();
    assert_eq!(
        l.folders()
            .unwrap()
            .iter()
            .map(|f| f.name.as_str())
            .collect::<Vec<_>>(),
        ["client", "Work"]
    );

    assert!(matches!(
        l.move_folder(&work, Some(&client)),
        Err(Error::FolderInsideItself)
    ));
    assert!(matches!(
        l.move_folder(&work, Some(&work)),
        Err(Error::FolderInsideItself)
    ));
    assert!(matches!(
        l.move_folder(&work, Some("nope")),
        Err(Error::FolderNotFound)
    ));
    assert!(matches!(
        l.create_project("x", Some("nope"), &empty()),
        Err(Error::FolderNotFound)
    ));
    assert!(matches!(l.rename_project(&a, "  "), Err(Error::EmptyName)));
    assert!(matches!(
        l.rename_project("nope", "x"),
        Err(Error::ProjectNotFound)
    ));
    assert!(matches!(
        l.open_project("nope"),
        Err(Error::ProjectNotFound)
    ));

    std::thread::sleep(Duration::from_millis(5));
    l.rename_project(&a, "Renamed").unwrap();
    l.describe_project(&a, "About it").unwrap();
    let mut s = s.reopen();
    let l = &mut s.library;
    let listed = l.projects().unwrap();
    assert_eq!(
        listed.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
        [&a, &b]
    );
    assert_eq!(
        (listed[0].name.as_str(), listed[0].description.as_str()),
        ("Renamed", "About it")
    );

    // Deleting a folder moves its contents to the top level.
    l.delete_folder(&client).unwrap();
    assert_eq!(l.project(&a).unwrap().folder, None);
    l.move_project(&a, Some(&work)).unwrap();
    assert_eq!(l.project(&a).unwrap().folder, Some(work));
    l.delete_project(&a).unwrap();
    assert!(matches!(l.project(&a), Err(Error::ProjectNotFound)));
    assert_eq!(l.projects().unwrap().len(), 1);
}

#[test]
fn edits_survive_reopening_and_can_still_be_undone() {
    let mut s = setup();
    let p = s.project("p");
    let file = s.add(&p, "a.mp4", "footage").file;
    change(&mut s.library, &p, "Add clip".into(), |t| {
        t.tracks[0].clips.push(clip("c", &file))
    });
    let (tail, after) = s
        .library
        .edit(&p, "Split clip", |t| t.split("c", 10.0 / 3.0))
        .unwrap();
    assert_eq!(
        (after.undo.as_deref(), after.redo.as_deref()),
        (Some("Split clip"), None)
    );

    let mut s = s.reopen();
    assert_eq!(s.library.open_project(&p).unwrap(), after);
    assert!(after.timeline.clip(&tail).is_some());
    let undone = s.library.undo(&p).unwrap().unwrap();
    assert_eq!(
        (undone.undo.as_deref(), undone.redo.as_deref()),
        (Some("Add clip"), Some("Split clip"))
    );
    assert_eq!(undone.timeline.tracks[0].clips.len(), 1);

    let mut s = s.reopen();
    assert_eq!(s.library.open_project(&p).unwrap(), undone);
    let steps: Vec<_> = s
        .library
        .history(&p)
        .unwrap()
        .into_iter()
        .map(|h| (h.label, h.undone))
        .collect();
    assert_eq!(
        steps,
        [("Add clip".into(), false), ("Split clip".into(), true)]
    );
    assert_eq!(s.library.redo(&p).unwrap().unwrap(), after);
    assert!(s.library.redo(&p).unwrap().is_none());
    s.library.undo(&p).unwrap();
    s.library.undo(&p).unwrap();
    assert!(s.library.undo(&p).unwrap().is_none());
    assert_eq!(s.library.open_project(&p).unwrap().timeline, empty());
}

#[test]
fn a_new_edit_clears_redo() {
    let mut s = setup();
    let p = s.project("p");
    for name in ["1", "2", "3"] {
        rename_track(&mut s.library, &p, name);
    }
    s.library.undo(&p).unwrap();
    s.library.undo(&p).unwrap();
    rename_track(&mut s.library, &p, "other");
    assert!(s.library.redo(&p).unwrap().is_none());
    assert_eq!(
        s.library.undo(&p).unwrap().unwrap().timeline.tracks[0].name,
        "1"
    );
}

#[test]
fn only_the_latest_steps_are_kept() {
    let mut s = setup();
    let p = s.project("p");
    for i in 0..MAX_STEPS + 10 {
        rename_track(&mut s.library, &p, &i.to_string());
    }
    let mut undone = 0;
    while s.library.undo(&p).unwrap().is_some() {
        undone += 1;
    }
    assert_eq!(undone, MAX_STEPS);
    assert_eq!(track_name(&s.library, &p), "9");
}

#[test]
fn grouped_edits_are_one_step() {
    let mut s = setup();
    let p = s.project("p");
    rename_track(&mut s.library, &p, "mine");
    for name in ["a", "b", "c"] {
        let edit = Edit {
            label: name,
            group: Some("turn 1"),
        };
        change(&mut s.library, &p, edit, |t| t.tracks[0].name = name.into());
    }
    let edit = Edit {
        label: "next",
        group: Some("turn 2"),
    };
    change(&mut s.library, &p, edit, |t| t.tracks[0].name = "d".into());
    let labels: Vec<_> = s
        .library
        .history(&p)
        .unwrap()
        .into_iter()
        .map(|h| h.label)
        .collect();
    assert_eq!(labels, ["mine", "a", "next"]);
    assert_eq!(
        s.library.undo(&p).unwrap().unwrap().timeline.tracks[0].name,
        "c"
    );
    assert_eq!(
        s.library.undo(&p).unwrap().unwrap().timeline.tracks[0].name,
        "mine"
    );
}

#[test]
fn failed_and_empty_edits_save_nothing() {
    let mut s = setup();
    let p = s.project("p");
    rename_track(&mut s.library, &p, "one");
    rename_track(&mut s.library, &p, "two");
    s.library.undo(&p).unwrap();
    let before = s.library.open_project(&p).unwrap();

    let failed = s.library.edit(&p, "Split", |t| {
        t.tracks[0].name = "half done".into();
        t.split("nope", 1.0)
    });
    match failed {
        Err(Error::Rejected(e)) => assert_eq!(e.downcast_ref(), Some(&EditError::ClipNotFound)),
        other => panic!("{other:?}"),
    }
    let mut broken = |f: fn(&mut Timeline)| {
        s.library.edit(&p, "Broken", |t| {
            f(t);
            Ok::<_, Infallible>(())
        })
    };
    assert!(matches!(
        broken(|t| t.tracks[0].volume = f64::NAN),
        Err(Error::Unsavable)
    ));
    assert!(matches!(
        broken(|t| t.frame_rate = f64::INFINITY),
        Err(Error::Unsavable)
    ));
    let unknown = broken(|t| t.tracks[0].clips.push(clip("c", "elsewhere.mp4")));
    assert!(matches!(unknown, Err(Error::UnknownFile(f)) if f == "elsewhere.mp4"));
    change(&mut s.library, &p, "Nothing".into(), |_| {});
    // Redo is still there, so nothing was recorded.
    assert_eq!(s.library.open_project(&p).unwrap(), before);
    assert_eq!(before.redo.as_deref(), Some("two"));
}

#[test]
fn media_keeps_everything_recorded_about_it() {
    let mut s = setup();
    let p = s.project("p");
    let source = s.dir.path().join("Shot One.MP4");
    fs::write(&source, "pixels").unwrap();
    let incoming = s.library.importer().copy(&source).unwrap();
    assert_eq!(fs::read(incoming.path()).unwrap(), b"pixels");
    let new = NewMedia {
        origin: Origin {
            tool: "generate_video".into(),
            prompt: Some("A red Zebra".into()),
            seed: Some(i64::MAX),
            settings: [("steps".to_string(), 20.into())].into_iter().collect(),
            sources: vec!["other".into()],
            ..Default::default()
        },
        workflow: Some("{\"1\":{}}".into()),
        ..new_media("Shot one")
    };
    let item = s.library.add_media(&p, incoming, &new).unwrap();
    assert_eq!(
        (&item.origin, &item.details, item.size, item.bytes),
        (&new.origin, &new.details, new.size, 6)
    );
    assert!(item.file.ends_with(".mp4") && !item.on_timeline);
    assert_eq!(
        fs::read(s.library.file_path(&item.file)).unwrap(),
        b"pixels"
    );
    assert!(
        fs::metadata(s.library.file_path(&item.file))
            .unwrap()
            .permissions()
            .readonly()
    );
    assert_eq!(
        s.library.media_workflow(&p, &item.id).unwrap(),
        new.workflow
    );
    assert!(item.matches("zebra SHOT") && !item.matches("zebra blue"));

    let details = MediaDetails {
        name: "Better".into(),
        description: "Été".into(),
        tags: vec!["b-roll".into()],
        favorite: true,
    };
    s.library.update_media(&p, &item.id, &details).unwrap();
    change(&mut s.library, &p, "Add".into(), |t| {
        t.tracks[0].clips.push(clip("c", &item.file))
    });
    let s = s.reopen();
    let item = s.library.media_for_file(&p, &item.file).unwrap().unwrap();
    assert!(item.details == details && item.on_timeline && item.matches("été b-roll"));
    assert!(matches!(
        s.library.media_item(&p, "nope"),
        Err(Error::MediaNotFound)
    ));
}

#[test]
fn identical_files_and_clones_share_storage() {
    let mut s = setup();
    let p = s.project("p");
    let first = s.add(&p, "a.mp4", "same");
    let second = s.add(&p, "b.mov", "same");
    assert_eq!(first.file, second.file);
    assert_ne!(first.id, second.id);
    change(&mut s.library, &p, "Add".into(), |t| {
        t.tracks[0].clips.push(clip("c", &first.file))
    });
    let copy = s.library.clone_project(&p, None).unwrap();
    assert_eq!(s.stored(), 1);

    assert_eq!(s.library.project(&copy).unwrap().name, "p (Copy)");
    let opened = s.library.open_project(&copy).unwrap();
    assert_eq!(
        opened.timeline,
        s.library.open_project(&p).unwrap().timeline
    );
    assert_eq!((opened.undo, opened.redo), (None, None));
    assert_eq!(
        s.library.media(&copy).unwrap(),
        s.library.media(&p).unwrap()
    );

    // Neither project affects the other.
    rename_track(&mut s.library, &copy, "changed");
    s.library.remove_media(&copy, &first.id).unwrap();
    assert_eq!(track_name(&s.library, &p), "");
    assert_eq!(s.library.media(&p).unwrap().len(), 2);
    s.library.delete_project(&p).unwrap();
    assert_eq!(s.library.remove_unused_files().unwrap(), Freed::default());
    assert_eq!(fs::read(s.library.file_path(&first.file)).unwrap(), b"same");
}

#[test]
fn only_unused_files_are_removed() {
    let mut s = setup();
    let p = s.project("p");
    let [listed, playing, undone, redoable, graphic, script, unused] = [
        "listed", "playing", "undone", "redoable", "graphic", "script", "unused",
    ]
    .map(|name| s.add(&p, &format!("{name}.mp4"), name));
    let l = &mut s.library;
    let only = |file: &str| {
        let clip = clip("c", file);
        move |t: &mut Timeline| t.tracks[0].clips = vec![clip]
    };
    change(l, &p, "1".into(), only(&undone.file));
    change(l, &p, "2".into(), only(&playing.file));
    // JSON writes a form feed as \f, which puts another hex digit before the hash.
    let script_text = format!("image(\"\u{c}{}\")", script.file);
    let graphic_file = graphic.file.clone();
    change(l, &p, "3".into(), |t| {
        let properties =
            serde_json::json!({ "style": { "image": graphic_file }, "script": script_text });
        let overlay = Overlay {
            properties: properties.as_object().unwrap().clone(),
            ..Overlay::default()
        };
        t.tracks.push(Track {
            kind: TrackKind::Graphics,
            overlays: vec![overlay],
            ..Track::default()
        });
    });
    change(l, &p, "4".into(), only(&redoable.file));
    l.undo(&p).unwrap();
    for item in [&playing, &undone, &redoable, &graphic, &script, &unused] {
        l.remove_media(&p, &item.id).unwrap();
    }
    fs::write(l.folder().join("media/notes.txt"), "not ours").unwrap();
    // What was made from a file goes with it, and is not a file of its own.
    let preview = |item: &MediaItem| l.preview_path(&item.file, "peaks");
    let (lost, kept) = (preview(&unused), preview(&listed));
    fs::write(&lost, "12").unwrap();
    fs::write(&kept, "12").unwrap();

    let exists = |l: &Library, item: &MediaItem| l.file_path(&item.file).exists();
    assert_eq!(
        l.remove_unused_files().unwrap(),
        Freed { files: 1, bytes: 8 }
    );
    assert!(!lost.exists() && kept.exists());
    assert!(!exists(l, &unused));
    for item in [&listed, &playing, &undone, &redoable, &graphic, &script] {
        assert!(exists(l, item), "{} was deleted", item.details.name);
    }

    // A new edit drops the redo step, and with it the last use of its file.
    rename_track(l, &p, "x");
    assert_eq!(l.remove_unused_files().unwrap().files, 1);
    assert!(!exists(l, &redoable));
    l.delete_project(&p).unwrap();
    assert_eq!(l.remove_unused_files().unwrap().files, 5);
    assert!(l.folder().join("media/notes.txt").exists());
}

#[test]
fn imports_that_do_not_finish_leave_nothing() {
    let mut s = setup();
    let p = s.project("p");
    let incoming_folder = s.library.folder().join("incoming");
    let waiting = || fs::read_dir(&incoming_folder).unwrap().count();
    let source = s.dir.path().join("a.mp4");
    fs::write(&source, "x").unwrap();
    let importer = s.library.importer();
    assert!(matches!(
        importer.copy(Path::new("/nope.mp4")),
        Err(Error::File(_))
    ));
    assert!(matches!(importer.copy(s.dir.path()), Err(Error::File(_))));
    let abandoned = importer.copy(&source).unwrap();
    assert_eq!(waiting(), 1);
    drop(abandoned);
    let rejected = importer.copy(&source).unwrap();
    assert!(matches!(
        s.library.add_media("nope", rejected, &new_media("a")),
        Err(Error::ProjectNotFound)
    ));
    assert_eq!((waiting(), s.stored()), (0, 0));

    // As a crash would leave it.
    std::mem::forget(importer.copy(&source).unwrap());
    assert_eq!(waiting(), 1);
    let s = s.reopen();
    assert_eq!(waiting(), 0);
    assert!(s.library.media(&p).unwrap().is_empty());
}

#[test]
fn importing_again_repairs_a_missing_or_damaged_file() {
    let mut s = setup();
    let p = s.project("p");
    let file = s.add(&p, "a.mp4", "footage").file;
    let path = s.library.file_path(&file);
    fs::remove_file(&path).unwrap();
    s.add(&p, "a.mp4", "footage");
    assert_eq!(fs::read(&path).unwrap(), b"footage");
    fs::remove_file(&path).unwrap();
    fs::write(&path, "foo").unwrap();
    s.add(&p, "a.mp4", "footage");
    assert_eq!(fs::read(&path).unwrap(), b"footage");
}

#[test]
fn a_library_is_protected_when_opening() {
    let mut s = setup();
    let p = s.project("p");
    s.add(&p, "a.mp4", "footage");
    let folder = s.library.folder().to_path_buf();
    assert!(matches!(Library::open(&folder), Err(Error::InUse)));
    drop(s.library);

    let db = folder.join("library.db");
    Connection::open(&db)
        .unwrap()
        .pragma_update(None, "user_version", 999)
        .unwrap();
    assert!(matches!(Library::open(&folder), Err(Error::TooNew)));

    // A fresh database would treat all the media as unused.
    fs::rename(&db, folder.join("elsewhere.db")).unwrap();
    assert!(matches!(
        Library::open(&folder),
        Err(Error::DatabaseMissing)
    ));
    assert!(!db.exists());
}

const CRASH_FOLDER: &str = "AVE_CRASH_TEST_FOLDER";

/// Not a test: the process that `a_crash_loses_nothing_that_was_saved` kills.
#[test]
#[ignore]
fn crash_child() {
    let dir = std::path::PathBuf::from(std::env::var(CRASH_FOLDER).unwrap());
    let mut library = Library::open(dir.join("library")).unwrap();
    let project = library.projects().unwrap()[0].id.clone();
    let start: u64 = track_name(&library, &project).parse().unwrap_or(0);
    let mut n = start;
    loop {
        n += 1;
        let file = add(
            &mut library,
            &dir,
            &project,
            "new.mp4",
            &format!("footage {n}"),
        )
        .file;
        change(&mut library, &project, "Edit".into(), |t| {
            t.tracks[0].name = n.to_string();
            let clips = &mut t.tracks[0].clips;
            clips.push(clip(&new_id(), &file));
            if clips.len() > 20 {
                clips.remove(0);
            }
        });
        if n.is_multiple_of(7) {
            library.undo(&project).unwrap();
            library.redo(&project).unwrap();
            library.remove_unused_files().unwrap();
        }
        println!("\nsaved {n}");
    }
}

#[test]
fn a_crash_loses_nothing_that_was_saved() {
    let mut s = setup();
    let p = s.project("p");
    let mut total = 0;
    for round in 0..12u64 {
        let Setup { library, dir } = s;
        drop(library);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "crash_child", "--ignored", "--nocapture"])
            .env(CRASH_FOLDER, dir.path())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        let reader = std::thread::spawn(move || {
            let saved = output.lines().map_while(Result::ok);
            saved
                .filter_map(|l| l.strip_prefix("saved ")?.parse::<u64>().ok())
                .last()
        });
        std::thread::sleep(Duration::from_millis(250 + round * 37));
        child.kill().unwrap();
        child.wait().unwrap();
        let confirmed = reader.join().unwrap().unwrap_or(total);

        s = Setup {
            library: Library::open(dir.path().join("library")).unwrap(),
            dir,
        };
        let timeline = s.library.open_project(&p).unwrap().timeline;
        let found: u64 = timeline.tracks[0].name.parse().unwrap();
        // The last edit may have been saved but killed before it could say so.
        assert!(
            found == confirmed || found == confirmed + 1,
            "confirmed {confirmed}, found {found}"
        );
        assert!(found > total, "the child did nothing in round {round}");
        total = found;
        s.library.remove_unused_files().unwrap();
        for clip in &timeline.tracks[0].clips {
            let contents = fs::read_to_string(s.library.file_path(&clip.file)).unwrap();
            assert!(contents.starts_with("footage "));
        }
        for item in s.library.media(&p).unwrap() {
            assert!(s.library.file_path(&item.file).exists());
        }
        let db = Connection::open(s.library.folder().join("library.db")).unwrap();
        let check: String = db
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(check, "ok");
        assert!(
            !db.prepare("PRAGMA foreign_key_check")
                .unwrap()
                .exists([])
                .unwrap()
        );
    }
    println!("{total} edits across 12 crashes");
}

#[test]
fn media_is_shared_with_another_project_once() {
    let mut s = setup();
    let (a, b) = (s.project("a"), s.project("b"));
    let item = s.add(&a, "clip.mp4", "one");
    for _ in 0..2 {
        s.library.share_media(&a, &b, &item.file).unwrap();
    }
    s.library.share_media(&a, &b, "unknown.mp4").unwrap();
    let shared = s.library.media(&b).unwrap();
    assert_eq!(shared.len(), 1);
    assert_eq!(shared[0].details, item.details);
    assert_eq!(shared[0].file, item.file);
    assert_ne!(shared[0].id, item.id);
    // Its own project still has it once.
    s.library.share_media(&a, &a, &item.file).unwrap();
    assert_eq!(s.library.media(&a).unwrap().len(), 1);
}

#[test]
fn settings_are_kept_for_the_whole_library() {
    let mut s = setup();
    assert_eq!(s.library.setting::<String>("color").unwrap(), None);
    s.library.set_setting("color", &"red").unwrap();
    s.library.set_setting("color", &"blue").unwrap();
    let s = s.reopen();
    let color: Option<String> = s.library.setting("color").unwrap();
    assert_eq!(color.as_deref(), Some("blue"));
    // Something an older or newer version cannot read is as good as nothing.
    assert_eq!(s.library.setting::<u32>("color").unwrap(), None);
}

#[test]
fn chats_belong_to_their_project() {
    let mut s = setup();
    let (a, b) = (s.project("a"), s.project("b"));
    for (number, words) in ["Cut it", "Done", "Thanks"].iter().enumerate() {
        s.library.save_chat_entry(&a, number, words).unwrap();
    }
    s.library.save_chat_entry(&a, 1, &"Done!").unwrap();
    s.library.set_chat_state(&a, &["plan"]).unwrap();
    let mut s = s.reopen();
    let chat = |s: &Setup, id: &str| s.library.chat::<String>(id).unwrap();
    assert_eq!(chat(&s, &a), ["Cut it", "Done!", "Thanks"]);
    assert!(chat(&s, &b).is_empty());
    // A copy of a project knows what was said, and goes on by itself.
    let copy = s.library.clone_project(&a, None).unwrap();
    assert_eq!(chat(&s, &copy), ["Cut it", "Done!", "Thanks"]);
    let state: Option<Vec<String>> = s.library.chat_state(&copy).unwrap();
    assert_eq!(state.unwrap(), ["plan"]);
    s.library.save_chat_entry(&copy, 3, &"More").unwrap();
    assert_eq!(chat(&s, &a).len(), 3);

    s.library.clear_chat(&a).unwrap();
    assert!(chat(&s, &a).is_empty());
    let state: Option<Vec<String>> = s.library.chat_state(&a).unwrap();
    assert_eq!(state.unwrap(), ["plan"]);
    s.library.save_chat_entry(&a, 0, &"Again").unwrap();
    s.library.delete_project(&a).unwrap();
    assert!(chat(&s, &a).is_empty());
    let state: Option<Vec<String>> = s.library.chat_state(&a).unwrap();
    assert_eq!(state, None);
    assert!(s.library.save_chat_entry(&a, 0, &"Late").is_err());
}

#[test]
fn workflows_keep_their_order() {
    let mut s = setup();
    for (id, workflow) in [("a", "first"), ("b", "second"), ("a", "changed")] {
        s.library.save_workflow(id, &workflow).unwrap();
    }
    // A newer version of the app may know more.
    s.library.save_workflow("c", &7).unwrap();
    let mut s = s.reopen();
    let all: Vec<String> = s.library.workflows().unwrap();
    assert_eq!(all, ["changed", "second"]);
    s.library.delete_workflow("a").unwrap();
    let all: Vec<String> = s.library.workflows().unwrap();
    assert_eq!(all, ["second"]);
}

#[test]
fn transcripts_belong_to_files() {
    use ave_core::transcript::{Segment, Transcript};
    let mut s = setup();
    let p = s.library.create_project("A", None, &empty()).unwrap();
    let item = add(&mut s.library, s.dir.path(), &p, "a.mp4", "one");
    let transcript = |text: &str| Transcript {
        language: Some("english".into()),
        segments: vec![Segment {
            text: text.into(),
            end: 1.5,
            ..Segment::default()
        }],
    };
    assert_eq!(s.library.transcript(&item.file).unwrap(), None);
    for text in ["first", "second"] {
        let saved = transcript(text);
        s.library.save_transcript(&item.file, &saved).unwrap();
        assert_eq!(s.library.transcript(&item.file).unwrap(), Some(saved));
    }
    assert_eq!(s.library.transcript_changes(), 2);
    let all = s
        .library
        .transcripts([item.file.as_str(), "b.mp4"])
        .unwrap();
    assert_eq!(all.len(), 1);
    // There is no transcript of a file that is not there.
    assert!(
        s.library
            .save_transcript("b.mp4", &transcript("b"))
            .is_err()
    );

    s.library.delete_project(&p).unwrap();
    s.library.remove_unused_files().unwrap();
    assert_eq!(s.library.transcript(&item.file).unwrap(), None);
}

#[test]
fn scenes_belong_to_files() {
    use ave_core::scenes::{Scene, scenes_between};
    let mut s = setup();
    let p = s.library.create_project("A", None, &empty()).unwrap();
    let item = add(&mut s.library, s.dir.path(), &p, "a.mp4", "one");
    let file = item.file.as_str();
    assert!(s.library.scenes([file]).unwrap().is_empty());
    let scenes = scenes_between(&[2.0], 5.0);
    s.library.save_scenes(file, &scenes).unwrap();
    assert!(s.library.save_scenes("b.mp4", &scenes).is_err());

    let described = Scene {
        about: "A dog".into(),
        tags: vec!["dog".into()],
        ..scenes[1].clone()
    };
    s.library.describe_scene(file, &described).unwrap();
    let changes = s.library.scene_changes();
    let mut s = s.reopen();
    let known = s.library.scenes([file, "b.mp4"]).unwrap();
    assert_eq!(known.len(), 1);
    assert_eq!(known[file], [scenes[0].clone(), described.clone()]);
    assert_eq!(changes, 2);

    // Nothing fits any more after it was divided differently.
    let others = scenes_between(&[1.0], 5.0);
    s.library.save_scenes(file, &others).unwrap();
    s.library.describe_scene(file, &described).unwrap();
    assert_eq!(s.library.scenes([file]).unwrap()[file], others);

    s.library.delete_project(&p).unwrap();
    s.library.remove_unused_files().unwrap();
    assert!(s.library.scenes([file]).unwrap().is_empty());
}

#[test]
fn meanings_are_kept_for_each_model() {
    let mut s = setup();
    let texts = ["a dog".to_string(), "a car".to_string()];
    assert_eq!(s.library.meanings("one", &texts).unwrap(), [None, None]);
    let dog = vec![0.1f32, -0.7];
    s.library
        .save_meanings("one", &[(texts[0].clone(), dog.clone())])
        .unwrap();
    let mut s = s.reopen();
    assert_eq!(
        s.library.meanings("one", &texts).unwrap(),
        [Some(dog), None]
    );
    assert_eq!(s.library.meanings("two", &texts).unwrap(), [None, None]);
    // Only those that were not needed for long go.
    s.library.remove_unused_files().unwrap();
    assert!(s.library.meanings("one", &texts).unwrap()[0].is_some());
}

/// Adds a picture to a guide, without it being in any project.
fn add_logo(s: &mut Setup, guide: &str, contents: &str) -> BrandFile {
    let source = s.dir.path().join("logo.png");
    fs::write(&source, contents).unwrap();
    let incoming = s.library.importer().copy(&source).unwrap();
    let new = NewBrandFile {
        name: "Logo".into(),
        role: "primary-logo".into(),
        label: "for dark".into(),
        size: Some((20, 10)),
    };
    s.library.add_brand_file(guide, incoming, &new).unwrap()
}

#[test]
fn projects_follow_style_guides() {
    let mut s = setup();
    let (a, b) = (s.project("a"), s.project("b"));
    assert!(matches!(s.library.create_guide(" "), Err(Error::EmptyName)));
    let zoo = s.library.create_guide("zoo").unwrap();
    let acme = s.library.create_guide("Acme").unwrap();
    s.library
        .change_guide(&acme, " Acme 2 ", "Shoes", "# Voice\nCalm")
        .unwrap();
    for _ in 0..2 {
        s.library.follow_guide(&a, &acme, true).unwrap();
    }
    s.library.follow_guide(&a, &zoo, true).unwrap();
    s.library.follow_guide(&b, &zoo, true).unwrap();
    let names =
        |guides: Vec<Guide>| -> Vec<String> { guides.into_iter().map(|g| g.name).collect() };
    assert_eq!(
        names(s.library.project_guides(&a).unwrap()),
        ["Acme 2", "zoo"]
    );
    let copy = s.library.clone_project(&a, None).unwrap();
    assert_eq!(s.library.project_guides(&copy).unwrap().len(), 2);
    let all = s.library.guides().unwrap();
    assert_eq!((all[0].projects, all[1].projects), (2, 3));
    assert_eq!(
        (all[0].description.as_str(), all[0].text.as_str()),
        ("Shoes", "# Voice\nCalm")
    );

    s.library.follow_guide(&a, &acme, false).unwrap();
    s.library.delete_project(&b).unwrap();
    s.library.delete_guide(&zoo).unwrap();
    assert!(s.library.project_guides(&a).unwrap().is_empty());
    assert!(matches!(
        s.library.follow_guide(&a, &zoo, true),
        Err(Error::GuideNotFound)
    ));
    assert_eq!(names(s.reopen().library.guides().unwrap()), ["Acme 2"]);
}

#[test]
fn guides_keep_their_files() {
    let mut s = setup();
    let project = s.project("a");
    let guide = s.library.create_guide("Acme").unwrap();
    let logo = add_logo(&mut s, &guide, "logo");
    let item = s.add(&project, "photo.png", "photo");
    let photo = s.library.add_brand_media(&guide, &item, "reference", "");
    let photo = photo.unwrap();
    s.library
        .change_brand_file(&photo.id, "icon", " small ")
        .unwrap();
    let files = s.library.brand_files(&guide).unwrap();
    assert_eq!(files[0], logo);
    assert_eq!(
        (files[1].role.as_str(), files[1].label.as_str()),
        ("icon", "small")
    );

    // They go into the media of a project once.
    let used = s.library.use_brand_file(&logo.id, &project).unwrap();
    assert_eq!(s.library.use_brand_file(&logo.id, &project).unwrap(), used);
    assert_eq!((used.kind, used.file), (MediaKind::Image, logo.file));
    assert_eq!(used.details.description, "primary-logo, for dark");
    assert_eq!(used.origin.tool, "style guide: Acme");

    // A graphic with a picture keeps that too.
    let picture = s.add(&project, "back.png", "back");
    let mut title = Overlay {
        component: "text.basic".into(),
        end: 3.0,
        ..Overlay::default()
    };
    let saved = s.library.save_brand_graphic(&guide, "Title", "", &title);
    saved.unwrap();
    title
        .properties
        .insert("src".into(), picture.file.clone().into());
    let saved = s
        .library
        .save_brand_graphic(&guide, "title", "With a picture", &title)
        .unwrap();
    let graphics = s.library.brand_graphics(&guide).unwrap();
    assert_eq!(graphics.len(), 1, "the same name takes its place");
    assert_eq!(
        (graphics[0].id.as_str(), &graphics[0].graphic),
        (saved.as_str(), &title)
    );

    let end = s
        .library
        .save_brand_graphic(&guide, "End", "", &Overlay::default());
    let end = end.unwrap();
    let taken = s.library.change_brand_graphic(&end, "TITLE", "");
    assert!(matches!(taken, Err(Error::NameTaken)));
    s.library
        .change_brand_graphic(&end, "The end", "Last")
        .unwrap();
    let graphics = s.library.brand_graphics(&guide).unwrap();
    let named: Vec<_> = graphics.iter().map(|g| g.name.as_str()).collect();
    assert_eq!(named, ["The end", "title"]);

    s.library.delete_project(&project).unwrap();
    s.library.remove_unused_files().unwrap();
    assert_eq!(s.stored(), 3, "the guide needs all of them");
    s.library.remove_brand_file(&photo.id).unwrap();
    s.library.remove_brand_graphic(&saved).unwrap();
    s.library.remove_unused_files().unwrap();
    assert_eq!(s.stored(), 1);
    s.library.delete_guide(&guide).unwrap();
    s.library.remove_unused_files().unwrap();
    assert_eq!(s.stored(), 0);
}
