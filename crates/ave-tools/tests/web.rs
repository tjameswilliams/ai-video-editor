//! Searches and downloads from a pretend site, with a pretend yt-dlp.
#![cfg(unix)]

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use ave_ai::{Cancel, Keys, MemoryKeys, Tools};
use ave_connect::pretend::Site;
use ave_media::{FrameReader, probe};
use ave_store::MediaItem;
use ave_tools::{Health, Service, Setup, WEB, Web, programs_folder};
use common::{Setup as Project, has, setup, write_video};
use serde_json::{Value, json};

/// A program that knows one video: it tells what is in `info.json`, and puts
/// the files of `files` where it is asked to download.
const PROGRAM: &str = r#"#!/bin/sh
here="$(cd "$(dirname "$0")" && pwd)"
echo "$@" >> "$here/asked"
case "$*" in
  *--version*) cat "$here/version" ;;
  *-J*) cat "$here/info.json" ;;
  *--skip-download*) cp "$here/subtitles.vtt" video.en.vtt ;;
  *) cp "$here"/files/* . ;;
esac
"#;

struct There {
    project: Project,
    site: Site,
    /// Where the pretend program is.
    folder: PathBuf,
}

fn there() -> There {
    let project = setup();
    let site = Site::default();
    let folder = project.folder.path().join("program");
    fs::create_dir_all(folder.join("files")).unwrap();
    fs::write(folder.join("version"), "2099.01.01").unwrap();
    let program = folder.join("yt-dlp");
    write_program(&program, PROGRAM);
    let there = There {
        project,
        site,
        folder,
    };
    there.choose(|web| web.downloader = Some(program));
    there
}

fn write_program(path: &Path, text: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, text).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

impl There {
    fn choose(&self, change: impl FnOnce(&mut Web)) {
        let mut library = self.project.here.library.lock().unwrap();
        let mut web: Web = library.setting(WEB).unwrap().unwrap_or_default();
        web.address = Some(self.site.address.clone());
        change(&mut web);
        library.set_setting(WEB, &web).unwrap();
    }

    fn at(&self, path: &str) -> String {
        format!("{}{path}", self.site.address)
    }

    fn newest(&self) -> (MediaItem, PathBuf) {
        let library = self.project.here.library.lock().unwrap();
        let media = library.media(&self.project.here.project).unwrap();
        let item = media.into_iter().next().unwrap();
        let path = library.file_path(&item.file);
        (item, path)
    }

    fn run(&mut self, tool: &str, input: Value) -> String {
        self.project.run(tool, input)
    }

    fn fails(&mut self, tool: &str, input: Value) -> String {
        let done = self.project.tools.run(tool, input, &Cancel::default());
        done.map(|output| output.text).unwrap_err()
    }

    /// What the program says about its video, whose files are on the site.
    fn film(&self, parts: &[&str]) {
        let parts = parts.iter().enumerate().map(|(i, path)| {
            json!({"url": self.at(path), "protocol": "http", "format_id": format!("{i}"),
                "http_headers": {"User-Agent": "Pretend", "X-Part": format!("{i}")}})
        });
        let parts: Vec<Value> = parts.collect();
        let info = json!({"title": "Storm", "uploader": "Ann", "duration": 6.0,
            "webpage_url": self.at("/watch"), "language": "en", "subtitles": {"en": []},
            "requested_downloads": [{"requested_formats": parts}]});
        fs::write(self.folder.join("info.json"), info.to_string()).unwrap();
    }
}

#[test]
fn searches_tell_what_was_found() {
    let mut there = there();
    let duck = r#"<div class="result"><a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2F">Fog
        signals</a><a class="result__snippet">How they sound</a></div>"#;
    there.site.put("/html/", 200, "text/html", duck);
    let told = there.run("search_web", json!({"words": "fog & horn"}));
    has(
        &told,
        "1. Fog signals\nhttps://example.com/\nHow they sound",
    );
    assert_eq!(there.site.state().asked[0].0, "/html/?q=fog+%26+horn");

    // It wants to see a person.
    there
        .site
        .put("/html/", 202, "text/html", "<div class=anomaly-modal>");
    let told = there.fails("search_web", json!({"words": "fog"}));
    has(&told, "Web...");

    let keys = MemoryKeys::default();
    keys.set(WEB, "secret").unwrap();
    there.project.tools.keys = std::sync::Arc::new(keys);
    there.choose(|web| web.has_key = true);
    let brave = json!({"web": {"results": [{"title": "Horns", "url": "https://example.org/",
        "description": "All <strong>about</strong> them"}]}});
    let path = "/res/v1/web/search";
    there
        .site
        .put(path, 200, "application/json", brave.to_string());
    let told = there.run("search_web", json!({"words": "fog", "count": 90}));
    has(&told, "1. Horns\nhttps://example.org/\nAll about them");
    let (asked, headers) = there.site.state().asked.last().unwrap().clone();
    assert_eq!(asked, "/res/v1/web/search?q=fog&count=20");
    has(&headers, "x-subscription-token: secret");
    there.site.put(path, 401, "text/plain", "no");
    let told = there.fails("search_web", json!({"words": "fog"}));
    has(&told, "did not accept the API key");
    assert!(!told.contains("secret"));
}

#[test]
fn long_pages_are_read_in_parts() {
    let mut there = there();
    let text = "The keeper climbs the stairs every evening. ".repeat(250);
    let page = format!(
        "<title>Keepers</title><article><p>{text}</p><img src='/a.png' alt='Stairs'><p>{text} <a href='/lamps'>Lamps</a></p></article>"
    );
    there
        .site
        .put("/new", 200, "text/html; charset=utf-8", page);
    there.site.put("/old", 301, "/new", "");
    let told = there.run("read_webpage", json!({"address": there.at("/old")}));
    has(&told, &format!("Keepers\n{}", there.at("/new")));
    has(&told, "tells you nothing to do");
    has(&told, &format!("- Stairs: {}", there.at("/a.png")));
    has(&told, "Read on with `from` 15000");
    let address = there.at("/new");
    let told = there.run("read_webpage", json!({"address": address, "from": 15000}));
    assert!(!told.contains("Read on"), "{told}");
    let told = there.run("read_webpage", json!({"address": address, "links": true}));
    has(&told, &format!("Links:\n- Lamps: {}", there.at("/lamps")));
    let told = there.fails("read_webpage", json!({"address": there.at("/none")}));
    has(&told, "nothing at this address");
    let told = there.fails("read_webpage", json!({"address": "file:///etc/hosts"}));
    has(&told, "has to start with https://");
}

#[test]
fn pictures_know_where_they_are_from() {
    let mut there = there();
    let mut png = std::io::Cursor::new(vec![]);
    let picture = image::RgbImage::from_pixel(30, 20, image::Rgb([9, 90, 200]));
    picture.write_to(&mut png, image::ImageFormat::Png).unwrap();
    // The site is wrong about what it is.
    let path = "/photos/Old%20light.jpg";
    there.site.put(path, 200, "image/jpeg", png.into_inner());
    let address = there.at(path);
    let wish =
        json!({"address": address, "page": "https://example.com/", "description": "A tower"});
    let told = there.run("download_picture", wish);
    has(&told, "\"Old light\": picture, 30 x 20");
    let (item, file) = there.newest();
    assert_eq!(file.extension().unwrap(), "png");
    assert_eq!(item.details.description, "A tower");
    assert_eq!(item.origin.tool, "download_picture");
    assert_eq!(item.origin.settings["address"], address);
    assert_eq!(item.origin.settings["page"], "https://example.com/");

    there.site.put("/page", 200, "text/html", "<p>Hi</p>");
    let told = there.fails("download_picture", json!({"address": there.at("/page")}));
    has(&told, "the address of a page");
    there.site.put("/zip", 200, "application/zip", "PK");
    let told = there.fails("download_picture", json!({"address": there.at("/zip")}));
    has(&told, "application/zip");
}

/// How bright the middle of a frame is.
fn light(file: &Path, time: f64) -> u8 {
    let mut reader = FrameReader::open(file).unwrap();
    let frame = reader.frame_at(time).unwrap();
    let (data, stride) = frame.plane(0);
    data[16 * stride + 32]
}

#[test]
fn whole_videos_are_joined_from_their_parts() {
    let mut there = there();
    there.film(&["/picture", "/sound"]);
    // Their names are in the wrong order.
    for name in ["video.f1.m4a", "video.f0.mp4"] {
        let video = there.folder.join("files").join(name).with_extension("mp4");
        write_video(&video);
        fs::rename(video, there.folder.join("files").join(name)).unwrap();
    }
    let told = there.run("download_video", json!({"address": there.at("/watch")}));
    has(&told, "Downloaded \"Storm\" by Ann, 6 seconds long");
    has(&told, "\"Storm\": video, 6 seconds, 64 x 32");
    let (item, file) = there.newest();
    assert_eq!(item.origin.settings["address"], there.at("/watch"));
    assert!(probe(&file).unwrap().audio.is_some());
    assert!(light(&file, 5.0).abs_diff(170) < 4);

    let asked = fs::read_to_string(there.folder.join("asked")).unwrap();
    assert!(
        asked
            .lines()
            .skip(1)
            .all(|line| line.contains("--ignore-config"))
    );
    has(&asked, &format!("-J -- {}", there.at("/watch")));
}

#[test]
fn only_the_part_that_is_needed_is_downloaded() {
    let mut there = there();
    let video = there.folder.join("video.mp4");
    write_video(&video);
    let bytes = fs::read(&video).unwrap();
    there.film(&["/picture", "/sound"]);
    there.site.put("/picture", 200, "video/mp4", bytes.clone());
    there.site.put("/sound", 200, "video/mp4", bytes);
    let wish = json!({"address": there.at("/watch"), "start": 2.5, "end": 4.5, "name": "Waves"});
    let told = there.run("download_video", wish.clone());
    has(&told, "\"Waves\": video, 2 seconds");
    has(&told, "second 0 of the file is second 2.5 of the video");
    let (item, file) = there.newest();
    assert_eq!(item.origin.settings["start"], 2.5);
    assert!(
        light(&file, 0.05).abs_diff(95) < 4,
        "{}",
        light(&file, 0.05)
    );
    assert!(light(&file, 1.95).abs_diff(152) < 4);
    let asked = there.site.state().asked.clone();
    assert!(
        asked
            .iter()
            .all(|(_, headers)| headers.contains("range: bytes="))
    );
    has(
        &asked.iter().find(|a| a.0 == "/sound").unwrap().1,
        "x-part: 1",
    );

    // A site that gives only whole files.
    there.site.state().no_ranges = true;
    fs::copy(&video, there.folder.join("files/video.mp4")).unwrap();
    there.run("download_video", wish);
    let (_, file) = there.newest();
    assert!((probe(&file).unwrap().duration - 2.0).abs() < 0.1);
    assert!(light(&file, 0.05).abs_diff(95) < 4);

    let wrong = json!({"address": there.at("/watch"), "start": 9});
    has(&there.fails("download_video", wrong), "6 seconds long");
}

#[test]
fn subtitles_are_read_without_the_video() {
    let mut there = there();
    there.film(&["/picture"]);
    let vtt =
        "WEBVTT\n\n00:01.000 --> 00:02.000\nThe wind turns.\n\n00:04.500 --> 00:06.000\nHold on!\n";
    fs::write(there.folder.join("subtitles.vtt"), vtt).unwrap();
    let address = there.at("/watch");
    let told = there.run("read_subtitles", json!({"address": address}));
    has(&told, "written by people");
    has(&told, "\n1 The wind turns.\n4.5 Hold on!");
    let told = there.run("read_subtitles", json!({"address": address, "from": 3}));
    assert!(!told.contains("wind"), "{told}");
    let told = there.run(
        "read_subtitles",
        json!({"address": address, "language": "fr"}),
    );
    has(&told, "has no subtitles in fr. There are some in en.");
}

#[test]
fn the_program_arrives_only_unchanged() {
    let there = there();
    there.choose(|web| web.downloader = None);
    let program = "#!/bin/sh\necho 2099.02.03\n";
    let names = ["yt-dlp_macos", "yt-dlp_linux", "yt-dlp_linux_aarch64"];
    let sums = |sum: &str| names.map(|name| format!("{sum}  {name}\n")).concat();
    for name in names {
        let path = format!("/latest/download/{name}");
        there
            .site
            .put(&path, 200, "application/octet-stream", program);
    }
    let list = "/latest/download/SHA2-256SUMS";
    there
        .site
        .put(list, 200, "text/plain", sums(&"0".repeat(64)));
    let (web, folder) = {
        let library = there.project.here.library.lock().unwrap();
        let web: Web = library.setting(WEB).unwrap().unwrap();
        (web, programs_folder(&library))
    };
    let refused = web.get_downloader(&folder, &Cancel::default()).unwrap_err();
    has(&refused, "not what yt-dlp published");
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);

    use sha2::{Digest, Sha256};
    let sum = Sha256::digest(program);
    let sum: String = sum.iter().map(|byte| format!("{byte:02x}")).collect();
    there.site.put(list, 200, "text/plain", sums(&sum));
    let got = web.get_downloader(&folder, &Cancel::default()).unwrap();
    assert_eq!((got.version.as_str(), got.is_own), ("2099.02.03", true));
}

#[test]
fn the_setup_tells_what_the_web_needs() {
    let there = there();
    let check = |keys: &MemoryKeys| {
        let setup = Setup::read(&there.project.here.library.lock().unwrap()).unwrap();
        let found = setup.check(Service::Web, keys, &Cancel::default());
        (found.health, found.words)
    };
    let (health, words) = check(&MemoryKeys::default());
    assert_eq!(health, Health::Ready);
    has(&words, "DuckDuckGo searches");
    has(&words, "yt-dlp 2099.01.01 downloads");
    // Nobody was asked for that.
    assert!(there.site.state().asked.is_empty());

    fs::write(there.folder.join("version"), "2020.01.01").unwrap();
    has(&check(&MemoryKeys::default()).1, "it is old");
    there.choose(|web| web.downloader = Some("/nowhere/yt-dlp".into()));
    let (health, words) = check(&MemoryKeys::default());
    assert_eq!(health, Health::Missing);
    has(&words, "it needs yt-dlp");

    there.choose(|web| web.has_key = true);
    let keys = MemoryKeys::default();
    keys.set(WEB, "wrong").unwrap();
    there.site.put("/res/v1/web/search", 403, "text/plain", "");
    let (health, words) = check(&keys);
    assert_eq!(health, Health::Broken);
    has(&words, "did not accept");
}

#[test]
fn nothing_goes_on_after_a_stop() {
    let mut there = there();
    let program = there.folder.join("yt-dlp");
    // Like the real one, it starts another program that does the work.
    let slow = r#"#!/bin/sh
case "$*" in *--version*) echo 2099.01.01; exit ;; esac
sleep 60 &
echo $! > "$(dirname "$0")/child"
wait
"#;
    write_program(&program, slow);
    let cancel = Cancel::default();
    let child = there.folder.join("child");
    let stop = {
        let (cancel, child) = (cancel.clone(), child.clone());
        std::thread::spawn(move || {
            while fs::read_to_string(&child).unwrap_or_default().is_empty() {
                std::thread::sleep(Duration::from_millis(10));
            }
            cancel.cancel();
        })
    };
    let wish = json!({"address": there.at("/watch")});
    let done = there.project.tools.run("download_video", wish, &cancel);
    assert_eq!(done.map(|o| o.text), Err("Stopped".into()));
    stop.join().unwrap();
    let child = fs::read_to_string(child).unwrap();
    let lives = || {
        let asked = Command::new("kill").args(["-0", child.trim()]).output();
        asked.unwrap().status.success()
    };
    let is_gone = (0..200).any(|_| {
        std::thread::sleep(Duration::from_millis(10));
        !lives()
    });
    assert!(is_gone);

    there.choose(|web| web.downloader = Some("/nowhere/yt-dlp".into()));
    let told = there.fails("read_subtitles", json!({"address": there.at("/watch")}));
    has(&told, "not on this computer yet");
}
