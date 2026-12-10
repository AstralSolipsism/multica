# Project Engineering baseline Wiki

Check `multica project engineering get <project-id> --output json` for `enabled`.
When enabled, formal project baselines belong in this Wiki, not workspace docs.
Below, commands are relative to `multica project baseline`; use each command's `--help` for all flags.

## Read and inspect

- `map <project-id> [--page <slug>] [--output json]`: project summary map or detailed page/section map with sizes, links and summaries.
- `get <project-id> --page <slug> [--section "<s1>" --section "<s2>"] [--revision N] [--full] [--output text|markdown|json]`: read a page, selected sections or a historical revision. Sections match titles or anchors; repeat the flag to read multiple sections of one page.
- Default text reads show a navigation map instead of the body for current whole pages over 24 KiB (use `--section` or `--full` to read them). Text body reads include a version header and one-hop context footnotes.
- For a lossless whole-page export/edit/write round trip, use `get --page <slug> --output markdown` (version header on stderr) or the JSON `content_markdown` field, never text output.
- `impact <project-id> --page <slug> [--section "<s>"] [--depth 1|2]`: trace incoming wiki-link impact and active related issues; depth defaults to 2.
- `lint <project-id> [--page <slug>] --output json` or `lint --dir <dir> --output json`: read-only diagnostics of links, diagrams and boundary gates.
- `search <project-id> "<query>" [--limit N]`: search titles and bodies.
- `export <project-id> [--dir <dir> | --single-file <file>]`: export Markdown snapshots with YAML metadata.

## Write and revision history

Pages publish immediately (human and agent parity). All existing-page mutations below require the current revision number as `--base N`; use `--summary "<change>"` and `--source-issue <identifier-or-UUID>` to record provenance.

- `create <project-id> --title "<title>" [--slug <slug>] [--parent <slug>] [--after <slug>|first] [--content-file <file>]`: publish v1.
- `write <project-id> --page <slug> --base N [--section "<s>" | --delete-section "<s>"] [--content-file <file>] [--attachment <file>]`: replace the whole body by default, or replace/delete one section by title or anchor. Content is required except for deletion; attachments are repeatable.
- `rename <project-id> --page <slug> --base N [--title "<title>"] [--slug <new-slug>]`: change title and/or slug.
- `move <project-id> --page <slug> --base N [--parent <slug> | --root] [--after <slug> | --first]`: change parent or sibling position.
- `archive <project-id> --page <slug> --base N [--recursive]`: soft-delete; slug remains reserved.
- `restore <project-id> --page <slug> --base N [--recursive] [--parent <slug>]`: restore, optionally including descendants archived in the same batch.
- `rollback <project-id> --page <slug> --to N --base M [--content-only]`: restore a historical snapshot as a new revision (content and structure by default).
- `diff <project-id> --page <slug> --from N [--to M]` and `history <project-id> --page <slug> [--limit N] [--before N]`: inspect changes and revision provenance.

Content and attachment files must be inside the current directory; Markdown input is UTF-8.
Exit codes: 0 success; 1 request/output failure (write result may be indeterminate — check history before retrying); 2 invalid input or request; 3 HTTP 409 `baseline_conflict` (re-read, inspect diff and merge before retrying with the new base; never just bump `--base`).

## Page discussions

- `comment list <project-id> --page <slug> [--state open|resolved|all]`: list passage threads.
- `comment show <project-id> --thread <uuid> [--with-section]`: read a thread and optionally current section Markdown.
- `comment create <project-id> --page <slug> [--quote "<passage>"] [--section "<s>"] --content-file <file> [--issue <id>]`: anchor a new thread by quote or section.
- `comment reply <project-id> --thread <uuid> --content-file <file>`: reply.
- `comment resolve <project-id> --thread <uuid>` / `comment reopen <project-id> --thread <uuid>`: change thread state.
- Discussion commands support `--output json`; only explicit agent/squad mentions wake agents.
