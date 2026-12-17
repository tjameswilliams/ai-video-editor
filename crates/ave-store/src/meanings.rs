//! What texts mean to models, kept so that each text is only asked about once.

use rusqlite::{OptionalExtension, params};

use crate::{Library, Result, now};

const DAY: i64 = 24 * 60 * 60 * 1000;
/// Days that one is kept without being needed.
const KEPT: i64 = 90;

impl Library {
    /// What is known about some texts. A model is the name that was given to
    /// [`Library::save_meanings`].
    pub fn meanings(&mut self, model: &str, texts: &[String]) -> Result<Vec<Option<Vec<f32>>>> {
        let today = now() / DAY;
        let change = self.db.transaction()?;
        let mut found = Vec::with_capacity(texts.len());
        {
            let sql = "SELECT direction, used FROM meanings WHERE model = ?1 AND text = ?2";
            let mut read = change.prepare_cached(sql)?;
            let sql = "UPDATE meanings SET used = ?3 WHERE model = ?1 AND text = ?2";
            let mut mark = change.prepare_cached(sql)?;
            for text in texts {
                let hash = blake3::hash(text.as_bytes());
                let key = hash.as_bytes().as_slice();
                let row = |row: &rusqlite::Row| Ok((row.get::<_, Vec<u8>>(0)?, row.get(1)?));
                let row: Option<(Vec<u8>, i64)> =
                    read.query_row(params![model, key], row).optional()?;
                found.push(match row {
                    Some((bytes, used)) => {
                        if used != today {
                            mark.execute(params![model, key, today])?;
                        }
                        let (numbers, _) = bytes.as_chunks::<4>();
                        Some(numbers.iter().map(|n| f32::from_le_bytes(*n)).collect())
                    }
                    None => None,
                });
            }
        }
        change.commit()?;
        Ok(found)
    }

    pub fn save_meanings(&mut self, model: &str, all: &[(String, Vec<f32>)]) -> Result<()> {
        let today = now() / DAY;
        let change = self.db.transaction()?;
        {
            let sql = "INSERT OR REPLACE INTO meanings (model, text, direction, used)
                       VALUES (?1, ?2, ?3, ?4)";
            let mut save = change.prepare_cached(sql)?;
            for (text, direction) in all {
                let hash = blake3::hash(text.as_bytes());
                let bytes: Vec<u8> = direction.iter().flat_map(|n| n.to_le_bytes()).collect();
                save.execute(params![model, hash.as_bytes().as_slice(), bytes, today])?;
            }
        }
        Ok(change.commit()?)
    }

    /// Drops those that were not needed for long. They can be asked for again.
    pub(crate) fn drop_old_meanings(&self) -> Result<()> {
        let oldest = now() / DAY - KEPT;
        self.db
            .execute("DELETE FROM meanings WHERE used < ?1", [oldest])?;
        Ok(())
    }
}
