# /destroy-branch

Safely abandon and permanently delete a branch — destructive operation requiring explicit confirmation.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `[branch-name]` | No | Branch to destroy (defaults to current branch) |
| `--force` | No | Skip confirmation prompt (use with caution) |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/destroy-branch
/destroy-branch feature/old-experiment
/destroy-branch release/v1.0.0-abandoned --force
```

## Key Behaviors

- **Cannot destroy `main` or `master`** — stops immediately with an error.
- Without `--force`, requires you to type the full branch name exactly to confirm — any mismatch aborts the operation.
- Deletes: local branch, remote branch (`origin/<branch>`), release artifacts in `Releases/<prefix>/<id>/`, and closes the tracker issue as "not planned".
- Shows unmerged commits and related artifacts before asking for confirmation so you know exactly what will be lost.
- **Workstream context.** When `.workstreams.json` exists and the branch is a planned workstream, the confirmation also lists epics that would lose their workstream assignment. Afterward the orphaned epics and reassignment options are reported. If `.workstreams.json` cannot be read (unparseable, or an unsafe branch name), the error is reported verbatim and that workstream step is skipped. Before deletion, destruction proceeds without workstream context; after deletion, nothing is persisted or reassigned. No `.workstreams.json` means no workstream step at all.
- **Unmerged commits are permanently lost** if not pushed elsewhere; recovery may be possible via `git reflog` within ~30 days.
- **Announces the destruction to every peer before it happens.** Other sessions in this working directory are told first, since nothing after that point can be taken back. It is a forced broadcast: every reachable session gets it, including a running `/overwatch`, even when `broadcast` is off. Only turning messaging off entirely suppresses it. The announcement is advisory: a failed send is reported and the operation continues.
- STOP — this action cannot be undone.
