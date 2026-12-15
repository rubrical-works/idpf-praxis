---
version: "v0.131.0"
description: Plan concurrent workstreams for parallel epic development, using the IDPF framework.
argument-hint: "<epic-numbers> [--streams N] [--dry-run] [--prefix <prefix>] [--profile [--min-pairs N]] [--cancel [--force]] [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
# /plan-workstreams

Plan concurrent workstreams for parallel development across multiple epics. Analyzes codebase for module boundaries, computes conflict risk, and creates optimized workstream groupings.

## Prerequisites

- `gh pmu` extension installed
- `.gh-pmu.json` configured in repository root
- At least 2 open epic issues

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `<epic-numbers>` | Yes (plan mode) | Two or more epic issue numbers (e.g., `#100 #101 #102`) |
| `--streams N` | No | Number of concurrent workstreams (default: 2) |
| `--dry-run` | No | Show analysis and grouping without creating branches |
| `--prefix <prefix>` | No | Branch prefix for workstream branches (default: `workstream/`) |
| `--cancel` | No | Cancel active workstream plan and clean up metadata |
| `--force` | No | Force cancel even when commits exist (requires `--cancel`) |
| `--profile` | No | Also run the collision profiler over git history (Step 4b), reported beside the conflict analysis. Advisory; writes nothing |
| `--min-pairs N` | No | Passed through to the profiler: issue-pair count at which a file counts as an accumulator (default 2; requires `--profile`) |
| `--help` | No | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js plan-workstreams`, report its output, and STOP.

**Notes:**
- `--cancel` does not require epic numbers
- `--force` only used with `--cancel`
- Other modes require 2+ epic numbers
- Epic numbers accept `#N` or `N`

## Execution Instructions

**REQUIRED:** Before executing:
1. **Create Task List:** Parse workflow steps, use `TaskCreate` to create tasks
2. **Track Progress:** Mark tasks `in_progress` → `completed`

## Workflow

### Step 1: Parse and Validate Arguments

```bash
node .claude/scripts/shared/plan-workstreams.js [args]
```

Parse JSON output for validated arguments.

**Validation rules:**
- At least 2 epic numbers required for plan mode
- `--cancel` mode does not require epic numbers
- `--streams` must be a positive integer
- Unknown flags produce clear error messages with usage examples

### Step 1b: Solo-Mode Detection

1. **Detect mode:** Call `checkSoloMode('framework-config.json')` from helper script
2. **If `showAdvisory: true`:** Display advisory before proceeding — informational only, does not block
3. **If `showAdvisory: false`:** Continue silently (team mode or reviewMode unset)

### Step 2: Validate Epic Issues

```bash
gh issue view $EPIC --json number,title,labels,state
```

| Check | Failure Response |
|-------|-----------------|
| Issue not found | "Epic #N not found." → STOP |
| Issue not open | "Epic #N is [state], not open." → STOP |
| Missing epic label | "Issue #N is not an epic — missing 'epic' label." → STOP |

### Step 3: Gather Epic Context

**Generate both scratch paths first — once per invocation, before either is written.** A mapping file and a plan file are held across separate steps of one run, so they need two distinct names. A fixed path is shared by every session running this command in this working directory, and nothing here is named after an issue, so shell out for each suffix — **`/bug`'s scheme (#2980)**: 
```bash
MAPPINGS_FILE=".tmp-mappings-$(node -e "console.log(require('crypto').randomBytes(4).toString('hex'))").json"
PLAN_FILE=".tmp-plan-$(node -e "console.log(require('crypto').randomBytes(4).toString('hex'))").json"
```
Use `$MAPPINGS_FILE` at Step 3 and `$PLAN_FILE` at Step 5. **Keep the `.tmp-` prefix**: it is what lets the startup stale-scratch sweep collect a file an interrupted run left behind.
1. Fetch sub-issues: `gh pmu sub list $EPIC --json`
2. Read epic description for scope and affected areas
3. Extract module hints via `extractModuleHints()`
4. Build structured mapping via `buildEpicMapping()`, write to `$MAPPINGS_FILE`

**Epics with no sub-issues:** Uses epic body only — mapping derived entirely from epic description.

**LLM Judgment:** After extracting deterministic module hints, review each epic's description and sub-issue acceptance criteria to identify additional modules, directories, and files likely modified that regex extraction may miss. Merge LLM-identified modules into the mapping.

### Step 4: Codebase Analysis and Conflict Detection

1. **Directory scanning:** `scanDirectories(repoRoot)` identifies top-level modules and file counts
2. **Module boundary detection:** Cross-reference epic module mappings against actual directories
3. **Conflict risk matrix:** `buildConflictMatrix(mappings)` computes pairwise overlap

**Risk levels:**

| Level | Condition |
|-------|-----------|
| HIGH | Epics share primary (non-utility) modules |
| LOW | Epics share only utility/shared modules (lib/, utils/, shared/, helpers/, common/) |
| NONE | No module overlap between epics |

Present analysis to user.

### Step 4b: Collision Profile (`--profile`)
**Trigger:** `--profile` passed; otherwise skip with a one-line note.
Step 4 predicts overlap from the epics' *declared* modules; the profile measures it from *history* — how often two issues already touched the same file — so a plan can be checked against what the repository has done. **Delegate entirely to the shared helper; nothing here re-implements the profiling:**
```bash
node .claude/scripts/shared/collision-profiler.js --json [--min-pairs N]
```
Report from the envelope: collision rate (`collidingPairs` of `pairs`), files ranked by pair count, accumulators at or above `--min-pairs`, residual rate without them, and the **candidate `concurrency` block** verbatim, for review. An `empty` profile is reported with its `message` (no issue references, shallow clone, single issue), never as a 0% rate.
**This step never writes configuration.** The candidate block is reported only; copying any of it into `framework-config.json` is the user's own edit afterwards, by hand or via `/charter`. The profiler is advisory and writes nothing; this step adds no write.
### Step 5: Workstream Grouping

1. **Greedy partitioning:** `groupWorkstreams(conflictMatrix, epicData, { streams })`
   - HIGH-risk pairs placed in same workstream (via union-find)
   - Remaining epics distributed to balance story counts
2. **Present grouping:** Show plan as formatted table:

   | Workstream | Epics | Story Count | Rationale |
   |------------|-------|-------------|-----------|
   | 1 | #100, #101 | 7 | HIGH-risk pairs co-located |
   | 2 | #102 | 5 | Isolated scope |

3. **User confirmation:** Confirm, adjust (move epics between workstreams), or cancel
4. **Adjustment validation:** `validateAdjustment(plan, adjustment, conflictMatrix)` — HIGH-risk pairs cannot be split across workstreams
5. **Write plan:** Confirmed plan → `$PLAN_FILE` via `buildPlanOutput()`

### Step 6: Execute Plan (if not --dry-run)

1. **Generate commands:** `generateExecutionCommands(plan)`
2. **Execute sequentially:**
   - `branch-start`: `gh pmu branch start --name <branch>`
   - `assign-epic`: `gh pmu move <epic> --branch <branch>`
3. **Write metadata:** `buildWorkstreamsMetadata(plan, sourceBranch, sourceCommit)` → `.workstreams.json`
   - Fields: `created`, `sourceBranch`, `sourceCommit`, `streams` (per-branch epic list and status), `mergeOrder`
4. **Commit and push:** Commit `.workstreams.json` to all workstream branches
5. **Report:** List created branches and epic assignments

### Step 7: Worktree Setup Guide

1. **Generate:** `formatWorktreeGuide(metadata)`
2. **Output includes:**
   - Branch names and assigned epics with titles
   - Copy-pasteable `git worktree add` commands
   - Merge order recommendation based on conflict risk
3. **Present** guide text to user

## Cancel Mode

### Cancel Step 1: Load Metadata and Safety Check

1. **Load metadata:** `loadWorkstreamsMetadata('.workstreams.json')` — if not found: "No active workstream plan found." → STOP
2. **Check branch commits:** For each stream, `checkBranchCommits(branch, sourceCommit)`
3. **Build cancel plan:** `buildCancelPlan(metadata, commitChecks)`
4. **Display cancellation plan** showing branches, assigned epics, commit status, actions
5. **Safety gate:**
   - All branches safe (no commits): proceed to Step 2
   - Commits found without `--force`: warn with commit counts, require `--force` → STOP
   - Commits with `--force`: warn and proceed

### Cancel Step 2: Epic Disposition

| Option | Action |
|--------|--------|
| Return to source | `buildEpicDispositionCommands(metadata, 'return')` — moves epics back to `sourceBranch` |
| Clear to backlog | `buildEpicDispositionCommands(metadata, 'backlog')` — clears branch/status via `--backlog` |
| Reassign to branch | `buildEpicDispositionCommands(metadata, 'reassign', targetBranch)` — moves to specified branch |

Execute each command from generated list.

### Cancel Step 3: Branch Unwinding

1. **Generate cleanup:** `buildBranchCleanupCommands(metadata)`
   - Processes branches in reverse `mergeOrder` (last → first)
   - Per branch: close tracker as "not planned", delete remote, delete local
   - Final: remove `.workstreams.json`
2. **Execute sequentially:** Handle errors gracefully (branch already deleted, etc.)
3. **Commit:** Commit `.workstreams.json` removal
4. **Report:** Deleted branches, reassigned epics, removed metadata

### Cancel Step 4: Worktree Cleanup Reminder

1. **List worktrees:** `git worktree list --porcelain` parsed to `[{ path, branch }]`
2. **Build cancelled branch list** from metadata streams
3. **Resolve prefix:** `resolveWorkstreamPrefix(metadata)` on the Cancel Step 1 metadata (Cancel Step 3 already removed `.workstreams.json`) — recorded `prefix`, else common prefix of `streams[].branch`, else `workstream/`
4. **Format reminder:** `formatWorktreeCleanupReminder(cancelledBranches, worktreeList, prefix)`
   - Returns `null` if no stale worktrees → skip reminder
   - Returns one unlink-first teardown per stale worktree: `node .claude/scripts/shared/lib/worktree-teardown.js --root . --workstream-prefix <prefix> --worktree <path>`
   - Paths with spaces quoted for safe copy-paste
   - Teardown unlinks every junction before removing and refuses a dirty worktree; a raw removal deletes through gitignored junctions with or without `--force` (#3124), so the reminder never prints it (#3194)
5. **Present** to user — informational only, does not auto-remove

## Error Handling

| Situation | Response |
|-----------|----------|
| No arguments provided | Show usage → STOP |
| Single epic number | "At least 2 epic numbers required." → STOP |
| Epic not found | "Epic #N not found." → STOP |
| Epic not open | "Epic #N is [state], not open." → STOP |
| Missing epic label | "Issue #N is not an epic." → STOP |
| Unknown flag | "Unknown flag: --X. Usage: ..." → STOP |
### Step 8: Closing Cleanup
The prune is **part of** this step, and this step is **numbered** — what makes the claim hold. `One task per numbered step` now covers it, so an unpruned list surfaces as an unfinished task like any other step. The same claim as prose alone was overridden by the rules beside it (#2641).

**Prune the task list** (unconditional — every path, including early-exit paths where Phase 1 created tasks and later phases never ran):
1. `TaskList` — enumerate all tasks.
2. For every task owned by this `/plan-workstreams` invocation, `TaskUpdate status=deleted`.
3. Do **not** delete tasks created outside this invocation (user TODOs).

**End of /plan-workstreams Command**
