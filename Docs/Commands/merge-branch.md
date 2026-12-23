# /merge-branch

Merge the current feature branch to main with gated validation checks.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `--skip-gates` | No | Emergency bypass — skip all policy gate checks. Does **not** skip the mergeability gate |
| `--dry-run` | No | Preview actions without executing |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/merge-branch
/merge-branch --dry-run
/merge-branch --skip-gates
```

## Key Behaviors

- Use this for feature/fix branches without version tagging; use `/prepare-release` for versioned releases with a CHANGELOG and git tag
- Gate 1: no uncommitted changes; Gate 2: tests pass; Gate 3: PR must be approved before merge
- **The tests gate runs your declared test suites.** It runs every suite the project declares in `framework-config.json`, in full, and reports each command on its own line, continuing past a failure so one pass never hides another. Any command that does not pass fails the gate, including one whose test runner is missing. Suites marked manual-only or left out of the sweep are listed as not run. When nothing is declared, or the declaration cannot be read, the gate summary reports that as a gap, never as a pass
- Pushes branch, creates PR to main, checks mergeability, waits for user approval, merges, then deletes the branch
- **Checks GitHub's status before pushing.** Before the branch is pushed, `/merge-branch` reads GitHub's public status page and prints any of the components it depends on (Git Operations, API Requests, Issues, Pull Requests, Actions) that are not fully operational, plus any active incidents with their latest update. If one of those components is degraded you are asked **Proceed** or **Stop**; *Stop* ends the run with nothing pushed and no PR opened. Otherwise it continues without asking — including when the status page could not be reached, which the report notes is not the same as an all clear. The check is advisory and never blocks on its own
- **Mergeability gate:** right after the PR is created and *before* you are asked to approve it, GitHub is asked whether the PR can merge. `MERGEABLE` continues; `CONFLICTING` reports the PR's changed files and stops without requesting a review or attempting a merge; an indeterminate answer is retried up to 5 times (2s apart) and then warns and continues rather than blocking. This is why a conflicting branch is reported in seconds instead of after someone has reviewed a PR that could never have merged
- The mergeability gate is exempt from `--skip-gates`: that flag waives policy gates such as approval and tests, but an unmergeable PR cannot merge no matter who approves it
- On `CONFLICTING`: rebase onto `main` or merge `main` into your branch, resolve, push, and re-run — the PR stays open
- **Announces the merge and the branch deletion to every peer before it happens.** Other sessions in this working directory are told first, since nothing after that point can be taken back. It is a forced broadcast: every reachable session gets it, including a running `/overwatch`, even when `broadcast` is off. Only turning messaging off entirely suppresses it. The announcement is advisory: a failed send is reported and the operation continues.
- **Resilient merge.** The PR merge re-reads the PR after any failed attempt, retries transient GitHub failures with backoff, and falls back to GitHub's REST merge endpoint once the GraphQL attempts are exhausted. A PR that turns out to have merged despite a lost response counts as merged. A non-transient failure (not mergeable, a conflict, a required check, the branch head changed) stops at once with the reason and error reported verbatim; it is never retried by hand or forced with `--admin`. One case is re-run once: when the merge call succeeded but the PR's state could not be read afterwards, the same merge command runs again, and a PR that did merge is then reported as merged; a second unreadable state stops
- If a branch tracker issue exists, it is closed after merge
- After merging, checks `.workstreams.json` for workstream context and updates metadata if applicable; warns if sibling workstreams are still active. If `.workstreams.json` cannot be read (unparseable, or an unsafe branch name), the error is reported verbatim and the rest of the workstream step is skipped; the merge itself has already completed
- Extension points available at `pre-gate`, `gates`, `post-gate`, `post-pr-create`, `post-merge`, `post-close`
