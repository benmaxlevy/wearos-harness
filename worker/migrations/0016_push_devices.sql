CREATE TABLE push_devices (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  generation TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_push_devices_updated_at ON push_devices(updated_at);
CREATE INDEX idx_push_devices_user_id ON push_devices(user_id);
CREATE TRIGGER push_device_revoke AFTER UPDATE OF revoked_at ON devices
WHEN NEW.revoked_at IS NOT NULL
BEGIN
  DELETE FROM push_devices WHERE device_id = NEW.id;
END;
