import type { LocaleResources } from "@multica/core/i18n";
import { materializeForkResources } from "./fork-resources";
import frDocs from "./fr/docs.json";
import frCommon from "./fr/common.json";
import frQuota from "./fr/quota.json";
import frThinking from "./fr/thinking.json";
import frLark from "./fr/lark.json";
import frForkUi from "./fr/fork-ui.json";
import frDag from "./fr/dag.json";
import frAgentConfig from "./fr/agent-config.json";
import frAuth from "./fr/auth.json";
import frSettings from "./fr/settings.json";
import frIssues from "./fr/issues.json";
import frAgents from "./fr/agents.json";
import frEditor from "./fr/editor.json";
import frOnboarding from "./fr/onboarding.json";
import frInvite from "./fr/invite.json";
import frLabels from "./fr/labels.json";
import frMembers from "./fr/members.json";
import frMyIssues from "./fr/my-issues.json";
import frSearch from "./fr/search.json";
import frInbox from "./fr/inbox.json";
import frWorkspace from "./fr/workspace.json";
import frProjects from "./fr/projects.json";
import frAutopilots from "./fr/autopilots.json";
import frSkills from "./fr/skills.json";
import frSkillPackages from "./fr/skill-packages.json";
import frAgentFolders from "./fr/agent-folders.json";
import frChat from "./fr/chat.json";
import frModals from "./fr/modals.json";
import frRuntimes from "./fr/runtimes.json";
import frLayout from "./fr/layout.json";
import frUsage from "./fr/usage.json";
import frUi from "./fr/ui.json";
import frSquads from "./fr/squads.json";
import frBilling from "./fr/billing.json";
import frMessageDelivery from "./fr/message-delivery.json";
import frYouShouldKnow from "./fr/you-should-know.json";
import frEngineering from "./fr/engineering.json";
import frInspiration from "./fr/inspiration.json";

const upstreamResources: LocaleResources = {
  docs: frDocs,
  common: frCommon,
  quota: frQuota,
  thinking: frThinking,
  lark: frLark,
  "fork-ui": frForkUi,
  dag: frDag,
  "agent-config": frAgentConfig,
  auth: frAuth,
  settings: frSettings,
  issues: frIssues,
  agents: frAgents,
  editor: frEditor,
  onboarding: frOnboarding,
  invite: frInvite,
  labels: frLabels,
  members: frMembers,
  "my-issues": frMyIssues,
  search: frSearch,
  inbox: frInbox,
  workspace: frWorkspace,
  projects: frProjects,
  autopilots: frAutopilots,
  skills: frSkills,
  "skill-packages": frSkillPackages,
  "agent-folders": frAgentFolders,
  chat: frChat,
  modals: frModals,
  runtimes: frRuntimes,
  layout: frLayout,
  usage: frUsage,
  ui: frUi,
  squads: frSquads,
  billing: frBilling,
  "message-delivery": frMessageDelivery,
  "you-should-know": frYouShouldKnow,
  engineering: frEngineering,
  inspiration: frInspiration,
};

const resources = materializeForkResources(upstreamResources);

export default resources;
