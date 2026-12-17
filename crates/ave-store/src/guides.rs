//! Style guides, with their pictures and graphics.

use ave_core::model::{Id, Overlay, new_id};
use rusqlite::{OptionalExtension, Row, Transaction, params};

use crate::media::{self, MediaItem};
use crate::projects::checked_name;
use crate::{Error, Incoming, Library, Result, found, now};

#[derive(Debug, Clone, PartialEq)]
pub struct Guide {
    pub id: Id,
    pub name: String,
    pub description: String,
    /// Markdown.
    pub text: String,
    /// How many projects follow it.
    pub projects: u32,
    /// Milliseconds since 1970.
    pub updated_at: i64,
}

/// A logo or another picture of a brand.
#[derive(Debug, Clone, PartialEq)]
pub struct BrandFile {
    pub id: Id,
    pub guide: Id,
    /// The file in the media folder.
    pub file: String,
    pub name: String,
    /// What it is for, such as `primary-logo`.
    pub role: String,
    pub label: String,
    pub size: Option<(u32, u32)>,
}

/// A graphic to use again.
#[derive(Debug, Clone, PartialEq)]
pub struct BrandGraphic {
    pub id: Id,
    pub guide: Id,
    pub name: String,
    pub description: String,
    /// As it was on the timeline.
    pub graphic: Overlay,
}

/// What to record about a picture that is added to a guide.
#[derive(Debug, Clone, Default)]
pub struct NewBrandFile {
    pub name: String,
    pub role: String,
    pub label: String,
    pub size: Option<(u32, u32)>,
}

const SELECT: &str = "SELECT g.id, g.name, g.description, g.text, g.updated_at,
    (SELECT count(*) FROM project_guides p WHERE p.guide_id = g.id) FROM guides g";
const BY_NAME: &str = "ORDER BY g.name COLLATE NOCASE, g.id";
const SELECT_FILES: &str = "SELECT b.id, b.guide_id, f.hash || '.' || f.extension, b.name, b.role,
    b.label, b.width, b.height FROM brand_files b JOIN files f USING (hash)";
const SELECT_GRAPHICS: &str = "SELECT id, guide_id, name, description, graphic FROM brand_graphics";

fn read(r: &Row) -> rusqlite::Result<Guide> {
    Ok(Guide {
        id: r.get(0)?,
        name: r.get(1)?,
        description: r.get(2)?,
        text: r.get(3)?,
        updated_at: r.get(4)?,
        projects: r.get(5)?,
    })
}

fn read_file(r: &Row) -> rusqlite::Result<BrandFile> {
    let (width, height): (Option<u32>, Option<u32>) = (r.get(6)?, r.get(7)?);
    Ok(BrandFile {
        id: r.get(0)?,
        guide: r.get(1)?,
        file: r.get(2)?,
        name: r.get(3)?,
        role: r.get(4)?,
        label: r.get(5)?,
        size: width.zip(height),
    })
}

/// Nothing for a graphic that this version of the app cannot understand.
fn read_graphic(r: &Row) -> rusqlite::Result<Option<BrandGraphic>> {
    let Ok(graphic) = serde_json::from_str(&r.get::<_, String>(4)?) else {
        return Ok(None);
    };
    Ok(Some(BrandGraphic {
        id: r.get(0)?,
        guide: r.get(1)?,
        name: r.get(2)?,
        description: r.get(3)?,
        graphic,
    }))
}

/// Notes that something in a guide changed.
fn touch(tx: &Transaction, guide: &str) -> Result<()> {
    let sql = "UPDATE guides SET updated_at = ? WHERE id = ?";
    found(
        tx.execute(sql, params![now(), guide])?,
        Error::GuideNotFound,
    )
}

impl Library {
    /// All style guides, by name.
    pub fn guides(&self) -> Result<Vec<Guide>> {
        let mut query = self.db.prepare_cached(&format!("{SELECT} {BY_NAME}"))?;
        Ok(query
            .query_map([], read)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn guide(&self, id: &str) -> Result<Guide> {
        let mut query = self
            .db
            .prepare_cached(&format!("{SELECT} WHERE g.id = ?"))?;
        let guide = query.query_row([id], read).optional()?;
        guide.ok_or(Error::GuideNotFound)
    }

    /// The style guides that a project follows, by name.
    pub fn project_guides(&self, project: &str) -> Result<Vec<Guide>> {
        let mut query = self.db.prepare_cached(&format!(
            "{SELECT} JOIN project_guides p ON p.guide_id = g.id WHERE p.project_id = ? {BY_NAME}"
        ))?;
        Ok(query
            .query_map([project], read)?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Has a project follow a guide, or no longer.
    pub fn follow_guide(&mut self, project: &str, guide: &str, follows: bool) -> Result<()> {
        self.project(project)?;
        self.guide(guide)?;
        let sql = match follows {
            true => {
                "INSERT INTO project_guides (project_id, guide_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
            }
            false => "DELETE FROM project_guides WHERE project_id = ? AND guide_id = ?",
        };
        self.db.execute(sql, [project, guide])?;
        Ok(())
    }

    pub fn create_guide(&mut self, name: &str) -> Result<Id> {
        let id = new_id();
        self.db.execute(
            "INSERT INTO guides (id, name, updated_at) VALUES (?, ?, ?)",
            params![id, checked_name(name)?, now()],
        )?;
        Ok(id)
    }

    /// Saves the name, the description and the text of a guide.
    pub fn change_guide(
        &mut self,
        id: &str,
        name: &str,
        description: &str,
        text: &str,
    ) -> Result<()> {
        let changed = self.db.execute(
            "UPDATE guides SET name = ?, description = ?, text = ?, updated_at = ? WHERE id = ?",
            params![checked_name(name)?, description.trim(), text, now(), id],
        )?;
        found(changed, Error::GuideNotFound)
    }

    /// Deletes a guide for good. What projects took from it stays with them.
    pub fn delete_guide(&mut self, id: &str) -> Result<()> {
        let sql = "DELETE FROM guides WHERE id = ?";
        found(self.db.execute(sql, [id])?, Error::GuideNotFound)
    }

    /// The pictures of a guide, in the order they were added.
    pub fn brand_files(&self, guide: &str) -> Result<Vec<BrandFile>> {
        let sql = format!("{SELECT_FILES} WHERE b.guide_id = ? ORDER BY b.rowid");
        let mut query = self.db.prepare_cached(&sql)?;
        Ok(query
            .query_map([guide], read_file)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn brand_file(&self, id: &str) -> Result<BrandFile> {
        let sql = format!("{SELECT_FILES} WHERE b.id = ?");
        let file = self.db.query_row(&sql, [id], read_file).optional()?;
        file.ok_or(Error::MediaNotFound)
    }

    /// Adds a copied file to a guide.
    pub fn add_brand_file(
        &mut self,
        guide: &str,
        incoming: Incoming,
        new: &NewBrandFile,
    ) -> Result<BrandFile> {
        self.guide(guide)?;
        let (hash, extension, bytes) = self.store(&incoming)?;
        let tx = self.begin()?;
        media::record(&tx, &hash, &extension, bytes)?;
        let id = insert_file(&tx, guide, &hash, new)?;
        tx.commit()?;
        self.brand_file(&id)
    }

    /// Adds a picture from a project's media to a guide.
    pub fn add_brand_media(
        &mut self,
        guide: &str,
        item: &MediaItem,
        role: &str,
        label: &str,
    ) -> Result<BrandFile> {
        self.guide(guide)?;
        let new = NewBrandFile {
            name: item.details.name.clone(),
            role: role.into(),
            label: label.into(),
            size: item.size.width.zip(item.size.height),
        };
        let hash = item.file.split('.').next().unwrap_or_default();
        let tx = self.begin()?;
        let id = insert_file(&tx, guide, hash, &new)?;
        tx.commit()?;
        self.brand_file(&id)
    }

    /// Changes what a picture is for.
    pub fn change_brand_file(&mut self, id: &str, role: &str, label: &str) -> Result<()> {
        let guide = self.brand_file(id)?.guide;
        let tx = self.begin()?;
        tx.execute(
            "UPDATE brand_files SET role = ?, label = ? WHERE id = ?",
            [role.trim(), label.trim(), id],
        )?;
        touch(&tx, &guide)?;
        Ok(tx.commit()?)
    }

    pub fn remove_brand_file(&mut self, id: &str) -> Result<()> {
        let guide = self.brand_file(id)?.guide;
        let tx = self.begin()?;
        tx.execute("DELETE FROM brand_files WHERE id = ?", [id])?;
        touch(&tx, &guide)?;
        Ok(tx.commit()?)
    }

    /// Puts a guide's picture in a project's media, unless it is there.
    pub fn use_brand_file(&mut self, id: &str, project: &str) -> Result<MediaItem> {
        self.project(project)?;
        let from = self.brand_file(id)?;
        if let Some(item) = self.media_for_file(project, &from.file)? {
            return Ok(item);
        }
        let new = new_id();
        self.db.execute(
            "INSERT INTO media (project_id, id, hash, kind, name, description, tags, favorite,
               width, height, origin, created_at)
             SELECT ?, ?, b.hash, 'image', b.name,
               b.role || iif(b.label = '', '', ', ' || b.label), '[]', 0,
               b.width, b.height, json_object('tool', 'style guide: ' || g.name), ?
             FROM brand_files b JOIN guides g ON g.id = b.guide_id WHERE b.id = ?",
            params![project, new, now(), id],
        )?;
        self.media_item(project, &new)
    }

    /// The graphics of a guide, by name.
    pub fn brand_graphics(&self, guide: &str) -> Result<Vec<BrandGraphic>> {
        let order = "ORDER BY name COLLATE NOCASE, id";
        let sql = format!("{SELECT_GRAPHICS} WHERE guide_id = ? {order}");
        let mut query = self.db.prepare_cached(&sql)?;
        let all = query.query_map([guide], read_graphic)?;
        let all: Vec<_> = all.collect::<rusqlite::Result<_>>()?;
        Ok(all.into_iter().flatten().collect())
    }

    /// Keeps a graphic in a guide. It takes the place of one with the same name.
    pub fn save_brand_graphic(
        &mut self,
        guide: &str,
        name: &str,
        description: &str,
        graphic: &Overlay,
    ) -> Result<Id> {
        let name = checked_name(name)?;
        let json = serde_json::to_string(graphic).map_err(|_| Error::Unsavable)?;
        if serde_json::from_str(&json).ok().as_ref() != Some(graphic) {
            return Err(Error::Unsavable);
        }
        let tx = self.begin()?;
        touch(&tx, guide)?;
        tx.execute(
            "DELETE FROM brand_graphics WHERE guide_id = ? AND name = ? COLLATE NOCASE",
            [guide, name],
        )?;
        let id = new_id();
        tx.execute(
            "INSERT INTO brand_graphics (id, guide_id, name, description, graphic)
             VALUES (?, ?, ?, ?, ?)",
            params![id, guide, name, description.trim(), json],
        )?;
        for hash in media::hashes_in(json.as_bytes()) {
            tx.execute(
                "INSERT INTO brand_graphic_files (graphic_id, hash) SELECT ?, hash FROM files WHERE hash = ?",
                [&id, hash],
            )?;
        }
        tx.commit()?;
        Ok(id)
    }

    /// Renames or describes a graphic. Nothing else of that guide can have the
    /// name.
    pub fn change_brand_graphic(&mut self, id: &str, name: &str, description: &str) -> Result<()> {
        let name = checked_name(name)?;
        let tx = self.begin()?;
        let changed = tx.execute(
            "UPDATE brand_graphics AS b SET name = ?1, description = ?2 WHERE id = ?3
               AND NOT EXISTS (SELECT 1 FROM brand_graphics o
                 WHERE o.guide_id = b.guide_id AND o.id <> b.id AND o.name = ?1 COLLATE NOCASE)",
            [name, description.trim(), id],
        )?;
        found(changed, Error::NameTaken)?;
        let sql = "SELECT guide_id FROM brand_graphics WHERE id = ?";
        let guide: Id = tx.query_row(sql, [id], |r| r.get(0))?;
        touch(&tx, &guide)?;
        Ok(tx.commit()?)
    }

    pub fn remove_brand_graphic(&mut self, id: &str) -> Result<()> {
        let sql = "SELECT guide_id FROM brand_graphics WHERE id = ?";
        let guide: Option<Id> = self.db.query_row(sql, [id], |r| r.get(0)).optional()?;
        let guide = guide.ok_or(Error::GraphicNotFound)?;
        let tx = self.begin()?;
        tx.execute("DELETE FROM brand_graphics WHERE id = ?", [id])?;
        touch(&tx, &guide)?;
        Ok(tx.commit()?)
    }
}

fn insert_file(tx: &Transaction, guide: &str, hash: &str, new: &NewBrandFile) -> Result<Id> {
    let id = new_id();
    let (width, height) = new.size.unzip();
    tx.execute(
        "INSERT INTO brand_files (id, guide_id, hash, name, role, label, width, height)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            guide,
            hash,
            checked_name(&new.name)?,
            new.role.trim(),
            new.label.trim(),
            width,
            height
        ],
    )?;
    touch(tx, guide)?;
    Ok(id)
}
