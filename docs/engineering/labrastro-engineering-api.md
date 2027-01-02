# Project engineering and the baseline wiki

OL-1329 evolves the Strixnova engineering module into a tree-shaped baseline
wiki: free-form page hierarchy, human/agent parity writes with optimistic
concurrency (`base_revision_number`), orthogonal auto-rebase, soft-delete
archive, per-page immutable full-snapshot revisions, link resolution and
full-text search. Wiki reads and writes are stored
in PostgreSQL; explicit agent/squad mentions in a discussion optionally use
the existing Issue/comment dispatch path. See
[labrastro-baseline-comments.md](labrastro-baseline-comments.md) for OL-1333's
comment API, anchoring and lazy carrier contract.

The project setting controls engineering work independently of workflow
assignment. Disabling cancels active Wiki tasks and pending or running intent
checks in the configuration transaction. Existing grants and historical
receipts keep their visibility rules. Re-enabling accepts new turns and
rechecks delivery inputs on the next event. A cancelled turn cannot resume.
A disabled intent history response includes `engineering_disabled` in
`validity`. The CLI uses `POST /api/issues/{id}/boundary-checks/inputs?preflight=true`
before inspecting a worktree (204 when allowed, 409 when disabled). The
write checks the setting again under the project lock.

The overview makes one `GET /api/projects/{id}/engineering/pending` request.
It shares the `engineering_pending=true` issue filter for blocked issues and
nonterminal issues with an unanswered agent question. Each issue appears once.
The server selects the newest unanswered question, then the newest unresolved
mention of a decision maker, then the newest unresolved root comment. The last
two choices exclude replies under resolved ancestors, question cards and answers.
Deleted comments never qualify. The queue puts questions first, then mentions,
then other blockers, sorting each group by issue number.

All endpoints require workspace membership and a project in the selected
workspace. Every workspace member (owner/admin/member) and every task-token
agent of the workspace can write pages and discussions. Comment edits require
authorship; deletion requires authorship or human owner/admin membership. Forged or
mismatched credentials return 403 `baseline_credential_denied`. Routes use
`/api/projects/{id}`:

| Method | Suffix | Result |
| --- | --- | --- |
| GET | `/engineering` | `engineering` configuration, live project `issue_milestones` (`{ "<issue_id>": milestone }`, `{}` when disabled) |
| GET | `/engineering/pending` | `{issues: [{id, identifier, title, status, status_category, parent_issue_id, comment}]}`. Each `comment` is a `TimelineEntry` or `null` for a blocker without a matching comment. Disabled projects return `{issues: []}`. |
| PATCH | `/engineering` | Updated `engineering` configuration (permissions below) |
| GET | `/engineering/issue-milestones` | Live project issue milestone assignments (`items: [{issue_id, identifier, title, status, milestone}]`, `[]` when disabled); optional `?milestone=N` and `?issue_id=<uuid>` filters |
| PATCH | `/engineering/issue-milestones` | Bind/update (`milestone: N >= 1`) or clear (`milestone: null`) milestone for 1–100 issues belonging to this project (workspace human members and workspace `task_token` agents; `409 engineering_disabled` when disabled, `422 engineering_issue_project_mismatch` on cross-project issues; publishes `project_engineering:updated`) |
| GET | `/baseline/tree` | Page tree with slugs, titles, versions, depths, section outlines, optional 160-rune plain-text excerpts and revision counts; `sections=false` drops outlines and excerpts; `excerpt=false` omits only excerpts |
| GET | `/baseline/export.zip` | Download active Wiki pages and their attachments as an Obsidian Vault |
| POST | `/baseline/import` | Preview or apply an incremental Obsidian Vault ZIP import |
| GET | `/baseline/map` | Active page tree, page sizes and summaries; `?page=<slug-or-id>` selects the H1–H4 section map |
| GET | `/baseline/graph` | Active pages with folder grouping via `parent_slug` and distinct directed `wikilink` edges between pages |
| GET | `/baseline/impact` | `?page=<slug-or-id>&section=S&depth=2` — reverse explicit-link graph (depth 1 or 2), open thread count and active related issues |
| POST | `/baseline/pages` | Create a page; publishes `create` revision v1 |
| GET | `/baseline/pages/{page}` | Page + revision + bound `attachments` metadata; `?revision=N`, repeatable `?section=S`, `?with=links,backlinks,related_issues`, `?context=true`, `?navigation=true` |
| PUT | `/baseline/pages/{page}/content` | Whole-page or single-section write (`section` / `delete_section`), returns `rebased` |
| PATCH | `/baseline/pages/{page}` | Rename (`title`/`slug`) or move (`parent`/`after`) — one kind per request |
| POST | `/baseline/pages/{page}/archive` | Soft-delete; `recursive` archives the subtree, one revision per flipped page |
| POST | `/baseline/pages/{page}/restore` | Undo archive; `recursive` restores the same batch; `parent` retargets |
| GET | `/baseline/pages/{page}/revisions` | `revisions`, `has_more`, `next_before`; `with_content=false` strips bodies (default 50/max 200); otherwise default/max 20 |
| GET | `/baseline/pages/{page}/revisions/{n}` | One revision with content |
| GET | `/baseline/pages/{page}/diff` | `structure` (only changed fields, `{from,to}`) plus section-level `sections` diff |
| POST | `/baseline/pages/{page}/rollback` | New `rollback` revision restoring vN (full snapshot default, `content_only` keeps live structure) |
| GET | `/baseline/pages/{page}/backlinks` | Pages whose resolved `[[links]]` target this page |
| GET | `/baseline/activity` | CLI only. Project-wide recent revisions, including archived pages |
| GET | `/baseline/search` | Title/body search mapped to sections with ±60 rune snippets |

`{page}` accepts a UUID or a project-unique slug.

## Engineering configuration permissions

The human Project Lead (`lead_type=member`, `lead_id`) decides for the
project while they are a current non-guest workspace member. If the lead
is missing, an agent, a guest or a former member, the role falls back to
the human creator, or to the creating agent's owner. The same membership
requirement applies. Workspace owners always qualify. An admin qualifies
only through the project role. Project visibility rules still apply.

These deciders can change `enabled`, the plan, `current_stage`, release
policy, clause approvals and activation, and Wiki Agent binding and grants.
Pending issues prioritize mentions of these people. The server ignores
`decider_member_ids` in human updates and returns an empty list.

With Engineering enabled, only these humans and the human creator can
change `lead_type` or `lead_id`, including on workspace-visible projects.
Private projects retain their access checks. This restriction leaves
`lead_agent_id` (the chat Lead Agent) and ordinary projects unchanged.

Project-scoped issue table queries accept `filters.milestone`. A positive integer
selects that milestone. Zero or `"none"` selects issues without a binding in
the scoped project. Omit the field to include both bound and unbound issues.
An empty roadmap has no synthetic milestone. A pointer past the last configured
or bound number marks completion until another milestone is added.

A same-workspace task token with project access can set `mode_summary` and
replace `stages` (including `[]` to clear the plan) once Engineering is enabled.
Sending `enabled`, the legacy list or a different current milestone returns
`403 engineering_not_decider` even when Engineering is disabled. Planning
requests while Engineering is disabled return `409 engineering_disabled`.
Resending the same current milestone is allowed. Successful agent writes record
`updated_by_type=agent` and the agent ID in `updated_by_id`, then publish
`project_engineering:updated` after commit.

## Managing the Wiki maintainer through chat

A project decider can ask an agent in a direct chat or the project's Lead
chat, including before the first binding. The agent checks the conversation
for delegation and corrections. In a live member turn, `GET /wiki-agent`
reports `can_manage` for the speaker and `current_input_id` for the chat
message. While any guidance for that task is awaiting delivery or
acknowledgement, the server withholds the input ID and rejects writes.
Read the project and latest message before calling `PATCH /wiki-agent`.
For example, to fill a vacancy with checks off, use the following command.

```bash
multica project wiki-agent set PROJECT --agent Atlas --if-unbound \
  --decision-input MESSAGE_ID --binding-epoch 0 --checkin-enabled=false
```

Chat tasks must provide `decision_input_id` and the observed `binding_epoch`.
Member settings requests still work without either field. The server checks
the speaker, task, latest input and current project rights under lock. The
`if_unbound` option skips an occupied project. A stale binding or conflicting
reuse of an input returns 409. An identical retry returns `replayed` with
the original receipt alongside current settings. Read the stored outcome
with `GET /wiki-agent?decision_input_id=MESSAGE_ID` in the source chat or
as its owner. Use chat history for the original words. The receipt records
the speaker, executor, task and settings without duplicating the transcript.

### Delivery receipts

Traceability uses bindings and merged PRs regardless of `fact_sync_scope`.
An empty array disables only receipt writes. Each receipt adds a Wiki revision
with the issue as its source. It preserves the design and verification state.
A bound issue must match the target clause. For an unregistered delivery,
check the historical connection before recording it. A revision source
removes that issue from the unregistered scan.

When changing scope, send the original array as `base_fact_sync_scope`
(CLI `--base-fact-sync-scope` with the JSON array from `get`). A mismatch
returns 409. So does an unguarded whole-form save that repeats the same
maintainer with a different scope. Scope-only patches remain compatible.
Sending the original array without `fact_sync_scope` returns 400. Omit both
fields for unrelated edits. Repeat the CLI flag once per entry, for example
`--fact-sync-scope ' A,B ' --fact-sync-scope 'rules#BR-4'`. Commas are literal
within a value. Use `--fact-sync-scope=` to clear the selection.
New rules must match a live section. The picker writes `page#anchor` values.
If a new qualified key also matches a bare anchor, the picker disables that
choice and the API returns 422. Existing rules keep all their matches.
Matching is case-sensitive on the anchor or qualified name, including for
trailing-star prefixes. Keep unmatched values unchanged until explicitly removed.

## Project Wiki conversations

Open **Ask Wiki Agent** in the project header. Text and desktop dictation
use the same composer. A transcript remains editable until sent. A question
can start from the project directory without selecting a page.

![Project conversation in Chinese with synthetic refund rules](wiki-session.png)

- `POST /wiki-agent/sessions` accepts `{"question":"What would change?"}`
  and an optional `binding_epoch`. Omit all page fields for project questions.
  The CLI equivalent is `project wiki-agent ask <project> --question …`.
  A 202 means queued. The project reference identifies the conversation
  until the agent looks up the relevant clauses.
- `GET /wiki-agent` returns the member's turns in the current binding epoch
  and shared check-ins. Use `?before=<input_id>` (CLI `get --before`) for
  older messages. A newer input from that member supersedes unfinished
  writes. The agent interprets corrections, standing delegation and
  requests to ask first. These instructions alone do not change permissions.
- Project deciders can grant the bound Wiki Agent standing permission to
  decide proposals and activate pending versions (`can_decide`), carry out
  approved follow-up work (`can_execute`), or both. This leaves the project
  lead unchanged. Managing the Wiki binding, making
  decisions and confirming additional resources remain separate operations.
- To change rights in conversation, the agent reads `binding_epoch`,
  `permissions.revision` and `current_input_id` from `get`, then submits
  `POST /wiki-agent/permissions` (CLI `project wiki-agent permissions PROJECT
  --file JSON`). For example, an execution-only grant uses
  `{"binding_epoch":1,"base_revision":0,"can_decide":false,"can_execute":true,"input_id":"…"}`.
  Both flags are required. Set both false to revoke. The input must be the
  current project conversation request from an authorized member. A direct
  member request omits `input_id`. Page questions, scheduled checks and
  exact projection submissions cannot grant rights, decide or execute.
- Read back the bound agent's effective rights in `permissions`. The current
  isolated task also receives its own `can_decide` and `can_execute`.
  `get --permission-revision N` retrieves a specific grant or revocation
  (`GET /wiki-agent?permission_revision=N`). The receipt identifies the
  authorizing member, affected agent, version, input and task without
  copying private text. A stale base conflicts. A retry from the same input
  returns the same receipt. Another grant cannot revive earlier tasks.
- Before the first explicit grant or revocation, the bound Wiki Agent has
  both rights only if it is the Project Lead (`lead_type=agent` and
  `lead_id=wiki_agent_id`). After that,
  only a matching agent and binding epoch can use the latest grant.
  Rebinding requires a fresh grant, even for the same agent. Ordinary
  project and issue operations retain their own access checks.
- Preview the pending proposal on its current base. An agent call to
  `POST /wiki-agent/proposals/{id}/decide` supplies `base_revision_number`
  and either `decision_input_id` for a current member decider's original
  instruction or `decision_reason` for an autonomous decision. Keep the
  latter shareable. The member path uses the current project input and
  rechecks the speaker’s decision rights. It needs no standing grant.
  An input that revoked or withheld a right cannot double as a one-time
  instruction for that action. A fresh instruction can. Proposal receipts
  distinguish the signer and execution task from the cited member.
  The original text stays in the conversation.
- After approval, bind eligible same-project work with `changes` from the
  effective version to the approved pending target. For gap issues and
  notifications use the saved comparison and selected `impact-apply` keys.
  When a project decider explicitly requests the work, cite the current
  `decision_input_id` on the binding (CLI `issue baseline bind --decision-input`)
  or in the apply plan. Without this source, isolated runs require an
  effective execution grant and a delegation covering the work. The
  execution task links to the originating input, including on retries.
  Inspect binding records, recorded actions and `activation_progress`
  before retrying missing steps. Check machine reports separately.
- Manual activation uses `POST /baseline/clauses/{id}/activate` with
  `clause_version_id`. The target must still be pending and meet its
  completion requirements. The Wiki Agent provides the same decision
  source as for proposals (CLI `clause activate PROJECT CLAUSE --version ID`
  with `--decision-input` or `--decision-reason`). Read the version in
  `clause get --output json` for `approved_by`, `activated_by`, their types,
  and any activation task, member instruction or rationale. Migration
  `9111_labrastro_wiki_authority` leaves older and automatic activations
  without an inferred signer.

## Agent navigation and summaries

- `GET /baseline/map` returns active page records with `depth` and `map`
  (UTF-8 bytes, estimated tokens at four bytes/token, incoming/outgoing link
  counts, page summary and H2 titles). With `page`, `map.sections` includes
  H1–H4 anchors, subtree size, structural counts (table, fenced code, C4, gate),
  inbound count, summary and explicit outbound links. H1–H3 write/comment
  anchors retain their existing rules; H4 is a read-navigation level only, never
  a `[[link#section]]` target.
- `GET /baseline/pages/{page}?navigation=true` returns `navigation` in the
  same page-map shape instead of the body for a current active page larger
  than 24 KiB, when no section is requested. Normal reads (including JSON and
  Markdown export) retain the full body. Repeat `section` to read several
  subtrees in one response; the revision metadata does not duplicate the full body.
- With `context=true`, normal reads add `context`: parent breadcrumbs, up to 20
  distinct explicit outgoing link target summaries, up to 20 inbound references
  (source section and snippet), three recent distinct source issues with their
  last change summaries, and the open thread count/first comment excerpt.
  A section read scopes links and threads to its subtree. Plain-text mentions,
  inline code and fenced code do not create relationships.
- `GET /baseline/impact?page=<slug>&section=<anchor-or-title>&depth=2` traverses
  up to 100 deduplicated reverse-link section nodes, with source and target
  anchors and depth, plus the target's open-thread count and at most 100
  related issues in unstarted/started lifecycle categories. The target section
  includes descendant anchors for both backlinks and open discussions.
  Archived targets return 404 `baseline_page_not_found`.

Migration 9081 creates `project_baseline_section_summary`; 9082 adds the unique
`(workspace_id, project_id, content_sha256)` concurrent index. It is a derived
cache, never a revision update. The SHA-256 covers each heading's own Markdown,
so changes to a different section do not invalidate its summary. Reads overlay
cached model summaries on the immutable WikiIndex skeleton; new or missing
entries have deterministic summaries immediately and no model is required.

**Model data flow:** if the existing `MULTICA_LLM_API_KEY` or
`MULTICA_LLM_BASE_URL` enables the configured model endpoint, Wiki create,
body-write and rollback asynchronously send a batch of only uncached section
hashes and bounded section text (heading/structural skeleton, first 1,000 and
last 500 runes, at most 2,000 runes per section). Each save submits at most 12
uncached sections in one request (at most 24,000 sample runes); remaining
sections use the structural fallback and can be filled by later saves. No
attachments are sent.
The job uses the configured model, a 10-second deadline, a global eight-job
ceiling, and cancellation of superseded page revisions. Missing, failed or
shed jobs always leave the structural fallback usable. Disable both environment
variables if policy prohibits sending Wiki text to the configured endpoint.

## Data model

Wiki pages and revisions (migrations 9039–9048 created them; 9067 wiped the test-only
legacy rows and evolved the shapes in place; 9068–9070 add the wiki indexes):

- `project_baseline_page`: `id`, `parent_id` (NULL = root,
  `CHECK (parent_id IS DISTINCT FROM id)`), `slug` (unique per project,
  `^[a-z0-9][a-z0-9_-]{0,62}$`, never a UUID shape, still occupied while
  archived), `title` (1–200 runes), `position` (dense 0..n-1 per sibling set
  including archived slots), `current_revision_id`, `last_revision_number`
  (monotonic allocator), `archived_at`, timestamps.
- `attachment.baseline_page_id` / `baseline_revision_id` (migrations
  9077–9078) bind rendered artifacts to a wiki page. Metadata is returned on
  the page read; the HTML body stays behind
  `GET /api/attachments/{id}/content`. Ownership is validated in application
  code (no foreign keys), and project/workspace deletion removes them in the
  same transaction.
- `project_baseline_revision`: immutable full snapshot per write — `page_id`,
  `revision_number` (> 0, unique per page), `revision_kind` ∈
  {create, content, rename, move, archive, restore, rollback}, structure
  snapshot columns (`title`, `slug`, `parent_id`, `position`, `archived_at`),
  `content_markdown` (≤ 1 MiB), `change_summary` (≤ 500), `base_revision_id`,
  `restored_from_revision_id`, `source_issue_id`, `created_by_*`, `created_at`.

`project_engineering` (configuration, legacy decider column, milestone definitions stored in `stages` / `current_stage` columns for wire compatibility) is unchanged. Migrations `9083`–`9084` add `project_engineering_issue_milestone` (`workspace_id`, `project_id`, `issue_id`, `milestone >= 1`, `updated_at`) with unique concurrent index `idx_engineering_issue_milestone (workspace_id, project_id, issue_id)` to decouple project-level milestones (`M1..Mn`) from sub-issue `issue.stage` barriers. Reads inner-join `issue` on `(workspace_id, project_id)` so deleted or moved issues drop out automatically without touching issue handlers. No foreign keys; project/workspace deletion cleans up dependents (including `project_engineering_issue_milestone`) in application transactions. Summary writes take the existing workspace lifetime and project share locks in that order, so late asynchronous jobs cannot recreate deleted cache entries.
Indexes: `idx_project_baseline_doc_id` (kept name), `idx_project_baseline_revision_id`
(kept), `idx_project_baseline_page_slug` (unique, 9068),
`idx_project_baseline_revision_page` (unique, 9069),
`idx_project_baseline_revision_activity` (9070).

### Invariants (locked by tests)

- **I1** every visible page's `current_revision_id` is its newest revision.
- **I2/I2a** revisions are immutable; the **page row is the only live
  structure source**. New revisions snapshot the post-operation page row;
  structure fields never copy from older revisions and never write back.
- **I3** tree acyclic, depth ≤ 6, ≤ 500 unarchived pages, ≤ 200 siblings.
- **I3a** every sibling set (archived slots included) is dense 0..n-1 before
  each write commits. Passive shifts (another page's create/move/restore/
  rollback) update sibling page rows without creating revisions or consuming
  revision numbers.
- **I4** slugs are project-unique, archived pages keep theirs.
- Active current Markdown bodies total at most 32 MiB per project; writes
  exceeding the budget return `422 baseline_too_large`. Engineering JSON
  requests are capped at 4 MiB. A stale write more
  than 20 revisions behind returns `409 baseline_conflict`. Migration 9080
  rollback refuses to discard any revision over 64 KiB; shorten or explicitly
  retain those revisions before attempting downgrade.
- **I5** comment data never enters Project Context, `tree` or page reads.

## Page artifacts

Large rendered artifacts (the `likec4 build --output-single-file` canvas) live
as attachments, never in `content_markdown`: the page keeps the `.c4` source
and one ```html src="architecture.html"``` fence whose body is a one-line
fallback hint. `POST /api/upload-file` accepts `baseline_page_id` (required for
this owner) and optional `baseline_revision_id`; both must belong to the
project the caller can see, and the revision must belong to that page. Other
owner fields (`issue_id`, `comment_id`, `task_id`, …) remain unchanged.

A page artifact has exactly one owner: `baseline_page_id` cannot be combined
with `issue_id`, `comment_id`, `chat_session_id` or `task_id`, and the
Issue/Chat/Comment claim queries all exclude page-bound rows, so a private
wiki artifact cannot be adopted by another entity. Uploads take the same fixed
lock order as engineering writes: workspace share lock, project row
(`FOR UPDATE`), the permission-bearing member rows (sorted by `user_id`; for an
agent run both the task originator/accountable user and the agent owner), then
project-member rows. The transaction revalidates those principals' workspace
membership, private-project access, task/agent liveness, and the page/revision
before the insert. Member removal and project deletion either land
first (and the revalidation refuses, removing the stored object) or wait until
the attachment commits.
Deletion collects the stored URLs before the metadata transaction and removes
the objects after it commits.

`GET /baseline/pages/{page}` returns every artifact ever bound to the page,
oldest first. Readers resolve a fence by bare filename against the newest
upload, exactly like Issue and Chat; the same-name row with the latest
`created_at` wins. `baseline get` never inlines the artifact HTML (the fence
keeps its one-line fallback hint), so no HTML enters an agent's context. The
inline text preview limit (`MULTICA_MAX_PREVIEW_SIZE`, 8 MiB default, 16 MiB
maximum) is sized for a ~3.7 MiB LikeC4 single-file canvas.

## Write model

Every page write except `create` carries `base_revision_number` (the version the
author read). Writes run inside the project row `FOR UPDATE` lock:

- **Full-page content**: rebases when every revision in `(base, current]` is
  `rename` or `move`; otherwise 409.
- **Section write/delete**: rebases when the window has no
  `archive`/`restore`/`rollback` **and** the target section subtree is
  byte-identical in base and current; the edit merges onto current content.
- **Rename**: rebases when the window has no `rename`/`archive`/`restore`/
  `rollback`.
- **Move**: rebases when the window has no `move`/`archive`/`restore`/
  `rollback` and the page's parent is unchanged since base.
- **Archive/restore/rollback**: strict CAS — stale base is always 409.

Conflict body: `{code: "baseline_conflict", error, current: {revision_number,
kind, created_at, created_by_type, created_by_id, change_summary,
source_issue_id?}}`; clients resubmit with `current.revision_number` as the
new base (never bypass the lock). Writes on archived pages return 409
`baseline_page_archived`; archived pages only accept `restore` or a full
rollback.

Tree guards: 409 `baseline_slug_taken` / `baseline_page_cycle` /
`baseline_page_has_children` (non-leaf archive without `recursive`) /
`baseline_parent_archived`; 422 `baseline_tree_too_deep` /
`baseline_tree_too_large` / `baseline_too_large` / `baseline_content_invalid` /
`baseline_section_ambiguous`; 404 `not_found` / `baseline_section_not_found`;
409 `engineering_disabled` gates all writes.

Rollback restores vN as a new revision: full snapshots restore body, title,
slug, parent and a clamped position (validating slug/cycle/depth/parent and
ending unarchived); `content_only` keeps the live structure. `restored_from_revision_id`
points at vN.

Server change summaries default to 新建页面 / 整页更新 / 更新小节「X」 /
删除小节「X」 / 改名 / 移动 / 调整顺序 / 归档 / 恢复 / 回滚到 vN when the
optional `change_summary` is empty. `source_issue_id` must belong to the
project.

## Links, search, activity

`[[target]]`, `[[target#section]]`, `[[target|display]]`, `[[#section]]`,
`[[milestone:N]]` (and legacy `[[stage:N]]`, both resolved as `kind: "milestone"`) parse through a goldmark AST walk (code never links). Targets
resolve slug → unique unarchived title → project-unique section anchor; results
are `resolved`, `ambiguous` (with candidates) or `missing`. Forward `links`,
`backlinks`, search and Project Context share one per-request symbol table, so
both directions agree by construction; the shared golden fixture
`server/internal/engineering/testdata/wikilinks.json` runs in Go and vitest.

Search filters unarchived pages by `strpos` over lowercased title/body, maps
hits to sections and returns ±60 rune snippets (`match: title|section|body`).
Only the CLI consumes the activity feed, which includes archived pages.
The overview derives the page count and latest update from active pages in
`/baseline/tree?sections=false` and refreshes on `project_baseline:changed`.

## Project Context

`appendEngineeringProjectDescription` adds a `### 工程管理` section with a
2,000-rune budget. It reports `当前主攻里程碑：M<N>`, `交付里程碑：尚未划分（常驻基线模式）`
or `交付里程碑：M1..M<N> 已全部完成`. When milestones exist, an issue claim
also reports `本单归属里程碑`. A configured `推进方针` follows.

The directory lists active pages in preorder through depth three as
`slug 标题 vN`. Root pages include up to 120 runes of H1/H2 titles. Extra
pages collapse into `另有 K 页`. An empty Wiki shows `当前 Wiki 尚无页面`.
The footer points to `map`, `get`, `impact` and `write --base`, with setup hints
when pages or milestones are missing. Discussions stay out of the claim.
Read failures leave the original description unchanged.


## Obsidian Vault

`GET /api/projects/{id}/baseline/export.zip` returns `application/zip` with
`Content-Disposition: attachment` and `Cache-Control: no-store`. An active parent
can have both `Parent.md` and `Parent/` at the same level. Title-based filenames
are made portable and deduplicated within each folder. Attachments are stored
under `assets/`. Wikilinks point to resolved note paths. Export adds only
`labrastro_slug` to user frontmatter and leaves aliases intact. Import removes
reserved `labrastro_*` keys, resolves paths back to page slugs and binds referenced
assets to pages. On the same project, unchanged export filenames preserve the
original titles. Existing siblings retain their relative order, with new pages
appended at the end.

`POST /api/projects/{id}/baseline/import` accepts `multipart/form-data` with:

- `file` containing a Vault ZIP
- `dry_run` as a query or form boolean, defaulting to false
- Optional `change_summary` (up to 500 characters) and `source_issue_id` (an issue
  UUID in the same project)

The response includes `ok`, `dry_run`, `summary`, `changes`, `warnings` and
`errors`. The summary counts created, updated, restored and unchanged pages,
uploaded and reused attachments, and final active page count, depth and
Markdown bytes. A change contains its `action`, `vault_path`, `slug`, `title`,
`parent_slug` and attachment names, with base and next revision numbers when
applicable. Warnings and errors contain `code`, `path` and `message`.

Validation failures return `ok: false` with HTTP 200 for a dry run and HTTP 422
for execution. Unsafe archive paths return HTTP 422 in either mode. Archives
are limited to 128 MiB compressed, 256 MiB expanded, 4,000 entries, 1 MiB per
Markdown page plus up to 64 KiB of archive metadata, and 64 MiB per attachment. The resulting Wiki is limited to 500
active pages, six levels, 200 siblings and 32 MiB of active Markdown.

An import matches by stable slug first, then by a unique title under the same
parent. A matched archived page is restored, and edits append a snapshot to
existing history. Files missing from the Vault leave existing pages in place.
The write is atomic. If the project changes while the server prepares an
import, the request returns HTTP 409 (`baseline_changed`) and can be previewed
again.
