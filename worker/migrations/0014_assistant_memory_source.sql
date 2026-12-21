-- Additive provenance column. Existing rows remain NULL rather than being backfilled as manual.
ALTER TABLE assistant_memories ADD COLUMN source TEXT CHECK (source IN ('manual', 'import', 'explicit', 'auto'));
