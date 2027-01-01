---
version: "v0.134.0"
description: Start working on issues with validation and automatic task extraction, using the IDPF framework.
argument-hint: "#issue [#issue...] | --issues <N,N> | --status <status> [--assign] [--wait] [--reopen] [--no-review] [--unreviewed] [--agents N] [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
# /work
Hybrid shell — arguments, prerequisites, errors. Execution logic is `.claude/rules/08-work-execution.md` (auto-loaded), never restated here.
## Prerequisites
- `gh pmu` extension installed; `.gh-pmu.json` in repository root
- Issue assigned to a branch (`/assign-branch` first, or `--assign`)
## Arguments
| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes (one of) | Single issue number (`#42` or `42`), worked in a framework worktree by a spawned `idpf-implementer`; an epic or branch tracker works every remaining sub-issue |
| `#issue #issue...` | | Several issue numbers (`#42 #43 #44`): a selection, two or more members run at once through the concurrent plan (rule 08 Step 6) |
| `--issues <N,N>` | | The same selection, comma-separated (`--issues "42,43"`) |
| `--status <status>` | | All issues in the given board status (`--status backlog`), run as a selection. A name the board does not have stops before any work and lists the board's statuses (`STATUS_NOT_ON_BOARD`) |
| `--assign` | No | Assign issue(s) to current branch before starting work |
| `--wait` | No | Wait for pending CI to pass before starting work |
| `--reopen` | No | Move an In review/Done issue back to `in_progress`; without it `/work` refuses it (`ALREADY_IN_REVIEW`/`ALREADY_DONE`) and moves nothing |
| `--no-review` | No | Skip the independent review this run, in every mode: the Merge-Back Review Gate's Tier 3 (Tiers 1–2 still run), or the Step 4g review of an issue worked inline; the skip is reported |
| `--unreviewed` | No | Waive the clean-review requirement this run (never reviewed, changed since review, or unresolved findings); each waived issue and its state is reported. Not `--no-review` |
| `--agents N` | No | Agents of any kind at once (implementers, reviewers, fix cycles) and unit-test runs. Applies on its own: no other flag is needed. Sized once per run, at start: a whole number used as typed, held within 1–8 with a warning (`AGENTS_CLAMPED`); no `--agents` or a non-whole value (`AGENTS_INVALID`) → sized from this machine: CPU cores and free memory, less the recorded `maxAgents` of each other live session running `/work`, held within 1–8, or 3 when CPU and memory cannot be read (rule 08 Step 1); a session with no run record costs nothing, one whose record cannot be read counts as one. The run report names the count, its source (`flag`, `probe` or `default`) and the other sessions counted in one `Agents:` line: the end-of-run summary of a run of two or more issues, a single-issue run's report, and the halt report `next-steps` or `merge-back` prints. The run prints that line after Step 1, before any issue is worked (the preamble's `announce`); with no Agent tool it announces the inline path and no count. Never an error |
| `--help` | No | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**Removed flags:** `--concurrent`, `--nonstop` and `--inline` are no longer needed — every run works its issues through `idpf-implementer` agents, two or more at once, no STOP between members; a session with no Agent tool works inline on its own. Each is still accepted and the run goes on as if it were absent; the preamble reports one `REMOVED_FLAG` notice per flag (e.g. `--nonstop is no longer needed — /work always runs this way.`). Relay each notice; it is never an error.

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js work`, report its output, and STOP.

**`add #N to work` (#4531):** `add #N [#N…] to work [--assign] [--reopen]` (e.g. `add #12 #13 to work --assign`) adds issues to the `/work` run in progress, found from its rolling run state (`.tmp-rolling-<tracker>.json`, `.tmp-rolling-<tracker>-selection.json`) not marked `ended`. `--assign` and `--reopen` mean what the matching `/work` flag means; no new run starts.

**`add #N to work` replies** (nothing queued): no run in progress → `There is no /work run in progress to add #N to, so nothing was queued.` and `To start one: work #N`; `add to work` with no issue number → `No issue number was given, so nothing was queued.` and `Usage: add #N to work`.

**Admission (#4532):** the running run admits or refuses each issue through its run state at its next scheduling decision, never mid-merge. Admitted: the same gates as any member (rule 08 Step 3-i), then waits behind members it overlaps or depends on; one waiting on a run-last tail member follows it into the tail, as does one with no declared scope or a `**Depends on:**` the run cannot see done. Refused: reported with its reason, the run unchanged.

**Refusals by issue** (remedy in parentheses): not found (check the number); closed (reopen it first); an epic or branch tracker (`TREE_IN_BATCH` — `work #N` alone once this run ends; a branch tracker with `--assign` is `BRANCH_TRACKER_NOT_ASSIGNABLE` — add its sub-issues); unassigned without `--assign` (`add #N to work --assign`); in review or done without `--reopen` (`add #N to work --reopen`); `test-plan` or `qa-required` (`/review-test-plan #N` or `/qa #N`).

**Refusals by the run:** already a member (`ALREADY_MEMBER` — nothing to add; one the selection review gate excluded: resolve its review state, then `work #N` after this run); run ended (`RUN_ENDED` — `work #N`; a finished run awaiting its final STOP still takes it).

**Refusals by the review state** (unless the run's `--unreviewed` waives it): never-reviewed (`/review-issue #N`, then add it again); findings-pending (`/resolve-review #N`, then add it again); stale-reviewed (`/review-issue #N --force`, then add it again — the same remedy `add #N to work` names; the run reviews a stale issue itself only once it is a member, at Step 3-i and Step 4h, and a refused issue is never one).

**Retired forms:** `all in <status>` is no longer accepted — reject it with a message naming `--status`, and do nothing else; `work-preamble.js` refuses it the same way. The `work all in <status>` trigger phrase is unchanged and routes to `/work --status <status>`.
## Execution Logic
Rule 08 defines:
- Phase 1 / Phase 2 task creation
- Step 1: preamble via `work-preamble.js`
- Steps 1, 1d, 1a, 1b, 1c, 2, 2a, 2b, 2b-ii, 2c, 3, 3-i, 3-ii, 3-iii, 3b, 4, 4a, 4b, 4d, 4e, 4c, 4f, 4g, 4h, 5, 6, 6a
- Review-State / Pre-Work Status / Sub-Agent Review / commit-per-deliverable gates
- Autonomous epic & branch tracker processing
- STOP boundary and post-STOP cleanup

Where each behavior is defined:
| Topic | Owning step |
|---|---|
| Redirect | Rule 08 Step 1 (`context.redirect`: `test-plan` → `/review-test-plan`; `qa-required` → `/qa` for a single issue). The report format is below |
| Branch sync | Rule 08 Step 1c (`branch-sync-check.js`, once per invocation) |
| Concurrent mode | Rule 08 Steps 2c, 3 and 6; `{frameworkPath}/Reference/work-execution-conditional.md` §§ Step 2c, Step 3 and Step 6 |
| Review-State Gate | Rule 08 Step 3, per issue; Step 2b-ii up front for an epic, a branch tracker, or a selection of two or more issues |
| Peer announcements | Rule 08 Step 3 (event 1, after both gates) and Step 6 (event 2, inside the STOP sequence) |

**Redirect report** (format left to this shell by rule 08 Step 1): `#$ISSUE carries the `<label>` label — handing off to <context.redirect>.` For `test-plan`:
```
#$ISSUE carries the `test-plan` label — handing off to /review-test-plan.
The six approval gates are evaluated by its Step 5a rollup, not worked as acceptance criteria.
```
Reasoning per directive: `{frameworkPath}/Reference/work-execution-rationale.md`, under the step it explains.
## Error Handling
**STOP errors** (preamble `ok: false`; nothing moved): `WORKTREE_HOOK_MISSING` (no settings layer registers the `WorktreeCreate` hook — register it; not raised under `--no-agent`), `NO_TRACKER` (no open tracker — `/create-branch` or `/switch-branch`), issue not found, no branch assignment (`NO_BRANCH`), `gh pmu` failure, `ALREADY_ASSIGNED` (different branch), `WORKSTREAM_CONFLICT` (use `/assign-branch`), `BRANCH_TRACKER_NOT_ASSIGNABLE` (assign sub-issues instead), `ASSIGN_FAILED` (`--assign` could not assign the issue to the current branch — the message names why), `STATUS_NOT_ON_BOARD` (`--status` names a status the board does not have — the message lists the board's statuses), `STATUS_CONFIG_UNREADABLE` (`.gh-pmu.json` has no readable `fields.status.values`, so `--status` cannot be checked), `ALREADY_IN_REVIEW`/`ALREADY_DONE` (pass `--reopen`), `SUB_ISSUE_LOAD_FAILED` (sub-issue enumeration failed), `ALL_MEMBERS_FAILED` (every batch member failed — report each error).
**Member skipped, run continues:** `TREE_IN_BATCH` (epic or branch tracker in a batch — run it alone); `SUB_ISSUE_STATUS_UNREADABLE` (sub-issue board status unreadable — named, not worked; re-run once `gh pmu view` succeeds).
**Non-blocking warnings:** `REMOVED_FLAG` (`--concurrent`, `--nonstop` or `--inline` passed — one notice per flag; the run continues as if it were absent), `AGENTS_CLAMPED`, `AGENTS_INVALID`, `AGENT_COUNT_PROBE_FAILED`, `AGENT_COUNT_REGISTRY_UNAVAILABLE` (agent count — rule 08 Step 1), `RUN_RECORD_UNWRITTEN`, `RUN_RECORD_NOT_REMOVED` (the run record), `NO_ACCEPTANCE_CRITERIA_SECTION`, `EMPTY_ACCEPTANCE_CRITERIA_SECTION` (reported, issue worked as one unit), PRD tracker not found, framework file missing, issue already in_progress.

**End of /work Command**
