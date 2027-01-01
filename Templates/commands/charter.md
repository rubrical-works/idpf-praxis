---
version: "v0.134.0"
description: View, create, or manage this project's charter, using the IDPF framework.
argument-hint: "[--update | --refresh [--dry-run] | --testing [--dry-run | --check] | --sweep-e2e on|off [--sweep-scope all|touched] [--dry-run] | --sweep-scope all|touched [--dry-run] | --ac-scope paired|default [--dry-run] | --sweep-select recommended|default [--dry-run] | --sweep-only <suite-id> on|off [--dry-run] | --register-proj | --deregister-proj <owner/name> | --list-proj] [--help]"
copyright: "Rubrical Works (c) 2026"
---
<!-- MANAGED -->
# /charter
Shows the charter summary if one exists, starts creation if missing.
## Arguments
| Argument | Description |
|----------|-------------|
| *(none)* | Show the charter summary, or start creation when there is no charter |
| `--update` | Update specific charter sections through the section menu |
| `--refresh` | Re-extract from code, merge with the existing charter, show the derived Key Entities counts, run the legacy-shape repair and bring it back to summary shape. Takes `--dry-run` |
| `--testing` | Harness selection per language and role. Takes `--dry-run` or `--check` |
| `--dry-run` | Report what would change and write nothing. Applies to `--refresh`, `--testing`, `--sweep-e2e`, `--sweep-scope`, `--ac-scope`, `--sweep-select` and `--sweep-only` |
| `--check` | With `--testing`: the non-interactive CI audit of the testing declaration, ending in a `clean` or `drift` verdict |
| `--sweep-e2e on\|off` | Set whether every gate `e2e` suite joins the `/work` Step 4f sweep, without re-running selection |
| `--sweep-scope all\|touched` | Set whether the `/work` Step 4f sweep runs every gate suite or only those whose files changed, without re-running selection |
| `--ac-scope paired\|default` | Set whether `/work`'s per-AC test run uses the built-in paired selector on every suite whose harness supports pairing, without re-running selection |
| `--sweep-select recommended\|default` | Set or remove the sweep selector each suite's harness recommends on every declared suite, without re-running selection |
| `--sweep-only <suite-id> on\|off` | Set whether one suite runs only in the `/work` Step 4f sweep, without re-running selection |
| `--register-proj` | Register a companion repository or board. Runs only the companion step |
| `--deregister-proj <owner/name>` | Remove a companion registration; asks for `<owner/name>` when it is omitted. Runs only the companion step |
| `--list-proj` | List registered companions with their capability flags. Runs only the companion step |
| `--help` | Open this command's docs page. Takes precedence over every other argument and performs no action. |
**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js charter`, report its output, and STOP.
**Combinations — stated here once; every other section defers to this list (#3651).** `/charter` has no argument parser: a combination this list leaves unstated is undefined behavior.
- **`--update`, `--refresh` and `--testing` are mutually exclusive.** Two of them together are rejected with a message naming the three valid forms — `/charter --update`, `/charter --refresh`, `/charter --testing` — and nothing runs.
- **`--dry-run` applies to `--refresh`, to `--testing` and to either sweep setter**, and to `--ac-scope`, `--sweep-select` and `--sweep-only`, and is rejected anywhere else with a message naming those forms: `/charter --refresh --dry-run`, `/charter --testing --dry-run`, `/charter --sweep-e2e on|off --dry-run`, `/charter --sweep-scope all|touched --dry-run`, `/charter --ac-scope paired|default --dry-run`, `/charter --sweep-select recommended|default --dry-run`, `/charter --sweep-only <suite-id> on|off --dry-run`.
- **`--sweep-e2e` and `--sweep-scope` may be given together**, and both are applied; **neither combines with `--check`**.
- **Standalone forms and their aliases.** `/charter --testing --check` runs the CI audit; `--testing --dry-run --check` is an accepted alias. `/charter --sweep-e2e on|off` and `/charter --sweep-scope all|touched` stand without `--testing`, and neither runs harness selection; the `--testing`-prefixed forms are accepted aliases. `/charter --register-proj`, `/charter --deregister-proj <owner/name>` and `/charter --list-proj` run only the companion step (`/charter --update` Step 5), never the `--update` section menu; the `--update`-prefixed forms are accepted aliases and behave identically. `--deregister-proj` takes its value on the command line and asks for `<owner/name>` when it is omitted.
- **`/charter --ac-scope paired|default` stands alone**: it runs no harness selection and combines with no flag but `--dry-run`.
- **`/charter --sweep-select recommended|default` stands alone**: it runs no harness selection and combines with no flag but `--dry-run`.
- **`/charter --sweep-only <suite-id> on|off` stands alone**: it runs no harness selection and combines with no flag but `--dry-run`.
- **Any other token is an unrecognized argument** and is reported as one — a bare `update` or `refresh` included.
## Usage
| Command | Description |
|---------|-------------|
| `/charter` | Show summary, or start creation if missing |
| `/charter --update` | Update sections through the section menu |
| `/charter --refresh` | Re-extract, merge, show derived counts, repair a legacy shape, reshape |
| `/charter --refresh --dry-run` | Run every `--refresh` analysis step, shape step included; write nothing |
| `/charter --testing` | Harness selection per language and role, writing `testing.suites[]` |
| `/charter --testing --dry-run` | Run selection to completion; write nothing |
| `/charter --testing --check` | Non-interactive CI audit; `--testing --dry-run --check` is an accepted alias |
| `/charter --sweep-e2e on` · `--sweep-e2e off` | Set whether every `e2e` suite joins the `/work` Step 4f sweep |
| `/charter --sweep-scope all` · `--sweep-scope touched` | Set whether the Step 4f sweep runs every gate suite or only touched ones |
| `/charter --ac-scope paired` · `--ac-scope default` | Set whether `/work`'s per-AC run uses the paired selector |
| `/charter --sweep-select recommended` · `--sweep-select default` | Set or remove the recommended sweep selector, without re-running selection |
| `/charter --sweep-only <suite-id> on` · `off` | Set whether one suite runs only in the Step 4f sweep, without re-running selection |
| `/charter --register-proj` · `--deregister-proj <owner/name>` · `--list-proj` | Register, remove (asks for `<owner/name>` when omitted) or list companions |
## Execution Instructions
**REQUIRED:** Before executing:
1. **Create Task List:** Parse workflow steps, use `TaskCreate` to create tasks
2. **Track Progress:** Mark tasks `in_progress` → `completed` as you work
3. **Post-Compaction:** If resuming, re-read this spec and call `TaskList` to resume from first incomplete task
## framework-config.json Writes — Use the Helper
**ALL** writes to `framework-config.json` in this command (and its `--update` / `--refresh` modes) MUST go through the `framework-config.js` helper — `deploymentTarget`, `projectSkills`, `reviewMode`, `activeDomains`, `verificationCommands`, any field. Raw `fs.writeFileSync` is forbidden — the helper validates against `.claude/metadata/framework-config.schema.json` (ajv draft-07) before every write.
```javascript
const fwconfig = require('./.claude/scripts/shared/lib/framework-config.js');
const config = fwconfig.read(process.cwd());
config.deploymentTarget = 'vercel';
config.projectSkills = [...new Set([...(config.projectSkills || []), ...newSkills])].sort();
fwconfig.write(process.cwd(), config); // throws on validation failure
```
`fwconfig.write` throws → surface the validation error and stop; never retry with raw file I/O.
## Project `.npmrc` Offer (#3016)
**Trigger:** the stack includes JavaScript or TypeScript — a `testing.suites[]` entry for either language, or `package.json` on disk — and no `.npmrc` exists at the project root. **Offer** to copy `{frameworkPath}/Templates/project/.npmrc` there (`min-release-age` cooldown, `ignore-scripts`; #2481). Write it **only on acceptance**; on decline change nothing and do not re-ask in the same run. An existing `.npmrc` is **never overwritten** — report that one exists and name the two keys so the user can merge them by hand. Rule 06: offer, never force. This offer is the only path a project acquires the file: Praxis Hub Manager does not write it, and an upgraded hub does not install it. The startup hook's Supply Chain row (#3313) names the gap and points here through `/charter --refresh`.
## Retired File Removal (#3420)
**Every mode, first, before anything else runs:** delete a retired `domain-entities.json` at the project root. Mandatory, not an offer — no prompt.
```javascript
const { removeRetiredEntitiesFile } = require('.claude/scripts/shared/charter-entities.js');
const { removed, path } = removeRetiredEntitiesFile(process.cwd());
```
`removed: true` → report `Retired file removed: domain-entities.json — commit the deletion`. `removed: false` → say nothing. A link is removed itself, never followed.
## Template Detection
**One rule, not a pattern to restate (#2893):** `.claude/scripts/shared/lib/charter-template.js`, also consulted by the startup hook and `Reference/Charter-Enforcement.md`. Never copy its pattern into this spec.
```bash
node .claude/scripts/shared/lib/charter-template.js CHARTER.md
```
Prints `{"exists": bool, "template": bool, "placeholders": [...]}`. Report the `placeholders` it lists when routing to Step 3.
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
**Step 2: If exists, check for template placeholders** via the shared rule (see **Template Detection**)
```bash
node .claude/scripts/shared/lib/charter-template.js CHARTER.md
```
**If TEMPLATE (`template: true`):** → Proceed to Step 3 (Extraction/Inception)
**If COMPLETE (`template: false`):**
1. Read and display the charter — `CHARTER.md` as written.
2. Follow it with the Key Entities counts, derived now (#3644):
```javascript
const { extractEntities, deriveEntityCounts, formatCountsBlock } = require('.claude/scripts/shared/charter-entities.js');
const block = formatCountsBlock(deriveEntityCounts(extractEntities(fs.readFileSync('CHARTER.md', 'utf8'))));
```
   Show `block` — headed `Key Entities — counts (derived now, not stored)`, one line per Key Entities row. A row whose path is missing is shown as not counted, with its reason, never as zero. **Nothing writes the block to a file**: the charter stores no count.
3. Mention: "Run `/charter --update` to modify, `/charter --refresh` to bring it up to date"
**Step 3: If no charter OR template detected**
**Charter is mandatory.** Automatically proceed:
1. Check if codebase has existing code
2. If has code → Use extraction mode
3. If empty → Use inception mode
4. Proceed directly to charter creation (no skip option)
### Extraction Mode (Existing Projects)
**Step 1:** Verify `.claude/skills/codebase-analysis/SKILL.md` exists, then load it.
**If skill missing:** `codebase-analysis skill not installed. Install via Praxis Hub Manager or ask user to install.` -> **STOP**
**Step 2:** Analyze codebase (tech stack, architecture, test parsing, NFR detection)
**Step 3:** Present findings, ask user to confirm/adjust
**Step 4:** Generate CHARTER.md and the `Project/` documents from confirmed findings
**Step 4a:** Offer the project `.npmrc` per **Project `.npmrc` Offer** (#3016) — Extraction has the manifest on disk, so the trigger is observed, not declared.
**Step 3a — Companion pre-fill:** propose companion candidates from disk rather than asking open-ended. Sources, in order: `git remote -v`; `.gh-pmu.json` `repositories[]`; the CHARTER.md Companion Repositories table is the source of truth for what is registered. Present candidates for confirmation with `searchable` and `fileIssues` defaulting to false, ask each confirmed companion's **direction** (see **Companion Projects** below), and register confirmed entries through `registerCompanion`.
**Artifact voice — extraction:** artifacts generated here are **observations**. Claims that a technology was detected, or found via a named manifest file, are permitted *because a file was read*, and each must be traceable to the file that supports it.
**Step 2a — Verification commands from the manifest script block.** Read the project's script declarations directly, here in this spec:
| Source | What to read |
|---|---|
| `package.json` | the `scripts` object — test, lint, build, typecheck entries |
| `Makefile` | target names and their recipe lines |
| `pyproject.toml` | `[tool.poetry.scripts]`, `[project.scripts]`, and tox/pytest config |
| CI workflow (`.github/workflows/*.yml`) | the run steps of the test job |
**Propose each candidate with its provenance** — the file it was read from — and carry it into harness selection below as the pre-filled `full` command for the matching role. **Nothing here writes `verificationCommands` (#2850):** the per-suite `full` captured during selection replaces that key. Confirmed nothing → propose nothing, and let selection ask.
**Step 2b — Confirming a detected e2e harness routes through Tooling Verification (#2859).** When detection proposes an e2e harness — from spec files (`*.spec.ts`, `*.cy.js`, `tests/e2e/**`) or from the dependency manifest — the confirmation step is **followed by** the **Tooling Verification and Guided Install** section below, exactly as a fresh Inception selection is. Confirming a detection selects a harness; it does not verify one.
**Spec files are NOT evidence of installed tooling, and detection cannot tell the difference.** A manifest entry shows the project *intends* that harness; neither it nor a spec file shows the harness *runs*.
**Show the detection evidence beside the confirmation prompt** (the Harness Selection **pre-selection evidence rule**) — matched globs and manifest entries, quoted as read.
**The outcome is the same disposition set**: verified tooling keeps the suite a `gate` suite; missing tooling enters the guided install; a failed or declined install writes `manual-only` with `note: install pending`, which `/charter --refresh` later re-checks.
**Read the manifests here, not in `codebase-analysis`** — `/fw-import-skills` replaces that imported skill wholesale.
### Inception Mode (New Projects)
**Artifact voice — inception (#2591):** no code exists, so **no artifact generated here may assert a detection.** Every inception artifact — `CHARTER.md` and the `Project/` documents — is a **declaration of intent**: what the project *will* use, sourced from the answers, never from a filesystem read.
- **The charter's `## Tech Stack` table is written in intent voice from the Q3 (technology) answer** (#3650: the separate Tech-Stack document is retired). It must not contain "detected", "found", or "via `<file>`" claims, and must not name a technology, framework, or version the answers did not supply.
- **The Tech Stack table holds technology names only — never a version** (#3643): "Electron", not "Electron 41"; "GitHub Actions", not "GitHub Actions (5 workflows)". Not even as `TBD`: versions live in the manifest that owns them (`package.json`, `go.mod`, …).
- **`TBD` is the required output for any stack detail no answer supplied** — package manager, runtime, build tool — detail **unobservable** at inception (distinct from the skipped-question rule).
- **This restates the anti-fabrication constraint inline on purpose** — inception loads no skill.
#### Essential Questions (Always Asked)
| # | Question | Maps To |
|---|----------|---------|
| 1 | What are you building? (1-2 sentences) | CHARTER.md Vision |
| 2 | What problem does it solve? | CHARTER.md Problem Statement |
| 3 | What technology/language? | CHARTER.md Tech Stack |
| 4 | What's in scope for v1? (3-5 items) | CHARTER.md In Scope |
**Note:** harness selection (below) replaces the retired Q5/Q5b pair and is asked for every code project.
#### Harness Selection (replaces Q5 and Q5b — #2850)
**Q5 and Q5b are RETIRED** — **two answers to one question** (a framework *name* nothing executes, and the *command*). Selection collects the command and the role together, once.
**`/charter` no longer writes `verificationCommands` in any mode.** The per-suite `full` captured here replaces it. An **existing** `verificationCommands` key is **left in place and read as legacy** through `test-runner.js` `resolveSuites` (#2852).
**The loop runs once per *(key × role present)*, across BOTH registry groups — `languages` and `platforms` (#2900).** For each detected key and each role it has options for, present the option list from the **merged** registry — `harness-registry.js` `loadMergedRegistry()` (#2848). Entries contributed locally are **labeled `local`**; entries the local file marks `hidden` are **omitted** from the prompt entirely.
**A platform key is labeled as a platform in the prompt.**
**A platform is offered only for the roles it declares.** `platforms.mobile` ships `e2e` and no `unit`, so a mobile project is never asked a mobile unit question.
**Mobile triggers — the platform has no detect signal, so the trigger is named rather than inferred (#2900).**
| Mode | Trigger |
|---|---|
| **Inception** | The **Q3 technology answer** is the only signal: an answer naming **React Native**, **Flutter**, **Expo**, **iOS**, **Android**, or "mobile app" |
| **Extraction / refresh** | A mobile manifest on disk: **`app.json`**, **`pubspec.yaml`**, or **`AndroidManifest.xml`** — `detect-tech-stack.js` reports `mobile`, checking the Android manifest at `app/src/main/`, `android/app/src/main/` and the root |
**Mobile options are offered with NO pre-armed default** — Detox, Appium and Maestro all claim a mobile project equally, so there is no single claimant to arm.
**Selection is MANDATORY wherever at least one option applies.** An **empty answer is rejected** and the question is re-asked. The accepted answers are exactly three: a listed harness, **None of these**, or **none applicable**.
**"none applicable" is a record, not a silence.** Write it as a suite with `kind: manual`, `execution: manual-only`, and `note: none applicable` naming why. **Its `id` is `none-<key>-<role>` (#2900)** — `none-javascript-e2e`, `none-mobile-e2e`; a suite records **no key**, so the id lets `charter-testing-audit.js` credit the answer to its pair. It **carries no `match[]` and no `full`** (#2849 requires both only for `gate`). `manual-only` is load-bearing: `normalizeSuite` would otherwise default it to `gate`.
**A role with zero shipped and zero local harnesses still prompts**, offering only **None of these** and **none applicable**.
**Skip Detection — two different reasons, reported separately.** *Non-code project type* (Q3 contains documentation, docs, config, terraform, ansible) skips selection for the project. *No possibility for this stack* means a detected code language with no harness in any registry for a role. Report **which one fired**. A **code project never skips a role** — it reaches the prompt and answers one of the three.
**Pre-selection arms a default only on an unambiguous single claimant.** Where **exactly one** harness in a role matches a detect signal — `pytest.ini` present and only pytest claiming it — that option may be armed as the default, and the armed default **always displays the evidence that armed it**. Ambiguous evidence, or none, **arms nothing**.
**"None of these" asks the assurance tier**, then records it:
| Tier | Written as | Runs at the gate? |
|---|---|---|
| `script` | `kind: script` | yes — keeps the `gate` default |
| `golden` | `kind: golden` | yes — keeps the `gate` default |
| `manual` | `kind: manual`, `execution: manual-only` | no — reported as declared-but-not-run |
Capture the command for `script` and `golden`, then **offer to persist** the harness into `.claude/local-metadata/test-harnesses.json`.
**Writes go exclusively through `framework-config.js`** — never a raw `fs` write. `role` is **copied** from the selected harness onto the suite. `concurrency` is written at write time as the role default — `exclusive` for `e2e`, `parallel` for every other role (#3132), the default `resolveConcurrency` applies; selection never asks.
**`--testing --dry-run` and `--testing --check` audit the declaration and write nothing (#2854).**
**`--testing --check` never prompts** (`--testing --dry-run --check` is an accepted alias). It is the CI form. It compares the current `testing` declaration against the merged registry and the detected *(language × role)* pairs, reporting newly-gained pairs with no suite, orphaned suites, and each entry's provenance, and ends in a verdict of `clean` or `drift` with **every difference named**.
**The `--check` audit is computed by `.claude/scripts/shared/charter-testing-audit.js`**, which prints a JSON envelope and **exits 0 on `clean`, 1 on `drift`** (2 on bad arguments). `--check` delegates to it and reports its verdict.
**Report the envelope's `ciGaps` warnings beside the verdict (#3026).** A gate `e2e` suite with `sweep: false` whose command or runner no `.github/workflows/` file carries runs neither in the `/work` sweep nor in CI; the helper names each one, or says no CI workflows were found. Advisory: never changes the verdict or exit code.
**Interactive `--dry-run` makes no exit-code claim** — a spec has no exit status of its own.
**Interactive `--testing --dry-run` runs selection to completion and emits four sections:**
1. **The exact `testing` block as JSON** — what would be written, verbatim.
2. **A diff against the current `framework-config.json`**.
3. **Every suppressed write, named individually** — the config write, the local registry write, and the `.claude/local-metadata/` directory creation.
4. **The merged-registry provenance** — which options came from the **shipped** registry, which were contributed **local**ly, which are **hidden**, which **shadowed** a shipped entry by id, and any **unknown** keys or roles the permissive local schema preserved (#2848).
**Where `--dry-run` is accepted is stated once, in `## Arguments`.**
**Render the `## Framework` table of `Project/Test-Strategy.md` from `testing.suites[]` (#2851).** One row per suite — `role`, harness name, `full` command, `execution` — and mark the section **generated**. A suite with `sweep: false` is shown as **not swept**, and one that is also scoped-skip (`scoped.mode: none`, `onScoped: skip`) as **never runs during `/work`** (#3026). The config is the authority.
**A hand-edit to the generated section is detected at `/charter --refresh`, never silently overwritten.** Compare the rendered table against `testing.suites[]`; on a difference, report it naming `framework-config.json` as the authority and re-render **only on confirmation**.
#### E2e Sweep Question (#3026)
**After an `e2e` harness is selected, ASK whether its suite joins the `/work` Step 4f full sweep.** The trigger is the harness's `sweep` field in the merged registry — every shipped `e2e` harness carries `sweep: false`. **A harness without a `sweep` field asks nothing**, and its suite is written with no `sweep` key. Asked once per selected harness, in the selection loop, via `AskUserQuestion`:
| Option | Written as | When the harness's `sweep` is |
|---|---|---|
| **Don't sweep (Recommended)** | `sweep: false` | `false` — the recommendation comes from the registry, never from this spec |
| **Sweep every issue** | `sweep: true` | — |
**The question states, in its text:**
- **The cost of sweeping:** the whole e2e suite runs at every sub-issue boundary — typically the slowest tier, often needing a browser, device or emulator — and a flaky failure blocks `in_review` on unrelated work.
- **The coverage loss of not sweeping:** a regression outside the files a change touches surfaces only where e2e runs elsewhere, such as CI, and that may be nowhere. The suite still runs scoped when its own files change.
- **The never-runs case:** a scoped-skip harness (`scoped.mode: none`, `onScoped: skip` — WebdriverIO, Detox, Appium, Maestro, the Java, Kotlin and .NET e2e harnesses) is already skipped at scoped time, so under "Don't sweep" it **never runs during `/work`** at all. Say so plainly for such a harness.
- **How to change it later:** `/charter --sweep-e2e on|off`.
**Write the answer onto the suite as an explicit `sweep: true` or `sweep: false`**, through `framework-config.js`. Never omit the key once asked (Step 5c offers on an absent key).
**The registry value is a recommendation, never a silent write.** A suite gets `sweep: false` only because the user chose it here, at refresh, or through `--sweep-e2e`.
**`/charter --sweep-e2e on|off` sets `sweep` on every existing `e2e` suite without re-running selection.**
- **A value-setter, not a toggle.** `on` writes `sweep: true` and `off` writes `sweep: false` on every **gate** `e2e` suite. Running it twice gives the same config, and suites in mixed states all end in the requested one.
- **`on` writes `sweep: true` explicitly rather than deleting the key**, so the Step 5c refresh offer — which fires only when the key is absent — never re-offers to undo the choice.
- **Writes go through `framework-config.js`**, like every other `/charter` testing write.
- **Report each `e2e` suite by id** as **changed** or **unchanged** (already in the requested state).
- **`manual-only` e2e records are left untouched and named** as not applicable — `none-<key>-e2e` records and `install pending` suites have no command to sweep.
- **No `e2e` suites declared** → report that no `e2e` suite exists and **write nothing**.
- **A missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --sweep-e2e on|off`. `/charter --testing --sweep-e2e on|off` is an accepted alias (`## Arguments`).
- **With `--dry-run`**, report the suites that would change and **write nothing**.
#### Sweep Scope (#3178)
**`/charter --sweep-scope all|touched` sets `testing.sweepScope` without re-running selection.** The key decides which suites the `/work` Step 4f full sweep runs: `all` runs every gate suite, `touched` only those whose `match[]` covers a changed file. Absent, it means `all`.
- **A value-setter, not a toggle.** Running it twice gives the same config. **`all` is written explicitly rather than by deleting the key**, as `--sweep-e2e on` writes `sweep: true`.
- **Writes go through `framework-config.js`**, which validates against the schema first — never a raw file write.
- **Report the previous and new value**, or `unchanged` when the key already holds the requested one.
- **Before writing `touched`, name by id every gate suite whose `match[]` patterns are all test-only**, and say that a change touching only source files would skip it at the sweep. A suite is test-only when every `match[]` pattern is test-only: it lies under a `test/` or `tests/` directory, or matches a `*.test.*` or `*.spec.*` filename. A warning: it does not block the write. Under `touched` such a suite still runs scoped when its own files change.
- **A missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --sweep-scope all|touched`. `/charter --testing --sweep-scope all|touched` is an accepted alias (`## Arguments`).
- **With `--dry-run`**, report the value that would change and any test-only warning, and **write nothing**.
#### Sweep-Only Suite (#4742)
**`/charter --sweep-only <suite-id> on|off` sets whether one suite runs only in the `/work` Step 4f sweep, without re-running selection.** It is for a suite too slow to run after each change. It calls `framework-config.js` `setSweepOnly()`, which writes through `updateKey` and validates against the schema — never a raw file write:
```javascript
const { setSweepOnly } = require('./.claude/scripts/shared/lib/framework-config.js');
setSweepOnly(process.cwd(), '<suite-id>', '<on|off>', { dryRun: false }); // { ok: false, error } → report error, STOP
```
- **`on` writes `scoped.mode: "none"` and `scoped.onScoped: "skip"` on that suite alone**, keeping its other `scoped` keys. A suite declaring `sweep: false` also gets `sweep: true`, since it would otherwise never run. Say that the per-AC run and the merge-back Tier 1 then skip the suite, so a regression only it catches surfaces at the sweep (under `sweepScope: touched`, only when its files changed).
- **`off` restores the `scoped.mode` and `scoped.onScoped` of the suite's harness** (the merged-registry entry with the suite's id) and is refused for a suite no entry describes. It leaves `sweep` as it is; `--sweep-e2e` sets that for `e2e` suites.
- **Report** the suite as changed or unchanged, and relay every `warnings` entry.
- **A missing suite id or a missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --sweep-only <suite-id> on|off`; so are an undeclared id, naming the declared ones, and a `manual-only` suite.
- **With `--dry-run`**, pass `dryRun: true`, report what would change and **write nothing**.
#### Per-AC Paired Selector (#4164)
**After a harness whose merged-registry entry carries `scopedSelect` is selected, OFFER the built-in per-AC selector.** The trigger is the registry's `scopedSelect: "paired"` — the Jest, Vitest, `node --test` and pytest unit harnesses carry it. **A harness without a `scopedSelect` field offers nothing**, and its suite is written with no `scopedSelect` key. Asked once per selected harness, in the selection loop, via `AskUserQuestion`:
| Option | Written as |
|---|---|
| **Run paired tests per AC (Recommended)** | `scopedSelect: "paired"` — the recommendation comes from the registry, never from this spec |
| **Keep the default** | no `scopedSelect` key |
**The question states, in its text:** after each acceptance criterion, `/work` then runs only the test files paired with each changed source by the coverage audit's stem conventions, plus any changed test file; a change with no pair, or a project without those conventions, runs the touched files as today and names why; the `/work` Step 4f sweep and the merge-back Tier 1 still run the full selection. The paired tests run through the suite's `scoped.command`; a `path`-mode suite with no `scoped.command` (the registry's shape) runs them in its harness's verified file-argument form (#4170) — Jest by path (`--runTestsByPath`) and Vitest with coverage off, `node --test` as given — and a suite whose `full` command matches no verified form (pytest's, or one the user edited), or whose command carries no `{files}` placeholder, runs its touched files instead and names why — say so for such a suite. How to change it later: `/charter --ac-scope paired|default`.
**The registry value is a recommendation, never a silent write.** A suite gets `scopedSelect: "paired"` only because the user accepted it here — at selection or at `/charter --refresh`'s selection of a newly-gained pair — or through `--ac-scope paired`. Writes go through `framework-config.js`.
**A suite whose `full` command is `npm test` is OFFERED its harness's file form (#4742).** Without one its paired tests are appended to `npm test` unverified. After `paired` is set — at selection, or by `/charter --ac-scope paired` — read `framework-config.js` `npmTestFileForms(cwd)`: each entry names a suite whose `package.json` `test` script is a verified harness command (`jest`, `vitest run` or `node --test`, with no `pretest` or `posttest`). Ask per suite via `AskUserQuestion`, showing `script` and `scopedCommand`; write only on acceptance, through `setNpmTestFileForm(cwd, suiteId)`, never a raw write. No entry → no question.
**`/charter --ac-scope paired|default` sets the per-AC selector without re-running selection.** It calls `framework-config.js` `setAcScope()`, which writes through `updateKey` and validates against the schema — never a raw file write.
- **`paired` sets `scopedSelect: "paired"` on every suite whose harness supports pairing** (its merged-registry entry carries `scopedSelect: "paired"`); a suite whose harness does not is left unchanged and named in `notSupported`. **A suite's own selector command is kept**, never replaced, and named in `ownSelector`. `manual-only` suites are named and left alone.
- **`default` removes `scopedSelect: "paired"`** wherever it is, so the suite falls back to its `sweepSelect` selector, else its touched files; a selector command is never touched.
- **Report each suite by id** as changed or unchanged, and relay `setAcScope()`'s `warnings`, which name a suite whose paired tests cannot be carried (a `scoped.command` with no `{files}`) and a `path`-mode suite with no `scoped.command` whose `full` command matches no verified form (pytest's, or user-edited) — its per-AC runs fall back to the touched files. A `path`-mode suite whose `full` is a verified form is not named: it runs paired tests in its harness's verified file-argument form.
- **A value-setter, not a toggle.** Running it twice gives the same config.
- **A missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --ac-scope paired|default`.
- **With `--dry-run`**, report the suites that would change and **write nothing**.
#### Sweep Selector Offer (#4181, #4665)
**After a suite whose harness recommends a sweep selector is selected, OFFER that selector as its `sweepSelect`.** The trigger is the merged-registry entry carrying `sweepSelect` — never the harness's name. Read it with `harness-registry.js`, which `/charter --sweep-select` also uses:
```javascript
const { loadSweepRecommendations } = require('./.claude/scripts/shared/lib/harness-registry.js');
loadSweepRecommendations(process.cwd()); // { "<harness id>": { sweepSelect, sweepSelectLimits, source } }
```
The shipped `js-jest` and `ts-jest` unit entries carry the Jest selector, and `go-test`, `go-test-integration`, `go-subprocess-e2e` and `go-vet` carry the Go selector, `select-go-packages.js`, which answers the packages holding the changed files and those importing them (#4742). **A harness the result does not name is offered nothing**, and its suite is written with no `sweepSelect` key. One exception, applied by the helper (`source: "jest-full"`): a locally declared harness that carries no `sweepSelect` and whose `full` command runs Jest is offered the Jest selector. **A suite that already declares a `sweepSelect` is never offered a selector and its own is never replaced.** **A suite that declares a `cwd` other than the project root is not offered one either:** the sweep runs the selector in that `cwd`, where the selector's path and the project-root-relative `{files}` do not resolve, so it would always fall back to the full suite; say so for such a suite. Asked once per suite, in the selection loop (and at `/charter --refresh`'s selection of a newly-gained pair), via `AskUserQuestion`:
| Option | Written as |
|---|---|
| **Select related tests for the sweep** | the recommended command as `sweepSelect` — for Jest, `sweepSelect: "node .claude/scripts/shared/select-related-tests.js --files {files}"` |
| **Keep the full suite** | no `sweepSelect` key |
**The question states, in its text:** the `/work` Step 4f sweep and the merge-back Tier 1 then run only the tests the selector relates to the changed files (the Jest selector asks `jest --listTests --findRelatedTests`), and so does the per-AC run unless the suite takes the paired selector above; when the full suite runs anyway, by whose selector it is — **for the shipped Jest selector** (`select-related-tests.js`), a change to a `package.json`, a lockfile or a Jest or Babel config file, a deleted file, a Jest failure or Jest not found runs the full suite and names why; **for any other selector** (the shipped Go selector, or one a local registry entry carries), the sweep falls back to the full suite when the selector cannot be run, exits non-zero, prints output it cannot read or answers `full`, and which changes make it answer `full` is that selector's own, so no lockfile, config or deleted-file fallback is promised; then the entry's `sweepSelectLimits`, verbatim (an entry declaring none, which only a local one can, is offered with no limit sentence, and the question says none is declared); and that a project whose tests fall under that limit keeps the full suite or writes its own selector to the `{mode, tests}` contract (`{frameworkPath}/Reference/work-execution.md` Step 4f).
**An offer, never a silent write.** A decline writes nothing and is not re-asked in the same run. On acceptance, a suite with no `scoped.command` — the registry's `path`-mode shape — also gets `scoped.command` set to the verified by-path form `.claude/scripts/shared/lib/test-runner.js` `verifiedFileForm(full)` returns (for `npx jest`: `npx jest --coverage=false --runTestsByPath {files}`), since the sweep carries the selected tests in that command. Never append `{files}` to `full`: Jest reads a trailing argument as a regex, so a test path holding a regex metacharacter never runs. A suite whose `full` matches no verified form gets the `sweepSelect` but no `scoped.command` is written; the offer says the sweep, finding no verified form, runs that suite in full until it declares one. Writes go through `framework-config.js`. **A Go suite gets no `scoped.command`:** the runner derives the package form of its `full` command (`go test` or `go vet` over a `./...` pattern), and one whose `full` matches no such form runs in full until it declares a `scoped.command`; say so for such a suite.
**`/charter --sweep-select recommended|default` sets the sweep selector without re-running selection.** It calls `framework-config.js` `setSweepSelect()`, which writes through `updateKey` and validates against the schema — never a raw file write:
```javascript
const { setSweepSelect } = require('./.claude/scripts/shared/lib/framework-config.js');
setSweepSelect(process.cwd(), '<value>', { dryRun: false }); // { ok: false, error } → report error, STOP
```
- **`recommended` sets the recommended selector on every suite whose harness carries one and which declares none** (the local Jest exception included), and gives such a suite with no `scoped.command` the verified by-path form, as on acceptance. Each suite left unchanged is named with its reason: `ownSelector` (its own selector is kept), `nonRootCwd`, `manualOnly`, `noRecommendation`; `unchanged` already carries the recommendation.
- **`default` removes a `sweepSelect` only where it equals the harness's recommended command**; a project's own selector is never touched and is named in `ownSelector`. `scoped.command` is left in place: the per-AC paired selector also uses it.
- **Report each suite by id** as changed, or unchanged with that reason, and relay every `warnings` entry and every `limits` entry with its suite ids — no question is asked, so the report is where each affected runner's limits are stated.
- **A missing or unrecognized value is rejected**, with a message naming the valid form, `/charter --sweep-select recommended|default`.
- **With `--dry-run`**, pass `dryRun: true`, report the suites that would change and **write nothing**.
#### Jest Temp Root (#4224)
**After a suite whose harness is Jest is selected, OFFER to wire the shipped per-run temp root into the project's Jest config** — the trigger is the merged-registry entry's `name: "Jest"` (the `js-jest` and `ts-jest` unit harnesses) or a locally declared harness whose `full` command runs Jest, asked **once per project** (the config is the project's), in the selection loop and at `/charter --refresh`'s selection of a newly-gained pair, via `AskUserQuestion`. A Jest suite with a non-root `cwd` does not count toward the trigger.
| Option | Effect |
|---|---|
| **Give each Jest run its own temp directory** | `node .claude/scripts/shared/jest-temp-root.js --wire` |
| **Leave the Jest config as it is** | nothing |
**The question states, in its text:** the helper becomes the project's Jest `globalSetup` and `globalTeardown`; each run gets one temp directory (TEMP, TMP, TMPDIR point at it), so fixture directories and the caches of Jest runs tests start land there and are removed when the run ends, failing or not; the run's own Jest cache stays put. **It also states the dependency the wired config takes on:** Jest then loads `.claude/scripts/shared/jest-temp-root.js` every run; where `.claude/scripts/shared` is a link into the Praxis Hub Manager hub, not a committed directory, every checkout that runs Jest — CI included — needs that link or a copy of the file, or Jest fails to load `globalSetup`; removing the two keys undoes it.
**An offer, never a silent write.** A decline changes nothing and is not re-asked in the same run. Run `--wire --dry-run` first to name the file that would change, then `--wire` on acceptance. Report the helper's `status` as returned, never re-derived:
| `status` | Report |
|---|---|
| `wired` | The file changed; both hooks name the helper; relay `note` (the hub-link dependency) |
| `unchanged` | Already wired; nothing written |
| `conflict` | A config that already sets `globalSetup` or `globalTeardown` is never overwritten: name each key in `conflicts`, relay `message` (how to call `setup()`/`teardown()` from the project's own hooks) |
| `manual` | Cannot edit safely (TypeScript config, a spread, `rootDir`, several config files, a `package.json` `jest` value that is not an object): relay `message`, naming the two keys to add |
| `no-config` | No Jest config and no `package.json`: say so; nothing written |
| `error` | A read or write of the config failed (unreadable or locked file): relay `message`; nothing more written |
| `would-wire` | `--dry-run` only: the file that would change, and `note` |
#### Tooling Verification and Guided Install (#2858)
**Runs once, after selection completes, over every selected suite.** Not per answer, and not mid-loop.
**The requirement set comes from the registry, never from this spec.** Each harness entry may carry `requires[]`; each requirement names an `id`, a `kind` (`package`, `browser`, `driver`, `system`), and optionally a `check` command and an `install` command. Resolve `requires[]` for every selected suite through the **merged** registry.
**An absent `requires[]` means there is nothing to check — it is NOT an all-clear.** Report *no requirements declared*, never *verified*.
**Verification delegates; it does not re-implement detection.**
| Harness | Check |
|---|---|
| **Playwright-family** (any entry whose `id` names Playwright) | Invoke `/playwright-check`. On a reported problem, **offer** `/playwright-check --fix` and run it **only on acceptance** |
| Every other harness | **Generic presence check**: run each requirement's `check` command; a zero exit is present, non-zero is missing |
**`/playwright-check` reads `package.json`, and the boundary matters.** It answers for the npm-based ports (`ts-playwright`, `js-playwright`) and reports `NO_PACKAGE_JSON` for the Java, Kotlin, .NET and pytest ports, a non-answer, **not** a clean result. Where it cannot answer, fall through to the generic presence check over that entry's `requires[]` and say which path produced the verdict.
**A requirement with no `check` command is reported UNVERIFIED, never assumed present.**
**Guided install — one confirmed step at a time.** For each missing requirement, show the **exact command** from the registry's `install` field, **verbatim** — never paraphrased, never reconstructed — take **one confirmation per step** via `AskUserQuestion`, run it, then **re-check** that requirement before moving to the next. The user **may decline any step**; the flow continues to the next requirement.
**A requirement with no `install` command is handed to the user:** report its `id` and `kind`, say no install command is declared, and **never invent one**.
**Install failure disposition — the harness stays declared.** A failed install does **not** undo the selection.
1. Report the failure with the **exact retry command**.
2. Write the suite with `execution: "manual-only"` and `note: install pending` naming the requirement that failed.
3. The rendered `## Framework` table of `Project/Test-Strategy.md` **shows it as pending**.
**`manual-only`, not `gate`:** a suite whose binary never installed would fail **every sub-issue** at **Step 4f**. Declining a step reaches the same disposition.
**The pending state is temporary by construction** — `/charter --refresh` re-checks it (Step 5c) and offers to restore `gate`.
#### Deployment Platform (Q3a — conditional)
**Trigger:** deployable project from Q3 — web framework (React, Next.js, Express, Flask, Rails, Django, etc.), frontend build tool, Docker, or a description containing "web app", "API", "service", "site".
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
1. Write `deploymentTarget` to `framework-config.json`: Vercel → `"vercel"`, Railway → `"railway"`, DigitalOcean → `"digitalocean"`, Render → `"render"`, Other/Not decided → `"other"`, Self-hosted/Not applicable → `null`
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
   Add the skill name to `framework-config.json` → `projectSkills` (additive merge, sorted alphabetically).
3. Query `recipe-tech-mapping.json` for deployment recipes matching the platform and display them
#### Complexity-Triggered Questions
| Trigger | Follow-Up |
|---------|-----------|
| **Web app** | "Will users need to log in?" / "What data will you store?" |
| **API service** | "Who will consume this API?" |
| **Multi-user** | "What access levels are needed?" |
| **Data handling** | "Any sensitive/personal data?" / "Compliance requirements?" |
| **External integrations** | "What external services?" / "Any constraints?" |
**Max 1-2 complexity questions.**
#### Companion Projects (Conditional — ask only on a signal)
**Ask only when a trigger signal is present.**
| Signal | How to check |
|---|---|
| `.gh-pmu.json` lists more than one repository | Read `repositories[]`; length > 1 |
| The working tree has multiple git remotes | `git remote` returns more than one name |
| A sibling project is named in the Q1 or Q3 answer | The answer text names another repository or product |
**No signal → ask nothing.**
**On a signal, ask:** *"Are there companion repositories or project boards this project works alongside — ones worth searching for context, or filing issues against?"* Record each answer through `registerCompanion` (Step 5 above), not by writing the table by hand.
`searchable` and `fileIssues` are asked separately and default to **false**.
**Direction is asked alongside them (#3422):** `upstream` (this project consumes the companion), `downstream` (the companion consumes this project) or `bidirectional` (both). Pass the answer as `entry.direction`. A skipped answer leaves the cell **empty** — never write a default; an empty cell reads as `bidirectional` and is prompted again by `/charter --refresh`. Prior-art sweep: an upstream hit is evidence, a downstream hit is impact (`prior-art-sweep.json` `companionRepos.directionTreatment`).
#### Dynamic Follow-Up Generation
Analyze baseline answers for gaps/ambiguities; simple projects 0-1 follow-ups, complex 2-4; skip questions already answered indirectly.
| Project Complexity | Total Questions |
|--------------------|-----------------|
| Simple (CLI, utility) | 4 essential only |
| Medium (web app, API) | 4-6 questions |
| Complex (multi-service) | 6-8 questions |
#### Review Mode Question (Always Asked)
**ASK USER (single-select via AskUserQuestion):** "What review mode should be used for this project?" — Solo (single developer; skip team-oriented criteria) · Team (Recommended; 2-10 developers; include priorities, dependencies) · Enterprise (large teams; all criteria plus risk assessment and compliance).
**Default:** "team" (no selection, or non-interactive).
**After answer:** write `reviewMode` to `framework-config.json` (lowercase: "solo", "team", or "enterprise"); confirm with a mode-specific explanation.
#### Domain Profiling Question (Conditional)
**Trigger:** Any project type except documentation-only.
**Step 1: Auto-detect relevant domains** from tech stack and project type answers:
| Project Signal | Pre-check Domains |
|----------------|------------------|
| Web app / frontend / API | Security, Accessibility, SEO, API-Design |
| Multi-service / distributed | Observability, Contract-Testing |
| Stores personal data / compliance | Privacy |
| Multi-language / international | i18n |
| Performance-sensitive | Performance |
| Chaos/resilience mentioned | Chaos |
| Automated testing mentioned | QA-Automation |
**Step 2: ASK USER (multi-select via AskUserQuestion):** "Which domain review criteria should auto-apply to this project? Pre-checked domains are based on your tech stack." Present all 11 domains with pre-checked ones based on auto-detection.
**Step 3: After answer:**
1. Write `activeDomains` array to `framework-config.json` (lowercase domain IDs: `"security"`, `"accessibility"`, `"seo"`, `"privacy"`, `"observability"`, `"i18n"`, `"api-design"`, `"performance"`, `"chaos"`, `"contract"`, `"qa"`)
2. Report: `"Active domains: {list}. These auto-apply to /review-issue; /code-review applies them only when --with is passed."`
   **Name the commands, do not say "review commands" (#2810).** `/review-issue` reads `activeDomains` additively via `resolveAutoInclusion`; `/code-review` consults the key only inside its Step 5a `--with` path.
3. **Test-scaffold pointer (#4419):** run `node .claude/scripts/shared/lib/test-scaffold-pointer.js` and print its output as one line after the report (active testing domains the `test-scaffold` skill covers, only when installed on disk). No output → print nothing; never compose the line or domain list here.
**Step 4: Charter refresh** (`/charter --refresh`): Re-evaluate: compare `activeDomains` with auto-detection from the updated tech stack. After writing any change, print the test-scaffold pointer as Step 3 item 3 does.
**Step 5: Charter update** (`/charter --update`): Allow adding/removing active domains via multi-select. After writing, print the test-scaffold pointer as Step 3 item 3 does.
#### Artifact Generation from Answers
**Answer-to-Artifact Mapping:**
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
1. Create lifecycle directory structure, with a `.gitkeep` in every directory created — git does not track an empty directory (#3678):
   ```bash
   mkdir -p Project Construction/Test-Plans Construction/Design-Decisions Construction/Tech-Debt Construction/Reports/Daily-Logs Construction/Reports/Stats Transition
   touch Project/.gitkeep Construction/Test-Plans/.gitkeep Construction/Design-Decisions/.gitkeep Construction/Tech-Debt/.gitkeep Construction/Reports/Daily-Logs/.gitkeep Construction/Reports/Stats/.gitkeep Transition/.gitkeep
   ```
2. Generate CHARTER.md. **Required structure (#2379, #3643 contract):**
   - **Title (line 1):** read the `title` block of `.claude/metadata/charter-contract.json` (#3515) and write `title.form` with `{name}` replaced by the interactive `name` answer; line 1 must match `title.pattern`. Any other form breaks the charter title contract. The title is a generation requirement only (`title.role`): it is never an input to whether a charter is filled.
   - **Exactly these sections, in this order:** Vision, Problem Statement, Target Users, Tech Stack, Key Entities, In Scope, Out of Scope and Companion Repositories — the contract's `requiredSections` then its `optionalSections`. **No section the contract lists in `retiredSections`** — the board, not the charter, holds current work.
   - **`## Tech Stack`:** a `| Layer | Technology |` table of technology **names**, from the Q3 answer, with no version (Artifact voice rule).
   - **`## Key Entities`:** an `| Entity | Location |` table (`keyEntities.tableHeader`) with at least one row — the Location cell holds the path or paths counted. **No Count column**: counts are derived when shown (`charter-entities.js`), never stored.
   - **No count and no version anywhere in the file** — the contract's `storedValues` rule, applied by `charter-template.js` `checkContractShape()`.
   - **Never in a charter: board and VCS state** — issue counts, board column membership, issue-number lists, commit counts relative to a base branch, and branch-tracker sub-issue state. The board is the live system of record, and a copy is stale within a day (#2931).
3. Generate the `Project/` documents — `Architecture.md`, `Constraints.md`, `Test-Strategy.md` — **in intent voice per the Artifact voice rule at the head of Inception Mode**; no other lifecycle directory is created (#3650). Problem Statement and Target Users are written into `CHARTER.md`.
4. Create Construction/README.md
5. Create Transition/ artifacts (Deployment-Guide, Runbook, User-Documentation)
   - Offer the project `.npmrc` per **Project `.npmrc` Offer** (#3016). At inception the trigger is the Q3 answer or a harness-selection suite, never a filesystem read.
6. Use "TBD" for sections without answers. **Separately**, use `TBD` for detail not supplied by an answer and unobservable because nothing is installed yet — see the Artifact voice rule.
7. Commit all artifacts: "Initialize project charter and lifecycle structure"
**Note:** Directories are created after questions, so an abandoned flow leaves none orphaned.
### /charter --update
**Step 1:** Read current CHARTER.md (it holds Problem Statement and Target Users)
**Step 2:** Ask what to update (Vision, Problem Statement, Target Users, Tech Stack, Scope, Active Domains, Deployment Target). Active Domains is edited as the Domain Profiling flow describes (Step 5 there).
**Step 3:** Apply updates, sync to CHARTER.md if vision changes, update Last Updated date. **An update keeps the contract shape (#3643):** it writes no count, no version and no removed section — no Count column or number in Key Entities, Tech Stack as technology names only, no `retiredSections` entry. **Never in a charter: board and VCS state** — issue counts, board column membership, issue-number lists, commit counts relative to a base branch, and branch-tracker sub-issue state. The board is the live system of record, and a copy is stale within a day.
**Step 4:** If Tech Stack modified, trigger skill and recipe suggestions (NEW items only). Also detect new default skills not in current `projectSkills` (`defaultSkills` in `.claude/metadata/skill-keywords.json`) — copy them from `{frameworkPath}/.claude/skills/` and add them additively to `projectSkills`.
**Step 4b:** Deployment Target selected → read `deploymentTarget`; if changing platforms, remove the old deployment skill directory from `.claude/skills/` and copy the new one from `{frameworkPath}/.claude/skills/<skill-name>/`; update `deploymentTarget` and `projectSkills` (remove old, add new). No previous target → fresh install (copy skill, add to `projectSkills`).
**Step 5 — Companion project management (`--register-proj`, `--deregister-proj`, `--list-proj`):** each flag runs **only this step** — never the Step 2 section menu — whether typed alone or after `--update` (`## Arguments`). `--deregister-proj <owner/name>` takes the repo on the command line; when it is omitted, **ASK USER** for it. Delegate to `.claude/scripts/shared/lib/companion-projects.js`: read `CHARTER.md`, call the helper (it never writes), write the returned content back.
| Argument | Helper call | Behavior |
|---|---|---|
| `--register-proj` | `registerCompanion(content, entry)` | `action: "added"` or `"updated"`. A duplicate `repo` **updates in place** |
| `--deregister-proj` | `deregisterCompanion(content, repo)` | `action: "removed"`, or `ok:false` + `action: "not-found"` |
| `--list-proj` | `formatCompanionList(listCompanions(content))` | Prints the registry; prints an explicit empty-registry line when none |
**`--register-proj` asks for direction (#3422)** — `upstream`, `downstream` or `bidirectional` — when registering a companion and when updating one, and passes it as `entry.direction`; re-registering a repo updates its direction in place. Rows the call does not change keep their cell: an empty cell stays empty, never filled with a default.
**Do NOT restate the helper's validation, dedupe, or removal rules here.** Report `errors[]` verbatim and stop — an `ok:false` result means nothing was written.
**Reachability is checked, and failure is not fatal.** Call `verifyReachability(repo)` before registering. `verified:false` → register anyway and report the returned `label` (`unverifiable — <reason>`) alongside the entry. Never drop the registration on a failed check, nor report an unchecked repo as reachable (rule 01).
### /charter --refresh
**`--dry-run`:** run every analysis step below — codebase comparison, the derived counts, the legacy-shape repair (`--plan`: every lossless step, table rewrite and deletion it would perform), the shape step, the harness-selection delta — report what each would change, and **write nothing**: no merge, no commit, no edit to CHARTER.md or a `Project/` document, no offer applied.
**Step 1:** Verify `.claude/skills/codebase-analysis/SKILL.md` exists, then load it.
**If skill missing:** `codebase-analysis skill not installed. Install via Praxis Hub Manager or ask user to install.` -> **STOP**
**Step 2:** Analyze codebase
**Step 3:** Compare with the existing CHARTER.md and `Project/` documents, identify differences. Locate each `Project/` document with `node .claude/scripts/shared/lib/charter-shape.js --locate <Architecture.md|Constraints.md|Test-Strategy.md>`: `legacy: true` → report its `message` (it names `/charter --refresh`, whose repair moves the file) and do not read the old path
**Step 4:** Present diff, ask for confirmation
**Step 5:** Merge changes into CHARTER.md — no commit here; Step 7 offers one commit for the whole run (#3659)
**Step 5a — Derived counts (#3644):** show the same block bare `/charter` shows, derived from the refreshed charter:
```javascript
const { extractEntities, deriveEntityCounts, formatCountsBlock } = require('.claude/scripts/shared/charter-entities.js');
const block = formatCountsBlock(deriveEntityCounts(extractEntities(fs.readFileSync('CHARTER.md', 'utf8'))));
```
Show `block` (`Key Entities — counts (derived now, not stored)`). Information, not a check — a row shown as not counted names its reason. **Nothing writes the block to a file.** **#2379:** CHARTER.md keeps its contract title (`title.form`, line 1 matching `title.pattern`) and its `## Key Entities` table; with no table, say there is nothing to count.
5a-ii. **Legacy-shape repair: the lossless steps (#3648).** No prompt — they lose nothing:
```bash
node .claude/scripts/shared/lib/charter-shape.js --repair
```
It runs `LOSSLESS_STEPS` in order and reports each by id: `charter-sections` (Problem Statement and Target Users copied from `Inception/Charter-Details.md` into `CHARTER.md` after Vision; Companion Repositories promoted to `##`), `project-documents` (`Architecture.md`, `Constraints.md`, `Test-Strategy.md` moved from `Inception/` to `Project/` — `git mv` for a tracked file, a plain move otherwise), `inventory-notes` (every explanatory note in a Key Entities or Tech Stack cell copied to `Project/Architecture.md § Inventory Notes`, keyed by entity or layer name — the tables are untouched) and `key-decisions` (Charter-Details.md Key Decisions copied to `Construction/Design-Decisions/`). Report each step's `message`; a repaired project reports `already repaired`, and a partial repair resumes at the first step not done.
- **`missing`** (no `Charter-Details.md`, or it lacks the section): neither section is written; report both as missing and name `/charter --update` to fill them.
- **`collision`**: a `Project/` file the step would overwrite is left as it is and nothing is moved over it. **ASK USER** for another destination inside the project, then re-run with `--destination <file>=<path>` (e.g. `--destination Architecture.md=Project/Architecture-Inception.md`); `inventory-notes` reports `blocked` until `Architecture.md` has moved. A `key-decisions` collision (its dated file already exists) is resolved the same way with `--destination Key-Decisions=<path>`; `--today` accepts only a `YYYY-MM-DD` date.
These steps neither rewrite a table nor delete anything. Under `--dry-run`, run `--plan` instead (Step 5a-iii) — `--repair` writes.
**Step 5a-iii — Legacy-shape repair: table rewrite and deletions, on consent (#3654).** Read the plan (writes nothing):
```bash
node .claude/scripts/shared/lib/charter-shape.js --plan
```
- **Table rewrite** (`rewrite`): when `rewrite.changed`, show each table's `before` and `after` as **BEFORE / AFTER** — Key Entities to `Entity | Location` (the paths counted and any exclusion kept; the Count column and cell prose removed), Tech Stack cells reduced to technology names. Proposed, never applied silently. **ASK USER**; only on consent run `charter-shape.js --rewrite-tables`. It copies cell notes to Inventory Notes first; `blocked` → report it, rewrite nothing. A declined rewrite leaves both tables as they are, and detection keeps reporting them.
- **Section order** (`reorder`, #3711): the contract's `requiredSections` are also an order. A charter carrying them out of it raises a `section-order` shape finding on the Charter Health row, and `reorder.changed` is true here. Show `reorder.before` and `reorder.after` as **BEFORE / AFTER** heading lists and name `reorder.moved` (the fewest sections that restore the order). Lossless: sections move whole, and an optional or unknown section moves with the one it follows. **ASK USER**; only on consent run `charter-shape.js --reorder-sections`. A declined reorder leaves CHARTER.md as it is, and the finding stays.
- **Deletions** (`deletions.items`): list every item — each legacy charter section and each remaining `Inception/` file — with its **length** (`lines`, `bytes`) and where its content went: `derived`, `moved` or `nowhere`, with its `detail`. A file the disposition table does not name has **no destination**: name it as such, never drop it silently. **The Architecture section is checked by content, not by heading (#3710):** each paragraph of the legacy section, normalized for whitespace, emphasis and backticks, must appear in `Project/Architecture.md`. Only then is it `moved`; otherwise it is `nowhere`, its `detail` names each uncovered paragraph by its leading text (`N of M paragraphs not found …`) — report that list — and it is refused until covered. **ASK USER** which to delete (one multi-select question; nothing is pre-selected), then run `charter-shape.js --delete <id,id,…>` with exactly the consented ids. Report `deleted`, `kept`, each `refused` reason (an id not in the plan, or an item whose content has not reached its destination) and each `failed` removal with its reason (#3703). A declined item is left in place; `Inception/` is removed only when empty (`inceptionRemoved`).
Under `--dry-run`, report the whole `--plan` output — `lossless.steps` (each `would` or `already`), the table and section-order BEFORE / AFTER and every deletion item — ask nothing and write nothing.
5b. **Charter shape (#3418):** bring an over-grown CHARTER.md back to the summary shape. Measure, then propose — never write before consent.
```bash
node .claude/scripts/shared/lib/charter-shape.js --propose
```
The target shape is `TARGET_SHAPE` in that helper — the contract's `requiredSections`. **`inShape: true`, or no CHARTER.md:** report the one-line `summary` and write nothing. Otherwise report each finding: In Scope bullets over `SHAPE_THRESHOLDS.inScopeBulletWords` or longer than one sentence, exclusion phrases inside In Scope bullets, and a Current Focus version older than the latest tag (`staleness.verifiable: false` → say no tag could be read, never "stale"). Current Focus is a retired section (#3643); the legacy-shape repair above removes it on consent. The In Scope item count is **informational, never a finding** — the 3–5 count in Q4 is for a v1 charter.
**The proposal** (`proposal`): each In Scope bullet cut to one line naming its capability; In Scope is a short list of broad founding capabilities. Exclusions are moved to Out of Scope. Every cut carries a disposition — report each:
| Disposition | Meaning |
|---|---|
| `pointer` | Already held by CHANGELOG.md, a PRD, a design decision, a proposal or a `Project/` document — named in the report, **nothing copied** |
| `relocate` | Found nowhere else — moved to its named destination (rationale → `Construction/Design-Decisions/charter-scope-notes.md`, release history → `Construction/Design-Decisions/charter-history-notes.md`) |
| `moved` | An exclusion, moved to the charter's Out of Scope |
**A cut a contract test pins (#3456).** Every cut also carries `pinnedBy`: each test whose leading comment block declares `@subject CHARTER.md` and that holds a string literal — unescaped, at least `MIN_PINNED_LITERAL` characters — occurring in the text the cut removes. When it is non-empty, report the warning **beside the cut's disposition**, naming each test and its literal, e.g. `pointer · ⚠ pinned by tests/unit/design-of-record.test.ts: "Design of record: …"`. **Advisory:** a pinned cut is still proposed, nothing blocks on it, and an empty `pinnedBy` prints nothing.
**`proposal.audit.unaccounted` must be empty before anything is offered** — restore each listed sentence or give it a destination, then re-run.
**Show the diff** of CHARTER.md and of every file in `proposal.relocations`, then **ASK USER** to apply. Apply only on confirmation; on decline change nothing. Under `--dry-run` report and stop. There is no regeneration step: the scope check reads CHARTER.md directly, so an applied change takes effect at once.
**Step 5c — Re-apply selection against the delta (#2853).** Refresh acts on what *changed*, never on the whole declaration.
**Newly-gained pairs only.** Compare the *(language × role)* pairs the tech-stack analysis detected against the suites already in `testing.suites[]`. A pair with no suite triggers selection **for that pair alone**. A pair that already has one is **never re-prompted and never overwritten**.
**Orphaned suites are reported, never removed.** A suite whose `match[]` matches zero files in the current tree is reported by suite `id`, its `role`, and the `match[]` globs that matched nothing. **No language field is read or derived** (#2849 puts no language on a suite). Removal is never automatic.
**A record with no `match[]` is excluded from the orphan report** — that is the "none applicable" record selection writes.
**An absent role is reported, and selection runs for it.** A language present in the stack whose `unit` or `e2e` role has neither a suite nor a "none applicable" record is named, and **selection runs** for that pair. Refresh never passes over an absent role in silence.
**Suites marked `install pending` are re-checked, and a success OFFERS the flip back (#2858).** Re-run that harness's verification — `/playwright-check` for the Playwright family, the generic `requires[]` presence check otherwise:
- **Now present** → **offer** to flip `execution` back to `gate` and clear the note. Offer, never apply: restoring a suite to the gate set changes what fails `/work` Step 4f on every subsequent sub-issue.
- **Still failing** → the suite **remains `manual-only`**, the note is kept, and the still-missing requirement is named with its retry command.
This is the only step that clears a pending suite.
**An existing `e2e` suite with no `sweep` key is OFFERED `sweep: false` (#3026).** **Offer, never apply**, via `AskUserQuestion`, stating the same cost and coverage loss the selection question states (including the never-runs-during-`/work` case for a scoped-skip harness). **Only on confirmation** write `sweep: false` through `framework-config.js`; **declining changes nothing**. A suite that already carries `sweep` — `true` or `false` — is never offered.
**An existing Go suite with no `sweepSelect` is OFFERED the Go selector (#4742).** Without one its per-change runs never narrow. Read `setSweepSelect(process.cwd(), 'recommended', { dryRun: true })` and take each `changed` entry whose `to` names `select-go-packages.js`. **Offer, never apply**, per suite via `AskUserQuestion`, stating the entry's `sweepSelectLimits` and each `warnings` entry naming the suite. **Only on confirmation** call `setSweepSelect(process.cwd(), 'recommended', { only: ['<suite id>'] })`; declining changes nothing. Under `--dry-run`, list the suites and ask nothing.
**The diff is four-way, and every difference names the source that disagrees.** Compare `testing.suites[]` (via `framework-config.js`) against: the rendered `## Framework` table of `Project/Test-Strategy.md`; any legacy `verificationCommands`; and the manifest script block read in Extraction Step 2a — `package.json` `scripts`, `Makefile`, `pyproject.toml`, CI workflow.
- A manifest command **no suite declares** is reported as an **undeclared candidate** and is **never written automatically** — a command appearing in CI is evidence, not a decision.
- **An alias is a difference, not a duplicate.** `npm run e2e` and `npx playwright test` may name one suite two ways. Report the disagreement and let the user say which is canonical.
- Writes happen **only on confirmation**, and a confirmed write goes to `testing.suites[]` through the helper — **never to `verificationCommands`**, which stays a **read-only comparison** source here (#2850; an existing key is read as legacy by `resolveSuites`).
- **A difference whose only disagreeing source is the legacy `verificationCommands` key is reported in one line, naming the key as legacy and read-only, and is never offered via `AskUserQuestion` (#3448).**
- **Refresh prompts only for the differences this section names:** an undeclared candidate, an alias, an `e2e` suite with no `sweep`, a Go suite with no `sweepSelect`, and an `install pending` suite that now installs. Every other difference is reported, not asked.
**This is the only hook that reaches an already-complete charter**.
**Step 5f — Companion table gaps (#3422):** **every run**, prompt for **every empty cell in the companions table, in any column** — Direction, Board, Responsibility, Relationship and the rest — read from the helper, never by parsing the table here:
```javascript
const { emptyCompanionCells } = require('.claude/scripts/shared/lib/companion-projects.js');
const gaps = emptyCompanionCells(fs.readFileSync('CHARTER.md', 'utf8')); // [{repo, name, column}]
```
A filled cell — `bidirectional` included — is **never prompted**. Ask one companion at a time via `AskUserQuestion`, naming its empty columns. **Write only on acceptance**, through `registerCompanion` with the answered fields; a **declined cell is left empty**, so it is prompted again on the next `--refresh`. Under `--dry-run`, list the gaps and ask nothing.
**Step 5d — Report directories (#2925):** when `Construction/Reports/Daily-Logs` or `Construction/Reports/Stats` is absent, offer to create the absent ones; create them only on acceptance, each with its `.gitkeep` (`Construction/Reports/Daily-Logs/.gitkeep`, `Construction/Reports/Stats/.gitkeep`) so the empty directory can be committed (#3678), else change nothing.
**Step 5e — Project `.npmrc` (#3016):** when the trigger in **Project `.npmrc` Offer** holds and the file is absent, make the offer; an existing file is left alone without comment.
**Step 6:** Trigger skill and recipe suggestions. Copy new `defaultSkills` (`.claude/metadata/skill-keywords.json`) not in `projectSkills` from `{frameworkPath}/.claude/skills/`, add them additively, and report additions. If tech stack changed, trigger keyword-based skill suggestions (NEW items only).
**Step 6a — Active domains and test-scaffold pointer (#4419):** after Step 6, re-evaluate `activeDomains` as Domain Profiling Step 4 does, then print the test-scaffold pointer as Domain Profiling Step 3 item 3 does — every refresh, changed or not (Step 6 may have installed the skill).
**Step 7 — Commit offer (#3659):** the last refresh step — after Step 6 (§ Step 1 and § Step 2 below), before **Closing Cleanup**. List every path this run changed: CHARTER.md, each file the legacy-shape repair, the shape step or an accepted offer wrote, moved or deleted, `framework-config.json`, each skill copied into `.claude/skills/`, an accepted `.npmrc`, each `.gitkeep` Step 5d created (#3678), and the retired `domain-entities.json` deletion (**Retired File Removal**). Take the list from the paths this run wrote, never from the whole tree.
- A run that changed nothing reports `nothing to commit` and asks nothing.
- Otherwise **ASK USER** via `AskUserQuestion` whether to commit the listed paths as `Charter refresh`. Accept → `git add -- <paths>`, then `git commit -m "Charter refresh" -- <paths>`; never `git add -A` or `git add .`. Decline → commit nothing and list the uncommitted paths.
- Under `--dry-run`, list the paths that would be offered and commit nothing — no question is asked.
## Step 1: Project Skills Selection
**Step 1:** Re-read `.claude/metadata/skill-keywords.json` (`defaultSkills`, `skillKeywords`, `groupKeywords`) and `.claude/metadata/skill-registry.json` (descriptions) from disk, not memory. **If `skill-keywords.json` missing:** Warn and skip (non-blocking).
**Step 1b: Load Default Skills:** add every `defaultSkills` entry to the candidate list before keyword matching. Missing or empty → continue without defaults (non-blocking).
**Step 2:** Match tech stack keywords against `skillKeywords` (case-insensitive, whole-word); 1+ match makes a candidate. A matching `groupKeywords` entry adds ALL `group.skills`. Merge with defaults; deduplicate against existing `projectSkills`. **If tech stack unknown or zero keyword matches:** present defaults only and continue.
**Step 3:** Present candidates via `AskUserQuestion` with multi-select, showing skill name and description. **Default skills are pre-selected** (users may deselect) and marked `[default]` in the description.
**Step 3b: Existing Project — Additive Merge:** present only candidates not already in `projectSkills`; none left → report and skip.
**Step 4:** Store confirmed skills in `projectSkills`, sorted, merged additively.
**Step 4b:** Deploy skills by copying from hub to project:
```bash
# For each confirmed skill:
cp -r {frameworkPath}/.claude/skills/<skill-name>/ .claude/skills/<skill-name>/
```
Skills are COPIED (not symlinked) for per-project customization; an existing skill directory is skipped.
**Step 5:** Report installed skills
## Step 2: Extension Recipe Suggestions
**Triggers:** `/charter` (creation), `/charter --update` (if Tech Stack modified), `/charter --refresh`
**Skip if:** `"extensionSuggestions": false` or no release commands installed
**Step 1:** Re-read `.claude/metadata/recipe-tech-mapping.json` from disk (not memory)
**Step 2:** Match tech stack against indicators and groupMappings
**Step 3:** Filter already-installed recipes (check extension points for content)
**Step 4: ASK USER:** list the available recipes (e.g. `nodejs-tests: Run npm test before release validation`, `dependency-audit: Check for vulnerabilities`) and ask `Install? (y/n/select)`
**Step 5:** Implement selected recipes (insert template between `USER-EXTENSION-START/END` markers)
**Step 6:** Report results
| Edge Case | Handling |
|-----------|----------|
| Extension point has content | Skip: "{point} already configured" |
| No release commands | Skip: "Extension recipes require release commands" |
| All suggestions installed | Report: "Extension recipes are up to date" |
### Step 3: Closing Cleanup
The prune is **part of** this step, and this step is **numbered** — `One task per numbered step` covers the prune, so an unpruned list surfaces as an unfinished task like any other step (#2641).
**Prune the task list** (unconditional — runs on every path, including early-exit paths where Phase 1 created tasks and the later phases never ran):
1. `TaskList` — enumerate all tasks.
2. For every task owned by this `/charter` invocation, `TaskUpdate status=deleted`.
3. Do **not** delete tasks created outside this invocation (e.g., TODOs the user added by hand).
**End of /charter Command**
