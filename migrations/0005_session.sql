CREATE INDEX IF NOT EXISTS agntn_memory_session ON agntn_memory_entries (namespace, profile, session_id, created_at DESC, id DESC);
