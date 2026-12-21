import type { LocaleResources } from "@multica/core/i18n";
import { materializeForkResources } from "./fork-resources";
import jaDocs from "./ja/docs.json";
import jaCommon from "./ja/common.json";
import jaQuota from "./ja/quota.json";
import jaThinking from "./ja/thinking.json";
import jaLark from "./ja/lark.json";
import jaForkUi from "./ja/fork-ui.json";
import jaDag from "./ja/dag.json";
import jaAgentConfig from "./ja/agent-config.json";
import jaAuth from "./ja/auth.json";
import jaSettings from "./ja/settings.json";
import jaIssues from "./ja/issues.json";
import jaAgents from "./ja/agents.json";
import jaEditor from "./ja/editor.json";
import jaOnboarding from "./ja/onboarding.json";
import jaInvite from "./ja/invite.json";
import jaLabels from "./ja/labels.json";
import jaMembers from "./ja/members.json";
import jaMyIssues from "./ja/my-issues.json";
import jaSearch from "./ja/search.json";
import jaInbox from "./ja/inbox.json";
import jaWorkspace from "./ja/workspace.json";
import jaProjects from "./ja/projects.json";
import jaAutopilots from "./ja/autopilots.json";
import jaSkills from "./ja/skills.json";
import jaSkillPackages from "./ja/skill-packages.json";
import jaAgentFolders from "./ja/agent-folders.json";
import jaChat from "./ja/chat.json";
import jaModals from "./ja/modals.json";
import jaRuntimes from "./ja/runtimes.json";
import jaLayout from "./ja/layout.json";
import jaUsage from "./ja/usage.json";
import jaUi from "./ja/ui.json";
import jaSquads from "./ja/squads.json";
import jaBilling from "./ja/billing.json";
import jaMessageDelivery from "./ja/message-delivery.json";
import jaYouShouldKnow from "./ja/you-should-know.json";
import jaEngineering from "./ja/engineering.json";
import jaInspiration from "./ja/inspiration.json";

const upstreamResources: LocaleResources = {
  docs: jaDocs,
  common: jaCommon,
  quota: jaQuota,
  thinking: jaThinking,
  lark: jaLark,
  "fork-ui": jaForkUi,
  dag: jaDag,
  "agent-config": jaAgentConfig,
  auth: jaAuth,
  settings: jaSettings,
  issues: jaIssues,
  agents: jaAgents,
  editor: jaEditor,
  onboarding: jaOnboarding,
  invite: jaInvite,
  labels: jaLabels,
  members: jaMembers,
  "my-issues": jaMyIssues,
  search: jaSearch,
  inbox: jaInbox,
  workspace: jaWorkspace,
  projects: jaProjects,
  autopilots: jaAutopilots,
  skills: jaSkills,
  "skill-packages": jaSkillPackages,
  "agent-folders": jaAgentFolders,
  chat: jaChat,
  modals: jaModals,
  runtimes: jaRuntimes,
  layout: jaLayout,
  usage: jaUsage,
  ui: jaUi,
  squads: jaSquads,
  billing: jaBilling,
  "message-delivery": jaMessageDelivery,
  "you-should-know": jaYouShouldKnow,
  engineering: jaEngineering,
  inspiration: jaInspiration,
};

const resources = materializeForkResources(upstreamResources);

export default resources;
