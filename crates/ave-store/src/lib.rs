//! Saves projects, their undo history and their media.
//!
//! A library is a folder holding `library.db` and a `media` folder. Every change
//! is saved before the call that makes it returns.

mod chats;
mod error;
mod guides;
mod history;
mod meanings;
mod media;
mod projects;
mod scenes;
mod settings;
mod transcripts;
mod workflows;

use std::fs::{self, File, TryLockError};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, Transaction, TransactionBehavior};

pub use error::{Error, Result};
pub use guides::{BrandFile, BrandGraphic, Guide, NewBrandFile};
pub use history::{Edit, HistoryStep, MAX_STEPS, Opened};
pub use media::{
    Freed, Importer, Incoming, MediaDetails, MediaItem, MediaKind, MediaSize, NewMedia, Origin,
};
pub use projects::{Folder, Project};

/// Each entry upgrades a library by one version. Never change one that has
/// shipped: add another. Also add one, even if empty, when older versions of the
/// app could not read a timeline saved by this one.
const MIGRATIONS: &[&str] = &[
    include_str!("schema.sql"),
    include_str!("settings.sql"),
    include_str!("chats.sql"),
    include_str!("workflows.sql"),
    include_str!("transcripts.sql"),
    include_str!("meanings.sql"),
    include_str!("guides.sql"),
    include_str!("scenes.sql"),
];

pub struct Library {
    db: Connection,
    folder: PathBuf,
    /// Counts the changes to transcripts since the library was opened.
    transcript_changes: u64,
    /// The same for scenes.
    scene_changes: u64,
    /// Held while the library is open, so two copies of the app cannot use it.
    _lock: File,
}

impl Library {
    /// Opens the library in `folder`, creating it if there is none.
    pub fn open(folder: impl Into<PathBuf>) -> Result<Self> {
        let folder = folder.into();
        let media = folder.join(media::MEDIA_FOLDER);
        fs::create_dir_all(&media)?;
        fs::create_dir_all(folder.join(media::PREVIEW_FOLDER))?;
        let lock = File::create(folder.join("library.lock"))?;
        lock.try_lock().map_err(|e| match e {
            TryLockError::WouldBlock => Error::InUse,
            TryLockError::Error(e) => Error::File(e),
        })?;

        // Starting an empty database here would make all this media look unused.
        let path = folder.join("library.db");
        if !path.exists() && media::has_files(&media)? {
            return Err(Error::DatabaseMissing);
        }
        let mut db = Connection::open(path)?;
        // With NORMAL a crash of the app loses nothing. Losing power can lose the
        // last moments of work but cannot damage the library.
        db.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
        )?;
        migrate(&mut db)?;
        media::discard_incoming(&folder)?;
        Ok(Self {
            db,
            folder,
            transcript_changes: 0,
            scene_changes: 0,
            _lock: lock,
        })
    }

    pub fn folder(&self) -> &Path {
        &self.folder
    }

    fn begin(&mut self) -> Result<Transaction<'_>> {
        Ok(self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?)
    }
}

fn migrate(db: &mut Connection) -> Result<()> {
    let version: u32 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let version = version as usize;
    if version > MIGRATIONS.len() {
        return Err(Error::TooNew);
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(version) {
        let tx = db.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", i as u32 + 1)?;
        tx.commit()?;
    }
    Ok(())
}

/// Milliseconds since 1970.
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// For statements that must match one row.
fn found(changed: usize, missing: Error) -> Result<()> {
    if changed == 0 { Err(missing) } else { Ok(()) }
}
