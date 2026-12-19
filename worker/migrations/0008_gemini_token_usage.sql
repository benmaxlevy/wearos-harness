ALTER TABLE capture_state ADD COLUMN prompt_tokens INTEGER;
ALTER TABLE conversation_turns ADD COLUMN prompt_tokens INTEGER;
