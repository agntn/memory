CREATE INDEX IF NOT EXISTS agntn_memory_session_type ON agntn_memory_entries (namespace, profile, session_id, type, created_at DESC, id DESC);
