# /sync-branch

Reconcile the current branch with its upstream after seeing what diverged.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| — | | Takes no arguments; always the current branch and its configured upstream |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/sync-branch
```

## Key Behaviors

- Runs `branch-sync-check.js --assess` and presents the derived analysis before asking anything: fork point, each side's commits with the issues they reference and their board status, paths both sides changed, locally modified files the remote also changes, the last recorded pull, and the assessment described below
- Stops before integrating anything when the upstream needs an upgrade on this machine: a higher `frameworkVersion`, or a `projectSkills` entry whose `.claude/skills/<name>/` directory is not here. The report names the version change and each missing skill and says to upgrade through Praxis Hub Manager, then run `/sync-branch` again. `frameworkPath` is not compared, an unparseable version is a warning rather than a stop, and self-hosted repos are exempt
- Offers at most one operation, behind a single question: a fast-forward, a rebase onto the upstream, or a move of the branch to the upstream commit
- A rebase conflict aborts, reports the conflicting paths and stops; the tree is left as it was. A rebase git will not start is reported with git's message
- No rebase is offered or run while there are uncommitted tracked changes
- Locally modified files that the incoming commits also change are reported and asked about before any rebase or fast-forward; the command never stashes, discards or reverts them
- Never forces, never merges, never runs `git reset --hard`, never pushes; `ahead` reports that the push belongs to `/done`
- If an operation is denied or blocked, it prints the commands for you to run and does not try another way
- Reachable with no issue in flight, which is the case the startup hook's `/done` pointer could not cover

## The Assessment

On a `behind` or `diverged` branch the analysis asks whether this checkout holds anything the upstream does not already have. It changes no working file, index entry or branch.

Each locally modified file, and each file your local commits changed, is reported as:

| State | Meaning |
|-------|---------|
| `identical` | The upstream tip holds exactly this content |
| `earlier` | The upstream held it at some point since the fork, or it is the fork's own version left unchanged |
| `differs` | Anything else |

Untracked files the upstream adds are included, also inside new folders, and so are ignored files and files marked assume-unchanged or skip-worktree.

A local commit is **superseded** when it is not a merge commit, changes at least one file, and every file it changes ends `identical` or `earlier`. Every other commit is **unique**: what cannot be proved superseded is treated as your work.

A trial merge (`git merge-tree`, git 2.38 or later) predicts conflicts. When it predicts one, the paths are named and the rebase is not the recommended option. The trial merge joins the two tips once, while a rebase replays your commits one at a time, so a rebase can still conflict after a clean prediction; it is then aborted.

## Moving to the Upstream Commit

When every local commit and uncommitted change is superseded, the recommendation is to move the branch to the upstream commit. After one question, the command runs these steps as one chained command and stops at the first that fails:

1. Check that the branch and HEAD are still what was analyzed
2. Save the local commits to `refs/backup/sync-branch/<branch>/<time>-<sha>/commits`
3. Commit staged edits, then unstaged edits and untracked files, and save the result to `.../edits`. When there are both, the staged commit is saved to `.../staged` as soon as it is made
4. Check that those commits hold exactly what was analyzed, so anything staged or edited since then stops the sequence here
5. Move the branch with `git reset --keep`, which git refuses if it would overwrite a local change

The paths of untracked files are listed in a file under `.git/sync-branch/`, which the analysis writes, so the command stays short however many there are.

The commands need a POSIX shell: Git Bash on Windows, not PowerShell or cmd. If the run is denied or blocked, you are given the whole chained command; run it as one command, so that a failed step still stops the rest.

To undo a completed move, run `git reset --keep` on the `edits` ref (the `commits` ref when there were no edits), then `git reset` on the `commits` ref to turn the saved edits back into uncommitted changes. The command prints these lines with the real ref names. If a step fails, `git reset <commits ref>` puts the branch back and keeps your files. When something was staged, the printed line is `git reset --soft <commits ref>`, which also keeps the index; where a `staged` ref was created, `git reset -q <staged ref> -- :/` then puts the staged version back in the index.

Commit hooks run on the saving commits; a hook that rejects them stops the sequence before the branch moves. The move is not offered when anything is unique, while a merge, rebase, cherry-pick or revert is in progress, or when an ignored file differs from what the upstream adds.
