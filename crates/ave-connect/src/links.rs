//! Files on their way to and from agents on other computers, which cannot open
//! those on this one. Each goes over a link that nobody can guess, so that agents
//! never have to see the token of their connection.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tempfile::TempDir;
use uuid::Uuid;

const FETCHING: Duration = Duration::from_secs(24 * 60 * 60);
const SENDING: Duration = Duration::from_secs(60 * 60);
/// Names are cut to this many letters, which every disk can take.
const LONGEST_NAME: usize = 100;

#[derive(Clone)]
pub(crate) enum Way {
    /// To the agent.
    Out(PathBuf),
    /// From the agent.
    In(PathBuf),
}

struct Link {
    who: String,
    until: Instant,
    way: Way,
}

/// The links that agents were given, and the files they sent. Both are gone when
/// this is dropped.
#[derive(Default)]
pub struct Links {
    all: Mutex<HashMap<String, Link>>,
    inbox: Mutex<Option<TempDir>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The part of an address after the computer.
fn route(secret: &str, file: &Path) -> String {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let mut url = reqwest::Url::parse("http://x/files").expect("a fixed address");
    if let Ok(mut parts) = url.path_segments_mut() {
        parts.push(secret).push(&name);
    }
    url.path().to_string()
}

impl Links {
    /// Lets an agent fetch a file for a day. Returns the end of the address.
    pub fn fetch(&self, who: &str, file: &Path) -> String {
        let mut all = lock(&self.all);
        let until = Instant::now() + FETCHING;
        let same = all.iter_mut().find(|(_, link)| {
            link.who == who && matches!(&link.way, Way::Out(known) if known == file)
        });
        if let Some((secret, link)) = same {
            link.until = until;
            return route(secret, file);
        }
        let way = Way::Out(file.into());
        Self::add(&mut all, who, until, way)
    }

    /// Lets an agent send one file within an hour. Returns the end of the address,
    /// and where the file will be.
    pub fn send(&self, who: &str, name: &str) -> Result<(String, PathBuf), String> {
        let file = self.place(name)?;
        let until = Instant::now() + SENDING;
        let way = Way::In(file.clone());
        let route = Self::add(&mut lock(&self.all), who, until, way);
        Ok((route, file))
    }

    /// Keeps a file that came with a message.
    pub fn keep(&self, name: &str, data: &[u8]) -> Result<PathBuf, String> {
        let file = self.place(name)?;
        fs::write(&file, data).map_err(|e| format!("{name} could not be kept: {e}"))?;
        Ok(file)
    }

    /// Whether an agent sent this file.
    pub fn was_sent(&self, file: &Path) -> bool {
        let inbox = lock(&self.inbox);
        let inbox = inbox.as_ref().and_then(|i| i.path().canonicalize().ok());
        // Links and dots in a path can lead elsewhere.
        let file = file.canonicalize().ok();
        inbox
            .zip(file)
            .is_some_and(|(inbox, file)| file.is_file() && file.starts_with(inbox))
    }

    /// Forgets the links of everybody else.
    pub fn retain(&self, is_in: impl Fn(&str) -> bool) {
        lock(&self.all).retain(|_, link| is_in(&link.who));
    }

    fn add(all: &mut HashMap<String, Link>, who: &str, until: Instant, way: Way) -> String {
        let now = Instant::now();
        all.retain(|_, link| link.until > now);
        let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let (Way::Out(file) | Way::In(file)) = &way;
        let route = route(&secret, file);
        let who = who.into();
        all.insert(secret, Link { who, until, way });
        route
    }

    /// A new place for a file. Each has a folder of its own, so names can repeat.
    fn place(&self, name: &str) -> Result<PathBuf, String> {
        let name = name.rsplit(['/', '\\']).next().unwrap_or_default();
        let name: String = name.chars().filter(|c| !c.is_control()).collect();
        let name = name.trim().trim_start_matches('.');
        if name.is_empty() {
            return Err("The file needs a name with its ending, such as clip.mp4".into());
        }
        let extra = name.chars().count().saturating_sub(LONGEST_NAME);
        // The end says what kind of file it is.
        let name: String = name.chars().skip(extra).collect();
        let wrong = |e: std::io::Error| format!("There is no place for the file: {e}");
        let mut inbox = lock(&self.inbox);
        if inbox.is_none() {
            let made = tempfile::Builder::new().prefix("ave-sent-").tempdir();
            *inbox = Some(made.map_err(wrong)?);
        }
        let inbox = inbox.as_ref().map(TempDir::path).unwrap_or(Path::new(""));
        let folder = inbox.join(Uuid::new_v4().simple().to_string());
        fs::create_dir(&folder).map_err(wrong)?;
        Ok(folder.join(name))
    }

    /// The file behind a link to fetch one.
    pub(crate) fn outgoing(&self, secret: &str) -> Option<PathBuf> {
        let all = lock(&self.all);
        let link = all.get(secret).filter(|l| l.until > Instant::now())?;
        match &link.way {
            Way::Out(file) => Some(file.clone()),
            Way::In(_) => None,
        }
    }

    /// Where the file of a link to send one goes. The link can be used once.
    pub(crate) fn incoming(&self, secret: &str) -> Option<Incoming<'_>> {
        let mut all = lock(&self.all);
        let link = all.get(secret).filter(|l| l.until > Instant::now())?;
        let Way::In(file) = &link.way else {
            return None;
        };
        let file = file.clone();
        Some(Incoming {
            links: self,
            secret: secret.into(),
            link: all.remove(secret),
            part: file.with_extension("part"),
            file,
        })
    }
}

/// A file that is being sent. If that fails, the link can be used again.
pub(crate) struct Incoming<'a> {
    links: &'a Links,
    secret: String,
    link: Option<Link>,
    pub part: PathBuf,
    pub file: PathBuf,
}

impl Incoming<'_> {
    pub fn finish(mut self) -> std::io::Result<()> {
        fs::rename(&self.part, &self.file)?;
        self.link = None;
        Ok(())
    }
}

impl Drop for Incoming<'_> {
    fn drop(&mut self) {
        if let Some(link) = self.link.take() {
            _ = fs::remove_file(&self.part);
            lock(&self.links.all).insert(self.secret.clone(), link);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sent_files_stay_in_their_place() {
        let links = Links::default();
        assert!(!links.was_sent(Path::new("/etc/hosts")));
        let (route, file) = links.send("me", "../../My clip?.mp4").unwrap();
        assert!(route.ends_with("/My%20clip%3F.mp4"), "{route}");
        assert!(file.ends_with("My clip?.mp4") && !links.was_sent(&file));
        fs::write(&file, "video").unwrap();
        assert!(links.was_sent(&file));
        let inbox = file.parent().unwrap().parent().unwrap().to_path_buf();
        assert!(!links.was_sent(&inbox));
        assert!(!links.was_sent(&inbox.join("../../../../../../../etc/hosts")));
        std::os::unix::fs::symlink("/etc/hosts", inbox.join("link")).unwrap();
        assert!(!links.was_sent(&inbox.join("link")));
        for name in ["", "..", " . ", "a/", "\n"] {
            assert!(links.send("me", name).is_err(), "{name:?}");
        }
        let (_, long) = links
            .send("me", &format!("{}.mov", "é".repeat(300)))
            .unwrap();
        let name = long.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.chars().count() == LONGEST_NAME && name.ends_with(".mov"));
        drop(links);
        assert!(!inbox.exists());
    }

    #[test]
    fn links_end() {
        let links = Links::default();
        let secret = |route: &str| route.split('/').nth(2).unwrap().to_string();
        let cut = links.fetch("me", Path::new("/films/cut.mp4"));
        assert_eq!(cut, links.fetch("me", Path::new("/films/cut.mp4")));
        assert_ne!(cut, links.fetch("you", Path::new("/films/cut.mp4")));
        let cut = secret(&cut);
        assert_eq!(links.outgoing(&cut), Some("/films/cut.mp4".into()));
        assert!(links.incoming(&cut).is_none() && links.outgoing("x").is_none());

        // A link to send something works once, unless it failed.
        let (route, file) = links.send("me", "a.png").unwrap();
        let a = secret(&route);
        assert!(links.outgoing(&a).is_none());
        let first = links.incoming(&a).unwrap();
        fs::write(&first.part, "half").unwrap();
        assert!(links.incoming(&a).is_none());
        let part = first.part.clone();
        drop(first);
        assert!(!part.exists());
        let second = links.incoming(&a).unwrap();
        fs::write(&second.part, "all").unwrap();
        second.finish().unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), "all");
        assert!(links.incoming(&a).is_none());

        links.retain(|who| who == "you");
        assert!(links.outgoing(&cut).is_none());
    }
}
