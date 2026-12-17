//! What can be seen in media files. All projects that use a file share this,
//! and it is not part of what can be undone.

use ave_core::scenes::{Scene, Scenes};
use rusqlite::{Connection, OptionalExtension, params};

use crate::media::hash_of;
use crate::{Error, Library, Result};

impl Library {
    /// The scenes of those files whose scenes were found.
    pub fn scenes<'a>(&self, files: impl IntoIterator<Item = &'a str>) -> Result<Scenes> {
        let mut all = Scenes::new();
        for file in files {
            if !all.contains_key(file)
                && let Some(scenes) = read(&self.db, file)?
            {
                all.insert(file.into(), scenes);
            }
        }
        Ok(all)
    }

    /// Replaces those that the file had.
    pub fn save_scenes(&mut self, file: &str, scenes: &[Scene]) -> Result<()> {
        write(&self.db, file, scenes)?;
        self.scene_changes += 1;
        Ok(())
    }

    /// Keeps what can be seen in one scene, which is known by where it starts.
    /// Others of the file may have been described in the meantime. Does nothing
    /// if the file was divided differently since.
    pub fn describe_scene(&mut self, file: &str, described: &Scene) -> Result<()> {
        let change = self.begin()?;
        if let Some(mut scenes) = read(&change, file)?
            && let Some(scene) = scenes
                .iter_mut()
                .find(|s| (s.start, s.end) == (described.start, described.end))
        {
            scene.clone_from(described);
            write(&change, file, &scenes)?;
        }
        change.commit()?;
        self.scene_changes += 1;
        Ok(())
    }

    /// Goes up with every change to scenes, to know when to read them again.
    pub fn scene_changes(&self) -> u64 {
        self.scene_changes
    }
}

fn read(db: &Connection, file: &str) -> Result<Option<Vec<Scene>>> {
    let mut query = db.prepare_cached("SELECT scenes FROM scenes WHERE hash = ?1")?;
    let found = query.query_row([hash_of(file)], |row| row.get::<_, String>(0));
    // Those that a newer version saved differently can be found again.
    Ok(found
        .optional()?
        .and_then(|s| serde_json::from_str(&s).ok()))
}

fn write(db: &Connection, file: &str, scenes: &[Scene]) -> Result<()> {
    let scenes = serde_json::to_string(scenes).map_err(|_| Error::Unsavable)?;
    let sql = "INSERT INTO scenes (hash, scenes) VALUES (?1, ?2)
               ON CONFLICT (hash) DO UPDATE SET scenes = ?2";
    db.execute(sql, params![hash_of(file), scenes])?;
    Ok(())
}
