CREATE TABLE memory_notification_targets (
  event_id TEXT NOT NULL REFERENCES memory_notification_events(event_id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','invalid','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(event_id,generation)
);
CREATE INDEX memory_notification_targets_due ON memory_notification_targets(event_id,status,next_attempt_at);
