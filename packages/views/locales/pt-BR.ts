import type { LocaleResources } from "@multica/core/i18n";
import { materializeForkResources } from "./fork-resources";
import ptBRDocs from "./pt-BR/docs.json";
import ptBRCommon from "./pt-BR/common.json";
import ptBRQuota from "./pt-BR/quota.json";
import ptBRThinking from "./pt-BR/thinking.json";
import ptBRLark from "./pt-BR/lark.json";
import ptBRForkUi from "./pt-BR/fork-ui.json";
import ptBRDag from "./pt-BR/dag.json";
import ptBRAgentConfig from "./pt-BR/agent-config.json";
import ptBRAuth from "./pt-BR/auth.json";
import ptBRSettings from "./pt-BR/settings.json";
import ptBRIssues from "./pt-BR/issues.json";
import ptBRAgents from "./pt-BR/agents.json";
import ptBREditor from "./pt-BR/editor.json";
import ptBROnboarding from "./pt-BR/onboarding.json";
import ptBRInvite from "./pt-BR/invite.json";
import ptBRLabels from "./pt-BR/labels.json";
import ptBRMembers from "./pt-BR/members.json";
import ptBRMyIssues from "./pt-BR/my-issues.json";
import ptBRSearch from "./pt-BR/search.json";
import ptBRInbox from "./pt-BR/inbox.json";
import ptBRWorkspace from "./pt-BR/workspace.json";
import ptBRProjects from "./pt-BR/projects.json";
import ptBRAutopilots from "./pt-BR/autopilots.json";
import ptBRSkills from "./pt-BR/skills.json";
import ptBRSkillPackages from "./pt-BR/skill-packages.json";
import ptBRAgentFolders from "./pt-BR/agent-folders.json";
import ptBRChat from "./pt-BR/chat.json";
import ptBRModals from "./pt-BR/modals.json";
import ptBRRuntimes from "./pt-BR/runtimes.json";
import ptBRLayout from "./pt-BR/layout.json";
import ptBRUsage from "./pt-BR/usage.json";
import ptBRUi from "./pt-BR/ui.json";
import ptBRSquads from "./pt-BR/squads.json";
import ptBRBilling from "./pt-BR/billing.json";
import ptBRMessageDelivery from "./pt-BR/message-delivery.json";
import ptBRYouShouldKnow from "./pt-BR/you-should-know.json";
import ptBREngineering from "./pt-BR/engineering.json";

const upstreamResources: LocaleResources = {
  docs: ptBRDocs,
  common: ptBRCommon,
  quota: ptBRQuota,
  thinking: ptBRThinking,
  lark: ptBRLark,
  "fork-ui": ptBRForkUi,
  dag: ptBRDag,
  "agent-config": ptBRAgentConfig,
  auth: ptBRAuth,
  settings: ptBRSettings,
  issues: ptBRIssues,
  agents: ptBRAgents,
  editor: ptBREditor,
  onboarding: ptBROnboarding,
  invite: ptBRInvite,
  labels: ptBRLabels,
  members: ptBRMembers,
  "my-issues": ptBRMyIssues,
  search: ptBRSearch,
  inbox: ptBRInbox,
  workspace: ptBRWorkspace,
  projects: ptBRProjects,
  autopilots: ptBRAutopilots,
  skills: ptBRSkills,
  "skill-packages": ptBRSkillPackages,
  "agent-folders": ptBRAgentFolders,
  chat: ptBRChat,
  modals: ptBRModals,
  runtimes: ptBRRuntimes,
  layout: ptBRLayout,
  usage: ptBRUsage,
  ui: ptBRUi,
  squads: ptBRSquads,
  billing: ptBRBilling,
  "message-delivery": ptBRMessageDelivery,
  "you-should-know": ptBRYouShouldKnow,
  engineering: ptBREngineering,
};

const resources = materializeForkResources(upstreamResources);

export default resources;
