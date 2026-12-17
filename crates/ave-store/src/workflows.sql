-- ComfyUI workflows, with what can be set in them.
CREATE TABLE workflows (
  id       TEXT PRIMARY KEY,
  -- JSON. What is in it is up to the app.
  workflow TEXT NOT NULL
) STRICT;
