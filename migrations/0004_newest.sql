CREATE INDEX IF NOT EXISTS agntn_memory_newest ON agntn_memory_entries (namespace, profile, created_at DESC, id DESC);
