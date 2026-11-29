# Pull requests

See [issues.md](issues.md#pr-linking) for PR linking and code handoff.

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
