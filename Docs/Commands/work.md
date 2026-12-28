# /work

Start working on one or more issues with branch validation, context gathering, and TDD dispatch. The execution logic lives in the auto-loaded execution rule at `.claude/rules/08-work-execution.md`.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes (one of) | Single issue number (e.g., `#42` or `42`), worked in a framework worktree by a spawned `idpf-implementer` agent. An epic or branch tracker works every remaining sub-issue in the same run |
| `#issue #issue...` | | Several issue numbers (e.g., `#42 #43 #44`): a selection, worked together with no STOP between members (see Running Several Issues) |
| `--issues <N,N>` | | The same selection as a comma-separated list (e.g., `--issues "42,43"`) |
| `--status <status>` | | All issues in a given board status (e.g., `--status backlog`), worked as a selection. A name the board does not have stops before any work and lists the board's statuses |
| `--assign` | No | Auto-assign issue(s) to current branch before starting |
| `--wait` | No | Wait for pending CI to pass before beginning work |
| `--reopen` | No | Work an issue that is already In review or Done by moving it back to `in_progress`. Without it, `/work` refuses such an issue and moves nothing |
| `--no-review` | No | Skip the independent review for this run, in every mode: the merge-back gate's independent reviewer (Tier 3; the mechanical checks and the parent's own read still run), or, for an issue worked inline because the session has no Agent tool, the review of its commits before In review. The skip is reported |
| `--unreviewed` | No | Waive the clean-review requirement for this run: work issues that were never reviewed, changed since their review, or have unresolved findings. Each waived issue and its state is named in the report. Not the same as `--no-review`, which skips the review of the finished commits |
| `--agents N` | No | How many agents of any kind may run at once — implementers, their reviewers and fix cycles share the cap — and how many test runs. Applies on its own: no other flag is needed. Every run is sized once, when it starts: a whole number is used as typed, held within 1–8 with a warning; with no `--agents`, or a value that is not a whole number, the count is sized from this machine — its CPU cores and free memory, less the agent cap of each other live Claude Code session running `/work`, held within 1–8, or 3 when CPU and memory cannot be read; a session running no `/work` costs nothing, and one whose run record cannot be read counts as one. The run report names the count, where it came from (`flag`, `probe` or `default`) and the other sessions counted on one `Agents:` line, which is also printed before any issue is worked. Never an error |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

**Removed flags:** `--concurrent`, `--nonstop` and `--inline` are no longer needed — `/work` always runs this way: every issue is implemented by an `idpf-implementer` agent, two or more issues run through one plan with no STOP between them, and a session with no Agent tool works inline on its own. Each is still accepted, so an old command line runs as if the flag were absent, and `/work` prints one line per flag saying so (e.g. `--nonstop is no longer needed — /work always runs this way.`). It is never an error.

**Retired forms:** `all in <status>` is no longer accepted; use `--status <status>`. The `work all in <status>` trigger phrase still works.

## Usage

```
/work #42
/work #42 #43 #44
/work --issues "42,43"
/work --status backlog
/work #42 --assign
/work #100
/work #100 --agents 2 --no-review
/work --status ready --agents 4
/work #42 --unreviewed
/work #42 --reopen
```

## Running Several Issues

An epic, a branch tracker, or a selection of issues you name — such as `/work #41 #45` or `/work --status ready` — is worked in one run, with members running at the same time when they cannot collide. The plan comes from what each member declares, and the run is one **rolling schedule**: a member starts as soon as an agent slot frees — at most `--agents N` run at once — and every member its `**Depends on:**` line names has merged back. There are no fixed groups to wait on, so a member never waits for an unrelated one to finish. When two members declare the same file, the later one waits for the earlier one to merge back, so they never run at once; two members that declare paths under the same always-protected pattern wait the same way, and a run whose members all overlap runs one member at a time. Paths declared in `framework-config.json` `concurrency` as accumulators or derived artifacts do not count as overlap. Anything the plan cannot prove safe — no declared scope, an unreadable protected-path list, or a dependency outside the run that is unreadable or not yet merged — goes to a **run-last tail**: each tail member starts only after every other member has finished, one at a time, and the run tells you why it was held back.

Every member — a tail member, or one left with nothing to run beside it, included — gets its own worktree and its own agent, which does only the TDD cycle there; `--agents 1` works them one at a time, still each through an agent. The framework creates each worktree from the tip of your branch through its own `WorktreeCreate` hook, so Claude Code's `worktree.baseRef` setting does not apply; the preamble checks that the hook is in place and reports where worktrees will branch from. The parent session keeps everything else: the review-state and status gates, the peer announcements, the merge back onto your branch, the status moves and the STOP. Before a member merges, the **Merge-Back Review Gate** checks its branch three ways — every commit carries `Refs #N` and nothing is left uncommitted, the parent reads the diff file by file, and an independent reviewer agent reads it again without the implementer's summary. A failed gate gets the fix cycles `reviewCycles` allows (2 by default, the same in every mode); a failure after the last one halts the run with the worktree kept for you. A single issue passes the same gate before its worktree merges back. Commits another session made on the branch in the meantime are reported, and do not halt the run on their own.

**STOP cadence — one STOP, at the end of the run.** Each member starts as soon as a slot frees and what it depends on has merged back; the tail follows every other member without stopping per member. Each member is reported as it reaches `in_review`, then one run summary closes the run. A hard stop — a merge conflict, a worktree that cannot be created, a gate that still fails after its last fix cycle, unresolved review findings, an end-of-run sweep failure the automatic fixes cannot clear — halts the run with every worktree kept and tells you how to resume.

**What a run needs:** the members merge back onto the current branch's tracker, so the branch needs an open tracker, and the `WorktreeCreate` hook must be registered; without either, `/work` refuses the run before any work (`NO_TRACKER`, `WORKTREE_HOOK_MISSING`) and names the remedy. A session with no Agent tool creates no worktrees, so it needs the tracker but not the hook. Every member's review state is checked before any agent starts. Issues that hand off to another command (a test plan, a QA issue) and epics or trackers in the list are left out of the plan and named. A selection run keeps its own run files, so it never collides with a run of the tracker itself.

**No sequential mode:** a plan whose every member fell to the tail still works each one through its own agent and worktree, one at a time, and names each member's cause. How to recover from a halt: [Workflow Guide, Stage 8](../01-Getting-Started/03-Workflow-Guide.md#stage-8-work-work) and [When Things Go Wrong](../01-Getting-Started/05-When-Things-Go-Wrong.md).

## Adding Issues to a Run in Progress

While a `/work` run is going, you can hand it more issues by typing a message of the form `add #N [#N…] to work [--assign] [--reopen]`. Name one issue or several, separated by spaces, commas or `and`. `--assign` and `--reopen` pass through and mean what they mean on `/work`: assign the issue to the current branch first, or take an issue already In review or Done back to `in_progress`. No new `/work` run starts.

```
add #12 to work
add #12 #13 #14 to work
add #12, #13 and #14 to work --assign
add #9 to work --reopen
```

The run in progress is found from its run state at the project root (`.tmp-rolling-<tracker>.json`, or `.tmp-rolling-<tracker>-selection.json` for a selection) while that state is not marked ended; the file a finished or halted run leaves behind does not count.

**No run in progress:** nothing is queued, and the reply names the command that starts one:

```
There is no /work run in progress to add #12 to, so nothing was queued.

To start one: work #12
```

**No issue number:** `add to work` with no issue number queues nothing and replies with the usage:

```
No issue number was given, so nothing was queued.

Usage: add #N to work
```

**How the run takes an added issue:** the running run admits or refuses each issue through its run state, at its next scheduling decision, never in the middle of a merge and without restarting. An admitted issue passes the same checks as any member — its branch assignment (or `--assign` first), its review state under the run's `--unreviewed`, and the move to `in_progress` (or `--reopen`) — then waits behind any running or waiting member whose files it overlaps or that its `**Depends on:**` line names. An added issue that waits on a run-last tail member joins the tail and follows it into the tail, since a tail member starts only after every other member has passed; an issue with no declared files, or a `**Depends on:**` the run cannot see done, joins the tail too.

An issue that cannot be added is reported with its reason, and the run continues unchanged. Each refusal, and what to do about it:

- **Not found:** no issue has that number — check the number.
- **Closed:** a closed issue is never worked — reopen it first.
- **An epic or branch tracker:** refused as `TREE_IN_BATCH`; a tree is never a member of another run — run it alone with `work #N` once this run ends. A branch tracker added with `--assign` is refused as `BRANCH_TRACKER_NOT_ASSIGNABLE` instead, since a tracker cannot be assigned to a branch — add its sub-issues.
- **Unassigned, without `--assign`:** the issue is not on the current branch — `add #N to work --assign`.
- **In review or Done, without `--reopen`:** its work is finished — `add #N to work --reopen` to work it again.
- **A `test-plan` or `qa-required` issue:** it is worked by its own command, never as a run member — `/review-test-plan #N` for a test plan, `/qa #N` for a QA issue.
- **Already a member:** refused as `ALREADY_MEMBER`; there is nothing to add. A member the selection review gate excluded is refused the same way — resolve its review state, then `work #N` once this run ends.
- **The run ended:** refused as `RUN_ENDED` — start a new run with `work #N`. A run that has finished its members and awaits its final STOP still takes an addition, and is reopened for it.
- **Not reviewed clean:** the issue was never reviewed (`/review-issue #N`), changed since its review (`/review-issue #N --force`), or has unresolved findings (`/resolve-review #N`); then add it again. Each of the three refuses it unless the run was started with `--unreviewed`, which waives the review state for every member.

## Key Behaviors

- **Hybrid shell + rule architecture**: the shell spec (`CommandsSrc/work.md`) covers arguments, prerequisites, and errors; the workflow lives in the auto-loaded rule `.claude/rules/08-work-execution.md` so it is always resident in context.
- **Two-phase task creation**: a single preamble task is created before routing; remaining workflow tasks are materialized only after the preamble confirms the workflow path (prevents orphaned tasks on redirect/early exit).
- Validates issue existence and branch assignment via `work-preamble.js`; stops with an error if the issue is unassigned (use `--assign` or `/assign-branch` first).
- **Branch sync check**: after the preamble and before the first commit, compares the branch with its upstream once per invocation. *Behind* with no overlapping local edits offers a fast-forward pull, and declining leaves the tree untouched. *Behind* with overlapping edits reports the paths and asks whether to continue or stop. *Diverged* reports and stops; recover with `/sync-branch`, or with `/done` on the issue still in review, then re-run `/work`.
- Detects epic issues (by label) and routes to epic sub-issue processing. Sub-issues are ordered by their `**Depends on:**` lines; where those leave the order open, the tracker body's `**Processing Order:**` decides, or ascending issue number when it has none. Sub-issues already in `in_review` or `done` are skipped.
- **Proposed work order** (epics and branch trackers): before the first sub-issue starts, `/work` reports the order it will use, what waits on what, and any order it suggests instead. When the suggestion differs you are asked once: accepting writes it to the tracker body's `**Processing Order:**`, declining writes nothing. A suggestion never places a sub-issue before one it declares a dependency on.
- **Nothing left to work:** when every remaining sub-issue of an epic or branch tracker is finished or `qa-required`, no agent starts. `/work` lists each one with why it was skipped (`/qa #N` for a QA issue), evaluates an epic's own acceptance criteria, and stops.
- **Who implements**: each issue's acceptance criteria are implemented by a spawned `idpf-implementer` agent in its own worktree, while the main session keeps the gates, the issue's board status and the STOP. A session with no Agent tool works each issue inline, one at a time, and says so once. To change the model or effort an `idpf-*` agent runs with, set `agents.<name>` (`model`, `effort`) in `framework-config.json`; an unset value keeps the agent's default.
- Follows RED-GREEN-REFACTOR TDD cycle: one commit per AC (or per grouped deliverable) using `Refs #N` before moving to the next AC — this commit-per-deliverable gate is mandatory.
- **Review-State Gate**: before the first acceptance criterion of an issue is worked — and independently for each sub-issue of an epic or branch tracker — the issue's review state is classified, and a clean review is required before work starts. *Never reviewed* or *changed since review*: `/work` reviews the issue itself first, through one `idpf-issue-reviewer` agent, and moves no status until the review passes; a clean result continues to work, findings are handled as below, and a failed review stops the issue. *Reviewed with findings unresolved* stops and offers `/resolve-review #N` (accepting hands off with the status unchanged). *Reviewed clean* and *indeterminate* proceed without prompting. Declining stops too; only `--unreviewed` waives the requirement, and the report names each waived issue and its state. On an epic, a branch tracker or a selection of issues, every member is classified up front: the unreviewed ones are reviewed first (the count is reported before any review runs), then one question covers the members with unresolved findings.
- **Pre-Work Status Gate**: before the first acceptance criterion of any issue is worked, re-verifies the issue is `in_progress` and moves it if not. Keyed to that workflow moment rather than to spawning an Agent, so it fires identically whether work happens inline or via a sub-agent, and fires again for each sub-issue of an epic or branch tracker as its turn begins.
- **Sub-Agent Review Gate**: after any Agent returns, re-reads every modified file to verify changes match the current AC. Agent summaries and passing tests do not satisfy this gate — file content must be read. For an issue an `idpf-implementer` agent worked, that read happens at merge-back, over the whole diff, not after each commit.
- After all ACs pass, checks each criterion: auto-verifiable ACs are checked off, unverifiable ACs (manual/external) are automatically extracted to `QA: ...` sub-issues without prompting.
- Appends a "Files Changed" section to the issue body, categorized by Added/Modified/Deleted and Source/Tests.
- **Independent review before In review**: a read-only reviewer (an `idpf-diff-reviewer` agent) that never sees the implementer's summary reviews the issue's own `Refs #N` commits against its acceptance criteria, its declared files and the charter, and posts its findings as a comment. A *fail* gets the fix cycles `reviewCycles` in `framework-config.json` allows (2 by default, the same in every mode); a *fail* after the last one stops before In review. A finding outside the acceptance criteria, or still flagged after the fix cycles, is filed as a bug only when its priority-rubric class is at or above the rubric's file threshold; the rest is logged in `Construction/Code-Reviews/` and listed in the review comment. For an issue an agent worked, this review is the merge-back gate's Tier 3, and it is not repeated: when an issue is worked alone, only its commits outside that review's range, such as a later sweep fix, are reviewed before In review. An issue worked inline is reviewed in full at that point. Set `workReview` in `framework-config.json` to `always` (the default) or `off` — it governs every one of these reviews; `--no-review` skips it for one run. A skipped review is always reported, never counted as a pass. When a framework agent type such as `idpf-issue-reviewer` or `idpf-diff-reviewer` is not available in the session, the same brief runs as a `general-purpose` agent and the fallback is reported once per run.
- **Full-suite regression sweep** runs between Step 4c and Step 5 to catch cross-cutting regressions scoped per-AC tests miss: once for an issue worked alone, and once at the end of the run, after the last member merges back, when several issues run at once. It runs every verification command the project declares in `framework-config.json` (`testing.suites[]`, `verificationCommands`, or the single `testCommand`) and reports each one separately as `passed`, `tests failed`, `prerequisite failed` or `runner not found`. `runner not found` means the runner's executable is missing on this machine, so the fix is to install it. For an issue worked alone, any non-passing verdict blocks the move to `in_review`. In a run of several issues the members are already in `in_review` when the sweep runs: a failing test that one member clearly owns is fixed automatically, up to the fix-attempt limit (2 by default; `/nonstop-config` changes it), and the sweep runs again; a failure no single member owns, or one still failing at the limit, halts the run. When nothing is declared, the gap is reported and the sweep does not run.
- **Review re-check before In review**: if a reviewed part of the issue changed while it was being worked — its acceptance criteria or its declared files, for example — `/work` reviews the issue again before moving it to `in_review`. Findings are handled as at the start of work: they stop a single issue and halt a run already under way. The lines `/work` itself records in the body do not trigger this.
- Moves each issue to `in_review` and then **STOPS** once, after the last issue of the run — waits for user to say "done" or run `/done #N`.
- A run of several issues has no STOP between them; what halts it, and how to resume, is under Running Several Issues.
- **Never** use `--force` to bypass unchecked AC boxes on issues you implemented this session; verify ACs properly via Step 4 instead.

## Errors

**Stops before any work** (nothing is moved): `WORKTREE_HOOK_MISSING` (no settings layer registers the `WorktreeCreate` hook — register it), `NO_TRACKER` (the branch has no open tracker — `/create-branch` or `/switch-branch`), issue not found, no branch assignment (`NO_BRANCH` — pass `--assign` or run `/assign-branch`), `ALREADY_ASSIGNED` (assigned to a different branch), `WORKSTREAM_CONFLICT` (use `/assign-branch`), `BRANCH_TRACKER_NOT_ASSIGNABLE` (the target is a branch tracker — assign its sub-issues instead), `ASSIGN_FAILED` (`--assign` could not assign the issue to the current branch — the message names why), `STATUS_NOT_ON_BOARD` (`--status` names a status the board does not have — the message lists the board's statuses), `STATUS_CONFIG_UNREADABLE` (`.gh-pmu.json` has no readable status values, so `--status` cannot be checked), `ALREADY_IN_REVIEW` / `ALREADY_DONE` (pass `--reopen` to work it again), `SUB_ISSUE_LOAD_FAILED` (the sub-issues could not be listed), `ALL_MEMBERS_FAILED` (every issue in a list failed — each error is reported).

**Reported, the run continues:** `REMOVED_FLAG` (`--concurrent`, `--nonstop` or `--inline` was passed — one line per flag; the run goes on as if it were absent), `AGENTS_CLAMPED`, `AGENTS_INVALID`, `AGENT_COUNT_PROBE_FAILED` and `AGENT_COUNT_REGISTRY_UNAVAILABLE` (how the agent count was sized — the run goes on with the count reported), `TREE_IN_BATCH` (an epic or branch tracker in a list of issues is skipped — run it alone), `SUB_ISSUE_STATUS_UNREADABLE` (a sub-issue whose board status could not be read is named and not worked — re-run once it can be read).
