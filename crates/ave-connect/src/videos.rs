//! Downloads videos from sites with yt-dlp, a program that knows them.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ave_ai::Cancel;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::process::Command;

use crate::far::Far;
use crate::programs::{SEARCH_PATH, on_path};
use crate::subtitles::{Line, lines};
use crate::web::{check, client, failed, save, until};

/// Where yt-dlp is published.
pub const RELEASES: &str = "https://github.com/yt-dlp/yt-dlp/releases";
/// The file for this kind of computer there.
const FILE: &str = match () {
    () if cfg!(target_os = "macos") => "yt-dlp_macos",
    () if cfg!(windows) => "yt-dlp.exe",
    () if cfg!(target_arch = "aarch64") => "yt-dlp_linux_aarch64",
    () => "yt-dlp_linux",
};
const OWN: &str = if cfg!(windows) {
    "yt-dlp.exe"
} else {
    "yt-dlp"
};
const LARGEST_PROGRAM: u64 = 200 << 20;
/// Sites change all the time, and old versions stop working with them.
const FRESH_DAYS: i64 = 60;
/// Since this version it needs a program that runs JavaScript for YouTube.
const NEEDS_SCRIPTS: &str = "2025.11.12";
const LOOKING: Duration = Duration::from_secs(180);

/// What to take: a picture that is not larger than HD, as everything can play
/// it. Where there are several languages, the one the video was made in.
const BEST: [&str; 4] = [
    "-f",
    "bv*+ba/b/bv*/ba",
    "-S",
    "lang,res:1080,hdr:sdr,vcodec:h264,acodec:aac",
];

/// The program that downloads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Downloader {
    pub program: PathBuf,
    /// The day it was made, such as 2026.10.26.
    pub version: String,
    /// Whether the app got it, and not people themselves.
    pub is_own: bool,
}

/// A video on a site.
#[derive(Debug, Clone)]
pub struct Film {
    pub title: String,
    pub author: Option<String>,
    pub duration: Option<f64>,
    /// The page that it is on.
    pub address: String,
    /// How many videos there are at the address. This is the first.
    pub count: usize,
    info: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Subtitles {
    pub language: String,
    /// Whether a machine wrote down what it heard.
    pub is_automatic: bool,
    pub lines: Vec<Line>,
}

impl Downloader {
    /// Finds the program: people's own if it is fresh, or else the one that the
    /// app got into `folder`.
    pub fn find(folder: &Path, cancel: &Cancel) -> Option<Self> {
        let theirs = on_path("yt-dlp").and_then(|path| Self::at(path, false, cancel));
        if let Some(theirs) = theirs.as_ref().filter(|d| d.is_fresh()) {
            return Some(theirs.clone());
        }
        let own = Self::at(folder.join(OWN), true, cancel);
        // Both are written like dates.
        own.into_iter()
            .chain(theirs)
            .max_by(|a, b| a.version.cmp(&b.version))
    }

    /// Asks a program for its version.
    pub fn at(program: PathBuf, is_own: bool, cancel: &Cancel) -> Option<Self> {
        if !program.is_file() {
            return None;
        }
        let mut command = Command::new(&program);
        command.args(["--ignore-config", "--version"]);
        let told = until(cancel, run(command, Duration::from_secs(60))).ok()?;
        let version = told.trim().to_string();
        day(&version).is_some().then_some(Self {
            program,
            version,
            is_own,
        })
    }

    pub fn is_fresh(&self) -> bool {
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        let today = now.map_or(0, |now| now.as_secs() / 86_400) as i64;
        day(&self.version).is_some_and(|made| today - made <= FRESH_DAYS)
    }

    /// Gets the newest version into `folder` from a place such as [`RELEASES`].
    pub fn install(folder: &Path, from: &str, cancel: &Cancel) -> Result<Self, String> {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        let new = folder.join(format!("{OWN}.new"));
        let got = until(cancel, async {
            let client = client()?;
            let get = async |file: &str| {
                let address = format!("{from}/latest/download/{file}");
                let answer = client.get(address).send().await;
                let answer = answer.and_then(reqwest::Response::error_for_status);
                answer.map_err(|e| failed(&e))
            };
            let sums = get("SHA2-256SUMS").await?.text().await;
            let sums = sums.map_err(|e| failed(&e))?;
            let sum = sums.lines().find_map(|line| {
                let (sum, name) = line.split_once(char::is_whitespace)?;
                (name.trim() == FILE).then(|| sum.to_lowercase())
            });
            let sum = sum.ok_or("There is no yt-dlp for this kind of computer")?;
            save(get(FILE).await?, &new, LARGEST_PROGRAM).await?;
            Ok(sum)
        });
        let checked = got.and_then(|sum| {
            let bytes = std::fs::read(&new).map_err(|e| e.to_string())?;
            let is: String = Sha256::digest(&bytes)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            match is == sum {
                true => Ok(()),
                false => Err("What arrived is not what yt-dlp published. Try again".to_string()),
            }
        });
        let path = folder.join(OWN);
        let placed = checked.and_then(|()| {
            make_runnable(&new).map_err(|e| e.to_string())?;
            std::fs::rename(&new, &path).map_err(|e| e.to_string())
        });
        if let Err(e) = placed {
            _ = std::fs::remove_file(&new);
            return Err(e);
        }
        let this = Self::at(path, true, cancel);
        this.ok_or_else(|| "yt-dlp arrived, but does not start on this computer".into())
    }

    /// Asks what is at an address.
    pub fn look(&self, address: &str, cancel: &Cancel) -> Result<Film, String> {
        let told = until(cancel, async {
            let address = check(address).await?;
            let mut command = self.command();
            command
                .args(BEST)
                .args(["--playlist-items", "1", "-J", "--"]);
            command.arg(address.as_str());
            run(command, LOOKING).await
        })?;
        let info: Value = serde_json::from_str(&told)
            .map_err(|_| "yt-dlp did not tell what is at this address".to_string())?;
        Film::new(info, address)
    }

    /// Downloads a video into an empty folder: one file, or one with the picture
    /// and one with the sound.
    pub fn fetch(&self, film: &Film, to: &Path, cancel: &Cancel) -> Result<Vec<PathBuf>, String> {
        let mut command = self.known(film, to)?;
        command.args(BEST).args(["-o", "video.%(ext)s"]);
        until(cancel, run(command, Duration::MAX))?;
        let mut files = files_in(to)?;
        files.retain(|file| !is_unfinished(file));
        // Picture first. Their names tell which is which.
        let names: Vec<String> = film
            .parts()
            .iter()
            .map(|part| format!(".f{}.", part["format_id"].as_str().unwrap_or_default()))
            .collect();
        files.sort_by_key(|file| {
            let name = file.file_name().unwrap_or_default().to_string_lossy();
            names.iter().position(|part| name.contains(part))
        });
        match files.is_empty() {
            true => Err("yt-dlp did not download anything".into()),
            false => Ok(files),
        }
    }

    /// The subtitles of a video in a language such as `en`, or else in its own.
    /// Nothing if it has none.
    pub fn subtitles(
        &self,
        film: &Film,
        language: Option<&str>,
        cancel: &Cancel,
    ) -> Result<Option<Subtitles>, String> {
        let Some((language, is_automatic)) = film.choose(language) else {
            return Ok(None);
        };
        let folder = TempDir::new().map_err(|e| e.to_string())?;
        let mut command = self.known(film, folder.path())?;
        let which = match is_automatic {
            true => "--write-auto-subs",
            false => "--write-subs",
        };
        command.args(["--skip-download", which, "--sub-format", "vtt/srt"]);
        command.args(["--sub-langs", &language, "-o", "video"]);
        until(cancel, run(command, LOOKING))?;
        let files = files_in(folder.path())?;
        let file = files.first().ok_or("The subtitles did not arrive")?;
        let text = std::fs::read(file).map_err(|e| e.to_string())?;
        let lines = lines(&String::from_utf8_lossy(&text));
        if lines.is_empty() {
            return Err("The subtitles are in a form that cannot be read".into());
        }
        Ok(Some(Subtitles {
            language,
            is_automatic,
            lines,
        }))
    }

    /// For a video that was looked at, so that the site is not asked again.
    fn known(&self, film: &Film, folder: &Path) -> Result<Command, String> {
        let info = folder.join(INFO);
        std::fs::write(&info, film.info.to_string()).map_err(|e| e.to_string())?;
        let mut command = self.command();
        command.current_dir(folder);
        command.arg("--load-info-json").arg(info);
        Ok(command)
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.env("PATH", &*SEARCH_PATH);
        command.args(["--ignore-config", "--no-playlist", "--no-progress"]);
        command.args(["--socket-timeout", "30"]);
        // The app joins picture and sound itself, the same on every computer.
        command.args(["--ffmpeg-location", "/nowhere"]);
        if *self.version >= *NEEDS_SCRIPTS {
            // It looks for Deno by itself.
            for name in ["node", "bun"] {
                if on_path(name).is_some() {
                    command.args(["--js-runtimes", name]);
                }
            }
        }
        command
    }
}

const INFO: &str = "known.info.json";

/// Whether a program is there that runs JavaScript, which YouTube needs.
pub fn runs_scripts() -> bool {
    ["deno", "node", "bun"].iter().any(|p| on_path(p).is_some())
}

impl Film {
    fn new(mut info: Value, address: &str) -> Result<Self, String> {
        let mut count = 1;
        if info["_type"] == "playlist" {
            count = info["playlist_count"].as_u64().unwrap_or(1).max(1) as usize;
            let first = info["entries"].get_mut(0).map(Value::take);
            info = first.filter(Value::is_object).ok_or(NOTHING)?;
        }
        if info["is_live"] == true || info["live_status"] == "is_upcoming" {
            return Err("This is live. It can be downloaded when it is over".into());
        }
        let text = |name: &str| info[name].as_str().map(String::from);
        Ok(Self {
            title: text("title").unwrap_or_else(|| "Video".into()),
            author: text("uploader").or_else(|| text("channel")),
            duration: info["duration"].as_f64(),
            address: text("webpage_url").unwrap_or_else(|| address.into()),
            count,
            info,
        })
    }

    /// The files that were chosen: picture and sound, or both in one.
    fn parts(&self) -> Vec<&Value> {
        let chosen = &self.info["requested_downloads"][0];
        let several = [chosen, &self.info].map(|v| v["requested_formats"].as_array());
        match several.into_iter().flatten().next() {
            Some(parts) => parts.iter().collect(),
            None if chosen.is_object() => vec![chosen],
            None => vec![&self.info],
        }
    }

    /// Opens the files where they are, to read only a part of them. Not all
    /// sites allow that.
    pub fn open(&self, cancel: &Cancel) -> Result<Vec<Far>, String> {
        let open = |part: &&Value| {
            let is_file = matches!(part["protocol"].as_str(), Some("http" | "https"));
            if !is_file || part["cookies"].is_string() {
                return Err("This cannot be read in parts".into());
            }
            let mut headers = HeaderMap::new();
            for (name, value) in part["http_headers"].as_object().into_iter().flatten() {
                let name = HeaderName::try_from(name);
                let value = HeaderValue::try_from(value.as_str().unwrap_or_default());
                if let (Ok(name), Ok(value)) = (name, value) {
                    headers.insert(name, value);
                }
            }
            Far::open(part["url"].as_str().unwrap_or_default(), headers, cancel)
        };
        self.parts().iter().map(open).collect()
    }

    /// The languages of subtitles that people wrote.
    pub fn languages(&self) -> Vec<&str> {
        let all = self.info["subtitles"].as_object().into_iter().flatten();
        let all = all.map(|(language, _)| language.as_str());
        // That is what people said about a live video.
        all.filter(|language| *language != "live_chat").collect()
    }

    /// The subtitles that fit best, and whether a machine wrote them.
    fn choose(&self, wanted: Option<&str>) -> Option<(String, bool)> {
        let written = self.languages();
        let heard = self.info["automatic_captions"].as_object();
        let heard: HashSet<&str> = heard.into_iter().flatten().map(|(l, _)| &**l).collect();
        let own = self.info["language"].as_str();
        let language = wanted.or(own).unwrap_or("en").trim().to_lowercase();
        let short = language.split('-').next().unwrap_or_default();
        let find = |all: &mut dyn Iterator<Item = &str>| {
            let rank = |known: &str| {
                let known = known.to_lowercase();
                match &*known {
                    known if known == language => Some(0),
                    // As it was heard, and not translated.
                    known if known == format!("{short}-orig") => Some(1),
                    known if known == short => Some(2),
                    known if known.split('-').next() == Some(short) => Some(3),
                    _ => None,
                }
            };
            let fitting = all.filter_map(|known| Some((rank(known)?, known.to_string())));
            fitting.min().map(|(_, known)| known)
        };
        let found = find(&mut written.iter().copied()).map(|l| (l, false));
        let found = found.or_else(|| find(&mut heard.iter().copied()).map(|l| (l, true)));
        let any = || written.first().map(|l| (l.to_string(), false));
        let found = found.or_else(|| any().filter(|_| wanted.is_none()));
        // It is a pattern to yt-dlp.
        let is_plain = |l: &str| l.chars().all(|c| c.is_alphanumeric() || "-_".contains(c));
        found.filter(|(language, _)| is_plain(language))
    }
}

const NOTHING: &str = "There is no video at this address";

/// Runs the program and returns what it prints.
async fn run(mut command: Command, most: Duration) -> Result<String, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // It starts another program, which has to end with it.
    #[cfg(unix)]
    command.process_group(0);
    command.kill_on_drop(true);
    let child = command.spawn();
    let child = child.map_err(|e| format!("yt-dlp does not start: {e}"))?;
    let mut family = Family(child.id());
    let done = tokio::time::timeout(most, child.wait_with_output()).await;
    let done = done.map_err(|_| "yt-dlp does not come to an end")?;
    let done = done.map_err(|e| e.to_string())?;
    family.0 = None;
    if done.status.success() {
        return Ok(String::from_utf8_lossy(&done.stdout).into_owned());
    }
    Err(reason(&String::from_utf8_lossy(&done.stderr)))
}

/// A program with all that it started. They end when this is dropped.
struct Family(Option<u32>);

impl Drop for Family {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(id) = self.0
            && let Some(id) = rustix::process::Pid::from_raw(id as i32)
        {
            use rustix::process::{Signal, kill_process_group};
            _ = kill_process_group(id, Signal::KILL);
        }
    }
}

/// What went wrong, without advice that is meant for a terminal.
fn reason(told: &str) -> String {
    let error = told.lines().rev().find_map(|l| l.strip_prefix("ERROR: "));
    let Some(error) = error else {
        return "yt-dlp failed, but did not say why".into();
    };
    if error.contains("Unsupported URL") || error.contains("No video") {
        return NOTHING.into();
    }
    let lower = error.to_lowercase();
    if ["sign in", "log in", "logged-in", "login", "cookies"]
        .iter()
        .any(|w| lower.contains(w))
    {
        return "The site shows this video only to people who are signed in, or does not let programs read it. Try another source".into();
    }
    let error = error.split("; please report").next().unwrap_or(error);
    let error = error.split("Use --").next().unwrap_or(error);
    let error = error.split(" (caused by").next().unwrap_or(error);
    format!("yt-dlp could not do it: {}", error.trim())
}

fn files_in(folder: &Path) -> Result<Vec<PathBuf>, String> {
    let files = std::fs::read_dir(folder).map_err(|e| e.to_string())?;
    let files = files.filter_map(|file| Some(file.ok()?.path()));
    let mut files: Vec<_> = files.filter(|file| !file.ends_with(INFO)).collect();
    files.sort();
    Ok(files)
}

fn is_unfinished(file: &Path) -> bool {
    let name = file.to_string_lossy();
    name.contains(".part") || name.ends_with(".ytdl")
}

#[cfg(unix)]
fn make_runnable(file: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn make_runnable(_: &Path) -> std::io::Result<()> {
    Ok(())
}

/// The day of a version such as 2026.10.26, counted from 1970.
fn day(version: &str) -> Option<i64> {
    let mut parts = version.split('.').map(str::parse::<i64>);
    let mut next = || parts.next()?.ok();
    let (year, month, day) = (next()?, next()?, next()?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Years that start in March have their leap day at the end.
    let year = if month <= 2 { year - 1 } else { year };
    let in_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    Some(year * 365 + year / 4 - year / 100 + year / 400 + in_year - 719_468)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn versions_are_days() {
        assert_eq!(day("1970.01.01"), Some(0));
        assert_eq!(day("2024.02.29"), Some(19_782));
        assert_eq!(day("2026.10.26.123"), Some(20_752));
        assert_eq!(day("yt-dlp"), None);
        assert_eq!(day("2026.13.01"), None);
    }

    #[test]
    fn the_best_subtitles_are_chosen() {
        let film = |written: Value, heard: Value, own: Value| {
            let info = json!({"title": "A", "language": own, "subtitles": written,
                "automatic_captions": heard});
            Film::new(info, "https://example.com").unwrap()
        };
        let of = |film: &Film, wanted| film.choose(wanted).map(|(l, auto)| format!("{l} {auto}"));
        let both = film(
            json!({"de": [], "en-GB": [], "live_chat": []}),
            json!({"en": [], "en-orig": [], "fr": []}),
            json!("en"),
        );
        assert_eq!(of(&both, None).as_deref(), Some("en-GB false"));
        assert_eq!(of(&both, Some("de")).as_deref(), Some("de false"));
        assert_eq!(of(&both, Some("fr")).as_deref(), Some("fr true"));
        assert_eq!(of(&both, Some("pt")), None);
        assert_eq!(both.languages(), ["de", "en-GB"]);
        let heard = film(json!({}), json!({"en": [], "en-orig": []}), json!("en-US"));
        assert_eq!(of(&heard, None).as_deref(), Some("en-orig true"));
        let other = film(json!({"ja": []}), json!({}), Value::Null);
        assert_eq!(of(&other, None).as_deref(), Some("ja false"));
        assert_eq!(of(&film(json!({}), json!({}), Value::Null), None), None);
    }

    #[test]
    fn lists_give_their_first_video() {
        let list = json!({"_type": "playlist", "playlist_count": 7, "entries": [
            {"title": "First", "webpage_url": "https://example.com/1", "duration": 12}]});
        let film = Film::new(list, "https://example.com/all").unwrap();
        assert_eq!((film.title.as_str(), film.count), ("First", 7));
        assert_eq!(film.address, "https://example.com/1");
        assert!(Film::new(json!({"_type": "playlist", "entries": []}), "").is_err());
        assert!(Film::new(json!({"is_live": true}), "").is_err());
    }

    #[test]
    fn failures_say_what_matters() {
        let told = reason(
            "WARNING: x\nERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies",
        );
        assert!(told.contains("signed in"), "{told}");
        assert_eq!(
            reason("ERROR: Unsupported URL: https://example.com"),
            NOTHING
        );
        assert_eq!(
            reason("ERROR: [x] 1: Video unavailable; please report this issue on ..."),
            "yt-dlp could not do it: [x] 1: Video unavailable"
        );
    }
}
