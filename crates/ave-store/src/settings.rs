//! Choices that hold for the whole library.

use rusqlite::OptionalExtension;
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::{Error, Library, Result};

impl Library {
    /// A saved setting. `None` if there is none, or if it cannot be understood.
    pub fn setting<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        let sql = "SELECT value FROM settings WHERE name = ?1";
        let value = self.db.query_row(sql, [name], |row| row.get(0));
        let value: Option<String> = value.optional()?;
        Ok(value.and_then(|v| serde_json::from_str(&v).ok()))
    }

    pub fn set_setting(&mut self, name: &str, value: &impl Serialize) -> Result<()> {
        let value = serde_json::to_string(value).map_err(|_| Error::Unsavable)?;
        let sql = "INSERT OR REPLACE INTO settings (name, value) VALUES (?1, ?2)";
        self.db.execute(sql, [name, &value])?;
        Ok(())
    }
}
