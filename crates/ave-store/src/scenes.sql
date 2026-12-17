-- What can be seen in media files. It goes away together with the file.
CREATE TABLE scenes (
  hash   TEXT PRIMARY KEY REFERENCES files (hash) ON DELETE CASCADE,
  -- A JSON array.
  scenes TEXT NOT NULL
) STRICT;
