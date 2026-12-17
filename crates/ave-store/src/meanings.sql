-- What texts mean to a model, as that takes a service to find out.
CREATE TABLE meanings (
  model     TEXT NOT NULL,
  -- BLAKE3 of the text.
  text      BLOB NOT NULL,
  -- 32 bit floating point numbers, the lowest byte first.
  direction BLOB NOT NULL,
  -- Days since 1970. Those that nobody needed for long are dropped.
  used      INTEGER NOT NULL,
  PRIMARY KEY (model, text)
) STRICT, WITHOUT ROWID;
