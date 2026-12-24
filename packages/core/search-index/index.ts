export {
  forgetLocalSearchIndex,
  getLocalSearchIndex,
  isLocalSearchReady,
  searchChats,
  resolveSearchIssue,
  searchDocs,
  searchIssues,
  searchIssuesLite,
  searchProjects,
  searchProjectsLite,
  wipeLocalSearchIndex,
} from "./instance";
export type {
  IssueSearchParams,
  ProjectSearchParams,
  SearchIssueLite,
  SearchIssuesLiteResponse,
  SearchProjectLite,
  SearchProjectsLiteResponse,
  SearchScope,
} from "./engine";
export { useLocalSearchIndexSync } from "./hooks";
