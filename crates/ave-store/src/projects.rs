//! Projects and the folders they are kept in.

use ave_core::model::{Id, Timeline, new_id};
use rusqlite::{OptionalExtension, Row, Transaction, params};

use crate::{Error, Library, Result, found, history, now};

#[derive(Debug, Clone, PartialEq)]
pub struct Folder {
    pub id: Id,
    pub name: String,
    /// None at the top level.
    pub parent: Option<Id>,
}

/// What a list of projects shows. Open one to get its timeline.
#[derive(Debug, Clone, PartialEq)]
pub struct Project {
    pub id: Id,
    pub name: String,
    pub description: String,
    /// None at the top level.
    pub folder: Option<Id>,
    /// Milliseconds since 1970.
    pub created_at: i64,
    pub updated_at: i64,
}

impl Project {
    const COLUMNS: &str = "id, name, description, folder_id, created_at, updated_at";

    fn read(row: &Row) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            folder: row.get(3)?,
            created_at: row.get(4)?,
            updated_at: row.get(5)?,
        })
    }
}

impl Library {
    /// All folders, by name.
    pub fn folders(&self) -> Result<Vec<Folder>> {
        let mut query = self.db.prepare_cached(
            "SELECT id, name, parent_id FROM folders ORDER BY name COLLATE NOCASE, id",
        )?;
        let read = |r: &Row| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                parent: r.get(2)?,
            })
        };
        Ok(query
            .query_map([], read)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn create_folder(&mut self, name: &str, parent: Option<&str>) -> Result<Id> {
        let (id, name) = (new_id(), checked_name(name)?);
        let tx = self.begin()?;
        check_folder(&tx, parent)?;
        tx.execute(
            "INSERT INTO folders (id, name, parent_id) VALUES (?, ?, ?)",
            params![id, name, parent],
        )?;
        tx.commit()?;
        Ok(id)
    }

    pub fn rename_folder(&mut self, id: &str, name: &str) -> Result<()> {
        let changed = self.db.execute(
            "UPDATE folders SET name = ? WHERE id = ?",
            params![checked_name(name)?, id],
        )?;
        found(changed, Error::FolderNotFound)
    }

    pub fn move_folder(&mut self, id: &str, parent: Option<&str>) -> Result<()> {
        let tx = self.begin()?;
        check_folder(&tx, parent)?;
        let inside_itself: bool = tx.query_row(
            "WITH RECURSIVE above (id) AS (
               SELECT ?1 UNION SELECT parent_id FROM folders JOIN above USING (id)
             ) SELECT EXISTS (SELECT 1 FROM above WHERE id = ?2)",
            params![parent, id],
            |r| r.get(0),
        )?;
        if inside_itself {
            return Err(Error::FolderInsideItself);
        }
        let changed = tx.execute(
            "UPDATE folders SET parent_id = ? WHERE id = ?",
            params![parent, id],
        )?;
        found(changed, Error::FolderNotFound)?;
        Ok(tx.commit()?)
    }

    /// Deletes a folder and moves what it held to the top level.
    pub fn delete_folder(&mut self, id: &str) -> Result<()> {
        found(
            self.db.execute("DELETE FROM folders WHERE id = ?", [id])?,
            Error::FolderNotFound,
        )
    }

    /// All projects, most recently changed first.
    pub fn projects(&self) -> Result<Vec<Project>> {
        let sql = format!(
            "SELECT {} FROM projects ORDER BY updated_at DESC, rowid DESC",
            Project::COLUMNS
        );
        let mut query = self.db.prepare_cached(&sql)?;
        Ok(query
            .query_map([], Project::read)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn project(&self, id: &str) -> Result<Project> {
        let sql = format!("SELECT {} FROM projects WHERE id = ?", Project::COLUMNS);
        self.db
            .query_row(&sql, [id], Project::read)
            .optional()?
            .ok_or(Error::ProjectNotFound)
    }

    pub fn create_project(
        &mut self,
        name: &str,
        folder: Option<&str>,
        timeline: &Timeline,
    ) -> Result<Id> {
        let name = checked_name(name)?;
        let tx = self.begin()?;
        check_folder(&tx, folder)?;
        let id = insert_project(&tx, name, "", folder)?;
        history::write(&tx, &id, 0, "", None, timeline)?;
        tx.commit()?;
        Ok(id)
    }

    pub fn rename_project(&mut self, id: &str, name: &str) -> Result<()> {
        let name = checked_name(name)?;
        let sql = "UPDATE projects SET name = ?, updated_at = ? WHERE id = ?";
        found(
            self.db.execute(sql, params![name, now(), id])?,
            Error::ProjectNotFound,
        )
    }

    pub fn describe_project(&mut self, id: &str, description: &str) -> Result<()> {
        let sql = "UPDATE projects SET description = ?, updated_at = ? WHERE id = ?";
        found(
            self.db.execute(sql, params![description, now(), id])?,
            Error::ProjectNotFound,
        )
    }

    /// Moves a project to a folder, or to the top level.
    pub fn move_project(&mut self, id: &str, folder: Option<&str>) -> Result<()> {
        let tx = self.begin()?;
        check_folder(&tx, folder)?;
        let changed = tx.execute(
            "UPDATE projects SET folder_id = ? WHERE id = ?",
            params![folder, id],
        )?;
        found(changed, Error::ProjectNotFound)?;
        Ok(tx.commit()?)
    }

    /// Copies a project as it is now, without its undo history. Media is shared,
    /// so this takes no extra space.
    pub fn clone_project(&mut self, id: &str, name: Option<&str>) -> Result<Id> {
        let source = self.project(id)?;
        let name = match name {
            Some(name) => checked_name(name)?.to_string(),
            None => format!("{} (Copy)", source.name),
        };
        let tx = self.begin()?;
        let copy = insert_project(&tx, &name, &source.description, source.folder.as_deref())?;
        history::write(&tx, &copy, 0, "", None, &history::read(&tx, id)?)?;
        tx.execute(
            "INSERT INTO media (project_id, id, hash, kind, name, description, tags, favorite, duration,
               width, height, origin, workflow, created_at)
             SELECT ?, id, hash, kind, name, description, tags, favorite, duration,
               width, height, origin, workflow, created_at
             FROM media WHERE project_id = ? ORDER BY rowid",
            [&copy, id],
        )?;
        tx.execute(
            "INSERT INTO project_guides (project_id, guide_id)
             SELECT ?, guide_id FROM project_guides WHERE project_id = ?",
            [&copy, id],
        )?;
        tx.execute(
            "INSERT INTO chat_entries (project_id, number, entry)
             SELECT ?, number, entry FROM chat_entries WHERE project_id = ?",
            [&copy, id],
        )?;
        tx.execute(
            "INSERT INTO chats (project_id, state) SELECT ?, state FROM chats WHERE project_id = ?",
            [&copy, id],
        )?;
        tx.commit()?;
        Ok(copy)
    }

    /// Deletes a project for good. Follow with [`Library::remove_unused_files`] to
    /// free the space its media took.
    pub fn delete_project(&mut self, id: &str) -> Result<()> {
        found(
            self.db.execute("DELETE FROM projects WHERE id = ?", [id])?,
            Error::ProjectNotFound,
        )
    }
}

fn insert_project(
    tx: &Transaction,
    name: &str,
    description: &str,
    folder: Option<&str>,
) -> Result<Id> {
    let (id, now) = (new_id(), now());
    tx.execute(
        "INSERT INTO projects (id, name, description, folder_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)",
        params![id, name, description, folder, now, now],
    )?;
    Ok(id)
}

pub(crate) fn checked_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() {
        Err(Error::EmptyName)
    } else {
        Ok(name)
    }
}

fn check_folder(tx: &Transaction, id: Option<&str>) -> Result<()> {
    let Some(id) = id else { return Ok(()) };
    let exists = tx
        .prepare_cached("SELECT 1 FROM folders WHERE id = ?")?
        .exists([id])?;
    if exists {
        Ok(())
    } else {
        Err(Error::FolderNotFound)
    }
}
