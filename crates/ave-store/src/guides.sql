-- Style guides: how videos of a brand look and sound. They belong to the
-- library, and any number of projects can follow one.
CREATE TABLE guides (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  -- Markdown, for people and for AI models.
  text        TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE project_guides (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  guide_id   TEXT NOT NULL REFERENCES guides (id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, guide_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX project_guides_guide ON project_guides (guide_id);

-- Logos and other pictures of a brand.
CREATE TABLE brand_files (
  id       TEXT PRIMARY KEY,
  guide_id TEXT NOT NULL REFERENCES guides (id) ON DELETE CASCADE,
  hash     TEXT NOT NULL REFERENCES files (hash),
  name     TEXT NOT NULL,
  -- What it is for, such as primary-logo.
  role     TEXT NOT NULL,
  label    TEXT NOT NULL,
  width    INTEGER,
  height   INTEGER
) STRICT;
CREATE INDEX brand_files_guide ON brand_files (guide_id);
CREATE INDEX brand_files_hash ON brand_files (hash);

-- Graphics to use again in any project that follows the guide.
CREATE TABLE brand_graphics (
  id          TEXT PRIMARY KEY,
  guide_id    TEXT NOT NULL REFERENCES guides (id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  -- JSON, as in a timeline.
  graphic     TEXT NOT NULL
) STRICT;
CREATE INDEX brand_graphics_guide ON brand_graphics (guide_id);

CREATE TABLE brand_graphic_files (
  graphic_id TEXT NOT NULL REFERENCES brand_graphics (id) ON DELETE CASCADE,
  hash       TEXT NOT NULL REFERENCES files (hash),
  PRIMARY KEY (graphic_id, hash)
) STRICT, WITHOUT ROWID;
CREATE INDEX brand_graphic_files_hash ON brand_graphic_files (hash);
