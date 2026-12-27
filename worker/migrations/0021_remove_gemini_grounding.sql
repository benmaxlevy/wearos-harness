-- Drain active captures and retire outstanding requests before deployment.
-- Without live history, retain a permanent receipt for each guarded ID.
-- Keep only action summaries, never the old answer or arbitrary block data.
UPDATE capture_state
SET response_json = json_object(
      'error', 'capture_retired', 'display_summary', 'Capture retired', 'capture_id', capture_id,
      'actions', json(CASE
        WHEN CASE WHEN json_valid(search_block_json) THEN json_type(search_block_json, '$.actions') = 'array' ELSE 0 END
          THEN json_extract(search_block_json, '$.actions')
        WHEN CASE WHEN json_valid(response_json) THEN json_type(response_json, '$.actions') = 'array' ELSE 0 END
          THEN json_extract(response_json, '$.actions')
        ELSE '[]' END),
      'mcp_actions', json(CASE
        WHEN CASE WHEN json_valid(search_block_json) THEN json_type(search_block_json, '$.mcp_actions') = 'array' ELSE 0 END
          THEN json_extract(search_block_json, '$.mcp_actions')
        WHEN CASE WHEN json_valid(response_json) THEN json_type(response_json, '$.mcp_actions') = 'array' ELSE 0 END
          THEN json_extract(response_json, '$.mcp_actions')
        ELSE '[]' END)
    ),
    stopped_transcript = NULL,
    extraction_transcript = NULL,
    response_status = 409,
    in_flight_until = NULL,
    lease_token = NULL,
    expires_at = '9999-12-31T23:59:59.999Z'
WHERE (search_nonreplayable = 1 OR search_block_json IS NOT NULL)
  -- An unfinished Stop needs its ordinary recovery path, including journals.
  AND NOT (stop_requested_at IS NOT NULL AND response_json IS NULL AND search_block_json IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM conversation_turns t JOIN conversations c
      ON c.user_id = t.user_id AND c.conversation_id = t.conversation_id
    WHERE t.user_id = capture_state.user_id
      AND t.client_capture_id = capture_state.client_capture_id
      AND c.deleted_at IS NULL
      AND CASE WHEN json_valid(t.response_json) THEN
        CASE WHEN json_type(t.response_json) = 'object' THEN EXISTS(SELECT 1 FROM json_each(t.response_json)) ELSE 0 END
        ELSE 0 END
  );

-- A guarded Stop must still win even if its original lease and TTL have
-- expired. Reconciliation reads invocation and mutation records directly.
UPDATE capture_state SET expires_at = '9999-12-31T23:59:59.999Z',
    lease_token = NULL, in_flight_until = NULL
WHERE search_nonreplayable = 1 AND stop_requested_at IS NOT NULL
  AND response_json IS NULL AND search_block_json IS NULL;

-- Invalid saved blobs must never cause a retry or leak an unparseable payload.
UPDATE capture_state
SET response_json = json_object('error', 'capture_retired', 'display_summary', 'Capture retired', 'capture_id', capture_id),
    response_status = 409, in_flight_until = NULL, lease_token = NULL,
    expires_at = '9999-12-31T23:59:59.999Z'
WHERE response_json IS NOT NULL AND NOT CASE WHEN json_valid(response_json) THEN
  CASE WHEN json_type(response_json) = 'object' THEN EXISTS(SELECT 1 FROM json_each(response_json)) ELSE 0 END ELSE 0 END;
UPDATE conversation_turns
SET response_json = COALESCE(
  (SELECT s.response_json FROM capture_state s
   WHERE s.user_id = conversation_turns.user_id AND s.client_capture_id = conversation_turns.client_capture_id
     AND CASE WHEN json_valid(s.response_json) THEN
       CASE WHEN json_type(s.response_json) = 'object' THEN EXISTS(SELECT 1 FROM json_each(s.response_json)) ELSE 0 END
       ELSE 0 END),
  json_object('error', 'capture_retired', 'display_summary', 'Capture retired')
)
WHERE response_json IS NOT NULL AND NOT CASE WHEN json_valid(response_json) THEN
  CASE WHEN json_type(response_json) = 'object' THEN EXISTS(SELECT 1 FROM json_each(response_json)) ELSE 0 END ELSE 0 END;

UPDATE capture_state
SET response_json = json_remove(response_json, '$.search_used', '$.search_source_count', '$.search_suggestions_html')
WHERE json_valid(response_json) AND json_type(response_json) = 'object';
UPDATE conversation_turns
SET response_json = json_remove(response_json, '$.search_used', '$.search_source_count', '$.search_suggestions_html')
WHERE json_valid(response_json) AND json_type(response_json) = 'object';

ALTER TABLE capture_state DROP COLUMN search_nonreplayable;
ALTER TABLE capture_state DROP COLUMN search_block_json;
ALTER TABLE capture_state DROP COLUMN search_source_count;
ALTER TABLE conversation_turns DROP COLUMN search_used;
ALTER TABLE conversation_turns DROP COLUMN search_source_count;
