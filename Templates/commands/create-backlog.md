---
version: "v0.129.0"
description: Create GitHub epics and stories from a PRD, using the IDPF framework.
argument-hint: "<issue-number> (e.g., 151) [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
# /create-backlog

Create GitHub epics and stories from an approved PRD with embedded TDD test cases.

## Arguments

| Argument | Description |
|----------|-------------|
| `<prd-issue-number>` | PRD tracking issue (`151` or `#151`). |
| `--assignee <value>` | GitHub login for created stories. Omitted → `@me`. |
| `--help` | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js create-backlog`, report its output, and STOP.

## Execution

Use `TaskCreate` to create tasks from phases below; mark `in_progress` → `completed`. Phases: 1 fetch/validate → 1c PRD review gate → 2 test plan approval gate → 3 parse PRD → 4 load test cases → 5 epics → 6 stories → 7 update PRD status. On completion, prune every task this invocation created — see Output Summary and Cleanup part (2); unconditional, since the Phase 1c review gate and Phase 2 approval gate both exit early.

## Prerequisites

- PRD tracker with `prd` label, body links to `PRD/PRD-[Name].md`
- Test plan exists at `PRD/[Name]/Test-Plan-[Name].md`
- Test plan approval issue **closed**

## Phase 1: Fetch and Validate PRD Issue

1. Strip `#`: `issue_num="${1#\#}"`
2. Validate PRD label: `gh issue view $issue_num --json labels,body --jq '.labels[].name' | grep -q "prd"`. If missing: `Error: Issue #$issue_num does not have the 'prd' label. Requires a PRD tracker created by /create-prd.`
3. Extract PRD doc path from body via pattern `/PRD\/[A-Za-z0-9_-]+\/PRD-[A-Za-z0-9_-]+\.md/`.

## Phase 1b: (Removed)

Branch assignment is not performed during backlog creation. Issues are created in Backlog status. Use `/assign-branch` afterward.

## Phase 1c: PRD Review Gate

**BLOCKING:** Decomposing an unreviewed PRD risks propagating issues into the epic/story structure.

1. Evaluate via the shared helper — do NOT parse the checkbox inline. A naked regex here was untestable, fence-blind (#2600 class), and read only a checkbox nothing was writing (#2694):
```bash
node .claude/scripts/shared/review-state.js --issue $issue_num
```
```javascript
const { evaluateReviewGate } = require('.claude/scripts/shared/lib/create-backlog-review-gate.js');
// body: tracker body from Phase 1 Step 2. reviewState: verdict above.
const verdict = evaluateReviewGate({ body, reviewState });
```
2. Gate:

| `verdict.gate` | Action |
|---|---|
| `false` | Proceed normally to Phase 2 — report `verdict.reason` |
| `true` | Warn (Step 3) |

An already-checked `- [x] PRD reviewed` box yields `gate: false` and proceeds normally, as before — that path is unchanged, it is simply no longer the only signal that can lift the gate.

Two signals, failing in opposite directions: the checkbox is what a human sees in the body, `review-state.js` is what the review subsystem recorded. A clean review lifts the gate even if the checkbox write failed; a checked box lifts it even if the label was dropped. `findings-pending` gates regardless — a reviewer flagged criteria and they are still open.
**Pass the whole `review-state.js` verdict as `reviewState`, not its `state` (#3637).** On `reviewed-clean` it carries `signals.latestRecommendation`; with the `PRD reviewed` box unchecked the helper applies `/review-prd` Step 5's predicate: **"Ready with minor revisions" gates** (it earns the `reviewed` label but not the box — reviewed, not yet decomposable), a **"Ready for …"** review whose box write failed does not. No readable recommendation → old behavior (clean state lifts the gate). Report `verdict.reason` as given.
**`verdict.indeterminate: true` = passed WITHOUT confirming a review** (unreadable body, contradictory labels, `gh` outage). Fails open by design (#2577 — blocking would let an outage stop all backlog creation), but say so; never report it as a clean pass.

3. **Warn** (unchecked):

```
⚠️ PRD has not been reviewed.
Decomposing an unreviewed PRD may propagate unclear scope, missing ACs,
or incomplete stories into the backlog.
PRD Tracker: #$issue_num
```
PRD **was** reviewed (`verdict.signals.reviewState` is `reviewed-clean` or `findings-pending`) → first line becomes `⚠️ PRD review is not complete: {verdict.reason}`, so a "Ready with minor revisions" PRD is not told it was never reviewed.

`AskUserQuestion`:

| Option | Action |
|---|---|
| **Run /review-prd first** (Recommended) | Invoke `/review-prd #$issue_num`, then continue |

A clean review checks the `PRD reviewed` gate and reports `reviewed-clean`, so the NEXT invocation does not re-gate. Before #2694 nothing wrote the box on this branch and re-running offered the review again.
| **Continue without review** | Mark checkbox bypassed, proceed |

**Bypass path:**
1. `gh pmu view $issue_num --body-stdout > .tmp-$issue_num.md`
2. Replace `- [ ] PRD reviewed` → `- [x] PRD reviewed (User bypassed PRD review)`
3. `gh pmu edit $issue_num -F .tmp-$issue_num.md && rm .tmp-$issue_num.md`
4. Report: `PRD review bypassed — noted in tracker body`

## Phase 2: Test Plan Approval Gate

**BLOCKING:** Backlog creation blocked until test plan approved.

Find approval issue:
```bash
gh issue list --label "test-plan" --label "approval-required" --state open --json number,title
```

| State | Action |
|---|---|
| **Open** | BLOCK — show message, exit |
| **Closed** | PROCEED |
| **Not found** | WARN — proceed, note missing |

**Block message:**
```
⚠️ Test plan not yet approved.
Test Plan: PRD/{name}/Test-Plan-{name}.md
Approval Issue: #{number} (OPEN)
Review and close the approval issue before creating backlog items.
The test plan ensures all ACs have corresponding test cases.
```

## Phase 3: Parse PRD

Read `PRD/{name}/PRD-{name}.md` and extract Epics, Stories, Acceptance criteria.

| PRD Section | Maps To |
|---|---|
| `## Epics` / `### Epic N:` | Issue with `epic` label |
| User stories under epic | Issues with `story` label |
| Acceptance criteria | Story body checkboxes |
| Story `**Depends on:**` statement | Story body `**Depends on:**` line (resolved in Phase 6b) |
| Priority (a level on the board's priority scale) | Priority field |

**Step 3: Charter scope check (#3001)** — Write PRD title, summary and epic names to `.tmp-charter-scope-{random}.txt` (suffix shelled out); run `node .claude/scripts/shared/lib/charter-scope.js --command create-backlog --text-file <file>`; `rm` after. `skipped` → one line why, continue. Otherwise make the **scope call** from the returned `inputs` as `scopeCall` in `.claude/metadata/charter-enforcement.json` directs — the helper decides nothing (#3645) — and report it in its one-line format, `Charter scope: <verdict> — "<bullet quoted>" — <reason in one sentence>`, with a stated reason; `boardThemes.available: false` → say the board themes were unavailable and decide on the bullets alone. When that verdict's `alignment.<verdict>.ask` is true (under `quiet`, only for `conflicts`), offer `resolutionOptions` from `.claude/metadata/charter-enforcement.json` via `AskUserQuestion` before any epic is created (`expand` follows its `expansionFlow`). Relay `warnings`. Advisory: never blocks the backlog.

## Phase 4: Load Test Cases

1. Read `PRD/{name}/Test-Plan-{name}.md`
2. Match test cases to stories by title and AC text.
3. Load test config from `Project/Test-Strategy.md` (framework — locate it with `node .claude/scripts/shared/lib/charter-shape.js --locate Test-Strategy.md`; `legacy: true` → report its `message` (names `/charter --refresh`), never read the old path) and the `CHARTER.md` Tech Stack table (language):

| Language | Framework | Test Syntax |
|---|---|---|
| TypeScript/JavaScript | Vitest | `test('...', () => { })` |
| TypeScript/JavaScript | Jest | `test('...', () => { })` |
| Python | pytest | `def test_*():` |
| Go | testing | `func Test*(t *testing.T)` |
| Rust | cargo test | `#[test] fn test_*()` |
| Unknown | Unknown | Generic pseudocode |

**Fallback:** If Test-Strategy.md missing, check `{frameworkPath}/IDPF-Agile/Agile-Core.md` for defaults and warn.

**Preserve the `(Human)` marker (#2508).** Rows marked `✓ (Human) …` are human gates, not automated test cases:

| Test plan row | Emit as |
|---|---|
| `✓ <assertion>` | `- [ ] <assertion>` (ordinary DoD checkbox) |
| `✓ (Human) <assertion>` | `- [ ] <assertion> → GATE: review` (out-of-phase gate) |

**Do NOT flatten a `(Human)` row into an undifferentiated plain checkbox** — that discards the one signal a downstream gate uses to tell an intentionally-open gate from unfinished work, and is what deadlocked every sub-issue of epic #2491 (`✓ (Human) /review-issue approval recorded per story` became a bare DoD checkbox, uncheckable before `in_review`). Two further rules: **strip any command name the row claims is doing the reviewing** unless that command's documented scope covers reviewing implemented content (`/review-issue` reviews a *specification* and evaluates no implemented work — emit the human action, not the command); and if the row is work another command's checklist already owns (`phaseFeasibility.ownedElsewhere`), **drop** it rather than annotating — see Phase 6.

## Phase 5: Create Epic Issues

For each epic. Use `gh pmu create` (auto-adds to project board):

**Generate both body paths first — once per invocation, before any body is composed.** This command holds an epic body and a story body open in one run, so a single shared name collides with itself as well as with a concurrent session. A fixed path is shared by every session running this command in this working directory: one write landing between another's write and its `gh pmu create` files the second issue with the first one's body, and nothing reports it. The issue number cannot supply the uniqueness — it does not exist until after the body is written, which is why #1034's per-issue fix covers editing and not creation. Take the suffix from a shelled-out command, never invented — **the same scheme `/bug` uses (#2980)**:
```bash
EPIC_BODY_FILE=".tmp-epic-body-$(node -e "console.log(require('crypto').randomBytes(4).toString('hex'))").md"
STORY_BODY_FILE=".tmp-story-body-$(node -e "console.log(require('crypto').randomBytes(4).toString('hex'))").md"
```
Use `$EPIC_BODY_FILE` at every epic site and `$STORY_BODY_FILE` at every story site below; both stay distinct for the whole invocation. **Keep the `.tmp-` prefix**: it is what lets the startup stale-scratch sweep collect a file an interrupted run left behind.
```bash
gh pmu create --title "Epic: {Epic Name}" --label "epic" --status backlog \
  --priority {highest_story_priority} -F $EPIC_BODY_FILE
```

**Priority rule:** Epic = the child story priority earliest on the board's priority scale (`resolvePriority`, `.claude/scripts/shared/lib/priority-scale.js`; scale = `.gh-pmu.json` `fields.priority.values`, most urgent first). Default to PRD-level if no per-story priorities.

**Epic body** (`$EPIC_BODY_FILE`):

```markdown
## Epic: {Epic Name}

**PRD:** PRD/{name}/PRD-{name}.md
**PRD Tracker:** #{prd_issue_number}
**Test Plan:** PRD/{name}/Test-Plan-{name}.md

## Description
{Epic description from PRD}

## Success Criteria
- [ ] {Success criterion 1 from PRD}
- [ ] {Success criterion 2 from PRD}

## Stories
Stories will be linked as sub-issues.
```

Cleanup: `rm $EPIC_BODY_FILE`
**Success Criteria — checkbox shape, and why the heading parses (#2697).** Write each PRD-supplied criterion as its own `- [ ]` item, NEVER as prose. Two causes made epic criteria invisible and they blocked disjoint consumer sets: prose-not-checkboxes blocked the 6 heading-agnostic `scanCheckboxes` callers (`nonstop-audit`, `qa-extract`, `reset-issue-preamble`, `review-ac-checkoff`, `review-interdependence`, `lib/create-backlog-review-gate`); an unrecognized heading blocked the 3 heading-anchored `extractAcceptanceCriteria` callers (`work-preamble`, `generate-test-plan`, `mockup-ac-generator`). `scanCheckboxes` takes no heading argument, so the checkbox shape is what reaches the first group — the heading fix alone would not have.
**Parser extended, heading NOT renamed.** `checkbox-scan.js` `ACCEPTANCE_CRITERIA_HEADINGS` gained `## Success Criteria` as a fourth pattern. A rename would strand every PRD and epic already authored against this heading and invalidate `deliverableSplit.appliesTo`'s `epic success criteria`.
**Why epics especially:** an empty AC list passes every downstream gate **vacuously**, not by succeeding (`08-work-execution.md` Step 3) — no per-AC subtasks, nothing for Step 4, no unchecked boxes for Step 4b, a clean Step 6a audit. On epics that was the normal case, and an epic gates a whole sub-issue tree.

**Success Criteria — never fabricate (#2508).** `{Success criteria from PRD}` is a placeholder for PRD-supplied content. When the PRD's epic section has **no** Success Criteria heading, the slot has no source. **Do NOT synthesize criteria from the epic's child stories, and do NOT invent them** — an empty template slot is a gap to surface, not a prompt to generate. Epic #2491 got "8 specialists rewritten in opinion-dense format … each user-reviewed via `/review-issue`" this way: pulled up out of the child stories, inheriting their unsatisfiable review gate.

When the PRD supplies none: (1) emit `## Success Criteria` with `_Not specified in the PRD. Add before this epic is worked._`; (2) record the gap in the Phase 7 summary and report `⚠️ Epic "{Epic Name}": PRD section has no Success Criteria. Created with the slot marked unspecified.`; (3) continue — warns, does not block.
**The marker now parses as present-and-empty (#2697):** the heading is in the scanner's set, so an epic carrying only the unspecified marker returns `sectionFound: true` with zero items — a different fact from no section at all, with a different remedy. **Nothing above changes**; this is not a license to generate.

**Success Criteria — apply the AC gates.** When the PRD *does* supply criteria, they are ACs. Re-read `.claude/metadata/ac-feasibility-prompts.json` from disk and apply **`deliverableSplit`** (its `appliesTo` names `epic success criteria`; a criterion bundling deliverable + verification must be split, since one checkbox cannot express a satisfied deliverable alongside an unsatisfiable verification) and **`phaseFeasibility`** (condition resolving after the epic reaches `in_review` → annotate `→ GATE: review` / `→ GATE: release`; work another command's checklist owns → drop per `ownedElsewhere`).

## Phase 5.5: AC Feasibility Re-Check (#2425, #2508)
For each PRD AC about to be materialized into a story body in Phase 6, apply the `verificationGate` **and** `phaseFeasibility` prompts from `.claude/metadata/ac-feasibility-prompts.json` (re-read from disk): scan against both `triggerPhrases` lists.

**`verificationGate` match:** Grep `tests/` for the named mechanism; if absent, surface a warning. **Warn, do not block** — PRDs may pre-date the gate. Record warnings in the materialized story body under a new `## AC Feasibility Warnings` section. **ASK USER** per warning (batched at end of phase): (a) rewrite AC inline, (b) accept + file follow-up, or (c) spike. Asymmetric with `/create-prd` Phase 4.6 (block) by design — drafting vs. materialization.

**`phaseFeasibility` rewrites, it does not merely warn.** The questions are not equivalent: `verificationGate` asks whether a mechanism *exists* (renegotiable later); `phaseFeasibility` asks whether the AC can *close in time*, and materializing it unchanged guarantees a deadlocked `in_review` that no implementer can resolve without `--force`. Apply `phaseFeasibility.actionIfOutOfPhase`:

| Disposition | When | Emit |
|---|---|---|
| **Drop** | Work appears in `phaseFeasibility.ownedElsewhere` — another command's checklist discharges it (CHANGELOG, tagging, release publication → `/prepare-release`) | Nothing. Note the drop in the report; do **not** emit or annotate a story checkbox |
| **Drop** | AC restates the project's test command passing ("`npm test` passes", "the test suite passes") — `dischargedByWorkflow`; the `/work` Step 4f sweep already runs it | Nothing. Note the drop, naming `/work` Step 4f, in the report. **Keep it** when `keptWhen` holds (no verification set declared, so Step 4f runs nothing) |
| **Annotate** | Gate is genuinely load-bearing (required human review or sign-off) | `- [ ] {acText} → GATE: {phase}` per `phaseFeasibility.annotationFormat` |
| **File post-release** | Check runs only on the released hub | Once the issue exists, `node .claude/scripts/shared/lib/qa-issue.js --title "QA: <criterion>" --body-file $QA_BODY_FILE` (never `--parent`); write the AC **checked** `- [x] {acText} → GATE: release → QA: #N` — never blocks; `/qa` verifies it post-release |

Report both dispositions (`Annotated → GATE: review — "{acText}"` / `Dropped (owned by /prepare-release) — "{acText}"`) so the user sees what changed on the way in.
**"Document updated" AC (#3646).** When each story or epic's scope changes the project's architecture, constraints, test strategy or a key decision, **ASK USER** whether to add an AC naming the living document it updates — `Project/Architecture.md`, `Project/Constraints.md`, `Project/Test-Strategy.md` or a `Construction/Design-Decisions/` entry (e.g. `- [ ] Project/Architecture.md updated to describe <the change>`). An AC may name `CHARTER.md` only when the work introduces a new kind of entity or adopts a new technology: a new Key Entities or Tech Stack row, with no count and no version. Never an AC updating a count or a version in `CHARTER.md` — counts are derived, versions live in manifests; `/review-issue` flags one (`charter-ac-stored-value`). Declined → nothing added.
## Phase 5.6: Infer Missing `**Depends on:**` Statements (#3785)
**Runs before Phase 6 writes any line.** A PRD authored before `/create-prd` Phase 4.7 has stories with no `**Depends on:**` statement; writing `none (not stated in the PRD)` for each left `/work --concurrent` starting stories before their prerequisites existed. Same inference as `/create-prd` — **the rule lives only in `.claude/scripts/shared/lib/story-dependency-inference.js` (`RULE`)**:
```bash
node .claude/scripts/shared/lib/story-dependency-inference.js --prd PRD/{name}/PRD-{name}.md
```
`missing` lists stories with no statement; `candidates[<id>]` holds each one's inferred edges (`on`, `artifact`, `ac`, `reason`). A story **with** a statement is untouched — copied verbatim as before. `unknown` (stated edge to a story not in this PRD; Phase 6b leaves it verbatim) and `unreadable` (stated entry that is not a story id) are shown to the user before Phase 6 — an unreadable line is copied verbatim, never rewritten as `none`.
1. **Offer the candidates.** For every `missing` story with a candidate, print a table (story, candidate `Depends on`, reason) and **ASK USER** via `AskUserQuestion` — one prompt for the set — accept all, accept with corrections, or decline.
2. **Accepted** edges become that story's statement for Phase 6 (`Story 1.1, Story 1.3`); Phase 6b turns them into issue numbers like a PRD-stated line.
3. **`none (not stated in the PRD)` is written only when the user declines, or when the helper found no candidate for that story.** Never a bare `none` for an unstated story.
4. **Cycle → report, never write.** The helper's `ok`/`cycle`/`message` check the graph it would write (stated lines plus every candidate). After a partial accept or corrections, re-check the accepted graph before Phase 6:
   ```bash
   node -e "const {checkCycle}=require('./.claude/scripts/shared/lib/story-dependency-inference.js');console.log(JSON.stringify(checkCycle(JSON.parse(process.argv[1]))))" 'GRAPH'
   ```
   `GRAPH` (the single-quoted argument, never inlined into the script) = `{ "<story id>": ["<id>", …] }` of stated lines plus accepted edges. `ok: false` → print `message` (it names every story in the cycle), ask which edge to drop; **no edge of a cycle is written**, and Phase 6 waits for `ok: true`.
Report: `Depends on inferred: N stories offered, M accepted, K left as none (not stated in the PRD)`.
## Phase 6: Create Story Issues

For each story:

```bash
gh pmu create --title "Story: {Story Title}" --label "story" --status backlog \
  --priority {prd_priority} --assignee {assignee} -F $STORY_BODY_FILE
```

**Assignee:** substitute `{assignee}` from the helper: `node .claude/scripts/shared/lib/gh-pmu-config.js --assignee <login>` when the user supplied a login, else `node .claude/scripts/shared/lib/gh-pmu-config.js --assignee` (bare flag, no value). NEVER run the helper with no arguments — it exits 1 with a usage message. Returns the login, or `@me` for the bare flag; reads no config file. NEVER hardcode a login or drop the flag (omitted `--assignee` silently creates an unassigned issue). Unresolvable login → `gh pmu` exits 1 and creates nothing; report the error, do NOT retry without the flag. Stories here previously passed no `--assignee` at all and arrived unassigned.

**Priority rule:** Story = PRD-specified priority; PRD default if none.

Link to epic: `gh pmu sub add {epic_number} {story_number} || true`. Cleanup: `rm $STORY_BODY_FILE`.

### Story Body Template

**DEPENDENCY:** Uses **Story Body Template** from `/add-story` Phase 3 — atomic, all sections required. Structural changes go in `/add-story`, not here.

| Template Section | Source |
|---|---|
| **Depends on** | PRD story's `**Depends on:**` statement, written **verbatim** at creation (`Story 1.1`, `none`); rewritten to issue numbers by Phase 6b. A PRD story with no statement gets the edges accepted in Phase 5.6, else `none (not stated in the PRD)` |
| **Description** | PRD user story (As a / I want / So that) |
| **Relevant Skills** | No input. Renders `N/A` when configured — the list is project-wide, not story-specific (#2817) |
| **E2E** | `framework-config.json` `testing.suites[]` → the suite whose `role` is `e2e` — the declaration (#2851). Inverts the #2817 row, which named the Test-Strategy document and forbade a config key: that Framework table is now **rendered from** this declaration, so reading it would be reading a view. No detection heuristic |
| **Acceptance Criteria** | PRD AC checkbox list |
| **Files to modify** | PRD `## Technical Notes` + per-story codebase analysis — see derivation below |
| **Documentation** | Standard checkboxes **verbatim** — closed set, see below |
| **TDD Test Cases** | ⬇️ EXTENDED (replaces placeholder) |
| **Definition of Done** | ⬇️ EXTENDED (replaces base) |
| **Priority** | PRD priority (a level on the board's priority scale) |

**Files to modify — derivation (#2521).** Derive from the PRD’s `## Technical Notes` + codebase analysis. Format, marker, and empty case are defined in `/add-story` — do NOT restate them here.

**`## Technical Notes` may be read for this.** Its "Do not create issues from this section" annotation governs issue *creation* (stops a hint becoming its own story); deriving the file list of a story that already exists is not that. By this point the proposal, PRD, and both reviews have settled the technical shape — the files are known here, not rediscovered at work time. **Thin/absent Technical Notes → codebase analysis** of the story’s ACs against the repo, as `/review-issue` Step 2a-ii does. Nothing inferable → the template’s `N/A` case.

**Per story, never per epic.** Each story declares only the files its own ACs implicate. An epic-level union declares everything and constrains nothing — it defeats the gate.

**Documentation section — CLOSED SET (#2508).** Emit exactly the two standard checkboxes from `/add-story` Phase 3 (design decisions, tech debt). **Do not add, invent, or infer additional Documentation checkboxes** — not from the PRD, not from the story text, not from what seems obviously needed. The `- [ ] Note the drop in CHANGELOG at release time` AC that deadlocked #2494 came from here: it appears in **neither** the PRD nor the test plan and is not in the standard template; it was generated at story-authoring time because it looked reasonable. That is the failure mode — a plausible checkbox with no upstream requirement and no way to close inside the story.

**Release-phase work is never a story checkbox.** `/prepare-release` owns the CHANGELOG end to end (writes the section, commits it, carries its own `- [ ] CHANGELOG updated`); tagging, release notes, and asset verification are the same. A story-level checkbox for any of these is not merely uncheckable — it duplicates an obligation another command already discharges and creates a second place to mark it done. Authoritative list: `phaseFeasibility.ownedElsewhere` in `.claude/metadata/ac-feasibility-prompts.json`. Documentation work that genuinely belongs to this story goes in **Acceptance Criteria** as a deliverable that closes here.

#### TDD Test Cases Extension

Replace `/add-story` TDD placeholder with skeletons from approved test plan:

```markdown
### TDD Test Cases

**Source:** [Test-Plan-{name}.md](PRD/{name}/Test-Plan-{name}.md#epic-story-section)

Write these tests BEFORE implementation:

#### Unit Tests

```{language}
test('{criterion 1} succeeds with valid input', () => {
  // Arrange / Act / Assert
});

test('{criterion 1} rejects invalid input', () => {
  // Arrange / Act / Assert (expect error)
});
// Additional tests for criteria 2, 3...
```

#### Edge Cases

- [ ] Empty/null input handling
- [ ] Boundary values
- [ ] Error recovery
```

#### E2E Test Cases (#3490)

For a story derived from a `User journey: yes` PRD story (a gate e2e suite was declared at `/create-prd`), add after the unit tests:

```markdown
#### E2E Test Cases

**Suite:** `{suite id}` — `{full}`

- [ ] {journey} — happy path end to end
- [ ] {journey} — the error path the user can reach
```

and add `- [ ] E2E test passes (suite {suite id})` to the Definition of Done below. No gate e2e suite declared, or a `User journey: no` story: nothing E2E-specific is added.

#### Definition of Done Extension

Replace `/add-story` base DoD:

```markdown
### Definition of Done

- [ ] All TDD test cases pass
- [ ] Code coverage ≥ 80%
- [ ] No skipped tests
- [ ] Edge cases handled
- [ ] Acceptance criteria verified
```

## Phase 6b: Resolve `**Depends on:**` Lines (#3127)
**Runs once, after every story of every epic exists** — an issue number does not exist until Phase 6 creates it, and a PRD dependency can point forward (Story 1.14 → 1.24).
1. Map PRD story id → issue number from the stories Phase 6 created.
2. Replace each id in a story's line with `#<issue number>`, keeping any parenthetical (`#3124 (shares the link/unlink helpers)`). `Stories 1.1, 1.2` → `#3118, #3119`.
3. Write via the editing flow: `gh pmu view <issue> --body-stdout > .tmp-<issue>.md`, edit, `gh pmu edit <issue> -F .tmp-<issue>.md`, `rm .tmp-<issue>.md`. A `none` line needs no edit.

**An id the map cannot resolve stays verbatim** — never dropped, never guessed. `.claude/scripts/shared/lib/depends-on.js` reads a verbatim `Story 1.9` as malformed (no edge, never satisfied) and `/review-issue`'s `depends-on-valid` flags it; a dropped entry would read as no dependency. Report each:
```
⚠️ #{story_number}: Depends on "Story {id}" did not resolve to an issue in this backlog — left verbatim.
```
**`none (not stated in the PRD)` is the honest empty value**, not a fabricated `none`: it parses as empty (parenthetical ignored) while saying nobody asserted it; written only where Phase 5.6 offered nothing or the user declined. List those stories in the Phase 8 summary.

**Why issue numbers:** `/work --nonstop`/`--concurrent` read the line to order members once the per-member STOP is gone, resolving `#N` against the epic's sub-issues; a story id names nothing it can look up.

## Phase 7: Update PRD Status

1. Update PRD doc: `**Status:** Backlog Created`

**Step 1a: Commit the PRD status change (#4311)** — before anything else in this phase. `{epic_numbers}` = every Phase 5 epic number joined with `, #` (`101`; `101, #108`); `{first_story}`–`{last_story}` = the Phase 6 story range:
```bash
node .claude/scripts/shared/commit-artifacts.js --issue $issue_num --paths "PRD/{name}/PRD-{name}.md" --message "PRD status: Backlog Created (epic #{epic_numbers}, stories #{first_story}–#{last_story})"
```
The helper stages the named path only, commits as `Refs #$issue_num — …` (PRD tracker), never writes a closing keyword. Read JSON `status`: `committed` → report the `sha` in the Phase 8 summary; `noop` → already `Backlog Created`, continue; `failed` or `refused` → report its `error` and continue — never roll back the status write, it stays on disk uncommitted.

2. Prepend banner to PRD tracker body:

```markdown
> **📋 PRD In Progress** — When all stories complete, run `/complete-prd {issue_number}` to verify and close.

## Backlog Summary

✅ Epics: {count}
✅ Stories: {count}
✅ Test cases embedded in each story

---

{original PRD issue body}
```

**Check `Ready for backlog creation` in the same write (#3636)** — this command owns that box. Write the composed body to `.tmp-$issue_num.md`; the script checks it by label, fence-aware, never by position, before the one edit:
```bash
node .claude/scripts/shared/review-ac-checkoff.js --check-box "Ready for backlog creation" --body-file .tmp-$issue_num.md
gh pmu edit $issue_num -F .tmp-$issue_num.md
rm .tmp-$issue_num.md
```
Report its `reason` (`checked`, `already-checked`, `absent`). Never tick it by hand, and never check `PRD reviewed` or `Test plan approved` here — `/review-prd` and `/done` own those.

3. Summary comment:
```bash
gh issue comment $issue_num --body "## Backlog Created

✅ Epics: {count}
✅ Stories: {count}

**Next:** Work stories via \`work #N\`
**When complete:** Run \`/complete-prd $issue_num\`"
```

4. Move PRD: `gh pmu move $issue_num --status in_progress`

PRD remains open until `/complete-prd` verifies all stories Done.
**Step 4a: Offer to assign the PRD tracker to the current branch (#2696).** Immediately after the `--status in_progress` move — the moment the inconsistency appears (status says work started, board says it belongs to no workstream) and everything needed is in hand.
**Offer, never force** (`06-runtime-triggers.md`): `AskUserQuestion`, assign-to-current-branch recommended, "skip — assign later with `/assign-branch`" the alternative.
**Declining mutates nothing** — no status change, no assignment, no body edit, no label; continue to Phase 8. A decline is NOT recorded: the step is cheap to re-offer, and a persisted bypass would suppress it forever after one skip.
**On acceptance, delegate** to `node .claude/scripts/shared/assign-branch.js` or `gh pmu move $issue_num --branch current` and report the result verbatim, including a failure. Do NOT re-derive assignment logic here.
**Only the PRD tracker.** Epics and stories are deliberately excluded — bulk-assigning a just-materialized backlog is a far larger promise, and `/assign-branch` owns it.
**No assignable branch → report and continue.** Detached HEAD, `main`, or no open branch tracker: no offer, report why, proceed. **Do NOT escalate into branch creation** — `assign-branch.js` answers `NO_BRANCH_FOUND` with suggestions and `/assign-branch` then offers `gh pmu branch start`, but `/create-backlog` must not grow a branch-creation prompt as a side effect of creating a backlog. The delegation above is conditional on a branch already existing.
**Already assigned → suppress and report** in the Phase 8 output; a second run against the same PRD prompts nothing (idempotent). Re-assignment to a different branch is out of scope.

## Phase 8: Output Summary and Cleanup
Two parts in order; the prune is **part of** this step, not a trailing step a reader can stop before.
**(1) Emit the output summary:**
```
Backlog created from PRD: PRD/{name}/PRD-{name}.md

Epics created:
  • #{N}: Epic: {Name} ({X} stories)
  • #{N}: Epic: {Name} ({Y} stories)

Total: {E} epics, {S} stories

Test cases embedded:
  ✓ {T} test cases pulled from Test-Plan-{name}.md
  ✓ Test skeletons generated ({language} syntax)

PRD status: Backlog Created

Next steps:
1. Assign remaining issues to branch: /assign-branch #epic #story... branch/name
   (PRD tracker #{issue_num}: {assigned to <branch> in Step 4a | not assigned — no branch context | already assigned to <branch>})
2. Start work: work #{story}
```
**(2) Prune the task list** (unconditional — every path, including the Phase 1c review-gate and Phase 2 approval-gate early-exit paths, where those tasks were created up front and the later phases never ran): `TaskList` to enumerate, then `TaskUpdate status=deleted` for every task owned by this `/create-backlog` invocation (the `Phase N:` tasks created up front). Do **not** delete tasks created outside this invocation (user TODOs).

## Error Handling

| Situation | Response |
|---|---|
| PRD issue not found | "Issue #N not found. Check the number?" |
| Missing prd label | "Issue #N does not have 'prd' label." |
| PRD path not in body | "Could not find PRD document link in issue body." |
| PRD file not found | "PRD not found at <path>." |
| Test plan not found | "Warning: No test plan found. Stories created without embedded test cases." |
| Test plan not approved | BLOCK with approval instructions |
| No epics in PRD | "PRD contains no epics. Add epics before creating backlog." |

**End of /create-backlog Command**
