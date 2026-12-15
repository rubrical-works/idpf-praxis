# Review Execution Rule
**Version:** v0.131.0
**Source:** Reference/review-execution.md
Auto-loaded execution rule for `/review-issue` and `/resolve-review` (hybrid shell + rule). The shells `.claude/commands/review-issue.md` and `.claude/commands/resolve-review.md` carry arguments, prerequisites and error handling; this rule carries the Workflow for both.
**Both commands are MANAGED with zero `USER-EXTENSION` blocks.** The three retired points live on in `extension-points.json` `deprecatedExtensionPoints`, beside `/work`'s four from #2368.
**Resident core, conditional bodies, on-demand rationale.** Every directive is here. Epic, sweep, test-plan/PRD and concurrent multi-issue bodies (2a-iii, 2a-iv sweep, 2a-v, `/resolve-review` epic expansion, concurrent run and step-to-helper map) are in `{frameworkPath}/Reference/review-execution-conditional.md`, read at Step 1d; reasoning is in `{frameworkPath}/Reference/review-execution-rationale.md`, never auto-loaded.
## Peer Announcements — shared by every review event
Four events — `review-started` (Step 1c), the verdict `review-passed` / `review-findings` (Step 3b) and `review-resolved` (`/resolve-review` Step 1a) — share one gate and one dispatch, stated here once (#3060 item 5):
- **Gate.** Resolve `node .claude/scripts/shared/lib/cross-session-config.js` **once per invocation**, not per issue, and reuse it for every event. `groups.review` false → the event **emits nothing**, no `SendMessage` and no skip notice. `notices` false → only the caveat and skip-reason lines suppressed. Absent or omitted key → enabled. **Read the resolver; never re-derive the default inline.**
- **Dispatch.** The event's `announce.js` command discovers peers itself, composes and records the ledger entry. `announcement.shouldSend` true → `SendMessage` per `announcement.recipients` entry with `announcement.text`, then close out with the envelope's `dispatchReport` (`--dispatch-result sent|failed --ledger-id <id>`); false → report `notice` once and continue.
- **Advisory, fire-and-forget — a throwing helper must never abort the enclosing sequence.** `shouldSend` is a dispatch decision, never a delivery confirmation.
## `/review-issue` — Workflow
Multi-issue: each through Steps 1–3 — concurrently by default, one at a time on the sequential path.
**Concurrent multi-issue run.** 2+ issues — typed, or `--status` — run concurrently by default: the contract and the step-to-helper map (the helper the parent calls per step) are in `{frameworkPath}/Reference/review-execution-conditional.md` § Concurrent multi-issue run, loaded at Step 1d.
**An epic is a multi-issue set.** A typed epic expands to every child in `gh pmu sub list $EPIC --json` (`children[]`, ascending), then the epic, each through Steps 1–3 as if typed; 2a-iii carries the contract.
### Step 1: Setup (Preamble Script)
```bash
node ./.claude/scripts/shared/review-preamble.js $ISSUE [--with extensions] [--without extensions] [--mode mode] [--force] [--prior-art] [--accept]
```
**`--prior-art` is accepted here but consumed at 2a-iv, not by the preamble.** The preamble only records it; `decideFlagSweep` decides. Any flag-shaped token the loop does not recognize is collected into `unrecognizedFlags` and reported, never fatal, per `02-github-workflow.md`'s pass-through convention.
**`--accept` is recorded here, consumed at Step 3c** — pass it when given; beside `--step-wise` the preamble returns `ACCEPT_NO_EFFECT`, relayed in the run report.
Parse JSON. Branches:
- `ok: false` → report `errors[0].message` → **STOP** (skip to next in batch)
- `context.redirect` set → invoke skill **dynamically** using `context.redirect` (strip leading `/`) — all three rows below are equally normative:
  Labels `proposal`/`prd`/`test-plan` → `Skill("review-proposal"|"review-prd"|"review-test-plan", args: "#$ISSUE [--with ...] [--mode ...] [--force] [--prior-art]")`, name derived from `context.redirect`. → **STOP** — in a batch this ends that member's turn, not the batch. **`--prior-art` must survive the redirect:** `/review-proposal` carries its own 2a-iv; `/review-prd` and `/review-test-plan` report it inapplicable rather than swallowing it.
- `context.issue.state === "closed"` → ask user to confirm before proceeding
- `earlyExit: true` (has `reviewed` label, no `--force`) → report review count → **STOP**
Extract: `context`, `criteria` (common from `.claude/metadata/review-mode-criteria.json`, typeSpecific from `.claude/metadata/review-criteria.json`), `extensions`, `warnings`. **`$N`** ← `context.issue.number`: every `.tmp-` name uses `$N`, never `$ISSUE` (may be `owner/repo#N` or a URL). Extension loading is the preamble's, via `.claude/metadata/review-extensions.json`; unknown IDs warn, missing/malformed → standard review only.
**Step 1d: Load Conditional Sections.** Trigger: `context.type === "epic"` for a typed issue; or `--prior-art` passed; or a `test-plan`/`prd` label; or two or more issues, typed or `--status`. Read `{frameworkPath}/Reference/review-execution-conditional.md` and hold it for the run. After the preamble confirms the path, before 1c; a sweep due only at 2a-iv (status `fail`) reads it there. No trigger → one-line skip note. Own task entry.
**Step 1c: Peer Announcement — review started (advisory).** After the preamble confirms the path (no `context.redirect`, no `earlyExit`) and **before** the first criterion. `node .claude/scripts/shared/announce.js --event review-started --issue $ISSUE`, appending `--force` when this review has it; gate and dispatch per § Peer Announcements.
**Once per issue at its own turn** — never compose one message naming the whole argument list. **On the sequential path, an issue's turn begins after the previous issue's Step 3b verdict has been dispatched** — opener A, verdict A, opener B, verdict B (concurrent path: at dispatch); an expanded epic's `review-started` is sent at its own turn. **Suppressed under `--force` — by the script:** `announce.js --event review-started --issue $ISSUE --force` returns `suppressed: true` and records nothing, so `/resolve-review` Step 4's nested re-review is never announced as fresh.
### Step 2: Evaluate Criteria
**2a: Auto-Evaluate Objective Criteria** — evaluate each objective criterion in `criteria.common` and `criteria.typeSpecific` from the issue (re-read `.claude/metadata/review-criteria.json` if stale): ✅/⚠️/❌ with evidence, guided by `autoCheck`. **Every AC gets a verdict:** `acVerdicts`, one per criterion in body order — finalize rejects a gap; no AC section → `[]`.
**2a-ii: Proposed Solution Repair + Files-to-Modify Derivation** (Bug, Enhancement, Story; NOT epic)
**(a) Repair — conditional.** Trigger: `proposed-solution` or `proposed-fix-described` is ❌/⚠️ (placeholder: under 20 chars, "TBD", "To be documented", "...", empty). Generate **Approach**, **Files to modify**, **Implementation steps**, **Testing considerations** as `#### Proposed Solution (Auto-Generated)` (enhancement/story) or `#### Proposed Fix (Auto-Generated)` (bug).
**(b) Derive and persist `Files to modify:` — always**, whether or not (a) fired: reuse (a)'s list when it fired; otherwise **extract** it from the existing Proposed Solution plus codebase analysis, never regenerating one.
**Minimized sources:** append each path `node .claude/scripts/shared/lib/minimize-byproducts.js <listed paths>` prints that the list lacks — regeneration byproducts; `[]` where nothing is minimized.
Write it into the **issue body** — review output alone leaves `scope-drift-check.js` unable to see it. **Format contract** (`extractFilesToModifySection`): header exactly `**Files to modify:**` or `**Files:**` on its own line; paths backticked; **one contiguous block — a bullet list or a table, never both**. **No blank line inside the block**, and **do not follow a bullet list with a table** — the table terminates the declaration. Load-bearing: since #2788 `authoredPaths` is the only scope that can license an always-protected edit.
**Refresh, don't append.** On re-review replace the section in place; reviewing an unchanged issue twice must produce no body diff.
**Ordering is load-bearing:** write **here, before Step 3 finalize runs** — `review-finalize.js` read-modify-writes the body for `**Reviews:** N`, and a later write silently wins. Never write during or after Step 3, and do not fold this write into `review-finalize.js`.
**2a-iii: Epic Expansion** — trigger: `context.type === "epic"` for a typed issue. Body in `{frameworkPath}/Reference/review-execution-conditional.md` § 2a-iii (Step 1d), including the `expansionCap` from `resolveReviewExpansion` (a project setting). `construction-context` unchanged: scan `Construction/Design-Decisions/` and `Construction/Tech-Debt/` for files referencing the children's numbers.
**2a-iv: Prior-Art Sweep When Marker Absent**
Trigger: `prior-art-checked` criterion evaluates ❌ (marker absent, or `PARTIAL` — an incomplete sweep, treated as absent and re-swept), **OR `--prior-art` was passed**.
Delegate the decision; do not re-derive it:
```bash
node -e "console.log(JSON.stringify(require('./.claude/scripts/shared/lib/prior-art-marker.js').decideSweep({body:BODY,createdAt:CREATED_AT,reviewSweep:REVIEW_SWEEP})))"
```
**Substitute from the named source; never leave a literal placeholder.** `BODY` ← `context.issue.body`; `CREATED_AT` ← **`context.issue.createdAt`**, never a hand-entered date; `REVIEW_SWEEP` ← the `mode` from **materializing an absent `reviewSweep` first**: `node -e "console.log(JSON.stringify(require('./.claude/scripts/shared/lib/framework-config.js').ensureReviewSweep(process.cwd())))"`. On a `CREATED_AT_UNAVAILABLE` warning, say so in the criterion, not a bare `not-applicable`.
`decideSweep` returns `{sweep, status, reason}`. Report the criterion with that `status`; act on `sweep`:
`pass` (complete marker) → no sweep, no write. `fail` (absent or `PARTIAL`) → run the sweep. `recommend` ⊘ (default mode, no complete marker) → **no sweep, no write**; report ⊘ with the `formatSweepAdvisory()` text as evidence — **not** ❌, **not** ⚠️, and no effect on the recommendation. `skip` ⊘ (`flag-only`/`off`) → no sweep, no write; ⊘, **not** ❌. `not-applicable` (predates the cutoff) → no sweep.
**Sweeping — status `fail`, or `--prior-art` passed:** body in `{frameworkPath}/Reference/review-execution-conditional.md` § 2a-iv (Step 1d, or read now): the explicit path through `decideFlagSweep`, the #2514 procedure reading `.claude/metadata/prior-art-sweep.json` (none restated), the `**Prior Art:**` write via `insertPriorArtSection`, the recommendation impact. **Ordering:** 2a-ii's slot, before Step 3 finalize.
**Missing config:** `prior-art-sweep.json` missing/unreadable → report criterion, warn, skip sweep. Do not fail the review.
**2a-v: Branch Auto-Assignment for Test-Plan and PRD Issues** — trigger: a `test-plan` or `prd` label **and** no branch assignment. Body in `{frameworkPath}/Reference/review-execution-conditional.md` § 2a-v (Step 1d): delegate to `.claude/scripts/shared/assign-branch.js`, **reported, not prompted**, **before Step 3 finalize runs** (same race as 2a-ii).
**2a-vi: Repairs** — a warn/fail `review-repair.js` `classifyRepair` (given `body`) marks repairable is written **before Step 3 finalize** (2a-ii's slot), **unprompted**, into findings `repairs`; re-check `references-valid` and `acVerdicts` on the repaired body — a flagged repair stays a finding. Helpers write, never by hand: `test-ac` `applyTestAcRepair(body, { criterion, ac, files })` with the finding's `files`; `deployment-impact` `applyDeploymentImpactRepair(body, { root, criterion })` — with Pass 2's `replaceDeploymentImpact`, only writers of the `**Deployment Impact:**` line. `applied: false` writes nothing — report `reason`, leave it for Pass 2.
**2a-vii: Dependency Offer** (bug, enhancement; any mode) — `gh pmu view $ISSUE --body-stdout | node .claude/scripts/shared/lib/depends-on.js commit-edges --issue $ISSUE`: an edge is a `Refs #A` commit outside the default branch on a declared path. Code-complete issues are never offered: report `excluded`. Non-empty `offer` → print paths, commits; one `AskUserQuestion` with `line`; accept → `… depends-on.js apply --add <A,…> > .tmp-$N.md && gh pmu edit $ISSUE -F .tmp-$N.md`, `rm` it (empty body → `apply` exits 1: no wipe) — before Step 3 finalize; decline → nothing. **Never unprompted:** concurrent → the parent asks before dispatch. `ok: false` → report `error`.
**2b: Ask Subjective Criteria** — for subjective criteria applicable to current reviewMode, use `AskUserQuestion`. Re-read `.claude/metadata/review-mode-criteria.json` from disk for question/options. Solo mode: skip entirely. **Concurrent run: the parent asks before dispatch**, one issue at a time, and passes the answers in.
**2c: Extension Criteria** (if `--with`) — evaluate domain criteria loaded by preamble.
**2c-ii: Security Finding Label** — if `--with security`/`--with all` and any security finding ⚠️/❌: `gh issue edit $ISSUE --add-label=security-finding`. All ✅ → no label.
**2d: Recommendation** — one of: `Ready for work` (no blocking concerns) / `Needs minor revision` (small) / `Needs revision` (must address before starting) / `Needs major rework` (fundamental). An advisory ⚠️ (`advisory: true` in `.claude/metadata/review-criteria.json`) never lowers the recommendation: when only advisory warnings remain, `review-finalize.js` records `Ready for work`.
### Step 3: Finalize (Script)
Write findings JSON to `.tmp-$N-findings.json`. **Read** `.claude/scripts/shared/lib/findings-schema.json` for the contract. Solo mode: `userEvaluated` always `[]`.
**`type`:** issue type from preamble `context` — `bug`, `enhancement`, `story`, `epic`, or `generic`. Issue-shaped types produce a `## Issue Review #N` header and tick no AC boxes. NEVER write `prd`, `proposal`, or `test-plan` here.
```bash
node ./.claude/scripts/shared/review-finalize.js $ISSUE -F .tmp-$N-findings.json
```
Finalize handles: body metadata (`**Reviews:** N` increment), structured comment posting, label assignment (`reviewed`/`pending`) **to the reviewed issue only** — a child's label comes from its own finalize when the epic expands. Clean up temp file. Report summary from output.
For non-`--with` runs, append the preamble's `criteria.availableTip` **verbatim**; `null` → emit nothing. **Never re-introduce the list, not even as an example** (guarded by `tests/reference/review-extensions-registry.test.js`).
**Extensions Applied** in review comment lists only domains producing findings. At least one domain section must appear when `--with` used; if none produce findings, fall back to standard review with warning.
**Step 3b: Peer Announcement — the review verdict (advisory).** **Every review emits exactly one verdict event, so `review-started` is always closed.** Firing per issue right after that issue's finalize returns:
```bash
node .claude/scripts/shared/announce.js --label-assigned <labelAssigned> --issue $ISSUE
```
with finalize's `labelAssigned` verbatim; the script applies the table and refuses `--event` beside it. **`review-passed` trigger: `labelAssigned === 'reviewed'`.** Gated by `groups.review` **resolved once per invocation** — reuse Step 1c's resolution (made even under `--force`) so opener and closer cannot be gated differently — and dispatched per § Peer Announcements (`SendMessage`, then `--dispatch-result`); fire-and-forget.
| `labelAssigned` | Event | Terminal? |
|---|---|---|
| `reviewed` | `review-passed` | **yes** — nothing follows |
| `pending` | `review-findings` | **no** — a resolution cycle may or may not follow |
| `null` | **nothing** — emits nothing | n/a — the swap failed |
**The trigger is the label, never the recommendation string**, which is why `/review-prd`, `/review-proposal` and `/review-test-plan` do **not** emit this. **`review-findings` is NOT terminal and its text must not claim finality** (absent from `TERMINAL_EVENTS` — do not add it), and **it closes `review-started` all the same.**
**NOT suppressed under `--force` — the opposite of Step 1c, deliberately.** It fires on **both entry paths**: the nested re-review is how a resolve cycle reaches `Ready for work`. **No double-emission:** `/resolve-review` never emits this itself, and there is one finalize call per issue per review — once per issue, never batched.
**Step 3c: Single Resolve Pass** — finalize gave `pending`, interactive, no `--step-wise`: once, inline, run `/resolve-review` Steps 1–3b (never `Skill("resolve-review")`), then one Steps 1–3 re-review with `--force --step-wise`. Outcome: `reviewed`; `pending` → name `/resolve-review #N`; `declined-all` → no re-review, body unchanged. Report `Resolve pass: N resolved, M skipped — outcome <outcome>`. `reviewed` at finalize → no pass. `--step-wise` → stop at `pending`, name `/resolve-review #N`. Multi-issue: conditional § 3c. **`--accept`:** the inline Step 1 runs `resolve-preamble.js $ISSUE --accept` (sets `context.accept`); the inline Pass 2 runs as `/resolve-review` § Pass 2 under `--accept`; never passed to the re-review. `--accept` with `--step-wise` → Step 3c does not run; relay the preamble's `ACCEPT_NO_EFFECT` warning, never a silent drop.
### Step 3a: Interdependence Analysis (Multi-Issue Only)
Trigger: 2+ issues reviewed, all eligible per `typeFilter` in `.claude/metadata/review-interdependence.json` (excluded wins). Do not restate its sets.
**Expanded epic: the children are the set, the epic is excluded** (`typeFilter.excluded`) — `reviewedIssues` = 2+ children only; findings → the epic's closing report (Step 4).
After all reviews and their passes, if all pass `isEligibleForInterdependence(i.labels)`, run `analyzeInterdependence(reviewedIssues)` (`.claude/scripts/shared/review-interdependence.js`).
`reviewedIssues` = `{ number, title, type, labels, body }` per issue; `labels` = `context.issue.labels` unaltered — `{name}` objects, **not** strings.
Report **Overlap**, **Ordering**, **Conflicts**, **Shared Criteria**; findings → offer `Refs #N` cross-refs. None → `"No interdependence detected between reviewed issues."`
`**Depends on:**` a member → `source: "declared"` ordering, first in `suggestedOrder`; outside the set → `externalDependencies` `{ issue, dependsOn }` + each `state` (`gh issue view N --json state`; `runInterdependenceStep` adds it), on the roster line.
### Step 4: Closing Notification and Cleanup
Two parts in order; the prune is **part of** this step, not a trailing step a reader can stop before. **(1)** Output `closingNotification` from finalize. Multi-issue: `"Reviews complete: #42, #43, #44"`. **Expanded epic: the notification is the roster** — every child reviewed with verdict, every child not reached with reason, the children-only interdependence result, and the command finishing the set:
```
Reviews complete: #<epic> (epic) and <reached> of <total> children
  Reviewed: #101 reviewed · #102 pending · …
  Not reached: #121 — expansion cap (<expansionCap>) · …
  Interdependence (children): <findings summary, or "none detected">
Finish the set: /review-issue #121 #122
```
An unreached child keeps no review label; an errored child appears under `Not reached` as `error: <message>`. **(2) Prune the task list** (unconditional — every path, redirect and early exit included, where Phase 2 never ran): `TaskList` to enumerate, then `TaskUpdate status=deleted` for every task owned by this `/review-issue` invocation. Do **not** delete tasks created outside this invocation (user TODOs). Nested from `/resolve-review`, the prune still runs.
## `/resolve-review` — Workflow
**Multi-issue:** `/resolve-review 42 43` resolves each issue in turn, each through Steps 1–4; issue N's cycle ends with its Step 4 re-review verdict, and issue N+1 begins after it.
**Expanded epic.** Trigger: Step 1's preamble returns `context.type === "epic"` for a typed issue. Body in `{frameworkPath}/Reference/review-execution-conditional.md` § `/resolve-review` — Epic Expansion (Step 1d), including the `resolveCap` from `resolveReviewExpansion`. Only a typed issue expands; a member that arrived by expansion is never expanded again.
### Step 1: Setup (Preamble Script)
```bash
node ./.claude/scripts/shared/resolve-preamble.js $ISSUE [--accept]
```
Pass `--accept` when given: `context.accept` turns on Pass 2 under `--accept`.
Parse JSON. `ok: false` → report `errors[0].message` → **STOP**.
**`$N`** ← the issue number `$ISSUE` names; scratch file names use `$N`.
`earlyExit: true` (recommendation "Ready for") → "Already ready — no action needed." → **STOP**. `staleReview` set (latest review Ready, body changed since — `reviewed` or pre-#4030 `pending`; `earlyExit` then false) → report `staleReview.message`, naming the re-review `staleReview.reReview` → **STOP**; no findings to resolve.
**Step 1d: Load Conditional Sections.** Trigger: `context.type === "epic"`. Read `{frameworkPath}/Reference/review-execution-conditional.md` and hold it. After the early-exit check, before 1a. No trigger → one-line skip note. Own task entry.
**Step 1a: Peer Announcement — review resolved (advisory).** After the early-exit check: no findings means no resolution cycle. `node .claude/scripts/shared/announce.js --event review-resolved --issue $ISSUE`; gate and dispatch per § Peer Announcements. In the multi-issue form, `review-resolved` for the next issue is not sent before the current issue's re-review verdict. **Not terminal.**
Extract: `context` (reviewType, reviewNumber, recommendation), `findings` (autoFixable, needsUserInput, passed), and `suggestions` — a sibling of `findings`, not a bucket in it.
Report: `"Resolving N findings from {reviewType} Review #M..."` with auto-fixable/user-input counts. Before the first Pass 1 or Pass 2 edit, save the body: `gh pmu view $ISSUE --body-stdout > .tmp-$N-before.md`.
### Step 1b: AC Feasibility on Authored ACs
**Before writing any AC text in Step 2 or Step 3, re-read `.claude/metadata/ac-feasibility-prompts.json` from disk** and apply `verificationGate` (no aspirational AC naming a mechanism this repo lacks) and `phaseFeasibility` (`ownedElsewhere` work is **dropped**, not annotated; a load-bearing gate is **annotated** `- [ ] {acText} → GATE: {phase}`, and the AC text must name the event that resolves it). **Warning-only, and it never blocks the resolution cycle.** **Applies to text this command writes, not to ACs already in the body** — the re-review's `ac-phase-feasible` criterion audits those.
### Step 2: Pass 1 — Auto-Fix
Iterate `findings.autoFixable`. Apply and report:
- **Priority not set:** `gh pmu move $ISSUE --priority p2`
- **Missing labels:** `gh issue edit $ISSUE --add-label {label}` — inferred
Report each under `Auto-resolved:` as `✓ <change>`.
### Step 3: Pass 2 — User Input
Iterate `findings.needsUserInput`. **Print the finding as markdown before each `AskUserQuestion`** (`change-preview.js` `printedContext` verbatim (issue, criterion, detail), never a hand-written heading; then complete BEFORE and AFTER, quoted — never a summary line), in the same message as the `AskUserQuestion` call with no other output between them — a transcript record, readable after the dialog closes; collapsed once a tool call precedes it, so the user decides from the question text. Then:
```javascript
AskUserQuestion({
  questions: [{
    question: questionText, // opens `For Issue: #${N} — ${finding.criterion} How should this be resolved?`
    header: "Resolution",
    options: [
      { label: "Accept suggestion", description: "<change-preview.js description>" },
      { label: "Provide alternative", description: "Specify your own resolution" },
      { label: "Skip", description: "Leave unresolved" }
    ],
    multiSelect: false
  }]
});
```
**The change goes in the question text, never a `preview`** (2.1.339 refuses it): the question, a blank line, the exact change verbatim; a reviewer's alternative goes after AFTER under `Provide alternative:`.
**Change shown is summary, BEFORE, AFTER, never the proposed text alone** (`{frameworkPath}/Reference/AskUserQuestion-Shape.md` § Changes shown in the question): BEFORE quotes the replaced text verbatim, or states the section is absent, or quotes the placeholder replaced; AFTER is the exact text written.
**The summary is yours:** two `/bluf`-style one-clause lines, `Changes: <clause>` and `Effect: <clause>`; `not stated` for a clause the finding does not support, never invented.
**Change text and description come from `change-preview.js` — never composed by hand.** Write the criterion, one-clause detail, summary, BEFORE (empty if the section is absent) and AFTER to five scratchpad files, then:
```bash
node .claude/scripts/shared/lib/change-preview.js --issue $ISSUE --criterion-file <criterion> --summary-file <summary> --before-file <before> --after-file <after> --scratch-dir <session scratchpad> --detail-file <detail>
```
The criterion is the finding's `criterion`, not its id. `questionText` is the `question`, sentence first — never append one; `description` is `Accept suggestion`'s, verbatim; `ok: false` → report `error.message`, never fall back to a hand-built change; no summary is `SUMMARY_REQUIRED`, no criterion `CRITERION_REQUIRED`, a multi-line detail `DETAIL_NOT_ONE_CLAUSE`. Against the budget (same § of `AskUserQuestion-Shape.md`): within it, summary, the whole BEFORE, then the whole AFTER, a file only if `preview` clips (`previewDescription`); over it, summary, BEFORE kept as one clipped line under `BEFORE (clipped)`, AFTER clipped with a `… (+N more lines)` marker, the complete change written to `.tmp-<issue>-change-<random>.md` in the scratch directory, its full path named in `description`, never the question text. **A scratch directory inside the repository root is refused** (`SCRATCH_IN_REPO`): a root `.tmp-` file lands in the tree a still-running reviewer reads.
**A suggestion asserting runtime behavior** (reproduction steps, a command and its claimed result) **is run before the `AskUserQuestion`**: print the command and its captured output in the finding markdown; if it cannot be run, label the finding `unverified — <reason>` (`01-anti-hallucination.md` § Claim Labeling and Enumeration). Both directives govern `/review-issue` Step 3c's inline pass.
- **Accept:** apply, `"✓ {change applied}"`
- **Alternative:** ask conversationally, apply
- **Skip:** `"⊘ Skipped: {finding}"`
**Pass 2 under `--accept`** (`context.accept`): before the first prompt, sort every `needsUserInput` finding with `node .claude/scripts/shared/lib/accept-classifier.js --input <session scratchpad>/accept-$N.json` — the classifier `/review-issue` Step 3c shares. Input `{findings, judgments, runtime, type}`: `findings` = `needsUserInput`, `type` = `context.type`, `judgments` = your holds by criterion id, `{hold: true, reason}` only with a **specific** reason (two plausible fixes with different intent, discarding user-authored text), `runtime` = per id whose suggestion asserts runtime behavior, `{asserts: true, ran, why}` after running it. One decision each, in order: an `alwaysAsk` criterion → **held** with its reason; a runtime assertion that cannot be run → **held**, never auto-accepted as `unverified`; a judgment hold → **held** with its reason; else **accepted**. A hold with no reason is rejected (`HOLD_WITHOUT_REASON`, exit 1); unreadable criteria metadata holds every finding.
- **Accepted** → the Accept path, unprompted: `change-preview.js` summary, BEFORE, AFTER, Step 1b on AC text, apply, `"✓ auto-accepted: {change applied}"`.
- **Held** → asked as above, one `AskUserQuestion` at a time, the hold reason printed beside the finding.
The closing report lists each auto-accepted finding and each held one with its reason. **Without `--accept`, every `needsUserInput` finding is asked** — nothing applied unprompted.
**Both prompts name the issue.** The number is `$N`, derived from `$ISSUE` at Step 1, never a `resolve-preamble.js` context field.
**Accepted suggestions that add or reword an AC are authored AC text — apply Step 1b before writing them.**
**Body-modifying** (`repair` set): `repair.description` shapes the change; its question text and description come from `change-preview.js` as above; an added AC skeleton is authored AC text — apply Step 1b before writing it. `deployment-impact`: `replaceDeploymentImpact()` gives BEFORE/AFTER and the Accept `body`; `applied: false` → `reason`.
**Title rewording:** Propose new title from content, print `printedContext` and both titles, present "Accept", "Edit", "Skip"; question text and `Accept` `description` from `change-preview.js` as above, criterion `Title clear?`, sentence (`For Issue: #${N}`) first — BEFORE the current title, AFTER the proposed one.
**Flagged `severity-proportionate`:** re-read `.claude/metadata/priority-rubric.json`, derive it as `/bug` Step 2c does, offer it with the matched class id and the board priority; **Accept** or an alternative on the board's scale → `gh pmu move $ISSUE --priority <p>`. **Never auto-fix it** — `priority-set` fills only a *missing* priority.
### Step 3a: Report Suggestions
Iterate `suggestions` — free-text findings that are **not** criteria. Report each verbatim as a bullet under `Suggestions from {reviewType} Review #M (not auto-resolved):`, and take no action. Empty array → **report nothing**: no heading, no "none" line.
### Step 3b: Pre-Check
Only when Passes 1–2 applied a body edit (none → skip): after 3a, before Step 4, run `node .claude/scripts/shared/lib/resolve-precheck.js --issue $ISSUE --before-file .tmp-$N-before.md` on the edited body, then `rm` it (skipped too). Report each hit; fix one with a single obvious repair and re-run; leave the rest to the re-review.
### Step 4: Re-Review
After all findings resolved, mark the outer wrapper task (`Apply body edits and re-review`) `completed` **before** invoking the Skill tool — Skill does not return. Then invoke re-review with `--force`, appending `--prior-art` when it was passed to this command (else omit it; `--force` is unconditional):
```
Skill("review-issue", "#$ISSUE --force --step-wise --prior-art")
```
**`--accept` is never forwarded:** it served this command's Pass 2; the `--step-wise` re-review runs no resolve pass.
**Pass-through only.** No sweep logic here: no `decideFlagSweep`, no `reviewSweep` read, no `**Prior Art:**` write. `/review-issue` owns that decision at its 2a-iv; under `reviewSweep: off` the nested re-review reports the refusal and continues.
Report:
```
/resolve-review #$N complete.
<issue URL>
  Findings resolved: N
  Pre-check: N found, M fixed before re-review
  Re-review: [recommendation from re-review]
```
**Its URL goes on its own line below the first**, never inline or in the question: `https://github.com/<owner/repo>/issues/$N`, owner/repo from `.gh-pmu.json` `repositories[0]`, never guessed.
If user declined all: `"No changes made. Review findings remain unresolved."` → **STOP**
**Post-Complete Cleanup:** After the closing report, clear BOTH the `/resolve-review` tasks AND the re-review tasks the nested `Skill("review-issue")` call created. The child cleans up after itself; this covers one that exits early, and the `/resolve-review` tasks have no other owner.
**End of Review Execution Rule**
