import type { LocaleResources } from "@multica/core/i18n";
import { materializeForkResources } from "./fork-resources";
import enDocs from "./en/docs.json";
import enCommon from "./en/common.json";
import enQuota from "./en/quota.json";
import enThinking from "./en/thinking.json";
import enLark from "./en/lark.json";
import enForkUi from "./en/fork-ui.json";
import enDag from "./en/dag.json";
import enAgentConfig from "./en/agent-config.json";
import enAuth from "./en/auth.json";
import enSettings from "./en/settings.json";
import enIssues from "./en/issues.json";
import enAgents from "./en/agents.json";
import enEditor from "./en/editor.json";
import enOnboarding from "./en/onboarding.json";
import enInvite from "./en/invite.json";
import enLabels from "./en/labels.json";
import enMembers from "./en/members.json";
import enMyIssues from "./en/my-issues.json";
import enSearch from "./en/search.json";
import enInbox from "./en/inbox.json";
import enWorkspace from "./en/workspace.json";
import enProjects from "./en/projects.json";
import enAutopilots from "./en/autopilots.json";
import enSkills from "./en/skills.json";
import enSkillPackages from "./en/skill-packages.json";
import enAgentFolders from "./en/agent-folders.json";
import enChat from "./en/chat.json";
import enModals from "./en/modals.json";
import enRuntimes from "./en/runtimes.json";
import enLayout from "./en/layout.json";
import enUsage from "./en/usage.json";
import enUi from "./en/ui.json";
import enSquads from "./en/squads.json";
import enBilling from "./en/billing.json";
import enMessageDelivery from "./en/message-delivery.json";
import enYouShouldKnow from "./en/you-should-know.json";
import enEngineering from "./en/engineering.json";
import enInspiration from "./en/inspiration.json";

const upstreamResources: LocaleResources = {
  docs: enDocs,
  common: enCommon,
  quota: enQuota,
  thinking: enThinking,
  lark: enLark,
  "fork-ui": enForkUi,
  dag: enDag,
  "agent-config": enAgentConfig,
  auth: enAuth,
  settings: enSettings,
  issues: enIssues,
  agents: enAgents,
  editor: enEditor,
  onboarding: enOnboarding,
  invite: enInvite,
  labels: enLabels,
  members: enMembers,
  "my-issues": enMyIssues,
  search: enSearch,
  inbox: enInbox,
  workspace: enWorkspace,
  projects: enProjects,
  autopilots: enAutopilots,
  skills: enSkills,
  "skill-packages": enSkillPackages,
  "agent-folders": enAgentFolders,
  chat: enChat,
  modals: enModals,
  runtimes: enRuntimes,
  layout: enLayout,
  usage: enUsage,
  ui: enUi,
  squads: enSquads,
  billing: enBilling,
  "message-delivery": enMessageDelivery,
  "you-should-know": enYouShouldKnow,
  engineering: enEngineering,
  inspiration: enInspiration,
};

const resources = materializeForkResources(upstreamResources);

export default resources;
