// Fork-owned re-exports for the engineering module's API schemas, payload
// types and client option types. `./index.ts` re-exports this file wholesale
// so consumers keep importing from "@multica/core/api"
// (see docs/engineering/upstream-sync-checklist.md).

export {
  EngineeringConfigSchema,
  EngineeringStageSchema,
  EngineeringUpdatedSchema,
  WikiPageSchema,
  WikiTreeSchema,
  WikiTreePageSchema,
  WikiTreeCurrentSchema,
  WikiTreeSectionSchema,
  WikiGraphSchema,
  WikiGraphNodeSchema,
  WikiGraphEdgeSchema,
  WikiRevisionSchema,
  WikiLinkSchema,
  WikiBacklinkSchema,
  WikiRelatedIssueSchema,
  WikiPageReadSchema,
  WikiWriteResultSchema,
  WikiArchiveResultSchema,
  WikiHistorySchema,
  WikiDiffSchema,
  WikiSearchHitSchema,
  WikiConflictSchema,
  WikiAttachmentSchema,
  WikiClauseSchema,
} from "./labrastro-engineering-schemas";
export type {
  EngineeringConfig,
  EngineeringPendingIssue,
  EngineeringStage,
  WikiPage,
  WikiTree,
  WikiTreePage,
  WikiTreeCurrent,
  WikiTreeSection,
  WikiGraph,
  WikiGraphNode,
  WikiGraphEdge,
  WikiRevision,
  WikiLink,
  WikiBacklink,
  WikiRelatedIssue,
  WikiPageRead,
  WikiSectionSlice,
  WikiReferencedSection,
  WikiWriteResult,
  WikiArchiveResult,
  WikiHistory,
  WikiDiff,
  WikiSearchHit,
  WikiConflict,
  WikiAttachment,
  ClauseApproval,
  WikiClause,
} from "./labrastro-engineering-schemas";

export * from "./labrastro-baseline-comment-schemas";
export {
  IssueClauseBindingSchema,
  IssueClauseBindingVersionSchema,
  IssueClauseBindingListSchema,
} from "./labrastro-clause-binding-api";
export type {
  IssueClauseBinding,
  IssueClauseBindingVersion,
  IssueClauseBindingList,
  IssueClauseBindingInput,
} from "./labrastro-clause-binding-api";

export type { WikiVaultImport } from "./labrastro-engineering-schemas";

export { releaseWarnings, type ReleasePolicy, type ReleaseCheck, type ReleaseTarget } from "./labrastro-release-gate-api";
