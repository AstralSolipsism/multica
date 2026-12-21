import type { LocaleResources } from "@multica/core/i18n";
import { materializeForkResources } from "./fork-resources";
import zhHansDocs from "./zh-Hans/docs.json";
import zhHansCommon from "./zh-Hans/common.json";
import zhHansQuota from "./zh-Hans/quota.json";
import zhHansThinking from "./zh-Hans/thinking.json";
import zhHansLark from "./zh-Hans/lark.json";
import zhHansForkUi from "./zh-Hans/fork-ui.json";
import zhHansDag from "./zh-Hans/dag.json";
import zhHansAgentConfig from "./zh-Hans/agent-config.json";
import zhHansAuth from "./zh-Hans/auth.json";
import zhHansSettings from "./zh-Hans/settings.json";
import zhHansIssues from "./zh-Hans/issues.json";
import zhHansAgents from "./zh-Hans/agents.json";
import zhHansEditor from "./zh-Hans/editor.json";
import zhHansOnboarding from "./zh-Hans/onboarding.json";
import zhHansInvite from "./zh-Hans/invite.json";
import zhHansLabels from "./zh-Hans/labels.json";
import zhHansMembers from "./zh-Hans/members.json";
import zhHansMyIssues from "./zh-Hans/my-issues.json";
import zhHansSearch from "./zh-Hans/search.json";
import zhHansInbox from "./zh-Hans/inbox.json";
import zhHansWorkspace from "./zh-Hans/workspace.json";
import zhHansProjects from "./zh-Hans/projects.json";
import zhHansAutopilots from "./zh-Hans/autopilots.json";
import zhHansSkills from "./zh-Hans/skills.json";
import zhHansSkillPackages from "./zh-Hans/skill-packages.json";
import zhHansAgentFolders from "./zh-Hans/agent-folders.json";
import zhHansChat from "./zh-Hans/chat.json";
import zhHansModals from "./zh-Hans/modals.json";
import zhHansRuntimes from "./zh-Hans/runtimes.json";
import zhHansLayout from "./zh-Hans/layout.json";
import zhHansUsage from "./zh-Hans/usage.json";
import zhHansUi from "./zh-Hans/ui.json";
import zhHansSquads from "./zh-Hans/squads.json";
import zhHansBilling from "./zh-Hans/billing.json";
import zhHansMessageDelivery from "./zh-Hans/message-delivery.json";
import zhHansYouShouldKnow from "./zh-Hans/you-should-know.json";
import zhHansEngineering from "./zh-Hans/engineering.json";
import zhHansInspiration from "./zh-Hans/inspiration.json";

const upstreamResources: LocaleResources = {
  docs: zhHansDocs,
  common: zhHansCommon,
  quota: zhHansQuota,
  thinking: zhHansThinking,
  lark: zhHansLark,
  "fork-ui": zhHansForkUi,
  dag: zhHansDag,
  "agent-config": zhHansAgentConfig,
  auth: zhHansAuth,
  settings: zhHansSettings,
  issues: zhHansIssues,
  agents: zhHansAgents,
  editor: zhHansEditor,
  onboarding: zhHansOnboarding,
  invite: zhHansInvite,
  labels: zhHansLabels,
  members: zhHansMembers,
  "my-issues": zhHansMyIssues,
  search: zhHansSearch,
  inbox: zhHansInbox,
  workspace: zhHansWorkspace,
  projects: zhHansProjects,
  autopilots: zhHansAutopilots,
  skills: zhHansSkills,
  "skill-packages": zhHansSkillPackages,
  "agent-folders": zhHansAgentFolders,
  chat: zhHansChat,
  modals: zhHansModals,
  runtimes: zhHansRuntimes,
  layout: zhHansLayout,
  usage: zhHansUsage,
  ui: zhHansUi,
  squads: zhHansSquads,
  billing: zhHansBilling,
  "message-delivery": zhHansMessageDelivery,
  "you-should-know": zhHansYouShouldKnow,
  engineering: zhHansEngineering,
  inspiration: zhHansInspiration,
};

const resources = materializeForkResources(upstreamResources);

export default resources;
