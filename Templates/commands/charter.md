---
version: "v0.125.0"
description: View, create, or manage this project's charter, using the IDPF framework.
argument-hint: "[--update | --refresh [--dry-run] | --testing [--dry-run | --check] | --sweep-e2e on|off [--sweep-scope all|touched] [--dry-run] | --sweep-scope all|touched [--dry-run] | --ac-scope paired|default [--dry-run] | --register-proj | --deregister-proj <owner/name> | --list-proj] [--help]"
copyright: "Rubrical Works (c) 2026"
---
<!-- MANAGED -->
# /charter
Context-aware charter command. Shows summary if exists, starts creation if missing.
## Arguments
| Argument | Description |
|----------|-------------|
| *(none)* | Show the charter summary, or start creation when there is no charter |
| `--update` | Update specific charter sections through the section menu |
| `--refresh` | Re-extract from code, merge with the existing charter, show derived Key Entities counts, run the legacy-shape repair, bring it back to summary shape. Takes `--dry-run` |
| `--testing` | Harness selection per language and role. Takes `--dry-run` or `--check` |
| `--dry-run` | Report what would change, write nothing. Applies to `--refresh`, `--testing`, `--sweep-e2e`, `--sweep-scope`, `--ac-scope` |
| `--check` | With `--testing`: non-interactive CI audit of the testing declaration, ending `clean` or `drift` |
| `--sweep-e2e on\|off` | Set whether every gate `e2e` suite joins the `/work` Step 4f sweep, without re-running selection |
| `--sweep-scope all\|touched` | Set whether the `/work` Step 4f sweep runs every gate suite or only those whose files changed, without re-running selection |
| `--ac-scope paired\|default` | Set whether `/work`'s per-AC run uses the built-in paired selector on every pairing-capable suite, without re-running selection |
| `--register-proj` | Register a companion repository or board. Runs only the companion step |
| `--deregister-proj <owner/name>` | Remove a companion registration; asks for `<owner/name>` when omitted. Runs only the companion step |
| `--list-proj` | List registered companions with capability flags. Runs only the companion step |
| `--help` | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js charter`, report its output, and STOP.
**Combinations — stated here once; every other section defers to this list (#3651).** `/charter` has no argument parser: a combination this list leaves unstated is undefined behavior.
- **`--update`, `--refresh` and `--testing` are mutually exclusive.** Two of them together are rejected with a message naming the three valid forms — `/charter --update`, `/charter --refresh`, `/charter --testing` — and nothing runs.
- **`--dry-run` applies to `--refresh`, to `--testing` and to either sweep setter**, and to `--ac-scope`, and is rejected anywhere else with a message naming those forms: `/charter --refresh --dry-run`, `/charter --testing --dry-run`, `/charter --sweep-e2e on|off --dry-run`, `/charter --sweep-scope all|touched --dry-run`, `/charter --ac-scope paired|default --dry-run`.
- **`--sweep-e2e` and `--sweep-scope` may be given together**, and both are applied; **neither combines with `--check`**.
- **Standalone forms and their aliases.** `/charter --testing --check` runs the CI audit; `--testing --dry-run --check` is an accepted alias. `/charter --sweep-e2e on|off` and `/charter --sweep-scope all|touched` stand without `--testing`, and neither runs harness selection; the `--testing`-prefixed forms are accepted aliases. `/charter --register-proj`, `/charter --deregister-proj <owner/name>` and `/charter --list-proj` run only the companion step (`/charter --update` Step 5), never the `--update` section menu; the `--update`-prefixed forms are accepted aliases and behave identically. `--deregister-proj` takes its value on the command line and asks for `<owner/name>` when it is omitted.
- **`/charter --ac-scope paired|default` stands alone**: runs no harness selection, combines with no flag but `--dry-run`.
- **Any other token is an unrecognized argument** and is reported as one — a bare `update` or `refresh` included.
## Usage
| Command | Description |
|---------|-------------|
| `/charter` | Show charter summary (if exists) or start creation (if missing) |
| `/charter --update` | Update specific charter sections through the section menu |
| `/charter --refresh` | Re-extract, merge, show derived counts, repair a legacy shape, reshape |
| `/charter --refresh --dry-run` | Every `--refresh` analysis step, shape step included; write nothing |
| `/charter --testing` | Harness selection per language and role, writing `testing.suites[]` |
| `/charter --testing --dry-run` | Run selection to completion, write nothing |
| `/charter --testing --check` | Non-interactive CI audit; `--testing --dry-run --check` is an alias |
| `/charter --sweep-e2e on` · `--sweep-e2e off` | Whether every `e2e` suite joins the `/work` Step 4f sweep |
| `/charter --sweep-scope all` · `--sweep-scope touched` | Whether the Step 4f sweep runs every gate suite or only changed ones |
| `/charter --ac-scope paired` · `--ac-scope default` | Whether `/work`'s per-AC run uses the built-in paired selector |
| `/charter --register-proj` | Register a companion repository or board |
| `/charter --deregister-proj <owner/name>` | Remove a companion registration; asks when omitted |
| `/charter --list-proj` | List registered companions with capability flags |
## Execution Instructions
**REQUIRED:** Before executing:
1. **Create Task List:** Parse workflow steps, use `TaskCreate` to create tasks
2. **Track Progress:** Mark tasks `in_progress` → `completed` as you work
3. **Post-Compaction:** If resuming, re-read this spec and call `TaskList` to resume from first incomplete task
## framework-config.json Writes — Use the Helper
**ALL** `framework-config.json` writes in every mode MUST go through `framework-config.js` — `deploymentTarget`, `projectSkills`, `reviewMode`, `activeDomains`, `verificationCommands`, any field. Raw `fs.writeFileSync` is forbidden; the helper validates against `.claude/metadata/framework-config.schema.json` (ajv draft-07) before every write.
```javascript
const fwconfig = require('./.claude/scripts/shared/lib/framework-config.js');
const config = fwconfig.read(process.cwd());
config.deploymentTarget = 'vercel';
config.projectSkills = [...new Set([...(config.projectSkills || []), ...newSkills])].sort();
fwconfig.write(process.cwd(), config); // throws on validation failure
```
If `fwconfig.write` throws, surface the validation error and stop — never retry with raw file I/O.
## Project `.npmrc` Offer (#3016)
**Trigger:** JavaScript or TypeScript stack — a `testing.suites[]` entry for either, or `package.json` on disk — and no root `.npmrc`. **Offer** to copy `{frameworkPath}/Templates/project/.npmrc` (the `min-release-age` cooldown and `ignore-scripts` block adopted in #2481). Write **only on acceptance**; on decline change nothing and do not re-ask this run. An existing `.npmrc` is **never overwritten** — report it, name the two keys for a manual merge. Rule 06: offer, never force. This is the only path a project gets the file (Praxis Hub Manager does not write it; it is a project file). The startup hook's Supply Chain row (#3313) points older projects here via `/charter --refresh`.
## Retired File Removal (#3420)
**Every mode, first:** delete a retired root `domain-entities.json`. Mandatory, no prompt.
```javascript
const { removeRetiredEntitiesFile } = require('.claude/scripts/shared/charter-entities.js');
const { removed, path } = removeRetiredEntitiesFile(process.cwd());
```
`removed: true` → report `Retired file removed: domain-entities.json — commit the deletion` (an unstaged change; under `--refresh` Step 7 lists it). `removed: false` → say nothing. Nothing reads the file; a link is removed itself, never followed.
## Template Detection
**One rule, not a pattern to restate (#2893):** `.claude/scripts/shared/lib/charter-template.js`, shared with the startup hook and `Reference/Charter-Enforcement.md`. Never copy its pattern here.
```bash
node .claude/scripts/shared/lib/charter-template.js CHARTER.md
```
Prints `{"exists": bool, "template": bool, "placeholders": [...]}`. Report the `placeholders` when routing to Step 3.
| Scenario | Handling |
|----------|----------|
| ANY placeholder present (`{Capitalized Words}`, `{lowercase-kebab}`, `{{UPPER_SNAKE}}`, or `TODO: Fill in`) | Treat as template |
| Braces only inside fenced blocks or inline code (JSON examples, `{frameworkPath}`) | Not a placeholder — ignored |
| Empty sections, no placeholders | Treat as complete |
## Workflow
### /charter (No Arguments)
**Step 1: Check for charter**
```bash
test -f CHARTER.md
```
**Step 2: If exists, check for template placeholders** via **Template Detection**:
```bash
node .claude/scripts/shared/lib/charter-template.js CHARTER.md
```
**TEMPLATE (`template: true`):** → Step 3 (Extraction/Inception)
**COMPLETE (`template: false`):**
1. Display `CHARTER.md` as written.
2. Follow with the Key Entities counts, derived now (#3644):
```javascript
const { extractEntities, deriveEntityCounts, formatCountsBlock } = require('.claude/scripts/shared/charter-entities.js');
const block = formatCountsBlock(deriveEntityCounts(extractEntities(fs.readFileSync('CHARTER.md', 'utf8'))));
```
   Show `block` — headed `Key Entities — counts (derived now, not stored)`, one line per row. A missing path is shown as not counted with its reason, never zero. **Nothing writes the block to a file**: the charter stores no count.
3. Mention: "Run `/charter --update` to modify, `/charter --refresh` to bring it up to date"
**Step 3: If no charter OR template detected** — **charter is mandatory**; proceed automatically: existing code → extraction mode; empty → inception mode; create directly (no skip option).
### Extraction Mode (Existing Projects)
**Step 1:** Verify `.claude/skills/codebase-analysis/SKILL.md` exists, then load it.
**If skill missing:** `codebase-analysis skill not installed. Install via Praxis Hub Manager or ask user to install.` -> **STOP**
**Step 2:** Analyze codebase (tech stack, architecture, test parsing, NFR detection)
**Step 3:** Present findings, ask user to confirm/adjust
**Step 4:** Generate CHARTER.md and the `Project/` documents from confirmed findings
**Step 4a:** Offer the project `.npmrc` per **Project `.npmrc` Offer** (#3016) — the manifest is on disk, so the trigger is observed.
**Step 3a — Companion pre-fill:** propose candidates from disk, not open-ended: `git remote -v`, then `.gh-pmu.json` `repositories[]`. The CHARTER.md Companion Repositories table is the source of truth for what is registered. Confirm candidates with `searchable` and `fileIssues` defaulting to false, ask each one's **direction** (see **Companion Projects**), register through `registerCompanion`. 
**Artifact voice — extraction:** artifacts are **observations**. A claim that a technology was detected, or found via a named manifest, is permitted *because a file was read* and must be traceable to it.
**Step 2a — Verification commands from the manifest script block.** Read script declarations directly here:
| Source | What to read |
|---|---|
| `package.json` | the `scripts` object — test, lint, build, typecheck entries |
| `Makefile` | target names and their recipe lines |
| `pyproject.toml` | `[tool.poetry.scripts]`, `[project.scripts]`, and tox/pytest config |
| CI workflow (`.github/workflows/*.yml`) | the run steps of the test job — usually the most complete set, because CI has to name every command |
**Propose each candidate with its provenance** (the file read) and carry it into harness selection as the pre-filled `full` command for the matching role. **Nothing here writes `verificationCommands` (#2850):** selection's per-suite `full` replaces that key and is the only command writer. Nothing confirmed → propose nothing; selection asks.
**Step 2b — A detected e2e harness routes through Tooling Verification (#2859).** When detection proposes an e2e harness (spec files `*.spec.ts`, `*.cy.js`, `tests/e2e/**`, or the dependency manifest), confirmation is **followed by** **Tooling Verification and Guided Install**, as an Inception selection is. Confirming selects a harness; it does not verify one.
**Spec files are NOT evidence of installed tooling** — a manifest entry shows *intent*, not that the harness *runs* (`@playwright/test` with no browsers). Treating either as proof records a `gate` suite that fails the first `/work` Step 4f.
**Show the detection evidence beside the confirmation prompt** (Harness Selection **pre-selection evidence rule**): matching globs and manifest entries, quoted as read.
**Same disposition set:** verified → `gate`; missing → guided install; failed or declined install → `manual-only` with `note: install pending`, re-checked by `/charter --refresh`.
**Read the manifests here, not in `codebase-analysis`** — `/fw-import-skills` replaces that imported skill wholesale (#2556 reasoning).
### Inception Mode (New Projects)
**Artifact voice — inception (#2591):** no code exists, so **no artifact generated here may assert a detection.** `CHARTER.md` and every `Project/` document are **declarations of intent**, sourced from the answers, never a filesystem read.
- **The `## Tech Stack` table is written in intent voice from the Q3 answer** (#3650 retired the separate Tech-Stack document). No "detected", "found", or "via `<file>`", and no technology, framework or version the answers did not supply.
- **Technology names only — never a version** (#3643): "Electron", not "Electron 41"; "GitHub Actions", not "GitHub Actions (5 workflows)". Not even as `TBD`: versions live in their manifest (`package.json`, `go.mod`, …).
- **`TBD` is required for any stack detail no answer supplied** — package manager, runtime, build tool. Distinct from Generation Process's skipped-question rule: this covers detail **unobservable** at inception. Expanding one short Q3 answer into a detailed table is fabrication.
- **Restated inline on purpose:** inception loads no skill carrying the anti-fabrication constraint.
#### Essential Questions (Always Asked)
| # | Question | Maps To |
|---|----------|---------|
| 1 | What are you building? (1-2 sentences) | CHARTER.md Vision |
| 2 | What problem does it solve? | CHARTER.md Problem Statement |
| 3 | What technology/language? | CHARTER.md Tech Stack |
| 4 | What's in scope for v1? (3-5 items) | CHARTER.md In Scope |
**Note:** harness selection (below) replaces the retired Q5/Q5b and is asked for every code project.
#### Harness Selection (replaces Q5 and Q5b — #2850)
**Q5 and Q5b are RETIRED:** Q5 asked a framework *name*, Q5b the *command* — two answers to one question, and nothing executes a name. Selection collects command and role together, once.
**`/charter` no longer writes `verificationCommands` in any mode** (Inception, Extraction, refresh). An **existing** key is **left in place and read as legacy** via `test-runner.js` `resolveSuites` (#2852), which desugars it into suites.
**The loop runs once per *(key × role present)* across BOTH registry groups — `languages` and `platforms` (#2900).** For each detected key and each role with options, present the list from the **merged** registry — `harness-registry.js` `loadMergedRegistry()` (#2848). Local entries are **labeled `local`**; entries the local file marks `hidden` are **omitted**.
**A platform key is labeled as a platform in the prompt**, so `mobile` and `typescript` rows are distinguishable.
**A platform is offered only for the roles it declares** (`platforms.mobile` ships `e2e`, no `unit`). A language with zero harnesses in a role **still prompts** — "no harness exists" is a real answer; an undeclared platform role is a question that does not apply.
**Mobile triggers — named, not inferred (#2900):**
| Mode | Trigger |
|---|---|
| **Inception** | There is no code to analyze, so the **Q3 technology answer** is the only signal: an answer naming **React Native**, **Flutter**, **Expo**, **iOS**, **Android**, or "mobile app" |
| **Extraction / refresh** | A mobile manifest on disk: **`app.json`**, **`pubspec.yaml`**, or **`AndroidManifest.xml`** — `detect-tech-stack.js` reports these as the `mobile` tech, and checks the Android manifest at its real locations (`app/src/main/`, `android/app/src/main/`) as well as the root |
Never prompt `mobile` on every project; the negative case is asserted as well as the positive.
**Mobile options are offered with NO pre-armed default** — Detox, Appium and Maestro claim a project equally; no single claimant exists.
**Selection is MANDATORY wherever at least one option applies.** An **empty answer is rejected** and re-asked. Accepted answers are exactly three: a listed harness, **None of these**, or **none applicable**.
**"none applicable" is a record, not a silence.** Write a suite with `kind: manual`, `execution: manual-only`, `note: none applicable` naming why. **Its `id` is `none-<key>-<role>` (#2900)** — `none-javascript-e2e`, `none-mobile-e2e` — the only place the key is recorded (suites carry no `language`/`platform` field), so `charter-testing-audit.js` can credit the pair. A legacy `none-<role>` record keeps repository-wide suppression. It **carries no `match[]` and no `full`** (#2849 requires them only for `gate`). `manual-only` is load-bearing: #2849's `normalizeSuite` would otherwise default to `gate` and #2852's sweep would run a commandless suite.
**A role with zero shipped and zero local harnesses still prompts**, offering only **None of these** and **none applicable** — skipping it is indistinguishable from not asking.
**Skip Detection — two reasons, reported separately.** *Non-code project type* (Q3 contains documentation, docs, config, terraform, ansible) skips selection for the project. *No possibility for this stack*: a detected code language with no harness in any registry for a role. Report **which one fired**. A **code project never skips a role**.
**Pre-selection arms a default only on an unambiguous single claimant** (e.g., `pytest.ini` present and only pytest claiming it), and the armed default **always displays the evidence that armed it**. Ambiguous or no evidence **arms nothing**.
**"None of these" asks the assurance tier**, then records it:
| Tier | Written as | Runs at the gate? |
|---|---|---|
| `script` | `kind: script` | yes — keeps the `gate` default |
| `golden` | `kind: golden` | yes — keeps the `gate` default |
| `manual` | `kind: manual`, `execution: manual-only` | no — reported as declared-but-not-run |
Capture the command for `script` and `golden`, then **offer to persist** the harness into `.claude/local-metadata/test-harnesses.json` for the organization's next project.
**Writes go exclusively through `framework-config.js`** — never a raw `fs` write. `role` is **copied** from the selected harness onto the suite at write time, so a suite read on its own still says what it verifies. `concurrency` is written at write time as the role default — `exclusive` for `e2e`, `parallel` for every other role (#3132) — the same default `resolveConcurrency` in `test-runner.js` applies to a suite that carries none, written out so the declaration says where its suites may run without a reader having to know the rule. A user who wants an e2e suite inside concurrent worktrees edits it to `parallel` afterwards; selection never asks, because the role answer is right for nearly every harness and a wrong `parallel` costs a collided run.
**`--testing --dry-run` and `--testing --check` audit the declaration and write nothing (#2854)** — they differ in kind.
**`--testing --check` never prompts** (`--testing --dry-run --check` is an alias). The CI form: it compares the `testing` declaration against the merged registry and detected *(language × role)* pairs — newly-gained pairs with no suite, orphaned suites, each entry's provenance — ending `clean` or `drift` with **every difference named**.
**Computed by `.claude/scripts/shared/charter-testing-audit.js`**: JSON envelope, **exits 0 on `clean`, 1 on `drift`** (2 on bad arguments). `--check` delegates and reports its verdict; CI may call the helper directly.
**Report the envelope's `ciGaps` warnings beside the verdict (#3026)** — a gate `e2e` suite with `sweep: false` whose command or runner no `.github/workflows/` file carries runs nowhere; or no CI workflows found. Advisory: never changes verdict or exit code; only GitHub Actions is checked.
**Interactive `--dry-run` makes no exit-code claim** — a spec executed by a model has no exit status; the machine-checkable half lives in the helper.
**Interactive `--testing --dry-run` runs selection to completion and emits four sections:**
1. **The exact `testing` block as JSON** — what would be written, verbatim.
2. **A diff against the current `framework-config.json`.**
3. **Every suppressed write, named individually** — the config write, the local registry write, the `.claude/local-metadata/` directory creation.
4. **Merged-registry provenance** — **shipped**, **local**, **hidden**, **shadowed** (a shipped entry by id), and any **unknown** keys or roles the permissive local schema preserved (#2848).
**Where `--dry-run` is accepted is stated once, in `## Arguments`**; a rejection names the valid forms.
**Render the `## Framework` table of `Project/Test-Strategy.md` from `testing.suites[]` (#2851).** One row per suite — `role`, harness name, `full` command, `execution` — and mark the section **generated**, so a reader knows it is derived rather than authored. A suite with `sweep: false` is shown as **not swept**, and one that is also scoped-skip (`scoped.mode: none`, `onScoped: skip`) as **never runs during `/work`** (#3026). The config is the authority; the prose artifact is a view of it. This is what gives the framework ONE answer to "what runs this project's tests" instead of the three it had: `/add-story` and `/create-backlog` read the declaration, `/bad-test-review` resolves it first, and this table is rendered from the same place.
**A hand-edit to the generated section is detected at `/charter --refresh`, never silently overwritten.** Compare the rendered table against `testing.suites[]`; on a difference, report it naming `framework-config.json` as the authority and re-render **only on confirmation**. Silently re-rendering would discard an edit someone made deliberately; silently keeping it would leave two disagreeing answers, which is the defect this story closes.
#### E2e Sweep Question (#3026)
**After an `e2e` harness is selected, ASK whether its suite joins the `/work` Step 4f full sweep.** The trigger is the harness's `sweep` field in the merged registry — every shipped `e2e` harness carries `sweep: false`. **A harness without a `sweep` field asks nothing**, and its suite is written exactly as before, with no `sweep` key. Asked once per selected harness, in the selection loop, via `AskUserQuestion`:
| Option | Written as | When the harness's `sweep` is |
|---|---|---|
| **Don't sweep (Recommended)** | `sweep: false` | `false` — the recommendation comes from the registry, never from this spec |
| **Sweep every issue** | `sweep: true` | — |
**The question states, in its text:**
- **The cost of sweeping:** the whole e2e suite runs at every sub-issue boundary — typically the slowest tier, often needing a browser, device or emulator — and a flaky failure blocks `in_review` on unrelated work.
- **The coverage loss of not sweeping:** a regression outside the files a change touches surfaces only where e2e runs elsewhere, such as CI, and that may be nowhere. The suite still runs scoped when its own files change.
- **The never-runs case:** a scoped-skip harness (`scoped.mode: none`, `onScoped: skip` — WebdriverIO, Detox, Appium, Maestro, the Java, Kotlin and .NET e2e harnesses) is already skipped at scoped time, so under "Don't sweep" it **never runs during `/work`** at all. Say so plainly for such a harness.
- **How to change it later:** `/charter --sweep-e2e on|off`.
**Write the answer onto the suite as an explicit `sweep: true` or `sweep: false`**, through `framework-config.js` like every other selection write. Never omit the key once asked: an absent key is what the `/charter --refresh` offer (Step 5c) looks for, so omitting it would re-offer a question already answered.
**The registry value is a recommendation, never a silent write.** A suite gets `sweep: false` only because the user chose it here, at refresh, or through `--sweep-e2e`.
**`/charter --sweep-e2e on|off` sets `sweep` on every existing `e2e` suite without re-running selection.** It is the supported way to opt back in, or out, without hand-editing `framework-config.json`.
- **A value-setter, not a toggle.** `on` writes `sweep: true` and `off` writes `sweep: false` on every **gate** `e2e` suite. Running it twice gives the same config, and suites in mixed states all end in the requested one.
- **`on` writes `sweep: true` explicitly rather than deleting the key**, so the Step 5c refresh offer — which fires only when the key is absent — never re-offers to undo the choice.
- **Writes go through `framework-config.js`**, like every other `/charter` testing write.
- **Report each `e2e` suite by id** as **changed** or **unchanged** (already in the requested state).
- **`manual-only` e2e records are left untouched and named** as not applicable — `none-<key>-e2e` records and `install pending` suites have no command to sweep.
- **No `e2e` suites declared** → report that no `e2e` suite exists and **write nothing**.
- **A missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --sweep-e2e on|off`. `/charter --testing --sweep-e2e on|off` is an accepted alias (`## Arguments`).
- **With `--dry-run`**, report the suites that would change and **write nothing**.
#### Sweep Scope (#3178)
**`/charter --sweep-scope all|touched` sets `testing.sweepScope` without re-running selection.** The key decides which suites the `/work` Step 4f full sweep runs: `all` runs every gate suite, `touched` only those whose `match[]` covers a changed file. Absent, it means `all`. This flag is the supported way to set it.
- **A value-setter, not a toggle.** Running it twice gives the same config. **`all` is written explicitly rather than by deleting the key**, as `--sweep-e2e on` writes `sweep: true`, so the config records the choice.
- **Writes go through `framework-config.js`**, which validates against the schema first — never a raw file write.
- **Report the previous and new value**, or `unchanged` when the key already holds the requested one.
- **Before writing `touched`, name by id every gate suite whose `match[]` patterns are all test-only**, and say that a change touching only source files would skip it at the sweep. A suite is test-only when every `match[]` pattern is test-only: it lies under a `test/` or `tests/` directory, or matches a `*.test.*` or `*.spec.*` filename. This is a warning: it does not block the write. Under `touched` such a suite still runs scoped when its own files change.
- **A missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --sweep-scope all|touched`. `/charter --testing --sweep-scope all|touched` is an accepted alias (`## Arguments`).
- **With `--dry-run`**, report the value that would change and any test-only warning, and **write nothing**.
#### Per-AC Paired Selector (#4164)
**After a harness whose merged-registry entry carries `scopedSelect` is selected, OFFER the built-in per-AC selector** — the registry's `scopedSelect: "paired"` (Jest, Vitest, `node --test`, pytest unit harnesses). **A harness without a `scopedSelect` field offers nothing**; its suite gets no `scopedSelect` key. Once per selected harness, in the selection loop, via `AskUserQuestion`:
| Option | Written as |
|---|---|
| **Run paired tests per AC (Recommended)** | `scopedSelect: "paired"` — the recommendation comes from the registry, never from this spec |
| **Keep the default** | no `scopedSelect` key |
**The question states, in its text:** after each AC, `/work` runs only the tests stem-paired with each changed source (coverage-audit conventions) plus any changed test file; a change with no pair, or a project without those conventions, runs the touched files as today and names why; the `/work` Step 4f sweep and the merge-back Tier 1 still run the full selection. Paired tests run through the suite's `scoped.command`; a `path`-mode suite with no `scoped.command` (the registry's shape) runs them appended to its `full` command, and a suite whose command carries no `{files}` placeholder runs its touched files instead — say so for such a suite. Change later: `/charter --ac-scope paired|default`.
**The registry value is a recommendation, never a silent write.** A suite gets `scopedSelect: "paired"` only on acceptance here (selection, or `/charter --refresh` selecting a newly-gained pair) or via `--ac-scope paired`; writes go through `framework-config.js`.
**`/charter --ac-scope paired|default` sets the per-AC selector without re-running selection** — for existing projects, via `framework-config.js` `setAcScope()` (`updateKey`, schema-validated; never a raw write).
- **`paired` sets `scopedSelect: "paired"` on every suite whose harness supports pairing**; others unchanged, named in `notSupported`. **A suite's own selector command is kept**, never replaced, named in `ownSelector`. `manual-only` suites named and left alone.
- **`default` removes `scopedSelect: "paired"`** wherever it is (fallback: `sweepSelect`, else touched files); selector commands untouched.
- **Report each suite by id** (changed/unchanged); relay `setAcScope()` `warnings` — a `scoped.command` without `{files}` cannot carry paired tests (a `path`-mode suite with no command appends them to `full`).
- **A value-setter**: idempotent.
- **A missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --ac-scope paired|default`.
- **With `--dry-run`**, report the suites that would change and **write nothing**.
#### Jest Sweep Selector (#4181)
**After a suite whose harness is Jest is selected, OFFER the shipped Jest selector as its `sweepSelect`** — trigger: merged-registry `name: "Jest"` (the `js-jest` and `ts-jest` unit harnesses) or a local harness whose `full` runs Jest. **Any other runner is offered nothing**; its suite gets no `sweepSelect` key. **A suite that already declares a `sweepSelect` is never offered the selector and its own is never replaced.** **A suite that declares a `cwd` other than the project root is not offered it either:** the sweep runs the selector in that `cwd`, where its path and the project-root-relative `{files}` do not resolve, so it would always run full; say so. Once per Jest suite, in the selection loop (and `--refresh` selecting a newly-gained pair), via `AskUserQuestion`:
| Option | Written as |
|---|---|
| **Select related tests for the sweep** | `sweepSelect: "node .claude/scripts/shared/select-related-tests.js --files {files}"` |
| **Keep the full suite** | no `sweepSelect` key |
**The question states, in its text:** the `/work` Step 4f sweep and merge-back Tier 1 then run only the Jest tests related to the changed files (`jest --listTests --findRelatedTests`), as does the per-AC run unless the suite takes the paired selector; a `package.json`, lockfile, Jest or Babel config change, a deleted file, a Jest failure or Jest not found runs the full suite and names why; a test reading a changed file with `fs` is not related to it by Jest's import graph — such a project keeps the full suite or writes its own selector to the `{mode, tests}` contract (`{frameworkPath}/Reference/work-execution.md` Step 4f).
**An offer, never a silent write.** A decline writes nothing and is not re-asked this run. On acceptance, a suite with no `scoped.command` (the registry's `path`-mode shape) also gets `scoped.command: "<full> {files}"` — the sweep carries the selected tests there. Writes go through `framework-config.js`.
#### Tooling Verification and Guided Install (#2858)
**Runs once, after selection completes, over every selected suite** — never per answer.
**The requirement set comes from the registry, never this spec.** A harness may carry `requires[]` (#2858), each with an `id`, a `kind` (`package`, `browser`, `driver`, `system`), and optional `check` and `install` commands. Resolve through the **merged** registry.
**An absent `requires[]` means nothing to check — NOT an all-clear.** Report *no requirements declared*, never *verified*.
**Verification delegates; it does not re-implement detection.**
| Harness | Check |
|---|---|
| **Playwright-family** (any entry whose `id` names Playwright) | Invoke `/playwright-check`. On a reported problem, **offer** `/playwright-check --fix` and run it **only on acceptance** |
| Every other harness | **Generic presence check**: run each requirement's `check` command; a zero exit is present, non-zero is missing |
**`/playwright-check` reads `package.json`:** it answers for npm ports (`ts-playwright`, `js-playwright`) and reports `NO_PACKAGE_JSON` for Java, Kotlin, .NET and pytest ports — a non-answer, **not** clean. Fall through to the generic check over `requires[]` and say which path produced the verdict.
**A requirement with no `check` command is reported UNVERIFIED, never assumed present.**
**Guided install — one confirmed step at a time.** Per missing requirement, show the registry `install` command **verbatim** (never paraphrased or reconstructed), take **one confirmation per step** via `AskUserQuestion`, run it, **re-check** before the next. The user **may decline any step**; the flow continues.
**No `install` command → hand it to the user:** report `id` and `kind`, state none is declared, **never invent one**.
**Install failure — the harness stays declared** (network, permission, blocked download do not undo the choice):
1. Report the failure with the **exact retry command** — the same `install` string.
2. Write the suite with `execution: "manual-only"` and `note: install pending` naming the failed requirement.
3. The rendered `## Framework` table of `Project/Test-Strategy.md` **shows it as pending**.
**Why `manual-only`:** #2852's sweep runs every `gate` suite at **Step 4f**; an uninstalled binary would fail **every sub-issue**. A declined step reaches the same disposition.
**The pending state is temporary** — `/charter --refresh` re-checks it (Step 5c) and offers to restore `gate`.
#### Deployment Platform (Q3a — conditional)
**Trigger:** deployable project from Q3 — web framework (React, Next.js, Express, Flask, Rails, Django, etc.), frontend build tool, Docker, or "web app", "API", "service", "site".
**Skip:** CLI tools, libraries, docs-only projects, infrastructure repos (terraform, ansible, pulumi).
**ASK USER (single-select via AskUserQuestion):**
```
Where will this project be deployed?
- Vercel — Best for frontend, Next.js, static sites
- Railway — Best for full-stack apps, background workers
- DigitalOcean (App Platform) — Best for multi-component apps with databases
- Render — Best for web services with managed infrastructure
- Other/Not decided — No deployment skill installed
- Self-hosted/Not applicable — No deployment skill installed
```
**After answer:**
1. Write `deploymentTarget`: Vercel → `"vercel"`, Railway → `"railway"`, DigitalOcean → `"digitalocean"`, Render → `"render"`, Other/Not decided → `"other"`, Self-hosted/Not applicable → `null`
2. Platform selected (not "other" or null) → copy its deployment skill from the hub:
   ```bash
   cp -r {frameworkPath}/.claude/skills/<skill-name>/ .claude/skills/<skill-name>/
   ```
   | Platform | Skill |
   |----------|-------|
   | Vercel | `vercel-project-setup` |
   | Railway | `railway-project-setup` |
   | DigitalOcean | `digitalocean-app-setup` |
   | Render | `render-project-setup` |
   Add it to `projectSkills` (additive merge, sorted alphabetically).
3. Query `recipe-tech-mapping.json` for the platform's deployment recipes and display them
#### Complexity-Triggered Questions
| Trigger | Follow-Up |
|---------|-----------|
| **Web app** | "Will users need to log in?" / "What data will you store?" |
| **API service** | "Who will consume this API?" |
| **Multi-user** | "What access levels are needed?" |
| **Data handling** | "Any sensitive/personal data?" / "Compliance requirements?" |
| **External integrations** | "What external services?" / "Any constraints?" |
**Max 1-2 complexity questions to avoid overwhelming user.**
#### Companion Projects (Conditional — ask only on a signal)
**Ask only on a trigger signal** — an always-asked question displaces one that matters more in the 4-8 budget.
| Signal | How to check |
|---|---|
| `.gh-pmu.json` lists more than one repository | Read `repositories[]`; length > 1 |
| The working tree has multiple git remotes | `git remote` returns more than one name |
| A sibling project is named in the Q1 or Q3 answer | The answer text names another repository or product |
**No signal → ask nothing** — no softened or optional version.
**On a signal, ask:** *"Are there companion repositories or project boards this project works alongside — ones worth searching for context, or filing issues against?"* Record each through `registerCompanion` (Step 5), never by hand-writing the table.
`searchable` and `fileIssues` are asked separately, default **false** — nothing becomes filable by omission.
**Direction is asked alongside them (#3422):** `upstream` (this project consumes the companion), `downstream` (the companion consumes this project) or `bidirectional` (both). Pass the answer as `entry.direction`. A skipped answer leaves the cell **empty** — never write a default; an empty cell reads as `bidirectional` and is prompted again by `/charter --refresh`. The prior-art sweep uses it: an upstream hit is evidence, a downstream hit is impact (`prior-art-sweep.json` `companionRepos.directionTreatment`).
#### Dynamic Follow-Up Generation
Analyze baseline answers for gaps; simple projects 0-1 follow-ups, complex 2-4; skip questions already answered indirectly.
| Project Complexity | Total Questions |
|--------------------|-----------------|
| Simple (CLI, utility) | 4 essential only |
| Medium (web app, API) | 4-6 questions |
| Complex (multi-service) | 6-8 questions |
#### Review Mode Question (Always Asked)
After essential and complexity questions:
**ASK USER (single-select via AskUserQuestion):**
```
What review mode should be used for this project?
- Solo: Single developer - skip team-oriented criteria
- Team (Recommended): 2-10 developers - include priorities, dependencies
- Enterprise: Large teams - all criteria plus risk assessment and compliance
```
**Default:** "team" if unselected or non-interactive. **After answer:** write `reviewMode` (lowercase "solo", "team", "enterprise"); confirm with a mode-specific explanation.
#### Domain Profiling Question (Conditional)
**Trigger:** any project type except documentation-only.
**Step 1: Auto-detect relevant domains** from tech stack and project type:
| Project Signal | Pre-check Domains |
|----------------|------------------|
| Web app / frontend / API | Security, Accessibility, SEO, API-Design |
| Multi-service / distributed | Observability, Contract-Testing |
| Stores personal data / compliance | Privacy |
| Multi-language / international | i18n |
| Performance-sensitive | Performance |
| Chaos/resilience mentioned | Chaos |
| Automated testing mentioned | QA-Automation |
**Step 2: ASK USER (multi-select via AskUserQuestion):**
```
Which domain review criteria should auto-apply to this project?
Pre-checked domains are based on your tech stack. Adjust as needed.
```
Present all 11 domains, auto-detected ones pre-checked.
**Step 3: After answer:**
1. Write `activeDomains` (lowercase IDs: `"security"`, `"accessibility"`, `"seo"`, `"privacy"`, `"observability"`, `"i18n"`, `"api-design"`, `"performance"`, `"chaos"`, `"contract"`, `"qa"`)
2. Report: `"Active domains: {list}. These auto-apply to /review-issue; /code-review applies them only when --with is passed."`
   **Name the commands, never "review commands" (#2810):** `/review-issue` reads `activeDomains` additively via `resolveAutoInclusion`; `/code-review` consults it only inside its Step 5a `--with` path.
**Step 4: Charter refresh** (`/charter --refresh`): re-evaluate domain relevance against the updated tech stack's auto-detection.
**Step 5: Charter update** (`/charter --update`): add/remove active domains via multi-select.
#### Artifact Generation from Answers
| Answer | Primary Artifact |
|--------|------------------|
| What building? | CHARTER.md → Vision |
| What problem? | CHARTER.md → Problem Statement |
| What technology? (Q3) | CHARTER.md → `## Tech Stack` table, technology names in intent voice, no version |
| What's in scope? | CHARTER.md → In Scope |
| Harness selection (per language × role) | framework-config.json → `testing.suites[]` via `framework-config.js`, and Project/Test-Strategy.md beside it. Retired Q5/Q5b; `verificationCommands` is no longer written |
| Review mode? | framework-config.json → reviewMode |
| Active domains? | framework-config.json → activeDomains |
**Generation Process:**
1. Create the lifecycle directories, each with a `.gitkeep` (git does not track an empty directory, #3678):
   ```bash
   mkdir -p Project Construction/Test-Plans Construction/Design-Decisions Construction/Tech-Debt Construction/Reports/Daily-Logs Construction/Reports/Stats Transition
   touch Project/.gitkeep Construction/Test-Plans/.gitkeep Construction/Design-Decisions/.gitkeep Construction/Tech-Debt/.gitkeep Construction/Reports/Daily-Logs/.gitkeep Construction/Reports/Stats/.gitkeep Transition/.gitkeep
   ```
2. Generate CHARTER.md. **Required structure (#2379, #3643 contract):**
   - **Title (line 1):** read the `title` block of `.claude/metadata/charter-contract.json` (#3515); write `title.form` with `{name}` from the `name` answer; line 1 must match `title.pattern`. Take both from the contract, never memory. Generation requirement only (`title.role`) — never an input to whether a charter is filled.
   - **Exactly these sections, in this order:** Vision, Problem Statement, Target Users, Tech Stack, Key Entities, In Scope, Out of Scope and Companion Repositories — the contract's `requiredSections` then its `optionalSections`. **No section the contract lists in `retiredSections`** — the board, not the charter, holds current work.
   - **`## Tech Stack`:** a `| Layer | Technology |` table of technology **names** from Q3, no version.
   - **`## Key Entities`:** an `| Entity | Location |` table (`keyEntities.tableHeader`), at least one row, Location = path(s) counted. **No Count column** — counts are derived when shown (`charter-entities.js`). Never omit the section.
   - **No count and no version anywhere** — the contract's `storedValues` rule, applied by `charter-template.js` `checkContractShape()`.
   - **Never in a charter: board and VCS state** — issue counts, board column membership, issue-number lists, commit counts relative to a base branch, and branch-tracker sub-issue state. The board is the live system of record, and a copy is stale within a day (#2931).
3. Generate `Project/Architecture.md`, `Constraints.md`, `Test-Strategy.md` **in intent voice**; no other lifecycle directory (#3650). Problem Statement and Target Users go in `CHARTER.md`; its Tech Stack comes from Q3 alone.
4. Create Construction/README.md (step 1 placed the `.gitkeep` files)
5. Create Transition/ artifacts (Deployment-Guide, Runbook, User-Documentation)
   - Offer the project `.npmrc` per **Project `.npmrc` Offer** (#3016), so an accepted file lands in the step 8 commit. Trigger: Q3 answer or a selection suite, never a filesystem read.
6. "TBD" for sections without answers; **separately**, `TBD` for unsupplied detail unobservable before install (Artifact voice rule) — skipped question vs unobservable detail.
7. Commit all artifacts: "Initialize project charter and lifecycle structure"
**Note:** directories are created after questions, so an abandoned flow leaves no orphans.
### /charter --update
**Step 1:** Read current CHARTER.md (holds Problem Statement and Target Users)
**Step 2:** Ask what to update (Vision, Problem Statement, Target Users, Tech Stack, Scope, Active Domains, Deployment Target). Active Domains per the Domain Profiling flow (its Step 5).
**Step 3:** Apply updates, sync to CHARTER.md if vision changes, update Last Updated date. **An update keeps the contract shape (#3643):** it writes no count, no version and no removed section — no Count column or number in Key Entities, Tech Stack as technology names only, no `retiredSections` entry. **Never in a charter: board and VCS state** — issue counts, board column membership, issue-number lists, commit counts relative to a base branch, and branch-tracker sub-issue state. The board is the live system of record, and a copy is stale within a day.
**Step 4:** Tech Stack modified → skill and recipe suggestions (NEW items only). Also detect new default skills not in `projectSkills` (`defaultSkills` in `.claude/metadata/skill-keywords.json`) — copy from `{frameworkPath}/.claude/skills/`, add additively to `projectSkills`.
**Step 4b:** Deployment Target selected: read existing `deploymentTarget`. Changing platforms → remove the old skill directory from `.claude/skills/`, copy the new one from `{frameworkPath}/.claude/skills/<skill-name>/`, update `deploymentTarget` and `projectSkills` (remove old, add new). No previous target → fresh install.
**Step 5 — Companion project management (`--register-proj`, `--deregister-proj`, `--list-proj`):** each flag runs **only this step** — never the Step 2 menu — alone or after `--update` (`## Arguments`). `--deregister-proj <owner/name>` takes the repo on the command line; omitted → **ASK USER** for it. Delegate to `.claude/scripts/shared/lib/companion-projects.js`: read `CHARTER.md`, call the helper, write back the returned content (the helper never writes — keeping the change reviewable).
| Argument | Helper call | Behavior |
|---|---|---|
| `--register-proj` | `registerCompanion(content, entry)` | `action: "added"` or `"updated"`. A duplicate `repo` **updates in place** |
| `--deregister-proj` | `deregisterCompanion(content, repo)` | `action: "removed"`, or `ok:false` + `action: "not-found"` |
| `--list-proj` | `formatCompanionList(listCompanions(content))` | Prints the registry; prints an explicit empty-registry line when none |
**`--register-proj` asks for direction (#3422)** — `upstream`, `downstream` or `bidirectional` — when registering a companion and when updating one, and passes it as `entry.direction`; re-registering a repo updates its direction in place. Rows the call does not change keep their cell as it was: an empty cell stays empty, never filled with a default.
**Do NOT restate the helper's validation, dedupe, or removal rules here** — a second statement drifts from the module. Report `errors[]` verbatim and stop; `ok:false` means nothing was written.
**Reachability is checked, failure is not fatal.** Call `verifyReachability(repo)` first; `verified:false` → register anyway and report the returned `label` (`unverifiable — <reason>`). Never drop the registration, never report an unchecked repo as reachable (rule 01 claim labeling).
### /charter --refresh
**`--dry-run`:** run every analysis step — codebase comparison, derived counts, legacy-shape repair (`--plan`: every lossless step, table rewrite and deletion it would perform), shape step, harness-selection delta — report what each would change, **write nothing**: no merge, no commit, no edit to CHARTER.md or a `Project/` document, no offer applied.
**Step 1:** Verify `.claude/skills/codebase-analysis/SKILL.md` exists, then load it.
**If skill missing:** `codebase-analysis skill not installed. Install via Praxis Hub Manager or ask user to install.` -> **STOP**
**Step 2:** Analyze codebase
**Step 3:** Compare with the existing CHARTER.md and `Project/` documents, identify differences. Locate each `Project/` document with `node .claude/scripts/shared/lib/charter-shape.js --locate <Architecture.md|Constraints.md|Test-Strategy.md>`: `legacy: true` → report its `message` (it names `/charter --refresh`, whose repair moves the file) and do not read the old path
**Step 4:** Present diff, ask for confirmation
**Step 5:** Merge into CHARTER.md — no commit here; Step 7 offers one commit for the whole run (#3659)
**Step 5a — Derived counts (#3644):** show the bare-`/charter` block, from the refreshed charter:
```javascript
const { extractEntities, deriveEntityCounts, formatCountsBlock } = require('.claude/scripts/shared/charter-entities.js');
const block = formatCountsBlock(deriveEntityCounts(extractEntities(fs.readFileSync('CHARTER.md', 'utf8'))));
```
Show `block` (`Key Entities — counts (derived now, not stored)`) — information, not a check; nothing to compare or update; a not-counted row names its reason. **Nothing writes the block to a file.** **#2379:** CHARTER.md keeps its contract title (`title.form`, line 1 matching `title.pattern`) and `## Key Entities` table; with no table, say there is nothing to count.
5a-ii. **Legacy-shape repair: the lossless steps (#3648).** No prompt — they lose nothing:
```bash
node .claude/scripts/shared/lib/charter-shape.js --repair
```
Runs `LOSSLESS_STEPS` in order, each reported by id: `charter-sections` (Problem Statement and Target Users copied from `Inception/Charter-Details.md` into `CHARTER.md` after Vision; Companion Repositories promoted to `##`), `project-documents` (`Architecture.md`, `Constraints.md`, `Test-Strategy.md` moved `Inception/` → `Project/` — `git mv` if tracked, plain move otherwise), `inventory-notes` (every explanatory note in a Key Entities or Tech Stack cell copied to `Project/Architecture.md § Inventory Notes`, keyed by entity or layer — a copy; tables untouched) and `key-decisions` (Charter-Details.md Key Decisions copied to `Construction/Design-Decisions/`). Report each `message`. Each step checks before acting: a repaired project reports every step `already` and `already repaired`; a partial repair resumes at the first undone step.
- **`missing`** (no `Charter-Details.md`, or no section): neither section written; report both missing and name `/charter --update` to fill them.
- **`collision`**: a `Project/` file the step would overwrite is left alone, nothing moved over it. **ASK USER** for another in-project destination, then re-run with `--destination <file>=<path>` (e.g. `--destination Architecture.md=Project/Architecture-Inception.md`); `inventory-notes` reports `blocked` until `Architecture.md` moved. A `key-decisions` collision (dated file exists) uses `--destination Key-Decisions=<path>`; `--today` accepts only `YYYY-MM-DD`.
These steps neither rewrite a table nor delete anything. Under `--dry-run`, run `--plan` instead (Step 5a-iii) — `--repair` writes.
**Step 5a-iii — Legacy-shape repair: table rewrite and deletions, on consent (#3654).** Read the plan (writes nothing):
```bash
node .claude/scripts/shared/lib/charter-shape.js --plan
```
- **Table rewrite** (`rewrite`): when `rewrite.changed`, show each table's `before`/`after` as **BEFORE / AFTER** — Key Entities to `Entity | Location` (paths and exclusions kept; Count column and cell prose removed), Tech Stack cells reduced to names. Name/version split is a judgment, so proposed, never silent. **ASK USER**; only on consent run `charter-shape.js --rewrite-tables`. It copies cell notes to Inventory Notes first and reports `blocked` when it cannot — report it, rewrite nothing. Declined → both tables unchanged; detection keeps reporting them.
- **Section order** (`reorder`, #3711): `requiredSections` is also an order. Out of order (e.g., Key Entities after Out of Scope) raises a `section-order` finding on the Charter Health row and `reorder.changed` is true. Show `reorder.before`/`reorder.after` as **BEFORE / AFTER** heading lists and name `reorder.moved` (the fewest sections restoring order). Lossless: each section moves whole, byte-identical; an optional or unknown section moves with the section it follows. **ASK USER**; only on consent run `charter-shape.js --reorder-sections`. Declined → CHARTER.md unchanged, finding stays.
- **Deletions** (`deletions.items`): list every item — each legacy charter section and remaining `Inception/` file — with its **length** (`lines`, `bytes`) and destination: `derived`, `moved` or `nowhere`, with `detail`. A file the disposition table does not name has **no destination** — name it so, never drop it silently. **The Architecture section is checked by content, not heading (#3710):** each paragraph, normalized for whitespace, emphasis and backticks, must appear in `Project/Architecture.md` to be `moved`; otherwise `nowhere`, its `detail` naming each uncovered paragraph by leading text (`N of M paragraphs not found …`) — report the list so the user can move the text — and refused until covered. **ASK USER** which to delete (one multi-select question, nothing pre-selected), then run `charter-shape.js --delete <id,id,…>` with exactly the consented ids. Report `deleted`, `kept`, each `refused` reason (id not in plan, or content not at its destination — an uncovered Architecture paragraph included) and each `failed` removal with reason (#3703). Declined items stay; `Inception/` is removed only when empty (`inceptionRemoved`).
Under `--dry-run`, report the whole `--plan` output — `lossless.steps` (`would`/`already`), table and section-order BEFORE / AFTER, every deletion item — ask nothing, write nothing.
5b. **Charter shape (#3418):** bring an over-grown CHARTER.md back to summary shape. Measure, then propose — never write before consent.
```bash
node .claude/scripts/shared/lib/charter-shape.js --propose
```
Target shape: `TARGET_SHAPE` in that helper (the contract's `requiredSections`). **`inShape: true`, or no CHARTER.md:** report the one-line `summary`, write nothing. Otherwise report each finding: In Scope bullets over `SHAPE_THRESHOLDS.inScopeBulletWords` or longer than one sentence, exclusion phrases inside In Scope bullets, a Current Focus version older than the latest tag (`staleness.verifiable: false` → say no tag could be read, never "stale"). Current Focus is retired (#3643); the repair above removes it on consent. The In Scope item count is **informational, never a finding** (Q4's 3–5 is for a v1 charter).
**The proposal** (`proposal`): each In Scope bullet cut to one line naming its capability; exclusions moved to Out of Scope. Every cut carries a disposition — report each:
| Disposition | Meaning |
|---|---|
| `pointer` | Already held by CHANGELOG.md, a PRD, a design decision, a proposal or a `Project/` document — named in the report, **nothing copied** |
| `relocate` | Found nowhere else — moved to its named destination (rationale → `Construction/Design-Decisions/charter-scope-notes.md`, release history → `Construction/Design-Decisions/charter-history-notes.md`) |
| `moved` | An exclusion, moved to the charter's Out of Scope |
**A cut a contract test pins (#3456).** Every cut also carries `pinnedBy`: each test whose leading comment block declares `@subject CHARTER.md` and that holds a string literal — unescaped, at least `MIN_PINNED_LITERAL` characters — occurring in the text the cut removes. When it is non-empty, report the warning **beside the cut's disposition**, naming each test and its literal, e.g. `pointer · ⚠ pinned by tests/unit/design-of-record.test.ts: "Design of record: …"`. The user can then decline the cut, retarget the test (at the file the text moves to), or accept knowingly. **Advisory:** a pinned cut is still proposed, nothing blocks on it, and an empty `pinnedBy` prints nothing.
You may tighten a capability line further; keep every cut accounted for. **`proposal.audit.unaccounted` must be empty before anything is offered** — restore or give it a destination, re-run.
**Show the diff** of CHARTER.md and every `proposal.relocations` file, then **ASK USER** to apply. Apply only on confirmation; decline changes nothing. Under `--dry-run` report and stop. No regeneration step: the scope check reads CHARTER.md directly.
**Step 5c — Re-apply selection against the delta (#2853).** Refresh acts on what *changed*.
**Newly-gained pairs only.** A detected *(language × role)* pair with no suite in `testing.suites[]` triggers selection **for that pair alone**. A pair with a suite is **never re-prompted and never overwritten**.
**Orphaned suites are reported, never removed.** A suite whose `match[]` matches zero files is reported by `id`, `role`, and the unmatched `match[]` globs. **No language field is read or derived** (#2849 puts none on a suite). Removal is never automatic.
**A record with no `match[]` is excluded from the orphan report** — the "none applicable" record (#2849 requires `match[]` only of `gate` suites).
**An absent role is reported, and selection runs for it** — a stack language whose `unit` or `e2e` role has neither a suite nor a "none applicable" record. Never pass over it in silence.
**`install pending` suites are re-checked; success OFFERS the flip back (#2858).** Re-run verification (`/playwright-check` for the Playwright family, generic `requires[]` check otherwise):
- **Now present** → **offer** to flip `execution` back to `gate` and clear the note. Offer, never apply — it changes what fails `/work` Step 4f.
- **Still failing** → stays **`manual-only`**, note kept, the missing requirement named with its retry command.
This is the only step that clears a pending suite.
**An existing `e2e` suite with no `sweep` key is OFFERED `sweep: false` (#3026).** It predates the E2e Sweep Question, so it still runs in full at every `/work` Step 4f sweep. **Offer, never apply**, via `AskUserQuestion`, stating the same cost and coverage loss the selection question states (including the never-runs-during-`/work` case for a scoped-skip harness). **Only on confirmation** write `sweep: false` through `framework-config.js`; **declining changes nothing**. A suite that already carries `sweep` — `true` or `false` — is never offered: the key is the record that the question was answered. Without this offer, existing projects keep paying, because refresh never re-prompts an answered pair.
**The diff is four-way, and every difference names the source that disagrees.** Compare `testing.suites[]` (via `framework-config.js`) against the rendered `## Framework` table of `Project/Test-Strategy.md`, any legacy `verificationCommands`, and the Extraction Step 2a manifest script block (`package.json` `scripts`, `Makefile`, `pyproject.toml`, CI workflow).
- A manifest command **no suite declares** → **undeclared candidate**, **never written automatically**.
- **An alias is a difference, not a duplicate** (`npm run e2e` vs `npx playwright test`). Report it; the user names the canonical one.
- Writes **only on confirmation**, to `testing.suites[]` through the helper — **never to `verificationCommands`**, a **read-only comparison** source (#2850; `resolveSuites` reads it as legacy).
- **A difference whose only disagreeing source is legacy `verificationCommands` is reported in one line, naming the key as legacy and read-only, and is never offered via `AskUserQuestion` (#3448)** — nothing to decide.
- **Refresh prompts only for:** an undeclared candidate, an alias, an `e2e` suite with no `sweep`, an `install pending` suite that now installs. Every other difference is reported, not asked.
**This is the only hook that reaches an already-complete charter** — bare `/charter` never re-runs generation, so refresh is where an existing project acquires a declaration and where Test-Strategy/config drift is caught.
**Step 5f — Companion table gaps (#3422):** **every run**, prompt for **every empty cell in the companions table, in any column** — Direction, Board, Responsibility, Relationship and the rest — read from the helper, never by parsing the table here:
```javascript
const { emptyCompanionCells } = require('.claude/scripts/shared/lib/companion-projects.js');
const gaps = emptyCompanionCells(fs.readFileSync('CHARTER.md', 'utf8')); // [{repo, name, column}]
```
A filled cell — `bidirectional` included — is **never prompted**. Ask one companion at a time via `AskUserQuestion`, naming its empty columns. **Write only on acceptance**, through `registerCompanion` with the answered fields; a **declined cell is left empty**, so it is prompted again on the next `--refresh`. Accepted consequence: a companion with no board is asked for Board on every refresh. Under `--dry-run`, list the gaps and ask nothing.
**Step 5d — Report directories (#2925):** when `Construction/Reports/Daily-Logs` or `Construction/Reports/Stats` is absent, offer to create the absent ones (`/idpf-stats --daily-log` and `--save` write there); create them only on acceptance, each with its `.gitkeep` (`Construction/Reports/Daily-Logs/.gitkeep`, `Construction/Reports/Stats/.gitkeep`) so the empty directory can be committed (#3678), and on decline change nothing — `/idpf-stats` also creates the directory it writes to on demand, so declining never breaks a later report. Projects whose charter predates #2925 reach these directories only through this step.
**Step 5e — Project `.npmrc` (#3016):** when the **Project `.npmrc` Offer** trigger holds and the file is absent, make the offer; an existing file is left alone without comment.
**Step 6:** Skill and recipe suggestions. Detect new default skills not in `projectSkills` (`defaultSkills` in `.claude/metadata/skill-keywords.json`) — copy from `{frameworkPath}/.claude/skills/`, add additively, report additions. Tech stack changed → keyword-based suggestions (NEW items only).
**Step 7 — Commit offer (#3659):** the last refresh step — after Step 6's skill and recipe suggestions (§ Step 1 and § Step 2 below) finish and before **Closing Cleanup**. List every path this run changed: CHARTER.md, each file the legacy-shape repair, the shape step or an accepted offer wrote, moved or deleted, `framework-config.json`, each skill copied into `.claude/skills/`, an accepted `.npmrc`, each `.gitkeep` Step 5d created (so a created directory is committed, #3678), and the retired `domain-entities.json` deletion (**Retired File Removal**). Take the list from the paths this run wrote, never from the whole tree — a peer session's edit is not this run's.
- A run that changed nothing reports `nothing to commit` and asks nothing.
- Otherwise **ASK USER** via `AskUserQuestion` whether to commit the listed paths as `Charter refresh`. Accept → `git add -- <paths>`, then `git commit -m "Charter refresh" -- <paths>`; never `git add -A` or `git add .`, so a peer session's edits are never swept in. Decline → commit nothing and list the uncommitted paths.
- Under `--dry-run`, list the paths that would be offered and commit nothing — no question is asked.
## Step 1: Project Skills Selection
After charter creation, suggest skills from defaults and tech stack via `.claude/metadata/skill-keywords.json`.
**Step 1:** Re-read `.claude/metadata/skill-keywords.json` from disk (not memory) — `defaultSkills`, `skillKeywords`, `groupKeywords` — and `.claude/metadata/skill-registry.json` from disk for descriptions.
**If `skill-keywords.json` missing:** warn and skip (non-blocking).
**Step 1b: Load Default Skills:** add every `defaultSkills` entry (stack-independent) to the candidates before keyword matching; missing or empty → continue without defaults (non-blocking).
**Step 2:** Match tech stack keywords against `skillKeywords` (case-insensitive, whole-word — no partial-string false positives); any match makes a candidate. A matching `groupKeywords` entry adds ALL its `group.skills`. Merge with defaults; deduplicate against `projectSkills`.
**Tech stack unknown** or **zero keyword matches:** present defaults only and continue.
**Step 3:** Present candidates via `AskUserQuestion` with multi-select, name and description each. **Default skills are pre-selected** (deselectable), marked `[default]` in the description.
**Step 3b: Existing Project — Additive Merge:** filter candidates already in `projectSkills`; all present → report and skip; present only NEW ones; merge additively.
**Step 4:** Store confirmed skills in `projectSkills`, sorted alphabetically, additive.
**Step 4b:** Deploy by copying from hub to project:
```bash
# For each confirmed skill:
cp -r {frameworkPath}/.claude/skills/<skill-name>/ .claude/skills/<skill-name>/
```
COPIED (not symlinked) for per-project customization; an existing project skill directory is skipped (preserve customizations).
**Step 5:** Report installed skills
## Step 2: Extension Recipe Suggestions
**Triggers:** `/charter` (creation), `/charter --update` (if Tech Stack modified), `/charter --refresh`
**Skip if:** `"extensionSuggestions": false` or no release commands installed
**Step 1:** Re-read `.claude/metadata/recipe-tech-mapping.json` from disk (not memory)
**Step 2:** Match tech stack against indicators and groupMappings
**Step 3:** Filter already-installed recipes (check extension points for content)
**Step 4: ASK USER:**
```
Extension Recipes Available:
- nodejs-tests: Run npm test before release validation
- dependency-audit: Check for vulnerabilities
Install? (y/n/select)
```
**Step 5:** Implement selected recipes (insert template between `USER-EXTENSION-START/END` markers)
**Step 6:** Report results
| Edge Case | Handling |
|-----------|----------|
| Extension point has content | Skip: "{point} already configured" |
| No release commands | Skip: "Extension recipes require release commands" |
| All suggestions installed | Report: "Extension recipes are up to date" |
### Step 3: Closing Cleanup
The prune is **part of** this step, and this step is **numbered** — which is what makes the claim hold. `One task per numbered step` now covers the prune, so an unpruned list surfaces as an unfinished task like any other step. The same claim as prose alone sat here for months and was overridden by the very rules beside it (#2641).
**Prune the task list** (unconditional — every path, including early exits where Phase 1 created tasks and later phases never ran):
1. `TaskList` — enumerate all tasks.
2. For every task owned by this `/charter` invocation, `TaskUpdate status=deleted`.
3. Do **not** delete tasks created outside this invocation (e.g., TODOs the user added by hand).

**End of /charter Command**
