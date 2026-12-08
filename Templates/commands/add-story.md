---
version: "v0.129.0"
description: Add a story to an epic with charter compliance checks, using the IDPF framework.
argument-hint: "[epic-number] (e.g., 42 or #42) [--help]"
copyright: "Rubrical Works (c) 2026"
---
<!-- MANAGED -->
# /add-story
Add a story to an epic with charter compliance and test plan updates.
## Arguments
| Argument | Description |
|----------|-------------|
| `[epic-number]` | Parent epic (e.g., `42` or `#42`). Prompts if omitted. |
| `--assignee <value>` | GitHub login for the new issue. Omitted → `@me`. |
| `--help` | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js add-story`, report its output, and STOP.

## Execution Instructions
**REQUIRED:**
1. **Create Tasks:** Use `TaskCreate` to bulk-create tasks from phases below.
2. **Track Progress:** `TaskUpdate` to mark `in_progress` → `completed`.
3. **Resume:** `TaskList` to find incomplete tasks.

Tasks: Phase 1 select/create epic; Phase 2 charter check; Phase 3 create story; Phase 4 update test plan; Phase 5 update PRD tracker; Phase 6 report.
## Phase 1: Select or Create Epic, Gather Story Details
**Step 1:** Parse epic number — strip leading `#`: `epic_num="${1#\#}"`
**Step 2:** If no epic specified, list and prompt:
```bash
gh issue list --label "epic" --state open --json number,title
```
Display options including "[Create new epic]". If no epics exist, offer create or cancel.
**ASK USER:** Select an option.
**Step 2a: Create new epic (if selected)**
**ASK USER:** Theme/feature area (e.g., "User Authentication").

Create epic via shared helper (#2408 — single source of truth: charter validation, body template, post-create label verification, branch assignment all live in the helper):
```bash
node .claude/scripts/shared/create-epic.js --theme "{Theme}" --assign-branch
```
Parse JSON envelope:
- `ok: false` → report `errors[]`, **STOP** (no orphan story).
- `ok: true` → use `epicNumber`, `branchAssigned`, `branch`, `warnings[]`.
- Surface every `warnings[]` entry (branch-assign issues). The epic theme gets no charter check of its own (#3645): the scope call is Phase 2's, on the story.

Report: `✅ Created Epic #{epicNumber}: {Theme} — Branch: {branch} — Warnings: {count}`
**Step 3: Validate epic**
```bash
gh issue view $epic_num --json labels --jq '.labels[].name' | grep -q "epic"
```
If not an epic: `Error: Issue #$epic_num does not have the 'epic' label.`
**Step 4: Gather story details**
**ASK USER:** Describe the new story — what can the user do, benefit, acceptance criteria, and which stories in this epic must land first (`#N`), if any.
**Step 4a: AC Feasibility Gate (#2424, #2508)**
Re-read `.claude/metadata/ac-feasibility-prompts.json`. Apply `classify`, `verificationGate`, `deliverableSplit`, `phaseFeasibility` to each AC. If any verification AC matches `triggerPhrases` and no existing test uses that mechanism (verify via Grep), **ASK USER** to (a) rewrite, (b) commit to a feasibility spike + issue number, or (c) accept weaker mechanism. Do not proceed to Step 5 until each flagged AC resolved. Trigger list is heuristic; prompts are load-bearing.

**`phaseFeasibility` (#2508)** asks what `verificationGate` does not: can this AC close inside the workflow phase that owns it? An AC can name a mechanism that exists and still be unsatisfiable — "user-reviewed and approved before merge" names a real review whose output does not exist when the box must be checked. Apply `phaseFeasibility.actionIfOutOfPhase`:

| Disposition | When | Result |
|---|---|---|
| **Drop** | Work appears in `phaseFeasibility.ownedElsewhere` — CHANGELOG, tagging, release publication belong to `/prepare-release`'s checklist | Do not author the AC at all; tell the user which command owns it |
| **Drop** | AC restates the project's test command passing ("`npm test` passes", "the test suite passes") — `dischargedByWorkflow`; the `/work` Step 4f sweep already runs it | Do not author the AC; tell the user `/work` Step 4f owns it. **Keep it** when `keptWhen` holds (no verification set declared, so Step 4f runs nothing) |
| **Annotate** | Gate is genuinely load-bearing (required human review or sign-off) | Author as `- [ ] {acText} → GATE: {phase}` per `phaseFeasibility.annotationFormat` |
| **File post-release** | Check runs only on the released hub | Once the issue exists, `node .claude/scripts/shared/lib/qa-issue.js --title "QA: <criterion>" --body-file $QA_BODY_FILE` (never `--parent`); write the AC **checked** `- [x] {acText} → GATE: release → QA: #N` — never blocks; `/qa` verifies it post-release |

Prefer annotation over deletion when the requirement is real — the goal is to stop the gate deadlocking `in_review`, not to remove the requirement.
**Step 5: Transform to story format**
| User Input | Story Field |
|------------|-------------|
| User action description | **I want** clause |
| Benefit/value | **So that** clause |
| Acceptance criteria | Checkbox list |
| Stories that must land first | **Depends on:** line — `#N, #M`, or `none` |
Infer user type from context or ask.
**Infer `**Depends on:**` before asking (#3785).** Same rule as `/create-prd` and `/create-backlog`, living only in `.claude/scripts/shared/lib/story-dependency-inference.js` (`RULE`): a story depends on a sibling whose ACs create an artifact this story's ACs consume, extend or call. Write `.tmp-story-deps-{random}.txt` (suffix shelled out once) with one `### Story #N: <title>` block per open sibling sub-issue (its `**Acceptance Criteria:**` checkbox list and `**Depends on:**` line, from `gh pmu view N --body-stdout`), then this story as `### Story new: <title>` with its criteria; run:
```bash
node .claude/scripts/shared/lib/story-dependency-inference.js --prd $DEPS_FILE
```
`rm` it after. `candidates.new` lists inferred edges with reasons; `lines.new` is the value (`#N, #M` or `none`). Show them and **ASK USER** via `AskUserQuestion` to confirm or correct before Phase 3 writes the line. `ok: false` → print `message` (names every story in the cycle) and write no edge of it. `unknown` (stated sibling edge to an issue not in the epic) and `unreadable` (stated entry that is not `#N`) are shown to the user with the edges — an unreadable line stays verbatim in `lines`, never rewritten as `none`.
## Phase 2: Charter Compliance Check
Write story title + description to `.tmp-charter-scope-{random}.txt` (suffix shelled out); run `node .claude/scripts/shared/lib/charter-scope.js --command add-story --text-file <file>`; `rm` after.
`skipped` set (`no-charter` → suggest `/charter`) → one line naming `skipped.reason`; continue. Otherwise make the **scope call** from the returned `inputs` as `scopeCall` in `.claude/metadata/charter-enforcement.json` directs — the helper decides nothing (#3645) — and report it in its one-line format, `Charter scope: <verdict> — "<bullet quoted>" — <reason in one sentence>`, with a stated reason; `boardThemes.available: false` → say the board themes were unavailable and decide on the bullets alone. At `quick` depth the inputs are the Out of Scope bullets alone: the call is `conflicts` or `aligned`.

**ASK USER:** When that verdict's `alignment.<verdict>.ask` is true (under `quiet`, only for `conflicts`), offer `resolutionOptions` from `.claude/metadata/charter-enforcement.json` via `AskUserQuestion` (`expand` follows its `expansionFlow`). Relay `warnings`.
## Phase 3: Create Story Issue
**Step 1: Determine priority**
**ASK USER:** Priority:
| Priority | Description |
|----------|-------------|
| P0 | Must have - blocking |
| P1 | Should have - important |
| P2 | Could have - nice to have |
**Step 2: Create story issue**
```bash
gh pmu create --repo {repository} \
  --title "Story: {Story Title}" \
  --label "story" \
  --body "{story_body}" \
  --status backlog \
  --priority {priority} \
  --assignee {assignee}
```
**Assignee:** substitute `{assignee}` from the helper: `node .claude/scripts/shared/lib/gh-pmu-config.js --assignee <login>` when the user supplied a login, else `node .claude/scripts/shared/lib/gh-pmu-config.js --assignee` (bare flag, no value). NEVER run the helper with no arguments — it exits 1 with a usage message. Returns the login, or `@me` for the bare flag; reads no config file. NEVER hardcode a login or drop the flag (omitted `--assignee` silently creates an unassigned issue). Unresolvable login → `gh pmu` exits 1 and creates nothing; report the error, do NOT retry without the flag.
**Story Body Template:**
> **⚠️ ATOMIC TEMPLATE — All sections below are REQUIRED.**
> Every story MUST include ALL sections. No section may be omitted.
> If N/A, include with "N/A" rather than removing.
> Callers (including `/create-backlog`) must apply the complete template.
> This is the **canonical definition** — other commands reference, not duplicate.

```markdown
## Story: {Title}
**Depends on:** {#N, #M | none}
### Description
As a {user type}, I want {capability} so that {benefit}.
### Relevant Skills
N/A
**If no projectSkills:** Run `/charter` to set up project-specific skills.
### Acceptance Criteria
- [ ] {Criterion 1}
- [ ] {Criterion 2}
- [ ] {Criterion 3}
**Files to modify:**
- `{path/to/file}`
- `{path/to/another/file}`

**REQUIRED — `N/A` when empty.** List only files *this story’s* ACs implicate. Purely behavioral ACs → marker + `N/A`, never omission (atomic-template rule above). Step 4c treats `N/A` and absent identically.
**Bold marker is load-bearing — do NOT normalize to a `###` heading.** Step 4c’s gate parses this with `extractFilesToModifySection` (`.claude/scripts/shared/scope-drift-check.js`), which recognizes only the bold headers `**Files to modify:**` and `**Files:**` on their own line. A `### Files to Modify` heading declares zero paths silently → story reaches the gate with `Declared scope: none`. One contiguous block — one bullet list or one table, never both — with no blank line inside it (once started, a blank line ends the section); every path backticked (only backticked spans extracted).
### Documentation (if applicable)
- [ ] Design decisions documented (update existing or create `Construction/Design-Decisions/YYYY-MM-DD-{topic}.md`)
- [ ] Tech debt logged (update existing or create `Construction/Tech-Debt/YYYY-MM-DD-{topic}.md`)

**Guidelines:** Skip trivial findings. Update existing docs rather than duplicating. For significant tech debt, create an enhancement issue.

**CLOSED SET (#2508).** These two checkboxes are the complete Documentation section. **Do not add or invent additional Documentation checkboxes** — none may be inferred from the story text, the PRD, or what seems obviously needed. `/create-backlog` applies the same rule when materializing this template. **Release-phase work is never a Documentation checkbox:** `/prepare-release` owns the CHANGELOG end to end (writes the section, commits it, carries its own `- [ ] CHANGELOG updated`); tagging, release notes, and asset verification are the same. A story-level checkbox for any of them cannot close inside the story *and* duplicates an obligation another command already discharges. Authoritative list: `phaseFeasibility.ownedElsewhere` in `.claude/metadata/ac-feasibility-prompts.json`. Documentation work that genuinely belongs to this story goes in **Acceptance Criteria** as a deliverable that closes here.
### TDD Test Cases
**Note:** Test cases added when story work begins. See test plan for related cases.
**E2E:** {E2E harness from `framework-config.json` `testing.suites[]` → the suite whose `role` is `e2e`}
### Definition of Done
- [ ] All acceptance criteria met
- [ ] TDD test cases pass
- [ ] Code reviewed
- [ ] No regressions

**Priority:** {P0|P1|P2}
**Parent Epic:** #{epic_num}
```
**Depends on — machine-read, fixed shape (#3127).** Value is `none` or comma-separated `#N` refs to **sibling sub-issues of the same epic** — never `Story 1.1`, a bare number, or the story's own number. `/work --nonstop`/`--concurrent` order members from it via `.claude/scripts/shared/lib/depends-on.js`; an unreadable entry yields no edge and is never treated as satisfied, and `/review-issue`'s `depends-on-valid` flags it. `none` asserts no dependency — write it only when the user says so, never for "unknown". A parenthetical after an entry is ignored (`#12 (shares the helpers)`).

**Relevant Skills renders `N/A` when skills ARE configured (#2817).** The section used to emit the whole `projectSkills` array into every story; there is no relevance filter here or in `/create-backlog`, so all stories got the same list — ten identical copies in a ten-story epic — and the name was a misnomer, the content being project-wide. It was also a third copy: the session lists available skills, and `/work` loads TDD skills from `.claude/skills/tdd-process/tdd-checklist.json`, not the story body. The unconfigured branch stays: it is the only actionable half.
**E2E — the source is `framework-config.json` `testing.suites[]`, the suite whose `role` is `e2e` (#2851).** **This inverts the #2817 instruction that stood here**, which named the Test-Strategy document as the only source and forbade a `framework-config.json` key. That was right while the prose artifact was the only declaration; since #2849 the config carries `testing.suites[]` and since #2851 the Framework table is **rendered from it**, so reading the prose means reading a view and calling it the source. The reason is recorded rather than the rule deleted, because nothing else stops it being reinstated. `Project/Test-Strategy.md` remains **corroboration** when the config declares nothing. Three states, and the last two stay distinguishable:
| `testing.suites[]` (via `framework-config.js`, #3490) | Emit |
|---|---|
| A gate e2e suite (`role: "e2e"`, `execution` absent or `"gate"`) | Its `full` command and `id`, verbatim |
| Only a `manual-only` e2e record (none applicable, or install pending) | `N/A` |
| No e2e suite declared | `Not declared — no e2e suite in testing.suites[]` |

`N/A` asserts the declaration was read and holds no gate e2e suite; with no e2e suite declared at all nothing says either way, so `N/A` there would claim a reading never consulted — and no state may invent a framework name. `Project/Test-Strategy.md` stays corroboration only. **This repository is the worked case for `N/A`:** its `testing.suites[]` holds only the `manual-only` records `none-javascript-e2e` and `none-typescript-e2e`.
**Both sections obey the atomic contract rather than being exempt.** Each can legitimately have nothing to say and each still renders, with `N/A`, exactly as `Files to modify:` does. Naming them as exceptions trades one rule for a rule plus a list of what it does not cover.
**Step 3: Link to parent epic**
```bash
gh pmu sub add {epic_num} {story_num} || true
```
## Phase 4: Update Test Plan
**Step 1: Find test plan** — check epic for PRD ref:
```bash
gh issue view $epic_num --json body --jq '.body' | grep -oE "PRD/[A-Za-z0-9_-]+/PRD-[A-Za-z0-9_-]+\.md"
```
Derive: `PRD/{name}/PRD-{name}.md → PRD/{name}/Test-Plan-{name}.md`

If no test plan found: `ℹ️ No test plan. Test cases created when work begins.` → Steps 3-5 skipped, but **continue to Step 2 and run Step 3a/3b**: candidate test-path resolution depends on `Project/Test-Strategy.md`, not on a test plan, and a story with no test plan is exactly the one whose test paths are otherwise never named (#2727).
**Step 2: Load test config** — from `Project/Test-Strategy.md` (framework, organization; locate it with `node .claude/scripts/shared/lib/charter-shape.js --locate Test-Strategy.md`; `legacy: true` → report its `message` (names `/charter --refresh`), never read the old path) and the `CHARTER.md` Tech Stack table (language). Fallback to `{frameworkPath}/IDPF-Agile/Agile-Core.md` TDD defaults with warning.
**Step 3: Generate test cases from acceptance criteria**
| Criterion | Test Cases |
|-----------|------------|
| {Criterion text} | Valid input, Invalid input, Edge case |
**Step 3a: Resolve candidate test paths (#2727)**
For each acceptance criterion implicating a code path, resolve the **candidate test file paths** a TDD RED phase would create or extend, from the framework/organization Step 2 loaded from `Project/Test-Strategy.md` and the language from the `CHARTER.md` Tech Stack table — before #2727 that fed prose test *cases* and was discarded.
**Read pairing conventions from `.claude/skills/tdd-refactor-coverage-audit/resources/test-coverage-conventions.json`** — `languages` keyed by the loaded language, its `sourceExtensions`, `testPatterns` (`{dir}`/`{stem}`), `ignoredSourcePatterns`. **Do not declare a second convention source:** it is the single pairing authority (project overrides in `framework-config.json` `testCoverageAudit`); a second rule set drifts silently until two commands disagree where a test belongs.
1. Infer from the criterion which source paths the change touches.
2. Apply each `testPatterns` entry, substituting `{dir}`/`{stem}` from the source path.
3. Keep paths the project's convention produces — a mirrored tree (`src/x/y.js` → `tests/x/y.test.js`) rather than colocation means the pattern matching that layout is the candidate.
4. **A criterion verified against a non-code artifact** (command spec, registry, manifest, workflow file) implicates a **contract** test, paired by declaration not stem: name the artifact as its `@subject` in the story, as `{frameworkPath}/Reference/Contract-Test-Classification.md` directs.
**Candidates, not certainties** — the code does not exist yet, so a path is a prediction; an author reading one as a requirement creates the wrong file and treats the mismatch as a spec error.
**When no candidate path resolves** (no code path implicated, language absent from the conventions file, or `Test-Strategy.md` missing with no organization from the fallback), emit `No candidate test path could be resolved for: {criterion}` and say why. **Never omit the paths silently** — a story with no test paths and no statement why is indistinguishable from one where nobody considered tests.
**Advisory: does not block story creation**; no resolution outcome changes any status transition.
**Step 3b: Emit candidates into `**Files to modify:**` (#2727)**
Write resolved candidates into the story body's `**Files to modify:**` section beside the source paths, so `scope-drift-check.js` reads them as **declared scope** at `/work` Step 4c. Without it a test file written during RED reaches the drift gate as an *unexpected* path — flagged as drift rather than planned work, the gate doing its job on an incomplete declaration.
**Format contract is `extractFilesToModifySection`'s (#2523, #2813; same as rule 09 Step 2a-ii):** bold header `**Files to modify:**` or `**Files:**` on its own line; one **backticked** path per `- ` bullet or table row; **one contiguous block** — one bullet list or one table, never both (a blank line inside it ends it; a table after a bullet list is not read); a `**bold:**` line or `##` heading ends the section.
Mark unresolved criteria with the Step 3a line rather than dropping them.
**Step 4: Update test plan**
```markdown
### Story: {Story Title} (#{story_num})

| Acceptance Criteria | Test Cases |
|--------------------|------------|
| {Criterion 1} | ✓ Test valid input |
|                | ✓ Test invalid input |
|                | ✓ Test edge case |
```
**Step 5: Commit**
```bash
node .claude/scripts/shared/commit-artifacts.js --issue $epic_num --paths "PRD/{name}/Test-Plan-{name}.md" --message "docs: add test cases for Story #{story_num}"
```
The helper (#4311) stages the named path only, commits as `Refs #{epic_num} — …`, never writes a closing keyword. JSON `status`: `committed`/`noop` → continue; `failed` or `refused` → report its `error` and continue — never roll back the test plan write; it stays on disk uncommitted.
## Phase 5: Update PRD Tracker (if applicable)
**Step 1: Check for PRD Tracker reference in epic**
```bash
gh issue view $epic_num --json body --jq '.body' | grep -oE "\*\*PRD Tracker:\*\* #[0-9]+"
```
If none: skip to Phase 6.
**Step 2: Find PRD file**
```bash
gh issue view $prd_num --json body --jq '.body' | grep -oE "PRD/[^/]+/PRD-[^.]+\.md"
```
Store as `$prd_file`. Warn and continue without document update if missing.
**Step 3: Update PRD tracker body**
```bash
gh pmu view $prd_num --body-stdout > .tmp-$prd_num.md
```
Update all 4 count locations:
| Location | Pattern | Update |
|----------|---------|--------|
| Backlog Summary story count | `✅ Stories: N` | Increment N |
| Epic table row | `\| {Epic Title} \| #{epic_num} \| {stories} \|` | Append `, #{story_num}` |
| Epics section story count | `\| {Epic Title} \| N stories \| {priority} \|` | Increment N |
| Total line | `**Total:** N user stories` | Increment N |

For NEW epic:
- Add new row to Backlog Summary: `| {Epic Title} | #{epic_num} | #{story_num} |`
- Add new row to Epics section: `| {Epic Title} | 1 stories | {priority} |`
- Increment `✅ Epics: N`

```bash
gh pmu edit $prd_num -F .tmp-$prd_num.md
rm .tmp-$prd_num.md
```
**Step 4: Update PRD document file (if found)**
Determine next story number (highest under epic + 1, e.g., 4.2 → 4.3). Append after last story in this epic:
```markdown
#### Story {Epic}.{N}: {Story Title}
**As a** {user type}
**I want** {capability}
**So that** {benefit}

**Acceptance Criteria:**
- [ ] {Criterion 1}
- [ ] {Criterion 2}
- [ ] {Criterion 3}

**Priority:** {P0|P1|P2}
**Issue:** #{story_num}

---
```
For NEW epic: also add epic section to Epics overview.
**Step 5: Comment on PRD tracker**
```bash
gh issue comment $prd_num --body "📝 **Story Added**

Story #{story_num}: {Story Title}
Epic: #{epic_num}
Priority: {priority}

PRD tracker and document updated.
Added via \`/add-story\`"
```
**Step 6: Commit PRD document changes** (if updated)
```bash
node .claude/scripts/shared/commit-artifacts.js --issue $prd_num --paths "$prd_file" --message "docs: add Story {Epic}.{N} to PRD (Story #{story_num}: {Story Title}, epic #{epic_num})"
```
The helper (#4311) stages the named path only, commits as `Refs #{prd_num} — …`, never writes a closing keyword. JSON `status`: `committed`/`noop` → continue; `failed` or `refused` → report its `error` and continue — never roll back the PRD document write; it stays on disk uncommitted.
## Phase 6: Report Completion
```
Story created: #{story_num}

Story: {Title}
Epic: #{epic_num} - {Epic Title}
Priority: {P0|P1|P2}

Charter compliance: ✅ Aligned (or ⚠️ Proceeded with warning)

Test plan: {Updated|Not applicable}
PRD tracker: {Updated #{prd_num}|Not PRD-derived}
PRD document: {Updated {prd_file}|Not found|Not PRD-derived}

Next steps:
1. Review the story: /review-issue #{story_num}
2. Assign to a branch: /assign-branch #{story_num}
3. Work the story: work #{story_num}
4. View epic progress: gh pmu sub list #{epic_num}
```
## Error Handling
| Situation | Response |
|-----------|----------|
| Epic not found | "Issue #N not found. Check the issue number?" |
| Issue not an epic | "Issue #N does not have 'epic' label." |
| No epics, user cancels | "Story creation cancelled." |
| Epic creation fails | Report error, do not create orphan story |
| Epic theme out of scope | Warn, allow override with confirmation |
| No charter, user declines | "Story creation cancelled." |
| Charter concern, user declines | "Story creation cancelled due to scope concerns." |
| Test plan not found | Proceed without test plan update |
### Phase 7: Closing Cleanup
The prune is **part of** this step, and this step is **numbered** — what makes the claim hold. `One task per numbered step` now covers it, so an unpruned list surfaces as an unfinished task like any other step. The same claim as prose alone was overridden by the rules beside it (#2641).

**Prune the task list** (unconditional — every path, including early-exit paths where Phase 1 created tasks and later phases never ran):
1. `TaskList` — enumerate all tasks.
2. For every task owned by this `/add-story` invocation, `TaskUpdate status=deleted`.
3. Do **not** delete tasks created outside this invocation (user TODOs).

**End of /add-story Command**
