---
version: "v0.134.0"
allowed-tools: Bash, Read, AskUserQuestion, Skill, SendMessage
description: Verify one qa-required issue through a bounded set of outcomes and offer to close it with recorded evidence, using the IDPF framework.
argument-hint: "#issue [--pass] [--assign] [--full-test] [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
# /qa
**Not `--with qa`.** `review #42 --with qa` loads `Domains/QA-Automation/review-criteria.md` as extra review criteria; `/qa #42` verifies one `qa-required` issue and offers to close it. Same two letters, different command.
A `qa-required` issue is a **gate**, not a story (`02-github-workflow.md` § Closure contract): its parent carries `- [ ] … → QA: #N` and cannot reach `done` until this issue closes and that box is checked. It needs *verification*, not review. `/qa` sweeps for prior art first, so an overtaken check is retired rather than worked; then verifies through three outcomes in preference order, offers closure on the recorded evidence without running a test (only `--full-test` runs the declared suites), and on acceptance closes the issue with evidence recorded and ticks the parent's line. Every non-passing outcome STOPs and closes nothing. Design record: #2818.
---
## Prerequisites
- `gh pmu` extension installed
- `.gh-pmu.json` configured, with the `qa_required` status alias (#2821)
- Issue carries the `qa-required` label
---
## Arguments
| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes, unless `--full-test` | The `qa-required` issue to verify (`#42` or `42`). One per invocation; with neither, `/qa` asks for the issue and does nothing else |
| `--pass` | No | Records a passing verdict with pre-generated evidence the person confirms — § Recording a PASS typed on the command line (#3011). Any other trailing token is **reported as unrecognized and ignored** (rule 02 pass-through), never parsed as a second issue number. There is deliberately no `--fail`: a failure's observed result cannot be pre-generated |
| `--assign` | No | Direct invocation only: assign to the current branch first, no prompt. Never arrives via the `/work` redirect — see § Branch assignment |
| `--full-test` | No | Run every declared non-manual suite, unnarrowed — § Full-test run (#4395). The only argument that runs tests. With an issue it is Step 4's green condition; without one it runs, reports and STOPs, touching no issue |
| `--help` | No | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js qa`, report its output, and STOP.

**Retired forms:** `PASS` typed bare after the issue number (any case) is no longer accepted — reject it with a message naming `--pass`, and do nothing else.

**Retired forms:** `PASS` typed bare after the issue number (any case) is no longer accepted — reject it with a message naming `--pass`, and do nothing else.

---
## Execution Instructions
**`/qa --full-test` with no issue number skips everything below:** § Full-test run, then STOP — no step tasks, no § Gate decisions, no § Branch assignment, none of Steps 0–6.
**Task creation.** No routing decision: create every step task upfront, **in one message as parallel tool calls** (`07-task-creation-timing.md` § Emission). Track `in_progress` → `completed`; never mark complete what was not executed. Prune this invocation's tasks at the Step 6 STOP.
**How `/qa` is reached.** Directly, or via `/work #N` on a `qa-required` issue: `work-preamble.js` sets `context.redirect` to `/qa` and `/work` hands off before either Step 3 gate runs (#2824). Under an epic or branch-tracker run `/work` skips `qa-required` sub-issues with a pointer here — a mid-loop `Skill` transfer never returns to the loop.
### Gate decisions
The redirect hands both rule `08` Step 3 gates to this command:
- **Pre-Work Status Gate applies; `/qa` owns the `in_progress` move.** Before any verification: `gh pmu view $ISSUE --json=status --jq='.status'`. Accept `qa_required` or `backlog` as origin (creation status since #2821, and where pre-existing issues sit) → `gh pmu move $ISSUE --status in_progress`. Already `in_progress` is fine. Closed or `done` → nothing to verify, STOP.
- **Review-State Gate does not fire.** `never-reviewed` is a QA issue's normal and permanent state — `qa-extract.js` creates it, nothing reviews it. A check to run rather than a deliverable to review: `review-state.js` is not called, no review offered.
### Branch assignment
The verification needs a place and a time. Delegate to `.claude/scripts/shared/assign-branch.js` throughout — never `gh pmu move --branch` by hand.
| Situation | Behavior |
|---|---|
| Already assigned | **Leave it.** Report the assignment; an issue on another branch is not moved. Common case since #2821, including every `/work` redirect arrival |
| `--assign` (direct invocation) | `node .claude/scripts/shared/assign-branch.js "$ISSUE"` — current branch, report. No prompt; the flag is the answer, as on `/work` |
| Unassigned, no `--assign` | **`AskUserQuestion`** over open branch trackers, current branch recommended, then `node .claude/scripts/shared/assign-branch.js --branch "<branch>" "$ISSUE"`. The chosen branch records where the check ran |
| No open branch tracker | Report the verification as **unattributed**, continue. **Never create a branch from `/qa`** — `/assign-branch` owns `gh pmu branch start` |
**`/work --assign` is consumed by the preamble, never forwarded.** The preamble assigns before detecting the redirect, so the *Already assigned* row fires; forwarding would re-run `assign-branch.js` as a no-op that asserts nothing. `/qa`'s own `--assign` is for direct invocation only.
---
## Workflow
### Full-test run (`--full-test`)
**Tests run only under `--full-test` (#4395):** every declared non-manual suite, unnarrowed — `resolveSuites()` (`.claude/scripts/shared/lib/test-runner.js`) into `sweepInvocations()` with `sweepScope: 'all'` and no `selections`, each run its suite's `full` command after any `prepare`:
```bash
node -e "const t=require('./.claude/scripts/shared/lib/test-runner.js');const r=t.resolveSuites(process.cwd());console.log(JSON.stringify({source:r.source,...t.sweepInvocations({suites:r.suites,sweepScope:'all',source:r.source,error:r.error})}))"
```
Run every phase in order from the run's `cwd`, continuing past a failure; report each command's `classifyRunResult()` verdict verbatim. `manualOnly` (`execution: "manual-only"`) and `skipped` (`sweep: false`) suites are **not run** — never a pass. `source: "none"` or `"unreadable"` is reported and is not green.
**`/qa --full-test` with no issue number** runs and reports, then **STOP**: no issue read, moved, commented on or closed, no parent line ticked, no step tasks, none of Steps 0–6; `--pass`/`--assign` reported as not used. `/qa #N --full-test` runs Steps 0–6 and this run at Step 4 as the closure's green condition.
### Step 0: Setup
1. `gh pmu view $ISSUE --json=number,title,labels,status,body`. No `qa-required` label → report that `/qa` verifies QA gates only (stories and bugs are `/work #N`), STOP. `gh pmu` error → report, STOP.
2. **Identify the parent** from the body's `Parent: #N — <title>` line (`qa-config.json` `bodyTemplate`). Record `$PARENT`; none → record `none` (Step 3a reports it by name).
3. Apply § Branch assignment.
4. Apply § Gate decisions — the Pre-Work Status Gate move.
5. Start the run's touched-path set empty; every path this invocation creates, deletes or modifies is appended. § Commit-before-close reads it.
### Step 1: OBE sweep — before any outcome is chosen
A QA issue can be old enough that what it verifies no longer exists (the oldest live ones verify CodeQL alerts as filed). Working it through the outcomes closes a gate on a check that no longer describes the code, so `/qa` sweeps for prior art **first**, reusing the #2514 procedure: surfaces, excludes, term derivation, dispositions and body formats come from `.claude/metadata/prior-art-sweep.json`, re-read from disk, **not restated** here.
**Always-on; only `reviewSweep: off` suppresses.** Decide via `decideFlagSweep({reviewSweep})` from `.claude/scripts/shared/lib/prior-art-marker.js`, `reviewSweep` from `ensureReviewSweep(process.cwd()).mode` (`framework-config.js`), as `/review-issue` Step 2a-iv does:
```bash
node -e "console.log(JSON.stringify(require('./.claude/scripts/shared/lib/prior-art-marker.js').decideFlagSweep({reviewSweep:REVIEW_SWEEP})))"
```
Returns `{sweep, refused, mode, message}`. `full`, `recommend`, `flag-only` all **sweep** — OBE detection is the point, not an optional extra, so the review commands' `recommend` default does not apply. `off` → no sweep, no write; report `message` **verbatim**, run **continues** to Step 2. Never halt on a refusal the user chose.
**Why `decideFlagSweep`, not `decideSweep`:** `decideSweep`'s `isExemptFromSweep(createdAt)` cutoff exempts issues predating the feature — precisely the OBE candidates — so there is **no `createdAt` cutoff** here; its `pass` on an existing marker would skip an issue whose earlier sweep is itself stale, so **an existing marker forces a re-sweep**. The flag path has neither short-circuit (#2725).
**Terms derive from the parent, not the QA body alone.** A QA body is thin. Term source: the parent's title, its `### Files Changed` section and the QA `### Steps to Perform` together; the config's `termDerivation.targetFiles` guidance says why file paths outrank vocabulary.
**Resolve surfaces first:** `node -e "console.log(JSON.stringify(require('./.claude/scripts/shared/lib/prior-art-surfaces.js').resolveSurfaces(require('./.claude/metadata/prior-art-sweep.json'), process.cwd())))"` (`resolveSurfaces`). An absent surface is skipped, not fatal. **`partial: true` is a failed sweep** — zero surfaces resolved, or only decision-record roots did (`reason` says which): still search what `resolved` lists and issue history, then emit `PARTIAL` (`partialFormat`) in place of the found or none-found line, never a clean result. Evidence still decides: `obsolete` or `already-shipped` acts as below; else continue to Step 2 with no `none-found` verdict.
**Write the result** into the QA body under `**Prior Art:**` via `insertPriorArtSection` from the same helper (`.tmp-$ISSUE.md` flow), so `classifyMarker` recognizes it and a later run sees a sweep was done — never treating the marker as a reason not to sweep again.
**Verdicts:**
| Verdict | Action |
|---|---|
| `obsolete` | **Offer** to close as `not_planned` via `AskUserQuestion` (close recommended, "leave open" alternative). On acceptance: `gh issue comment $ISSUE -F .tmp-qa-close-$ISSUE.md` recording the signals, `gh issue close $ISSUE --reason "not planned"`, `gh pmu move $ISSUE --status done`; then rewrite the parent line via `.tmp-$PARENT.md` to `- [x] ~~<acText>~~ → QA: #N (obsolete: <one-line reason>)`, **preserving `→ QA: #N` verbatim** so `ac-gate-markers.json` `qa.pattern` still matches. Box closed so the gate releases — open recreates the `--force` Step 4b forbids — text struck so a released gate is not read as verified. **A decline leaves both issues untouched.** Either way STOP: no outcome for an obsolete check |
| `already-shipped` | Reads as **already verified**: evidence the check was performed exists. Step 4 with that evidence; close as completed through the normal Step 5 terminal state, **citing the evidence found** |
| `found-but-warranted`, `none-found` | Record the section, continue to Step 2 |
### Step 2: Prior evidence
A QA issue that reached outcome 3 earlier may already carry the answer. **Read the evidence comment first:** `gh issue view $ISSUE --comments --json comments --jq '.comments[].body'`, latest comment whose first line is `**QA Evidence:**`.
| Found | Action |
|---|---|
| `PASS` | Skip Step 3. Body still carries `**Fixtures created:**` → raise the **teardown gate** now (outcome 3 § Declared board fixtures, gate 2) — evidence recorded, fixtures served. Then Step 4 with the comment URL as evidence |
| `FAIL` | Report the recorded failure verbatim, **STOP** — a real finding for the parent, not a formality. Recorded fixtures are **left standing — the reproduction**; the teardown gate is never raised on a `FAIL` |
| absent | Step 3; if outcome 3 is reached, the report is emitted again |
The human still performs the check; this step removes the bookkeeping, not the check.
**`--pass` (#3011) does not change this table.** An existing `PASS` still short-circuits to Step 4 with **no second comment** — `--pass` is reported as redundant. An existing `FAIL` is **never silently overridden**: one `AskUserQuestion` names the recorded failure and asks whether the check was re-performed and passed; only an explicit yes proceeds to § Recording a PASS typed on the command line, and the default keeps the `FAIL` and STOPs. Absent → Step 3; `--pass` applies only where Step 3 says.
### Step 3: Outcome selection
Three outcomes, **in preference order**; take the first that applies.
**`--pass` does not choose the outcome (#3011).** Step 3 runs as normal, flag or not. `--pass` applies **only when Step 3 resolves to outcome 3**, entering § Recording a PASS typed on the command line in place of the verdict question. Outcome 1 or 2 → `--pass` is **reported as not used**, naming the outcome, and the run continues on that outcome's path — `--pass` never bypasses outcome 1's cited coverage or outcome 2's red-suite rule.
#### Step 3a: Candidate derivation (bounds outcome 1)
Nothing in the framework matches a described behavior to a test; pairing is a skill, so the candidate set is **derived, not guessed**:
1. **Parent** — `$PARENT`.
2. **Sources** — the parent's `### Files Changed` section (`log-changed-files.js`, `/work` Step 4c — present by construction for an issue Step 4a filed).
3. **Candidates** — `node .claude/skills/tdd-refactor-coverage-audit/scripts/test-coverage-audit.js --since-commit <parent-start-sha>` (SHA preceding the parent's first `Refs #$PARENT` commit). The returned pairing is the candidate set — bundled conventions plus any `framework-config.json` `testCoverageAudit` override. **The pairing is never re-derived in prose.**
4. **Search only the returned set.** No candidate covers the described steps → outcome 2. Not "search wider".
**Degradation names its cause.** Missing parent (`none`), no `### Files Changed` section, or `tdd-refactor-coverage-audit` skill absent (`.claude/skills/tdd-refactor-coverage-audit/` not present — skills are copied per project) → report **which**, **by name**, fall to outcome 2. Do **not** substitute an unbounded search.
#### Outcome 1: Existing coverage
A candidate test already exercises `### Steps to Perform`. Cite it as the verification evidence, without running it (#4395): the test file, the assertion and the correspondence below are the evidence, and the run proceeds to Step 4. `/qa` runs a test only under `--full-test` (§ Full-test run).
**The candidate set is class-aware: a `flow` match counts, found by annotation (#2865).** Step 3a's skill classifies each candidate `module`, `flow` or `contract`; outcome 1 takes the first two:
- **`module`** — stem-paired, as before. Unchanged.
- **`flow`** — a spec whose leading-block `@covers` names **the parent issue or one of its ACs**. Filename is irrelevant: that class pairs by annotation, so a stem-shaped search never finds it.
**Additive — a module match is still a match.** Narrowing to flow breaks every stem-paired QA issue.
**Missing a flow match yields the wrong OUTCOME, not a missed match.** Outcome 1 falls to outcome 2, which offers to **author** a test that exists; the duplicate is a stem-named module test pairing against a source the flow spec already covers — the command meant to find coverage duplicating it.
**The match is justified, not asserted:** evidence names the test file, the **assertion within** it, and *why* it covers `### Steps to Perform`. A named test with no stated correspondence is the wrong-test failure wearing a citation. **Unchanged for a `flow` match, and matters more there:** a flow spec is named for a journey, so its name reads as relevant to almost anything.
#### Outcome 2: No coverage, automatable
Name what a test would assert, **resolve where it goes**, then **offer** to author it (`06-runtime-triggers.md`, *offer, don't force*) via `AskUserQuestion`.
**Placement is resolved, never chosen (#2860).** Outcome 2 is reached exactly when Step 3a returned no covering candidate; it resolves against **the same authority**, never judgment. A test placed by judgment is born unpaired: the audit reports the source uncovered and the test an orphan — both true, neither actionable.
1. **Conventions** — `.claude/skills/tdd-refactor-coverage-audit/resources/test-coverage-conventions.json` merged with `framework-config.json` `testCoverageAudit` via the skill's `mergeConfig`: the single pairing authority, the one `/add-story` Phase 4 Step 3a names. **Do not declare a second convention source** — a second rule set drifts from the reader silently, invisible until two commands disagree about where a test belongs.
2. **Language** — `detectLanguage` over the implicated source from Step 3a's `### Files Changed` set.
3. **Candidate path** — `expandTestPatterns` for that language, `{dir}`/`{stem}` from the source path. **Never re-derive the substitution in prose.**
4. **Class** — `classifyTestFile` says whether the location is `module` or `flow`.
**A flow check resolves to the declared e2e suite, not a module stem.** A check is a **flow** when it crosses modules, or the parent's `### Files Changed` names **more than one source with no single owner**:
- Location from `framework-config.json` `testing.suites[]` — the entry whose `role` is `e2e` — at its `match[]` globs. The project declares the layout; this spec names no directory.
- Propose a **flow-named** spec — named for the journey, not a source stem — carrying the `@covers` annotation below.
- **A manual-only suite is still a target (#3362).** A suite declared `execution: "manual-only"` is still a valid placement: it is kept out of the sweep and CI, not out of `/qa`. Place the spec there and /qa runs it itself, scoped to it, after the suite's `prepare` (pack/build) phase.
- **A stem-named module test is never the answer for a flow.** It pairs against a source it does not exercise, so the audit reports that source covered and the real gap disappears — worse than the orphan it avoids, since nothing is left to report.
**No path resolves → name which condition failed, then ask.** Three conditions, each **by name**, never one "could not resolve" line — they have three different remedies:
| Condition | Meaning |
|---|---|
| the **language is absent from the conventions** | the merged authority has no entry; remedy is an `additionalLanguages` entry, not a guessed path |
| **no source could be inferred** | the parent carries no `### Files Changed`, or nothing in it owns the described steps |
| **no e2e suite** is declared for a flow | `testing.suites[]` has no `role: e2e` entry, so the location is undeclared — remedy is harness selection, not a directory invented here |
Ask where the test should live via `AskUserQuestion`. **It never places silently** — an unexplained path is indistinguishable from a resolved one until the audit disagrees.
**The path is shown in the offer, before authoring** — the **resolved path**, or on the unresolved branch the **user-supplied** path from the answer — so placement is confirmed with the authoring decision.
**An absent input is named by path; if two are absent the report names both (#2861).** Two inputs can be missing **independently** and degrade identically — placement asked, not resolved — so each is named: an unexplained question is indistinguishable from never resolving, and a **degraded** run reads as normal.
| Absent | Consequence | Report |
|---|---|---|
| `.claude/skills/tdd-refactor-coverage-audit/` | no conventions, no primitives, no candidate path. Skills are **copied** per project, so one that never imported it has neither | name the directory, fall to asking placement — the named-cause degradation Step 3a applies to outcome 1 |
| `.claude/rules/08-work-execution.md` | the accept path delegates its pipeline to rule `08` **by reference**; absent from context it resolves to nothing and the TDD cycle, gates and sweep go unrun | name the rule file; say the pipeline cannot be followed by reference |
**When both are absent, name both — never one:** naming one sends the reader to fix half a problem and report success; the unnamed half fails silently. **Ask placement either way; never guess a path** — that reinstates the defect above where it is least likely to be noticed.
**Rule `08` goes missing without being deleted.** A junctioned `.claude/rules` (#2736, until `px-manager#1146`) resolves for `cat`/`ls` but is invisible to auto-discovery: present and readable, never in context — naming only the file sends a reader hunting something that is not missing.
- **Decline** → report the gap and where it would have gone, **STOP**, mutating nothing.
- **Accept** → the story pipeline, **by reference**:
> Run **Steps 3, 3b, 4c, 4d, 4e and 4f** of `08-work-execution.md` unchanged — TDD cycle with commit-per-deliverable, documentation judgment, `### Files Changed` append with scope-drift gate, minimization and registration where they fire, full verification sweep — then return here. **Step 4 and Step 4a are excluded**: a QA issue has no AC section, so Step 4 would pass **vacuously** and 4a would run `qa-extract.js` over a QA issue. Step 4 of this issue is the closure condition below.
**Why not `Skill("work", …)`:** rule `08` is auto-loaded, so the pointer costs nothing; re-invoking `/work` needs a `--no-redirect` flag it does not parse, and adding one recreates the **routing loop**. Rejected; not re-proposed.
**Nothing is skipped because the deliverable is "only a test."** RED first — a test green on first run has proven nothing — then GREEN, REFACTOR, commit-per-deliverable, `### Files Changed` append and scope-drift gate, full Step 4f sweep. Every touched path joins the run's set.
**Commit contract for the authored test** — provenance in two places:
- **Commit message** — `Refs #N — <what the test verifies>`, **before the closing report**, so a QA issue never closes citing a test that exists only in the working tree.
- **In-file comment** naming the QA issue it discharges and the **parent AC**. Without it the test has **no stated reason to exist** and the next coverage audit deletes it as **redundant** — silently re-opening the manual check, with the QA issue long closed.
**A flow spec carries that provenance as an ANNOTATION, in its leading comment block (#2864).** A **flow spec** sits in a `classes.flow` location; write the comment above as the reader's own tags, per the `flowAnnotation` grammar in the imported `test-coverage-conventions.json`:
- `@covers #<qa-issue>` and `@covers <parent AC reference>` — **repeatable**, so neither displaces the other.
- `@flow <name>` where the journey has a stable name.
**Position is the requirement, not decoration.** The reader parses the **leading comment block only** — a tag below it is prose, so a tag inside a test-case string cannot silently pair a spec. A comment placed lower satisfies the clause above and still leaves the spec **`flow.undeclared`**: an orphan at the next audit.
**Reference the grammar; never restate the tags here.** They arrive by `/fw-import-skills`; a second definition drifts at the next import, invisibly, until a spec stops pairing.
**A module test is unaffected by `@covers`** — the classifier reads flow tags only in a flow location, so a `@covers` tag on one declares nothing; module tests keep the plain in-file comment.
**A contract test carries `@subject` instead (#2904).** When the authored test's subject is a non-code artifact — a contract test as `{frameworkPath}/Reference/Contract-Test-Classification.md` defines one — declare each subject with `@subject` in its leading comment block, beside the provenance comment. That document owns classification, placement and grammar; **do not decide the class by judgment here** or restate its rule. Undeclared, the next audit counts it a module orphan.
#### Outcome 3: Manual-only
Verifiable only by a person, and only once every automation route failed for a stated reason (entry gate below). A deployed hub, a real remote account, a second OS the session cannot reach, a re-scan are reasons a route fails, not categories that skip the question; rendered output is not one — the DOM, a screenshot comparison or the accessibility tree can usually assert it. **STOP with a structured report and leave a closure path.** Do not move the issue, check a box, or touch the parent's gate line.
**Entry gate (#3362) — no Outcome 3 report is emitted unless automation was exhausted.** First write a JSON map of every `automationRoutes` id in `.claude/scripts/shared/lib/qa-config.json` → the specific reason that route cannot reach `### Steps to Perform` to `.tmp-qa-routes-$ISSUE.json`, run `node .claude/scripts/shared/qa-extract.js --check-routes .tmp-qa-routes-$ISSUE.json`, remove the file. Exit 0 (valid) → the report. Exit 1 (invalid: a route missing, blank, or a `genericReasons` answer such as "it's visual" or "native dialog") → Outcome 2, naming each flagged route; automatable until a specific reason says otherwise. A credential or account the session does not hold is a valid reason, stated as such; that handing it over is cheaper is not.
**A release command in the steps (#4370).** When `### Steps to Perform` needs `/prepare-release` or `/prepare-beta` and the parent still gates on this issue (`- [ ] … → QA: #$ISSUE`), lead the report with the circular dependency: the parent cannot leave review until this issue closes, and the release the steps need waits on the parent — nobody can perform the check as filed. Do not ask for a verdict; name both remedies and let the user choose: re-file as the post-release kind (unlink it from the parent and its branch; rewrite the parent line per `.claude/scripts/shared/lib/qa-config.json` `postReleaseAnnotationFormat`, `- [x] … → GATE: release → QA: #$ISSUE`), or rewrite the steps to reach the check without a release command. /qa applies neither itself.
The report names:
1. **Numbered concrete steps** requiring a person — commands to run, what to open or click, in order — and why automation does not reach them: each automation route with its reason, from the entry gate's validated list. Not a restatement of `### Steps to Perform`.
2. **The environment** needed.
3. **The evidence that would close the issue** — the observable property that separates PASS from FAIL (e.g. "the use-case diagram renders as an SVG with 3 actors"), never "looks correct".
4. **Location** — the exact path, URL or UI location of each thing to inspect, findable without searching; a generated artifact is named here by its scratch path.
5. **A ready-to-paste comment template**, written to `.tmp-qa-evidence-$ISSUE.md` (remove after showing):
```
**QA Evidence:**
- Date: YYYY-MM-DD
- Environment: <where the check was performed>
- Steps performed: <what was done, in order>
- Observed result: <what happened>
- Verdict: PASS | FAIL
```
```bash
gh issue comment $ISSUE -F .tmp-qa-evidence-$ISSUE.md
```
**Items 1–4 are emitted as visible session output, in full, before any `AskUserQuestion`, on every Outcome 3 run (#2979)** — printed, not summarized, and **never as a reply** to the verdict question's *Not yet performed* option, the branch where the report reached only those who had already said they had not checked. Writing it only to `.tmp-qa-evidence-$ISSUE.md`, or only to the issue, **does not satisfy** this: a file nobody opened is not something a person has been shown. Item 5's template is in addition to the printed report, never a replacement.
**Why the order is the contract:** the question asks a person to vouch for a check, so asking first means whoever picks *Record PASS* certifies steps they were never shown — *verdict stays human* reduced to confirming this session's account of itself. It also makes asking on a first run harmless: nothing records that a report was shown, so the order is what carries the guarantee.
A later `/qa #N` finds it at Step 2 — `PASS` offers to close via Step 5 naming the comment, `FAIL` reports and STOPs, absent re-emits this report.
##### Generating the artifact before hand-off (#2973)
When the check is on something locally producible (rendered diagram or HTML page, generated doc, command output, sample file), produce it **before** the report, so the person inspects what the change produced instead of reproducing it.
**Only when the producer is named:** the QA body or the parent's `### Files Changed` names the producing command or file. **Never guess a command** — with nothing named, the report says the artifact could not be generated and why; likewise when it cannot be produced here (deployed hub, second OS, real remote) — say so and why, so absence is visible.
**Where:** `.tmp-qa-artifact-$ISSUE.<ext>` (or a `.tmp-qa-artifact-$ISSUE/` directory), named under item 4 (**Location**); open or print it where practical.
**Consent:** producing into `.tmp-*` with no side effects outside the working tree needs no question. Writing outside `.tmp-*` or touching shared state (board, remote, service) asks first via `AskUserQuestion`, same shape as the fixture gates; default is not to generate. **Never in an unattended run** — nobody to answer; the report is emitted without generating.
**Cleanup:** the artifact is **kept through the STOP** and named in the report; removed when the verdict is recorded on a re-invocation (below), otherwise by the #2771 startup sweep once stale.
**Generating the artifact is not verifying it** — the observation and the verdict stay human, recorded through the evidence template.
##### Recording the verdict on a re-invocation (#2835)
The template above serves the hand-off path. On a **direct** `/qa #N` re-invocation the check has already been performed, so the paste is clerical. After the structured report raise **one** `AskUserQuestion` — *Record PASS*, *Record FAIL*, *Not yet performed*; **the default when nothing is chosen is *Not yet performed***, leaving the run untouched.
**Prompt shape (#4353, superseding #3233's option previews):** (1) the printed report, then the call with the unprefixed options *Record PASS*, *Record FAIL*, *Not yet performed* in that order — no verdict table, the native option list already shows each number and label (#4359); (2) the `question` text carries the verdict condition plus the numbered steps, line by line: the numbered steps (report item 1), then under each option's label its condition (item 3) — `Record PASS:` the PASS condition, `Record FAIL:` the FAIL condition, `Not yet performed:` nothing is recorded — then a blank line and `QA #N: record the verdict?`; (3) each option's `description` is one line, no option carries `preview`. The question field stays on screen after tool calls, printed text collapses, and 2.1.339 refuses `preview`; the printed report is the record. *Not yet performed* only ends the run, the report already shown. Convention: `{frameworkPath}/Reference/AskUserQuestion-Shape.md`.
**The observation is collected as free text, in the user's own words — with one exception, scoped to `--pass` typed on the command line (#3011), stated in the next subsection.** The verdict is two tokens and may be an option; *Observed result* and *Steps performed* are not — ask conversationally and record what comes back. A session-composed option describing what happened ("the prompt fired as expected") reintroduces the self-report the boundary below forbids, the person reduced to confirming this session's account of itself. **Why the `PASS`-only relaxation stays inside that boundary (#3011, narrowing #2835):** the pre-generated observation is the QA body's own expected result, not this session's account of itself; the person typed the verdict and vouches for the composed text at the confirm step. The attestation stays human; only clerical composition moves. **`FAIL` stays free text** on every path — a failure's observed result is what only the person who saw it can supply.
**Compose the comment from the template above, verbatim** — the same `**QA Evidence:**` block — so Step 2's reader matches it unchanged. Write to `.tmp-qa-evidence-$ISSUE.md`, post, then `rm`:
```bash
gh issue comment $ISSUE -F .tmp-qa-evidence-$ISSUE.md
```
**Once posted, the verdict is recorded — remove any generated artifact:** `rm -rf .tmp-qa-artifact-$ISSUE*`. On *Not yet performed* it stays.
**Then continue on Step 2's terms, in this same invocation:**
| Recorded | Action |
|---|---|
| `PASS` | Proceed to **Step 4**, citing the comment just posted as evidence. No second `/qa` run needed |
| `FAIL` | Report the failure and **STOP**. Fixtures are left standing — they are the reproduction — and the teardown gate is not raised |
| *Not yet performed* | Nothing written or moved; a later run reaches Step 2 |
**The comment is posted before either branch reports, `FAIL` included.** Step 2 reads a comment that must already exist, so a `FAIL` that STOPs without writing one loses the failure and re-emits this report next run as though nothing ran.
**Suppressed in two places, for two different reasons — not one rule twice.**
- **The fixtures hand-off path** below: `Skill("work", …)` never returns, so no `/qa` invocation is alive when the observation happens. Nothing can ask or post; the evidence crosses a session boundary, which the pasted comment carries.
- **An unattended run**: the offer is a question and an unattended run has nobody to answer it — as the two fixture consent gates.
##### Recording a PASS typed on the command line (#3011)
The common return is "I did the check and it passed", and the person knows the verdict when they type the command. `/qa #NNN --pass` carries it: the verdict question above (*Record PASS* / *Record FAIL* / *Not yet performed*) and the free-text prompts for *Steps performed* and *Observed result* are **not raised**; instead of collecting them, `/qa` **pre-generates** the evidence comment and asks the person to **confirm** it. Only the typing moves. **`FAIL` has no shortcut** — its observed result cannot be pre-generated, so a failing check goes through the question above.
**Compose the `**QA Evidence:**` block from the template above, verbatim** — the same five lines — so Step 2's reader is unchanged. Every field names its source:
- **Date:** today, `date "+%Y-%m-%d"`.
- **Environment:** current branch and platform (`git branch --show-current`; OS name), as where the check was performed. The line most likely to need correcting — a manual check may have run on a deployed hub or another OS — which is what the confirm step is for.
- **Steps performed:** the QA body's `### Steps to Perform`, in order, numbered.
- **Observed result:** the QA body's `### Expected Result`, stated as observed — the check passed, so what was expected is what happened.
- **Verdict:** `PASS`.
**Print the composed comment in full as visible session output before asking one `AskUserQuestion`** — the #2979 report-before-question order, so the person confirms text they have seen. Options, in order:
- *Post as shown* (recommended) — post exactly as printed.
- *Edit before posting* — corrections collected as free text, applied, result shown again before posting.
- *Cancel* — nothing is written and nothing moved; the issue is left as found.
**On *Post as shown*** (or the re-shown comment after an edit): write to `.tmp-qa-evidence-$ISSUE.md`, post with `-F`, `rm` `.tmp-qa-evidence-$ISSUE.md`, remove any artifact (`rm -rf .tmp-qa-artifact-$ISSUE*`):
```bash
gh issue comment $ISSUE -F .tmp-qa-evidence-$ISSUE.md
```
Then continue as a recorded `PASS` in the table above: **Step 4**, citing the comment just posted, then the Step 5 close offer. No second `/qa` run needed.
**Suppressed where the verdict question is suppressed, for the same two reasons** — the fixtures hand-off path (nothing running to ask) and an unattended run (nobody to answer); `--pass` is reported as not used and the run behaves as if it were absent. **It never bypasses the Step 4 closure condition** — a confirmed `PASS` is evidence; under `--full-test` the full declared set must still be green before Step 5 offers to close.
##### Declared board fixtures (#2827)
A QA body carrying `### Fixtures` lets `/qa` create the board state itself instead of describing it. Grammar (`.claude/metadata/qa-fixtures-schema.json`): `- <type>: "<title>" [label:<name>] [reviewed]`; one root with two-space-indented children (a **tree**) or siblings with no root (a **selection**, the #2756 shape). Mechanics: `.claude/scripts/shared/qa-fixtures.js` (`--provision`, `--teardown`, `--status`; suite `tests/scripts/shared/qa-fixtures.test.js`). The two consent gates are this section's; the helper asks nothing.
**Absent `### Fixtures` → outcome 3 reports exactly as today, no offer.** Absence means the check needs a hub, a second OS or a re-scan, not board state; `/qa` does not guess. **Never in an unattended run:** both gates are questions.
**Gate 1 — provision.** First `node .claude/scripts/shared/qa-fixtures.js --issue $ISSUE --status`; `recorded: true` → fixtures exist, report them, offer only the hand-off. Otherwise parse the declaration (`INVALID_FIXTURES` names the offending line — report it, fall back to the plain report) and raise **one** `AskUserQuestion` listing **every issue to be created — title, labels, branch, parent** — the count, and that they land on the live board. Options: *Provision fixtures and hand off to /work* (recommended), *Provision only*, *Do not create anything* — **the default when nothing is chosen**. **Peer check:** `node .claude/scripts/shared/peers-check.js` first; a live session in `data.peers` is named in the question and a **second confirmation** is required before anything is created. On either provisioning option: `node .claude/scripts/shared/qa-fixtures.js --issue $ISSUE --provision`; report `data.numbers`, `data.root`, `data.labeledDirectly`, `data.line` (`PROVISION_FAILED` still names what was created **and recorded**); then announce `fixtures-provisioned` — `buildAnnouncement({event: EVENTS.FIXTURES_PROVISIONED, issues: [$ISSUE], fixtures: data, peers})` from `.claude/scripts/shared/peer-announce.js`, `SendMessage` per `recipients` entry, gated by `groups.work` from `cross-session-config.js`; advisory, dispatch is not delivery (#2674).
**Hand-off.** On *Provision fixtures and hand off to /work*: write the evidence template to `.tmp-qa-evidence-$ISSUE.md`, show it, then `Skill("work", "<root>")` for a tree or `Skill("work", "<a> <b> <c>")` — the **selection** form — with no root. The transfer never returns, so say **before** it what to watch for and how to come back: post the evidence comment, run `/qa $ISSUE` again → Step 2 with a `PASS`. **This does not re-propose the rejection under outcome 2 (*Why a pointer and not `Skill("work", …)`*):** that concerns re-invoking `/work` on the QA issue itself — `qa-required`, redirected straight back here, the routing loop. The scratch epic carries no `qa-required` label: no redirect, no loop — the same one-way transfer `/work` makes into `/qa` (#2824).
**The observation and the verdict stay human — a boundary, not a gap.** With chain, placement and fixtures in code, what remains is a session reporting on its own behavior in a live `/work` run — a self-report, the evidence-free closure #2754 produced. The person watches the prompt fire and writes the `PASS`.
**Gate 2 — teardown.** Raised at Step 2 on a found `PASS` while the body still carries `**Fixtures created:**`, and again at Step 5 on an accepted close if the line remains. **Never on a `FAIL`** — the fixtures are the reproduction. `AskUserQuestion` listing **every issue to be deleted, by number and title** (from `--status`); options *Delete the fixtures* (recommended), *Keep them*. Accept → `node .claude/scripts/shared/qa-fixtures.js --issue $ISSUE --teardown`; report `data.deleted`, and on `TEARDOWN_FAILED` `data.remaining` by number — the line is rewritten to the remainder so a retry deletes exactly the rest. Decline → fixtures and line stay, reported.
### Commit-before-close
**Every file `/qa` creates, deletes or modifies is committed before the close offer.** Vacuous for outcome 1; outcome 2's test, fixtures, helpers and Stage 1/2 outputs are all committed before Step 5.
**The commit discipline is rule `08`'s, not a new one** — outcome 2 inherits **commit-per-deliverable** and the **mid-AC commit checkpoint** (`.claude/metadata/commit-checkpoint-signals.json`, re-read at use). This adds a terminating condition: whatever those gates left uncommitted is committed before `/qa` reports.
**Scoped to this run's paths, never a clean tree.** `git status --porcelain` scoped to this run's paths (the touched-path set) — never a clean-tree assertion. Sessions share a working directory (`03-startup.md` § Peers), so a peer's in-flight edits are present and none of this command's business; a clean-tree assertion fails on them and tempts a session into committing them.
**Push is not part of this.** `/qa` commits; `/done` pushes.
### Step 4: Closure condition
**By default `/qa` runs no test.** Step 4 offers closure on the recorded evidence — outcome 1's cited test and its correspondence, outcome 2's authored and committed test, a `**QA Evidence:**` `PASS` comment, or Step 1's `already-shipped` evidence — and proceeds to Step 5. It neither resolves nor runs the verification set (#4395).
**`/qa #N --full-test`** runs § Full-test run here, and that run is the green condition for the close offer:
- **Any red anywhere STOPs before the close offer** and closes nothing — including a **pre-existing failure** the session did not cause, reported not waved past. A failing test is a **real finding** about the parent's change; nothing closed, nothing moved.
- **Each verdict is `classifyRunResult()`'s, verbatim**: `passed`, `tests failed`, `prerequisite failed`, or — exit 127, or `spawnError: 'ENOENT'` from the runner probe — `runner not found`, naming the runner (#3012). A host-toolchain finding, not a red suite: still closes nothing; the report names the binary so the remedy is installing it, not fixing tests that never ran.
- **`source: "none"`** → report the gap, **STOP**. An undeclared suite is not evidence.
**All outcomes converge here.** Outcome 1 writes no files, outcome 3 closes on a human's `PASS`, outcome 2 arrives after its own accepted rule `08` cycle, whose test runs are part of the offered work, not a default run. Under `--full-test` none closes on a red suite, because the green condition is a **property of closing a QA gate**, not of having written code.
### Step 5: Terminal state — offer to close
A run that reaches Step 5 — on recorded evidence, or all green under `--full-test` — reports the evidence and **offers to close**: **Verified by** (command invoked, or QA Evidence comment URL), **Covers** (why it answers the steps), **Full test** (`not run`, or `--full-test`: N commands, each reported). Then `AskUserQuestion`: close `$ISSUE` and release the parent gate on `$PARENT` (recommended), or leave open. It does not close automatically and does not move the issue to `in_review`:
- **Not `in_review`.** That status lets a human review a deliverable; a QA issue produces none — the recorded evidence *is* the review. Parking it there asks for the manual re-verification this command removes.
- **Not an automatic close.** Rule `02-github-workflow.md`: *"Issues close ONLY when user says "Done""*. An automatic close needs a **carve-out** to a critical rule every deployed project reads, on prose alone — **nothing enforces** the green condition at runtime. Offering costs one keystroke and leaves rule `02` unchanged.
**Accepted cost: the unattended case.** `/qa` **always halts** here. *Auto-close in an unattended run only* was **rejected**: it still needs the rule `02` carve-out, and closing differently by run shape is harder to state and easier to misread.
**On acceptance**, in order:
1. **Close with evidence recorded** — `.tmp-qa-close-$ISSUE.md` naming the **command invoked**, test identifier or **evidence-comment URL**, correspondence, `--full-test` result (`not run` when not given) → `gh issue comment $ISSUE -F .tmp-qa-close-$ISSUE.md && gh issue close $ISSUE`; `rm`; `gh pmu move $ISSUE --status done`.
2. **Raise the teardown gate** (outcome 3 § Declared board fixtures, gate 2) if the body still carries `**Fixtures created:**` — a Step 2 decline, or a close via outcome 1 or 2 with fixtures left from an earlier run, lands here. Never automatic; never on a `FAIL`, which does not reach this step.
3. **Tick the parent's `- [ ] … → QA: #N` line** via the `.tmp-$PARENT.md` flow: `gh pmu view $PARENT --body-stdout > .tmp-$PARENT.md` → flip the **one** line matching `→ QA: #$ISSUE` from `- [ ]` to `- [x]`, **matching on the marker**, never AC text → `gh pmu edit $PARENT -F .tmp-$PARENT.md && rm .tmp-$PARENT.md`. Closing the sub-issue is not sufficient: `qa-config.json` `closurePath` and `ac-gate-markers.json` `qa.closure` require the box checked, and a plain `gh pmu move` fails checkbox validation on it. The marker's **meaning is unchanged** — only the actor is named. `none` parent → report no gate line released.
**A declined offer closes nothing**; nor does any non-passing outcome (a red `--full-test` run, declined authoring, manual-only without `PASS`, nothing declared). Each STOPs with the issue as found.
### Step 6: STOP boundary — cleanup, report
1. **Prune** every task this invocation created (`TaskList` → `TaskUpdate status=deleted`); leave others.
2. Report: `QA #$ISSUE closed — parent gate on #$PARENT released.` or `QA #$ISSUE left open — <outcome and what closes it>.`
3. **STOP.**
---
## Error Handling
| Situation | Response |
|-----------|----------|
| Issue not found, or `gh pmu` fails | Report error → STOP |
| Issue lacks `qa-required` | `/qa` verifies QA gates only → STOP |
| Issue closed or `done` | Nothing to verify → STOP |
| Parent line absent | Continue; Step 3a reports it, outcome 1 unavailable |
| `tdd-refactor-coverage-audit` absent | Reported by name at Step 3a; outcome 2 |
| Outcome 3 routes invalid (`--check-routes` exit 1) | Outcome 2, naming each flagged route |
| No issue number and no `--full-test` | Ask for the issue number; nothing else runs |
| `--full-test` command red | Real finding → STOP before the close offer, nothing closed — pre-existing failures included |
| `--full-test` with `source: "none"` | Report the undeclared set → STOP |
| Close offer declined | Issue left as found → STOP |
| `### Fixtures` invalid (`INVALID_FIXTURES`) | Report the offending line; outcome 3 reports without an offer |
| `PROVISION_FAILED` | Report what was created and recorded; no hand-off; the teardown gate can remove exactly that later |
| `TEARDOWN_FAILED` | Report deleted and remaining by number; the record is rewritten to the remainder |
| Provision or teardown gate declined | Nothing created or deleted; say so → continue or STOP as the surrounding step does |
---
**End of /qa Command**
