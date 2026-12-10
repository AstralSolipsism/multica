# Project baseline Wiki

Projects with Engineering enabled keep specs and architecture in a baseline Wiki,
not workspace docs. Check `enabled` first, then map before reading whole pages.

## Read first

```bash
multica project engineering get <project-id> --output json  # check enabled
multica project baseline map <project-id>                   # add --page <slug> for sections
multica project baseline get <project-id> --page <slug> --section "<a>" --section "<b>"
multica project baseline get <project-id> --page <slug> --output markdown > ./page.md
multica project baseline impact <project-id> --page <slug>  # 1-2 hop callers and active issues
```

Default text reads show a section map over 24 KiB (use `--section` or `--full`),
and normal text reads append 1-hop footnotes. Export whole-page edits with
`--output markdown` (version on stderr) or JSON `content_markdown` so footnotes stay out.

## Write

```bash
multica project baseline write <project-id> --page <slug> --base <N> --content-file ./page.md --summary "why"
multica project baseline lint <project-id> --output json    # read-only check after edits
multica project baseline comment show <project-id> --thread <uuid> --with-section
multica project baseline comment reply <project-id> --thread <uuid> --content-file ./reply.md
```

Saves publish immediately. Pass the revision you read as `--base <N>` on `write`,
`rename`, `move`, `archive`, `restore` and `rollback`, with `--summary` (and
`--source-issue` when tied to an issue); see `--help` for flags, `create`, `search` and `export`.

Exit `3` is a conflict: re-read, check `diff`, and merge — never bump `--base` to
overwrite. If a write fails or times out (exit `1`), check `history` before retrying.
In page comment threads, only an explicit `@agent` or `@squad` mention wakes an agent.
