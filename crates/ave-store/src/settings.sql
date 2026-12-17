-- What people chose for the whole library, such as the AI models. Never keys or
-- passwords: libraries are copied and shared.
CREATE TABLE settings (
  name  TEXT PRIMARY KEY,
  -- JSON.
  value TEXT NOT NULL
) STRICT;
