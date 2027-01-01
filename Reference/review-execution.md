# Review Execution Rule
**Version:** v0.134.0
**Source:** Reference/review-execution.md
Auto-loaded execution rule for `/review-issue` and `/resolve-review`. The shells `.claude/commands/review-issue.md` and `.claude/commands/resolve-review.md` carry arguments, prerequisites and error handling; this rule carries the Workflow for both.
**Both commands are MANAGED with zero `USER-EXTENSION` blocks.**
**Run-shape bodies** — epic, prior-art sweep, test-plan/PRD, `--accept`, two or more issues — are in `{frameworkPath}/Reference/review-execution-conditional.md`, loaded section by section at Step 1d; reasoning is in `{frameworkPath}/Reference/review-execution-rationale.md`.
## Peer Announcements — shared by every review event
Four events — `review-started` (Step 1c), the verdict `review-passed` / `review-findings` (Step 3b) and `review-resolved` (`/resolve-review` Step 1a) — share one gate and one dispatch, stated here once (#3060 item 5):
- **Gate.** Resolve `node .claude/scripts/shared/lib/cross-session-config.js` **once per invocation**, not per issue, and reuse it for every event. `groups.review` false → the event **emits nothing**, no `SendMessage` and no skip notice. `notices` false → only the caveat and skip-reason lines suppressed. Absent or omitted key → enabled. **Read the resolver; never re-derive the default inline.**
- **Dispatch.** The event's `announce.js` command discovers peers itself, composes and records the ledger entry. `announcement.shouldSend` true → `SendMessage` per `announcement.recipients` entry with `announcement.text`, then close out with the envelope's `dispatchReport` (`--dispatch-result sent|failed --ledger-id <id>`); false → report `notice` once and continue.
- **Advisory, fire-and-forget — a throwing helper must never abort the enclosing sequence.** `shouldSend` is a dispatch decision, never a delivery confirmation.
## `/review-issue` — Workflow
**Two or more issues, or a typed epic:** the run shape (concurrent by default, sequential path, epic expansion) is in `{frameworkPath}/Reference/review-execution-conditional.md` § Concurrent multi-issue run and § 2a-iii, loaded at Step 1d.
**One bug, enhancement, story or generic issue: dispatched to `idpf-issue-reviewer`.** Whenever the Agent tool is available, the main session does not evaluate the criteria itself: one `idpf-issue-reviewer` Agent reviews it, with the concurrent run's brief, result schema and verdict mapping.
1. **Before dispatch, main session:** Step 1 (a redirect, early exit or preamble error settled as below; a closed issue stops — the preamble returns `CLOSED` with no context — and the plan's `message` names the reopen steps: `gh issue reopen`, `gh pmu move <N> --status ready`, `/review-issue` again; a typed epic expanded, § 2a-iii), Step 1d, Step 2a-vii in every mode, and Step 2b outside solo mode — the reviewer cannot ask either. Write the preamble JSON to `.tmp-review-$N-envelope-<random>.json` and, outside solo, the Step 2b answers JSON to `.tmp-review-$N-answers-<random>.json` — project root, suffix from a shell command (rule 05), never `.tmp-$N-*` (the reviewer's scratch). Plan: `node .claude/scripts/shared/lib/issue-reviewer-brief.js single --issue $N --envelope-file <envelope file> [--no-agent] [--review-mode <mode>] [--answers-file <answers file>] -- <command flags>` (`planSingleIssueReview`), then `rm` both; the CLI reads only a `.tmp-` file inside the project root. `route: "parent"` → settled at Step 1, or `ANSWERS_UNREADABLE`: report `message`, write the answers again, never dispatch without them; `"inline"` → Step 1c's `review-started`, once; then from Step 2a through Step 3 here in the main session, skipping Step 2a-vii and Step 2b (already run); then Step 3b's verdict, once, and Steps 3c, 4; `"dispatch"` → Step 1c's `review-started`, then spawn `request` as one Agent; report `fallbackNotice`/`specialistNotice` once when set.
2. **Brief:** `--with`, `--without`, `--mode`, `--force`, `--prior-art` reach its `Flags:` line, which always carries `--step-wise`. `--accept` stays with the main session, which runs the pass it applies to; `--agents N`, `--sequential` are not passed.
3. **After return:** write the reply to `.tmp-review-$N-reply-<random>.json` in the project root; `node .claude/scripts/shared/lib/issue-reviewer-brief.js settle --issue $N --reply-file <file> [--step-wise]` (`settleSingleReview`), or `--agent-error <message>` if the Agent call failed; `rm` the file. `next: "stop"` → report `message`, stop: a failed or malformed result has no verdict event and is never reported as a passing review. Else Step 3b's verdict from `verdictLabel` (the result's `labelAssigned`) once, by the main session; `next: "resolve-pass"` → Step 3c inline in the main session (it needs the user's answers; `--accept` when given) and its one re-review; `resolve-review` → name `/resolve-review #N`; then Step 4.
4. **No Agent tool:** `--no-agent` → `route: "inline"`: print its one-line `notice` and take that route.
`proposal`, `prd` and `test-plan` issues keep the Step 1 redirect to their review command, unchanged, in the main session.
### Step 1: Setup (Preamble Script)
```bash
node ./.claude/scripts/shared/review-preamble.js $ISSUE [--with extensions] [--without extensions] [--mode mode] [--force] [--prior-art] [--accept]
```
A flag-shaped token the preamble does not recognize is collected into `unrecognizedFlags` and reported, never dropped.
Parse JSON. Branches:
- `ok: false` → report `errors[0].message` → **STOP** (skip to next in batch)
- `context.redirect` set → invoke skill **dynamically** using `context.redirect` (strip leading `/`) — all three rows below are equally normative:
  Labels `proposal`/`prd`/`test-plan` → `Skill("review-proposal"|"review-prd"|"review-test-plan", args: "#$ISSUE [--with ...] [--mode ...] [--force] [--prior-art]")`, name derived from `context.redirect`. → **STOP** — in a batch this ends that member's turn, not the batch. **`--prior-art` must survive the redirect:** `/review-proposal` carries its own 2a-iv; `/review-prd` and `/review-test-plan` report it inapplicable rather than swallowing it.
- closed issue → the preamble returns `ok: false` with code `CLOSED` and no context or criteria, so nothing can be reviewed: report its message, which names the reopen steps (reopen it, move it to Ready, then run `/review-issue` again) → **STOP** (in a batch this ends that member's turn, not the batch); never ask the user to confirm proceeding
- `earlyExit: true` (has `reviewed` label, no `--force`) → report review count → **STOP**
Extract: `context`, `criteria` (common from `.claude/metadata/review-mode-criteria.json`, typeSpecific from `.claude/metadata/review-criteria.json`), `extensions`, `warnings`. **`$N`** ← `context.issue.number`: every `.tmp-` name uses `$N`, never `$ISSUE` (may be `owner/repo#N` or a URL).
**Step 1d: Load Conditional Sections.** Trigger: `context.type === "epic"` for a typed issue; or `--prior-art` or `--accept` passed; or a `test-plan`/`prd` label; or two or more issues, typed or `--status`. Run `node .claude/scripts/shared/lib/review-conditional-sections.js --command review-issue [--epic] [--prior-art] [--accept] [--label <test-plan|prd>] [--issues N]` and hold its output for the run: only the sections of `{frameworkPath}/Reference/review-execution-conditional.md` this shape needs (`--prior-art` alone → 2a-iv; a typed epic → 2a-iii plus the multi-issue run, 3c, 3a, 4; `--accept` → both commands' `--accept`). `--epic` for a typed epic, `--label` per label, `--issues` the count. After the preamble confirms the path, before 1c. No trigger → one-line skip note. Held output does not survive compaction: re-run the loader command with the run's original arguments, and every `--section` load the run used, before resuming. Own task entry.
**Step 1c: Peer Announcement — review started (advisory).** After the preamble confirms the path (no `context.redirect`, no `earlyExit`) and **before** the first criterion. `node .claude/scripts/shared/announce.js --event review-started --issue $ISSUE`, appending `--force` when this review has it; gate and dispatch per § Peer Announcements. Two or more issues, or an expanded epic: each issue's turn is in conditional § Concurrent multi-issue run.
### Step 2: Evaluate Criteria
**2a: Auto-Evaluate Objective Criteria** — evaluate each objective criterion in `criteria.common` and `criteria.typeSpecific` from the issue: ✅/⚠️/❌ with evidence, guided by `autoCheck`. **Every AC gets a verdict:** `acVerdicts`, one per criterion in body order, fields per `findings-schema.json` — finalize rejects a gap. **A re-review writes no per-criterion sentence saying a section is unchanged:** finalize counts what passes in both reviews on one line.
**2a-ii: Proposed Solution Repair + Files-to-Modify Derivation** (Bug, Enhancement, Story; NOT epic)
**(a) Repair — conditional.** Trigger: `proposed-solution` or `proposed-fix-described` is ❌/⚠️ (placeholder: under 20 chars, "TBD", "To be documented", "...", empty). Generate **Approach**, **Files to modify**, **Implementation steps**, **Testing considerations** as `#### Proposed Solution (Auto-Generated)` (enhancement/story) or `#### Proposed Fix (Auto-Generated)` (bug).
**(b) Derive and persist `Files to modify:` — always**, whether or not (a) fired: reuse (a)'s list when it fired; otherwise **extract** it from the existing Proposed Solution plus codebase analysis, never regenerating one.
**Minimized sources:** append each path `node .claude/scripts/shared/lib/minimize-byproducts.js <listed paths>` prints that the list lacks — regeneration byproducts; `[]` where nothing is minimized.
Write it into the **issue body** — review output alone leaves `scope-drift-check.js` unable to see it — **with the helper, never by hand:** `gh pmu view $ISSUE --body-stdout | node .claude/scripts/shared/lib/review-repair.js files-to-modify <path>… > .tmp-$N.md && gh pmu edit $ISSUE -F .tmp-$N.md`, then `rm` it. It emits the one bullet block `extractFilesToModifySection` reads and replaces an existing declaration in place (no second section; an unchanged issue gets no body diff); an empty body exits 1, so `&&` never wipes the issue.
**Ordering is load-bearing**, for every Step 2 body write: write **here, before Step 3 finalize runs** — a write during or after `review-finalize.js`'s read-modify-write is silently lost. Never write during or after Step 3, and do not fold this write into `review-finalize.js`.
**2a-iii: Epic Expansion** — trigger: `context.type === "epic"` for a typed issue. Body in `{frameworkPath}/Reference/review-execution-conditional.md` § 2a-iii (Step 1d).
**2a-iv: Prior-Art Sweep When Marker Absent**
Trigger: `prior-art-checked` criterion evaluates ❌ (marker absent, or `PARTIAL` — an incomplete sweep, treated as absent and re-swept), **OR `--prior-art` was passed**.
**The preamble decides; act on its verdict.** `context.priorArtSweep` is `.claude/scripts/shared/lib/prior-art-marker.js` `decideReviewSweep`'s verdict on `context.issue.body` and `context.issue.createdAt`, after the preamble materialized an absent `reviewSweep`; its `mode` is the `REVIEW_SWEEP` the explicit `--prior-art` path passes. Report the criterion with its `findingStatus` and `evidence` verbatim when no sweep runs, relay its `warning`, and sweep only when `sweep` is true (status `fail`, the one status that writes the body); `pass`, `recommend`, `skip`, `not-applicable` sweep and write nothing, and a `recommend` ⊘ (`evidence`: `formatSweepAdvisory()`'s runnable command) never lowers the recommendation. A missing or unreadable `prior-art-sweep.json` comes back as `configMissing`, `sweep` false: do not fail the review.
**Sweeping — status `fail`, or `--prior-art` passed:** body in `{frameworkPath}/Reference/review-execution-conditional.md` § 2a-iv (Step 1d under `--prior-art`; on `fail`, load now with `node .claude/scripts/shared/lib/review-conditional-sections.js --section review-issue:2a-iv`), resolving surfaces first with `.claude/scripts/shared/lib/prior-art-surfaces.js` `resolveSurfaces`, where **`partial: true` is a failed sweep** — zero surfaces resolved, or only decision-record roots did (`reason` says which) — so still search what `resolved` lists and issue history, then emit `PARTIAL` (`partialFormat`) in place of the found or none-found line, never a clean result and never `priorArtVerdict: none-found`, though an `already-shipped` verdict still stands. **Ordering:** 2a-ii's slot, before Step 3 finalize; **after a sweep, report what it left**, never the pre-sweep `findingStatus` — set findings `priorArtVerdict` to the sweep's verdict (`already-shipped`, `found-but-warranted`, `none-found`: `prior-art-sweep.json` `dispositions`) and report the criterion, where the type has one, over the swept body (`pass` over a complete section, `fail` over `PARTIAL` or on `already-shipped`); finalize records `prior-art-checked` as passing over a complete section unless the verdict is `already-shipped`.
**2a-v: Branch Auto-Assignment for Test-Plan and PRD Issues** — trigger: a `test-plan` or `prd` label **and** no branch assignment. Body in `{frameworkPath}/Reference/review-execution-conditional.md` § 2a-v (Step 1d).
**2a-vi: Repairs** — a warn/fail `review-repair.js` `classifyRepair` (given `body`) marks repairable is written **before Step 3 finalize** (2a-ii's slot), **unprompted**, into findings `repairs`, whose criteria finalize records as passing; re-check `references-valid` and `acVerdicts` on the repaired body — a flagged repair stays a finding. A repair's `fix` is the exact line or value to write; a finding whose fix cannot be stated concretely is never repairable. Helpers write, never by hand: `test-ac` `applyTestAcRepair(body, { criterion, ac, files })` with the finding's `files`; `deployment-impact` `applyDeploymentImpactRepair(body, { root, criterion })` — with Pass 2's `replaceDeploymentImpact`, only writers of the `**Deployment Impact:**` line. `applied: false` writes nothing — report `reason`, leave it for Pass 2. `title` (`title-clear`) — a review may rename its issue, with or without `--accept`: the finding's `fix` is the new title without its type prefix; write it to `.tmp-$N-title.txt`, run `node .claude/scripts/shared/lib/review-repair.js title $N < .tmp-$N-title.txt`, `rm` it — it keeps the prefix; record its `repair`, set findings `title` to its `title`.
**2a-vii: Dependency Offer** (any mode) — `gh pmu view $ISSUE --body-stdout | node .claude/scripts/shared/lib/depends-on.js commit-edges --issue $ISSUE --type <context.type>` (a type but bug or enhancement → empty `offer`). Report each `excluded` (code-complete) edge; relay `warnings`. Non-empty `offer` → print paths, commits; one `AskUserQuestion` with `line`; accept → `… depends-on.js apply --add <A,…> > .tmp-$N.md && gh pmu edit $ISSUE -F .tmp-$N.md`, `rm` it (empty body → `apply` exits 1: no wipe) — before Step 3 finalize; decline → nothing. **Never unprompted.** Stories keep `story-dependency-inference.js`. `ok: false` → report `error`.
**2b: Ask Subjective Criteria** — for subjective criteria applicable to current reviewMode, use `AskUserQuestion`.
**2c: Extension Criteria** (if `--with`) — evaluate domain criteria loaded by preamble.
**2c-ii: Security Finding Label** — if `--with security`/`--with all` and any security finding ⚠️/❌: `gh issue edit $ISSUE --add-label=security-finding`. All ✅ → no label.
**2d: Recommendation** — one of: `Ready for work` (no blocking concerns) / `Needs minor revision` (small) / `Needs revision` (must address before starting) / `Needs major rework` (fundamental).
### Step 3: Finalize (Script)
Write findings JSON to `.tmp-$N-findings.json`. **Read** `.claude/scripts/shared/lib/findings-schema.json` for the contract.
**`type`:** issue type from preamble `context` — `bug`, `enhancement`, `story`, `epic`, or `generic`.
```bash
node ./.claude/scripts/shared/review-finalize.js $ISSUE -F .tmp-$N-findings.json
```
Clean up temp file. Report summary from output.
**Re-review → delta:** with an earlier review comment of the same kind, finalize lists only non-passing, new or changed criteria and AC verdicts, counts the rest on one line each, then minimizes every earlier review comment as outdated; a failed minimize lands in `minimizeErrors`, never fails the review or changes `labelAssigned`. First review: full format.
For non-`--with` runs, append the preamble's `criteria.availableTip` **verbatim**; `null` → emit nothing. **Never re-introduce the list, not even as an example** (guarded by `tests/reference/review-extensions-registry.test.js`).
**Extensions Applied** in review comment lists only domains producing findings. At least one domain section must appear when `--with` used; if none produce findings, fall back to standard review with warning.
**Step 3b: Peer Announcement — the review verdict (advisory).** **Every review emits exactly one verdict event, so `review-started` is always closed.** Firing per issue right after that issue's finalize returns (a dispatched reviewer: once its result is settled):
```bash
node .claude/scripts/shared/announce.js --label-assigned <labelAssigned> --issue $ISSUE
```
with finalize's `labelAssigned` verbatim — it *is* the success condition, no second check; `announce.js` maps it to the event (a `null` label, a failed swap, emits nothing and says why). Gated by `groups.review` **resolved once per invocation** — reuse Step 1c's resolution (made even under `--force`) so opener and closer cannot be gated differently — and dispatched per § Peer Announcements (`SendMessage`, then `--dispatch-result`); fire-and-forget.
`/review-prd`, `/review-proposal` and `/review-test-plan` do **not** emit this. **No double-emission:** `/resolve-review` never emits this itself, and there is one finalize call per issue per review — once per issue, never twice.
**Step 3c: Single Resolve Pass** — finalize, or a dispatched single-issue reviewer's result, gave `pending`, interactive, no `--step-wise`: once, inline, run `/resolve-review` Steps 1–3b (never `Skill("resolve-review")`), then one Steps 1–3 re-review with `--force --step-wise`. Outcome: the re-review's `labelAssigned` — `reviewed`, or `pending` naming `/resolve-review #N` — or `declined-all` → no re-review, body unchanged. Report `Resolve pass: N resolved, M skipped — outcome <outcome>`. `reviewed` at finalize → no pass. `--step-wise` → stop at `pending`, name `/resolve-review #N`. Multi-issue: conditional § 3c; `--accept`: conditional § `--accept`. **Batched:** the inline Pass 2 asks in groups of at most 4 per `AskUserQuestion` call, a navigation answer re-asked alone.
### Step 3a: Interdependence Analysis (Multi-Issue Only)
Trigger: 2+ issues reviewed, all eligible per `typeFilter` in `.claude/metadata/review-interdependence.json`; never restate `typeFilter`'s type sets here. Body in `{frameworkPath}/Reference/review-execution-conditional.md` § Step 3a (Step 1d).
### Step 4: Closing Notification and Cleanup
Two parts in order; the prune is **part of** this step, not a trailing step a reader can stop before. **(1)** Output `closingNotification` from finalize; two or more issues, or an expanded epic: conditional § Step 4. **(2) Prune the task list** (unconditional — every path, redirect and early exit included, where Phase 2 never ran): `TaskList` to enumerate, then `TaskUpdate status=deleted` for every task owned by this `/review-issue` invocation. Do **not** delete tasks created outside this invocation (user TODOs).
## `/resolve-review` — Workflow
**Multi-issue:** conditional § `/resolve-review` — Multi-issue run (Step 1d).
**Expanded epic.** Trigger: Step 1's preamble returns `context.type === "epic"` for a typed issue. Body in `{frameworkPath}/Reference/review-execution-conditional.md` § `/resolve-review` — Epic Expansion (Step 1d).
### Step 1: Setup (Preamble Script)
```bash
node ./.claude/scripts/shared/resolve-preamble.js $ISSUE [--accept]
```
Parse JSON. `ok: false` → report `errors[0].message` → **STOP**.
**`$N`** ← the issue number `$ISSUE` names; scratch file names use `$N`.
`earlyExit: true` (recommendation "Ready for") → "Already ready — no action needed." → **STOP**. `staleReview` set (latest review Ready, body changed since — `reviewed` or pre-#4030 `pending`; `earlyExit` then false) → report `staleReview.message`, naming the re-review `staleReview.reReview` → **STOP**; no findings to resolve.
**Step 1d: Load Conditional Sections.** Trigger: `context.type === "epic"`; or `--accept` passed; or two or more issues. Run `node .claude/scripts/shared/lib/review-conditional-sections.js --command resolve-review [--epic] [--accept] [--issues N]` and hold its output for the run: only this shape's sections of `{frameworkPath}/Reference/review-execution-conditional.md`. After the early-exit check, before 1a. No trigger → one-line skip note. Held output does not survive compaction: re-run the loader command with the run's original arguments before resuming. Own task entry.
**Step 1a: Peer Announcement — review resolved (advisory).** After the early-exit check: no findings means no resolution cycle. `node .claude/scripts/shared/announce.js --event review-resolved --issue $ISSUE`; gate and dispatch per § Peer Announcements.
Extract: `context` (reviewType, reviewNumber, recommendation), `findings` (autoFixable, needsUserInput, passed), and `suggestions` — a sibling of `findings`, not a bucket in it.
Report: `"Resolving N findings from {reviewType} Review #M..."` with auto-fixable/user-input counts. Before the first Pass 1 or Pass 2 edit, save the body for Step 3b's stale-mention check: `gh pmu view $ISSUE --body-stdout > .tmp-$N-before.md`.
### Step 1b: AC Feasibility on Authored ACs
**Before writing any AC text in Step 2 or Step 3, re-read `.claude/metadata/ac-feasibility-prompts.json` from disk** and apply `verificationGate` (no aspirational AC naming a mechanism this repo lacks) and `phaseFeasibility` (its `actionIfOutOfPhase`; an annotated gate's AC text must name the event that resolves it). **Warning-only, and it never blocks the resolution cycle:** report the finding alongside the change and proceed. **Applies to text this command writes, not to ACs already in the body** — the re-review's `ac-phase-feasible` criterion audits those.
### Step 2: Pass 1 — Auto-Fix
Iterate `findings.autoFixable`. Apply and report:
- **Priority not set:** `gh pmu move $ISSUE --priority p2`
- **Missing labels:** `gh issue edit $ISSUE --add-label {label}` — inferred
Report each under `Auto-resolved:` as `✓ <change>`.
### Step 3: Pass 2 — User Input
Iterate `findings.needsUserInput`. Ask in groups of at most 4, in finding order, one `AskUserQuestion` call per group (the tool's limit). **Print the finding as markdown before the call**, under a bold heading matching its question's `header` (`change-preview.js` `printedContext` verbatim (issue, criterion, detail), never a hand-written heading; never print the complete BEFORE and AFTER above the call, batched or alone — the change rides in its question), in the same message as the `AskUserQuestion` call with no other output between them. Each `header`, 12 characters at most, names its finding (`#${N} testAC`), never `Resolution` on every tab. Each question's `question` is that finding's `change-preview.js` `questionText` verbatim — the sentence, summary, BEFORE and AFTER — never the sentence alone. Then:
```javascript
AskUserQuestion({
  questions: group.map((finding) => ({ // one per finding, at most 4
    question: questionText, // opens `For Issue: #${N} — ${finding.criterion} How should this be resolved?`
    header: findingHeader, // names this finding
    options: [
      { label: "Accept suggestion", description: "<change-preview.js description>" },
      { label: "Provide alternative", description: "Specify your own resolution" },
      { label: "Skip", description: "Leave unresolved" },
      { label: "Show more", description: "Page through the full section" } // `options` of the view
    ],
    multiSelect: false
  }))
});
```
**Show more, Next page and Back to changes apply nothing: re-ask** it **alone**, after the group's other answers are applied, with the next view's `questionText` and `options` (Show more reruns with `--full-section` and asks `pages[0]`; Back to changes asks the changed lines, page 1 if they were over budget). Only Accept applies.
A reviewer's alternative goes after AFTER under `Provide alternative:`.
**Change shown is summary, BEFORE, AFTER, never the proposed text alone** (`{frameworkPath}/Reference/AskUserQuestion-Shape.md` § Changes shown in the question): BEFORE quotes the replaced text verbatim, or states the section is absent, or quotes the placeholder replaced; AFTER is the exact text written.
**The summary is yours:** two `/bluf`-style one-clause lines, `Changes: <clause>` and `Effect: <clause>`; `not stated` for a clause the finding does not support, never invented.
**Change text and description come from `change-preview.js` — never composed by hand.** Write the criterion, one-clause detail, summary, BEFORE (empty if the section is absent) and AFTER to five scratchpad files, then:
```bash
node .claude/scripts/shared/lib/change-preview.js --issue $ISSUE --criterion-file <criterion> --summary-file <summary> --before-file <before> --after-file <after> --scratch-dir <session scratchpad> --detail-file <detail>
```
The criterion is the finding's `criterion`, not its id. `questionText` is the `question`, sentence first — never append one; `description` is `Accept suggestion`'s, verbatim; `ok: false` → report `error.message`, never fall back to a hand-built change. The complete change is also written to `.tmp-<issue>-change-<random>.md` in the scratch directory as a backup only, never named in the question text.
**A suggestion asserting runtime behavior** (reproduction steps, a command and its claimed result) **is run before the `AskUserQuestion`**: print the command and its captured output in the finding markdown. Both directives govern `/review-issue` Step 3c's inline pass.
- **Accept:** apply, `"✓ {change applied}"`
- **Alternative:** ask conversationally, apply
- **Skip:** `"⊘ Skipped: {finding}"`
**Apply a group's accepted changes one at a time in finding order, re-running `change-preview.js` for each against the current body**; a finding whose BEFORE no longer matches (an earlier finding changed it) is not applied and is re-asked **alone** with the fresh preview. **Provide alternative** is asked conversationally after the group, one finding at a time.
**Pass 2 under `--accept`:** conditional § `--accept`. **Without `--accept`, every `needsUserInput` finding is asked** — nothing applied unprompted; a warn or fail verdict-table row is one (`id` `ac-verdict-<index>`, `criterion` the AC's text; pass and gate rows are not): Pass 2 asks each — BEFORE the criterion as written, AFTER its rewrite, Step 1b applying — and `--accept` holds it, since accepting one changes what the issue commits to deliver.
**Both prompts name the issue.** The number is `$N`, derived from `$ISSUE` at Step 1, never a `resolve-preamble.js` context field.
**Body-modifying** (`repair` set): `repair.description` shapes the change; its question text and description come from `change-preview.js` as above. `deployment-impact`: `replaceDeploymentImpact()` gives BEFORE/AFTER and the Accept `body`; `applied: false` → report `reason`, offer only its `options`; after an `unclassified`/`underivable` refusal pass your concrete line as `proposedLine` — a returned `proposal` gives Accept suggestion, Provide alternative and Skip (preview its `before`/`after`; Accept writes its `body`); with no proposed line, only Provide alternative and Skip.
**Title rewording:** Propose new title from content, print `printedContext` and both titles, present "Accept", "Edit", "Skip"; question text and `Accept` `description` from `change-preview.js` as above, criterion `Title clear?`, sentence (`For Issue: #${N}`) first — BEFORE the current title, AFTER the proposed one; Accept or Edit writes the title to `.tmp-$N-title.txt` and runs `node .claude/scripts/shared/lib/review-repair.js title $N < .tmp-$N-title.txt`, then `rm` — it keeps the type prefix; on `applied: false` report its `reason`, the finding is not reported as applied (under `--accept` too) and stays unresolved.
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
`--step-wise` is unconditional too. `--accept`: conditional § `--accept`.
**Pass-through only.** No sweep logic here: no `decideFlagSweep`, no `reviewSweep` read, no `**Prior Art:**` write — `/review-issue` owns that decision at its 2a-iv.
Report:
```
/resolve-review #$N complete.
<issue URL>
  Findings resolved: N
  Pre-check: N found, M fixed before re-review
  Re-review: [recommendation from re-review]
```
**Its URL goes on its own line below the first**, never inline: `https://github.com/<owner/repo>/issues/$N`, owner/repo from `.gh-pmu.json` `repositories[0]`. Step 3 prints no URL, in the markdown or the question.
If user declined all: `"No changes made. Review findings remain unresolved."` → **STOP**
**Post-Complete Cleanup:** After the closing report, clear BOTH the `/resolve-review` tasks AND the re-review tasks the nested `Skill("review-issue")` call created.
**End of Review Execution Rule**
