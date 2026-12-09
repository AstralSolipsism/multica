import { useQuery } from "@tanstack/react-query";
import type { User, Workspace } from "@multica/core/types";
import {
  agentListOptions,
  workspaceListOptions,
} from "@multica/core/workspace/queries";
import { setCurrentWorkspace } from "@multica/core/platform";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import {
  resolveShanhaiAgent,
  resolveShanhaiWorkspace,
} from "./channel";
import { ShanhaiGuard, ShanhaiLoading } from "./shell";
import { ShanhaiLockedChat } from "./chat";

function ShanhaiAgentGate({
  workspace,
  user,
}: {
  workspace: Workspace;
  user: User;
}) {
  setCurrentWorkspace(workspace.slug, workspace.id);
  const agents = useQuery(agentListOptions(workspace.id));

  if (agents.isPending) return <ShanhaiLoading />;
  if (agents.isError) {
    return (
      <ShanhaiGuard
        kind="channel"
        email={user.email}
        onRetry={() => void agents.refetch()}
      />
    );
  }
  const agent = resolveShanhaiAgent(agents.data ?? []);
  if (!agent) {
    return <ShanhaiGuard kind="channel" email={user.email} />;
  }

  return (
    <WorkspaceSlugProvider slug={workspace.slug}>
      <ShanhaiLockedChat key={agent.id} agent={agent} user={user} />
    </WorkspaceSlugProvider>
  );
}

export function ShanhaiWorkspaceGate({ user }: { user: User }) {
  const workspaces = useQuery(workspaceListOptions());
  if (workspaces.isPending) return <ShanhaiLoading />;
  if (workspaces.isError) {
    return (
      <ShanhaiGuard
        kind="channel"
        email={user.email}
        title="山海服务暂时无法连接"
        description="请检查网络后重新连接，或退出当前账号。"
        onRetry={() => void workspaces.refetch()}
      />
    );
  }

  const workspace = resolveShanhaiWorkspace(workspaces.data ?? []);
  if (!workspace) {
    return <ShanhaiGuard kind="access" email={user.email} />;
  }
  return <ShanhaiAgentGate workspace={workspace} user={user} />;
}
