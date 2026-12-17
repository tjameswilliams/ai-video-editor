-- What was said to and by the AI in each project, in order.
CREATE TABLE chat_entries (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  number     INTEGER NOT NULL,
  -- JSON, with its pictures.
  entry      TEXT NOT NULL,
  PRIMARY KEY (project_id, number)
) STRICT;

-- The rest of a chat, such as its plan and which tools are off.
CREATE TABLE chats (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  -- JSON.
  state      TEXT NOT NULL
) STRICT;
