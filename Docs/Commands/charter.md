# /charter

View, create, or manage the project charter.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| *(none)* | | Show charter summary if complete, or start creation if missing/template |
| `--update` | No | Update specific charter sections through the section menu |
| `--refresh` | No | Re-extract the charter from the codebase, merge with the existing one, show the Key Entities counts derived from disk, repair a legacy-shaped charter and bring it back to summary shape |
| `--testing` | No | Run harness selection per language and role, writing `testing.suites[]` |
| `--dry-run` | No | Show what would change and write nothing. Works with `--refresh`, `--testing`, `--sweep-e2e`, `--sweep-scope`, `--ac-scope`, `--sweep-select` and `--sweep-only` |
| `--check` | No | With `--testing`: non-interactive audit for CI, ending in a `clean` or `drift` verdict |
| `--sweep-e2e on\|off` | No | Set whether every e2e suite runs in the full test sweep `/work` runs before review, without re-running selection |
| `--sweep-scope all\|touched` | No | Set whether the full test sweep runs every suite or only the suites whose files changed, without re-running selection |
| `--ac-scope paired\|default` | No | Set whether the test run `/work` makes after each acceptance criterion runs only the tests paired with the changed files, without re-running selection |
| `--sweep-select recommended\|default` | No | Set or remove the sweep selector each suite's test runner recommends, without re-running selection |
| `--sweep-only <suite-id> on\|off` | No | Set whether one suite runs only in the full test sweep, and not after each change, without re-running selection |
| `--register-proj` | No | Register a companion repository or board |
| `--deregister-proj <owner/name>` | No | Remove a companion registration; asks for `<owner/name>` if you leave it out |
| `--list-proj` | No | List registered companions with their capability flags |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

**Combining arguments:**

- `--update`, `--refresh` and `--testing` are mutually exclusive. Giving two of them is rejected with a message naming the three valid forms.
- `--dry-run` works with `--refresh`, `--testing`, `--sweep-e2e`, `--sweep-scope`, `--ac-scope`, `--sweep-select` and `--sweep-only`. Anywhere else it is rejected with a message naming those forms.
- `--ac-scope` stands alone: it runs no harness selection and combines with nothing but `--dry-run`.
- `--sweep-select` and `--sweep-only` stand alone in the same way.
- `--sweep-e2e` and `--sweep-scope` can be given together. Neither combines with `--check`.
- `--sweep-e2e`, `--sweep-scope` and `--check` used to need `--testing --dry-run` or `--testing` in front of them, and the companion flags used to need `--update`. Those longer forms still work and do exactly the same thing. The companion flags never open the `--update` section menu.
- Anything else, including a bare `update` or `refresh`, is reported as an unrecognized argument.

## Usage

```
/charter
/charter --update
/charter --refresh
/charter --refresh --dry-run
/charter --testing
/charter --testing --dry-run
/charter --testing --check
/charter --sweep-e2e off
/charter --sweep-e2e on
/charter --sweep-scope all
/charter --sweep-scope touched
/charter --ac-scope paired
/charter --ac-scope default
/charter --sweep-select recommended
/charter --sweep-select default
/charter --sweep-only <suite-id> on
/charter --sweep-only <suite-id> off
/charter --register-proj
/charter --deregister-proj owner/name
/charter --list-proj
```

## Key Behaviors

- **Charter is mandatory.** If `CHARTER.md` is missing or still contains template placeholders, creation starts automatically — there is no skip option. Placeholders are `{Capitalized Words}`, `{lowercase-kebab}`, `{{UPPER_SNAKE}}`, or `TODO: Fill in`; braces that appear only inside code blocks or inline code (JSON examples, `{frameworkPath}`) are not treated as placeholders. The placeholders found are listed when creation starts.
- **Inception mode** (new project): asks questions covering vision, problem, tech stack, scope, testing harnesses, deployment platform, review mode, and active review domains. Generates `CHARTER.md` plus the `Project/` documents (`Architecture.md`, `Constraints.md`, `Test-Strategy.md`).
- **Inception artifacts are written in intent voice.** No code exists yet on this path, so nothing it writes may claim to have detected anything — each one records what the project *will* use, sourced from your answers. The charter's Tech Stack table comes from the tech-stack answer alone, as technology names, and uses `TBD` for any stack detail that answer did not supply rather than guessing. This is separate from the `TBD` used for questions you skipped: that covers an unanswered question, this covers a detail that is unobservable because nothing is installed yet.
- **Extraction mode** (existing project): loads the `codebase-analysis` skill, analyzes source code, presents findings for confirmation, then generates charter artifacts from the analysis. Artifacts here are observations, so a "detected" or "found via `<file>`" claim is permitted — each must trace back to a file that was actually read. Test commands found in `package.json` scripts, `Makefile`, `pyproject.toml` or CI workflows are shown with the file they came from and pre-filled into harness selection. If the skill is not installed the command stops and tells you to install it via Praxis Hub Manager rather than proceeding without analysis.
- After charter creation, suggests relevant skills from `.claude/metadata/skill-keywords.json` (default skills are pre-selected) and installs confirmed selections. Also suggests matching extension recipes.
- **Companion direction.** Each companion repository in the charter records a **Direction**: `upstream` (this project consumes it), `downstream` (it consumes this project) or `bidirectional`. It is asked when the charter is created and by `/charter --register-proj`, and `--list-proj` shows it. A companion with no direction is treated as `bidirectional` and shown as undeclared. The prior-art search uses it: a hit in an upstream companion is evidence the work may already exist there; a hit in a downstream companion is recorded as impact (who must react), never as proof the work is done.
- **Refresh fills companion gaps.** Every `/charter --refresh` asks about each empty cell in the Companion Repositories table, in any column. Nothing is written unless you answer; a skipped cell stays empty and is asked again next time, so a companion with no project board is asked for one on each refresh.
- **Charter shape step (`/charter --refresh`).** A charter tends to grow: In Scope bullets become paragraphs. Refresh measures CHARTER.md against the summary shape — In Scope bullets that run past a word threshold or a second sentence, exclusion wording ("stays out of scope") inside an In Scope bullet, and, on a legacy charter, a release named in a retired section that is older than the latest tag — then proposes a slimmed charter: one line per In Scope item, a short list of broad founding capabilities, with exclusions moved to Out of Scope. A section the charter contract retired is removed by the legacy-shape repair, with your consent. Text it cuts is pointed to where it already lives (CHANGELOG.md, a PRD, a design decision, a proposal, a `Project/` document) rather than copied, or relocated to a notes file under `Construction/Design-Decisions/` when it lives nowhere else — never dropped silently. You see the diff and nothing is written until you confirm. A cut whose text a contract test pins (a test declaring `@subject CHARTER.md` that quotes the removed text) is flagged beside its disposition, naming the test and the quoted text, so you can decline the cut, retarget the test, or accept knowingly; the warning is advisory. The number of In Scope items is reported but never flagged. A charter already in shape gets a one-line report. Add `--dry-run` to run every refresh analysis and write nothing. Scope checks themselves run automatically when work is created (`/proposal`, `/enhancement`, `/create-prd`, `/create-backlog`, `/add-story`) and in the review charter-alignment criterion.
- **Section order and safe deletions (`/charter --refresh`).** The charter's sections have a set order; a charter out of it (for example Key Entities after Out of Scope) is reported on the Charter Health row, and refresh shows the current and corrected heading lists and offers to reorder. Each section moves whole with its content unchanged, and a section the contract does not name moves with the one it follows; nothing changes unless you accept. When refresh offers to delete a legacy Architecture section, it first checks by content, not heading, that every paragraph already appears in `Project/Architecture.md`; until it does, the deletion is refused and each missing paragraph is named so you can move it first.
- Tech stack changes in `/charter --update` trigger additive skill and recipe suggestions for newly relevant items only.
- **Project `.npmrc` offer.** When the stack includes JavaScript or TypeScript and the project root has no `.npmrc`, `/charter` offers to copy the framework's project template. The template sets a `min-release-age` cooldown for new package versions and turns on `ignore-scripts`. The offer is made during Inception, during Extraction, and on `/charter --refresh` for charters created before the offer existed. The file is written only if you accept, and declining is not asked again in the same run. An existing `.npmrc` is never overwritten: `/charter` reports it and names the two keys so you can merge them by hand. This offer is the only way a project gets the file: Praxis Hub Manager does not write it and a hub upgrade does not install it. In a project chartered before the offer existed, the session-startup Supply Chain row names the missing file and points to `/charter --refresh`.
- **`domain-entities.json` is retired.** `/charter` no longer generates it, and the scope check reads `CHARTER.md` directly. If the generated file is present, every `/charter` mode deletes it (as does session startup) and reports `Retired file removed: domain-entities.json — commit the deletion`; commit the deletion. It was generated from the charter, so nothing is lost. Only the generated copy — the one carrying `"generatedFrom": "CHARTER.md"` — is deleted; a file of that name you wrote yourself is left alone. The charter stores no counts: bare `/charter` and `/charter --refresh` show each Key Entities row counted from disk at that moment, and nothing writes the counts to a file.
- **Test-scaffold pointer.** After `/charter` writes active domains — at inception, `--update` or `--refresh` — it prints one line naming the active testing domains the `test-scaffold` skill covers, only when that skill is installed. Every `/charter --refresh` re-evaluates active domains and prints the pointer whether or not they changed, since the refresh may just have installed the skill.

## Harness Selection

Harness selection replaces the old "testing framework" and "test command" questions. It runs during charter creation for every code project, and on demand with `/charter --testing`.

- **One question per language or platform, per role.** For each detected language (and each detected platform, such as `mobile`) and each role it has options for (`unit`, `e2e`), you pick from the merged harness registry — the shipped registry plus your project's local one. Locally contributed options are labeled `local`; platform rows are labeled as platforms. A platform is only asked about for the roles it declares.
- **Mobile is only offered when there is evidence of a mobile project**: at Inception, a tech-stack answer naming React Native, Flutter, Expo, iOS, Android or "mobile app"; otherwise an `app.json`, `pubspec.yaml` or `AndroidManifest.xml` on disk. Mobile options are never pre-selected.
- **Selection is mandatory.** An empty answer is rejected and the question is asked again. Accepted answers are a listed harness, **None of these**, or **none applicable**. "None applicable" is recorded as a manual, not-run suite so the answer is kept rather than lost. A role with no known harness still asks, offering only the last two choices.
- **Defaults are armed only on clear evidence** — when exactly one harness matches a detect signal (for example `pytest.ini`), and the evidence is shown beside the default.
- **"None of these"** asks for the assurance tier — `script`, `golden` (both run at the verification gate, with the command you supply) or `manual` (declared but not run) — and offers to save the harness to `.claude/local-metadata/test-harnesses.json` for reuse.
- Answers are written to `framework-config.json` `testing.suites[]`. `/charter` no longer writes `verificationCommands`; an existing key is left in place and still read.
- **Each suite is written with a `concurrency` field** — `exclusive` for an `e2e` suite, `parallel` for every other role. It says where a `/work` run of several issues may run the suite: `parallel` suites run inside each member's worktree, `exclusive` suites wait and run once on your branch after the members have merged back, so a browser-bound or port-bound suite never runs twice at once and is never skipped. Selection never asks; edit the value by hand if an e2e suite really can run in parallel.
- Skipped selection is reported with its reason: a non-code project (documentation, config, terraform, ansible), or a detected language with no harness available for a role.
- **`Project/Test-Strategy.md`'s Framework table is generated from `testing.suites[]`** — one row per suite with role, harness, command and execution — and marked as generated. A suite left out of the full sweep is shown as *not swept*, or as *never runs during `/work`* when it is also skipped for changed files.

### E2e Suites and the Full Sweep

Before an issue moves to review, `/work` runs every test suite in full (the "full sweep"). End-to-end suites are usually the slowest tests and often need a browser, device or emulator, so running them for every issue is expensive.

- **After you pick an e2e harness, `/charter` asks whether its suite joins the full sweep**, recommending **Don't sweep**. The question states what each answer costs, and that the suite still runs whenever its own files change.
- **Some e2e harnesses never run for changed files** (WebdriverIO, Detox, Appium, Maestro, and the Java, Kotlin and .NET e2e harnesses). Under "Don't sweep" they would never run during `/work`, and the question says so.
- Your answer is saved on the suite as `sweep: true` or `sweep: false`. Harnesses for other roles don't ask.
- **`/charter --sweep-e2e on` or `off`** changes the answer for every e2e suite at once, without re-running selection.
  - Running it again changes nothing, and each suite is reported by id as changed or unchanged.
  - Manual-only e2e records are left alone and named.
  - With no e2e suites it writes nothing and says so.
  - With `--dry-run` it shows what would change.
  - A missing or unknown value is rejected with the valid form.
- **`/charter --sweep-scope all` or `touched`** decides which suites the full sweep runs. `all`, the default, runs every suite. `touched` runs only the suites whose file patterns match a file the issue changed, which makes the sweep faster.
  - Before switching to `touched`, `/charter` warns about any suite whose patterns match only test files, naming it. Such a suite would be skipped when an issue changes source files but not their tests. The warning does not stop the change.
  - The previous and new value are reported, or `unchanged` if it was already set. `all` is saved explicitly rather than by removing the setting.
  - With `--dry-run` it shows what would change. A missing or unknown value is rejected with the valid form.
- **`/charter --sweep-only <suite-id> on` or `off`** sets one suite to run only in the full sweep, for a suite too slow to run after each change. `<suite-id>` is the suite's `id` in `framework-config.json`.
  - `on` changes that suite alone. `/work` then skips it after each acceptance criterion and in the checks before merge-back, so a regression only it catches shows up at the full sweep. A suite that was left out of the sweep is put back in, and the report says so, since it would otherwise never run.
  - `off` restores the per-change setting of the suite's harness. A suite that matches no harness in the registry is refused, and you edit its `scoped` block by hand. `off` does not change whether the suite is in the sweep.
  - Running it twice gives the same result. With `--dry-run` it shows what would change. A missing or unknown value, an undeclared suite id and a manual-only suite are rejected.
- **`/charter --ac-scope paired` or `default`** decides what `/work` runs after each acceptance criterion. `paired` runs only the tests whose file names pair with the changed source files, plus any changed test file; the full sweep before review still runs everything it ran before. `default` goes back to the earlier behavior.
  - `paired` is set on every suite whose test runner supports pairing (Jest, Vitest, `node --test` and pytest); other suites are left unchanged and named. A suite that already has its own selector command keeps it. Manual-only suites are named and left alone.
  - `default` removes the paired setting, so the suite falls back to its sweep selector, if it declares one, or else to its changed files.
  - A change with no paired test, or a project without the pairing conventions, runs the changed files as before and says why.
  - A warning names each suite that cannot run its paired tests: one whose scoped test command has no `{files}` placeholder, and one with no scoped test command whose full command matches none of the forms known to accept a file list (pytest's, or a command you edited). After each acceptance criterion such a suite runs its changed files instead. A suite with no scoped test command whose full command does match a known form is not named: its paired tests run in that runner's file-argument form.
  - Each suite is reported as changed or unchanged. Running it twice gives the same result. With `--dry-run` it shows what would change. A missing or unknown value is rejected with the valid form.
- **`/charter --sweep-select recommended` or `default`** sets the sweep selector on suites you have already declared, without re-running selection. A sweep selector narrows the full sweep to the tests related to the changed files.
  - `recommended` sets the selector the harness registry recommends on every suite whose harness has one and which declares none. A suite with no scoped test command also gets the by-path form of its full command, when that command has a known one; otherwise it is named, and runs in full until it declares a scoped test command.
  - Each suite left unchanged is named with the reason: its own selector, a directory other than the project root, manual-only, or no recommendation. No question is asked, so the report states each affected runner's limits.
  - `default` removes a sweep selector only where it equals the recommended command for that suite's harness. A selector command of your own is never touched, and the scoped test command is left in place, since the paired tests use it too.
  - Running it twice gives the same result. With `--dry-run` it shows what would change. A missing or unknown value is rejected with the valid form.

### Per-AC Paired Tests, the Sweep Selector and the Jest Temp Root

Up to three more questions can follow a harness pick. Each is an offer: nothing is written unless you accept.

- **Run paired tests per AC.** After you pick a harness whose runner supports pairing (Jest, Vitest, `node --test` and pytest unit harnesses), `/charter` asks whether `/work` should run only the paired tests after each acceptance criterion. **Run paired tests per AC** is recommended; **Keep the default** writes nothing. The question explains the effect: after each criterion `/work` runs the tests whose file names pair with each changed source file, plus any changed test file; a change with no pair, or a project without those naming conventions, runs the changed files as today and says why; the full sweep before review still runs its full selection. The paired tests run through the suite's scoped test command; a suite without one runs them in its runner's known file-argument form — Jest by path (`--runTestsByPath`), Vitest with coverage off, `node --test` as given. A suite whose full command matches none of those forms (pytest's, or one you edited), or whose command has no `{files}` placeholder, runs its changed files instead, and the question says so. Change it later with `/charter --ac-scope paired|default`. A harness that does not support pairing is not asked.
- **Run the paired tests of an `npm test` suite.** A suite whose full command is `npm test` cannot take a list of test files, so its paired tests would be appended to `npm test` unchecked. When the `test` script in `package.json` is exactly `jest`, `vitest run` or `node --test` (with or without `npx`) and there is no `pretest` or `posttest`, `/charter` offers to give the suite that runner's file-argument form as its scoped test command — after you choose paired tests, at selection or with `/charter --ac-scope paired`. The command is written only if you accept.
- **Select related tests for the sweep.** After you pick a harness for which the harness registry recommends a sweep selector, `/charter` offers it for the full sweep. **Select related tests for the sweep** makes the full sweep before review run only the tests the selector relates to the changed files — and the per-AC run too, unless the suite takes the paired tests above. **Keep the full suite** writes nothing. When the full suite runs anyway depends on the selector, and the question says which applies. The shipped Jest selector runs it, and says why, after a change to `package.json`, a lockfile or a Jest or Babel config file, a deleted file, a Jest failure, or Jest not being found. For any other selector the sweep itself falls back to the full suite when the selector cannot be run, exits with an error, prints output the sweep cannot read, or answers `full`; which changes make it answer `full` is up to that selector. The question also states the selector's own limit. A declined offer is not asked again in the same run.
  - The shipped Go selector is recommended by the Go harnesses (`go test`, integration, subprocess end-to-end and vet). It runs the packages that hold the changed files and the packages that import them, and after a change to `go.mod`, `go.sum`, a workspace file or any file that is not Go source, or a Go file it cannot place in a package, it runs the full suite and says why; the subprocess end-to-end entry also does so for any change outside `e2e/`. After each acceptance criterion a change that reaches no file the suite matches (documents alone, say) does not run it, except a `go.mod`, `go.sum` or workspace file change, a fixture under `testdata/`, a file a package embeds (`go:embed`) or a C, assembly or other source `go build` compiles into a package, which run it in full; the full sweep still runs it. A Go suite gets no scoped test command: `/work` builds it from the full `go test` or `go vet` command, and a suite whose full command is neither runs in full until it declares one.
  - The shipped Jest selector is recommended by the Jest unit harnesses. It asks Jest's import graph, so a test that reads a changed file with `fs` is not related to it; a project whose tests read fixtures that way should keep the full suite or write its own selector.
  - No Vitest selector ships, so Vitest harnesses are offered nothing: no Vitest command takes a list of changed files and lists their related test files without running them (`vitest related` runs them, and `vitest list` takes no list of changed files). A Vitest suite runs in full at the sweep unless it declares its own selector.
  - A harness in your local registry can recommend its own selector with `sweepSelect` (the command, with `{files}`) and `sweepSelectLimits` (one sentence on what it misses). A harness with no recommendation is asked nothing, except one you declared locally whose full command runs Jest, which is offered the Jest selector.
  - On acceptance, a suite with no scoped test command also gets one: the by-path form of its full command (for `npx jest`: `npx jest --coverage=false --runTestsByPath {files}`), which the sweep uses to run the selected tests. `{files}` is never appended to the full command, because Jest reads a trailing argument as a pattern and a test path containing a pattern character would never run. A suite whose full command matches no known form gets the selector but no scoped command, and the offer says the sweep runs that suite in full until it declares one.
  - A suite that already declares its own sweep selector is not offered one, and its selector is never replaced.
  - **Monorepo limit:** a suite that declares a `cwd` other than the project root (a monorepo package or a workspace project) is offered no shipped sweep selector, whatever the runner, because the sweep runs the selector in that `cwd`, where the selector's path and the project-root-relative changed files do not resolve. Such a suite runs in full at the sweep unless it declares its own selector.
  - To set or remove the selector on suites you already declared, use `/charter --sweep-select recommended|default`.
- **Give each Jest run its own temp directory (Jest only).** After you pick a Jest harness, `/charter` offers — once per project, since the Jest config is the project's — to wire the framework's per-run temp root into your Jest config. **Give each Jest run its own temp directory** makes the framework's helper your Jest `globalSetup` and `globalTeardown`; **Leave the Jest config as it is** changes nothing. With it wired, each run gets one temp directory (`TEMP`, `TMP` and `TMPDIR` point at it), so fixture directories and the caches of any Jest runs your tests start land there and are removed when the run ends, whether it passed or failed; the run's own Jest cache stays where it is. The question also names the dependency this adds: Jest then loads `.claude/scripts/shared/jest-temp-root.js` on every run, so where `.claude/scripts/shared` is a link into the Praxis Hub Manager hub rather than a committed directory, every checkout that runs Jest — CI included — needs that link or a copy of the file, or Jest fails to load `globalSetup`. Removing the two keys undoes it. A declined offer is not asked again in the same run.
  - A config that already sets `globalSetup` or `globalTeardown` is never overwritten; the keys are named, with how to call the helper from your own hooks.
  - A config that cannot be edited safely (a TypeScript config, a spread, `rootDir`, several config files, or a `package.json` `jest` value that is not an object) is left alone, naming the two keys to add by hand.
  - A config that is already wired is reported as unchanged. With no Jest config and no `package.json`, nothing is written and `/charter` says so. A failed read or write of the config is reported and nothing more is written.
  - A Jest suite that runs from a directory other than the project root does not trigger the offer.

### Tooling Verification and Guided Install

After selection completes, the tooling each selected harness requires (packages, browsers, drivers, system libraries, as declared in the registry) is checked:

- Playwright harnesses are checked with `/playwright-check`, offering `/playwright-check --fix` on a problem. Where it cannot answer (non-npm Playwright ports), and for every other harness, each requirement's declared check command is run.
- A harness that declares no requirements is reported as *no requirements declared*, not as verified. A requirement with no check command is reported as unverified.
- For each missing requirement, the exact install command from the registry is shown and run only after you confirm, then re-checked. You may decline any step. A requirement with no declared install command is named for you to install yourself.
- If an install fails or is declined, the harness stays selected but is written as a manual-only suite with `note: install pending`, shown as pending in the Framework table, and the retry command is reported. This keeps a missing binary from failing unrelated work at the verification gate.
- When you confirm a harness that Extraction mode detected (from spec files or the dependency manifest), the same verification runs — spec files and manifest entries show intent, not that the tooling is installed.

### Dry Run and CI Check

- `/charter --testing --dry-run` runs selection to completion and writes nothing. It shows the `testing` block that would be written, a diff against the current `framework-config.json`, each write that was suppressed, and where each registry option came from (shipped, local, hidden, shadowed, or unknown).
- `/charter --testing --check` never prompts (`--testing --dry-run --check` also works). It compares the current declaration against the registry and the detected language/role pairs, reports newly gained pairs with no suite and suites that no longer match any files, and ends in a `clean` or `drift` verdict with every difference named. For CI, `.claude/scripts/shared/charter-testing-audit.js` computes the same audit and exits `0` on clean, `1` on drift.
- The check also warns, by suite name, when an e2e suite left out of the full sweep isn't run by any GitHub Actions workflow either, or when there are no workflows at all. Such a suite runs neither during `/work` nor in CI. The warning never changes the verdict or the exit code, and other CI systems aren't checked.

## Refresh and Testing

`/charter --refresh` re-applies harness selection against what changed rather than re-asking everything:

- Only newly gained language/role pairs are asked about; an existing suite is never re-asked or overwritten. A newly selected harness gets the same paired-tests, sweep-selector and Jest temp-root offers as at creation. A language whose `unit` or `e2e` role has neither a suite nor a "none applicable" record is named and selection runs for it.
- Suites whose file patterns match nothing are reported, never removed.
- A Go suite with no sweep selector is offered the Go selector, one suite at a time. Nothing changes unless you confirm.
- Suites marked `install pending` are re-checked; if the tooling is now present you are offered the option to restore them to the verification gate, otherwise the missing requirement and retry command are reported.
- An e2e suite created before the sweep question existed (it has no `sweep` setting) is offered `sweep: false`. Nothing changes unless you confirm, and a suite that already has an answer is not asked again.
- `testing.suites[]` is compared against the Framework table, any legacy `verificationCommands`, and commands found in manifests and CI workflows. Every difference names its source. Undeclared commands and aliases are reported, and nothing is written without confirmation. A difference found only in the legacy `verificationCommands` key is reported in one line as legacy and read-only, never asked about. Refresh asks only about undeclared commands, aliases, an e2e suite with no `sweep` setting, a Go suite with no sweep selector, and an `install pending` suite that now installs; every other difference is reported.
- A hand edit to the generated Framework table is reported, naming `framework-config.json` as the authority, and the table is re-rendered only on confirmation.
