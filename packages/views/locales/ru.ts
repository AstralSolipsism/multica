import type { LocaleResources } from "@multica/core/i18n";
import { materializeForkResources } from "./fork-resources";
import ruDocs from "./ru/docs.json";
import ruCommon from "./ru/common.json";
import ruQuota from "./ru/quota.json";
import ruThinking from "./ru/thinking.json";
import ruLark from "./ru/lark.json";
import ruForkUi from "./ru/fork-ui.json";
import ruDag from "./ru/dag.json";
import ruAgentConfig from "./ru/agent-config.json";
import ruAuth from "./ru/auth.json";
import ruSettings from "./ru/settings.json";
import ruIssues from "./ru/issues.json";
import ruAgents from "./ru/agents.json";
import ruEditor from "./ru/editor.json";
import ruOnboarding from "./ru/onboarding.json";
import ruInvite from "./ru/invite.json";
import ruLabels from "./ru/labels.json";
import ruMembers from "./ru/members.json";
import ruMyIssues from "./ru/my-issues.json";
import ruSearch from "./ru/search.json";
import ruInbox from "./ru/inbox.json";
import ruWorkspace from "./ru/workspace.json";
import ruProjects from "./ru/projects.json";
import ruAutopilots from "./ru/autopilots.json";
import ruSkills from "./ru/skills.json";
import ruSkillPackages from "./ru/skill-packages.json";
import ruAgentFolders from "./ru/agent-folders.json";
import ruChat from "./ru/chat.json";
import ruModals from "./ru/modals.json";
import ruRuntimes from "./ru/runtimes.json";
import ruLayout from "./ru/layout.json";
import ruUsage from "./ru/usage.json";
import ruUi from "./ru/ui.json";
import ruSquads from "./ru/squads.json";
import ruBilling from "./ru/billing.json";
import ruMessageDelivery from "./ru/message-delivery.json";
import ruYouShouldKnow from "./ru/you-should-know.json";
import ruEngineering from "./ru/engineering.json";
import ruInspiration from "./ru/inspiration.json";

const upstreamResources: LocaleResources = {
  docs: ruDocs,
  common: ruCommon,
  quota: ruQuota,
  thinking: ruThinking,
  lark: ruLark,
  "fork-ui": ruForkUi,
  dag: ruDag,
  "agent-config": ruAgentConfig,
  auth: ruAuth,
  settings: ruSettings,
  issues: ruIssues,
  agents: ruAgents,
  editor: ruEditor,
  onboarding: ruOnboarding,
  invite: ruInvite,
  labels: ruLabels,
  members: ruMembers,
  "my-issues": ruMyIssues,
  search: ruSearch,
  inbox: ruInbox,
  workspace: ruWorkspace,
  projects: ruProjects,
  autopilots: ruAutopilots,
  skills: ruSkills,
  "skill-packages": ruSkillPackages,
  "agent-folders": ruAgentFolders,
  chat: ruChat,
  modals: ruModals,
  runtimes: ruRuntimes,
  layout: ruLayout,
  usage: ruUsage,
  ui: ruUi,
  squads: ruSquads,
  billing: ruBilling,
  "message-delivery": ruMessageDelivery,
  "you-should-know": ruYouShouldKnow,
  engineering: ruEngineering,
  inspiration: ruInspiration,
};

const resources = materializeForkResources(upstreamResources);

export default resources;
