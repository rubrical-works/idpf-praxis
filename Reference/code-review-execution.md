# /code-review Execution Reference
**Version:** v0.134.0
**Source:** Reference/code-review-execution.md
`/code-review` Workflow (Steps 2–12), hoisted out of the shell (#3230) on the `/work` (#2368) / `/review-issue` (#2737) shell + execution-reference pattern. The shell `CommandsSrc/code-review.md` keeps Prerequisites, Arguments, Step 1 parsing, Error Handling and closing cleanup.
**Why a file, not a command call.** Skill does not return; a file is executed inline in the same turn and the caller continues — so `/prepare-release` and `/prepare-beta` run the diff review from their Branch Diff Review Gate (§ Release Review Gate) instead of asking for a second command.
**This is not a rule.** Read on demand from `{frameworkPath}/Reference/code-review-execution.md` by `/code-review`, `/prepare-release`, `/prepare-beta`; never register it under `deploymentFiles.rules` — an auto-loaded copy adds the review procedure to every session in every project. Ships like any `Reference/` document (`deploy-dist.yml` → hub root).
## Execution Instructions
**Two entry paths, one procedure.**
| Entry | Arguments | Ends with |
|---|---|---|
| **Standalone** — `/code-review` shell, after Step 1 | Whatever Step 1 parsed | Shell closing cleanup (prunes, STOPs) |
| **Inline** — § Release Review Gate (`/prepare-release`, `/prepare-beta`) | `--agents N --diff <ref>`, `<ref>` = the gate's resolved base, N = the `/work` agents default (`DEFAULT_MAX_AGENTS`, 3); no other flag | Step 12 prunes the review's own tasks, hands back to the gate |

**Task list.** One task per numbered step, each with subject prefix `code-review:` (e.g. `code-review: Step 6 Per-File Review`); mark `in_progress` → `completed`. The prefix marks what this review owns: an inline run shares the list with the calling command, whose tasks never carry it.
**Post-compaction.** Re-read this file, call `TaskList`. After compaction mid inline review, resume from the first incomplete `code-review:` task, without re-routing and without re-running the calling command's completed steps; the gate continues from its re-check once Step 12 hands back.
**Ending the review early.** Where a step says *end the review*, skip to Step 12. Standalone, the shell's cleanup reports and STOPs; inline, the gate decides what the early end means. This file never stops the calling command.
## `/code-review` — Workflow
### Step 2: Load Manifest
Read `.code-review-manifest.json` (project root); **Read** `.claude/scripts/shared/lib/code-review-manifest-schema.json` for structure, required fields, status enum. Not found → create empty (first run); malformed → warn, continue as `--full`.
**Unfiled queue first (#3049).** `node .claude/scripts/shared/file-issue.js --manifest .code-review-manifest.json --list`. Non-empty `unfiled` (`filingQueue` `queued`/`failed`) = approved findings an interrupted, compacted or failed run never filed: report, offer via `AskUserQuestion` to file now (Step 8 item 6, with its `--gates-skipped` override) before reviewing; decline leaves them queued. Also answers "next" after an interrupted Step 8.
### Step 2b: Status Report (--status)
Read manifest, run discovery for counting only, report approved/flagged/pending/deferred/new counts; directory breakdown if >20 files. **`--diff --status`:** count the diff set only (Step 3), name base ref + SHA. Then end the review. Never reached inline (the gate passes no `--status`).
### Step 3: Discover Source Files
Scan with Glob. Resolve default include patterns from charter tech stack:
1. `detectTechStack(projectRoot)` from `.claude/scripts/shared/lib/detect-tech-stack.js`
2. `getGlobPatternsForTechs(techs)` from same module
3. Cross-reference CHARTER.md tech stack; include any additional patterns

**Read** `.claude/metadata/code-review-excludes.json`; flatten `categories[].directories` into the exclude set. `env: "dev"` only in `idpf-praxis-dev`, `env: "deployed"` only in user projects, omitted = both. Tests always excluded (`/bad-test-review`). `--scope` → those globs instead (excludes still apply).
**`--diff [<base>]`:** `changedFilesSinceBase({ cwd, base, includeWorkingTree: true })` (`.claude/scripts/shared/lib/branch-diff.js`) — never hand-compose `--scope` globs. Returns `{ ok, base: { ref, sha }, files, deleted, renamed, ranges, workingTreeIncluded }`; `ok: false` → report `error`, end the review (Error Handling). No `<base>` → nearest merge-base over `origin/HEAD`, `origin/main`, `origin/master`, `main`, `master`; `<base>` → sole candidate, unresolvable ends the review. **Intersect** discovery with `files` (patterns + excludes apply, deleted dropped, renames → destination, `--scope` intersects too). Empty → empty-diff message, end the review. Hold `base`, `ranges`, `workingTreeIncluded` for Steps 6, 9, 10, 11.
**Inline:** the gate passes its resolved ref. A `base.sha` differing from the gate's → report both SHAs, end the review; the gate STOPs on the missing record rather than accept another range.
### Step 4: Filter by Manifest (Incremental Mode)
SHA-256 each file, compare to manifest:
| File State | Manifest | Hash | Action |
|------------|----------|------|--------|
| New | Absent | — | **Queue** |
| Existing | `approved` | Yes | **Skip** |
| Existing | `approved` | No | **Queue** re-review |
| Existing | `flagged` | Yes | **Skip** unchanged |
| Existing | `flagged` | No | **Queue** re-review |
| Existing | `deferred` | Any | **Skip** |
| Deleted | Present | — | **Remove** |

**Charter change** (CHARTER.md hash differs) → re-review all. **Domain change:** `--with` queues files approved without a requested domain. **`--full`:** queue all discovered.
**`--diff`:** table applies unchanged to the diff set (changed file `approved` with matching hash → skip). **`--diff --full`** queues the whole diff set regardless of manifest.
### Step 5: Load Charter-Aligned Review Criteria
Read `CHARTER.md` for goals, conventions, quality, tech stack, security.
| Category | Checks |
|----------|--------|
| **Correctness** | Logic, edge cases, off-by-one, null |
| **Security** | Injection, XSS, auth bypass, data exposure, OWASP top 10 |
| **Maintainability** | Complexity, duplication, coupling, cohesion, readability |
| **Naming** | Charter standards |
| **Error handling** | Missing try/catch, unhandled promises, silent failures |
| **Documentation** | JSDoc/docstrings per charter |
### Step 5b: Skill Loading
Check `projectSkills` in `framework-config.json`. Re-read `.claude/metadata/skill-keywords.json` and match keywords. Skills load lazily — supplementary only.
### Step 5a: Charter-Aware Domain Filtering
When `--with all`/`--with <domains>`:
1. `activeDomains` in `framework-config.json` **configured** → precedence (intersect requested)
2. Absent **or empty array** → `CHARTER.md` (Tech Stack, In Scope) + `.claude/metadata/domain-signals.json`
3. Call `filterDomainsByCharter(requestedDomains, charterContent, domainSignalsJson, config)` from `load-review-extensions.js`
4. Log skipped: `"Skipping {domains} — not applicable per {source}"`; pass applicable to Step 5c

`--with all` = all applicable. `domain-signals.json` missing/malformed → no filtering.
**`activeDomains` differs from `/review-issue` (#2810):** here a **narrowing filter** (subtracts from `--with`); there `resolveAutoInclusion` reads it as **additive** (loads domains without `--with`) — an open design question, recorded.
**An empty array is "not configured", never "nothing applies."** `Array.isArray([])` is true, so `[]` once took step 1 and `--with all` returned **zero** domains. `[]` (the default) falls through to charter inference, like an absent key.
**Read only when `--with` was passed — a recorded decision (#2810).** No `--with` → step does not run; additive would change what `/code-review` loads for every project — its own negotiation. **Consequence:** `/charter`'s "auto-apply" claim holds for `/review-issue`, not `/code-review`.
### Step 5d: Domain Suggestion (--suggest)
If `--suggest` (mutually exclusive with `--with`):
1. Read `CHARTER.md` + `.claude/metadata/domain-signals.json`
2. `suggestDomains(charterContent, domainSignalsJson)` from `load-review-extensions.js`
3. `AskUserQuestion`: Accept suggested / Modify selection / Skip domains, with per-domain relevance reasoning
4. Accept → `--with` pipeline (5a → 5c); Modify → user specifies; Skip → standard review only
### Step 5c: Domain Extension Loading (--with)
If `--with` (or `--suggest` domains accepted):
1. Read `.claude/metadata/review-extensions.json`
2. Parse: `all` = every extension registered in `review-extensions.json`, or comma-sep
3. Call `loadCodeReviewExtensions(projectDir, domainIds)` from `./.claude/scripts/shared/lib/load-review-extensions.js`
   **Return:** `{ ok, domains: { [id]: { description, domain, questions: string[] } }, warnings }` — `ok: false` → log `error`, fallback standard; `ok: true` → iterate `Object.entries(result.domains)`; report `warnings` (non-blocking)
4. Use `questions[]` per domain as Code Review Questions
5. Unknown IDs: warn with list derived from the loaded `.claude/metadata/review-extensions.json` registry (source of truth — do not hardcode).

**Error:** all non-blocking → standard review (unknown ID skipped, missing criteria file/no Code Review Questions skips the domain, missing registry falls back). No `--with` → skip.
### Step 6: Per-File Review
Read each queued file; record per finding:
| Field | Description |
|-------|-------------|
| File path | Relative |
| Line range | Start-end |
| Category | correctness/security/maintainability/naming/error-handling/documentation/domain |
| Class | `id` of the matched `.claude/metadata/priority-rubric.json` class |
| Severity | The class's `severity`: `high`/`medium`/`low`/`info` |
| Description | Issue |
| Recommendation | Fix |

**Class, priority, severity from the rubric (#4342):** re-read the rubric once per run; match each finding to classes whose `categories` include its category (`--with` domain finding: every class) by `description`/`signals`; record the class `id`; the finding takes its `priority` and `severity`. Several match → earliest priority on the board's scale wins (`resolvePriority`, `.claude/scripts/shared/lib/priority-scale.js`), with that class's severity. None → class `fallback`, `fallback.priority`, severity `medium` (the gate asks), said in the report. Same classes as `/bug` Step 2c.
**Ties between issue types (#4489):** each class and the fallback declares the `issueType` Step 8 files under. Several at the same earliest priority → record a class whose `issueType` is `bug` over one whose `issueType` is `enhancement`. Exception: `dev-only` says where a defect is, not what kind, so it wins a tie only for a `correctness` finding; a `maintainability` finding records `maintainability-risk` or its other matching class.
`--with`: after standard review apply domain criteria, tag with domain; may escalate, never downgrade.
**`--diff`:** whole file still read. `classifyFindingRange(ranges, file, startLine, endLine)` from `branch-diff.js`: range **entirely outside** the branch's changed ranges → tag `pre-existing`; inside/overlapping → `introduced`. Tag, never suppress.
**Inline by default.** Without `--agents`, the main session reads and reviews every queued file itself and spawns no Agent.
**`--agents N` — the reviewer split (#3167):**
1. **Partition:** `partitionQueue(files, N)` (`.claude/scripts/shared/lib/code-review-shards.js`), files as `{ path, lines }` → at most N non-empty shards, by directory, balanced by line count, each file in exactly one. Per-shard cap `SHARD_LINE_CAP` (5,000 lines, #4323): a directory group over 5,000 is split into pieces ≤ 5,000 before placement; a group at or under it stays whole; N still caps the shard count; a single file is never split. Before spawning, `shardReport(files, N)` on the same files: non-null `message` → report it (each shard over 5,000 with its line total, and `agents`, the `--agents` value bounding every shard), then continue with N. A one-file shard over 5,000 is `unbounded` — the only shard no N bounds; the report says so.
2. **Spawn:** the parent spawns at most N read-only reviewer Agents in one message, as parallel calls. Request from `buildShardRequest()` (`code-review-shards.js`; brief carries specialist, domains, absolute `frameworkPath` — #3501): type `idpf-code-reviewer` (#3504), tools exactly Read, Glob, Grep — read-only by tool pool, whole files (`Explore` reads excerpts). Type not found → the request's `onNotFound`: same request as `general-purpose`, reported once per run (`Reference/Agent-Architecture.md` § Fallback). Each receives its shard's files, the Step 5 criteria, the Step 5c domain questions when `--with` is active, and the `--diff` changed ranges for its files when `--diff` is active — context only.
3. **Result:** one JSON document per `.claude/scripts/shared/lib/code-review-findings-schema.json` — `filesReviewed[]` + `findings[]` (Step 6 fields). No `introduced`/`pre-existing` tag: the schema has no field for it; Read, Glob, Grep suffice.
4. **Merge:** `mergeShardResults(shards, results, { ranges, cwd })` (`ranges` only under `--diff`) → `{ findings, reviewed, unreviewed, rejected }`. Rejects a schema-invalid result, a finding outside its shard, a line range past the file's end (each under `rejected`); under `--diff` assigns every `diffTag` with `classifyFindingRange()`, overwriting a reviewer's. A shard with no valid result (failed, empty, invalid) → all its files `unreviewed`, as is any shard file missing from `filesReviewed`. Report each `rejected`; never repair a result by hand.
5. The merged findings are Step 6's findings for Steps 7–11.
**Only the parent writes `.code-review-manifest.json`.** Reviewers write nothing; Steps 2, 4, 8–11 stay in the parent. A file in `unreviewed` is never set `approved`: Step 10 leaves its prior entry, or none; Steps 9 and 11 name it.
### Step 7: Batch Mode Support
`--batch N`: limit N per invocation, save manifest, report progress. With `--agents N`: batch bounds files per invocation, agents bounds reviewers at once.
### Step 8: Issue Creation
**MANDATORY:** All issue creation goes through `.claude/scripts/shared/file-issue.js` (the `/bug`/`/enhancement` path). Never raw `gh pmu create` or `gh issue create` — no template or priority handling; the bare form files off the board.
**One turn for the whole batch (#3049).** Do **not** invoke `/bug`/`/enhancement` per finding: `Skill` does not return and `/bug` STOPs, so a loop files one issue per turn (rule 02).

**Type is the class's (#4489):** each entry's `type` is the `issueType` of its finding's Step 6 class (`fallback.issueType` for class `fallback`), whatever the finding's category; a group of findings takes `bug` when any member's class is a bug class.

**Priority is the class's (#4342):** each entry's `priority` is its finding's Step 6 class `priority`; a group takes the earliest on the board's scale (`resolvePriority`). No severity-to-priority table: severity drives the release gate, priority orders the board, both from the class. `file-issue.js` refuses a priority off the board's scale.

1. Present findings summary
2. Group findings sharing a root cause into one entry
3. **Duplicate check (#3516):** write candidate entries — `{type, title, priority, fields, labels, source: {file, lines, severity, diffTag, category, class}}` (`category` = the finding's Step 5 category, `class` its Step 6 rubric class `id`) — to `.tmp-code-review-entries-{random}.json` (suffix shelled out); run `node .claude/scripts/shared/file-issue.js --check-duplicates <that file> --manifest .code-review-manifest.json`. It runs `.claude/scripts/shared/lib/issue-duplicates.js` (read-only search of open `bug`/`enhancement` issues, scored on file path, the file's `issueRefs`, title terms) — the script decides, never inline judgment. Results: `new`, `duplicate`, `related`, `already-filed`, `unchecked`, with reasons. **`already-filed` (#3907):** an open bug a per-issue review gate (`/work` Step 4g, Merge-Back Review Gate) filed when its fix cycle could not resolve the finding — its `review-finding` marker names the same file, a criterion matching this category (via `.claude/metadata/review-criterion-classes.json`, or the criterion id) and a line range overlapping this one — or either side names no line, when file and criterion alone decide; unreadable lines never match. Reported `already filed #N` in Step 9; **not** offered in item 4, **not** filed. **Failed search** (exit 1): report `searchError`; every entry `unchecked`, filed normally — never treated as `new`. Closed issues not searched.
4. `AskUserQuestion`: per finding, per group, or skip — each entry shown as `new`, `duplicate-of #N`, `related-to #N` or `unchecked` with reasons, **before anything is filed or edited**; the user confirms or overrides. A confirmed duplicate widening the matched issue's scope: show the `Files to modify:` paths and ACs to add; add only those confirmed.
5. Write approved entries — `fields` from the finding (description, actual behavior, proposed fix/solution, acceptance criteria) — to `.tmp-code-review-queue-{random}.json` (`05-windows-shell.md`). Confirmed duplicate: `duplicateOf: {issue: N, files?, acceptanceCriteria?}` + `review: {date, baseSha}`; related: `relatedTo: N`. **Enqueue**: `node .claude/scripts/shared/file-issue.js --manifest .code-review-manifest.json --enqueue <that file>`; `rm` both
6. **File the queue** same turn: `node .claude/scripts/shared/file-issue.js --manifest .code-review-manifest.json --gates-skipped "<reason>"` — Step 8 judges neither `verificationGate` nor `phaseFeasibility`, so it passes the override, not `gatesApplied` on its entries (#4587); without either, every entry is refused and left `failed`. `<reason>`: a few words, e.g. `code-review batch: gates not judged`. Files every unfiled entry, rewrites the manifest after each, appends each number to its `source.file`'s `issueRefs`. `duplicateOf` **files no issue**: comments file, line range, severity, diff tag, review date and base SHA on the matched issue; confirmed scope additions edit its body via the body-file flow (`gh pmu view --body-stdout` → `gh pmu edit -F`); marked `updated`, number into `issueRefs`. `relatedTo` files with a `Related to #N` line
7. Report each result (number + priority, `updated #N`, or error). Relay `gatesNotApplied` and the `gatesSkipped` reason once — `verificationGate`/`phaseFeasibility` are judged by `/bug`/`/enhancement`; `/review-issue` a filing to apply them. List each non-empty `gateHints` entry with its issue number, as a heuristic lead, never a gate verdict
Exit 1 = an entry failed: stays `failed`, re-offered by the next Step 2; never re-file a `filed` entry by hand. **A partial failure does not end the review:** reported, left `failed`; Steps 9–10 still run, the record written with only filed numbers in `issues`.
**Skipping every filing is a complete answer:** `issues` is `[]`; severity counts still come from Step 6's tags — the gate reads counts, not filings.
**Info-level findings** (an `info` class, e.g. `refactoring-opportunity`) reported, not offered as issues; their priority is still defined: the class's `priority`, used if the user files one with `/enhancement`.
### Step 8b: Security Finding Label
`--with security`/`--with all` and any security finding ⚠️/❌ → label each issue from security findings:
```bash
gh issue edit $ISSUE --add-label=security-finding
```
All security findings ✅ → do not apply.
### Step 9: Structured Report
Save to `Construction/Code-Reviews/YYYY-MM-DD-report.md` (create dir) **after** issue creation: summary, findings by severity with issue #s, per-file status, aggregate statistics. Each finding: `Issue: #1234`, `Updated: #1234` (confirmed duplicate), `Already filed: #1234` (`already-filed`, #3907) or `No issue` (info). Add an **Issues Created** section and an **Issues Updated** section — issues updated instead of filed (`none` if none).
**`--agents`:** an **Unreviewed files** section lists every `unreviewed` file with its shard's `rejected` reason, and every rejected finding — not read, never reported clean.
**`--diff`:** open with base ref, its SHA and range reviewed (`<baseSha>..HEAD`, + `working tree` when `workingTreeIncluded`); mark `pre-existing` findings.
### Step 10: Manifest Update
1. Write `.code-review-manifest.json`
2. Update `charter.contentHash`
3. Status: no findings→`approved`, findings→`flagged`
4. Record `reviewedAt`, `findingCount`
5. Record `domains` when `--with` active (merge, not replace)
6. Preserve skipped; remove deleted. **`--agents`:** an `unreviewed` file keeps its prior entry, or none — never `approved`/`flagged` by this run
7. **`--diff` only:** write `lastDiffReview`, **replacing** any previous: `baseRef`, `baseSha` (Step 3 `base`), `headSha` (`git rev-parse HEAD`), `reviewedAt` (ISO), `workingTreeIncluded`, `filesReviewed`, `findings.introduced` + `findings.preExisting` (`{high, medium, low, info}` from Step 6 tags), `issues` (Step 8 filed numbers, `[]` if none), `updatedIssues` (issues updated in place of a duplicate, `[]` if none, #3516), `domains` when `--with`, `reviewer` (how Step 6 ran: `subagent:idpf-code-reviewer` | `subagent:general-purpose` | `inline`, #3506), `unreviewed` (`mergeShardResults()` `unreviewed`; `[]` inline). Shape: `lastDiffReview` in the manifest schema; complete and current to this run — the consumer owns the policy.
### Step 10a: Commit Review Output (`--diff` only, #3183)
Commit this run's output so the review leaves a clean tree. § Release Review Gate decides freshness with `reviewRecordFreshness` (`branch-diff.js`): a commit changing only review output (`.code-review-manifest.json`, `Construction/Code-Reviews/**`) keeps the record current; `headSha` stays the reviewed commit.
- **Default branch** (resolved as Step 3) → do not commit; report `Review output not committed: <branch> is the default branch. Commit it from a working branch.` → Step 11.
- **Pathspec only** (`<report>` = Step 9 path):
  ```bash
  git add -- .code-review-manifest.json <report>
  git commit -m "chore: record <YYYY-MM-DD> code review (--diff)" -- .code-review-manifest.json <report>
  ```
  Other staged changes stay staged and are not committed. Never `git add -A` or a bare `git commit`.
- Nothing changed → report `Review output already committed.`, continue.
- A failed commit is reported verbatim and never retried; review stays complete, record and report left in the working tree (gate accepts them only with `workingTreeIncluded` true or an otherwise clean tree).
Step 11 names the outcome (short SHA, or skip/failure reason).
### Step 11: Final Summary
```
Code Review Complete
--------------------
Files reviewed: N
Findings: X (H high, M medium, L low, I info)
Issues created: Y
Issues updated: U
Report: Construction/Code-Reviews/YYYY-MM-DD-report.md
Manifest: .code-review-manifest.json updated
Next: Run --status to see cumulative progress
```
**`--agents`:** add `Reviewers: N, Unreviewed: U` after Files, naming each unreviewed file. **`--diff`:** add `Base: <ref> (<sha>), range <sha>..HEAD[ + working tree]` and `Pre-existing: P` after Findings; `Committed: <sha>` or Step 10a's skip/failure reason after Manifest. **Inline:** omit the `Next:` line; the gate's report follows.
### Step 12: Hand Back
**Standalone:** return to the shell's closing cleanup (prunes and STOPs); nothing pruned here, so the prune runs once.
**Inline:** this is the inline review's closing cleanup; the prune is **part of** it — unconditional, every path incl. an early end:
1. `TaskList` — enumerate all tasks.
2. For every task carrying the subject prefix `code-review:` that this inline review created, `TaskUpdate status=deleted`.
3. Never delete the calling command's tasks or any task created outside this review (`/resolve-review`'s nested re-review follows the same ownership rule).

Then return to § Release Review Gate at its re-check; the review does not stop the calling command.
## Refactor Mode
`/code-review --refactor` (#3797): refactor-only review — Steps 2–12 as amended here, others unchanged. Standalone only; never satisfies § Release Review Gate.
**Separate state.** `.code-review-refactor-manifest.json` (**Read** `.claude/scripts/shared/lib/code-review-refactor-manifest-schema.json`); the run never reads or writes `.code-review-manifest.json`; the two reviews share no state.

| Step | In refactor mode |
|---|---|
| 2 | Load it; absent → empty manifest (schema notes); malformed → warn, `--full`. Unfiled queue: `--list` on it. |
| 2b | Counts from the refactor manifest. |
| 3 | Unchanged; also hold the Step 6b **scan set**: default discovery, excludes honored, no `--scope`/`--diff` narrowing. |
| 4 | Table applies against the refactor manifest: a file whose hash is unchanged since it was refactor-approved is skipped. A standard review's approval never skips a file here. `criteria.contentHash` ≠ current `.claude/metadata/refactor-review-criteria.json` hash → re-queue every file (replaces the charter-change rule). |
| 5 | **Read** `.claude/metadata/refactor-review-criteria.json` (schema `.claude/metadata/refactor-review-criteria-schema.json`); missing/invalid → report, end the review. Step 5's charter-defect criteria are not applied, and Steps 5a, 5b, 5c and 5d do not run: no domain criteria. |
| 6 | Refactor criteria only; `category` = criterion `id`. A bug/security problem noticed on the way → `correctness`/`security` (noticed, never hunted). |
| 8 | Unchanged flow, every `file-issue.js` call with `--manifest .code-review-refactor-manifest.json` (§ Refactor filing). Step 8b does not run. |
| 9 | Report `Construction/Code-Reviews/YYYY-MM-DD-refactor.md` (§ Refactor report). |
| 10 | Refactor manifest only (§ Refactor manifest update). Step 10a does not run. |
| 11 | `Report:` = the `-refactor.md` file, `Manifest:` = `.code-review-refactor-manifest.json`; add `Proposals: P (S sites)` and `Noticed bugs: B` after Findings. |

**Flag combinations — each against the refactor manifest:**

| Flag | With `--refactor` |
|---|---|
| `--full` | Queue every discovered file. |
| `--scope` | Narrows files reviewed; the Step 6b scan set is not narrowed. |
| `--batch` | Bounds files per invocation. |
| `--agents` | Shards Step 6; the parent runs Step 6b. |
| `--status` | Counts over the refactor manifest, then ends the review. |
| `--diff` | Branch's changed files; scan set not narrowed; recorded in `lastDiffRun`. |

`--with`/`--suggest` never reach here: the shell's Step 1 rejects them beside `--refactor`.
### Step 6b: All-Files Scan Per Candidate
After Step 6, `wideScanCandidates(findings, criteria)` (`.claude/scripts/shared/lib/code-review-shards.js`) → findings whose criterion is `wideScan`. For each, search every discovered file in the scan set (excludes honored) for other sites of the same pattern: Grep, read each hit to confirm. Record each site `{ path, startLine, endLine }` on the candidate's `sites`, including sites in files not reviewed this run — already refactor-approved files among them. Those files are not re-reviewed and their manifest entries are not created or changed. Candidates in different files that are one pattern merge into one proposal.
**Under `--agents N`:** each request is `buildShardRequest({ ..., refactor: true })` — refactor criteria in place of the Step 5 criteria, no domain questions, candidates in its shard only. After `mergeShardResults()` the parent runs the all-files scan over the merged findings, since a reviewer never reads outside its shard.
### Refactor filing
Step 8 as written, every call `file-issue.js --manifest .code-review-refactor-manifest.json` (`--check-duplicates`, `--enqueue`, filing, `--list`), so numbers land in the refactor manifest's `issueRefs`. A refactor proposal files as an `enhancement`, whatever class it matches, and its `Files to modify:` lists every site Step 6b found. A noticed correctness or security problem is offered alongside the proposals, typed by its Step 6 class as Step 8 says. Nothing is filed unless the user chooses it; skipping every entry is a complete answer.
### Refactor report
`Construction/Code-Reviews/YYYY-MM-DD-refactor.md`: Step 9's sections, plus each proposal with criterion, sites (marking those in files not reviewed this run) and issue number, and a **Noticed bugs** section.
### Refactor manifest update
Step 10 items 1–6 apply to `.code-review-refactor-manifest.json`, `criteria.contentHash` replacing `charter.contentHash`, no `domains`; entries change only for files reviewed this run. A refactor run never writes or changes `lastDiffReview` — it does not open `.code-review-manifest.json` — because a refactor-only pass is not the full review the Release Review Gate requires. `--refactor --diff` → write the refactor manifest's own `lastDiffRun` (fields per the schema), replacing any previous. Step 10a does not run: manifest and report are left for the user to commit.
## Release Review Gate
Branch Diff Review Gate of `/prepare-release` and `/prepare-beta` (each Step 2.1), stated once so they cannot drift (#3230). Each keeps its heading, `--skip-review` handling, a pointer here and its unreadable-file STOP, passing `<command>` = `prepare-release` or `prepare-beta` (named by every STOP message below).
Refuses a release or beta whose branch carries an unreviewed change or an introduced high-severity finding. Runs in Phase 2, before Phase 3 edits any version file or CHANGELOG and before any tag.
**The record.** Reads `lastDiffReview` from `.code-review-manifest.json` (fields per Step 10 item 7; absent `updatedIssues` = none). Format unchanged by #3230 (older records read alike, accepted when fresh). Missing `headSha`, `findings.introduced` or `findings.preExisting` → treated as missing: `reviewRecordFreshness` checks only `headSha`, so the gate checks the count objects itself — never passes on a partial record. Partial check plus `reviewer`/`unreviewed` reading: `gateRecordCheck(record)` (`branch-diff.js`, #3506) — no `reviewer` is not partial, reads `inline`; no `unreviewed` reads empty.
**Freshness rule — decided by `reviewRecordFreshness({ cwd, record })` from `.claude/scripts/shared/lib/branch-diff.js` (#3183); never re-derive it.** Current when `headSha` = `git rev-parse HEAD`, or every commit since `headSha` changes only review output (`.code-review-manifest.json`, `Construction/Code-Reviews/**` — so Step 10a does not stale it); **and** no uncommitted change outside review output, or `workingTreeIncluded` is `true`. Otherwise stale; the helper's `reason` and `offending` paths say why. Reviewed uncommitted source goes stale once committed — deliberate: paths, not content.
**Why inline, with no `Skill` call.** Skill does not return, so the gate would never reach its re-check (why #3115's gate could only STOP). It executes § `/code-review` — Workflow of this file in the same turn and continues.
**First, resolve base + changed-file set** with `changedFilesSinceBase({ cwd })` from `.claude/scripts/shared/lib/branch-diff.js` (it calls `resolveBranchBase`): nearest merge-base with the default branch (release or beta feature branch alike). Decides empty diff and unresolvable base without a record and fixes the inline review's base, so the two cannot disagree on the branch.
**Severity policy (unchanged).** Counts are of the findings' class `severity` from Step 6 (#4342). `findings.introduced.high` > 0 blocks; `findings.introduced.medium` > 0 with `high` at 0 asks; `low`/`info` reported, never stop; `findings.preExisting` never blocks at any severity (inherited debt).
**Outcomes, in order:**
- `--skip-review` — handled by the calling command before this section is read (reports the skip, continues; nothing below runs). Checked first: with `--dry-run` only the skip is reported — no inline review is described or run.
- `resolveBranchBase` cannot resolve a base ref, or not a git repository → **STOP** with the helper's `error`, before any inline review is offered — a gate that examines nothing must not pass.
- `changedFilesSinceBase` returns an empty set → report `No files changed on this branch relative to <ref> (<sha>); review gate passed vacuously.` and continue; never offer the inline review (legitimate; naming the base makes it checkable).
- `--dry-run` → read the record, run `reviewRecordFreshness` (read-only), report: fresh → would apply the severity policy; missing/stale → would run the inline review over `<baseSha>..HEAD` (file count below) and re-check. Runs no review, files, writes or stops nothing.
- Fresh record → no inline review (an earlier `/code-review --diff` is not paid twice); apply the severity policy, record source `already fresh`.
- `gateRecordCheck` `stop` (non-empty `unreviewed` — unread shard files freshness cannot see) → **STOP** with its `stopMessage`, naming the files, before the severity policy. A fresh `inline` record is reported, never refused.
- No usable record, or a stale one → report `Branch diff review missing or stale (record headSha <sha|none>, HEAD <sha>).` with the helper's `reason` and any `offending` paths. Then compute, read-only, the set the review would read (Step 3 discovery + excludes ∩ changed files; tests excluded, deleted dropped):
  - No reviewable source file in it → report `No reviewable source files changed on this branch relative to <ref> (<sha>); review gate passed vacuously.` and continue (tests- or docs-only branch); offer nothing.
  - Otherwise offer via `AskUserQuestion` (shape: `{frameworkPath}/Reference/AskUserQuestion-Shape.md`, #3233): base, file count and reviewable line count table first; options `Run the diff review now (recommended)`, `Stop; I'll run /code-review --diff myself`; question `Run the branch diff review now (<N> files)?`; descriptions: the first runs `/code-review --agents N --diff <ref>` in this turn, then re-checks; the second STOPs (below). `shardReport(set, N)` (`code-review-shards.js`, files as `{ path, lines }`, N = the gate's agents default below): any shard over 5,000 reviewable lines a larger N bounds (`agents` > N) → report its `message` and recommend stop instead, naming `/code-review --diff <ref> --agents N`, N = `agents`, not ⌈lines ÷ 5,000⌉ (that bounds only the average) (a per-shard cap, not an average: a directory group over 5,000 is split; a single file over 5,000 is the only unbounded shard — reported, never a reason to raise N; lines = whole-file lengths of queued files) — a shard reviewer costs ~24 tokens per reviewable line and one well past the measured size risks compaction; lines, not files, set it (5,000 = measured shard size).
  - **Accept** → execute § `/code-review` — Workflow, Steps 2–12, in this turn with `--agents N --diff <ref>` (`<ref>` = the gate's resolved base; N = the `/work` agents default when it cannot size the machine (`DEFAULT_MAX_AGENTS` in `.claude/scripts/shared/lib/concurrency-plan.js`, 3)) — no `Skill` call, no other flag. **The gate always splits:** Step 6 never runs in the release session — the second look does not come from the context that made the change. It runs its Step 8 (filing, one `AskUserQuestion`), Step 10 (`lastDiffReview`), Step 10a (commit); Step 12 prunes only its `code-review:` tasks and hands back here.
  - **Author-free briefs:** shard requests from `buildGateShardRequests()` (`code-review-shards.js`), never hand-composed; before spawning, the Partition step's `shardReport()` on the same files and N reports every shard over 5,000 lines and the `--agents` value bounding it — facts only: base ref and SHA, file list, changed ranges, `CHARTER.md` path, Step 5 criteria, Step 5c domain questions, skill paths, absolute `frameworkPath`, specialist path and domains; no commit messages, issue bodies, CHANGELOG text or summary of the branch.
  - Discovery (Step 3), the manifest filter (Step 4), Step 8 filing, the report (Steps 9, 11), the `lastDiffReview` write (Step 10), the Step 10a commit and the gate's re-check stay in the release session; only Step 6 moves into the shards.
  - A missing `idpf-code-reviewer` falls back to `general-purpose` with the same brief, reported once per run (`subagent-fallback.js`): independence still holds (fresh context outside the release session); the read-only tool pool and the cost saving do not.
  - **Decline** → **STOP**: `Run /code-review --diff, then re-run /<command>.`
  - **After the inline run** → re-read `.code-review-manifest.json` from disk, re-apply the partial-record check and `reviewRecordFreshness`. Still missing/stale → **STOP** with `Branch diff review still stale after the inline run (<reason>). Run /code-review --diff, then re-run /<command>.` — never loop or retry. Fresh → severity policy, record source `inline run this invocation`.
- `findings.introduced.high` > 0 → **STOP**, naming filed `issues`, updated `updatedIssues` and introduced counts; `findings.preExisting` counts reported alongside, never block.
- `findings.introduced.medium` > 0 and `findings.introduced.high` = 0 → **ASK USER** via `AskUserQuestion`: continue, or stop to address them. Findings table (issue, file, title) first; options `Continue`, `Stop to address them`; question `<M> introduced medium findings: continue the release?`; descriptions: *Continue* → proceed, findings filed; *Stop to address them* → STOP before any version file is edited.
- Only `low`/`info` counts in `findings.introduced`, or none → report the counts and continue.

**Gate report** — every outcome evaluating a record reports from the record itself:
```
Review gate: base <ref> (<baseSha>), range <baseSha>..HEAD[ + working tree]
  Record: inline run this invocation | already fresh (reviewed <reviewedAt>) · reviewer: <reviewer>   (formatRecordLine)
  Introduced: H high, M medium, L low, I info · Pre-existing: H high, M medium, L low, I info
  Issues filed: #N, #N | none
  Issues updated: #N, #N | none
```
**During an inline run:**
- Step 8 approvals are filed via `file-issue.js` same turn; numbers go to `lastDiffReview.issues` and the gate report; updated duplicates go to `lastDiffReview.updatedIssues`, own line. Skipping all filings files nothing; counts still drive the policy. A partial failure is reported, entries left `failed`; the record is still written and evaluated.
- Uncommitted source changes → Step 3 reviews the working tree too; record carries `workingTreeIncluded: true`, fresh on re-check.
- Failed Step 10a commit → reported verbatim, no retry; record accepted only if `workingTreeIncluded` is `true` or the tree is otherwise clean (`reviewRecordFreshness` enforces it) — else **STOP** as stale.
- Step 10a commits on the checked-out branch: `/prepare-release` creates its release branch from `main` at Pre-Checks (before Phase 2), so never `main`; `/prepare-beta` refuses `main` at its Pre-Check, so there no inline review runs and nothing is committed.
- Step 10a's commit touches only review output (non-staling), so the gate never stales its own record; a `/prepare-beta` review followed by `/prepare-release` on the same branch with only review-output commits since reuses it — no second review.
- After compaction: resume from the first incomplete `code-review:` task (§ Execution Instructions), then the re-check above.
