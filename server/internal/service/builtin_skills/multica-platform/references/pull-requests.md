# Pull requests

See [issues.md](issues.md#pr-linking) for PR linking and code handoff.

## Check a delivery under Project Engineering

Use these checks when applicable to the project and delivery. For requirements,
Wiki settings or an unsupported CLI flag see [project-baseline.md](project-baseline.md).
If a required flag is missing, pause for a matching CLI and daemon upgrade.
Never drop a version check or substitute an audited check for a preview.

### Investigate missing boundary evidence

Run `multica issue boundary-check get ISSUE --pr PR --output json`.
Compare the repository, head, base and C4 revision. Follow each finding's
`missing_basis` and `recovery_action`. Check ownership with
`multica project baseline c4 components PROJECT --path PATH`. Binding
candidates are suggestions. A coverage gap is independent of review approval.

To save a new report from the committed PR head, run
`multica issue boundary-check run ISSUE --pr PR --worktree . --base-sha BASE`.
For native analysis use `--head-sha HEAD --changed-files FILE` in place of
`--worktree .`. Include supporting manifests and resolved imports. Supply
`imports: []` only after verifying there are none. Read the report again.

### Record and verify a decision

Start with `multica issue verdict list ISSUE --output json`. Match the linked
PR in `patches` and keep its head and base and the top-level
`contract_snapshot_sha256` for the review. Only the actual reviewer records
their decision. With workflow handoffs, use the assigned review step
(`in_review`) for review and the QA step (`qa`) for QA. Comments alone do
not register verdicts.

```bash
multica issue verdict record ISSUE --pr PR --head-sha HEAD --base-sha BASE --contract-snapshot-sha256 DIGEST --stage primary_review --verdict approved --patch-file reviewed.diff --output json
```

Use `--contract-snapshot-sha256=""` for an empty digest. Supply a diff covering
the reviewed files or repeat `--reviewed-path`. Use `re_review` for a follow-up
review and `qa` for QA. Reserve `--test-passed-ref` for explicitly attesting
passing tests with this issue's comment or attachment UUID. General
`--evidence-ref` does not attest a pass.

Read `list` again. Match PR ID, stage, head, base and digest in `items`, then
verify signer, decision, paths, evidence, `latest`, `validity=valid` and no
source mismatch. `verdict_recorded` means the write succeeded despite an
output failure. Do not repeat it. For `verdict_outcome_unknown`, look up the
original decision before considering any retry. For `verdict_rejected`, resolve
the refusal first. A changed comparison or contract needs fresh review.
To identify affected paths and clauses, compare the previous verdict with
the current patch using the actual delta, even if empty.

```bash
multica issue verdict list ISSUE --since VERDICT_ID --patch-file delta.diff --head-sha HEAD --base-sha BASE --output json
```

Read `incremental_recheck_paths`, `affected_clauses` and `scope_incomplete`
before deciding the review scope. For a requested QA recheck, use the request
verdict ID with `--recheck-of` and cover all requested paths.

### Preview a transition or merge

```bash
multica project engineering release-policy get PROJECT --output json
multica issue release-check ISSUE --preview --pr PR --output json
multica issue release-check ISSUE --preview --target-status qa --output json
multica issue release-check ISSUE --history --output json
```

`--preview` reads current evidence without auditing, moving, scheduling or
merging. Omit both target flags for `done`. Omitting `--preview` runs a formal
check and records a `check_*` audit unless the mode is `off`. Neither operation
executes the transition or merge. `--history` alone reads earlier decisions.
Check it first if a formal check loses its response.

Read `missing_items` and their `recovery_action` even when `allowed` is true.
Observe and warn can allow gaps. Enforce can return `release_gate_blocked`
with JSON and a nonzero exit. Only a human project decider can change the
policy with `project engineering release-policy set`. Resolve missing evidence
without relaxing the requirements.

## PR merge status

When every PR linked to an issue has merged, the workspace's
`settings.pr_merge_status` selects the resulting status: `none` keeps the
current status; an allowed started/done status key moves it there. An absent
setting defaults to `done`. Closing keywords only establish links; a title or
branch link participates in the same merge rule. Omitting `Closes` does not
prevent a linked issue from moving after merge.

Check Settings → Code and the issue's keep-status option before relying on
automatic advancement. Open/draft PRs and PRs closed without merging prevent
advancement. Changing the setting or reopening an issue does not replay past
merges; subsequent PR events evaluate it again.

Migration `551_pr_merge_status` pins `none` for workspaces with the old switch
off, or linked PR history with no merged PR or a merge without a closing
keyword. Workspaces with no PR history, or only keyword merges, retain the
default. An explicit target is preserved. Old clients' off/on switch maps to
`none`/`done`; an unchanged legacy switch must not erase a custom target.

## Joined wakeups

Joining requires the claiming daemon's `joined-wakeups-v1` capability. An older
daemon receives its original run and the wakeup is queued separately, so the
instruction is not silently lost. Disabling a rule withdraws its unclaimed
input from a joined run without cancelling unrelated work on that run.
