# `multica project baseline` — baseline wiki CLI

OL-1329 turns the baseline CLI into the write surface for the tree wiki.
Humans and agents share identical permissions; every page write except `create`
requires the revision number the author read (`--base`), and the server
auto-rebases orthogonal changes (a rename never blocks a body edit; different
sections merge). The command group keeps its historical name
`multica project baseline`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | success |
| 1 | failure or indeterminate result (inspect state before retrying) |
| 2 | usage error, or HTTP 400 / 404 / 422 |
| 3 | 409 `baseline_conflict`: re-read with `tree` / `get`, merge, retry with the new `--base` |

Lint uses the read-only exit contract [below](#read-only-lint).

## Commands

| Command | Purpose | Key flags |
| --- | --- | --- |
| `tree <pid>` | page tree with slugs, titles, `vN`, depths and H2/H3 outlines | `--no-sections`, `--output text\|json` |
| `map <pid>` | high-density page/section navigation | `--page <slug>` (optional), `--output text\|json` |
| `impact <pid>` | 1–2-hop incoming Wiki-link impact and active related issues | `--page <slug>`, `--section "<小节>"`, `--depth 1\|2` (default 2), `--output text\|json` |
| `get <pid>` | read one page / section / historical revision | `--page <slug>`, repeatable `--section "<小节>"` (one across-page selector without `--page`), `--revision N`, `--full`, `--output text\|markdown\|json` |
| `create <pid>` | create a page (publishes `create` v1) | `--title`, `--slug`, `--parent`, `--after`, `--content-file`, `--summary`, `--source-issue` |
| `write <pid>` | whole-page or section write, optionally binding page artifacts | `--page`, `--base N` (required), `--content-file` (alone or with `--section`), `--attachment <path>` (repeatable), `--delete-section`, `--summary`, `--source-issue` |
| `rename <pid>` | change title or slug | `--page`, `--base N`, `--title`, `--slug`, `--summary`, `--source-issue` |
| `move <pid>` | change parent or order | `--page`, `--base N`, `--parent <slug>\|--root`, `--after <slug>\|--first`, `--summary`, `--source-issue` |
| `archive <pid>` / `restore <pid>` | soft delete / undo (slug stays reserved) | `--page`, `--base N`, `--recursive`, `--parent` (restore only), `--summary`, `--source-issue` |
| `history <pid>` | revisions with kinds (create/content/rename/move/archive/restore/rollback) | `--page`, `--limit`, `--before` |
| `diff <pid>` | structure metadata diff (title/slug/parent/position/archived) plus section-level body diff | `--page`, `--from N`, `--to M` (defaults to current) |
| `rollback <pid>` | restore vN as a new revision | `--page`, `--to N`, `--base M`, `--content-only`, `--summary`, `--source-issue` |
| `activity <pid>` | project-wide recent changes, archived pages included | `--limit`, `--before` |
| `search <pid> "<q>"` | title/body full-text search with section snippets | `--limit` |
| `lint [<pid>]` | check links, architecture diagrams and boundary gates | `--dir <export-dir>` (instead of pid), `--page <slug>`, `--output text\|json` |
| `export <pid>` | export flat Markdown for offline lint or an Obsidian Vault | `--format flat\|obsidian`, `--dir <path>`, `--single-file <path>` (flat), `--zip <path>` (Obsidian) |
| `import <pid>` | preview or import an Obsidian Vault | `--dir <path>` or `--zip <path>`, `--dry-run`, `--summary`, `--source-issue`, `--output text\|json` |

`--attachment` results are reported on stderr in text mode; with
`--output json` the write response grows `attachments` (the uploaded
attachment objects) and, when some uploads fail, `attachment_errors`
(`filename`, `error`). Stdout stays a single JSON object even on partial
failure; the command exits 1 and names the failed files.

`--content-file` reads a regular file inside the current directory only
(`filepath.IsLocal` + `os.OpenRoot`, in-directory symlinks allowed), capped at
1 MiB of NUL-free UTF-8. `--attachment` uses the same directory confinement
and caps at the server's 100 MiB upload limit; every attachment is read before
the page write commits, so a bad path never leaves a new revision behind. `--source-issue` accepts an `OL-xxx` identifier or a
UUID; the server validates it belongs to the project. Writes never auto-retry.

## Read a baseline efficiently

```bash
multica project baseline map <pid>
multica project baseline map <pid> --page architecture
multica project baseline get <pid> --page architecture --section "分层" --section "边界"
multica project baseline impact <pid> --page architecture --section "分层" --depth 2
```

The default output of `get` is now text. A current active page larger than
24 KiB switches to its section map instead of printing the full body; use
`--section` for focused reads or `--full` to opt into full text. At or below
24 KiB text reads show the whole body. Text and JSON expose one-hop explicit
Wiki-link summaries, backlinks, recent source issues and open discussion
warnings. `--output json` without section selectors always retains the full
body. For lossless file round-trips use explicit `--output markdown`:

```bash
multica project baseline get <pid> --page architecture --output markdown > architecture.md
```

Markdown stdout contains only the selected Markdown bytes (with the version
header on stderr), and `export` keeps its existing format. The map uses cached
model summaries where available and a deterministic structural outline otherwise.

## LikeC4 views

The Wiki revision owns the model. Its `likec4` and `c4` Markdown fences form
one source in document order. Validate a full Markdown draft before publishing
with the usual `write --base` command. Diagnostics use one-based page lines and
columns. Validation exits 1 for missing or invalid models.

```bash
multica project baseline c4 validate <pid> --page architecture --content-file architecture.md
multica project baseline c4 inspect <pid> --page architecture --revision 3 --view index
multica project baseline c4 diff <pid> --page architecture --from 2 --to 3
multica project baseline c4 export <pid> --page architecture --revision 3 > snapshot.c4
```

The export is a read-only snapshot with a revision and source hash header.
Copy a view from the Wiki canvas into an issue or chat to pin its page UUID,
revision and view in a `c4-view` fence. Viewing the latest revision leaves the
original reference intact. Element metadata can link clauses with `clause`
or `clauses` values such as `BR-4` or `domain-model#BR-4`.

The API image includes Node 24 and the locked LikeC4 compiler. For local
development, use Node 24 or newer with npm. Both `make setup` and
`make up C=api` install the compiler when needed. If starting Go directly,
run `npm ci --prefix server --ignore-scripts` at the repository root first,
then start the server from `server/`. The first compilation starts one
worker per server process. It serves one isolated model at a time and exits
after a minute of inactivity. Compilation requires no repository access.

### Component ownership

```bash
multica project baseline c4 components <pid> --component shop.api.orders --page architecture --revision 3
multica project baseline c4 components <pid> --path api/orders/create.go
multica project baseline c4 components <pid> --clause BR-4
```

Choose one filter or omit all three to list the model. The canvas and
`GET /api/projects/{id}/baseline/c4/components` also accept a free-text `query`.
Use `page` (slug or UUID) and `revision` (page-local number) to pin the lookup.
The optional `kind` parameter mirrors the CLI filter. `component` looks up a
fully qualified name, `clause` a key or UUID, and `path` a repository-relative
path or exact test entry. This distinguishes a directory from a component
with the same name.

Free text checks the current declarations and then former names before
trying path ownership. A bare word must match a declared path exactly.
Use `./README` or `--path README` to include a root mapping. The longest
matching directory wins.
`pkg:` prefixes use a separate package namespace. Duplicate owners and paths
outside the repository are configuration errors.

Each item separates the requested declaration (`paths`, `contract`, `tests`,
`clauses`) from `current_fqn` and `current_paths`. A rename requires a new
element of the same kind taking over the entire path set in one transition.
History skips invalid intermediate models. An invalid requested or latest
model still returns HTTP 422.
The last revision containing the original name is
`last_verified_revision_number`. Deleted references have no current paths.
`historical_prs` lists each visible issue and merged PR pair once, even
when the issue is bound to multiple clauses on the same component.
Test entries come from `metadata.test` and can be copied without
running tests or reading the repository.

## Typical loop

```bash
multica project baseline map <pid>                        # outline + current vN per page
multica project baseline get <pid> --page architecture --section "分层"
multica project baseline write <pid> --page architecture --section "分层" \
  --content-file ./edit.md --base 5 --summary "补充分层规则" --source-issue OL-1304
# bind the compiled LikeC4 canvas to the page (repeatable)
multica project baseline write <pid> --page architecture --base 5 \
  --content-file ./architecture.c4.md --attachment ./architecture.html
# exit code 3 → someone else published; merge and retry with the new --base
multica project baseline history <pid> --page architecture
multica project baseline diff <pid> --page architecture --from 5
multica project baseline rollback <pid> --page architecture --to 5 --base 7
```

## Passage discussions

All commands start with `multica project baseline comment` and take `<pid>`.
They support `--output text|json`; comment writes do not take `--base`.

| Command | Flags |
| --- | --- |
| `list` | `--page <slug-or-id> [--state open|resolved|all]` (default open) |
| `show` | `--thread <uuid> [--with-section]` |
| `create` | `--page <slug-or-id> (--quote "rendered passage" [--section "title-or-anchor"] | --section "title-or-anchor") --content-file ./comment.md [--issue OL-x]` |
| `reply` | `--thread <uuid> --content-file ./reply.md` |
| `edit` | `--comment <uuid> --content-file ./edit.md` |
| `delete` | `--comment <uuid>` |
| `resolve` / `reopen` | `--thread <uuid>` |

Comment files use the same directory-confined UTF-8 reader, limited to 4000
code points (16000 bytes). Quotes must uniquely match rendered section/page
text; ambiguous or missing quotes return exit 2. `show --with-section`
returns current own-section Markdown, not descendants or a stale snapshot.

Only explicit agent/squad mentions outside code in a new comment/reply enter
dispatch. Ordinary comments, human mentions, `@all`, edits and resolution do
not create an Issue, Issue comment or task. `woke` reports accepted and blocked
targets independently of the saved comment. A blocked result can be retried by
posting a new explicit mention. See [the comment contract](labrastro-baseline-comments.md).

## Read-only lint

```bash
multica project baseline lint <project-id> --output json
multica project baseline export <project-id> --dir ./docs/baseline
multica project baseline lint --dir ./docs/baseline --page architecture
```

Supply exactly one project ID or `--dir`. Online lint reads the active `/tree`
and `/pages/{slug}` endpoints; offline lint reads the exported `.md` files in
one directory, without credentials or network access. Both use the same checker.
`--page <slug>` filters diagnostics after checking the complete snapshot: it
includes that page's diagnostics and conservation mismatches involving its
parent or direct children. An unknown page is a usage error.

Directory input follows the same working-directory confinement, UTF-8 and
regular-file checks as `--content-file`. Export headers contain `slug`, `title`
and an optional `parent` **slug**, preserving the page tree without database
IDs. Missing parents, cycles, duplicate slugs and malformed frontmatter are
rejected. Older exports without `parent` remain readable as root pages; export
again to check their parent/child boundaries. Use the directory export, not
`--single-file`. Locations are 1-based lines in the Markdown body (excluding
export frontmatter), matching online diagnostics.

### Obsidian Vault exchange

```sh
multica project baseline export <project-id> --format obsidian --zip handbook.zip
multica project baseline export <project-id> --format obsidian --dir ./handbook
multica project baseline import <project-id> --dir ./handbook --dry-run --output json
multica project baseline import <project-id> --zip handbook.zip --summary "Update the handbook"
```

Open the exported directory, or unzip the archive and open its directory, as an
Obsidian Vault. Preserve the `labrastro_*` metadata when moving or renaming
notes so imports can match them to existing pages and append to their history.
Inspect `--dry-run` for the page and attachment changes before applying them.
Import paths are resolved inside the current directory.


The checks are deterministic:

- Unlinked leaf pages other than the first root are reported as non-blocking
  `wiki_orphan_page` warnings (never affect save or exit status).
- Wiki links use the same slug/title/section resolver and Markdown exclusions as
  previews and backlinks. Missing or archived targets, missing sections and
  ambiguous page titles are errors. `[[...]]` in a fence is a warning: put
  navigation immediately below the diagram. Native Mermaid `node[[label]]`
  subprocess shapes are exempt.
- `likec4` and `c4` fences are valid architecture source (an empty one is an
  error). Deep structure rules stay in the skills toolchain; lint only accepts
  the fence and keeps Mermaid page checks unchanged for older pages.
- A ```` ```html src="name.html" ```` fence must name one bare `.html`/`.htm`
  filename. Online lint cross-checks it against the page's `attachments`
  metadata (`html_attachment_missing`); offline `--dir` lint can only check the
  reference shape, so export pages and run online lint before publishing a
  canvas.
- Mermaid `flowchart` / `graph` diagrams allow at most seven business nodes.
  Node text is limited to 36 CJK characters total and 22 per line (Latin text
  counts half); HTML tags do not count and `<br>` separates lines. Requirement
  IDs, SQL `table.column` / typed-column patterns, code line references and
  numbered steps are errors, as are edge-label ellipses. Hexadecimal `fill`,
  `stroke` or `color` in `style`, `classDef` or `linkStyle` is an error for **all**
  Mermaid diagram types. A flowchart page must link to each active direct child
  outside fences.
- A parent node ID matching a direct child's slug is reconciled with that
  child's matching **top-level subgraph ID**, treating `-` and `_` alike.
  Incoming and outgoing external peer sets must match separately; repeated
  internal fan-out to the same external peer is allowed. Diagnostics name the
  missing/extra peers and direction. Children without that container expansion
  are not subject to conservation checks.
- A section opts into boundary gates only when it contains a Markdown list and
  its heading contains `门规`, or its list has at least two bold field labels.
  It must contain `对外开口`, `唯一记忆事实`, `死守底线`, `外部默认前提`.
  `死守底线` needs a nonempty `反例：...` in its item/sublist or an explicit
  violation condition (for example, `若取消后又成交，则判为违规`). Ordinary
  paragraphs and BDD lists are unaffected. This checks structure and markers,
  not the semantic adequacy of a claimed counterexample.

The Mermaid topology reader handles classic node shapes, quoted/Markdown
labels, semicolon-separated statements, chains, `&` fan-out, labeled solid,
dashed and thick arrows, bidirectional arrows, nested subgraphs and comments.
It does not replace Mermaid's renderer or validate visual layout. Unsupported
statements (for example `@{...}` node/edge attributes) produce
`mermaid_topology_unchecked` warnings and skip conservation for that diagram;
use simple statements to obtain a complete topology check. Unheaded edges
(`---`, `~~~`) have no incoming/outgoing direction.

`--output text` (default) prints locations, severity, stable diagnostic code and
message, then counts. `--output json` prints one object to stdout:

```json
{"ok":true,"error_count":0,"warning_count":0,"diagnostics":[]}
```

Each diagnostic contains `severity`, `code`, `page`, `section`, `line`, and
`message`. Errors use `wiki_link_missing`, `wiki_link_ambiguous`,
`child_navigation`, `mermaid_node_limit`, `mermaid_label_length`,
`mermaid_implementation_detail`, `mermaid_edge_ellipsis`, `mermaid_color`,
`boundary_conservation`, `gate_missing_field`, `gate_counterexample`, or
`page_content`. Warnings use `wiki_link_in_fence` or
`mermaid_topology_unchecked`. Output is sorted by page, line, code and message.

Lint's exit codes are **0** when `error_count == 0` (warnings allowed), **1** for
blocking diagnostics or any request failure (including HTTP 4xx), and **2** for
invalid arguments or local input. Request/input failures print their explanation
to stderr without a partial JSON result. Lint makes no writes and introduces no
validation gate into `create` or `write`; incomplete drafts remain saveable.
