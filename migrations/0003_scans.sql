CREATE TABLE IF NOT EXISTS agntn_memory_scans (
  namespace TEXT NOT NULL,
  profile TEXT NOT NULL,
  revision TEXT NOT NULL,
  generation TEXT,
  cursor TEXT,
  PRIMARY KEY (namespace, profile)
);
