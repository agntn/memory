CREATE TABLE IF NOT EXISTS agntn_memory_entries (
  namespace TEXT NOT NULL,
  profile TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  generation TEXT NOT NULL,
  PRIMARY KEY (namespace, profile, id)
);
