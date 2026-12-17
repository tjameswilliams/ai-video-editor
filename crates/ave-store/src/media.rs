//! The media library.
//!
//! Files are named by the hash of their contents and never change once stored, so
//! projects can share them.

use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};

use ave_core::model::{Id, new_id};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde::{Deserialize, Serialize};

use crate::projects::checked_name;
use crate::{Error, Library, Result, found, now};

pub(crate) const MEDIA_FOLDER: &str = "media";
pub(crate) const PREVIEW_FOLDER: &str = "previews";
const INCOMING_FOLDER: &str = "incoming";
const HASH_LENGTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Video,
    Audio,
    Image,
}

impl MediaKind {
    const ALL: [(Self, &str); 3] = [
        (Self::Video, "video"),
        (Self::Audio, "audio"),
        (Self::Image, "image"),
    ];

    fn name(self) -> &'static str {
        Self::ALL.iter().find(|(kind, _)| *kind == self).unwrap().1
    }
}

/// What the user can change about a media item.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct MediaDetails {
    pub name: String,
    pub description: String,
    pub tags: Vec<String>,
    pub favorite: bool,
}

/// Measured from the file. Each kind of media has only some of these.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct MediaSize {
    pub duration: Option<f64>,
    /// As seen, after any rotation the file asks for.
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// Where an item came from, with enough detail to make it again.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Origin {
    /// What made it, such as `upload` or `generate_video`.
    pub tool: String,
    pub prompt: Option<String>,
    pub negative_prompt: Option<String>,
    pub seed: Option<i64>,
    pub workflow_id: Option<Id>,
    pub workflow_name: Option<String>,
    pub settings: serde_json::Map<String, serde_json::Value>,
    /// Media items it was made from, in the same project.
    pub sources: Vec<Id>,
    pub source_clip: Option<Id>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MediaItem {
    pub id: Id,
    pub kind: MediaKind,
    /// For [`Library::file_path`] and `Clip::file`.
    pub file: String,
    pub details: MediaDetails,
    pub size: MediaSize,
    pub bytes: u64,
    pub origin: Origin,
    /// Whether the project's timeline uses the file now.
    pub on_timeline: bool,
    /// Milliseconds since 1970.
    pub created_at: i64,
}

impl MediaItem {
    /// Whether every word of a search appears somewhere in the item's text.
    pub fn matches(&self, search: &str) -> bool {
        let origin = [&self.origin.prompt, &self.origin.workflow_name];
        let text = [&self.details.name, &self.details.description].into_iter();
        let text = text
            .chain(&self.details.tags)
            .chain(origin.into_iter().flatten());
        let text = text
            .map(|s| s.to_lowercase())
            .collect::<Vec<_>>()
            .join("\n");
        search
            .to_lowercase()
            .split_whitespace()
            .all(|word| text.contains(word))
    }
}

impl MediaItem {
    /// What is known about what is in it, to compare with what people look for.
    pub fn in_words(&self) -> String {
        let mut text = self.details.name.clone();
        let more = [Some(&self.details.description), self.origin.prompt.as_ref()];
        for more in more.into_iter().flatten().filter(|t| !t.trim().is_empty()) {
            text += "\n";
            text += more;
        }
        if !self.details.tags.is_empty() {
            text += "\n";
            text += &self.details.tags.join(", ");
        }
        // Models only read so much. The start says what it is about.
        text.chars().take(2000).collect()
    }
}

/// What to record about a file being added.
#[derive(Debug, Clone)]
pub struct NewMedia {
    pub kind: MediaKind,
    pub details: MediaDetails,
    pub size: MediaSize,
    pub origin: Origin,
    /// The exact workflow that generated it, if any.
    pub workflow: Option<String>,
}

/// Copies files in for [`Library::add_media`]. It can be slow, so it is separate
/// from the library and can run on any thread.
#[derive(Debug, Clone)]
pub struct Importer {
    incoming: PathBuf,
}

/// A copied file that is not in the library yet. Dropping it deletes the copy.
#[derive(Debug)]
pub struct Incoming {
    path: PathBuf,
    hash: String,
    extension: String,
    bytes: u64,
}

impl Importer {
    /// Copies a file from anywhere. On the same Apple disk the copy takes no space.
    pub fn copy(&self, from: &Path) -> Result<Incoming> {
        let path = self.incoming.join(new_id());
        // From here on a failure deletes the copy.
        let mut incoming = Incoming {
            path,
            hash: String::new(),
            extension: extension(from),
            bytes: 0,
        };
        incoming.bytes = fs::copy(from, &incoming.path)?;
        // Read the copy, not the original, which could still be changing.
        let mut hasher = blake3::Hasher::new();
        hasher.update_mmap_rayon(&incoming.path)?;
        incoming.hash = hasher.finalize().to_hex().to_string();
        File::open(&incoming.path)?.sync_all()?;
        // Projects share files, so nothing may change one in place.
        let mut permissions = fs::metadata(&incoming.path)?.permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&incoming.path, permissions)?;
        Ok(incoming)
    }
}

impl Incoming {
    /// The copied file, for measuring it before it is added.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Whether an item plays the same file.
    pub fn is_file_of(&self, item: &MediaItem) -> bool {
        item.file.split('.').next() == Some(self.hash.as_str())
    }
}

impl Drop for Incoming {
    fn drop(&mut self) {
        // Already gone if it was added. Anything left is removed on the next open.
        let _ = fs::remove_file(&self.path);
    }
}

/// What [`Library::remove_unused_files`] deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Freed {
    pub files: usize,
    pub bytes: u64,
}

impl Library {
    pub fn importer(&self) -> Importer {
        Importer {
            incoming: self.folder.join(INCOMING_FOLDER),
        }
    }

    pub fn file_path(&self, file: &str) -> PathBuf {
        self.folder.join(MEDIA_FOLDER).join(file)
    }

    /// Adds a copied file to a project's media.
    pub fn add_media(
        &mut self,
        project: &str,
        incoming: Incoming,
        media: &NewMedia,
    ) -> Result<MediaItem> {
        self.project(project)?;
        let NewMedia {
            kind,
            details,
            size,
            origin,
            workflow,
        } = media;
        let name = checked_name(&details.name)?;
        let (hash, extension, bytes) = self.store(&incoming)?;

        let id = new_id();
        let tx = self.begin()?;
        record(&tx, &hash, &extension, bytes)?;
        tx.execute(
            "INSERT INTO media (project_id, id, hash, kind, name, description, tags, favorite, duration,
               width, height, origin, workflow, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                project,
                id,
                hash,
                kind.name(),
                name,
                details.description,
                json(&details.tags),
                details.favorite,
                size.duration,
                size.width,
                size.height,
                json(origin),
                workflow,
                now(),
            ],
        )?;
        tx.commit()?;
        self.media_item(project, &id)
    }

    /// Keeps a copied file that is for a timeline alone, and not in a project's
    /// media. Returns what to call it there. Without a timeline that uses it, it
    /// goes with the next [`Library::remove_unused_files`].
    pub fn keep_file(&mut self, incoming: Incoming) -> Result<String> {
        let (hash, extension, bytes) = self.store(&incoming)?;
        let tx = self.begin()?;
        record(&tx, &hash, &extension, bytes)?;
        tx.commit()?;
        Ok(format!("{hash}.{extension}"))
    }

    /// Moves a copied file to where files are kept. Returns its hash, its
    /// extension and its size, to be recorded with [`record`].
    pub(crate) fn store(&self, incoming: &Incoming) -> Result<(String, String, u64)> {
        let known = "SELECT extension FROM files WHERE hash = ?";
        let known: Option<String> = self
            .db
            .query_row(known, [&incoming.hash], |r| r.get(0))
            .optional()?;
        let extension = known.unwrap_or_else(|| incoming.extension.clone());
        let path = self.file_path(&format!("{}.{extension}", incoming.hash));
        // Also repairs a stored file that went missing or was cut short.
        if fs::metadata(&path).map_or(true, |m| m.len() != incoming.bytes) {
            fs::rename(&incoming.path, &path)?;
            #[cfg(unix)]
            File::open(self.folder.join(MEDIA_FOLDER))?.sync_all()?;
        }
        Ok((incoming.hash.clone(), extension, incoming.bytes))
    }

    /// A project's media, newest first.
    pub fn media(&self, project: &str) -> Result<Vec<MediaItem>> {
        self.project(project)?;
        let sql = format!("{SELECT_MEDIA} WHERE m.project_id = ? ORDER BY m.rowid DESC");
        let mut query = self.db.prepare_cached(&sql)?;
        Ok(query
            .query_map([project], read_item)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn media_item(&self, project: &str, id: &str) -> Result<MediaItem> {
        let sql = format!("{SELECT_MEDIA} WHERE m.project_id = ? AND m.id = ?");
        self.db
            .query_row(&sql, [project, id], read_item)
            .optional()?
            .ok_or(Error::MediaNotFound)
    }

    /// The item for a file, such as the one a clip plays.
    pub fn media_for_file(&self, project: &str, file: &str) -> Result<Option<MediaItem>> {
        let sql = format!(
            "{SELECT_MEDIA} WHERE m.project_id = ? AND f.hash || '.' || f.extension = ? ORDER BY m.rowid LIMIT 1"
        );
        Ok(self
            .db
            .query_row(&sql, [project, file], read_item)
            .optional()?)
    }

    /// Adds a file from one project's media to another's, unless it has it.
    pub fn share_media(&mut self, from: &str, to: &str, file: &str) -> Result<()> {
        let hash = file.split('.').next().unwrap_or_default();
        self.db.execute(
            "INSERT INTO media (project_id, id, hash, kind, name, description, tags, favorite, duration,
               width, height, origin, workflow, created_at)
             SELECT ?1, ?2, hash, kind, name, description, tags, favorite, duration,
               width, height, origin, workflow, ?3
             FROM media WHERE project_id = ?4 AND hash = ?5
               AND NOT EXISTS (SELECT 1 FROM media WHERE project_id = ?1 AND hash = ?5)
             ORDER BY rowid LIMIT 1",
            params![to, new_id(), now(), from, hash],
        )?;
        Ok(())
    }

    /// Where to keep something made from a media file, such as its thumbnails.
    /// It can be made again, so it may be deleted at any time.
    pub fn preview_path(&self, file: &str, kind: &str) -> PathBuf {
        let hash = file.split('.').next().unwrap_or_default();
        self.folder
            .join(PREVIEW_FOLDER)
            .join(format!("{hash}.{kind}"))
    }

    /// The exact workflow that generated an item.
    pub fn media_workflow(&self, project: &str, id: &str) -> Result<Option<String>> {
        let sql = "SELECT workflow FROM media WHERE project_id = ? AND id = ?";
        self.db
            .query_row(sql, [project, id], |r| r.get(0))
            .optional()?
            .ok_or(Error::MediaNotFound)
    }

    pub fn update_media(&mut self, project: &str, id: &str, details: &MediaDetails) -> Result<()> {
        let changed = self.db.execute(
            "UPDATE media SET name = ?, description = ?, tags = ?, favorite = ? WHERE project_id = ? AND id = ?",
            params![
                checked_name(&details.name)?,
                details.description,
                json(&details.tags),
                details.favorite,
                project,
                id
            ],
        )?;
        found(changed, Error::MediaNotFound)
    }

    /// Takes an item out of a project's media. Clips using the file keep working.
    pub fn remove_media(&mut self, project: &str, id: &str) -> Result<()> {
        let sql = "DELETE FROM media WHERE project_id = ? AND id = ?";
        found(self.db.execute(sql, [project, id])?, Error::MediaNotFound)
    }

    /// Deletes files that no project's media, timeline or undo history uses, and
    /// no style guide.
    pub fn remove_unused_files(&mut self) -> Result<Freed> {
        self.drop_old_meanings()?;
        self.db.execute(
            "DELETE FROM files WHERE hash NOT IN (SELECT hash FROM media)
               AND hash NOT IN (SELECT hash FROM version_files)
               AND hash NOT IN (SELECT hash FROM brand_files)
               AND hash NOT IN (SELECT hash FROM brand_graphic_files)",
            [],
        )?;
        let mut query = self
            .db
            .prepare("SELECT hash || '.' || extension FROM files")?;
        let kept: HashSet<String> = query
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut freed = Freed::default();
        let hashes: HashSet<&str> = kept.iter().filter_map(|f| f.split('.').next()).collect();
        let unused = |folder: &str, name: &str| match folder {
            MEDIA_FOLDER => !kept.contains(name),
            _ => !hashes.contains(name.split('.').next().unwrap_or_default()),
        };
        for folder in [MEDIA_FOLDER, PREVIEW_FOLDER] {
            for entry in fs::read_dir(self.folder.join(folder))? {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if !is_media_name(&name) || !unused(folder, &name) {
                    continue;
                }
                let bytes = entry.metadata()?.len();
                // One that cannot be deleted now will be found again next time.
                if fs::remove_file(entry.path()).is_ok() {
                    freed.files += usize::from(folder == MEDIA_FOLDER);
                    freed.bytes += bytes;
                }
            }
        }
        Ok(freed)
    }
}

/// Notes a stored file in the database.
/// Files are named after what is in them.
pub(crate) fn hash_of(file: &str) -> &str {
    file.split('.').next().unwrap_or_default()
}

pub(crate) fn record(tx: &Transaction, hash: &str, extension: &str, bytes: u64) -> Result<()> {
    tx.execute(
        "INSERT INTO files (hash, extension, size) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        params![hash, extension, bytes as i64],
    )?;
    Ok(())
}

const SELECT_MEDIA: &str = "SELECT m.id, m.kind, f.hash || '.' || f.extension, m.name, m.description,
    m.tags, m.favorite, m.duration, m.width, m.height, f.size, m.origin, m.created_at,
    EXISTS (SELECT 1 FROM version_files v JOIN projects p ON p.id = v.project_id AND p.version = v.number
      WHERE v.project_id = m.project_id AND v.hash = m.hash)
  FROM media m JOIN files f USING (hash)";

fn read_item(r: &Row) -> rusqlite::Result<MediaItem> {
    let parse_error = |column: usize, e: serde_json::Error| {
        rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Text, Box::new(e))
    };
    let kind: String = r.get(1)?;
    let kind = MediaKind::ALL.iter().find(|(_, name)| *name == kind);
    Ok(MediaItem {
        id: r.get(0)?,
        kind: kind.ok_or(rusqlite::Error::InvalidQuery)?.0,
        file: r.get(2)?,
        details: MediaDetails {
            name: r.get(3)?,
            description: r.get(4)?,
            tags: serde_json::from_str(&r.get::<_, String>(5)?).map_err(|e| parse_error(5, e))?,
            favorite: r.get(6)?,
        },
        size: MediaSize {
            duration: r.get(7)?,
            width: r.get(8)?,
            height: r.get(9)?,
        },
        bytes: r.get::<_, i64>(10)? as u64,
        origin: serde_json::from_str(&r.get::<_, String>(11)?).map_err(|e| parse_error(11, e))?,
        created_at: r.get(12)?,
        on_timeline: r.get(13)?,
    })
}

fn json(value: &impl Serialize) -> String {
    serde_json::to_string(value).expect("plain data always serializes")
}

/// A short, safe extension for a stored file.
fn extension(path: &Path) -> String {
    let extension = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let safe =
        (1..=8).contains(&extension.len()) && extension.bytes().all(|b| b.is_ascii_alphanumeric());
    if safe { extension } else { "bin".into() }
}

fn is_hex(b: &u8) -> bool {
    matches!(b, b'0'..=b'9' | b'a'..=b'f')
}

fn is_media_name(name: &str) -> bool {
    let hash = name.split('.').next().unwrap_or_default();
    hash.len() == HASH_LENGTH && hash.as_bytes().iter().all(is_hex)
}

pub(crate) fn is_stored(db: &Connection, file: &str) -> Result<bool> {
    let mut query =
        db.prepare_cached("SELECT 1 FROM files WHERE hash = ? AND hash || '.' || extension = ?")?;
    Ok(query.exists([file.split('.').next().unwrap_or_default(), file])?)
}

/// Everything in `text` that could be a file's hash.
pub(crate) fn hashes_in(text: &[u8]) -> BTreeSet<&str> {
    let runs = text
        .split(|b| !is_hex(b))
        .filter(|run| run.len() >= HASH_LENGTH);
    // A longer run may have a hash inside it, next to other hex digits.
    runs.flat_map(|run| run.windows(HASH_LENGTH))
        .filter_map(|h| std::str::from_utf8(h).ok())
        .collect()
}

pub(crate) fn has_files(media: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(media)? {
        if is_media_name(&entry?.file_name().to_string_lossy()) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Clears copies left by an import that never finished.
pub(crate) fn discard_incoming(folder: &Path) -> io::Result<()> {
    let incoming = folder.join(INCOMING_FOLDER);
    if incoming.exists() {
        fs::remove_dir_all(&incoming)?;
    }
    fs::create_dir(&incoming)
}
