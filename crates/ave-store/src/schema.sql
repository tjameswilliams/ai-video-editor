CREATE TABLE folders (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  -- Deleting a folder moves what it held to the top level.
  parent_id TEXT REFERENCES folders (id) ON DELETE SET NULL
) STRICT;
CREATE INDEX folders_parent ON folders (parent_id);

CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  folder_id   TEXT REFERENCES folders (id) ON DELETE SET NULL,
  -- The entry in versions being shown.
  version     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX projects_folder ON projects (folder_id);

-- Every undoable state of a project, numbered without gaps. Undo and redo only
-- change projects.version.
CREATE TABLE versions (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  number     INTEGER NOT NULL,
  -- The edit that led to this version. Empty for the first one.
  label      TEXT NOT NULL,
  edit_group TEXT,
  -- JSON compressed with zstd.
  timeline   BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, number)
) STRICT;

-- Media files, named by the hash of their contents so identical files are stored
-- once. References have no ON DELETE, so a file in use cannot be dropped.
CREATE TABLE files (
  hash      TEXT PRIMARY KEY,
  extension TEXT NOT NULL,
  size      INTEGER NOT NULL
) STRICT;

CREATE TABLE version_files (
  project_id TEXT NOT NULL,
  number     INTEGER NOT NULL,
  hash       TEXT NOT NULL REFERENCES files (hash),
  PRIMARY KEY (project_id, number, hash),
  FOREIGN KEY (project_id, number) REFERENCES versions (project_id, number) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX version_files_hash ON version_files (hash);

-- Ids are unique within a project, so a cloned project keeps them.
CREATE TABLE media (
  project_id  TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  hash        TEXT NOT NULL REFERENCES files (hash),
  kind        TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  tags        TEXT NOT NULL,
  favorite    INTEGER NOT NULL,
  duration    REAL,
  width       INTEGER,
  height      INTEGER,
  origin      TEXT NOT NULL,
  -- The exact workflow a generator ran. Large, so it is not read with the rest.
  workflow    TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, id)
) STRICT;
CREATE INDEX media_hash ON media (hash);
