---
version: "v0.130.0"
allowed-tools: Bash, AskUserQuestion
description: Assign issues to a branch or remove them from it, using the IDPF framework.
argument-hint: "[#issue...] [--branch <name>] [--add-ready] [--remove] [--confirm-remove] [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
Assign issues to a branch.
## Arguments
| Argument | Required | Description |
|----------|----------|-------------|
| `#issue...` | No | Issues to assign (`42` or `#42`), typed bare |
| `--branch <name>` | No | Branch to assign to. Omitted → the only open branch, or with 2+ open the one whose tracker carries `active` (see Implicit Branch) |
| `--add-ready` | No | Assign every unassigned issue in Ready |
| `--remove` | No | Remove the issues from their branch (shows them first; see CONFIRM_REMOVE) |
| `--confirm-remove` | No | Complete a removal after confirmation |
| `--help` | No | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js assign-branch`, report its output, and STOP.
**Retired:** a positional `[branch/name]` is rejected with a message naming `--branch`; `assign-branch.js` refuses it before any mutation, nothing assigned.
## Workflow
```bash
node .claude/scripts/shared/assign-branch.js "$ARGUMENTS"
```
## Handling "NO_BRANCH_FOUND" Output
No open branches exist. The script also outputs **CONTEXT:** (last version, issue labels, user input) and **SUGGESTIONS:** (`number|branch|description`), e.g.:
```
NO_BRANCH_FOUND
SUGGESTIONS:
1|patch/v0.15.1|Next patch version (bug fixes only) (recommended)
2|release/v0.16.0|Next minor version (new features)
```
1. Parse SUGGESTIONS into branch options
2. Use `AskUserQuestion` to let the user select a branch: `(recommended)` option first, descriptions included, "Other" allows a custom name
3. Create the selected branch:
   ```bash
   gh pmu branch start --name "<selected-branch>"
   ```
4. Re-run the original assign-branch command with the new branch
Example: AskUserQuestion with options "patch/v0.15.1 (Recommended)", "release/v0.16.0" → `gh pmu branch start --name "patch/v0.15.1"` → re-run.
## Implicit Branch (no `--branch`)
With issues or `--add-ready` and no `--branch`, the script resolves the target (#3160):
| Open branch trackers | Result |
|---|---|
| Exactly one | That branch, `active` or not — reported `Using current branch: <name>` |
| Two or more, exactly one labeled `active` | The active tracker's branch — reported `Using active branch: <name>` |
| Two or more, zero or 2+ labeled `active`, or label lookup failed | **Nothing is assigned.** Prints `BRANCH_AMBIGUOUS: <reason>` and the open branches to stderr and **exits non-zero** |

Explicit `--branch` always wins; a resolved branch passes the same open-tracker check as a named one. On `BRANCH_AMBIGUOUS`, report the open branches and ask which one via `AskUserQuestion`, then re-run with `--branch <name>`. Never pick one yourself.
**Why fail, not exit 0:** `/work --assign` once misread a usage print as success. It now passes the checked-out branch; this fallback serves direct `/assign-branch #N` and `--add-ready` only.
## Handling "CONFIRM_REMOVE" Output
`--remove` is two invocations. The first prints the affected issues, `CONFIRM_REMOVE`, a JSON payload `{issues, epicSubIssues}`, and the completing command:
```
CONFIRM_REMOVE
{"issues":[2801],"epicSubIssues":[]}

To complete: node .claude/scripts/shared/assign-branch.js 2801 --confirm-remove
```
Present the listed issues via `AskUserQuestion` (irreversible — no record of the branch is kept). On confirmation run that command; declining ends with nothing mutated.
`--confirm-remove` removes and prints `{removed, total, results}`, exiting non-zero if `removed < total`. Each result has `ok`, `operations` (completed only) and `error` for any that failed.
**An issue no open tracker claims is reported, not guessed** (`resolveTrackerForIssues` maps from the tracker side): it has label and status cleared and operations say `no branch tracker found for #N (nothing to unlink)` — never a claimed unlink.
## Normal Output
If branches exist, report the result directly.
## Errors
| Error | Cause | Resolution |
|-------|-------|------------|
| `Issue #N is a branch tracker and cannot be assigned.` | Target carries the `branch` label. Exits non-zero before any mutation. | Target the sub-issues instead, or enumerate them with `gh pmu sub list`. |
| `"X" is not an open branch. No issues were assigned.` | `--branch` matches no open tracker. Exits non-zero before any mutation. | Re-run with a listed open branch, or omit `--branch`. |
| `BRANCH_AMBIGUOUS: <reason>. No issues were assigned.` | No `--branch`, 2+ open trackers, not exactly one `active`. Exits non-zero before any mutation. | Ask which listed branch, then re-run with `--branch <name>`. |
| `` `[branch/name]` is no longer accepted by /assign-branch — use `--branch` instead. `` | A slash-bearing positional token — a bare branch, or a slash command such as `/work` in trailing chat text. Exits non-zero before any mutation. | Pass `--branch <name>`, or re-invoke with only the issue numbers. |

**Why slash tokens are refused (#2554, #3030):** shape-based detection once took `/work` in trailing text as the branch; any positional slash token is now refused before lookup, writing no branch field.
