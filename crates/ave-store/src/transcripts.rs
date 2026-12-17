//! What is said in media files. All projects that use a file share this, and it
//! is not part of what can be undone.

use ave_core::transcript::{Transcript, Transcripts};
use rusqlite::{OptionalExtension, params};

use crate::media::hash_of;
use crate::{Error, Library, Result};

impl Library {
    pub fn transcript(&self, file: &str) -> Result<Option<Transcript>> {
        let sql = "SELECT transcript FROM transcripts WHERE hash = ?1";
        let mut query = self.db.prepare_cached(sql)?;
        let found = query.query_row([hash_of(file)], |row| row.get::<_, String>(0));
        // One that a newer version saved differently can be made again.
        Ok(found
            .optional()?
            .and_then(|t| serde_json::from_str(&t).ok()))
    }

    /// The transcripts of those files that have one.
    pub fn transcripts<'a>(&self, files: impl IntoIterator<Item = &'a str>) -> Result<Transcripts> {
        let mut all = Transcripts::new();
        for file in files {
            if !all.contains_key(file)
                && let Some(transcript) = self.transcript(file)?
            {
                all.insert(file.into(), transcript);
            }
        }
        Ok(all)
    }

    /// Replaces the one that the file had.
    pub fn save_transcript(&mut self, file: &str, transcript: &Transcript) -> Result<()> {
        let transcript = serde_json::to_string(transcript).map_err(|_| Error::Unsavable)?;
        let sql = "INSERT INTO transcripts (hash, transcript) VALUES (?1, ?2)
                   ON CONFLICT (hash) DO UPDATE SET transcript = ?2";
        self.db.execute(sql, params![hash_of(file), transcript])?;
        self.transcript_changes += 1;
        Ok(())
    }

    /// Goes up with every transcript that is saved, to know when to read them
    /// again.
    pub fn transcript_changes(&self) -> u64 {
        self.transcript_changes
    }
}
