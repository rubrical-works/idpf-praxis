# /work Execution Rule
**Version:** v0.132.0
**Source:** Reference/work-execution.md (dev-preserve variant)
Shell `.claude/commands/work.md` covers arguments/prereqs/errors; this rule covers the Workflow. Read on demand, never auto-loaded: `{frameworkPath}/Reference/work-execution-conditional.md` (bodies for an epic, a branch tracker, a multi-issue selection or host-process mode, loaded at Step 1d or 2a) and `{frameworkPath}/Reference/work-execution-rationale.md` (why each directive is as it is).
## Execution Instructions
**REQUIRED:** Routed command — two-phase task creation.
**Availability precondition — probe before Step 1.** Call `TaskList` once, per `07-task-creation-timing.md` § Availability Precondition: absent → an **inline checklist** (same steps, same order), **say once that the `TaskList`-based compaction-recovery guarantee does not hold**, and on resume re-derive position from issue status, `Refs #N` commits and checked acceptance criteria.
**Phase 1:** Create exactly one task: `Step 1: Context Gathering (preamble script)` — description: all downstream gates depend on parsed context.
**Phase 2 (after routing confirmed):** emit a `TaskCreate` for every entry of `.claude/scripts/shared/lib/work-task-definitions.json`, **all of them in one message as parallel tool calls** (`07-task-creation-timing.md` § Emission). **Epic/branch: skip `scope` `per-sub-issue` entries** — Step 2b's parents own them; no skip note.
**Per-AC subtasks (runtime-only):** When Step 3 begins and `context.acceptanceCriteria` is known, create one subtask per AC named `AC: <criterion>`, description `Commit when this AC's deliverable is complete (commit-per-deliverable gate).`
**Behavior Rules:**
1. Redirect/early exit → mark preamble complete, stop. No Phase 2.
2. Conditional skip → report `Skipped: Step Xa (condition: <cond> not met)`, never silently.
3. `/work` is MANAGED — no `USER-EXTENSION` blocks to discover.
4. Track `in_progress` → `completed`; never mark complete what you did not execute.
5. Post-compaction: re-read rule (auto-loaded), `TaskList` — first `in_progress` (or first `pending`) is resume point. No re-routing. If Step 1d ran, re-run its `work-conditional-sections.js` command with the run's original arguments, and every `--section` load the run used (`3-host`, `4g`), before resuming: held output does not survive compaction.
6. Every `TaskCreate` MUST include a `description` giving the *why*.
## Workflow
**Execution order is heading order, not label order**: 1d before 1a; 4d, 4e before 4c.
### Step 1: Context Gathering (Preamble Script)
**First, once per invocation:** `node .claude/scripts/shared/lib/github-status.js --profile work` — print `report`, continue, never ask.
`node .claude/scripts/shared/work-preamble.js` with `--issue N`, `--issues "N,N,N"`, or `--status <status>`; `--assign` to auto-assign; `--schema` for the envelope; the removed run-shape flags `--concurrent`, `--nonstop` and `--inline` are dropped by the preamble with one `REMOVED_FLAG` warning each: relay it and run as if the flag were absent; `--agents N` sizes every run, once, when the run starts, and nothing re-sizes it mid-run: a typed whole number as typed, held within 1–8 (`AGENTS_CLAMPED`); else (`AGENTS_INVALID` when not whole) `min(floor(cores / 2), floor(freeGiB / 4))` less one per other live session, held within 1–8 (`probe`), or 3 when CPU and memory cannot be read (`AGENT_COUNT_PROBE_FAILED`, `default`); an unreadable session registry (`AGENT_COUNT_REGISTRY_UNAVAILABLE`) sizes it on CPU and memory alone. Relay each warning; none stops the run. It caps agents of any kind at once, a sweep fix included; its `Agents:` line (`maxAgents`, `source`, `otherSessions`) prints in the final `summary`, a `next-steps` halt report, a `merge-back` halt report (its command takes `--max-agents`, `--agent-source`, `--other-sessions`) and a single-issue Step 6 report. Parse JSON: `ok: false` → report `errors[]` (codes: the shell's Error Handling), STOP. `ok: true` → extract `context`, `gates`, `autoTask`, `warnings`, report.
**`gates.moveDeferred`:** the review gate will review or stop (Step 3; Step 2b-ii for an epic or a branch tracker), so the preamble left the issue, its PRD tracker and the tree's root as found. Report `moveDeferred.reason` in one line.
**Batch envelope (`--issues`, `--status`).** Top-level `ok:false` (`ALL_MEMBERS_FAILED`) → report every member's error, STOP. A member with `ok:false` is reported and skipped; one with `context.redirect` is **not** handed off mid-batch: report `#N carries <redirectLabel> → run <redirect> #N` after the others. Relay `warnings`.
**One run shape.** Every run works its issues in framework worktrees merged back onto the branch's tracker: the preamble refuses a run with no `WorktreeCreate` hook (`WORKTREE_HOOK_MISSING` — register it) or no open tracker (`NO_TRACKER` — `/create-branch` or `/switch-branch`) before any work — report the remedy, STOP. With no Agent tool, run the preamble with `--no-agent`: no hook needed (the tracker still is), every member inline. One issue is `context.implementation`'s one request; two or more run through `concurrencyPlan`, no STOP between members, one STOP after the roster (conditional file § Step 6). `context.nothingToWork`: no worktree, no agent — print the tree's roster, evaluate an epic's own criteria, STOP (conditional file § Step 2b).
**`context.redirect` set → hand off and STOP.** `WORK_REDIRECT_LABELS` (`work-preamble.js`): `test-plan` → `/review-test-plan`, and `qa-required` → `/qa` for a **single issue only**. Mark the preamble task complete, create **no** Phase 2 tasks, invoke the mapped command via the Skill tool (leading `/` stripped — never a hardcoded name) and report the label and command. **Neither Step 3 gate runs**; nothing moves.
### Step 1d: Load Conditional Sections
Trigger: `context.type` is `epic` or `branch`, or a selection of two or more issues. Run `node .claude/scripts/shared/lib/work-conditional-sections.js --type <epic|branch|standard> [--selection N]` right after the preamble and hold its output for the run: only the sections of `{frameworkPath}/Reference/work-execution-conditional.md` this shape needs — an epic gets Steps 1b, 2b, 2b-ii, 2c, 3, 4f, 4g, 6 and 6a, flag or not.
### Step 1a: CI Wait (--wait)
**Trigger:** `context.wait == true`.
```bash
node .claude/scripts/shared/wait-for-ci.js --branch $(git branch --show-current) --sha "$(git rev-parse HEAD)" --timeout 300
```
Exit codes (`wait-for-ci.js --schema`): 0 (pass) and 3 (no runs) continue; 1 (fail), 2 (timeout), 5 (cap hit, jobs running) and 6 (job stuck after one re-run, or re-run failed; report `data.job.name`, `data.condition`, `data.retry.error`) → **STOP**.
### Step 1b: Epic Complexity Assessment
Body: conditional file § Step 1b, loaded at Step 1d for every epic, flag or not. Signals: `.claude/metadata/epic-complexity-signals.json`.
### Step 1c: Branch Sync
**Trigger:** always — once per invocation, after Step 1 (and Step 1a when `--wait`), before any commit; not repeated per sub-issue.
```bash
node .claude/scripts/shared/branch-sync-check.js
```
As `03-startup.md` § Branch Sync Offer (statuses, `fetched: false`), except: **`behind`, no conflicting paths** → offer the fast-forward (`AskUserQuestion`); accept → `node .claude/scripts/shared/lib/rebase-guard.js --ff-only` and report its `message`; a refusal is reported verbatim, no retry. **`behind`, conflicting paths** → no pull offer; ask: continue on the stale base, or STOP; never stash, discard, or revert. **`diverged`** → report `ahead`/`behind`, **STOP** (recovery: `/sync-branch`, or `/done` on the issue in review). Otherwise report `data.workAction`'s `message` and continue.
### Step 2: Framework Methodology Dispatch
Load the core file `context.frameworkCore.path` names; null → relay its `warning`, continue.
### Step 2a: Load TDD Checklist
Read `context.tddChecklist.path` (`.claude/skills/tdd-process/tdd-checklist.json`) into `tddChecklist`; null → relay its `warning`; `tddChecklist = null` selects the inline fallback.
**Also resolve the verification mode** once per invocation: `resolveVerificationModeDetail()` (`.claude/scripts/shared/lib/framework-config.js`, key `verificationMode`), never inferred from the repository — `automated-tests` (default) or `host-process`; relay its `warning` once. **`host-process` → run `work-conditional-sections.js --section 3-host` and hold it for the run:** it replaces the RED and GREEN evidence.
### Step 2b: Prime Sub-Issue Task List (epic/branch only)
Body: conditional file § Step 2b, loaded at Step 1d when `context.type` is `epic` or `branch`.
### Step 2b-ii: Tree-Wide Review Gate (epic — #2748; branch tracker — #2749)
Body: conditional file § Step 2b-ii, loaded at Step 1d when `context.type` is `epic` or `branch`, or a selection of two or more issues, flag or not.
### Step 2c: Proposed Work Order (epic/branch — #2622)
Body: conditional file § Step 2c, loaded at Step 1d for every epic and branch tracker run, flag or not.
### Step 3: Work the Issue
#### Step 3-i: Review-State and Pre-Work Status Gates
**Review-State Gate (mandatory, every issue):** **Before the first acceptance criterion of any issue is worked**, classify that issue's review state and act on it:
```bash
node .claude/scripts/shared/review-state.js --issue $ISSUE
```
The action for each state and run shape is data — `.claude/metadata/review-state-gate-actions.json` (its `actionMeanings` define each action), re-read from disk at use, never restated here.
**`review` (`never-reviewed`, `stale-reviewed`): `/work` reviews the issue itself.** Spawn one Agent from `node .claude/scripts/shared/lib/issue-reviewer-brief.js --issue $ISSUE` (`--stale` when stale; its brief passes `--step-wise`), never `Skill("review-issue")`, which does not return. `reviewed` → continue, no prompt; `pending` → this shape's `findings-pending` action; `labelAssigned: null` or a failed reviewer → STOP the issue, never treated as clean.
**`stop`** offers `/resolve-review #$ISSUE` via `AskUserQuestion`; accepting hands off to it and STOPs, status unchanged. **Declining STOPs too** — only `--unreviewed` waives `never-reviewed`, `stale-reviewed` and `findings-pending`; the run report names each waived issue and its state.
**Record each gate decision.** Once per invocation at Step 1 (never on a compaction resume): `node .claude/scripts/shared/lib/announce-ledger.js invocation --root <root>` (the issue, epic or branch tracker `/work` was given). Before classifying, look up `… gate --issue $ISSUE --gate review-state --root <root>`: a non-null `decision` is reused, never re-prompted. Record each decision with `… --decision <proceed|stop|halt>`, and each Pre-Work Status Gate outcome with `--gate pre-work-status --decision <moved|already>`.
**Ordering:** this gate runs **before** the Pre-Work Status Gate. The trigger is the **workflow moment**, not the actor: the direct-work path or a spawned Agent alike, per issue at its turn — **each sub-issue** and batch member, never once for a tracker; not research/review/Explore Agents.
**Pre-Work Status Gate (mandatory, every issue):** **Before the first acceptance criterion of any issue is worked**, verify `in_progress` via `gh pmu view $ISSUE --json=status --jq='.status'`, and move the issue there when it is not (`02-github-workflow.md` § Pre-Work Status Gate).
**A deferred start is completed here.** When Step 1 returned `gates.moveDeferred` and the review passed or was waived, also move `moveDeferred.prdTracker` when set, and on an epic the epic itself, to `in_progress`.
**Finished work is not reopened.** `work-preamble.js` skips an In review or Done sub-issue and refuses `/work N` on one unless `--reopen` is passed. `add #N to work [--assign] [--reopen]` admits an issue through these gates: after the step in progress, never mid-merge, run `node .claude/scripts/shared/lib/concurrent-orchestration.js add --state <the run state> --issue N [--assign] [--reopen]` per issue — never a new run or a restart; `admitted: false` → report its `message` (remedy included), the run continuing unchanged; admitted, the next `next-steps` call starts it. Refusals, a late add and the `added` record: conditional file § Step 6 (`--section 6` when not held).
#### Step 3-ii: Peer Announcement — event 1
**Peer Announcement — event 1 (advisory):** **after** both gates above pass and before the first acceptance criterion. Gate, dispatch and close-out are `09-review-execution.md` § Peer Announcements with `groups.work` in place of `groups.review`: resolve `node .claude/scripts/shared/lib/cross-session-config.js` **once per `/work` invocation**, reused for event 2 and every sub-issue; `groups.work` false → no announcement, nothing else skipped. Relay its `implications` verbatim; report the `source` when it is `environment`.
```bash
node .claude/scripts/shared/announce.js --event work-started --issue $ISSUE
```
- **Never hand-compose the payload** — only the script's composition writes the ledger record Step 6a audits. Relay `warnings` verbatim.
- **A failed `SendMessage` is reported in words and recorded `failed`, never swallowed.** Never report a peer as *informed* on the strength of `shouldSend`.
#### Step 3-iii: Per-AC Cycle
**Who implements:** with an Agent tool every worked issue goes to a spawned `idpf-implementer` in a framework worktree — never the main session; nothing opts a run out. Two or more issues: conditional file § Step 6. One issue: `context.implementation` — `spawn` — pass its `request` to the Agent tool unchanged, then run its `onReturn` — the Merge-Back Review Gate's three tiers (`--no-review` or `workReview: off` skip Tier 3, reported) and `merge-back-gate.js merge-back`: `git merge --no-ff` onto the branch's current tip, never a fast-forward-only merge or a rebase, reclaiming the worktree and `wt/*` branch. Another session's commit is reported as external, never a halt (Step 4f re-runs the suites on the merged tree); a conflict, or a merge refused for uncommitted changes at the root, halts with nothing merged, the worktree kept. Not found → `onNotFound`. `inline` — only with no Agent tool (`node .claude/scripts/shared/lib/concurrent-orchestration.js decide-path --no-agent`; report its `notice` once) — members one at a time, each with the mid-AC checkpoint and its own standalone Step 4g review. Never set `model`. **The main session owns the gates, issue state, events, Steps 3b–4h, the sweep and the Step 6 STOP; the spawned agent implements**, committing per AC; the Sub-Agent Review Gate applies to every spawn. Act on the result's `unfinished` (a scope concern: STOP → REPORT → ASK), then make the `06-runtime-triggers.md` offers. A re-spawn first runs `concurrent-orchestration.js resume-brief --brief <its brief> --covered "<AC>" …`.
Per AC (or batch of related ACs): `in_progress` → TDD cycle (RED → GREEN → REFACTOR) → run the **per-AC test commands** below, all passing → `completed` → **COMMIT** `Refs #$ISSUE — <description>`.
Run `node .claude/scripts/shared/lib/test-runner.js scoped --files <every file the AC changed>` and every command in its `runs[]`. Report each run's `selection`: `selected N of M`, else `touched tree — <reason>`; never a whole test directory instead. The gate is the Step 4f sweep — after Step 4c for a single issue, once after the last member on a run of two or more issues.
**Empty selections:** a suite in `selectedNone` ran nothing and is not a pass — report it.
**Commit-per-deliverable gate:** commit each acceptance criterion's deliverable when complete. **Group** when ACs describe parts of one artifact (a schema and its enums) — one commit; **Separate** when ACs introduce independent artifacts. **When in doubt, separate.** **The gate:** do not start the next AC until the previous deliverable is committed.
**Mid-AC commit checkpoint, inline path only:** fires **during** an AC. **Re-read `.claude/metadata/commit-checkpoint-signals.json` from disk** for the thresholds and prompt contract; measure `git diff --numstat HEAD -- <paths>` over the declared scope plus the paths this run edited; past a threshold, **ask** for the verified milestone reached so far and commit it. Applies to **standard single-issue `/work`** as much as to an epic run.
**Stage and commit named paths only:** `git add <path>…` then `git commit -m "Refs #N — …" -- <path>…` naming the same paths, never `git add -A` or `git add .`, and never a commit without the `-- <path>…` list: the index is shared with peer sessions.
**Sub-Agent Review Gate:** after any Agent returns, read its changed files, verify them against the AC and fix mismatches in a follow-up `Refs #$ISSUE` commit — mandatory when `strictTDD`, post-hoc otherwise; summaries or passing tests never satisfy it. **Spawn path (`idpf-implementer`):** no per-commit read — Tier 3's diff review at merge-back, Step 4's re-read and Step 4g's review of any later commit carry the verification. **Direct-work path (no Agent spawn):** N/A; the **Pre-Work Status Gate** still fires, and Step 4's re-read verifies — a hard gate when `strictTDD=true`.
**TDD Execution (`tddChecklist` loaded):** per phase, execute every `{phase}.required` item and enforce `{phase}.gate`; on a `failure-recovery.triggers` match, execute `failure-recovery.steps`. **Deep Reference:** a gate failing first → Read `.claude/skills/{skill}/SKILL.md` (`{phase}.deepReference`), retry; missing → warn, proceed.
**TDD fallback (`tddChecklist == null`):** RED=failing test, GREEN=minimal pass, REFACTOR=analyze duplication/naming/complexity, report decision, keep tests passing.
**Contract tests:** a new test whose subject is a non-code artifact declares `@subject` in its leading comment block (`{frameworkPath}/Reference/Contract-Test-Classification.md`).
**Empty `autoTask.items`:** report the warning code with the issue's summary — `NO_ACCEPTANCE_CRITERIA_SECTION` (normal for a proposal, **unexpected** for a story, bug or enhancement) or `EMPTY_ACCEPTANCE_CRITERIA_SECTION` (never normal — verify it) — and work the issue as one unit. **Neither blocks nor prompts.**
### Step 3b: Documentation Judgment
Is design-decision/tech-debt documentation warranted? Re-read `.claude/scripts/shared/lib/doc-templates.json` from disk for criteria, paths, naming and skeleton (`templates`, keyed `construction/design-decision` / `construction/tech-debt`); if so, create it and commit `Refs #$ISSUE`.
**Record the judgment in the issue body, either way**, before Step 4c (`gh pmu view --body-stdout` → edit → `gh pmu edit -F`): `**Doc judgment:** none — <reason>`, or `**Doc judgment:** <path>` per doc created. A re-run replaces the line.
### Step 4: Verify Acceptance Criteria (with QA Extraction)
**Ground in file state:** re-read each file (Read tool) before evaluating its AC, never from memory.
Per AC: verifiable → `[x]`; unverifiable → auto-extract via Step 4a and apply its annotation **as the script emits it** — the box stays **unchecked** (`- [ ]`) by design (Option A): the QA sub-issue is the open gate (`.claude/scripts/shared/lib/qa-config.json` `closurePath`). Do **NOT** mark a QA-extracted AC `[x]` — the one exception is the post-release kind, whose annotation arrives checked. Update the body via `.tmp-$ISSUE.md` (`gh pmu view --body-stdout` → edit → `gh pmu edit -F` → `rm`); a Definition of Done, Documentation or Edge Cases box you tick takes its evidence as ` — evidence: <text>`, never a bare ` — <text>`, because the review hash strips only that marked form and a change to any other text after a ` — ` makes the review stale.
**Test-suite ACs:** an AC restating the test command passing (`dischargedByWorkflow`, `.claude/metadata/ac-feasibility-prompts.json`) is checked from the Step 4f result when `testSuiteAc.discharged` is true, else its `reason` says why not. Run it separately only when it differs from every declared sweep command (`testSuiteAc.commands`; name the difference) or the verification set resolves to `none`.
**Out-of-phase ACs:** an AC whose completion condition resolves *after* this issue reaches `in_review` gets `phaseFeasibility.annotationFormat` (`.claude/metadata/ac-feasibility-prompts.json`). The box stays **unchecked** — same contract as QA. **The AC text must name the event that resolves it** — **a token that cannot name its resolving event is not a gate**.
#### Step 4a: QA Extraction
**Compose the fill first.** Write a JSON map `acText` → `{ steps, expectedResult, routes, postRelease }` to `.tmp-qa-fill-$ISSUE.json`, run `node .claude/scripts/shared/qa-extract.js --issue $ISSUE --fill .tmp-qa-fill-$ISSUE.json`, `rm` the file, and apply each `matched` `annotation` to the parent body.
An AC you can automate now is automated under `Refs #$ISSUE` and checked — no QA sub-issue. Otherwise its `routes` maps every `automationRoutes` id to the specific reason that route cannot reach the check; a missing, blank or `genericReasons` answer stays `unfiled` — answer and re-run.
**Field types:** `qa-extract.js --schema`; a rejected value is named in `warnings`. `postRelease: true` files a released-hub check standalone, pre-checked (`gate-release`) — the post-release kind, required when a check needs `/prepare-release` or `/prepare-beta`.
#### Step 4b: Force-Move Prohibition
**NEVER** use `gh pmu move --force` to bypass unchecked ACs on issues you implemented. `--force` is legitimate for epic parents, external closures, branch trackers and the gate annotations below.
The three markers — `- [ ] … → QA: #N`, `- [ ] … → GATE: review`, `- [ ] … → GATE: release` — are data: `.claude/metadata/ac-gate-markers.json`, re-read at use here and at Step 5. Moving to `in_review` past **only** such lines is permitted, **not** a general force permission: Step 5's `qa-extract.js --move-check` decides which lines qualify.
Detection: `story`/`enhancement`/`bug` label AND `in_progress` this session → **HALT** if any unchecked AC *lacks* both markers; report the unchecked (non-gate) count.
<!-- FRAMEWORK-ONLY-START -->
**Steps 4d and 4e triggers:** `node .claude/scripts/framework/sub-issue-triggers.js --issue $ISSUE` — derived from git at each use, never held in context.
#### Step 4d: Minimize Touched Command Specs (FRAMEWORK-ONLY — dev repo)
**Trigger:** its `minimize.fires`; `minimize.files` are the touched `CommandsSrc/*.md`.
**Fast path first:** `node .claude/scripts/framework/minimize-helper.js carry-frontmatter CommandsSrc/<file>.md ...` carries each file whose body is unchanged and refuses the rest. **Each refused file:** `/fw-minimize-files CommandsSrc/<file>.md` via the **Skill tool** (a **generative LLM task**, never a script call), then verify Stage 1 (`.claude/commands/<file>.md`) and, unless `minimize-helper.js stage2-excluded` lists it, Stage 2 (`.min-mirror/Templates/commands/<file>.md`). Run `node .claude/scripts/framework/build-extension-registry.js`; commit outputs with the source: `Refs #$ISSUE — minimize <file>.md`.
#### Step 4e: Register Added Helpers (FRAMEWORK-ONLY — dev repo)
**Trigger:** its `registerHelpers.fires` (the added `registerHelpers.files`). **Run the registrar; never edit by hand:** `node .claude/scripts/framework/register-helper.js <path-to-helper> [--gated]` (`--gated`: an `enableGitHubWorkflow` closure). Add the `@framework-script v0.132.0` JSDoc line it reports; commit all with the helper (`Refs #$ISSUE`).
<!-- FRAMEWORK-ONLY-END -->
#### Step 4c: Log Changed Files to Issue Body (with state-drift gate)
A Step 4f fix commit loops back here.
Append the stdout of `node .claude/scripts/shared/log-changed-files.js --issue $ISSUE`, when non-empty, to the issue body (`gh pmu view --body-stdout` → edit → `gh pmu edit -F`). **Bounded to this branch**; `--since-commit` only narrows further.
**State-drift gate:** then `node .claude/scripts/shared/scope-drift-check.js --issue $ISSUE`. Exit 0 → Step 4f, reporting advisory warnings; exit 1 → **HALT** with the violations and these resolutions, never Step 4f/5:
1. Add the offending paths to the issue body's `Files to modify:` section (then re-run Step 4c) — for an `always-protected` path only; an `outside-declared-scope` path is absorbed by the `### Files Changed` union, never added. **On a reviewed issue this makes its review stale** (#3715; `Files to modify:` is hashed): Step 4h re-reviews it.
2. Revert the out-of-scope change and re-run.
3. Add `Scope-Override: <reason>` to the latest commit message or an issue comment, then re-run.
#### Step 4f: Full-Suite Regression Sweep
After Step 4c, run the project's declared verification set before Step 5; every command must pass. A failure blocks the `in_review` move — commit a fix (`Refs #$ISSUE`), re-run the sweep, then re-run Step 4c before Step 5. **A run of two or more issues sweeps once, after its last member:** no per-sub-issue or per-group sweep, flag or not — conditional file § Step 4f (loaded at Step 1d): the bounded fix loop, the verdict on the tracker, and the halt naming the members not yet swept.
Resolve the project's commands **once** via `resolveSuites()` (`testing.suites[]`, `verificationCommands` or `testCommand`). **Run every run `sweepInvocations()` returns, even after one fails, and report each result separately** — one passing must never **mask** another failing; a run merging several suites is never re-run per suite. **Report each phase's verdict verbatim from `classifyRunResult()`; never re-derive it.** Block `in_review` whenever a verdict carries `blocksReview: true`.
**A suite declaring `sweepSelect` is swept by selection:** `node .claude/scripts/shared/lib/test-runner.js sweep --files {files}` (every changed file), each run's `selection` on its line. Jest's selector ships: `.claude/scripts/shared/select-related-tests.js`. A project writing its own prints `mode` (`selected`, `none`, `full`) and `tests`; one that cannot decide answers `full`, never fewer tests.
**When nothing is declared (`source: "none"`), report the gap and do not substitute one.** Relay the sweep report's `message`, then continue to Step 5.
#### Step 4g: Independent Review
Before Step 5 (after Step 4f; on a run of two or more issues, Step 4c) run `node .claude/scripts/shared/lib/merge-back-gate.js review-plan --issue $ISSUE --work-root <root>` (plus `--no-review` if set; an agent-worked issue's Tier 3 stands for it — `tier3-reviewed`, or only commits added after merge-back or before the worktree was cut; an inline run reviews every commit) and act per conditional file § Step 4g (`--section 4g` when not held). `workReview` (`always`/`off`) gates it; a skip is never a pass; a `fail` after the last cycle halts.
#### Step 4h: Review Re-Check
Before Step 5, `review-state.js --issue $ISSUE` again: `stale-reviewed` → Step 3-i's `review` action, no status move.
### Step 5: Move to in_review
Run `node .claude/scripts/shared/qa-extract.js --move-check --issue $ISSUE` and act on its `move`: `plain` (no unchecked box) → `gh pmu move $ISSUE --status in_review`; `force` (every unchecked box carries a recognized gate marker, so the plain move is refused; Step 4b) → `gh pmu move $ISSUE --status in_review --force`.
`halt` (`ungated` names each unchecked box with no marker): do **not** force — that is genuinely unfinished work, and Step 4b's prohibition applies in full.
**Closure differs by marker** (`closure` in `.claude/metadata/ac-gate-markers.json`). **Check a gate box when its named resolving event has occurred, not because the issue is closing** — a gate that never named one is reported at `/done`, never ticked on the way past.
### Step 6: STOP Boundary — Cleanup, Report, and Wait
Three parts, in order; `**STOP.**` in part (3) never halts before parts (1) and (2) have run.
**(1) Prune the task list** (runs unconditionally — standard, epic, and branch tracker paths; all modes and issue types):
1. `TaskList` — enumerate all tasks.
2. **Report before deleting.** Only run-level step tasks and per-sub-issue parents: report each still `pending` or `in_progress` as `Not executed: <subject>` in part (2), a parent left `in_progress` after its `in_review` move included.
3. Mark every task owned by this `/work` invocation (subject prefix `Step Xa:`, `Step N...`, `AC: <criterion>`, `Sub-issue #N:`, or the Phase 1 preamble task) `status: deleted` via `TaskUpdate`.
4. Never delete tasks created outside this invocation.
**(2) Emit the report:** a single-issue run adds `context.implementation.agentCount`, its `Agents:` line, under it.
```
Issue #$ISSUE: $TITLE — In Review
Say "done" or run /done #$ISSUE to close this issue.
```
**(2a) Peer Announcement — event 2 (advisory):** after the report in part (2), **before** the STOP directive in part (3).
```bash
node .claude/scripts/shared/announce.js --event work-completed --issue $ISSUE
```
Send and close out as at event 1, **subject to the same `groups.work` gate** resolved there. Relay `warnings` verbatim.
**(3) STOP.** Wait for "done".
**Review-lifecycle events belong to `09-review-execution.md` alone;** `/work` fires none.
**Autonomous Epic/Branch processing:** in `context.processingOrder` (`qa-required` and finished sub-issues skipped), every remaining sub-issue worked in one invocation with no STOP between sub-issues; what follows the last: conditional file § Step 2b.
**Every run of two or more issues:** conditional file § Step 6: Multi-Issue Run Processing — no STOP between sub-issues or members — one rolling schedule, no fixed groups, halts, resume (the `in_progress` sub-issue parent, else the first member of `context.resumeOrder`, never `gh pmu sub list` alone), and a resumed run.
#### Step 6a: Post-Run Audit
Body: conditional file § Step 6a, loaded at Step 1d for every epic and branch tracker run, flag or not.
**End of /work Execution Rule**
