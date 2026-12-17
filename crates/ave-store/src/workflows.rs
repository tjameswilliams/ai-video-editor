//! Workflows that generate media. What is in them is up to the app.

use rusqlite::params;
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::{Error, Library, Result};

impl Library {
    /// All workflows, the oldest first. Those that this version of the app
    /// cannot understand are left out.
    pub fn workflows<T: DeserializeOwned>(&self) -> Result<Vec<T>> {
        let sql = "SELECT workflow FROM workflows ORDER BY rowid";
        let mut all = self.db.prepare(sql)?;
        let all = all.query_map([], |row| row.get::<_, String>(0))?;
        let all = all.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(all
            .iter()
            .filter_map(|w| serde_json::from_str(w).ok())
            .collect())
    }

    /// Adds a workflow, or replaces the one with the same id.
    pub fn save_workflow(&mut self, id: &str, workflow: &impl Serialize) -> Result<()> {
        let workflow = serde_json::to_string(workflow).map_err(|_| Error::Unsavable)?;
        let sql = "INSERT INTO workflows (id, workflow) VALUES (?1, ?2)
                   ON CONFLICT (id) DO UPDATE SET workflow = ?2";
        self.db.execute(sql, params![id, workflow])?;
        Ok(())
    }

    /// Media that was made with it stays as it is.
    pub fn delete_workflow(&mut self, id: &str) -> Result<()> {
        let sql = "DELETE FROM workflows WHERE id = ?1";
        self.db.execute(sql, [id])?;
        Ok(())
    }
}
