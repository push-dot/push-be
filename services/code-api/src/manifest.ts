/**
 * What a catalog plugin ships into a Code session.
 * A future plugin fills the same lists. A part is in exactly one list:
 * skill, hook, rule, command, or agent.
 */

export type PluginPartKind = "skill" | "hook" | "rule" | "command" | "agent";

export interface PluginPart {
  kind: PluginPartKind;
  name: string;
  description: string;
  path: string;
  body: string;
}

export interface PluginBundle {
  repository: string;
  commit: string;
  version: string;
  license: string;
  parts: ReadonlyArray<PluginPart>;
}
