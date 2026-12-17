//! Timelines and their undo history.
//!
//! Each undoable state is saved whole. They compress to around 20 KB for 250
//! clips, and undoing cannot get out of step with the edit it reverses.

use std::collections::BTreeSet;

use ave_core::model::Timeline;
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::{Error, Library, Result, media, now};

/// How many steps can be undone.
pub const MAX_STEPS: i64 = 50;

/// How an edit appears in the undo history.
#[derive(Debug, Clone, Copy)]
pub struct Edit<'a> {
    pub label: &'a str,
    /// Edits in a row with the same group are undone together, such as everything
    /// an agent did in one turn. The step keeps the first one's label.
    pub group: Option<&'a str>,
}

impl<'a> From<&'a str> for Edit<'a> {
    fn from(label: &'a str) -> Self {
        Self { label, group: None }
    }
}

/// A project's timeline and the names of the steps on either side of it.
#[derive(Debug, Clone, PartialEq)]
pub struct Opened {
    pub timeline: Timeline,
    pub undo: Option<String>,
    pub redo: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HistoryStep {
    pub label: String,
    /// Milliseconds since 1970.
    pub created_at: i64,
    pub undone: bool,
}

impl Library {
    pub fn open_project(&self, id: &str) -> Result<Opened> {
        opened(&self.db, id, read(&self.db, id)?)
    }

    /// Changes a project's timeline. The change is made to the saved timeline, so
    /// two callers can never overwrite each other's work. If `change` fails, or
    /// changes nothing, the project and its history stay as they were.
    pub fn edit<'a, T, E>(
        &mut self,
        id: &str,
        edit: impl Into<Edit<'a>>,
        change: impl FnOnce(&mut Timeline) -> std::result::Result<T, E>,
    ) -> Result<(T, Opened)>
    where
        E: std::error::Error + Send + Sync + 'static,
    {
        let Edit { label, group } = edit.into();
        let tx = self.begin()?;
        let before = read(&tx, id)?;
        let mut timeline = before.clone();
        let value = change(&mut timeline).map_err(|e| Error::Rejected(Box::new(e)))?;
        if timeline != before {
            let current = current(&tx, id)?;
            tx.execute(
                "DELETE FROM versions WHERE project_id = ? AND number > ?",
                params![id, current],
            )?;
            let sql = "SELECT label, edit_group FROM versions WHERE project_id = ? AND number = ?";
            let (step, step_group): (String, Option<String>) =
                tx.query_row(sql, params![id, current], |r| Ok((r.get(0)?, r.get(1)?)))?;
            if group.is_some() && step_group.as_deref() == group {
                tx.execute(
                    "DELETE FROM versions WHERE project_id = ? AND number = ?",
                    params![id, current],
                )?;
                write(&tx, id, current, &step, group, &timeline)?;
            } else {
                write(&tx, id, current + 1, label, group, &timeline)?;
                let oldest = current + 1 - MAX_STEPS;
                tx.execute(
                    "DELETE FROM versions WHERE project_id = ? AND number < ?",
                    params![id, oldest],
                )?;
            }
        }
        let opened = opened(&tx, id, timeline)?;
        tx.commit()?;
        Ok((value, opened))
    }

    /// Returns None if there is nothing to undo.
    pub fn undo(&mut self, id: &str) -> Result<Option<Opened>> {
        self.step(id, -1)
    }

    /// Returns None if there is nothing to redo.
    pub fn redo(&mut self, id: &str) -> Result<Option<Opened>> {
        self.step(id, 1)
    }

    fn step(&mut self, id: &str, by: i64) -> Result<Option<Opened>> {
        let tx = self.begin()?;
        let target = current(&tx, id)? + by;
        if label(&tx, id, target)?.is_none() {
            return Ok(None);
        }
        tx.execute(
            "UPDATE projects SET version = ?, updated_at = ? WHERE id = ?",
            params![target, now(), id],
        )?;
        let opened = opened(&tx, id, read(&tx, id)?)?;
        tx.commit()?;
        Ok(Some(opened))
    }

    /// Every step that can be undone or redone, oldest first.
    pub fn history(&self, id: &str) -> Result<Vec<HistoryStep>> {
        let current = current(&self.db, id)?;
        let mut query = self.db.prepare_cached(
            "SELECT label, created_at, number > ? FROM versions WHERE project_id = ? ORDER BY number",
        )?;
        let steps = query.query_map(params![current, id], |r| {
            Ok(HistoryStep {
                label: r.get(0)?,
                created_at: r.get(1)?,
                undone: r.get(2)?,
            })
        })?;
        // The oldest version is the starting point, not a step.
        Ok(steps.skip(1).collect::<rusqlite::Result<_>>()?)
    }
}

fn current(db: &Connection, id: &str) -> Result<i64> {
    let mut query = db.prepare_cached("SELECT version FROM projects WHERE id = ?")?;
    query
        .query_row([id], |r| r.get(0))
        .optional()?
        .ok_or(Error::ProjectNotFound)
}

fn label(db: &Connection, id: &str, number: i64) -> Result<Option<String>> {
    let mut query =
        db.prepare_cached("SELECT label FROM versions WHERE project_id = ? AND number = ?")?;
    Ok(query
        .query_row(params![id, number], |r| r.get(0))
        .optional()?)
}

fn opened(db: &Connection, id: &str, timeline: Timeline) -> Result<Opened> {
    let number = current(db, id)?;
    let undo = if label(db, id, number - 1)?.is_some() {
        label(db, id, number)?
    } else {
        None
    };
    Ok(Opened {
        timeline,
        undo,
        redo: label(db, id, number + 1)?,
    })
}

pub(crate) fn read(db: &Connection, id: &str) -> Result<Timeline> {
    let mut query =
        db.prepare_cached("SELECT timeline FROM versions WHERE project_id = ? AND number = ?")?;
    let saved: Vec<u8> = query.query_row(params![id, current(db, id)?], |r| r.get(0))?;
    let json = zstd::decode_all(&saved[..])?;
    serde_json::from_slice(&json).map_err(|e| Error::File(e.into()))
}

/// Saves a version and makes it the current one.
pub(crate) fn write(
    tx: &Transaction,
    id: &str,
    number: i64,
    label: &str,
    group: Option<&str>,
    timeline: &Timeline,
) -> Result<()> {
    let json = serde_json::to_vec(timeline).map_err(|_| Error::Unsavable)?;
    // Finding out on the next open would be too late: a NaN, for one, can be
    // written but not read back.
    if serde_json::from_slice(&json).ok().as_ref() != Some(timeline) {
        return Err(Error::Unsavable);
    }
    let saved = zstd::encode_all(&json[..], zstd::DEFAULT_COMPRESSION_LEVEL)?;
    let now = now();
    tx.prepare_cached(
        "INSERT INTO versions (project_id, number, label, edit_group, timeline, created_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![id, number, label, group, saved, now])?;
    tx.execute(
        "UPDATE projects SET version = ?, updated_at = ? WHERE id = ?",
        params![number, now, id],
    )?;

    let clips = timeline.tracks.iter().flat_map(|t| &t.clips);
    for file in clips.map(|c| c.file.as_str()).collect::<BTreeSet<_>>() {
        if !media::is_stored(tx, file)? {
            return Err(Error::UnknownFile(file.into()));
        }
    }
    // Graphics can mention files anywhere, even inside a script, so look for
    // hashes in everything that was saved.
    let mut keep = tx.prepare_cached(
        "INSERT INTO version_files (project_id, number, hash) SELECT ?, ?, hash FROM files WHERE hash = ?",
    )?;
    for hash in media::hashes_in(&json) {
        keep.execute(params![id, number, hash])?;
    }
    Ok(())
}
