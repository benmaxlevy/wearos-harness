ALTER TABLE capture_state ADD COLUMN stop_requested_at TEXT;
ALTER TABLE capture_state ADD COLUMN previous_client_capture_id TEXT;
ALTER TABLE capture_state ADD COLUMN stopped_transcript TEXT;
ALTER TABLE capture_state ADD COLUMN search_source_count INTEGER;
