# /work Execution Rule
**Version:** v0.128.0
**Source:** Reference/work-execution.md (dev-preserve variant)
Auto-loaded execution rule for `/work` — hybrid shell + auto-loaded rule architecture. Shell `.claude/commands/work.md` covers arguments/prereqs/errors; this rule covers the Workflow. Two companions are read on demand, never auto-loaded: `{frameworkPath}/Reference/work-execution-conditional.md` (bodies that fire only for an epic, a branch tracker, `--nonstop`, `--concurrent`, a multi-issue selection or host-process mode — loaded at Step 1d or Step 2a) and `{frameworkPath}/Reference/work-execution-rationale.md` (why each directive is as it is — read when questioning one).
## Execution Instructions
**REQUIRED:** Routed command — two-phase task creation. Task list IS the runtime step machine.
**Availability precondition — probe before Step 1.** Call `TaskList` once, per `07-task-creation-timing.md` § Availability Precondition: absent → an **inline checklist** (same steps, same order), **say once that the `TaskList`-based compaction-recovery guarantee does not hold**, and on resume re-derive position from issue status, `Refs #N` commits and checked acceptance criteria.
**Phase 1:** Create exactly one task: `Step 1: Context Gathering (preamble script)` — description: all downstream gates depend on parsed context.
**Phase 2 (after routing confirmed):** Read `.claude/scripts/shared/lib/work-task-definitions.json` and emit a `TaskCreate` for every entry, **all of them in one message as parallel tool calls** — not one call per message (`07-task-creation-timing.md` § Emission). Each entry provides `subject`, `condition`, `description`. Conditional entries are created OR explicitly skipped with a one-line note — never silently omitted. **Epic/branch: skip `scope` `per-sub-issue` entries, and `per-sub-issue-unless-nonstop` ones without `--nonstop`** — Step 2b's parents own them; no skip note.
**Per-AC subtasks (runtime-only):** When Step 3 begins and `context.acceptanceCriteria` is known, create one subtask per AC named `AC: <criterion>`, description `Commit required when this AC's deliverable is complete (commit-per-deliverable gate); ACs that decompose one deliverable share its commit.`
**Behavior Rules:**
1. Redirect/early exit → mark preamble complete, stop. No Phase 2.
2. Conditional skip → report `Skipped: Step Xa (condition: <cond> not met)`. Silent omission forbidden.
3. `/work` is MANAGED — no `USER-EXTENSION` blocks to discover.
4. Track `in_progress` → `completed`. Never mark complete what you did not execute.
5. Post-compaction: re-read rule (auto-loaded), `TaskList` — first `in_progress` (or first `pending`) is resume point. No re-routing. Held output does not survive compaction: if Step 1d ran, re-run its `work-conditional-sections.js` command with the run's original arguments, and every `--section` load the run used (`3-host`, `4g`), before resuming.
6. Every `TaskCreate` MUST include `description` with the *why*. Subject = what; description = why.
7. **Per-sub-issue parent task lifecycle (epic/branch only):** Step 2b creates one parent task per remaining sub-issue. Mark the parent `in_progress` at the start of Step 3 for that sub-issue, and `completed` after Step 5. Per-AC subtasks nest under the active parent; delete or complete them before creating the next sub-issue's AC subtasks.
8. **Resume inside a sub-issue (epic/branch):** its step has no task — re-derive it from checked ACs, the `**Doc judgment:**` line, `### Files Changed` and board status.
## Workflow
**Execution order is heading order, not label order**: 1d before 1a; 4d, 4e before 4c.
### Step 1: Context Gathering (Preamble Script)
**First, once per invocation:** `node .claude/scripts/shared/lib/github-status.js --profile work` — print `report`, continue, never ask.
`node .claude/scripts/shared/work-preamble.js` with `--issue N`, `--issues "N,N,N"`, or `--status <status>`; `--assign` to auto-assign; `--schema` for the envelope. Parse JSON: `ok: false` → report `errors[]` (codes: the shell's Error Handling), STOP. `ok: true` → extract `context`, `gates`, `autoTask`, `warnings`, report.
**`gates.moveDeferred` set → nothing was moved.** The review gate will review or stop — Step 3's matrix for a standard issue, Step 2b-ii's tree gate for an epic or a branch tracker under `--nonstop` — so the preamble left the issue, its PRD tracker and the tree's root as found. Report `moveDeferred.reason` in one line and continue.
**Batch envelope (`--issues`, `--status`).** One `results[]` entry per member. Top-level `ok:false` (`ALL_MEMBERS_FAILED`) → report every member's error, STOP. A member with `ok:false` (`TREE_IN_BATCH` — run it alone) is reported and skipped. A member with `context.redirect` is **not** handed off mid-batch: work the others, then report `#N carries <redirectLabel> → run <redirect> #N`. Relay `warnings`. `--concurrent` on a selection: conditional file § Step 6.
**`context.redirect` set → hand off and STOP.** Set for a label in `WORK_REDIRECT_LABELS` (`work-preamble.js`): `test-plan` → `/review-test-plan`, and `qa-required` → `/qa` for a **single issue only** — under an epic or branch tracker a `qa-required` sub-issue is **skipped** with a pointer at Step 2b, never redirected mid-loop. Mark the preamble task complete, create **no** Phase 2 tasks (Behavior Rule 1), invoke the mapped command via the Skill tool with the leading `/` stripped — never a hardcoded name — and report the label and the command handed to. **Neither Step 3 gate runs**, and the preamble makes no status move. Why `prd` and `proposal` do not redirect: rationale file § Step 1.
### Step 1d: Load Conditional Sections
Trigger: `context.type` is `epic` or `branch`, or `--nonstop`, or `--concurrent`, or a selection of two or more issues. Run `node .claude/scripts/shared/lib/work-conditional-sections.js --type <epic|branch|standard> [--nonstop] [--concurrent] [--selection N]` right after the preamble and hold its output for the run: only the sections of `{frameworkPath}/Reference/work-execution-conditional.md` this shape needs — a default-mode epic gets Steps 2b and 2b-ii only. Absent trigger → skip with Behavior Rule 2's note.
### Step 1a: CI Wait (--wait)
**Trigger:** `context.wait == true`.
```bash
node .claude/scripts/shared/wait-for-ci.js --branch $(git branch --show-current) --sha "$(git rev-parse HEAD)" --timeout 300
```
Exit codes: `wait-for-ci.js --schema`. 0 (pass) and 3 (no runs for this branch/commit) continue; 1 (fail, bad arguments, or `gh` unavailable after retries), 2 (timeout, no jobs running) and 5 (timeout with jobs still running at the 15-minute cap) → **STOP**. Only a run on the head commit passed satisfies the gate.
### Step 1b: Epic Complexity Assessment
Body: conditional file § Step 1b, loaded at Step 1d when `context.type == "epic"` with `--nonstop`. Signals: `.claude/metadata/epic-complexity-signals.json`.
### Step 1c: Branch Sync
**Trigger:** always — once per invocation, after Step 1 (and Step 1a when `--wait`), before any commit; not repeated per sub-issue.
```bash
node .claude/scripts/shared/branch-sync-check.js
```
Same helper, statuses and `fetched: false` reporting as `03-startup.md` § Branch Sync Offer, which owns the table; `/work` differs in three places. **`behind`, no conflicting paths** → offer the fast-forward via `AskUserQuestion`; accept → `node .claude/scripts/shared/lib/rebase-guard.js --ff-only`, report its `message`; refusal → report git's error verbatim and continue, no retry. **`behind`, conflicting paths** → no pull offer; ask whether to continue on the stale base or STOP; never stash, discard, or revert. **`diverged`** → report `ahead`/`behind` and **STOP**; recovery is `/sync-branch`, `/done` on the issue still in review, or a manual push, then re-run `/work`. `upstream-gone` → report it and continue; never read it as `no-upstream`. `success: false` → warn, continue.
### Step 2: Framework Methodology Dispatch
Load `{frameworkPath}/{framework}/` core file from `framework-config.json`. Missing → warn, continue.
### Step 2a: Load TDD Checklist
Read `.claude/skills/tdd-process/tdd-checklist.json`. Valid per `tdd-checklist-schema.json` beside it (`red`/`green`/`refactor`, `failure-recovery`; optional `deepReference`) → `tddChecklist` = JSON. Invalid/missing → warn `"TDD checklist not found or invalid — using inline TDD behavior."`, set `tddChecklist = null`.
**Also resolve the verification mode** once per invocation via `resolveVerificationModeDetail()` (`.claude/scripts/shared/lib/framework-config.js`) — never per AC, never inferred from the repository: `{ mode }` is `automated-tests` (default) or `host-process`; relay its `warning` once. **Absent, unreadable or unrecognized all resolve to `automated-tests`**, the strict gate. **`host-process` → run `work-conditional-sections.js --section 3-host` and hold it for the run:** it replaces the RED and GREEN evidence of Step 3's TDD cycle.
### Step 2b: Prime Sub-Issue Task List (epic/branch only)
Body: conditional file § Step 2b, loaded at Step 1d when `context.type` is `epic` or `branch` — it also carries sub-issue processing order and what follows the last sub-issue. Contract kept resident: enumerate with the bare form `gh pmu sub list $ISSUE --json` (an object with nested `children[]`, GitHub open/closed only); board status is one `gh pmu view $N --json=status` per child — `work-preamble.js` already returns both, so never re-query.
### Step 2b-ii: Tree-Wide Review Gate (epic — #2748; branch tracker + `--nonstop` — #2749)
Body: conditional file § Step 2b-ii, loaded at Step 1d when `context.type` is `epic`, or `branch` with `--nonstop`, or a selection of two or more issues.
### Step 2c: Proposed Work Order (`--nonstop` epic/branch only)
Body: conditional file § Step 2c, loaded at Step 1d when `context.proposedOrder` is present (`--nonstop` on an epic or branch tracker).
### Step 3: Work the Issue
#### Step 3-i: Review-State and Pre-Work Status Gates
**Review-State Gate (mandatory, every issue — #2577, #3537):** **Before the first acceptance criterion of any issue is worked**, classify that issue's review state and act on it:
```bash
node .claude/scripts/shared/review-state.js --issue $ISSUE
```
`state` is exactly one of `never-reviewed`, `findings-pending`, `reviewed-clean`, `stale-reviewed`, `indeterminate`. The action for each state and run shape is data — `.claude/metadata/review-state-gate-actions.json` (its `actionMeanings` define each action), re-read from disk at use, never restated here. `reviewed-clean` and `indeterminate` **never prompt in any mode** — `indeterminate` fails open on purpose.
**`review` (`never-reviewed`, `stale-reviewed`): `/work` reviews the issue itself.** Spawn one Agent from `node .claude/scripts/shared/lib/issue-reviewer-brief.js --issue $ISSUE` (`--stale` when stale); its brief always passes `--step-wise` — never `Skill("review-issue")`, which does not return. Nothing moves meanwhile (`gates.moveDeferred`). Verdict: `reviewed` → continue to the Pre-Work Status Gate, no prompt; `pending` → this shape's `findings-pending` action; `labelAssigned: null` or a failed reviewer → STOP the issue, never treated as clean.
**`stop`** offers `/resolve-review #$ISSUE` via `AskUserQuestion`; accepting hands off to it and STOPs with the issue's status unchanged. **Declining STOPs too** — only `--unreviewed` waives `never-reviewed`, `stale-reviewed` and `findings-pending`; the run report names each waived issue and its state. `--nonstop` halts on `findings-pending`, after Step 2b-ii's up-front review.
The gate **does not re-prompt** for an issue already decided within the same `/work` invocation, including after compaction recovery — one decision per issue per invocation.
**Recorded, so the decision survives compaction.** At Step 1, once per invocation — never again on a compaction resume — run `node .claude/scripts/shared/lib/announce-ledger.js invocation --root <root>` (the issue, epic or branch tracker `/work` was given). Before classifying, look up `… gate --issue $ISSUE --gate review-state --root <root>`: a non-null `decision` was made in this invocation and is reused, never re-prompted. Record each decision with `… --decision <proceed|stop|halt>`, and each Pre-Work Status Gate outcome with `--gate pre-work-status --decision <moved|already>`. Step 6a audit (6) reports a processed sub-issue with no Review-State decision recorded.
**Ordering:** this gate runs **before** the Pre-Work Status Gate.
**Selections and tree gates.** At N ≥ 2, and on an epic or a branch tracker under `--nonstop`, Step 2b-ii classifies the whole set up front with one question, and this gate does not re-prompt for a member it decided — it still catches one added later or reached after a compaction resume. On two or more, report `reviewCount` before any review runs.
The trigger is the **workflow moment**, not the actor: inline or spawned alike, per issue at its turn — **each sub-issue** and batch member, never once for a tracker; not research/review/Explore Agents. Why `/work` reviews first, and why `indeterminate` fails open: rationale file § Step 3.
**Pre-Work Status Gate (mandatory, every issue — compaction-recovery safeguard + sub-issue transition):** **Before the first acceptance criterion of any issue is worked**, verify `in_progress` via `gh pmu view $ISSUE --json=status --jq='.status'`. Not in progress → `gh pmu move $ISSUE --status in_progress` before proceeding.
**A deferred start is completed here.** When Step 1 returned `gates.moveDeferred` and the run reached this gate — the review passed or was waived — also move `moveDeferred.prdTracker` when set, and on an epic the epic itself, to `in_progress`.
**Finished work is not reopened.** An In review or Done issue is never moved back to `in_progress`: the preamble skips such a sub-issue (`context.skipped`) and refuses `/work N` on one unless `--reopen` is passed (`gates.reopenedFrom`); its codes are in the shell's Error Handling.
Same trigger as the Review-State Gate. **Not** satisfied by the Step 1 preamble having run: for epics and branch trackers it moves only the tracker.
#### Step 3-ii: Peer Announcement — event 1
**Peer Announcement — event 1 (advisory):** **after** both gates above pass and before the first acceptance criterion is worked, announce that work is starting. Gate, dispatch and close-out are `09-review-execution.md` § Peer Announcements with `groups.work` in place of `groups.review`: resolve `node .claude/scripts/shared/lib/cross-session-config.js` **once per `/work` invocation**, reused unchanged for event 2 and every sub-issue. **Read the resolver; never re-derive the defaults inline, and never read `process.env`.** `notices` false → dispatch unchanged, only the caveat lines suppressed. `groups.work` false → events 1 and 2 **emit nothing**, no skip notice; both gates still run, and Step 6 still prunes, reports and STOPs. Relay the resolver's `implications` verbatim (`discovery` false turns every group off; an `IDPF_X_SESSION` off-value does too — report the `source` when it is `environment`).
```bash
node .claude/scripts/shared/announce.js --event work-started --issue $ISSUE
```
- **Never hand-compose the payload** — only the script's composition writes the ledger record Step 6a audits. Relay `warnings` verbatim.
- **A failed `SendMessage` is reported in words and recorded `failed`, never swallowed.** Never report a peer as *informed* on the strength of `shouldSend`.
- **Placement is the AC:** after both gates, never at Step 1. **Fires per sub-issue** under `--nonstop`, at the same moment as the two gates — not once per invocation naming the tracker.
- **Never a gate.** Fire-and-forget; a throwing helper or failed send is reported and work proceeds.
#### Step 3-iii: Per-AC Cycle
**Who implements:** `context.implementation`. `spawn` (default): each `requests[]` `request` to Agent unchanged, then its `onReturn`; not found → `onNotFound` only. `inline` (`--inline`; no Agent tool → `node .claude/scripts/shared/lib/concurrent-orchestration.js decide-path --no-agent`, `notice` once): the cycle below. A re-spawn first runs `concurrent-orchestration.js resume-brief --brief <its brief> --covered "<AC>" …`. Never set `model`. **The main session owns the gates, issue state, sweep and STOP**, acts on `unfinished` (STOP → REPORT → ASK) and makes the `06` offers; the Sub-Agent Review Gate applies to every spawn — inline it is N/A and Step 4's re-read verifies.
For each AC (or batch of related ACs): mark `in_progress` → TDD cycle (RED → GREEN → REFACTOR) → run the **per-AC test commands** below — all must pass → mark `completed` → **COMMIT** `Refs #$ISSUE — <description>`.
**Scoping is expressed in the project's own terms.** Run `node .claude/scripts/shared/lib/test-runner.js scoped --files <every file the AC changed>` and every command in its `runs[]`. It runs each suite's selector (`scopedSelect`, else `sweepSelect`) and passes the results to `scopedInvocations()` as `selections`; report each run's `selection`: `selected N of M`, else `touched tree — <reason>`; a suite declaring no narrowing runs unnarrowed. Never a whole test directory instead. The gate is the full sweep at Step 4f — once per sub-issue, after Step 4c — which is not optional.
**Empty selections:** a suite in `selectedNone` ran nothing and is not a pass — report it. `scopedSelect` may leave repo-wide guards to Step 4f and Tier 1, which run `sweepSelect`.
**Under `--concurrent`:** conditional file § Step 3: `--concurrent` Test Scope and the Merge-Back Review Gate.
**Commit-per-deliverable gate:** Commit when each acceptance criterion's deliverable is complete. **Group** when ACs describe parts of one artifact (a schema and its enums; a validator and its reject path; a helper's public API plus its error contract) — one commit. **Separate** when ACs introduce independent artifacts (different helpers, spec sections or subsystems). **When in doubt, separate.** **The gate:** do not start the next AC until the previous deliverable is committed.
**Mid-AC commit checkpoint:** fires **during** an AC, before its deliverable is complete, so a long investigative phase is not swept up later under the wrong issue. **Re-read `.claude/metadata/commit-checkpoint-signals.json` from disk** for the thresholds and prompt contract. Measure with `git diff --numstat HEAD -- <paths>` over this issue's declared scope plus the paths this run edited, never the whole tree; when any declared threshold is crossed, **ask** the session to name the verified milestone reached so far and commit it. **Offer, don't force** (`06-runtime-triggers.md`): a decline proceeds unchanged; any commit resets the accumulation. Inline path only (an implementer commits per AC itself), standard runs included. It measures volume within one AC, live; `nonstop-audit.js` audit (1) counts commits per AC after a run and is left unchanged (rationale file § mid-AC commit checkpoint).
**Commit named paths only:** `git add <path>…` then `git commit -- <path>…`, never `git add -A`/`.`: the index is shared with peer sessions.
**Sub-Agent Review Gate:** After any Agent returns, read the files it changed (`git show --name-only <sha>` per commit), verify them against the current AC and fix mismatches before committing. Mandatory when `strictTDD`; post-hoc otherwise. Agent summaries or passing tests never satisfy it — **file content must be read and verified**. **Direct-work path (no Agent spawn):** N/A; the **Pre-Work Status Gate** still fires, and Step 4's re-read verifies — a hard gate when `strictTDD=true`.
**TDD Execution (`tddChecklist` loaded):** for each phase, execute every item in `{phase}.required`, enforce `{phase}.gate` before proceeding. On `failure-recovery.triggers` match, execute `failure-recovery.steps`. **Deep Reference:** if a phase gate fails first attempt, check `{phase}.deepReference` — Read `.claude/skills/{skill}/SKILL.md`, retry. Missing skill → warn `"Deep reference skill '{name}' not found"`, proceed.
**TDD fallback (`tddChecklist == null`):** RED=failing test, GREEN=minimal pass, REFACTOR=analyze duplication/naming/complexity, report decision, keep tests passing.
**Contract tests:** when a new test's subject is a non-code artifact, declare `@subject` in its leading comment block as `{frameworkPath}/Reference/Contract-Test-Classification.md` directs.
**Host-process verification mode (`verificationMode: "host-process"`):** conditional file § Step 3-host, held from Step 2a. Without it the strict gate applies.
**Empty `autoTask.items`:** report the preamble's warning code with the issue's summary — `NO_ACCEPTANCE_CRITERIA_SECTION` (normal for a proposal, **unexpected** for a story, bug or enhancement) or `EMPTY_ACCEPTANCE_CRITERIA_SECTION` (never normal — verify the section) — then work the issue as a single unit. **Neither blocks nor prompts in any mode**; naming it keeps a vacuous pass visible.
### Step 3b: Documentation Judgment
Evaluate whether design-decision/tech-debt documentation is warranted. Re-read `.claude/scripts/shared/lib/doc-templates.json` from disk for criteria, paths, naming, and the document skeleton (its `templates` map, keyed `construction/design-decision` / `construction/tech-debt`). If warranted, create document and commit `Refs #$ISSUE`.
**Record the judgment in the issue body, either way.** Write one line, before Step 4c, using the `gh pmu view --body-stdout` → edit → `gh pmu edit -F` flow:
- `**Doc judgment:** none — <reason>` when no doc is warranted, with the reason in a few words;
- `**Doc judgment:** <path>` for each doc created (one line per doc).
On re-run, replace the line rather than adding a second. Step 6a audit (5) warns for a processed sub-issue whose body lacks the line.
### Step 4: Verify Acceptance Criteria (with QA Extraction)
**IMPORTANT — Ground in file state:** Re-read each file via Read tool before evaluating its AC. Do NOT evaluate from memory. Prevents batch fatigue hallucination.
Per AC: verifiable → `[x]`; unverifiable → auto-extract via Step 4a and apply its annotation **as the script emits it** — the box stays **unchecked** (`- [ ]`) by design (Option A): the QA sub-issue is the open gate (see Step 4b and `.claude/scripts/shared/lib/qa-config.json` `closurePath`). Do **NOT** mark a QA-extracted AC `[x]` — the one exception is the post-release kind, whose annotation arrives already checked (Step 4a). After all ACs resolved, update issue body via `.tmp-$ISSUE.md` flow (`gh pmu view --body-stdout` → edit → `gh pmu edit -F` → `rm`).
**Test-suite ACs:** an AC that restates the project's test command passing (`dischargedByWorkflow` in `.claude/metadata/ac-feasibility-prompts.json`) is checked from the Step 4f result once that sweep passes; it is never worked as a run of its own, which would execute the same suite twice. A selection-mode sweep (`selected N of M`) does not discharge it. Run the named command separately only when it differs from every declared sweep command (name the difference) or the verification set resolves to `none`.
**Out-of-phase ACs:** an AC whose completion condition resolves *after* this issue reaches `in_review` cannot honestly be checked here; leaving it bare deadlocks Step 5. Annotate it using `phaseFeasibility.annotationFormat` from `.claude/metadata/ac-feasibility-prompts.json` — e.g. `- [ ] Behavior documented in the release notes → GATE: release`. The box stays **unchecked** — same contract as QA; `review` and `release` are the only two tokens. **The AC text must name the event that resolves it** — **a token that cannot name its resolving event is not a gate**. Work another command's checklist owns (CHANGELOG, tagging, release publication → `/prepare-release`) is **removed**, not annotated.
#### Step 4a: QA Extraction
**Compose the fill first.** Write a JSON map `acText` → `{ steps, expectedResult, routes, postRelease }` to `.tmp-qa-fill-$ISSUE.json` from the parent issue and the AC's context (you hold it; the script does not), then run `node .claude/scripts/shared/qa-extract.js --issue $ISSUE --fill .tmp-qa-fill-$ISSUE.json` and `rm` the file. It reads `.claude/scripts/shared/lib/qa-config.json`, matches unverifiable ACs, files labeled QA issues and returns `{ matched, unfiled, warnings }`; apply each `matched` `annotation` to the parent body. Same in standard and `--nonstop`.
**Automation first:** a keyword match proposes, never files. An AC you can automate now is automated under `Refs #$ISSUE` and checked — no QA sub-issue. Otherwise its `routes` maps every `automationRoutes` id to the specific reason that route cannot reach the check; a missing, blank or `genericReasons` answer leaves it in `unfiled` — answer and re-run.
**Field types:** `steps` is a non-empty string or array of strings (write them unnumbered); `expectedResult` and optional `fixtures` are non-empty strings; any other type is named in `warnings`; `postRelease: true` files a released-hub check standalone, pre-checked (`gate-release`). **Skipping the fill is degraded, not neutral:** no `routes`, so nothing is filed; `fillPath`/`fillSources` report each field's source.
#### Step 4b: Force-Move Prohibition
**NEVER** use `gh pmu move --force` to bypass unchecked ACs on issues you implemented. Legitimate: epic parents, external closures, branch trackers, and the intentionally-open gate annotations below. Test-plan approvals are not in that list: their gates are **resolved** by `/review-test-plan` Step 5a, and `/work` redirects such an issue at Step 1.
The three markers — `- [ ] … → QA: #N`, `- [ ] … → GATE: review`, `- [ ] … → GATE: release` — with their meaning, precedent and closure rule are data: `.claude/metadata/ac-gate-markers.json`, re-read from disk at use, consumed here and at Step 5. The recognized gate tokens are exactly the ones that file lists.
Moving to `in_review` past **only** such lines is permitted. The exception is scoped strictly to lines carrying one of these markers with a recognized token and is **not** a general force permission — a bare `→ GATE:`, an unrecognized phase token, or the word "gate" in ordinary AC prose is still unfinished work.
**Shape is validated here; the claim is not** — `/review-issue`'s `ac-phase-feasible` criterion checks the claim (rationale file § Step 4). Detection: `story`/`enhancement`/`bug` label AND `in_progress` this session → **HALT** if any unchecked AC *lacks* both markers; report the unchecked (non-gate) count, verify via Step 4 instead.
<!-- FRAMEWORK-ONLY-START -->
**Sub-issue start SHA** (`<sub-issue-start-sha>`, Steps 4d/4e): derived from git at each use, never held in context — `<base>` is `git merge-base HEAD origin/main` (or `main`), `FIRST=$(git log --format=%H --grep="Refs #$ISSUE\([^0-9]\|$\)" <base>..HEAD | tail -1)`, then `git rev-parse "$FIRST~1"`. No such commit: neither step fires.
#### Step 4d: Minimize Touched Command Specs (FRAMEWORK-ONLY — dev repo)
**Trigger:** a commit in Steps 3/3b for the current sub-issue touched `CommandsSrc/*.md` (`git diff --name-only <sub-issue-start-sha>..HEAD -- CommandsSrc/`).
**Fast path first:** `node .claude/scripts/framework/minimize-helper.js carry-frontmatter CommandsSrc/<file>.md ...` carries each file whose body is unchanged since its recorded revision and refuses the rest with a reason. **Each refused file:** invoke `/fw-minimize-files CommandsSrc/<file>.md` via the **Skill tool** — a **generative LLM task**, never a script call (`validate-single-file` copies fail the Phase 2h-post ratio and 2h-post2 structural gates) — then verify Stage 1 (`.claude/commands/<file>.md`) and Stage 2 (`.min-mirror/Templates/commands/<file>.md`, FRAMEWORK-ONLY stripped) unless `minimize-helper.js stage2-excluded` lists it. Rebuild the extension registry (`node .claude/scripts/framework/build-extension-registry.js`) after either path, and commit outputs with the source: `Refs #$ISSUE — minimize <file>.md`.
#### Step 4e: Register Added Helpers (FRAMEWORK-ONLY — dev repo)
**Trigger:** a commit in Steps 3/3b for the current sub-issue added a `.js` under `.claude/scripts/shared/` or its `lib/` (`git diff --name-status <sub-issue-start-sha>..HEAD -- .claude/scripts/shared/`, status `A`). **Run the registrar; never edit by hand:** `node .claude/scripts/framework/register-helper.js <path-to-helper> [--gated]` (`--gated` wraps it in an `enableGitHubWorkflow` closure in `constants.js`). Idempotent; edits `framework-manifest.json` and `.claude/scripts/framework/constants.js` and **reports** the `@framework-script v0.128.0` JSDoc line for you to add; commit all with the helper (`Refs #$ISSUE`).
Steps 4d and 4e run before Step 4c and Step 5 so their commits are logged and gated, in default and `--nonstop` modes alike.
<!-- FRAMEWORK-ONLY-END -->
#### Step 4c: Log Changed Files to Issue Body (with state-drift gate)
**Runs after every step that can commit for the issue before the sweep** — after Steps 4d and 4e where they fire, so their commits are in `### Files Changed` and pass through the gate. A Step 4f fix commit loops back here.
Run `node .claude/scripts/shared/log-changed-files.js --issue $ISSUE` and append its stdout, when non-empty, to the issue body (`gh pmu view --body-stdout` → edit → `gh pmu edit -F`).
**Bounded to this branch.** `log-changed-files.js` and `scope-drift-check.js` read only the issue's `Refs #N` commits since the branch's merge-base with the default branch; pass `--since-commit` only to narrow further. A `Scope-Override:` comment older than that base is ignored, and the report names it.
**State-drift gate:** After the body update, run `node .claude/scripts/shared/scope-drift-check.js --issue $ISSUE` (JSON on stdout, report on stderr). Exit 0 → continue to Step 4f, reporting any advisory warnings; exit 1 → **HALT** with the violations and the resolutions below, never Step 4f/5.
**Two scopes, chosen by violation class:** `outside-declared-scope` is compared against `Files to modify:` / `**Files:**` **unioned with** any `### Files Changed` section, the one just appended included; `always-protected` against the **authored declaration alone** — a Files Changed section never satisfies it, whoever wrote it. Protected paths: `.claude/metadata/scope-drift-protected-paths.json`.
**One exemption, on a registrar run only:** its `registrarExemption` suppresses the halt for Step 4e's `framework-manifest.json` edit only when **every** trigger pattern matches; exempted paths stay advisory, and an absent or malformed block exempts nothing. Step 4e runs first, so this is evaluated in the same forward pass.
**On HALT, three resolutions:**
1. Add the offending paths to the issue body's `Files to modify:` section (then re-run Step 4c) — for an `always-protected` path only, where it is the **only** body-side resolution. An `outside-declared-scope` path is absorbed by the `### Files Changed` union; never edit `Files to modify:` for it. **On a reviewed issue this makes its review stale**, as `Files to modify:` is hashed: run `review-state.js --issue $ISSUE`, report `stale-reviewed` (work has started, so no `pending` relabel) and name `/review-issue #$ISSUE --force`.
2. `git revert` (or unstage) the out-of-scope change and re-run.
3. Add `Scope-Override: <reason>` to the most recent commit message OR an issue comment, then re-run; the next report echoes it.
The gate is additive — the Files Changed update happens regardless of its outcome.
#### Step 4f: Full-Suite Regression Sweep
After Step 4c, run the project's declared verification set before Step 5. Every command must pass. Failure blocks the `in_review` move — commit a fix (`Refs #$ISSUE`), re-run the sweep, and once it passes re-run Step 4c before Step 5. Under `--nonstop` on an epic or branch tracker **one** full sweep runs after the last sub-issue: conditional file § Step 4f: Cadence under `--nonstop`. **Default mode is unchanged:** a per-sub-issue STOP keeps its per-sub-issue sweep.
**The commands come from the project, never from this rule — and this rule names no runner.** Resolve them **once** via `resolveSuites()` from `.claude/scripts/shared/lib/test-runner.js` (`testing.suites[]`, the `verificationCommands` array, or the `testCommand` shorthand); `sweepInvocations()` returns the set to run. `framework-config.js` `resolveVerificationCommands()` is a thin delegate returning `{commands, source}`:
| `source` | Meaning | Action |
|---|---|---|
| `verificationCommands` | An ordered array is declared | Run **every declared command**, in declaration order |
| `testCommand` | The fallback: no array, or an empty one; a single command is declared | Run it |
| `none` | No `verificationCommands`, and no `testCommand` is declared | Run nothing; report the gap (below) and continue |
| `unreadable` | `framework-config.json` exists but does not parse | **Block `in_review`** (`blocksReview: true`); report the parse error, fix the file, re-run. Never the `none` report |
**Run every run `sweepInvocations()` returns, even after one fails, and report each result separately.** One command passing must never **mask** another failing — do not collapse the set into a single verdict:
```
Verification sweep (4 suites declared, 3 commands run):
  PASS  <command 1>   (js-unit, ts-unit)
  PASS  <command 2>   (ts-typecheck)
  FAIL  <command 3>   (mobile-e2e)
  NOT SWEPT           (js-e2e)
```
Any command failing blocks Step 5. A run merging several suites (`suiteIds`, `collapsed`) names every id and `kind` on its line and is never re-run per suite.
**Report each phase's verdict verbatim from `classifyRunResult()`; never re-derive it.** Non-zero `prepare` → `prerequisite failed`, and that suite's `full` is **not run**; non-zero `full` → `tests failed`; exit 127 or `spawnError: 'ENOENT'` (`.claude/scripts/shared/lib/runner-probe.js`) → `runner not found` naming the runner. Block `in_review` whenever a verdict carries `blocksReview: true`. **`manual-only` suites are listed as declared-but-not-run**, and **`sweep: false` suites as declared-but-not-swept** — one `NOT SWEPT` line from the helper's `skipped` list.
**A suite declaring `sweepSelect` is swept by selection.** Pass `selectorInvocations()` (`{files}` = every changed file) through `collectSelections()`, which merges a split selector's parts into one result per suite, to `sweepInvocations()` as `selections`; put each run's `selection` (`selected N of M`, or `full — <reason>`) on its line. A suite in `selectedNone` reports `selected none` — never a pass; its `notPassed` line reads `NOT A PASS`. **For a Jest suite the framework ships one:** `node .claude/scripts/shared/select-related-tests.js --files {files}`, offered by `/charter`, selects by Jest's import graph. A project writing its own prints one JSON document: `mode` (`selected`, `none` or `full`) and `tests` (for `selected`), optionally `total` and `reason`; one that cannot decide answers `full`, never fewer tests.
**When nothing is declared (`source: "none"`), report the gap and do not substitute one.** Emit:
```
No verificationCommands or testCommand is declared in
framework-config.json, so the verification sweep was NOT run. The
in_review move proceeds unverified — declare verificationCommands to
restore this gate.
```
Then continue to Step 5. Why it degrades, not halts, and names no runner: rationale file § Step 4f.
#### Step 4g: Independent Review
Before Step 5 (after Step 4f; under `--nonstop`, Step 4c) run `node .claude/scripts/shared/lib/merge-back-gate.js review-plan --issue $ISSUE` (plus `--no-review` if set) and act per conditional file § Step 4g — not loaded at Step 1d → `work-conditional-sections.js --section 4g`. `workReview` (`always`/`off`) gates it; a skip is never a pass; a `fail` after the last cycle halts. Correctness leftovers are filed at or above the rubric file threshold, the rest logged. `--concurrent`: the Merge-Back Review Gate.
### Step 5: Move to in_review
```bash
gh pmu move $ISSUE --status in_review
```
If the only remaining unchecked ACs are intentionally-open gates — `- [ ] … → QA: #N`, `- [ ] … → GATE: review`, or `- [ ] … → GATE: release` — the plain move fails checkbox validation. Use `--force`, permitted by the Step 4b exceptions — valid **only** when *every* remaining unchecked AC carries one of those markers:
```bash
gh pmu move $ISSUE --status in_review --force
```
If even one unchecked AC lacks a marker, do **not** force: that is genuinely unfinished work, and Step 4b's prohibition applies in full.
**Closure differs by marker** — the `closure` field of `.claude/metadata/ac-gate-markers.json`. **Check a gate box when its named resolving event has occurred, not because the issue is closing** — a gate that never named one is reported at `/done`, never ticked on the way past.
### Step 6: STOP Boundary — Cleanup, Report, and Wait
Step 6 is a three-part sequence executed in order. Task-list cleanup is **part of** the STOP sequence, not a sibling step after the STOP directive — do not treat `**STOP.**` in part (3) as halting before parts (1) and (2) have run.
**(1) Prune the task list** (runs unconditionally — standard, epic, and branch tracker paths; all modes and issue types):
1. `TaskList` — enumerate all tasks.
2. **Report before deleting.** Only run-level step tasks (all of them on a standard run) and per-sub-issue parents: report each still `pending` or `in_progress` as `Not executed: <subject>` in part (2), including a parent left `in_progress` after its `in_review` move.
3. For every task owned by this `/work` invocation (subject prefix `Step Xa:`, `Step N...`, `AC: <criterion>`, `Sub-issue #N:`, or the Phase 1 preamble task), mark `status: deleted` via `TaskUpdate`.
4. Do **not** delete tasks created outside this invocation (e.g., the user's own TODOs).
**(2) Emit the report:**
```
Issue #$ISSUE: $TITLE — In Review
Say "done" or run /done #$ISSUE to close this issue.
```
**(2a) Peer Announcement — event 2 (advisory):** inside this sequence, after the report in part (2) and **before** the STOP directive in part (3) wherever one exists — not after it, where a STOP would mean it never runs.
```bash
node .claude/scripts/shared/announce.js --event work-completed --issue $ISSUE
```
Send and close out exactly as at event 1, **subject to the same `groups.work` gate** — reuse the state resolved at event 1, so one invocation cannot announce a start it never matches with a completion.
- **The commit set is derived by the script, never assembled here.** Read the envelope's account: `commitSource` (`derived`, `supplied`, `unavailable` — the announcement still goes, saying nothing landed — or `not-applicable`), `announcement.verified`, and `announcement.unresolvedCommits`. Relay `warnings` verbatim.
- **Fires per sub-issue.** Under `--nonstop`, event 2 fires as **each sub-issue** reaches `in_review`, right after its `Sub-issue #N: $TITLE → In Review (M/T processed)` report — **not** once at the end of the run. **`issues: [$ISSUE]` is singular by design** — never the processed set.
- **The empty payload stays truthful:** zero `Refs #$ISSUE` commits still emits, implying nothing landed. **A throwing helper must not abort this sequence** — parts (1), (2) and (3) run regardless.
**(3) STOP.** Wait for "done". Do NOT close.
**Review-lifecycle events are defined in `09-review-execution.md` alone;** `/work` fires none.
**Autonomous Epic/Branch processing:** sub-issue order (`context.processingOrder`; `qa-required` and finished sub-issues skipped), the default-mode one-sub-issue-per-invocation STOP and what follows the last sub-issue: conditional file § Step 2b.
**`--nonstop`, `--concurrent` and `--nonstop --concurrent`:** conditional file § Step 6: `--nonstop` and `--concurrent` Processing — no STOP between sub-issues under `--nonstop` or groups under `--concurrent`, halts, resume from the `in_progress` sub-issue parent, else the first member of `context.resumeOrder` (never `gh pmu sub list` alone), and a resumed `--concurrent` run. `--agents` without `--concurrent` is reported as ignored.
#### Step 6a: Post-Nonstop Audit
Body: conditional file § Step 6a, loaded at Step 1d when `--nonstop`.
**End of /work Execution Rule**
