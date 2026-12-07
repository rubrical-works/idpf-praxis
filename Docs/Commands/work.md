# /work

Start working on one or more issues with branch validation, context gathering, and TDD dispatch. The execution logic lives in the auto-loaded execution rule at `.claude/rules/08-work-execution.md`.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes (one of) | Single issue number (e.g., `#42` or `42`) |
| `#issue #issue...` | | Multiple issue numbers (e.g., `#42 #43 #44`) |
| `--status <status>` | | All issues in a given status (e.g., `--status backlog`) |
| `--assign` | No | Auto-assign issue(s) to current branch before starting |
| `--nonstop` | No | For epics/branch trackers: skip per-sub-issue STOP and process all sub-issues continuously to `in_review` |
| `--wait` | No | Wait for pending CI to pass before beginning work |
| `--reopen` | No | Work an issue that is already In review or Done by moving it back to `in_progress`. Without it, `/work` refuses such an issue and moves nothing |
| `--concurrent` | No | For an epic, a branch tracker, or a selection of two or more issues: run file-disjoint members at once in framework-owned worktrees, grouped by their `**Depends on:**` lines, each merged back through a review gate (see Concurrent Mode) |
| `--agents N` | No | How many agents of any kind may run at once — implementers, their reviewers and fix cycles share the cap — and how many test runs; default 3. Requires `--concurrent` |
| `--no-review` | No | Skip the independent review for this run, in every mode: the review of the issue's commits before In review, or, under `--concurrent`, the merge-back gate's independent reviewer (Tier 3; the mechanical checks and the parent's own read still run). The skip is reported |
| `--unreviewed` | No | Waive the clean-review requirement for this run: work issues that were never reviewed, changed since their review, or have unresolved findings. Each waived issue and its state is named in the report. Not the same as `--no-review`, which skips the review of the finished commits |
| `--inline` | No | Implement in the main session for this run instead of spawning an `idpf-implementer` agent, which is the default on every run. A session with no Agent tool works inline too, and says so once |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

**Retired forms:** `all in <status>` is no longer accepted; use `--status <status>`. The `work all in <status>` trigger phrase still works.

## Usage

```
/work #42
/work #42 #43 #44
/work --status backlog
/work #42 --assign
/work #100 --nonstop
/work #100 --concurrent
/work #100 --nonstop --concurrent --agents 2 --no-review
/work #41 #45 #47 --concurrent
/work --status ready --concurrent
/work #42 --unreviewed
/work #42 --reopen
/work #42 --inline
```

## Concurrent Mode

`--concurrent` runs the sub-issues of an epic or branch tracker — or a selection of issues you name, such as `/work #41 #45 --concurrent` or `/work --status ready --concurrent` — at the same time when they cannot collide. The plan comes from what each member declares: members whose `**Files to modify:**` blocks are disjoint and whose `**Depends on:**` lines are already satisfied form a group of at most `--agents N`, in dependency order. When two members declare the same file, the later one waits for a later group instead of joining the first, so they never run at once. Two members that declare paths under the same always-protected pattern are separated the same way, into different groups. Paths declared in `framework-config.json` `concurrency` as accumulators or derived artifacts do not count as overlap. Anything the plan cannot prove safe goes to a **sequential tail** and is worked one at a time, exactly as `/work` always has: no declared scope, an unreadable protected-path list, or a dependency that is unreadable or not yet merged.

Each group member gets its own worktree and its own agent, which does only the TDD cycle there. The framework creates each worktree from the tip of your branch through its own `WorktreeCreate` hook, so Claude Code's `worktree.baseRef` setting does not apply; the preamble checks that the hook is in place and reports where worktrees will branch from. The parent session keeps everything else: the review-state and status gates, the peer announcements, the merge back onto your branch, the status moves and the STOP. Before a member merges, the **Merge-Back Review Gate** checks its branch three ways — every commit carries `Refs #N` and nothing is left uncommitted, the parent reads the diff file by file, and an independent reviewer agent reads it again without the implementer's summary. A failed gate gets the fix cycles `reviewCycles` allows (2 by default, the same in every mode); a failure after the last one halts the run with the worktree kept for you.

| Mode | STOP cadence | What you see |
|---|---|---|
| `--concurrent` | **One STOP, at the end of the run.** Each group starts as soon as the previous one has merged back with every member `in_review`; the tail follows the last group without stopping per member. A hard stop — a merge conflict, a worktree that cannot be created, a second failed gate, unresolved review findings, a failing sweep — halts the run with every worktree kept and tells you how to resume | Each member reported as it reaches `in_review`, then one run report naming every group, each member's status and the tail |
| `--nonstop --concurrent` | **No STOP** between groups or in the tail. Members start on a rolling schedule as a slot frees and their dependencies have merged back; a single runnable member with nothing else running is worked inline, with no worktree, agent or merge-back | Each member reported as it reaches `in_review`, then the nonstop summary, which repeats any leftover-worktree warning |

**On a selection:** the members merge back onto the current branch's tracker, so the branch needs one — without it `/work` says so (`CONCURRENT_NO_TRACKER`) and works the members one at a time. A selection with fewer than two workable members is worked as plain `/work`. Every member's review state is checked before any agent starts. Issues that hand off to another command (a test plan, a QA issue) and epics or trackers in the list are left out of the plan and named. A selection run keeps its own run files, so it never collides with a concurrent run of the tracker itself. `--nonstop --concurrent` on a selection runs the rolling schedule, just as on an epic or branch tracker.

**Fallback to sequential:** a plan with **zero groups** — every member fell to the tail — runs exactly as sequential `/work` and tells you why no group formed. Without `--concurrent` nothing here applies; `--agents` on its own is reported as ignored, not treated as an error. Which flags to pick, and how to recover from a halt: [Workflow Guide, Stage 8](../01-Getting-Started/03-Workflow-Guide.md#stage-8-work-work) and [When Things Go Wrong](../01-Getting-Started/05-When-Things-Go-Wrong.md).

## Key Behaviors

- **Hybrid shell + rule architecture**: the shell spec (`CommandsSrc/work.md`) covers arguments, prerequisites, and errors; the workflow lives in the auto-loaded rule `.claude/rules/08-work-execution.md` so it is always resident in context.
- **Two-phase task creation**: a single preamble task is created before routing; remaining workflow tasks are materialized only after the preamble confirms the workflow path (prevents orphaned tasks on redirect/early exit).
- Validates issue existence and branch assignment via `work-preamble.js`; stops with an error if the issue is unassigned (use `--assign` or `/assign-branch` first).
- **Branch sync check**: after the preamble and before the first commit, compares the branch with its upstream once per invocation. *Behind* with no overlapping local edits offers a fast-forward pull, and declining leaves the tree untouched. *Behind* with overlapping edits reports the paths and asks whether to continue or stop. *Diverged* reports and stops; recover with `/sync-branch`, or with `/done` on the issue still in review, then re-run `/work`.
- Detects epic issues (by label) and routes to epic sub-issue processing in ascending numeric order; sub-issues already in `in_review` or `done` are skipped.
- **Epic complexity assessment** (`--nonstop` on epics): `epic-complexity.js` classifies the epic; `classification == "functional"` sets `strictTDD = true`, which makes the Sub-Agent Review Gate mandatory rather than post-hoc.
- **Who implements**: by default each issue's acceptance criteria are implemented by a spawned `idpf-implementer` agent, while the main session keeps the gates, the issue's board status and the STOP. `--inline` does the implementation in the main session instead; a session with no Agent tool falls back to inline and says so once.
- Follows RED-GREEN-REFACTOR TDD cycle: one commit per AC (or per grouped deliverable) using `Refs #N` before moving to the next AC — this commit-per-deliverable gate is mandatory.
- **Review-State Gate**: before the first acceptance criterion of an issue is worked — and independently for each sub-issue of an epic or branch tracker — the issue's review state is classified, and a clean review is required before work starts. *Never reviewed* or *changed since review*: `/work` reviews the issue itself first, through one `idpf-issue-reviewer` agent, and moves no status until the review passes; a clean result continues to work, findings are handled as below, and a failed review stops the issue. *Reviewed with findings unresolved* stops and offers `/resolve-review #N` (accepting hands off with the status unchanged), and halts outright under `--nonstop`. *Reviewed clean* and *indeterminate* proceed without prompting. Declining stops too; only `--unreviewed` waives the requirement, and the report names each waived issue and its state. On an epic, a branch tracker under `--nonstop`, or a selection of issues, every member is classified up front: the unreviewed ones are reviewed first (the count is reported before any review runs), then one question covers the members with unresolved findings.
- **Pre-Work Status Gate**: before the first acceptance criterion of any issue is worked, re-verifies the issue is `in_progress` and moves it if not. Keyed to that workflow moment rather than to spawning an Agent, so it fires identically whether work happens inline or via a sub-agent, and fires again for each sub-issue of an epic or branch tracker as its turn begins.
- **Sub-Agent Review Gate**: after any Agent returns, re-reads every modified file to verify changes match the current AC. Agent summaries and passing tests do not satisfy this gate — file content must be read.
- After all ACs pass, checks each criterion: auto-verifiable ACs are checked off, unverifiable ACs (manual/external) are automatically extracted to `QA: ...` sub-issues without prompting.
- Appends a "Files Changed" section to the issue body, categorized by Added/Modified/Deleted and Source/Tests.
- **Independent review before In review**: after the full test sweep, a read-only reviewer (an `idpf-diff-reviewer` agent) that never sees the implementer's summary reviews the issue's own `Refs #N` commits against its acceptance criteria, its declared files and the charter, and posts its findings as a comment. A *fail* gets the fix cycles `reviewCycles` in `framework-config.json` allows (2 by default, the same in every mode); a *fail* after the last one stops before In review. A finding outside the acceptance criteria, or still flagged after the fix cycles, is filed as a bug only when its priority-rubric class is at or above the rubric's file threshold; the rest is logged in `Construction/Code-Reviews/` and listed in the review comment. Under `--nonstop` it runs once per sub-issue. Set `workReview` in `framework-config.json` to `always` (the default) or `off` — it governs the `--concurrent` merge-back review too; `--no-review` skips it for one run. A skipped review is always reported, never counted as a pass. When a framework agent type such as `idpf-issue-reviewer` or `idpf-diff-reviewer` is not available in the session, the same brief runs as a `general-purpose` agent and the fallback is reported once per run.
- **Full-suite regression sweep** runs once per sub-issue between Step 4c and Step 5 to catch cross-cutting regressions scoped per-AC tests miss. It runs every verification command the project declares in `framework-config.json` (`testing.suites[]`, `verificationCommands`, or the single `testCommand`) and reports each one separately as `passed`, `tests failed`, `prerequisite failed` or `runner not found`. `runner not found` means the runner's executable is missing on this machine, so the fix is to install it. Any non-passing verdict blocks the move to `in_review`. When nothing is declared, the gap is reported and the sweep does not run. Under `--nonstop` on an epic or branch tracker the sweep runs **once at the end of the run** instead, over every processed sub-issue's changed files: each sub-issue moves to `in_review` on its scoped tests. A failing end-of-run sweep is fixed before anything halts: each failing test is attributed to the one sub-issue that owns it, fixed under that sub-issue's `Refs #N`, and the sweep re-runs. The run halts — naming each failing test and every fix attempt — when no single sub-issue owns a failure or the fix limit is reached; every processed sub-issue stays in `in_review` either way.
- Moves issue to `in_review` and then **STOPS** — waits for user to say "done" or run `/done #N`.
- In `--nonstop` mode, all sub-issues are processed to `in_review` without stops. A failure is fixed, retried or halted on, by kind: a scoped test failing after GREEN and a failing end-of-run sweep get bounded automatic fix attempts (2 per failure by default; set the limit with [`/nonstop-config`](nonstop-config.md)), and every attempt is recorded so the limit survives compaction; a failed `gh pmu` call is retried once. A second review-gate failure, unresolved review findings, a merge conflict, an unverified acceptance criterion, a QA issue that could not be filed, or a fix limit reached halts the run with a resume report.
- **Never** use `--force` to bypass unchecked AC boxes on issues you implemented this session; verify ACs properly via Step 4 instead.
