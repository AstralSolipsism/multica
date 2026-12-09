import type { Agent, Workspace } from "@multica/core/types";

export const SHANHAI_WORKSPACE_SLUG = "ppt-master";
export const SHANHAI_AGENT_NAME = "产品经理";
export const SHANHAI_CHAT_PATH = `/${SHANHAI_WORKSPACE_SLUG}/chat`;

export function resolveShanhaiWorkspace(
  workspaces: readonly Workspace[],
): Workspace | null {
  return (
    workspaces.find(
      (workspace) => workspace.slug === SHANHAI_WORKSPACE_SLUG,
    ) ?? null
  );
}

export function resolveShanhaiAgent(
  agents: readonly Agent[],
): Agent | null {
  return (
    agents.find(
      (agent) =>
        !agent.archived_at && agent.name.trim() === SHANHAI_AGENT_NAME,
    ) ?? null
  );
}
