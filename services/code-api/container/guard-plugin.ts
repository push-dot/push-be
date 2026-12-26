/** OpenCode loads this from the image (agent-config.ts). Every export of a plugin file is a plugin, so there is one. */
import { guard } from "./guard.ts";
import type { ToolArgs } from "./guard.ts";

export const PushGuard = async ({ directory }: { directory: string }) => ({
  "tool.execute.before": async ({ tool }: { tool: string }, { args }: { args: ToolArgs }) => {
    guard(tool, args, directory);
  },
});
