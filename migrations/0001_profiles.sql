CREATE TABLE IF NOT EXISTS agntn_memory_profiles (
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, name)
);
