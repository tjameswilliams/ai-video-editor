//! The chat with the AI that each project has. What is in it is up to the app.

use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::{Error, Library, Result};

impl Library {
    /// Everything in a project's chat, the oldest first.
    pub fn chat<T: DeserializeOwned>(&self, project: &str) -> Result<Vec<T>> {
        let sql = "SELECT entry FROM chat_entries WHERE project_id = ?1 ORDER BY number";
        let mut entries = self.db.prepare(sql)?;
        let entries = entries.query_map([project], |row| row.get::<_, String>(0))?;
        entries
            .map(|entry| serde_json::from_str(&entry?).map_err(|_| Error::UnreadableChat))
            .collect()
    }

    /// Adds an entry, or replaces the one with the same number.
    pub fn save_chat_entry(
        &mut self,
        project: &str,
        number: usize,
        entry: &impl Serialize,
    ) -> Result<()> {
        let entry = serde_json::to_string(entry).map_err(|_| Error::Unsavable)?;
        let sql = "INSERT OR REPLACE INTO chat_entries (project_id, number, entry)
                   SELECT id, ?2, ?3 FROM projects WHERE id = ?1";
        let saved = self
            .db
            .execute(sql, params![project, number as i64, entry])?;
        crate::found(saved, Error::ProjectNotFound)
    }

    /// Forgets what was said, but not the state.
    pub fn clear_chat(&mut self, project: &str) -> Result<()> {
        let sql = "DELETE FROM chat_entries WHERE project_id = ?1";
        self.db.execute(sql, [project])?;
        Ok(())
    }

    /// What else was saved about a chat. `None` if there is none, or if it
    /// cannot be understood.
    pub fn chat_state<T: DeserializeOwned>(&self, project: &str) -> Result<Option<T>> {
        let sql = "SELECT state FROM chats WHERE project_id = ?1";
        let state = self.db.query_row(sql, [project], |row| row.get(0));
        let state: Option<String> = state.optional()?;
        Ok(state.and_then(|s| serde_json::from_str(&s).ok()))
    }

    pub fn set_chat_state(&mut self, project: &str, state: &impl Serialize) -> Result<()> {
        let state = serde_json::to_string(state).map_err(|_| Error::Unsavable)?;
        let sql = "INSERT OR REPLACE INTO chats (project_id, state)
                   SELECT id, ?2 FROM projects WHERE id = ?1";
        let saved = self.db.execute(sql, [project, &state])?;
        crate::found(saved, Error::ProjectNotFound)
    }
}
