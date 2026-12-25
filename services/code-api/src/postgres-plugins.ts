import { installOf, jsonOrNull } from "./postgres-rows.ts";
import type { Sql } from "./postgres.ts";
import type { PluginInstall, SessionStore } from "./types.ts";

type PluginQueries = Pick<SessionStore, "listInstalls" | "getInstall" | "insertInstall" | "updateInstall" | "setEnabled" | "removeInstall" | "recordInstallEvent" | "listDismissals" | "dismiss" | "undismiss">;

export function pluginQueries(q: Sql["query"]): PluginQueries {
  return {
    async listInstalls(userId: string): Promise<Array<PluginInstall>> {
      const rows = await q(
        `SELECT user_id, plugin_id, enabled, version, config, granted_permissions, created_at, updated_at
         FROM code.plugin_installs WHERE user_id = $1`,
        [userId],
      );
      return rows.map(installOf);
    },
    async getInstall(userId: string, pluginId: string): Promise<PluginInstall | null> {
      const rows = await q(
        `SELECT user_id, plugin_id, enabled, version, config, granted_permissions, created_at, updated_at
         FROM code.plugin_installs WHERE user_id = $1 AND plugin_id = $2`,
        [userId, pluginId],
      );
      return rows[0] ? installOf(rows[0]) : null;
    },
    async insertInstall(row): Promise<void> {
      await q(
        `INSERT INTO code.plugin_installs (user_id, plugin_id, enabled, version, config, granted_permissions, created_at, updated_at)
         SELECT $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $7
         WHERE NOT EXISTS (
           SELECT 1 FROM code.plugin_dismissals WHERE user_id = $1 AND plugin_id = $2
         )
         ON CONFLICT (user_id, plugin_id) DO NOTHING`,
        [row.userId, row.pluginId, row.enabled, row.version, JSON.stringify(row.config), JSON.stringify(row.grantedPermissions), row.at],
      );
    },
    async updateInstall(userId, pluginId, version, config, grantedPermissions, at): Promise<boolean> {
      const rows = await q(
        `UPDATE code.plugin_installs SET version = $3, config = $4::jsonb, granted_permissions = $5::jsonb, updated_at = $6
         WHERE user_id = $1 AND plugin_id = $2 RETURNING plugin_id`,
        [userId, pluginId, version, JSON.stringify(config), JSON.stringify(grantedPermissions), at],
      );
      return rows.length > 0;
    },
    async setEnabled(userId, pluginId, enabled, at, grantedPermissions): Promise<boolean> {
      const rows = grantedPermissions === undefined
        ? await q(
          `UPDATE code.plugin_installs SET enabled = $3, updated_at = $4 WHERE user_id = $1 AND plugin_id = $2 RETURNING plugin_id`,
          [userId, pluginId, enabled, at],
        )
        : await q(
          `UPDATE code.plugin_installs SET enabled = $3, granted_permissions = $5::jsonb, updated_at = $4 WHERE user_id = $1 AND plugin_id = $2 RETURNING plugin_id`,
          [userId, pluginId, enabled, at, JSON.stringify(grantedPermissions)],
        );
      return rows.length > 0;
    },
    async removeInstall(userId, pluginId): Promise<void> {
      await q(`DELETE FROM code.plugin_installs WHERE user_id = $1 AND plugin_id = $2`, [userId, pluginId]);
    },
    async recordInstallEvent(event): Promise<void> {
      await q(
        `INSERT INTO code.plugin_install_events
           (user_id, plugin_id, action, from_version, to_version, from_permissions, to_permissions, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
        [event.userId, event.pluginId, event.action, event.fromVersion, event.toVersion,
          jsonOrNull(event.fromPermissions), jsonOrNull(event.toPermissions), event.at],
      );
    },
    async listDismissals(userId): Promise<Array<string>> {
      const rows = await q(`SELECT plugin_id FROM code.plugin_dismissals WHERE user_id = $1`, [userId]);
      return rows.map((row) => String(row.plugin_id));
    },
    async dismiss(userId, pluginId, at): Promise<void> {
      await q(
        `INSERT INTO code.plugin_dismissals (user_id, plugin_id, created_at) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, plugin_id) DO NOTHING`,
        [userId, pluginId, at],
      );
    },
    async undismiss(userId, pluginId): Promise<void> {
      await q(`DELETE FROM code.plugin_dismissals WHERE user_id = $1 AND plugin_id = $2`, [userId, pluginId]);
    },
  };
}
