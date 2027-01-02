# Project Engineering and baseline Wiki

Projects with Engineering enabled manage macro delivery milestones (`M1..Mn`) and
keep specs and architecture in a baseline Wiki, not workspace docs.

## Engineering config and milestones

If `## Project Context` includes `### 工程管理`, Engineering is enabled for this
project. Otherwise check `enabled` first with `project engineering get`; when
disabled, skip planning, baseline reads/writes and milestone bindings (writes and
milestone bindings return `409 engineering_disabled`, exit `1`).

```bash
multica project engineering get <project-id> --output json
multica project engineering milestone list <project-id> [--milestone <N>] [--issue <id-or-key>] [--output text|json]
multica project engineering milestone set <project-id> --milestone <N> --issue <id-or-key> [--issue <id-or-key> ...] [--output text|json]
multica project engineering milestone clear <project-id> --issue <id-or-key> [--issue <id-or-key> ...] [--output text|json]
```

- **Planning** — On enabled projects, human deciders and same-workspace task agents with project access can run `multica project engineering set <project-id> --mode-summary "..." --milestones-file plan.json`. The file replaces the whole list, e.g. `[{"milestone":1,"title":"Pilot","goal":"Ship the first order"}]`. Use `--clear-milestones` to remove all definitions.
- **Human controls** — Only human deciders can enable or disable Engineering or change `--current-milestone`. Agents should omit this flag. Workspace owners always qualify. The human Project Lead decides for the project. Without an eligible lead, that role falls to the human creator or the creating agent's owner. Both the lead and any fallback must be current non-guest workspace members. The `admin` role alone grants no decision rights. Unauthorized changes return `403` (exit `1`).
- **Issue milestone bindings**: workspace human members with project access and valid same-workspace `task_token` agents share equal read/write access to `milestone list|set|clear`, with `--issue` accepting UUIDs or issue keys. `list` takes an optional `--milestone` or single `--issue` filter. `set` and `clear` accept 1–100 `--issue` flags per call and require every issue to belong to `<project-id>` (`422 engineering_issue_project_mismatch` / exit `2` otherwise). Each issue binds to at most one positive milestone (`N >= 1`); `set` overwrites any prior binding. The Engineering board counts only explicitly bound issue nodes themselves.
- **Milestones vs sub-issue stages**: `project engineering milestone` (`M1..Mn`) is project-level macro delivery grouping and a human review gate; it never blocks or enqueues tasks automatically. `--stage <N>` on `multica issue create` or `multica issue update` (see `references/sub-issues.md`) applies only to sibling sub-issues under one `parent_issue_id`, driving automatic serial barriers (`via: stage`) and parent wakeups. The two mechanisms do not replace or bleed into each other.

## Link an issue to its requirements

Check the issue's bindings and the available versions. Use `context` to
compare today's preview with what each task received, including omitted
clauses. Distinguish active bindings from historical links and revision
sources. A restricted count means the list is incomplete.

```bash
multica issue baseline list ISSUE --output json
multica issue baseline context ISSUE --output json
multica project baseline clause list PROJECT --page SLUG --include-history --output json
```

For an authorized change, use `multica issue baseline bind ISSUE --clause KEY --relation follows`
for a requirement or `verifies` for verification. A `changes` binding requires
both `--basis-version` and `--target-version` (vN or UUID). Specify `--project PROJECT`
for a different target project. Use `unbind` with the matching relation,
clause and version filters to remove one link. Read back with `list`, including
after a timeout. For PR checks and evidence see [pull-requests.md](pull-requests.md).

## Manage the Wiki maintainer in chat

In private chat or the project's Lead chat, review the member's request,
standing delegation and latest corrections with `multica chat history`. Ask
only about ambiguity that changes the result. For each project run
`multica project wiki-agent get PROJECT --output json`. If `can_manage`, pass
the reviewed `current_input_id` and `binding_epoch`, including zero for a first assignment.

```bash
multica project wiki-agent set PROJECT --decision-input CURRENT_INPUT_ID --binding-epoch EPOCH --agent NAME
```

Use `--if-unbound` for vacancies only, `--clear` to remove, or just the
requested `--fact-sync-scope`, `--checkin-enabled` and
`--checkin-interval-seconds` changes. Combine changes for one project in one
call. Replacement resets the scope and disables checks by default. Read back
with `get`. Report applied, skipped and denied projects separately. For
`replayed`, the nested receipt describes the original result. Keep private
messages in their chat.

- Linked deliveries already appear in traceability. For a request to record
  receipts in the Wiki, resolve page and section names with `project baseline map`.
  Use exact `page#anchor` entries for the requested sections. Keep existing
  rules, including unmatched ones, unless asked to remove them. Pass the original
  `fact_sync_scope` JSON array from `get` as `--base-fact-sync-scope`. Repeat
  `--fact-sync-scope` once per entry in the resulting scope, preserving commas
  and spaces inside each value. Use `--fact-sync-scope=` alone with the original
  array to clear the scope. This stops only receipt writes.
- On conflict (409), read current settings and recheck the member's instruction.
  Never advance the epoch just to overwrite a concurrent change.
- After a timeout, server failure or unreadable response, run
  `multica project wiki-agent get PROJECT --decision-input MESSAGE_ID --output json`
  in the original chat. Compare the recorded request and result. A 404 can mean
  the chat is inaccessible. It does not prove the write failed. Never blindly
  resubmit or change the intent under the same message.

## Recover from a failed command

Check `multica version` and the exact subcommand's `--help`. Group help lists
inherited options such as `wiki-agent`'s `--output`. A help screen alone can
exit zero even for an unknown subcommand. Verify the expected JSON result.
If a required option is missing or reports `unknown flag`, stop the operation and
report the CLI and daemon for a coordinated upgrade. Keep `--decision-input`,
`--binding-epoch`, `--if-unbound` and reviewed version constraints intact.
Check support again and refresh the evidence before continuing.

Use the HTTP status and error code where available. For 403 verify the caller's
authority, for 404 verify the target and visibility, and for 400/422 correct the
input. Retry transient reads. For writes with unknown outcomes, check the
operation's receipt first. Exit codes vary by command family.

## Read baseline Wiki

Map first and read rules directly, even without a maintainer. To verify
sources on an existing issue, you can mention the listed Wiki maintainer
in a comment and keep the assignee. Assignments grant no special Wiki rights.

```bash
multica project baseline map <project-id>                   # add --page <slug> for sections
multica project baseline get <project-id> --page <slug> [--revision <N>] --section "<a>" --section "<b>"
multica project baseline get <project-id> --page <slug> --output markdown > ./page.md
multica project baseline impact <project-id> --page <slug>  # 1-2 hop callers and active issues
```

Default text reads show a section map over 24 KiB (use `--section` or `--full`),
and normal text reads append 1-hop footnotes. Export whole-page edits with
`--output markdown` (version on stderr) or JSON `content_markdown` so footnotes stay out.

## Write baseline Wiki

```bash
multica project baseline write <project-id> --page <slug> --base <N> --content-file ./page.md --summary "why"
multica project baseline lint <project-id> --output json    # read-only check after edits
multica project baseline comment create <project-id> --page <slug> --section <标题或锚点> --issue <OL-xxx|uuid>
multica project baseline comment bind <project-id> --thread <uuid> --issue <OL-xxx|uuid>
multica project baseline comment bind <project-id> --thread <uuid> --clear
```

Saves publish immediately. Pass the revision you read as `--base <N>` on `write`,
`rename`, `move`, `archive`, `restore` and `rollback`, with `--summary` (and
`--source-issue` when tied to an issue); see `--help` for flags, `create` and `search`.

Exit `3` is a conflict: re-read, check `diff`, and merge — never bump `--base` to
overwrite. If a write fails or times out (exit `1`), check `history` before retrying.

## Page discussion threads

In baseline Wiki comment threads, only an explicit `@agent` or `@squad` mention
wakes an agent. When woken, the platform routes the mention through a carrier
issue whose triggering comment carries the page, quoted passage, and thread UUID:

```bash
multica project baseline comment show <project-id> --thread <uuid> --with-section [--output json]
multica project baseline comment reply <project-id> --thread <uuid> --content-file ./reply.md
```

1. Read the thread and current anchored section with `comment show --with-section`.
2. If the discussion calls for a page update, write via `baseline write` with `--base <N>`, `--summary`, and `--source-issue <carrier-issue-id>`, then run `baseline lint`.
3. Post the substantive answer in the original Wiki thread via `comment reply --content-file` (UTF-8 file inside the working directory, 1–4000 characters).
4. Leave a concise outcome receipt in the carrier issue's triggering thread via `multica issue comment add` (matching `--parent` and `--content-file`, noting the new revision if edited) to close the loop.

## Authoring and sync

- **Frontmatter**: optional leading YAML with `tags` (classification) and `aliases` (wikilink targets); preserve any `labrastro_*` keys untouched.
- **Links**: cite pages with `[[slug]]` or `[[slug#section]]` to feed the page graph and `impact`, and cite milestones with `[[milestone:N]]` (`[[stage:N]]` remains accepted for backward compatibility). Avoid orphan pages and run `lint` after edits.
- **Embeds**: reuse cross-page rules via single-level `![[slug#section]]` (or `![[slug]]`) instead of copying prose; embed page attachments via `![[filename]]`.
- **Callouts**: `> [!type][+|-] [title]` renders collapsible callout blocks (`+` expanded, `-` collapsed).

```bash
multica project baseline export <project-id> --format obsidian --dir <path>  # nested tree, or --zip <path>
multica project baseline import <project-id> --dir <path> --dry-run          # or --zip <path>; drop --dry-run to apply
```

`export` defaults to `--format flat` (for offline `lint --dir`); `import` appends revisions only for changed or restored matches.
