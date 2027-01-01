CREATE INDEX IF NOT EXISTS agntn_memory_type ON agntn_memory_entries (namespace, profile, type, created_at DESC, id DESC);
