# Concurrent Work Within One Epic

**Version:** v0.133.0
**Topic:** How `/work` runs several sub-issues of one epic or branch tracker at the same time without giving up the gates, the attribution or the audit trail an issue worked alone leaves behind.

---

## Where It Sits

IDPF has three layers of parallelism, and they compose:

| Layer | Unit | Command | Who owns git |
|---|---|---|---|
| Sessions | Reviews and board work on one branch | Several sessions, one of them committing — [Concurrent Sessions](04-Concurrent-Sessions.md) | One session |
| Workstreams | Whole epics on separate branches | `/plan-workstreams` — [Concurrent Workstreams](Concurrent-Workstreams.md) | One session per workstream |
| Concurrent work | Sub-issues **within one tracker** | `/work <epic>` (this page) | The parent session, through merge-back |

Workstreams split work across epics and sessions; a `/work` run splits one tracker's sub-issues across worktrees the framework creates, uses and removes inside that run. Plan workstreams first if you have several epics; run `/work` on the epics inside each.

**Start with the profiler.** Before configuring anything, run `/plan-workstreams <epics> --profile` or `node .claude/scripts/shared/collision-profiler.js` directly. It replays your git history grouped by issue reference and reports how often two issues touched the same file, which files cause it, and the rate left once those files are reconciled by kind. It is the recommended entry point because it answers, from measurement, the question the rest of this page assumes: *does this repository's work actually collide, and on what?* It proposes a candidate `concurrency` block and never writes it.

---

## The Plan

A run puts side by side only sub-issues that **provably** cannot collide, and the only proof the framework has is what each sub-issue declares:

- **Declared scope** — the `**Files to modify:**` block of each sub-issue. Two members whose scopes share no path (and no glob covering a path) are disjoint.
- **Declared dependencies** — the `**Depends on:** #N, #M` line. A member runs only after everything it depends on has merged back. A dependency cycle halts the run before anything is created or moved; an entry the parser cannot read (`#abc`, a self-reference, a number outside the epic) is never treated as satisfied.

The preamble builds the plan once, before any status moves: processing order is a topological sort of the dependency graph (the `**Processing Order:**` section breaks ties), and every run of two or more members is one **rolling schedule** — there are no fixed groups. A member starts as soon as an agent slot frees (at most `--agents N` at once) and every member it depends on has merged back, so it never waits for an unrelated member to finish. Two members whose declared scopes overlap never run at the same time: the later one in processing order depends on the earlier one and starts only after it has merged back, and anything that depends on it waits in turn. A run whose members all overlap therefore runs fully serial, each member still through its own agent and worktree. Paths declared in `framework-config.json` `concurrency` as accumulators or derived artifacts, such as `.claude/commands/**` or `minimize-targets.json`, do not count as overlap, because the merge driver or the regeneration step reconciles them; the inputs they come from still do. Two members that declare paths under the same always-protected pattern, such as two different files under `.claude/metadata/**`, are a protected-path contest: they are kept apart exactly as overlapping members are, the later one waiting for the earlier one to merge back, so protected files still change one member at a time, and each member's plan entry names the pattern and the member it was kept apart from. An always-protected path that no other member declares is treated as an ordinary path. A member the plan cannot prove safe goes to a **run-last tail**: undeclared scope, an unreadable protected-path list, or a dependency outside the run that is unmet, such as one on a skipped `qa-required` issue. A tail member starts only after every other member has passed, one at a time, and is still worked through its own agent in its own worktree, with its own Merge-Back Review Gate and merge-back; the run reports each tail member's cause as it starts. If no `WorktreeCreate` hook naming `worktree-create-hook.js` is registered in any settings layer (project, project-local or user), `/work` refuses the run before any work (`WORKTREE_HOOK_MISSING`), because a worktree without the hook has no hub links; an unreadable settings file is named in a warning rather than silently ignored. There is no sequential mode to fall back to: a plan whose every member is in the tail still works each one through an agent, one at a time.

Step 2c shows four inputs together before anything runs: the graph order the run will use, against the declared order; the heuristic proposal from `review-interdependence.js` (which can never place a member before what it depends on); the schedule — the layers, what each member waits on, and the tail; and the worktree base, always the tracker tip.

**Adding members mid-run.** Type `add #N to work [--assign] [--reopen]` while the run is going to hand it another issue; it joins at the next scheduling decision. An issue that cannot join, such as one without a clean review, is refused with the step that fixes it, and the run continues unchanged. See [`/work`](../Commands/work.md#adding-issues-to-a-run-in-progress).

---

## The Cap

The run's agent count bounds **agents of any kind** running at once. It is sized once, when the run starts, and never changes mid-run: `--agents N` is used as typed, held within 1–8; without it, the count comes from this machine — its CPU cores and free memory, less the agent cap of each other live Claude Code session running `/work`, held within 1–8, or 3 when CPU and memory cannot be read; a session running no `/work` costs nothing, and one whose run record cannot be read counts as one. At most N members run at once, and `--agents 1` works them one at a time, each still through an agent; a member's reviewer takes the slot its implementer freed; a fix cycle re-spawns the implementer into the same slot. The same number caps unit-test concurrency, because each member runs its scoped suites inside its own worktree — N members, N test runs.

---

## Parent and Members

The parent session keeps every per-issue guarantee of sequential `/work`: the Review-State Gate and Pre-Work Status Gate per member, peer announcement events 1 and 2 per member, Steps 4–4f, merge-back, the `in_review` move and the STOP. A member agent — an `idpf-implementer` — spawned with `isolation: "worktree"` and an inline brief (the issue's description, its proposed solution or fix, its declared scope, its acceptance criteria and the TDD checklist — a section the issue lacks is named as not found rather than omitted; the commit contract and the result format come from the `idpf-implementer` definition), owns exactly one thing: the TDD cycle, committing per acceptance criterion as `Refs #N`. It does not push, merge, move the issue or announce — a mutating `gh` or `gh pmu` command is refused inside an implementer run, whether it types the command or a script it runs spawns it, and the merge comment names each refused command. Before it returns, the member runs the same test selection Tier 1 will run on its branch, and it must pass; it also checks its own diff against the reviewer's criteria, which makes the independent review cheaper but does not replace it. A member whose acceptance criterion needs a file outside its declared scope returns early, before committing that file, with a scope request: the parent adds an ordinary path to the member's scope and re-spawns it, while an always-protected path goes to you, because only you can add it to `**Files to modify:**`. Its result file is checked before its merge-back, and a result that fails the check holds that member's merge-back and nothing else. When the `idpf-implementer` type is not available in the session, the member runs as a `general-purpose` agent told to read that definition first, and the fallback is reported once for the run.

The `idpf-*` agents run on their own default model and effort rather than the session's. A project changes one with `agents.<name>` (`model`, `effort`) in `framework-config.json`, never by editing the definitions in `.claude/agents/idpf/`, which an upgrade replaces, and each spawn's description ends with the pair in use, such as `(sonnet, high)`.

Before each `in_review` move the parent checks the member's review state once more: a member whose reviewed content changed during the run is reviewed again, and a review that leaves findings halts the run.

Because every member fires its gates and events once and carries its own `Refs #N` commits, the post-run audits — announcement pairing, commit density, AC checkboxes — read a concurrent run exactly as they read a sequential one. The parent's task list holds one entry per member with its layer, so compaction recovery can name the active member from `TaskList` alone; subagents have no Task tools, which is why those entries live in the parent.

**STOP cadence.** A run of several issues does not STOP between members: each member is reported as it reaches `in_review`, the next starts in the same run as soon as a slot frees, and the tail follows every other member with no STOP per member. The run STOPs **once**, after the run summary at the end. Anything that needs you — a residual merge conflict, a failed worktree creation, a gate fail after its fix cycles, unresolved review findings, a sweep failure that cannot be fixed — halts the run, every worktree kept, and the halt report gives the resume command. For a run over typed issues (`/work --issues "N,M"`) that command is the same `--issues` selection, never the tracker, so the resumed run finds the worktrees the selection kept. A failure is first sorted by kind: a failing end-of-run sweep is fixed within the fix-attempt limit (`/nonstop-config`, default 2 per failure) and a failed `gh pmu` call is retried once, before either halts; a fix handed to an agent takes an `--agents` slot, as a fix cycle does. There is no per-batch or per-member Step 4f sweep — **one** full regression sweep runs after the last member, over the union of every processed member's changed files. A failing test there is attributed to the one member that owns it and fixed on the tracker under that member's `Refs #N`; a failure no single member owns halts. A halt before that sweep leaves the members already in `in_review` unswept, and the halt report names them: sweep them before `/done`, because a resumed run skips `in_review` members.

---

## The Merge-Back Review Gate

Nothing reaches the shared tracker branch unreviewed. Before a member merges back, `merge-back-gate.js` runs three tiers over `<tracker-tip>..wt/<name>`:

| Tier | What | Who |
|---|---|---|
| 1 — mechanical, always | Every commit carries `Refs #N`; nothing uncommitted; the declared scope holds (`scope-drift-check.js`); the changed files are logged; every `parallel` suite whose scoped command narrows to the member's changed files (a `{files}` command, a linter included) runs with `cwd` at the worktree, and a failure fails Tier 1 before merge. A suite that cannot narrow, and every `exclusive` suite, is listed as deferred — not run before merge — and runs once after the last member, on the tracker. When the member's own pre-return run covered exactly these suites on exactly this tree and passed, its recorded result is reused instead of running them again (trusted, not verified — the end-of-run Step 4f sweep still runs every suite over the merged tree). A suite run that failed on the environment — a spawn error, a runtime crash, resource exhaustion — is retried once after a pause; if it fails the same way again the run halts, blamed on the environment, without spending the fix cycle. In a Praxis Hub Manager project, a commit touching a hub-linked path (a directory linked into the shared hub) fails Tier 1, so it is never merged | The parent |
| 2 — the read, always | The branch diff file by file against the member's acceptance criteria; the direct-work exemption never applies | The parent |
| 3 — independent review, on by default | An `idpf-diff-reviewer` agent following the `diff-review` skill over the range, given the issue, its ACs and the charter — never the implementer's summary. It writes its review to `.tmp-gate-<N>-tier3.json` itself and may write nothing else | A second agent, in the implementer's slot |

`--no-review` skips Tier 3; an absent `diff-review` skill degrades to Tiers 1–2. Both are reported, never silent. When the `idpf-diff-reviewer` type is not available, Tier 3 runs the same brief as a `general-purpose` agent and reports the fallback once for the run.

**The review reaches the gate in the reviewer's own words.** The parent never copies or re-words it. Before the reviewer starts, the parent removes any earlier cycle's review file and snapshots the working tree (`git status --porcelain --ignored`). The outcome step fails Tier 3 if the reviewer wrote no output file (`tier-3-missing`), if the file was already there before the reviewer started (`tier-3-stale-output`), or if anything changed during the review outside that member's own review and snapshot files and the gate files of the members running beside it (`tier-3-wrote-outside-contract`, naming the paths). The parent may start or tear down another member's worktree while a reviewer is still running; a worktree the run's own ledger records is reported as a run worktree, never as a failure, while a `.tmp-wt-*` directory no run recorded still fails. A change outside every running member's declared scope — another session's file — is reported as `external` and does not fail the review. The snapshot's sha256 is recorded when it is taken, so a snapshot altered mid-review fails as `tier-3-snapshot-changed`. The snapshot check is the enforcement: Claude Code's Agent tool has no per-spawn setting that limits a subagent's writes to one file.

Tier 1's result is protected the same way: the gate writes it to `.tmp-gate-<N>-tier1.json` itself and reports its sha256, and the outcome step requires that hash — a Tier 1 document changed in between halts as `tier-1-document-changed` and the member is never merged.

**Outcomes.** Pass merges the member and posts the findings as a comment on the sub-issue. A warn merges the same way only when every finding that did not pass is on a **process** criterion; a warn with a finding on a **correctness** criterion (the classification lives in `.claude/metadata/review-criterion-classes.json`, and a criterion it does not list counts as correctness) gets the fix cycles described below. A fix that needs a file outside the declared scope still runs in the cycle when the cycle can reach that file: the file joins the member's scope for the fix and the comment lists it under *Scope expanded by the fix cycle*. Only a file the cycle cannot reach — an always-protected path, or one another running member declares — sends the finding straight to the filing decision. A low-impact finding (a prose file, or a cited comment or doc line) never triggers the cycle and is never filed; the comment lists it as not filed, and it is logged. A finding the reviewer marks as outside the issue's acceptance criteria is never fixed and spends no cycle: when it is the only one it is decided at once and the member merges; beside findings inside the criteria it waits until the review passes. After the fix cycles, each correctness finding the re-review still flags, or whose fix the cycle could not reach, goes to the same decision as an outside-the-criteria one: the assistant classifies it against the priority rubric (`.claude/metadata/priority-rubric.json`), and the gate files it as an issue only when its class is at or above the rubric's file threshold — the rest is logged in `Construction/Code-Reviews/` and listed in the comment. The member then merges; the sub-issue comment gains a table of each finding, its fixing commits, the re-review result and any filed number or log reason. Nothing prompts you to choose between fixing, filing and logging, and a filing that fails halts rather than merging. With `workReview` set to `off`, Tier 3 is skipped and reported, as the sequential review is. On a Tier 3 pass, every file in the merged range is recorded in `.code-review-manifest.json` at its merge-time content hash, so a later `/code-review` treats it as already reviewed (a warn records the files as flagged; a fail or a skip records nothing). A fail buys the **review fix-cycle limit** — 2 unless you change it with `/nonstop-config --review-cycles N` (1 to 5), the same in every run: the findings go to the same implementer agent with its worktree intact, every tier re-runs once per cycle, and a fail after the last one halts the run with the worktree kept. Compaction during a fix cycle counts the resumed re-run as a spent cycle.

**A reviewer failure is not the implementer's failure.** When Tier 1 passes but the reviewer itself misbehaved — no review file, a stale one, writes outside its contract, a changed snapshot — the outcome is **re-review**, not a fix cycle: the parent re-snapshots, re-spawns the reviewer in the same slot and re-runs the outcome, and the implementer's fix cycle stays unspent. Any stray paths the reviewer wrote are reported and cleared first, so they never become part of the new baseline. A second reviewer failure halts, attributed to the reviewer. A fail whose only failing findings say a file lies outside the declared scope, each a file the member's own commits changed (none always-protected, none another running member declares) is handled the same way: those files join the member's scope for a re-review, the fix cycle stays unspent, and the issue's `**Files to modify:**` is never edited. A file flagged again after that is a real fail.

**Merge-back itself** lands each member onto the tracker's *current* tip, read immediately before each merge — a peer may have committed during the run. Another session's commits are reported, never a reason to halt. Uncommitted changes at the project root that make git refuse the merge do halt it, with nothing merged. A residual conflict after the merge driver and reconciliation have had their say halts the run: the merge is aborted so the tracker stays clean, every worktree is kept, no later member is merged, and the report names the files, the failed member, the unmerged members and the tail that never started. After a clean merge, merge-back reclaims each merged member itself: it re-checks that the worktree is on its own branch, contained in the new tracker tip and clean, tears it down through the framework's teardown, deletes its `wt/*` branch with `git branch -d` and clears its scratch files. The report lists what was reclaimed and what was kept, each kept worktree with its reason and the teardown command to run once you have looked at it. A halt reclaims nothing. When the run is resumed, a member whose worktree was kept is held rather than re-spawned (`KEPT_WORKTREE`), and members that depend on it wait, until its worktree is merged back or torn down. Recovery is in [When Things Go Wrong](../01-Getting-Started/05-When-Things-Go-Wrong.md#when-a-concurrent-run-halts).

---

## Derived Artifacts and Accumulators

Two kinds of file collide in every project even when the stories are disjoint: **derived artifacts** (minimized mirrors, generated registries) that two members both regenerate, and **accumulators** (a JSON history file every story appends to). Declared in `framework-config.json` under `concurrency`, they are reconciled by kind rather than as text:

- `derivedArtifacts` — discard both sides, re-run the generator after merge. A string generator runs from the project root; a `{ skill }` generator is a Skill-invoked task a script cannot run, so the runner returns it as `deferred-to-session` and the parent invokes it before the batch's members move on.
- `accumulators` — a `json-merge` driver unions keyed records, named in `.gitattributes` and registered in the local git config by the `WorktreeCreate` hook.
- `recomputed` — recomputed after regeneration and verified by a named test.

Each merge-back hands its members a **batch**: the parent runs the regeneration runner over the batch's changed paths, invokes the deferred generators, commits what they regenerated, and runs the **post-merge pass** (Tiers 1–2 again over the batch members' diffs ∪ the regenerated paths, so a regenerated file no member's diff named is reviewed too) before the batch's members move to `in_review`. The pass keeps every mechanical check but runs no suite, because the end-of-run Step 4f sweep tests the merged tree; the one exception is a suite whose `testing.suites[]` entry, or a runner configuration file its commands name, the batch changed, which still runs in the pass (#4315). Exclusive suites and suites that cannot narrow run once after the last batch. The profiler is how you find out which files belong in this block for your repository.

---

## Test Execution

Each suite in `testing.suites[]` carries a `concurrency` field, written by `/charter --testing` as the role default: `exclusive` for `e2e`, `parallel` for everything else.

- Inside a member's worktree only `parallel` suites run, scoped to the member's changed files.
- `exclusive` suites — browser-bound, port-bound, host-bound — are **deferred**: the parent runs each once, serially, on the tracker branch after the last merge-back and worktree teardown, scoped to the union of every member's changed files including regenerated paths. They are never skipped.
- `manual-only` suites are in neither set and are named as declared-but-not-run.

A suite can also declare `worktreeExclude` — the argument that keeps its runner out of `.tmp-wt-*` directories. The framework appends it to the suite's whole-tree runs started from the project root (the Step 4f sweep, the post-merge pass, the deferred-suites run and the pre-push full run), never to a run narrowed to named files or to a member's run inside its own worktree; the next section explains why it matters. The argument form suits a runner with no config-level exclusion. For Jest, put the pattern in `jest.config.js` instead (shown below): a CLI `--testPathIgnorePatterns` replaces the config list rather than adding to it, so appending one drops every other pattern the config names. A suite whose runner config already excludes `.tmp-wt-*`, or whose command runs an explicit list of files, declares `worktreeExcludeInConfig` instead — a note naming where the exclusion lives, such as `jest.config.js testPathIgnorePatterns`. It counts as excluded, and nothing is appended to its commands. An invalid `concurrency` value is reported as invalid and never defaulted to `parallel`.

---

## Worktrees Under the Project Root

Framework worktrees are created under the project root as `.tmp-wt-<name>` (branch `wt/<name>`), with the hub links recreated inside them by the `WorktreeCreate` hook so framework scripts resolve. That placement has one consequence you need to know about: **a test or lint run you start from the root during a concurrent run collects the worktree files too**, unless that runner ignores `.tmp-wt-*`.

The framework's own root runs — the deferred suites, the post-merge pass and Step 4f — come after teardown of the merged members' worktrees, but none of them waits for every worktree to go away: one may still be live then, kept from a halt or belonging to a member still running. Each live `.tmp-wt-*` path is named, and a suite that declares `worktreeExclude` or `worktreeExcludeInConfig` (see Test Execution above) leaves it out of the run, which reports the path as excluded. A suite that declares neither gets nothing added, the path is reported as possibly collected with the suite to declare it for, and the run warns before the first member starts for each such suite. In that case a failure is blamed on a member only when the runner's summary (Jest, or `node --test`'s spec reporter) accounts for the whole failure with failing tests located under that member's live worktree; anything else stays the tracker's failure. Your own runs from the root, during a run, need the runner told too. Worked examples:

**Jest** — add the pattern to *both* lists, and anchor it:

```js
// jest.config.js
module.exports = {
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/\\.tmp-wt-'],
  modulePathIgnorePatterns: ['<rootDir>/\\.tmp-wt-'],
};
```

The anchor matters. An unanchored `\.tmp-wt-` matches every path *inside* a worktree too — whose own `<rootDir>` is `.tmp-wt-<name>/` — so a member running Jest in its worktree would find no tests at all. `<rootDir>/` pins the pattern to the checkout the run started in.

**ESLint** (flat config) — ignore the directories:

```js
// eslint.config.js
module.exports = [
  { ignores: [".tmp-wt-*/**", "node_modules/**"] },
];
```

**Dependency resolution.** Member worktrees carry no `node_modules` of their own; Node resolves `require()` by walking upward from the worktree to the project root, which is why a worktree under the root works without an install. That is Node-style upward lookup, not a general property — other ecosystems (a Python virtualenv, a Go module cache, a .NET restore) need their own provisioning inside the worktree, which the `WorktreeCreate` hook does not do for them (#3123 AC7).

Never remove a worktree with `rm -rf` or `git worktree remove --force`: a hub link inside it would be followed. The framework's teardown unlinks first, verifies, then removes without `--force`; a halt keeps every worktree for inspection and `git worktree list` shows them.

**Leftover worktrees that hold nothing are offered for cleanup.** At the start of a `/work` run of two or more issues, a `.tmp-wt-*` worktree whose `wt/*` branch is already contained in the tracker tip and whose tree is clean (untracked files included) is reported as `RECLAIMABLE_WORKTREE` — typically an empty one left by a cancelled run, or a member that merged back but whose teardown was denied. Before any agent starts (after a selection's review gate), `/work` asks once, naming each such worktree. Accepting re-checks each one, tears it down through the framework's teardown, deletes its `wt/*` branch with `git branch -d` (a refused delete is reported as a failure) and clears any gate files the run kept for that member; declining changes nothing. A worktree with commits not on the tracker, or with uncommitted changes — such as a held member of a halted run — is never offered: it is still reported for you to inspect, and a worktree no run recorded is still warned `UNMATCHED_WORKTREE`.

---

## What Stays Sequential

Everything the disjointness check cannot prove. The sequential thesis — one issue, one commit range, every gate, state on disk — still governs the tail, the merge-back, the review gate and the audits; a run moves only the TDD cycle of provably independent members into parallel worktrees, and brings each result back through a gate before it counts. See [Sequential Workflow vs. Agent Swarm](../03-Philosophy/Sequential-vs-Swarm.md).

---

**End of Concurrent Work Within One Epic**
