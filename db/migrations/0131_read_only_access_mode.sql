-- O-142: READ_ONLY runs reads and refuses every write before a card opens.
-- Revert:
--   ALTER TABLE user_settings DROP CONSTRAINT IF EXISTS user_settings_ai_access_mode_chk;
--   ALTER TABLE user_settings ADD CONSTRAINT user_settings_ai_access_mode_chk
--     CHECK (ai_access_mode IN ('ALWAYS_ASK','AUTO','BYPASS'));

ALTER TABLE user_settings DROP CONSTRAINT IF EXISTS user_settings_ai_access_mode_chk;
ALTER TABLE user_settings ADD CONSTRAINT user_settings_ai_access_mode_chk
    CHECK (ai_access_mode IN ('ALWAYS_ASK','AUTO','BYPASS','READ_ONLY'));