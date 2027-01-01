---
version: "v0.134.0"
allowed-tools: Bash, Read, Write, AskUserQuestion
description: Sweep the design decisions, tech debt, code reviews and test plans under Construction/, using the IDPF framework.
argument-hint: "[--design-decisions] [--tech-debt] [--code-reviews] [--test-plans] [--all] [--count N|all] [--dry-run] [--create-issues] [--help]"
copyright: "Rubrical Works (c) 2026"
---
<!-- MANAGED -->
# /sweep
Consolidates artifacts in `Construction/` `Design-Decisions/`, `Tech-Debt/`, `Code-Reviews/`, `Test-Plans/`; no other `Construction/` directory is ever swept.
## Arguments
| Argument | Description |
|----------|-------------|
| `--design-decisions` `--tech-debt` `--code-reviews` `--test-plans` | Sweep that category; one or `--all` required, several sweep each |
| `--all` | All four; not with a category flag |
| `--count N\|all` | Budget per category: positive integer or `all`; with `--create-issues` also caps the filing preview |
| `--dry-run` | Preview: nothing moved, written or filed |
| `--create-issues` | With `--tech-debt` or `--code-reviews` alone: file outstanding items as issues after your approval |
| `--help` | Open this command's docs page; takes precedence |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js sweep`, report its output, and STOP.
## Execution Instructions
`/sweep` creates no task list.
### Step 1: Check the arguments
Run first, even with no argument; read and write nothing until accepted. Single-quote each argument separately. An argument holding a `'` is never put in the command: report it as unknown and **STOP**.
```bash
node .claude/scripts/shared/lib/construction-sweep-args.js '<argument>' '<argument>'
```
- `help: true` → relay `message`, run `run`, **STOP**.
- `ok: false` → report every `errors` entry verbatim, **STOP**.
- `ok: true` → sweep `categories`.
### Step 2: Sweep each category
Each source becomes a period-file entry in `Construction/<Directory>/Swept/`, then moves to `Swept/Archive/`; later runs re-judge live entries (`Active` / `In-Force`).
**Budget** per category per run: 10, or `--count` (`all` removes the cap). Unswept sources take it first; the rest goes to live entries, oldest `**Swept:**` first, equal dates by ID. Terminal entries (`Resolved`, `OBE`, `Superseded`, `Retired`) are never re-judged.
`errors` instead of `categories` from a command below → report verbatim, **STOP**.
**2a. Plan the run**, naming all `categories`; add `--count <count>` when `count` is not `null`, `--dry-run` when `dryRun` is `true`:
```bash
node .claude/scripts/shared/lib/construction-sweep.js open [--count <count>] [--dry-run] <category> <category>
```
- `halted` category: report `error` verbatim with its remedy (the user's to do); judge nothing in it; others continue. Never edit a period file, Source Manifest or `Swept/Archive/` to clear it.
- `nothingToSweep: true`: report nothing to sweep.
- `archived`: sources whose interrupted move the run finished (under `--dry-run`, would finish).
- `sources`: files to ingest; later additions wait for the next run.
- `rejudge`: live entries to judge again.
- `warning`: uncommitted files left in place, absent from `sources`; report it.

Judge only what the plan names.
**2b. Judge each source and entry** against the current repository (read `Construction/<Directory>/<source>`, a `rejudge` entry's file is named below, then what it names), not its own claims.
- Each `Tech-Debt/` source is judged `Active` (debt still present), `Resolved` (paid off) or `OBE` (overtaken by events: concern gone or moot).
- Each `Design-Decisions/` source is judged `In-Force` (still followed), `Superseded` (a later decision replaced it) or `Retired` (no longer applies, nothing replaced it).
- Each `Code-Reviews/` finding is judged against current repository state: `Active` (still there), `Resolved` (fixed) or `OBE` (its code removed or rewritten); no other value is accepted.
- Each `Test-Plans/` source is `Active`, `Resolved` or `OBE`, by the lookup below.

One object per source (`Code-Reviews/` excepted):
| Field | Value |
|-------|-------|
| `summary` | One line |
| `disposition` | Its category's values above |
| `supersededBy` | `Superseded` only, required: later decision's file stem (no `.md`) in `Design-Decisions/` or its `Swept/Archive/` (may be unswept). Not dated earlier; same-day decisions never supersede each other |
| `origin` | Where the item came from, e.g. the issue it was written under, or empty |
| `tracking` | `#N` of an issue filed to resolve the item, or empty; never the origin issue (origin alone stays untracked) |
| `reason` | Optional: why judged so |

**A closed tracking issue is evidence, not a disposition:** check it (`gh issue view <N> --json state`) and judge against the repository; debt still present stays `Active`, the closed issue in `reason`.
**A source that lacks its template's first section** (a `Tech-Debt/` file with no `## Description` heading, a `Design-Decisions/` file with no `## Decision` heading) is judged like any other and never left out; the helper records the missing heading as its reason. One that cannot be judged is given with `summary` and no `disposition`, and stays `Active` / `In-Force`.
**`Code-Reviews/`: the helper lists the findings**, one call per source; judge those:
```bash
node .claude/scripts/shared/lib/construction-sweep.js findings '<source>'
```
- Give a list instead: one object per listed finding, with `finding` number and `disposition`. One left out, or an unknown number, halts the category.
- The helper keeps what it read (file and lines, criterion, severity, class, issue). Give `summary` only to replace it, `reason` only to add; no other field is taken.
- One that cannot be judged has no `disposition`; it stays `Active`.
- A `Resolution` field (work-review log) is evidence to check against the repository, never itself the disposition.
- An entry naming unparsed lines or an unreadable file is judged by reading them.
- A report with no findings lists one `Resolved` entry, `no findings`: give `[{ "finding": 1 }]`.

**A `Test-Plans/` source or entry is looked up by the helper, not judged by reading it.** One call names every test plan in `sources` and each test-plan entry's source in `rejudge`, each single-quoted; a name holding a `'` is left out and reported:
```bash
node .claude/scripts/shared/lib/construction-sweep.js lookup '<source>' '<source>'
```
Each of its `plans` holds one of:
- `disposition`: the plan's. Release plan, by release tags: tagged `Resolved`, current untagged `Active`, passed `OBE`; a beta tag is no release. Feature plan, by referenced `#N`: any open `Active`, all completed `Resolved`, none open and any not planned or duplicate `OBE`. At `ingest` give `summary` and no `disposition`; at re-judging give the looked-up one. The helper looks it up again and applies it over any other.
- `judge: true`: the plan has no usable reference. Judge it `Active`, `Resolved` or `OBE`, giving `disposition` and `reason` (one without the other is refused). An unchanged re-judged disposition keeps the recorded `reason`.
- `notJudged`: tags or `gh` unreadable. Leave it out of the judged file and the re-judge file (neither written nor archived) and report it with its reason.

An omitted source stays put.
Judge each `rejudge` entry the same way, one disposition of its category. Its file: `Construction/<Directory>/Swept/Archive/<source>`, but for one still in the category directory (`archived` names it under `--dry-run`, or left as uncommitted, which `warning` names), `Construction/<Directory>/<source>`; a code-review entry is the finding its `id` numbers.
**Under `--dry-run`, stop here.** Report per category judged sources and entries, each `notJudged` plan with its reason, `archived`, `halted` errors verbatim, any `warning` and both 2e remainders; write no file, run neither `ingest` nor `rejudge`; with `createIssues`, show the preview of Step 3 (run with `--dry-run`), saying a source not yet swept is not in it; and **STOP**.
**2c. Ingest.** Write the judged sources to root `.tmp-sweep-<suffix>.json`, suffix from `node -e "console.log(require('crypto').randomBytes(4).toString('hex'))"`:
```json
{ "tech-debt": { "<source>": { "summary": "...", "disposition": "Active" } } }
```
```bash
node .claude/scripts/shared/lib/construction-sweep.js ingest .tmp-sweep-<suffix>.json
```
Delete that file.
**2d. Re-judge.** Write each `rejudge` disposition, changed or not (it stamps the run date as `**Swept:**`), to a new `.tmp-sweep-<suffix>.json`; omit halted categories.
```json
{ "tech-debt": { "<entry ID>": "Active" } }
```
A `Superseded` entry is given as `{ "disposition": "Superseded", "supersededBy": "<file stem>" }`. One with a reason to record, e.g. a closed tracking issue, as `{ "disposition": "Active", "reason": "#N is closed; <what is still there>" }`: it replaces the held reason, so keep what still applies.
```bash
node .claude/scripts/shared/lib/construction-sweep.js rejudge .tmp-sweep-<suffix>.json
```
Delete that file.
**2e. Report** per category:
- `ingested`, `archived`, `left`, `unmatched`, `rejudged`, each `halted` category's `error` verbatim, and any `warning`.
- Each `notJudged` test plan with its reason, whether the lookup, `ingest` or `rejudge` named it.
- The ingest remainder (`ingestRemainder`) and re-judge remainder (`rejudgeRemainder`) as separate numbers, never summed. After a run that wrote, add planned work not done: a source neither `ingested` nor `archived`, an entry not `rejudged`.

Never sweep, move or edit a `Construction/` file yourself (the helper does); an `error`'s remedy is the user's.
### Step 3: STOP Boundary — No Issue Is Filed Without Approval
Without `createIssues` the run ends at 2e. With it, preview the category's live entries that no issue tracks and none was declined for, adding `--count <count>` when `count` is not `null` and `--dry-run` when `dryRun` is `true`:
```bash
node .claude/scripts/shared/lib/construction-sweep-issues.js preview [--count <count>] [--dry-run] <category>
```
- A result with no `candidates`: report every `errors` entry verbatim and **STOP**.
- Show `preview` as is; report `remainder`.
- Report `stamped`, `wouldStamp`, `unnumbered` (the user stamps those), every `errors` entry and any `warning`; one saying nothing can be filed: **STOP** after the preview.
- No candidates: say there is nothing to file, **STOP**.
- `possible repeat`: say it; never merge or drop a row for it.
- Under `--dry-run`: **STOP**.

**STOP.** Before any issue is filed, show every previewed candidate and wait for batch approval; without it, file nothing. The user may edit a type (`bug`/`enhancement`) or title or drop a row, and sets each `(choose)` type. Approval covers this batch only. On cancel, file nothing and decline nothing: run no Step 4 command.
### Step 4: File the approved rows (`--create-issues`)
File only rows approved at **Step 3**. Write the approval to root `.tmp-sweep-<suffix>.json`, suffix as at 2c:
```json
{ "category": "tech-debt",
  "rows": [ { "id": "<entry ID>", "type": "bug", "title": "...", "class": "<rubric class id>",
    "acceptanceCriteria": ["..."], "gatesApplied": ["verificationGate", "phaseFeasibility"] } ],
  "dropped": ["<entry ID>"] }
```
- `rows`: the approved rows; `type` and `title` only where the user set or changed them.
- `class`: only for a `bug` row whose entry records none; judge it against `.claude/metadata/priority-rubric.json`, omit when none matches. Never give a priority.
- `acceptanceCriteria`: write them, apply both gates of `.claude/metadata/ac-feasibility-prompts.json` as `/enhancement` does, declare both in `gatesApplied`.
- `dropped`: only rows the user explicitly dropped (stamped `declined <date>`, never proposed again).
```bash
node .claude/scripts/shared/lib/construction-sweep-issues.js queue .tmp-sweep-<suffix>.json
```
Delete that file.
- No `batch` in the result: report every `errors` entry verbatim; nothing was queued or declined. Then write the approval anew, correcting what they name within what the user approved, and run `queue` again.
- Else report `declined`, `skipped` (handled by an earlier run) and any `errors`, and keep `batch`. When `queued` is empty, **STOP**: nothing to file.

For each `duplicate` or `related` `queued` entry show `match` and `reasons` and ask the user whether it is a duplicate; an `already-filed` one is, without asking. Report a `searchError` (rows `unchecked`, still filed). Write any duplicates to a new `.tmp-sweep-<suffix>.json`:
```json
{ "<entry ID>": 123 }
```
Then file, naming that file only when there are duplicates:
```bash
node .claude/scripts/shared/lib/construction-sweep-issues.js file <batch> [.tmp-sweep-<suffix>.json]
```
- Report `filed` (number, URL, any `warning`), `duplicates`, `failed`, `stamped` and every `errors` entry.
- A `failed` row, or an interrupted run, stays queued: run the same `file` command again, with the same duplicates file when there was one. A later `/sweep --create-issues` run stamps what was filed and proposes the rest anew.
- Delete the duplicates file only once no row is left to retry.
- `.sweep-manifest.json` (root) is the filing queue and resume record: never edit it.

**End of /sweep Command**
