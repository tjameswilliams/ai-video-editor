-- What is said in media files. It goes away together with the file.
CREATE TABLE transcripts (
  hash       TEXT PRIMARY KEY REFERENCES files (hash) ON DELETE CASCADE,
  -- JSON.
  transcript TEXT NOT NULL
) STRICT;
