# Agent folders: reading and organizing

Use this when a task asks how agents are organized, or to tidy that
organization: which folder an agent or squad sits in, creating or renaming
folders, or moving agents and squad folders into place. It covers
`multica agent folder`. Creating or editing an agent definition is in
[agents.md](agents.md); squad roster, leader and handoff rules are in
[squads.md](squads.md).

## How the tree is shaped

The workspace shares one tree of **custom folders**: the folders someone
creates and names. Every unarchived squad also appears as a **squad folder**
named after the squad and identified by the squad ID. A squad folder holds
the squad's agent members, read-only: membership is changed through squads,
never here, and a squad folder cannot contain custom folders.

An agent can appear in several places at once: inside every squad it belongs
to, and — separately — inside one custom folder when it has been placed
there. It appears at the root only when it has neither a squad nor a custom
placement.

## Reading

```bash
multica agent folder tree --full-id
multica agent folder tree --output json
```

`tree` defaults to an indented view with short IDs (`--full-id` for full
UUIDs): custom folders marked `[folder]`, squad folders marked `[squad]`,
archived agents marked `[archived]`, and the agents at the root listed last.
JSON keeps the server's `folders`, `placements` (`agent_id` → `folder_id`)
and `squads` (`squad_id`, `name`, `parent_id`, `agent_ids`) and adds `agents`
(`id`, `name`, `archived_at`) plus `root_agent_ids`, the agents shown at the
root. Run it before any write: it is where every reference below is copied
from.

## Writing

```bash
multica agent folder create --name Design
multica agent folder create --name Review --parent Design
multica agent folder update Design/Review --name Reviews
multica agent folder update Design/Reviews --parent Other
multica agent folder update Other/Reviews --root
multica agent folder delete Reviews
multica agent folder move <agent> <another-agent> --folder Design
multica agent folder move <agent> --root
multica agent folder move-squad <squad> --folder Design
multica agent folder move-squad <squad> --root
```

A **folder reference** (`<folder>`, `--parent`, `--folder`) is a full UUID, a
unique UUID prefix of at least four hex characters, a case-sensitive path from
the root such as `Design/Review`, or a workspace-unique folder name. An
**agent or squad reference** is a full UUID, a unique exact name, or a unique
UUID prefix. A duplicated name lists every match with its ID, and the path
for folders. Disambiguate a folder by path; an agent or squad has no path, so
use a unique UUID prefix or its full ID, both copied from `tree --full-id`.
A squad folder is never a valid `--folder` or `--parent` value.

Create requires `--name`; without `--parent` the folder is created at the
root. Update requires `--name`, `--parent` or `--root` and changes only what
you pass: `--root` moves the folder to the root. Delete removes only the
folder — its direct subfolders, agents and squad folders move up one level,
and nothing is removed from any squad.

Move requires exactly one of `--folder` or `--root`. It resolves the
destination and **all** agents or squads before the first write; an unknown
or ambiguous reference causes zero writes, and duplicates are moved once.
`--root` clears the custom placement: an agent that belongs to a squad keeps
appearing in that squad's folder. Writes then run one at a time and stop at
the first failure; nothing is retried automatically.

## Results and failures

All commands accept `--output table|json`. `tree` defaults to a table; every
other command defaults to JSON. A successful move returns
`{updated:true,folder_id:<uuid-or-null>,agent_ids:[...]}` (`squad_ids` for
squads).

A refusal comes in two shapes. An unknown or ambiguous reference — a name
matching two different IDs — is found before the first write: the command
exits nonzero with the reason as its error text, writes nothing and prints
no report. The same ID given twice is not ambiguous; it is moved once. A
failed read, or a refused create, update or delete, prints the server's
error object and exits nonzero. Read the fields it actually carries: the
folder routes send `error`, `code` and `retryable`; other routes may send
`error` alone.

A move that fails once writing has started exits nonzero with one JSON
report, even in table mode: `updated:false`, the completed IDs, and `failed`
holding the failed ID, `error` and, for an HTTP failure, `status` and the
server's error object as `response`, read the same way. When it carries
`code`, that names the refusal: `forbidden`, `not_found`, `name_conflict`,
`folder_cycle`, `invalid_name`. Completed moves stay applied. After a
timeout, a 5xx or a malformed response the failed item's result is unknown:
read the tree before explicitly retrying.

The server enforces the rules; the CLI only resolves references. Workspace
owner, admin and member manage custom folders. Moving an agent requires its
owner or a workspace owner/admin; moving a squad folder requires the squad
creator or a workspace owner/admin. Folder names are 1–255 bytes without
surrounding whitespace or control characters and unique among siblings
(case-sensitive); squad names do not count. Archived squads cannot be moved,
and system agents cannot be placed.
