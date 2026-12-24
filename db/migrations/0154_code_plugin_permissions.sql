-- 5-2: plugin bundles are checked against reviewed hashes, plugins declare
-- permissions, and a version that needs more permissions waits for the user's
-- re-approval. Existing installs are granted what each plugin declares today.
--
-- Revert:
--   DROP INDEX IF EXISTS code.plugin_install_events_user_idx;
--   DROP TABLE IF EXISTS code.plugin_install_events;
--   ALTER TABLE code.plugin_installs DROP COLUMN IF EXISTS granted_permissions;

ALTER TABLE code.plugin_installs ADD COLUMN IF NOT EXISTS granted_permissions jsonb NOT NULL DEFAULT '[]'::jsonb;
-- Existing installs keep working: they are granted what each plugin declares today.
UPDATE code.plugin_installs SET granted_permissions = '["agents","commands","rules"]'::jsonb WHERE plugin_id = 'pstack' AND granted_permissions = '[]'::jsonb;
UPDATE code.plugin_installs SET granted_permissions = '["hooks","skills"]'::jsonb WHERE plugin_id = 'superpowers' AND granted_permissions = '[]'::jsonb;
UPDATE code.plugin_installs SET granted_permissions = '["tools:push-app"]'::jsonb WHERE plugin_id = 'push-app' AND granted_permissions = '[]'::jsonb;
CREATE TABLE IF NOT EXISTS code.plugin_install_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plugin_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('install', 'uninstall', 'enable', 'disable')),
  from_version text, to_version text,
  from_permissions jsonb, to_permissions jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plugin_install_events_user_idx ON code.plugin_install_events (user_id, created_at DESC);