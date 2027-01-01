// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * test-runner.js — suite resolution, scoped routing, sweep sets, run
 * classification (#2852).
 *
 * PURE. This helper runs nothing and spawns nothing: it turns a declaration
 * into invocation sets and classifies an exit code. The caller owns the
 * processes, and the rule owns what blocks `in_review` (#2857 AC2). Keeping
 * the decision here and the action there is what makes "prerequisite failed"
 * testable without a subprocess.
 *
 * The command line (#3880), `test-runner.js scoped --files <changed...>`,
 * runs each suite's per-AC selector — never a test — and prints the plan
 * `scopedPlan` builds from the results. The selector spawn is runner-probe.js's
 * `runSelectorCommand`, injected, so this module still spawns nothing itself.
 * `test-runner.js sweep --files <changed...>` (#4130) is the Step 4f sweep:
 * it runs each `sweepSelect` selector and every phase of every run, through
 * runner-probe.js's `runSelectorCommand` and `runPhaseCommand`, injected the
 * same way, and prints one report of `classifyRunResult()` verdicts.
 *
 * ONE BUILT-IN SELECTOR, OPT-IN AND PER-AC ONLY (#4164). A suite may name
 * `scopedSelect: "paired"` in place of a command: `pairedSelection()` maps
 * each changed source to its stem-paired tests by the coverage audit's
 * conventions, reading the tree and spawning nothing. It is never a default,
 * and `sweepSelect`, the Step 4f sweep and Tier 1 never read it.
 *
 * ONE SHAPE, WHATEVER THE DECLARATION FORM. `resolveSuites` desugars the
 * `testCommand` string and the `verificationCommands` array into the same
 * suite list `testing.suites[]` produces, so no caller branches on which key a
 * project happened to use. Precedence is `testing` > `verificationCommands` >
 * `testCommand` > none, matching #2849 AC2 — the two keys are legal together,
 * so something must decide, and it is decided once here rather than per
 * caller.
 *
 * IT INVENTS NO COMMAND. Nothing declared resolves to `source: 'none'` with an
 * empty list. A substituted default is correct for Node and silently wrong for
 * Go, Rust, .NET and Python — the defect #2595 exists to prevent.
 *
 * Node built-ins and colocated files only, glob matching vendored: this
 * directory is symlinked into user projects from a hub whose `node_modules` is
 * production-only, so an undeclared external `require` crashes at module load
 * with MODULE_NOT_FOUND before argument parsing
 * (`04-deployment-awareness.md` § Runtime Dependency Contract).
 */

'use strict';

const { quoteShellPath } = require('./shell-safe.js');

/** Scoping modes that ship in v1. `filter` is reserved and deliberately absent. */
const SCOPING_MODES = Object.freeze(['path', 'package', 'none', 'custom']);

/** The mode an unrecognized or absent declaration falls back to. */
const DEFAULT_SCOPING_MODE = 'none';

/**
 * A scoped run whose selector answered `mode: full` (#4270): built over the
 * touched tree, never labeled as the full suite. Its report is finished by
 * `selectorFullReport` once the run's command is known.
 */
const SELECTOR_FULL_NARROWED = 'selector-full-narrowed';

/**
 * A selector-full-narrowed fallback's report finished to say what the run
 * does (#4270), so the report and the command agree: a narrowed run names its
 * files and leaves the full suite to the Step 4f sweep; a run that cannot
 * narrow says it is the suite's full command; `files` null (nothing ran)
 * names the narrowing alone. `tier` names the run: `scoped` a per-AC run,
 * `sweep` the Merge-Back Review Gate's Tier 1. Any other fallback unchanged.
 */
function selectorFullReport(fallback, tier, files, narrowed) {
  if (fallback.fallback !== SELECTOR_FULL_NARROWED) return fallback;
  const run = tier === 'sweep' ? 'Tier 1 run' : 'per-AC run';
  let tail;
  if (!files) tail = `this ${run} narrows to the changed files this suite matches, and the full suite is left to the Step 4f sweep`;
  else if (narrowed) tail = `this ${run} narrows to the changed files it names (${files.join(', ')}), and the full suite is left to the Step 4f sweep`;
  else tail = `this suite's command has no placeholder to narrow with, so this ${run} runs the full suite`;
  return { ...fallback, report: `${fallback.report}; ${tail}` };
}

/**
 * A fallback's report for a run that executes the suite's `full` command: a
 * full run is never labeled `touched tree` (#4742).
 */
function fullRunSelection(fallback) {
  return { ...fallback, mode: 'full', report: fallback.report.replace(/^touched tree — /, 'full — ') };
}

/**
 * Vendored glob matcher, derived from the one `scope-drift-check.js` carries
 * (#2418); the two differ since #3407 fixed the segment handling here.
 *
 * Supports literals, `*` and `?` within a segment and `**` across whole
 * segments — the whole pattern set a `match[]` entry uses. Brace expansion and
 * negation are NOT supported; if a caller ever needs them, switch this helper rather than
 * re-introducing an external dependency that cannot resolve from the hub.
 */
function globToRegex(pattern) {
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i += 2;
        if (pattern[i] === '/') {
          // Zero or more WHOLE segments (#3407): `.*` here would also match
          // a prefix of the next segment's name.
          re += '(?:.*/)?';
          i++;
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
        i++;
      }
    } else if (c === '?') {
      // One character within a segment — never a regex quantifier (#3407).
      re += '[^/]';
      i++;
    } else if ('.+^$()|{}[]\\'.includes(c)) {
      re += '\\' + c;
      i++;
    } else {
      re += c;
      i++;
    }
  }
  re += '$';
  return new RegExp(re);
}

function globMatch(filePath, pattern) {
  return globToRegex(pattern).test(filePath);
}

/**
 * The first token of a suite command — the runner the gate would spawn (#3012).
 *
 * Pure string parsing, so it lives here beside the classification it informs;
 * `runner-probe.js` is the sibling that resolves the token on PATH. A quoted
 * first token (a path with spaces) is returned without its quotes.
 *
 * @param {string} command
 * @returns {string|null}
 */
function firstToken(command) {
  if (typeof command !== 'string') return null;
  const s = command.trim();
  if (s === '') return null;
  const quote = s[0] === '"' || s[0] === "'" ? s[0] : null;
  if (quote) {
    const end = s.indexOf(quote, 1);
    return end > 1 ? s.slice(1, end) : s.slice(1) || null;
  }
  return s.split(/\s+/)[0];
}

/**
 * Files from `changedFiles` that any of the suite's `match[]` patterns cover
 * and none of its `exclude[]` patterns do (#3258). A broad match such as
 * `tests/**\/*.test.js` can overlap another suite's files; `exclude` keeps a
 * suite from being handed a file it does not run, so a runner configured to
 * skip it never reports "no tests found" as a failure.
 */
function filesForSuite(suite, changedFiles) {
  const patterns = Array.isArray(suite.match) ? suite.match : [];
  const excluded = Array.isArray(suite.exclude) ? suite.exclude : [];
  return changedFiles.filter((f) => patterns.some((p) => globMatch(f, p)) && !excluded.some((p) => globMatch(f, p)));
}

/** A suite the gate never invokes at any scope. */
function isManualOnly(suite) {
  return suite && suite.execution === 'manual-only';
}

/** The two concurrency values a suite may declare (#3132). */
const CONCURRENCY_VALUES = Object.freeze(['parallel', 'exclusive']);

/** Roles whose suites are exclusive unless the suite says otherwise. */
const EXCLUSIVE_BY_ROLE = Object.freeze(['e2e']);

/**
 * Whether a suite may run inside a concurrent member's worktree (#3132).
 *
 * `parallel` runs per member in the worktree; `exclusive` is deferred to the
 * tracker branch after the group's merge-back. Absent → the role default:
 * `e2e` is exclusive (a host-bound run from two worktrees at once collides on
 * ports, browsers and fixtures), everything else is parallel.
 *
 * An invalid declaration is `{value: null, source: 'invalid'}`, never
 * `parallel`: the schema refuses the value at write time, and a config that
 * bypassed it must not be rewarded with the permissive default (Negative
 * Test Scenario 6).
 *
 * @returns {{value: 'parallel'|'exclusive'|null, source: 'declared'|'role-default'|'invalid', error?: string}}
 */
function resolveConcurrency(suite) {
  const declared = suite ? suite.concurrency : undefined;
  if (declared === undefined) {
    const role = suite && suite.role !== undefined ? suite.role : 'unit';
    return { value: EXCLUSIVE_BY_ROLE.includes(role) ? 'exclusive' : 'parallel', source: 'role-default' };
  }
  if (CONCURRENCY_VALUES.includes(declared)) {
    return { value: declared, source: 'declared' };
  }
  return {
    value: null,
    source: 'invalid',
    error: `Suite "${suite.id}" declares concurrency ${JSON.stringify(declared)} — expected "parallel" or "exclusive"; not run, not deferred, and never defaulted to parallel.`,
  };
}

/**
 * Whether a suite reads files across the whole repository rather than only
 * the files it matches (#3856): a spelling sweep, a contract test that
 * enumerates every command spec. Declared by the project as `wholeRepo: true`.
 */
function isWholeRepo(suite) {
  return Boolean(suite) && suite.wholeRepo === true;
}

/**
 * Whether a parallel suite is held back from a worktree as whole-repo (#3856).
 * A sparse worktree lacks the files outside its cone, and a suite that reads
 * the whole repository passes there without checking them. `sparse` is the
 * caller's statement about the worktree: `false` (a full checkout) runs the
 * suite in place; `true` or unstated defers it, since a worktree not known to
 * be full may be missing files — the guard fails safe.
 */
function deferredAsWholeRepo(suite, sparse) {
  return isWholeRepo(suite) && sparse !== false && resolveConcurrency(suite).value === 'parallel';
}

/**
 * Split suites by where they may run (#3132). Manual-only and invalid suites
 * are in neither set, and named, so nothing leaves the report silently. A
 * whole-repo suite counts as exclusive unless the worktree is stated full
 * (#3856, deferredAsWholeRepo).
 *
 * @param {object[]} suites
 * @param {{sparse?: boolean}} [opts]
 * @returns {{parallel: object[], exclusive: object[], manualOnly: string[],
 *   invalid: Array<{suiteId: string, declared: *, error: string}>, warnings: string[]}}
 */
function partitionByConcurrency(suites, { sparse } = {}) {
  const out = { parallel: [], exclusive: [], manualOnly: [], invalid: [], warnings: [] };
  for (const suite of suites) {
    if (isManualOnly(suite)) {
      out.manualOnly.push(suite.id);
      continue;
    }
    const concurrency = resolveConcurrency(suite);
    if (concurrency.source === 'invalid') {
      out.invalid.push({ suiteId: suite.id, declared: suite.concurrency, error: concurrency.error });
      out.warnings.push(concurrency.error);
      continue;
    }
    (concurrency.value === 'exclusive' || deferredAsWholeRepo(suite, sparse) ? out.exclusive : out.parallel).push(suite);
  }
  return out;
}

/** A suite's working directory, with absent and the project root reading the same. */
function suiteCwd(suite) {
  const cwd = typeof suite.cwd === 'string' ? suite.cwd.trim() : '';
  return cwd === '' || cwd === '.' || cwd === './' ? null : cwd;
}

/**
 * Merge runs that would execute the same commands in the same directory
 * (#3025).
 *
 * The harness registry gives `js-jest` and `ts-jest` the same `npx jest`, so a
 * project with both languages declares two gate suites with one command, and
 * an uncollapsed set runs it twice. The key is the exact command sequence plus
 * `cwd` — no whitespace or argument normalization, since a near-match is a
 * different command the project declared on purpose.
 *
 * A merged run keeps `suiteId` (the first contributing id) beside `suiteIds`,
 * so readers of the single id keep working, and keeps each suite's `kind` in
 * `suites[]` rather than taking the first one's. Every merge is named in
 * `collapsed`, so no declared suite disappears from the report.
 *
 * @param {object[]} runs - Runs carrying `suiteId`, `cwd` and `kind`
 * @param {(run: object) => string} commandKey - The run's command sequence
 * @param {(into: object, from: object) => void} [mergeExtra] - Per-shape merge
 * @returns {{runs: object[], collapsed: {suiteIds: string[]}[]}}
 */
function collapseRuns(runs, commandKey, mergeExtra = () => {}) {
  const byKey = new Map();
  const out = [];
  for (const { kind, ...run } of runs) {
    const key = JSON.stringify([commandKey(run), run.cwd]);
    const existing = byKey.get(key);
    if (existing) {
      existing.suiteIds.push(run.suiteId);
      existing.suites.push({ id: run.suiteId, kind });
      mergeExtra(existing, run);
      continue;
    }
    const merged = { ...run, suiteIds: [run.suiteId], suites: [{ id: run.suiteId, kind }] };
    byKey.set(key, merged);
    out.push(merged);
  }
  const collapsed = out
    .filter((run) => run.suiteIds.length > 1)
    .map((run) => ({ suiteIds: run.suiteIds.slice() }));
  return { runs: out, collapsed };
}

/** A template carrying none of these expands to itself, so it does not narrow. */
const PLACEHOLDER_RE = /\{(?:files|dir|stem|package)\}/;

/**
 * Expand `{files}`, `{dir}`, `{stem}` and `{package}` into a command string.
 *
 * Every substituted value goes through `quoteShellPath`, which REJECTS shell
 * metacharacters rather than escaping them. A rejection the caller can see and
 * report beats a command that merely looks composed — the value comes from
 * `git diff` output, which is attacker-influenced in any repository that takes
 * contributions. A path carrying only a space, brackets or parentheses
 * (`pages/[id].tsx`, `docs/My Notes.md`, `app/(auth)/page.tsx`) is legitimate
 * and is emitted as one double-quoted word (#3742, #3749);
 * `sanitizeShellArg`'s strict set rejected it.
 *
 * A placeholder is validated only when the template uses it (#3750): an unused
 * `{stem}` of `.gitignore` (empty) or `~tmp` must not reject a `{files}`-only
 * run whose every substituted value is safe.
 *
 * @throws {Error} From `quoteShellPath`, when a used value is not shell-safe.
 */
function expandPlaceholders(template, files) {
  const first = files[0] || '';
  const slash = first.lastIndexOf('/');
  const base = first.slice(slash + 1);
  const dot = base.lastIndexOf('.');

  const values = {
    files: () => files.map((f) => quoteShellPath(f, 'changed file')).join(' '),
    dir: () => quoteShellPath(slash === -1 ? '.' : first.slice(0, slash), 'directory'),
    stem: () => quoteShellPath(dot === -1 ? base : base.slice(0, dot), 'stem'),
    package: () => quoteShellPath(first.split('/')[0] || '', 'package'),
  };

  const cache = {};
  return template.replace(/\{(files|dir|stem|package)\}/g, (_m, name) => {
    if (!(name in cache)) cache[name] = values[name]();
    return cache[name];
  });
}

/**
 * The longest command line the platform's shell accepts, or null for none
 * worth enforcing (#3778).
 *
 * Callers spawn these commands with `shell: true`. On win32 that is cmd.exe,
 * which refuses a line over 8,191 characters with "The command line is too
 * long." and exit 1 — before any test starts. POSIX shells are bounded by
 * ARG_MAX (hundreds of KB to MB), far past any selection, so no limit is
 * declared there and nothing is split.
 */
const COMMAND_LINE_LIMITS = Object.freeze({ win32: 8191 });

/**
 * Head-room under the limit for the wrapper Node adds around a `shell: true`
 * command on win32 (`/d /s /c "…"`), so a split invocation stays under the
 * limit as cmd.exe counts it, not only as this helper does. Measured (#3855):
 * with no shim the longest accepted command was 8,152 characters, 39 short.
 */
const SHELL_WRAPPER_RESERVE = 40;

/**
 * Head-room for a `.cmd` shim re-expanding the line (#3855). `npx jest …`
 * runs `npx.cmd`, whose last line is `"%NODE_EXE%" "%NPX_CLI_JS%" %*`: the
 * re-expanded line carries both paths, and its length depends on where Node
 * is installed. A fixed, conservative reserve rather than a measurement — an
 * extra part costs seconds, a refused one fails the sweep.
 */
const CMD_SHIM_RESERVE = 512;

/**
 * cmd.exe's refusals of an over-limit line, as it prints them: the line
 * itself ("The command line is too long.") and a `.cmd` shim's re-expanded
 * line ("The input line is too long.", exit 255 — #3855).
 */
const TOO_LONG_RE = /The (?:command|input) line is too long\./i;

/**
 * The other message a shim prints for a re-expanded line it cannot hold
 * (#3855). It is also cmd.exe's answer to ordinary bad syntax, so it names a
 * refusal only for a command already over the budget.
 */
const SYNTAX_REFUSAL_RE = /The syntax of the command is incorrect\./i;

function commandLineLimit(platform = process.platform) {
  return Object.prototype.hasOwnProperty.call(COMMAND_LINE_LIMITS, platform) ? COMMAND_LINE_LIMITS[platform] : null;
}

/**
 * The longest command `expandChunked` builds on a platform: the limit less
 * the wrapper and shim reserves, or null where no limit applies (#3855).
 */
function commandLineBudget(platform = process.platform) {
  const limit = commandLineLimit(platform);
  return limit === null ? null : limit - SHELL_WRAPPER_RESERVE - CMD_SHIM_RESERVE;
}

/**
 * Expand a `{files}` template into as many commands as the platform's
 * command-line limit needs (#3778).
 *
 * Under the limit, or where no limit applies, this is exactly one
 * `expandPlaceholders` call. Over it, the files are cut into consecutive,
 * order-preserving groups, each expanding under the limit, so every file runs
 * once and no command is one the shell will refuse. A single file too long
 * on its own still gets its own command: the split cannot shorten it, and
 * `classifyRunResult` names the refusal rather than calling it a test failure.
 *
 * A template using `{dir}` or `{package}` gets one command per distinct value,
 * each over that value's files, so no changed directory is left out (#4742).
 * Within one such group only `{files}` is split: the other placeholders come
 * from the group's first file.
 *
 * @throws {Error} From `quoteShellPath`, when a value is not shell-safe.
 * @returns {{command: string, files: string[]}[]}
 */
function expandChunked(template, files, platform) {
  return scopeGroups(template, files).flatMap((group) => chunkToLimit(template, group, platform));
}

/**
 * `files` grouped by the value each gives the template's `{dir}` and
 * `{package}`, in first-seen order; one group when it uses neither.
 */
function scopeGroups(template, files) {
  const used = ['dir', 'package'].filter((name) => template.includes(`{${name}}`));
  if (used.length === 0) return [files];
  const groups = new Map();
  for (const file of files) {
    const slash = file.lastIndexOf('/');
    const value = { dir: slash === -1 ? '.' : file.slice(0, slash), package: file.split('/')[0] };
    const key = JSON.stringify(used.map((name) => value[name]));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  return [...groups.values()];
}

/**
 * Why `template` cannot be scoped over `files`, or null: a file at the project
 * root is in no `{package}`, which would otherwise expand to its own name.
 */
function packageless(template, files) {
  const root = template.includes('{package}') ? files.find((f) => !f.includes('/')) : undefined;
  return root === undefined ? null : `{package} names no directory for ${root}`;
}

/** expandChunked's split of one group at the platform's command-line limit (#3778). */
function chunkToLimit(template, files, platform) {
  const whole = expandPlaceholders(template, files);
  const budget = commandLineBudget(platform);
  if (budget === null || whole.length < budget || !template.includes('{files}')) {
    return [{ command: whole, files }];
  }
  // Each further file adds one separator plus its quoted form per `{files}`.
  const perFile = template.split('{files}').length - 1;
  const groups = [];
  let current = [];
  let length = 0;
  for (const file of files) {
    if (current.length === 0) {
      current = [file];
      length = expandPlaceholders(template, current).length;
      continue;
    }
    const added = perFile * (1 + quoteShellPath(file, 'changed file').length);
    if (length + added >= budget) {
      groups.push(current);
      current = [file];
      length = expandPlaceholders(template, current).length;
    } else {
      current.push(file);
      length += added;
    }
  }
  if (current.length > 0) groups.push(current);
  return groups.map((group) => ({ command: expandPlaceholders(template, group), files: group }));
}

/**
 * Resolve a project's declaration into a normalized suite list.
 *
 * @param {string} [cwd] - Project root
 * @returns {{suites: object[], source: 'testing'|'verificationCommands'|'testCommand'|'none'|'unreadable',
 *            sweepScope: string, error?: string}}
 *   `unreadable` (#3266): framework-config.json exists but cannot be parsed.
 *   It is never `none` — "nothing declared" is reported only for a valid
 *   file that declares nothing — and `error` carries the parse error.
 */
function resolveSuites(cwd = process.cwd()) {
  // Function-scoped, deliberately: framework-config.js requires THIS module
  // from inside `resolveVerificationCommands`, so a top-level require in
  // either direction would be a load-time cycle leaving one module
  // half-initialized for the other.
  const { read, normalizeSuite } = require('./framework-config.js');
  const fs = require('fs');
  const path = require('path');

  const NONE = { suites: [], source: 'none', sweepScope: 'all' };

  let config;
  try {
    config = read(cwd);
  } catch (err) {
    // An absent file is a project that declares nothing; a present one that
    // will not parse is a broken declaration, and must block, not pass.
    if (!fs.existsSync(path.join(cwd, 'framework-config.json'))) return NONE;
    return { suites: [], source: 'unreadable', sweepScope: 'all', error: err.message };
  }
  if (!config) return NONE;

  const testing = config.testing;
  if (testing && Array.isArray(testing.suites) && testing.suites.length > 0) {
    return {
      suites: testing.suites.map(normalizeSuite),
      source: 'testing',
      sweepScope: testing.sweepScope || 'all',
    };
  }

  const declared = config.verificationCommands;
  if (Array.isArray(declared)) {
    const commands = declared.filter((c) => typeof c === 'string' && c.trim() !== '');
    if (commands.length > 0) {
      return {
        suites: commands.map((full, i) => normalizeSuite({
          id: `verification-${i}`,
          full,
          // A shorthand declares no file scope, so it covers everything.
          match: ['**'],
        })),
        source: 'verificationCommands',
        sweepScope: 'all',
      };
    }
  }

  const single = config.testCommand;
  if (typeof single === 'string' && single.trim() !== '') {
    return {
      suites: [normalizeSuite({ id: 'testCommand', full: single, match: ['**'] })],
      source: 'testCommand',
      sweepScope: 'all',
    };
  }

  return NONE;
}

/**
 * Route a changed-file set to the suites that cover it.
 *
 * @returns {{runs: object[], collapsed: {suiteIds: string[]}[], unmatched: string[],
 *            reason: string|null, notRun: {suiteId: string, reason: string}[],
 *            warnings: string[]}} `notRun` names each suite a placeholder
 *   expansion error skipped (#3175), and each selector-declaring suite
 *   whose selector fell back with no touched file to fall back to (#3407).
 *   `reason` is
 *   `'no-suites-matched'` when nothing ran (`'matched-suites-skipped'` when
 *   the matched suites were all skipped by `onScoped`, `'selected-none'` when
 *   a selector reached a suite and chose no test) — which must stay distinguishable
 *   from "everything passed", since both are an empty result and conflating
 *   them is a silent skip. Suites whose scoped command and `cwd` match share
 *   one run carrying every id and the union of their files (#3025).
 *   `selections` (#3318) — selector results keyed by suite id, as Step 4f
 *   passes them to `sweepInvocations` — narrows a selector-declaring suite to
 *   the tests its selector chose; each run then carries `selection` and an
 *   empty selection is listed in `selectedNone`. Absent, nothing changes.
 *   A `{files}` expansion longer than `platform`'s command line (#3778) is
 *   split into consecutive runs, each with its own `files` and a
 *   `chunk: {index, of}`; callers already run every entry of `runs`.
 *   `selectionTier` (#3880) names the tier `selections` were built at:
 *   `scoped` (default — the per-AC run) or `sweep` (merge-back Tier 1), so a
 *   suite is reached only by a selector of that tier.
 *   `sparse` (#3856) states whether the worktree is a sparse checkout; with
 *   `inWorktree`, a `wholeRepo` suite is deferred as exclusive (source
 *   `whole-repo`) unless `sparse` is `false`.
 *   `exists` (#4034) says whether a changed file is still present; a deleted
 *   one is left out of every placeholder expansion, and a suite whose every matched
 *   file was deleted is listed in `selectedNone` instead of run. Absent,
 *   every changed file is taken as present.
 *   `excludeWorktrees` (#4089) states the run is launched from the project
 *   root, where kept `.tmp-wt-*` worktrees sit: each unnarrowed run appends
 *   its suite's declared `worktreeExclude`. A narrowed run names its files and
 *   is untouched; absent or false — a member's in-worktree run — nothing is.
 *   `owed` (#4742) names suites that run their full command when no changed
 *   file matches them, or when their own command would narrow to the matched
 *   files: deferredInvocations' cannot-narrow suites.
 *   `root` (#4795) is where the pairing conventions are read: at the sweep tier
 *   a test suite's `{files}` command (testCommandNonTest) runs full unless
 *   every file it would be handed, and no selector chose, is a test by them.
 */
function scopedInvocations({ suites = [], changedFiles = [], inWorktree = false, sparse, selections, selectionTier = 'scoped', platform = process.platform, exists = () => true, excludeWorktrees = false, owed = [], root = process.cwd() } = {}) {
  assertTier(selectionTier);
  const runs = [];
  const warnings = [];
  const notRun = [];
  const scopedSkipped = [];
  const matchedAny = new Set();
  // #3318: opt-in. Only a caller passing `selections` (/work Step 3) gets
  // selector-narrowed runs and a `selection` report on each run; every other
  // caller — the Merge-Back Gate, the regeneration runner — gets exactly the
  // result it got before.
  const selectionAware = selections !== undefined && selections !== null;
  const selectedNone = [];
  // Inside a member's worktree only parallel suites run (#3132). Exclusive
  // suites are returned as the deferred set the parent runs after merge-back
  // — never dropped, so a role-default e2e suite is never skipped. An
  // invalid declaration is named and is in neither set. Outside a worktree
  // nothing is partitioned and every gate suite runs, as before.
  // #3856: a whole-repo suite in a worktree that may be sparse is deferred the
  // same way — it would pass there over files the cone left out.
  const split = inWorktree
    ? partitionByConcurrency(suites, { sparse })
    : { parallel: suites.filter((s) => !isManualOnly(s)), exclusive: [], manualOnly: suites.filter(isManualOnly).map((s) => s.id), invalid: [], warnings: [] };
  const deferred = split.exclusive.map((s) => ({
    suiteId: s.id, concurrency: 'exclusive', source: deferredAsWholeRepo(s, sparse) ? 'whole-repo' : resolveConcurrency(s).source,
  }));
  const { invalid, manualOnly } = split;
  warnings.push(...split.warnings);

  for (const suite of split.parallel) {
    const files = filesForSuite(suite, changedFiles);
    const scoped = suite.scoped || {};
    let mode = scoped.mode === undefined ? DEFAULT_SCOPING_MODE : scoped.mode;
    // #3394: the suite's own declarations are honored before its selector is
    // consulted — a selector reads every changed file, so it reaches the suite
    // even when its match globs do not.
    const reached = files.length > 0 || (selectionAware && declaresSelector(suite, selectionTier));
    if (reached && !SCOPING_MODES.includes(mode)) {
      // Named, never silently skipped: an unrecognized mode is a declaration
      // the project believes is in force.
      warnings.push(
        `Suite "${suite.id}" declares unrecognized scoping mode "${mode}" — `
        + `falling back to "${DEFAULT_SCOPING_MODE}".`
      );
      mode = DEFAULT_SCOPING_MODE;
    }
    if (reached) warnings.push(...ineffectiveDeclarations(suite, mode));

    if (reached && mode === DEFAULT_SCOPING_MODE && scoped.onScoped === 'skip') {
      // #3273: matched, and skipped by its own declaration — named, so it is
      // distinguishable from a suite nothing matched. Not `notRun`, which
      // records failures to run that the merge-back gate treats as such.
      // #3300: "only in the full sweep" is true only of a swept suite; every
      // shipped harness with onScoped: skip is also sweep: false.
      files.forEach((f) => matchedAny.add(f));
      scopedSkipped.push({
        suiteId: suite.id,
        reason: suite.sweep === false
          ? 'onScoped: skip — and the suite declares sweep: false, so neither a scoped run nor the sweep runs it'
          : 'onScoped: skip — this suite runs only in the full sweep',
      });
      continue;
    }

    let fallback = null;
    if (selectionAware) {
      const picked = selectedRun(suite, selections[suite.id], changedFiles, platform, selectionTier);
      if (picked.runs) {
        // The selector read every changed file, so it reached them all.
        changedFiles.forEach((f) => matchedAny.add(f));
        runs.push(...picked.runs);
        continue;
      }
      if (picked.none) {
        // #3407: the selector read every changed file and chose nothing —
        // the files were matched, just not to any test.
        changedFiles.forEach((f) => matchedAny.add(f));
        selectedNone.push(picked.none);
        continue;
      }
      fallback = picked.fallback;
    }

    // #4742: a full answer for every package, or one saying the change reaches
    // the suite, runs it whatever its globs match — `go.mod` changes every
    // package, and tests read fixtures and embedded files. A change of documents
    // or of another language's files does neither.
    const wholeSuite = fallsBackToFull(suite, mode, fallback, selectionTier);
    // An owed suite's own placeholder command would cover only the matched files.
    const runsOwed = owed.includes(suite.id) && (files.length === 0 || PLACEHOLDER_RE.test(scoped.command || ''));
    if (runsOwed || (files.length === 0 && wholeSuite && (fallback.everyPackage || fallback.reaches))) {
      changedFiles.forEach((f) => matchedAny.add(f));
    } else if (files.length === 0) {
      // #3407: a selector reached this suite and then fell back, but there is
      // no touched tree to fall back to — so nothing ran. Named, since every
      // fallback is reported; a suite with no selector was simply not reached.
      if (fallback && declaresSelector(suite, selectionTier) && changedFiles.length > 0) {
        const reason = `${selectorFullReport(fallback, selectionTier, null).report}, and none of the changed files match this suite`;
        // `selectorFallback` (#3880): the suite was reached only through its
        // selector — a gate may treat this as advisory, since without the
        // selector it was never reached at all.
        notRun.push({ suiteId: suite.id, reason, selectorFallback: true });
        warnings.push(`Suite "${suite.id}" was not run: ${reason}`);
      }
      continue;
    }
    files.forEach((f) => matchedAny.add(f));

    let chunks;
    let narrowed = false;
    if (wholeSuite || runsOwed) {
      chunks = [{ command: suite.full, files: files.length > 0 ? files : [...changedFiles] }];
    } else if (mode === DEFAULT_SCOPING_MODE) {
      chunks = [{ command: suite.full, files }];
    } else {
      // #4171: the paired selector's fallback is the suite's touched files,
      // never full — built as a selected run is (selectedTemplate), so a
      // registry-shaped suite with no scoped command still expands {files} —
      // in its verified file-argument form (#4170); with none, appended to
      // full unverified, and the fallback names that too.
      const pairedFallback = fallback && selectorKey(suite, selectionTier) === 'scopedSelect'
        && suite.scopedSelect === PAIRED_SELECTOR;
      let template = scoped.command || (pairedFallback && selectedTemplate(suite, files));
      if (!template && pairedFallback) {
        const form = pairedFileForm(suite, files);
        template = form.unverified;
        if (form.reason && fallback.fallback !== 'no-verified-form') {
          fallback = { ...fallback, report: `${fallback.report}; ${form.reason}` };
        }
      }
      template = template || suite.full;
      // #4034: a deleted file is still in the touched set, but a command
      // handed a missing path fails on the path itself (eslint exits 2). It
      // is left out of every narrowing placeholder ({files}, {dir}, {stem},
      // {package}); a suite whose every matched file was deleted selects
      // nothing — named, never a pass, never run.
      const present = PLACEHOLDER_RE.test(template) ? files.filter((f) => exists(f)) : files;
      if (present.length === 0) {
        selectedNone.push({
          suiteId: suite.id, report: 'selected none', reason: 'every changed file this suite matches was deleted',
          verdict: 'selected none — ran nothing, not a pass',
        });
        continue;
      }
      // A template expanding no placeholder runs the whole suite whatever
      // changed — the Merge-Back Review Gate defers such a run (#3159).
      narrowed = PLACEHOLDER_RE.test(template);
      // #4742: a file no {package} holds cannot be scoped, so the run is full.
      const unscoped = packageless(template, present) || testCommandNonTest(suite, selectionTier, template, present, root);
      if (unscoped) {
        template = suite.full;
        narrowed = false;
        warnings.push(`Suite "${suite.id}" runs its full command: ${unscoped}.`);
        if (fallback) fallback = { ...fallback, report: `${fallback.report}; ${unscoped}` };
      }
      try {
        chunks = expandChunked(template, present, platform);
      } catch (err) {
        // `notRun` is the structured record consumers read (#3175); the
        // warning is for display and its wording is not a contract.
        notRun.push({ suiteId: suite.id, reason: err.message });
        warnings.push(`Suite "${suite.id}" was not run: ${err.message}`);
        continue;
      }
    }

    chunks.forEach((chunk, i) => {
      // #4089: a whole-tree run launched from the root collects a kept
      // .tmp-wt-* worktree's tests unless the suite's own exclusion reaches it.
      const command = excludeWorktrees && !narrowed ? withWorktreeExclude(suite, chunk.command) : chunk.command;
      const run = { suiteId: suite.id, mode, command, narrowed, files: chunk.files, cwd: suiteCwd(suite), kind: suite.kind };
      if (chunks.length > 1) run.chunk = { index: i + 1, of: chunks.length };
      if (fallback) {
        const report = selectorFullReport(fallback, selectionTier, chunk.files, narrowed);
        // #4742: the suite's full command is a full run, whatever led to it.
        run.selection = partSelection(wholeSuite ? fullRunSelection(fallback) : chunk.command === suite.full ? fullRunSelection(report) : report, i, chunks.length);
      }
      runs.push(run);
    });
  }

  const merged = collapseRuns(runs, (run) => run.command, (into, from) => {
    for (const f of from.files) if (!into.files.includes(f)) into.files.push(f);
    into.narrowed = into.narrowed && from.narrowed;
  });

  return {
    runs: merged.runs,
    collapsed: merged.collapsed,
    unmatched: changedFiles.filter((f) => !matchedAny.has(f)),
    // #3300: suites that matched but were all skipped by onScoped are not
    // "no suites matched" — the two have different remedies. #3407: nor are
    // suites whose selector chose nothing; that is 'selected-none'.
    reason: runs.length === 0 && changedFiles.length > 0
      ? (scopedSkipped.length > 0 ? 'matched-suites-skipped'
        : selectedNone.length > 0 ? 'selected-none' : 'no-suites-matched')
      : null,
    deferred,
    invalid,
    notRun,
    scopedSkipped,
    manualOnly,
    warnings,
    ...(selectionAware || selectedNone.length > 0 ? { selectedNone } : {}),
  };
}

/**
 * The file-argument form each paired harness's CLI was checked to read as
 * "run exactly these files, collecting no coverage" (#4170), keyed by the
 * registry's exact `full` command. The evidence for each is recorded in
 * Construction/Design-Decisions/2026-11-30-per-ac-direct-and-paired-test-selection.md.
 * `unsafe` names a selected path the form would misread; such a path has no
 * form. pytest has none: its only coverage switch (`--no-cov`) is an error
 * where pytest-cov is absent.
 */
const PAIRED_FILE_FORMS = new Map([
  // A bare Jest argument is a regex pattern; --runTestsByPath reads a path.
  ['npx jest', { template: 'npx jest --coverage=false --runTestsByPath {files}' }],
  // Vitest filters are path substrings: literal, never missing a selected file.
  // Documentation-backed only (vitest.dev Test Filtering, config coverage.enabled):
  // never run against a real Vitest, which this repository does not install.
  ['npx vitest run', { template: 'npx vitest run --coverage.enabled=false {files}' }],
  // Node 21+ reads each --test argument as a glob.
  ['node --test', { template: 'node --test {files}', unsafe: /[[\]*?{}]/, misreads: 'node --test reads each argument as a glob' }],
]);

/**
 * The verified `{files}` template for a `full` command alone (#4210), or
 * `null` when `full` matches no verified harness file-argument form. This is
 * the value /charter's Jest Sweep Selector offer writes as `scoped.command`
 * for a suite that has none; never `"<full> {files}"`, which Jest reads as
 * regex patterns. It does not check selected paths: a form's `unsafe`
 * characters are checked per run by pairedFileForm.
 */
function verifiedFileForm(full) {
  const form = fileFormEntry(full);
  return form ? form.template : null;
}

/** The `full` spellings that run the `test` script of package.json. */
const NPM_TEST_COMMANDS = Object.freeze(['npm test', 'npm run test', 'npm t']);

/**
 * The verified `{files}` template for a suite whose `full` command runs the
 * package.json `test` script (#4742): that script's harness file-argument form,
 * or `null`. The script must be a verified harness command exactly, bare or
 * under `npx`; one carrying `pretest` or `posttest` has none, since the file
 * form would skip them. /charter offers it as `scoped.command`.
 *
 * @param {string} full - the suite's `full` command
 * @param {object} [scripts] - package.json `scripts`
 * @returns {string|null}
 */
function npmTestFileForm(full, scripts) {
  if (typeof full !== 'string' || !NPM_TEST_COMMANDS.includes(full.trim())) return null;
  if (!scripts || typeof scripts.test !== 'string' || scripts.pretest || scripts.posttest) return null;
  const script = scripts.test.trim();
  return verifiedFileForm(script) || verifiedFileForm(`npx ${script}`);
}

/** The PAIRED_FILE_FORMS entry for a `full` command, or undefined. */
function fileFormEntry(full) {
  return typeof full === 'string' ? PAIRED_FILE_FORMS.get(full.trim()) : undefined;
}

const UNVERIFIED_TAIL =' — the selected tests are not carried in it, and the touched files are appended to it unverified';

/**
 * The paired selector's file-argument form for a `path`-mode suite with no
 * `scoped.command` (#4164, #4170): `{ template }` when the suite's `full`
 * command is a verified harness form that reads every one of `files` as a
 * path, else `{ reason, unverified }` naming why not, where `unverified` is the
 * `full` command with `{files}` appended: the touched-tree fallback's only
 * way to carry the touched files, used and labeled as unverified (#4170).
 * Any other suite: `{}`.
 */
function pairedFileForm(suite, files = []) {
  const scoped = suite.scoped || {};
  if (suite.scopedSelect !== PAIRED_SELECTOR || scoped.mode !== 'path' || typeof suite.full !== 'string') return {};
  const form = fileFormEntry(suite.full);
  const unverified = `${suite.full} {files}`;
  if (!form) {
    return { reason: `the full command "${suite.full}" is no verified harness file-argument form${UNVERIFIED_TAIL}`, unverified };
  }
  const misread = form.unsafe ? files.find((f) => form.unsafe.test(f)) : undefined;
  if (misread !== undefined) return { reason: `${form.misreads}, so ${misread} would not name itself${UNVERIFIED_TAIL}`, unverified };
  return { template: form.template };
}

/** Jest's by-path flag, and `vitest run`. */
const BY_PATH_TEST_RES = Object.freeze([/(?:^|\s)--runTestsByPath(?=$|[\s=])/, /(?:^|[\s/\\"'])vitest\s+run(?=$|\s)/]);

/** A word naming the node binary, bare, by path or quoted. */
const NODE_WORD_RE = /(?:^|[/\\"'])node(?:\.exe)?["']?$/;

/**
 * Whether `--test` is among node's own flags from `words[i]`: a script ends
 * them. No list says which flags take the next word as their value: any flag
 * written without `=` may, so the word after one is never read as the script.
 * A script after a bare flag that takes none is misread that way, and its own
 * `--test` then runs the suite in full — the safe error, where the other one
 * hands `node --test` a source, which passes with no test in it.
 */
function hasTestFlag(words, i) {
  for (let mayTakeValue = false; i < words.length; i++) {
    const word = words[i];
    if (word === '--test') return true;
    if (word.startsWith('-')) mayTakeValue = word !== '--' && !word.includes('=');
    else if (mayTakeValue) mayTakeValue = false;
    else return false;
  }
  return false;
}

/**
 * Whether a command runs the files it is handed as tests (#4797): Jest by path,
 * `vitest run` or `node --test`. `jest --findRelatedTests`, `vitest related`
 * and a script's own `--test` flag are none of these: they take sources.
 *
 * The command is read for `node --test` twice: as written, where a quoted
 * command (`-c "node --test …"`) is still words, and with the spaces inside
 * quotes closed up, where a quoted value or path is one word.
 */
function runsFilesAsTests(command) {
  const closedUp = command.replace(/"[^"]*"|'[^']*'/g, (quoted) => quoted.replace(/\s/g, '_'));
  return BY_PATH_TEST_RES.some((re) => re.test(command))
    || [command, closedUp].some((reading) => reading.split(/\s+/)
      .some((w, i, words) => NODE_WORD_RE.test(w) && hasTestFlag(words, i + 1)));
}

/**
 * Why a sweep-tier run must not hand `files` to `template`, or null (#4795).
 * A selector that chose the files has its runs already; at this tier `paired`
 * is no selector, and a `sweepSelect` that fell back, or was not asked (the
 * deferred run), chose none. So a test suite's `{files}` command — a paired
 * suite's, or one runsFilesAsTests names whatever the suite declares (#4797) —
 * would take the touched sources too: Jest drops them and fails with no test
 * left, and `node --test` runs them as tests. A test is one by the pairing
 * conventions' patterns.
 */
function testCommandNonTest(suite, tier, template, files, root) {
  if (tier !== 'sweep' || !template.includes('{files}')) return null;
  if (suite.scopedSelect !== PAIRED_SELECTOR && !runsFilesAsTests(template)) return null;
  const { languages, problem } = pairingLanguages(root);
  if (problem) return `${problem}, so no file can be shown to be a test`;
  const isTest = testShape(languages);
  const other = files.find((f) => !isTest(f));
  return other === undefined ? null : `${other} is no test, and the {files} command would be handed it as one`;
}

/** The shipped Go selector (#4742), which answers in package patterns. */
const GO_SELECTOR_RE = /(?:^|[\s/\\"'])select-go-packages\.js(?=$|[\s"'])/;

/**
 * A `go test` or `go vet` command with its one package argument, a trailing
 * `./…/...` pattern, replaced by `{files}`; `null` for any other shape — a
 * flag taking a separate value included, since that value is no flag.
 */
function goFilesForm(command) {
  if (typeof command !== 'string') return null;
  const words = command.trim().split(/\s+/);
  const [tool, verb, ...flags] = words;
  const pattern = flags.pop() || '';
  if (tool !== 'go' || !['test', 'vet'].includes(verb)) return null;
  if (!pattern.startsWith('./') || !pattern.endsWith('/...') || !flags.every((f) => f.startsWith('-'))) return null;
  return [tool, verb, ...flags, '{files}'].join(' ');
}

/**
 * The command that carries the Go selector's packages for a suite declaring no
 * `scoped.command` (#4742): its `full` command with the trailing package
 * pattern replaced by `{files}`. `null` for any other selector, a suite not in
 * `package` mode, or a `full` command of another shape. The sweep takes the
 * form in mode `none` too: that mode, which a sweep-only suite declares,
 * narrows no per-change run and says nothing about the sweep.
 *
 * Decided here rather than written into the registry's `scoped.command`: a
 * suite that declined the selector would otherwise hand `go test` the touched
 * files.
 */
function goPackageForm(suite, tier = 'sweep') {
  const key = selectorKey(suite, tier);
  const { mode } = suite.scoped || {};
  const carried = mode === 'package' || (mode === DEFAULT_SCOPING_MODE && tier === 'sweep');
  if (!key || !carried || !GO_SELECTOR_RE.test(suite[key])) return null;
  return goFilesForm(suite.full);
}

/**
 * A selection kept inside the pattern of the `full` command it will be carried
 * by (#4742): `go test ./internal/...` is never handed an importer under
 * `./cmd`. A suite whose command the runner did not derive, or whose pattern is
 * `./...`, takes the selection as given; one left with no package selects none.
 */
function withinSuitePattern(suite, selection, tier) {
  if (selection.mode !== 'selected' || typeof (suite.scoped || {}).command === 'string' || goPackageForm(suite, tier) === null) return selection;
  const pattern = suite.full.trim().split(/\s+/).pop();
  const root = pattern.slice(0, -'/...'.length);
  if (root === '.') return selection;
  const tests = selection.tests.filter((t) => t === root || t.startsWith(`${root}/`));
  if (tests.length === selection.tests.length) return selection;
  if (tests.length === 0) return { mode: 'none', report: 'selected none', reason: `no selected package is inside ${pattern}` };
  const report = selection.total === undefined ? `selected ${tests.length}` : `selected ${tests.length} of ${selection.total}`;
  return { ...selection, tests, selected: tests.length, report };
}

/**
 * Whether a suite declaring a narrowing mode has anything to narrow with: a
 * scoped command that names a scope or narrows by itself, or a selector whose
 * answer the runner can put into a command.
 */
function canNarrow(suite) {
  const command = (suite.scoped || {}).command;
  if (typeof command === 'string' && (PLACEHOLDER_RE.test(command) || command !== suite.full)) return true;
  if (suite.scopedSelect === PAIRED_SELECTOR && suite.scoped.mode === 'path') return true;
  return SELECTION_TIERS.some((tier) => goPackageForm(suite, tier) !== null);
}

/**
 * The warnings for a suite's scoping declaration that is ignored or does
 * nothing, each naming the suite (#4742).
 */
function ineffectiveDeclarations(suite, mode) {
  const declared = suite.scoped || {};
  if (mode === DEFAULT_SCOPING_MODE) return [];
  const warnings = [];
  if (declared.onScoped === 'skip') {
    warnings.push(`Suite "${suite.id}" declares onScoped: skip with scoping mode "${mode}" — onScoped is honored only with mode "${DEFAULT_SCOPING_MODE}", so it is ignored.`);
  }
  if (!canNarrow(suite)) {
    warnings.push(`Suite "${suite.id}" declares scoping mode "${mode}" but has nothing to narrow with (no scoped.command with a placeholder, and no selector whose answer its command carries), so a scoped run runs its full command.`);
  }
  return warnings;
}

/**
 * The command a selected run carries its tests in. The suite's own `scoped.command`
 * when it declares one; otherwise, for the built-in paired selector on a
 * `path`-mode suite — the registry's paired harnesses declare no command — its
 * harness's verified file-argument form (pairedFileForm), and for the shipped
 * Go selector the package form of its `full` command (goPackageForm). Any other
 * command selector keeps the rule: no `{files}` placeholder, no narrowing.
 */
function selectedTemplate(suite, files, tier = 'scoped') {
  const scoped = suite.scoped || {};
  if (typeof scoped.command === 'string') return scoped.command;
  return pairedFileForm(suite, files).template || goPackageForm(suite, tier) || undefined;
}

/**
 * Whether a package-mode suite's selector fallback runs the suite's `full`
 * command rather than the touched files (#4742). In `package` mode the
 * command's arguments are packages, so a `full` answer means the full command,
 * and a selector that failed cannot be replaced by the changed paths unless the
 * scoped command derives its own scope from them (`{dir}`, `{package}`).
 */
function fallsBackToFull(suite, mode, fallback, tier) {
  if (!fallback || mode !== 'package' || !declaresSelector(suite, tier)) return false;
  if (fallback.fallback === SELECTOR_FULL_NARROWED) return true;
  return !/\{(?:dir|stem|package)\}/.test((suite.scoped || {}).command || '');
}

/**
 * One part's selection: a run split into `of` parts (#3778) names its part in
 * `report` — `selected 202 of 607 (part 1 of 2)` — so a printed report never
 * reads one split run as the same selection run twice (#4298). Every other
 * field, `mode` and counts included, is untouched; an unsplit run's selection
 * is returned as is.
 *
 * @param {{report: string}} selection
 * @param {number} index - zero-based part index
 * @param {number} of - number of parts
 * @returns {object}
 */
function partSelection(selection, index, of) {
  if (of <= 1) return selection;
  return { ...selection, report: `${selection.report} (part ${index + 1} of ${of})` };
}

/**
 * One suite's per-AC run as its selector decides it (#3318).
 *
 * Mirrors the Step 4f sweep's use of `resolveSelection`, with one difference:
 * where the sweep falls back to the suite's `full` command, a per-AC run falls
 * back to today's touched-tree narrowing — a scoped run is a feedback loop, and
 * Step 4f still sweeps in full. Every fallback is reported, never silent.
 *
 * A selection longer than the platform's command line is split into several
 * runs, each carrying the same suite id and selection plus its `chunk` (#3778),
 * the selection's `report` naming the part (`partSelection`, #4298).
 *
 * @returns {{runs?: object[], none?: object, fallback?: object}} exactly one key
 */
function selectedRun(suite, result, changedFiles, platform, tier = 'scoped') {
  const touched = (selection) => ({
    fallback: { mode: 'touched', fallback: selection.fallback, report: `touched tree — ${selection.report.replace(/^full — /, '')}` },
  });
  if (!declaresSelector(suite, tier)) {
    return touched({ fallback: 'no-selector', report: tier === 'scoped' ? 'no scopedSelect or sweepSelect declared' : 'no sweepSelect declared' });
  }

  const selection = withinSuitePattern(suite, resolveSelection(suite, result, changedFiles, tier), tier);
  if (selection.mode === 'none') {
    return { none: { suiteId: suite.id, report: selection.report, reason: selection.reason, verdict: 'selected none — ran nothing, not a pass' } };
  }
  if (selection.fallback === 'selector-full') {
    // #4270: a deliberate full answer is no selector failure. The run still
    // falls back to the touched tree (#4164 leaves the fan-in to Step 4f), so
    // its report never says "the selector chose the full suite";
    // scopedInvocations finishes it once the command is known
    // (selectorFullReport).
    const why = selection.report.replace(/^full — the selector chose the full suite/, '');
    const { fallback } = touched({ fallback: SELECTOR_FULL_NARROWED, report: `the selector answered full${why}` });
    const { everyPackage, reaches } = selection;
    return { fallback: { ...fallback, ...(everyPackage ? { everyPackage } : {}), ...(reaches ? { reaches } : {}) } };
  }
  if (selection.mode !== 'selected') return touched(selection);

  const template = selectedTemplate(suite, selection.tests, tier);
  if (typeof template !== 'string') {
    const { reason } = pairedFileForm(suite, selection.tests);
    if (reason) return touched({ fallback: 'no-verified-form', report: reason });
  }
  if (typeof template !== 'string' || !template.includes('{files}')) {
    return touched({ fallback: 'no-files-placeholder', report: 'the scoped command has no {files} placeholder to carry every selected test' });
  }
  const unscoped = packageless(template, selection.tests);
  if (unscoped) return touched({ fallback: 'no-package', report: unscoped });
  let chunks;
  try {
    chunks = expandChunked(template, selection.tests, platform);
  } catch (err) {
    return touched({ fallback: 'selection-unsafe', report: `a selected test is not shell-safe: ${err.message}` });
  }
  const reported = { ...selection };
  delete reported.tests;
  return {
    runs: chunks.map((chunk, i) => ({
      suiteId: suite.id,
      mode: (suite.scoped || {}).mode || DEFAULT_SCOPING_MODE,
      command: chunk.command,
      narrowed: true,
      files: chunk.files,
      cwd: suiteCwd(suite),
      kind: suite.kind,
      selection: partSelection(reported, i, chunks.length),
      ...(chunks.length > 1 ? { chunk: { index: i + 1, of: chunks.length } } : {}),
    })),
  };
}

/**
 * The exclusive suites a group deferred, for the parent to run once each,
 * serially, on the tracker branch after merge-back and worktree teardown
 * (#3132). Scoped to `changedFiles` — the union of the group's changed files,
 * regenerated paths included — through the same scoping each suite declares.
 *
 * Nothing is dropped silently: `manualOnly` and `invalid` are named, and an
 * exclusive suite matching none of the changed files is listed in
 * `unmatchedExclusive`, so a suite that did not run is distinguishable from
 * one that was never declared.
 *
 * `cannotNarrow` names the parallel suites a member's Tier 1 deferred because
 * their scoped command expands no placeholder (#3159). They run here, after
 * the exclusive ones, at the tracker — never in a worktree, never dropped: an
 * unmatched one is in `unmatchedCannotNarrow`, an unknown id in `warnings`. A
 * `package`-mode suite with a `sweepSelect` runs in full even when unmatched
 * (#4742): Tier 1 defers one on its selector's answer for every package — a
 * `go.mod` change reaches no `match[]` glob — and that answer is not here.
 *
 * Whole-repo suites (#3856) a member's worktree deferred are among the
 * exclusive ones here, under the same `sparse` statement scopedInvocations
 * took: unstated or `true` runs them once on the tracker; `false` leaves them
 * to the members, which ran them in place.
 *
 * `exists` (or, without it, `root` checked on disk) leaves a deleted changed
 * file out of every placeholder expansion (#4034), as scopedInvocations does;
 * a suite whose every matched file was deleted is in `selectedNone` and a
 * warning, never in the unmatched lists. Neither given, every file is present.
 *
 * `notRun` (#4742) names each suite whose command could not be built, as
 * scopedInvocations does: it did not run, so a caller that runs this plan must
 * not report it as passed.
 *
 * @returns {{runs: object[], collapsed: object[], serial: true, manualOnly: string[],
 *   invalid: object[], notRun: {suiteId: string, reason: string}[], scopedSkipped: object[],
 *   selectedNone?: object[], unmatchedExclusive: string[],
 *   unmatchedCannotNarrow: string[], warnings: string[]}}
 */
function deferredInvocations({ suites = [], changedFiles = [], cannotNarrow = [], sparse, exists, root } = {}) {
  const { exclusive, parallel, invalid, manualOnly, warnings } = partitionByConcurrency(suites, { sparse });
  // #4034: the group's changed files include paths a member deleted; on the
  // tracker they are absent, and a placeholder command handed one fails on
  // the path itself. `exists` decides, else `root` is checked on disk.
  if (typeof exists !== 'function' && typeof root === 'string') {
    const fs = require('fs');
    const path = require('path');
    exists = (f) => fs.existsSync(path.join(root, f));
  }

  const narrowIds = [...new Set(cannotNarrow)];
  const unknown = narrowIds.filter((id) => !parallel.some((s) => s.id === id));
  for (const id of unknown) {
    warnings.push(`Deferred suite "${id}" names no declared parallel suite — not run.`);
  }
  const narrowSuites = parallel.filter((s) => narrowIds.includes(s.id));

  // #4089: these run at the tracker root, where a kept .tmp-wt-* worktree
  // sits — an unnarrowed run carries its suite's declared worktreeExclude.
  // #4795: this is the sweep tier, so a suite Tier 1 ran full stays full here.
  const atSweep = { changedFiles, exists, excludeWorktrees: true, selectionTier: 'sweep', root };
  const scoped = scopedInvocations({ suites: exclusive, ...atSweep });
  const owed = narrowSuites.filter((s) => (s.scoped || {}).mode === 'package' && declaresSelector(s)).map((s) => s.id);
  const late = scopedInvocations({ suites: narrowSuites, ...atSweep, owed });
  const ran = new Set([...scoped.runs, ...late.runs].flatMap((r) => r.suiteIds));
  // #3300: a suite its own `onScoped: 'skip'` declaration skipped matched —
  // reported as skipped, never as unmatched (every shipped e2e harness).
  // Also a warning, so the merge-back step — which names every warning — names it.
  const scopedSkipped = [...scoped.scopedSkipped, ...late.scopedSkipped];
  // #4034: a suite whose every matched file was deleted matched — it selected
  // nothing, so it is named there, never as unmatched.
  const selectedNone = [...(scoped.selectedNone || []), ...(late.selectedNone || [])];
  const notRun = [...scoped.notRun, ...late.notRun];
  const accounted = new Set([...ran, ...notRun.map((n) => n.suiteId), ...scopedSkipped.map((s) => s.suiteId), ...selectedNone.map((s) => s.suiteId)]);
  for (const s of scopedSkipped) warnings.push(`Suite "${s.suiteId}" matched and was not run: ${s.reason}.`);
  for (const s of selectedNone) warnings.push(`Suite "${s.suiteId}" matched and was not run: ${s.reason} — ${s.verdict}.`);
  return {
    runs: [...scoped.runs, ...late.runs],
    collapsed: [...scoped.collapsed, ...late.collapsed],
    serial: true,
    manualOnly,
    invalid,
    notRun,
    scopedSkipped,
    ...(selectedNone.length > 0 ? { selectedNone } : {}),
    unmatchedExclusive: exclusive.map((s) => s.id).filter((id) => !accounted.has(id)),
    unmatchedCannotNarrow: narrowSuites.map((s) => s.id).filter((id) => !accounted.has(id)),
    warnings: [...warnings, ...scoped.warnings, ...late.warnings],
  };
}

/** The prefix framework-owned worktrees carry under the project root. */
const WORKTREE_PREFIX = '.tmp-wt-';

/**
 * Whether `dir` is, or lies inside, a framework `.tmp-wt-*` worktree (#4115).
 * A run launched there has the worktree as its root (#4114); any other launch
 * is a root launch, where kept worktrees sit and `excludeWorktrees` applies.
 */
function isWorktreePath(dir) {
  return String(dir).split(/[\\/]/).some((seg) => seg.startsWith(WORKTREE_PREFIX));
}

/** Whether a suite declares the argument that keeps its runner out of `.tmp-wt-*` worktrees (#4089). */
function declaresWorktreeExclude(suite) {
  return typeof suite.worktreeExclude === 'string' && suite.worktreeExclude.trim() !== '';
}

/**
 * Whether a suite's runner stays out of `.tmp-wt-*` worktrees: it declares a
 * `worktreeExclude` argument (#4089), or `worktreeExcludeInConfig` naming
 * where its own config already excludes them (#4441). The latter appends
 * nothing — a Jest CLI `--testPathIgnorePatterns` would replace the config list.
 */
function excludesWorktrees(suite) {
  return declaresWorktreeExclude(suite)
    || (typeof suite.worktreeExcludeInConfig === 'string' && suite.worktreeExcludeInConfig.trim() !== '');
}

/**
 * A root-launched, whole-tree command with the suite's declared
 * `worktreeExclude` appended (#4089). The project names the argument — the
 * framework ships no runner table (#3132) — so an undeclared suite's command
 * is returned unchanged and nothing is injected.
 */
function withWorktreeExclude(suite, command) {
  return declaresWorktreeExclude(suite) ? `${command} ${suite.worktreeExclude.trim()}` : command;
}

/**
 * The preflight a `--concurrent` plan reports before its first spawn (#4094):
 * one `WORKTREE_EXCLUDE_UNDECLARED` warning per suite a root run reaches (all
 * but manual-only) that declares no `worktreeExclude` and no
 * `worktreeExcludeInConfig` (#4441). The post-merge pass and
 * Step 4f run at the root while member worktrees are live, so such a suite
 * collects their tests too. The argument is the project's to name, as
 * withWorktreeExclude() says; the warning names the suite and what to declare.
 *
 * @param {object[]} suites - the project's resolved suites
 * @returns {Array<{code: string, suite: string, message: string}>}
 */
function worktreeExcludeWarnings(suites = []) {
  return suites.filter((s) => s && !isManualOnly(s) && !excludesWorktrees(s)).map((s) => ({
    code: 'WORKTREE_EXCLUDE_UNDECLARED',
    suite: s.id,
    message: `Suite ${s.id} declares no worktreeExclude: under --concurrent its root-launched runs — the post-merge pass and Step 4f — collect the tests of every live ${WORKTREE_PREFIX}* member worktree too. If its runner config already excludes ${WORKTREE_PREFIX}* (e.g. Jest testPathIgnorePatterns in jest.config.js), declare testing.suites[].worktreeExcludeInConfig for ${s.id}, naming where; nothing is appended. Otherwise declare the runner argument that excludes ${WORKTREE_PREFIX}* as testing.suites[].worktreeExclude — not a Jest CLI --testPathIgnorePatterns where the config has a list: the CLI flag replaces the config list rather than adding to it. Until then a failure located only under a live worktree is attributed to that member, and each live worktree adds its tests to the run.`,
  }));
}

/**
 * Worktree directories still under the project root when the parent's own
 * suites are about to run (#3132). Worktrees sit under the root (#3123), so
 * a suite run from the root may collect their files; the gate sequences
 * teardown before these runs rather than passing an ignore flag the
 * framework cannot name for an unknown runner. Any directory still present —
 * kept after a halt, or created by an unrelated caller — is reported by path
 * and the run continues.
 *
 * #4089: a suite declaring `worktreeExclude` keeps its root-launched,
 * whole-tree runs out of these directories, as does one declaring
 * `worktreeExcludeInConfig` — its runner config excludes them (#4441). Each
 * path is reported `excluded` when every suite a root run reaches (all but
 * manual-only) declares either;
 * otherwise `possibly-collected`, naming each suite that declares none —
 * `possibly collected — declare worktreeExclude for <suite>`. `suites`
 * defaults to the project's own declaration, resolved from `root`; with no
 * suite declared the report keeps the generic wording.
 *
 * @param {{root: string, fs?: {readdirSync: Function}, suites?: object[]}} input
 * @returns {{paths: string[], entries?: Array<{path: string, status: 'excluded'|'possibly-collected', suites: string[]}>,
 *            report: string|null}}
 */
function leftoverWorktrees({ root, fs = require('fs'), suites } = {}) {
  let dirents;
  try {
    dirents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { paths: [], report: null };
  }
  const paths = dirents
    .filter((e) => e.isDirectory() && e.name.startsWith(WORKTREE_PREFIX))
    .map((e) => `${root}/${e.name}`)
    .sort();
  if (paths.length === 0) return { paths, report: null };

  const reached = (Array.isArray(suites) ? suites : resolveSuites(root).suites).filter((s) => s && !isManualOnly(s));
  const collecting = reached.filter((s) => !excludesWorktrees(s)).map((s) => s.id);
  const status = reached.length > 0 && collecting.length === 0 ? 'excluded' : 'possibly-collected';
  const entries = paths.map((p) => ({ path: p, status, suites: [...collecting] }));
  const describe = () => {
    if (status === 'excluded') return 'excluded from the sweep — every suite declares worktreeExclude or worktreeExcludeInConfig';
    if (reached.length === 0) return "possibly collected by the project's suites";
    return `possibly collected — declare worktreeExclude for ${collecting.join(', ')}`;
  };
  return {
    paths,
    entries,
    report: `Worktree director${paths.length === 1 ? 'y' : 'ies'} still present under the project root:\n`
      + paths.map((p) => `  - ${p} — ${describe()}`).join('\n'),
  };
}

/** Whether the sweep reaches this suite at all — before any selection. */
function isSwept(suite, sweepScope, changedFiles) {
  if (isManualOnly(suite) || suite.sweep === false) return false;
  return !(sweepScope === 'touched' && filesForSuite(suite, changedFiles).length === 0);
}

/**
 * The two selection tiers (#3880). `sweep` — the Step 4f sweep and merge-back
 * Tier 1 — reads `sweepSelect` alone. `scoped` — the per-AC run — reads
 * `scopedSelect` and falls back to `sweepSelect` when it is absent, so a
 * project declaring one selector gets it at both scopes.
 */
const SELECTION_TIERS = Object.freeze(['sweep', 'scoped']);

const isCommand = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * The key naming the selector a suite runs at `tier`, or null for none.
 * @returns {'scopedSelect'|'sweepSelect'|null}
 */
function assertTier(tier) {
  if (!SELECTION_TIERS.includes(tier)) {
    throw new Error(`Unrecognized selection tier ${JSON.stringify(tier)} — expected one of ${SELECTION_TIERS.join(', ')}.`);
  }
}

function selectorKey(suite, tier = 'sweep') {
  assertTier(tier);
  if (tier === 'scoped' && isCommand(suite.scopedSelect)) return 'scopedSelect';
  // #4164: `paired` names the built-in per-AC selector, never a command — as
  // a `sweepSelect` it is not a selector at all, so the sweep and Tier 1
  // never run it.
  return isCommand(suite.sweepSelect) && suite.sweepSelect !== PAIRED_SELECTOR ? 'sweepSelect' : null;
}

// --- The built-in paired selector (#4164) ---

/**
 * The value of `scopedSelect` that names the built-in per-AC selector rather
 * than a command (#4164). Opt-in: a suite carries it only when the project
 * set it (`/charter --ac-scope paired`, or an accepted harness-selection
 * offer). Read at the per-AC tier alone.
 */
const PAIRED_SELECTOR = 'paired';

/**
 * The pairing conventions the coverage audit uses, as the project holds them
 * (`.claude/skills/` is copied into every project). Absent — the skill not
 * installed — the paired selector falls back to the touched files and says so.
 */
const PAIRING_CONVENTIONS_REL = '.claude/skills/tdd-refactor-coverage-audit/resources/test-coverage-conventions.json';

/**
 * Directories the paired selector's walk never enters, matched by exact name at
 * any depth: dependencies (`node_modules`, `vendor`), virtual environments and
 * caches (`.venv`, `venv`, `__pycache__`), build and coverage output (`dist`,
 * `build`, `out`, `target`, `.next`, `coverage`) and `.git` — so a dependency's
 * `test_*.py` never inflates the M of "selected N of M" (#4169). The same set
 * as `charter-shape.js` `SKIP_DIRS`; a test holds the two equal. Framework
 * worktrees (`.tmp-*`) are skipped by prefix in `listProjectFiles`.
 */
const PAIRING_SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'dist', 'build', 'out', 'vendor', '.next', 'target', '.venv', 'venv', '__pycache__']);
const PAIRING_MAX_DEPTH = 12;

/** Every file under `root`, repo-relative with `/`, skipping PAIRING_SKIP_DIRS and `.tmp-*`. */
function listProjectFiles(root, fs, path) {
  const out = [];
  const walk = (rel, depth) => {
    if (depth > PAIRING_MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (PAIRING_SKIP_DIRS.has(e.name) || e.name.startsWith('.tmp-')) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(child, depth + 1);
      else if (e.isFile()) out.push(child);
    }
  };
  walk('', 0);
  return out;
}

/** A file's directory (`''` at the root), stem and extension, as the coverage audit splits them. */
function splitPath(file) {
  const slash = file.lastIndexOf('/');
  const base = file.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return { dir: slash === -1 ? '' : file.slice(0, slash), stem: dot <= 0 ? base : base.slice(0, dot) };
}

/** A test pattern with `{dir}` and `{stem}` bound, a leading `/` from an empty `{dir}` dropped. */
const bindPattern = (pattern, dir, stem) => pattern.split('{dir}').join(dir).split('{stem}').join(stem).replace(/^\/+/, '');

/** A conventions list as its strings: anything not an array — a malformed entry — pairs nothing. */
const stringsOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/** Whether `file` has a test's shape under one of a language's patterns: `{dir}` its own, `{stem}` open. */
function looksLikeTest(file, testPatterns) {
  // `{dir}` is bound to each ancestor of the file's directory in turn — the
  // directory itself, its parent, … the root `''` — so a pattern with a segment
  // after `{dir}` (`{dir}/__tests__/{stem}.js`, Rust `{dir}/tests/{stem}.rs`)
  // recognizes its own tests (#4168). The binding stays exact; no `**` widening.
  const ancestors = [];
  for (let dir = splitPath(file).dir; ; dir = splitPath(dir).dir) {
    ancestors.push(dir);
    if (dir === '') break;
  }
  return stringsOf(testPatterns).some((p) => ancestors.some((dir) => globMatch(file, bindPattern(p, dir, '*'))));
}

/** The language entry whose source extensions claim `file`, unless its exclude patterns reject it. */
function sourceLanguage(file, languages) {
  for (const def of Object.values(languages)) {
    if (!def || typeof def !== 'object') continue;
    if (!stringsOf(def.sourceExtensions).some((ext) => file.endsWith(ext))) continue;
    return stringsOf(def.excludePatterns).some((p) => globMatch(file, p)) ? null : def;
  }
  return null;
}

/** The languages of the project's pairing conventions, or `problem` saying why there are none. */
function pairingLanguages(root, fs = require('fs')) {
  const path = require('path');
  const none = (state) => ({ problem: `the paired selector's conventions file ${PAIRING_CONVENTIONS_REL} ${state}` });
  let languages;
  try {
    const conventions = JSON.parse(fs.readFileSync(path.join(root, PAIRING_CONVENTIONS_REL), 'utf8'));
    languages = conventions && conventions.languages;
  } catch (err) {
    return none(`is ${err && err.code === 'ENOENT' ? 'absent' : 'unreadable'}`);
  }
  if (!languages || typeof languages !== 'object' || Object.keys(languages).length === 0) return none('declares no languages');
  return { languages };
}

/** Whether a file has a test's shape under any language of the conventions. */
function testShape(languages) {
  const defs = Object.values(languages).filter((d) => d && typeof d === 'object');
  return (f) => defs.some((d) => looksLikeTest(f, d.testPatterns));
}

/**
 * The built-in per-AC selector a suite names as `scopedSelect: "paired"`
 * (#4164). Each changed source maps to the test files the coverage audit's
 * stem pairing gives it (`testPatterns` with `{dir}` and `{stem}` from the
 * source, `pairingScope: directory` widening to any test in its directory); a
 * changed test file this suite runs is selected itself. The candidates are the
 * project's test-shaped files that the suite's `match[]`/`exclude[]` cover,
 * and their count is the `M` of `selected N of M`.
 *
 * Answers in the selector contract — `{exitCode: 0, stdout}` with `mode`
 * `selected` or `none` — or, when it cannot pair, `{builtinFallback: {fallback,
 * report}}`: the conventions file absent or unreadable, or a changed source of
 * a language this suite runs tests of with no pair. A changed file no language
 * claims, or a source of a language the suite runs no tests of, is skipped —
 * the Step 4f sweep covers it. A per-AC run
 * then runs the touched files with the reason named; never `full`. An empty
 * selection is `mode: none`, which the per-AC run lists in `selectedNone`.
 *
 * Reads the project tree, spawns nothing. Never throws.
 *
 * @param {{root?: string, suite: object, changedFiles?: string[], fs?: object}} input
 * @returns {{exitCode: number, stdout: string}|{builtinFallback: {fallback: string, report: string}}}
 */
function pairedSelection({ root = process.cwd(), suite, changedFiles = [], fs = require('fs') } = {}) {
  const path = require('path');
  const fallback = (kind, report) => ({ builtinFallback: { fallback: kind, report } });
  const { languages, problem } = pairingLanguages(root, fs);
  if (problem) return fallback('no-conventions', problem);

  const isTest = testShape(languages);
  const inSuite = (f) => (Array.isArray(suite.match) ? filesForSuite(suite, [f]).length > 0 : true);
  const candidates = listProjectFiles(root, fs, path).filter((f) => isTest(f) && inSuite(f));

  const tests = new Set();
  const unpaired = [];
  for (const file of changedFiles.map((f) => String(f).replace(/\\/g, '/'))) {
    if (isTest(file)) {
      // A test this suite runs, if it still exists; another suite's test is not this suite's concern.
      if (inSuite(file) && fs.existsSync(path.join(root, file))) tests.add(file);
      continue;
    }
    // Not this suite's concern, left to the Step 4f sweep: a file no language
    // claims (a README, a manifest), or a source of a language this suite runs
    // no tests of (another suite's, in a polyglot repo).
    const def = sourceLanguage(file, languages);
    if (!def || !candidates.some((t) => looksLikeTest(t, def.testPatterns))) continue;
    const { dir, stem } = splitPath(file);
    const patterns = stringsOf(def.testPatterns).map((p) => bindPattern(p, dir, stem));
    if (def.pairingScope === 'directory') patterns.push(...stringsOf(def.testPatterns).filter((p) => p.startsWith('{dir}/')).map((p) => bindPattern(p, dir, '*')));
    const paired = candidates.filter((t) => patterns.some((p) => globMatch(t, p)));
    if (paired.length === 0) unpaired.push(file);
    paired.forEach((t) => tests.add(t));
  }

  if (unpaired.length > 0) {
    const named = unpaired.slice(0, 5).join(', ') + (unpaired.length > 5 ? ` and ${unpaired.length - 5} more` : '');
    return fallback('no-pair', `no paired test for ${named}`);
  }
  const list = [...tests].sort();
  const doc = list.length > 0
    ? { mode: 'selected', tests: list, total: candidates.length, reason: `paired: ${list.length} test file(s) pair with or are the changed files` }
    : { mode: 'none', tests: [], total: candidates.length, reason: 'paired: no changed file is a present test of this suite or a source paired with one' };
  return { exitCode: 0, stdout: JSON.stringify(doc) };
}

function declaresSelector(suite, tier = 'sweep') {
  return selectorKey(suite, tier) !== null;
}

/**
 * The selector commands a sweep needs run first (#3201).
 *
 * A suite declaring `sweepSelect` maps the changed files to the tests that can
 * observe them. `{files}` expands to EVERY changed file, not only the suite's
 * `match[]` hits: a selector exists to reach tests from source changes, so
 * filtering its input to test files would defeat it. No changed files → no
 * selector run, since an empty input selects nothing and would skip the suite;
 * `sweepInvocations` reports that case as a fallback to `full`.
 *
 * PURE, like the rest of this helper: the caller runs each command and hands
 * `{exitCode, stdout, spawnError}` back to `sweepInvocations` as `selections`.
 *
 * `tier` (#3880): `sweep` (default — Step 4f and merge-back Tier 1) runs
 * `sweepSelect`; `scoped` (the per-AC run) runs `scopedSelect`, else
 * `sweepSelect`, and names the key it ran as `selector`. Any other value throws.
 * A `scopedSelect` of `paired` (#4164) is the built-in selector: its run
 * carries `builtin: "paired"` and no command to spawn — scopedPlan answers it
 * with pairedSelection().
 *
 * `platform` (#4271): a selector command over the platform's command-line
 * budget is split with `expandChunked`, as a run command is (#3778) — cmd.exe
 * refuses an over-limit line with exit 1 before the selector starts. A split
 * suite has one run per part, each carrying its `files` and
 * `chunk: {index, of}`; `collectSelections` merges their answers into one
 * per suite. An unsplit run carries no `chunk`.
 *
 * @returns {{runs: Array<{suiteId: string, command: string, cwd: string|null, files?: string[],
 *            chunk?: {index: number, of: number}, selector?: string, builtin?: string}>,
 *            notRun: {suiteId: string, reason: string}[]}}
 */
function selectorInvocations({ suites = [], sweepScope = 'all', changedFiles = [], tier = 'sweep', platform = process.platform } = {}) {
  const runs = [];
  const notRun = [];
  // Validated before the empty-input return, so a misspelled tier is caught
  // whatever changed.
  assertTier(tier);
  if (changedFiles.length === 0) return { runs, notRun };
  for (const suite of suites) {
    // #3880: a per-AC run is not the sweep, so `sweep: false` and
    // `sweepScope: touched` do not apply to it — only manual-only does, as
    // scopedInvocations itself never runs a manual-only suite.
    const reached = tier === 'scoped' ? !isManualOnly(suite) : isSwept(suite, sweepScope, changedFiles);
    const key = reached ? selectorKey(suite, tier) : null;
    if (!key) continue;
    if (key === 'scopedSelect' && suite.scopedSelect === PAIRED_SELECTOR) {
      // #4164: the built-in selector — no command to expand or spawn; the
      // caller answers it with pairedSelection().
      runs.push({ suiteId: suite.id, command: `(built-in ${PAIRED_SELECTOR} selector)`, cwd: suiteCwd(suite), selector: key, builtin: PAIRED_SELECTOR });
      continue;
    }
    try {
      const parts = expandChunked(suite[key], changedFiles, platform);
      parts.forEach((part, i) => {
        const run = { suiteId: suite.id, command: part.command, cwd: suiteCwd(suite) };
        if (parts.length > 1) {
          run.files = part.files;
          run.chunk = { index: i + 1, of: parts.length };
        }
        // The per-AC tier names which selector it ran, since it has two.
        if (tier === 'scoped') run.selector = key;
        runs.push(run);
      });
    } catch (err) {
      notRun.push({ suiteId: suite.id, reason: err.message });
    }
  }
  return { runs, notRun };
}

/**
 * Run every selector run through `answer` and merge a split suite's parts
 * into the one result per suite that `resolveSelection` reads (#4271).
 *
 * An unsplit run's result is passed through unchanged. A split suite's parts
 * merge by one rule: a part that could not be spawned, exited non-zero, gave
 * output that is not a recognized JSON document, or answered `full` makes the
 * suite that part's answer — so the suite runs full and the report names why;
 * otherwise the suite selects the union of the parts' tests (a test related
 * to any changed file is related to the change set), and answers `none` only
 * when every part did. `total` is taken from the parts.
 *
 * @param {Array<{suiteId: string, chunk?: {index: number, of: number}}>} runs - from selectorInvocations
 * @param {(run: object) => {exitCode: number|null, stdout: string, spawnError?: string}} answer
 * @returns {{selections: Object<string, object>, results: Array<{run: object, result: object}>}}
 */
function collectSelections(runs, answer) {
  const results = runs.map((run) => ({ run, result: answer(run) || {} }));
  const bySuite = new Map();
  for (const entry of results) {
    if (!bySuite.has(entry.run.suiteId)) bySuite.set(entry.run.suiteId, []);
    bySuite.get(entry.run.suiteId).push(entry.result);
  }
  const selections = {};
  for (const [suiteId, parts] of bySuite) selections[suiteId] = parts.length === 1 ? parts[0] : mergeSelectorParts(parts);
  return { selections, results };
}

/** Whether a selector part answered `full` saying the change reaches the suite (#4742). */
function answersReach(part) {
  if (part.builtinFallback || part.spawnError || part.exitCode !== 0) return false;
  try {
    const out = JSON.parse(String(part.stdout || ''));
    return Boolean(out) && out.mode === 'full' && (out.reaches === true || out.everyPackage === true);
  } catch {
    return false;
  }
}

/** The one result a split suite's part results stand for (#4271): see collectSelections. */
function mergeSelectorParts(parts) {
  const tests = [];
  let total;
  let selected = false;
  const reasons = [];
  // #4742: a part saying the change reaches the suite decides it, whatever an
  // earlier part answered: its flag is what runs a suite no match glob names.
  const reaching = parts.find(answersReach);
  if (reaching) return reaching;
  for (const part of parts) {
    if (part.builtinFallback || part.spawnError || part.exitCode !== 0) return part;
    let out;
    try {
      out = JSON.parse(String(part.stdout || ''));
    } catch {
      return part;
    }
    if (!out || !['selected', 'none'].includes(out.mode)) return part;
    if (Number.isInteger(out.total)) total = Math.max(total || 0, out.total);
    // Only a string reason, as resolveSelection keeps one unsplit.
    if (typeof out.reason === 'string' && out.reason !== '') reasons.push(out.reason);
    if (out.mode !== 'selected') continue;
    // A part answering `selected` with no valid test contradicts itself:
    // unsplit, resolveSelection runs it full (#3216), so here too it decides
    // the suite rather than being swallowed by another part's tests.
    const named = Array.isArray(out.tests) ? out.tests.filter((t) => typeof t === 'string' && t !== '') : [];
    if (named.length === 0) return part;
    selected = true;
    for (const t of named) if (!tests.includes(t)) tests.push(t);
  }
  const reason = `${parts.length} selector parts${reasons.length > 0 ? `: ${[...new Set(reasons)].join('; ')}` : ''}`;
  const doc = selected
    ? { mode: 'selected', tests, ...(total !== undefined ? { total } : {}), reason }
    : { mode: 'none', tests: [], ...(total !== undefined ? { total } : {}), reason };
  return { exitCode: 0, stdout: JSON.stringify(doc) };
}

/**
 * What a suite's selector result means for its sweep run (#3201).
 *
 * Every path that cannot narrow resolves to `full` and names why — a selector
 * that cannot decide must never decide "fewer tests". The selector's output is
 * one JSON document: `mode` `selected` | `none` | `full`, `tests[]`, and
 * optionally `total` and `reason`.
 *
 * @returns {{mode: 'selected'|'none'|'full', report: string, fallback?: string,
 *            reason?: string, tests?: string[], selected?: number, total?: number}}
 */
function resolveSelection(suite, result, changedFiles, tier = 'sweep') {
  const full = (fallback, why) => ({ mode: 'full', fallback, report: `full — ${why}` });
  if (!declaresSelector(suite, tier)) return full('no-selector', 'no sweepSelect declared');
  if (changedFiles.length === 0) return full('no-changed-files', 'no changed files to select from');
  if (!result) return full('selector-not-run', 'the selector was not run');
  // #4164: the built-in paired selector could not pair, and says why.
  if (result.builtinFallback) return full(result.builtinFallback.fallback, result.builtinFallback.report);
  if (result.spawnError) return full('selector-failed', `the selector could not be spawned (${result.spawnError})`);
  if (result.exitCode !== 0) return full('selector-failed', `the selector exited ${result.exitCode}`);

  let out;
  try {
    out = JSON.parse(String(result.stdout || ''));
  } catch {
    return full('selector-unparseable', 'the selector output is not JSON');
  }
  if (!out || !['selected', 'none', 'full'].includes(out.mode)) {
    return full('selector-unparseable', 'the selector output names no recognized mode');
  }
  if (out.mode === 'full') {
    return {
      ...full('selector-full', `the selector chose the full suite${out.reason ? `: ${out.reason}` : ''}`),
      // #4742: the change reaches every package, whatever the suite's match says.
      ...(out.everyPackage === true ? { everyPackage: true } : {}),
      // #4742: the change reaches this suite though no match glob names the file.
      ...(out.reaches === true ? { reaches: true } : {}),
    };
  }
  const tests = Array.isArray(out.tests) ? out.tests.filter((t) => typeof t === 'string' && t !== '') : [];
  if (out.mode === 'none') {
    return { mode: 'none', report: 'selected none', reason: out.reason || 'the selector returned no tests' };
  }
  // `selected` naming no valid test contradicts itself: it cannot narrow, so it runs full (#3216).
  if (tests.length === 0) return full('selector-unparseable', 'the selector chose selected but named no valid tests');
  const total = Number.isInteger(out.total) ? out.total : undefined;
  // The selector's reason is kept beside the report, never folded into it
  // (#3885): a narrowing the selector names (the ac tier's skipped data-file
  // hops) reaches the per-AC report while "selected N of M" stays as it was.
  const reason = typeof out.reason === 'string' && out.reason !== '' ? out.reason : undefined;
  return {
    mode: 'selected',
    tests,
    selected: tests.length,
    ...(total === undefined ? {} : { total }),
    report: total === undefined ? `selected ${tests.length}` : `selected ${tests.length} of ${total}`,
    ...(reason === undefined ? {} : { reason }),
  };
}

/**
 * The full-sweep invocation set.
 *
 * A suite declaring `sweepSelect` runs its scoped command over the tests its
 * selector returned (#3201); `selections` carries each selector's result,
 * keyed by suite id. Every run carries `selection` — `selected N of M`, or
 * `full — <reason>` naming the fallback — so a narrowed sweep is never
 * reported as a full one. An empty selection runs nothing and is listed in
 * `selectedNone`, never in `runs` (it is not a pass) or `skipped`.
 *
 * A selected command longer than `platform`'s command line (#3778 — cmd.exe's
 * 8,191 characters on win32) is split into consecutive runs, each carrying
 * `chunk: {index, of}`; together they run every selected test once. Each part
 * is reported on its own line, never collapsed into one verdict.
 *
 * `excludeWorktrees` (#4089, #4114) states the sweep is launched from the
 * project root: a run of the suite's `full` command then appends its declared
 * `worktreeExclude`, so a kept `.tmp-wt-*` worktree's tests are not
 * collected. Launched inside a member worktree (the default, `false`), the
 * worktree is the root and the command is untouched: an unanchored pattern
 * would match the worktree's own path. A selected run is untouched either way.
 *
 * @returns {{runs: object[], collapsed: {suiteIds: string[]}[], manualOnly: string[],
 *            skipped: string[], selectedNone: object[], warnings: string[]}} A run
 *   carries `phases`, ordered `prepare` then `full`, so a caller cannot
 *   accidentally run tests against an unbuilt tree and report a failure that
 *   is not the code's. Suites whose phases, `cwd` and selection match share
 *   one run carrying every id (#3025); `collapsed` names each merge.
 */
function sweepInvocations({ suites = [], sweepScope = 'all', changedFiles = [], selections = {}, source, error, platform = process.platform, excludeWorktrees = false } = {}) {
  // #3266: a resolution that could not read the config blocks the sweep. Run
  // nothing, and say why — never the "nothing declared" report, which blamed
  // the declaration for a parse error and let in_review proceed unverified.
  if (source === 'unreadable') {
    return {
      runs: [], collapsed: [], manualOnly: [], skipped: [], selectedNone: [], warnings: [],
      blocksReview: true,
      verdict: 'config unreadable',
      message: `framework-config.json could not be read, so no verification suite ran: ${error || 'unknown error'}. Fix the file and re-run the sweep; in_review is blocked until then.`,
    };
  }
  const runs = [];
  const manualOnly = [];
  const skipped = [];
  const selectedNone = [];

  for (const suite of suites) {
    if (isManualOnly(suite)) {
      // Excluded from BOTH sets, and named — declared-but-not-run is
      // information, and dropping it silently would read as "not declared".
      manualOnly.push(suite.id);
      continue;
    }
    if (!isSwept(suite, sweepScope, changedFiles)) {
      skipped.push(suite.id);
      continue;
    }

    let selection = withinSuitePattern(suite, resolveSelection(suite, (selections || {})[suite.id], changedFiles), 'sweep');
    if (selection.mode === 'none') {
      // #3273: it ran nothing, so it is never a pass — named as such in the
      // entry and in `notPassed`, which the Step 4f report reads.
      selectedNone.push({ suiteId: suite.id, report: selection.report, reason: selection.reason, verdict: 'selected none — ran nothing, not a pass' });
      continue;
    }
    // #4089/#4114: a root-launched sweep's full run carries the suite's
    // declared worktreeExclude; an in-worktree run is untouched, and a
    // selected run names its tests and never collects a worktree's.
    let commands = [excludeWorktrees ? withWorktreeExclude(suite, suite.full) : suite.full];
    if (selection.mode === 'selected') {
      // #4742: a Go suite with no scoped command takes the selected packages in
      // the package form of its full command.
      const template = (suite.scoped || {}).command || goPackageForm(suite);
      if (typeof template !== 'string' || !PLACEHOLDER_RE.test(template)) {
        selection = { mode: 'full', fallback: 'no-scoped-command', report: 'full — no scoped command with a placeholder to narrow with' };
      } else if (!template.includes('{files}')) {
        // {dir}, {stem} and {package} expand from the FIRST file only, so they
        // would run one selected test's scope while reporting all of them.
        selection = { mode: 'full', fallback: 'no-files-placeholder', report: 'full — the scoped command has no {files} placeholder to carry every selected test' };
      } else if (packageless(template, selection.tests)) {
        selection = { mode: 'full', fallback: 'no-package', report: `full — ${packageless(template, selection.tests)}` };
      } else {
        try {
          commands = expandChunked(template, selection.tests, platform).map((c) => c.command);
        } catch (err) {
          selection = { mode: 'full', fallback: 'selection-unsafe', report: `full — a selected test is not shell-safe: ${err.message}` };
        }
      }
    }
    const { tests, ...reported } = selection;

    // #3778: a selection split to fit the command line is one run per part,
    // each carrying the suite id and selection, its report naming the part
    // (#4298). `prepare` belongs to the first
    // part only — it builds the tree once — so a failed prepare means no part
    // of this suite runs, exactly as for an unsplit run.
    commands.forEach((command, i) => {
      const phases = [];
      if (i === 0 && typeof suite.prepare === 'string' && suite.prepare.trim() !== '') {
        phases.push({ phase: 'prepare', command: suite.prepare });
      }
      phases.push({ phase: 'full', command });
      const run = { suiteId: suite.id, phases, cwd: suiteCwd(suite), kind: suite.kind, selection: partSelection(reported, i, commands.length) };
      if (commands.length > 1) run.chunk = { index: i + 1, of: commands.length };
      runs.push(run);
    });
  }

  const merged = collapseRuns(runs, (run) => [run.phases.map((p) => [p.phase, p.command]), run.selection.report]);

  return { runs: merged.runs, collapsed: merged.collapsed, manualOnly, skipped, selectedNone, notPassed: selectedNone.map((s) => s.suiteId), warnings: [] };
}

/**
 * Turn one phase's exit code into a verdict (#2852 AC7).
 *
 * The `prepare` / `full` distinction is the whole point: a non-zero `prepare`
 * means the tests never ran, so a caller must not go on to run `full` and
 * report a test failure that belongs to the build.
 *
 * This helper CLASSIFIES; blocking `in_review` is the rule's action (#2857
 * AC2). Pure — no spawn, no filesystem — so the blocking decision is testable
 * without running anything.
 *
 * A missing runner is a fourth verdict (#3012). Exit 127 is POSIX "command
 * not found"; `spawnError: 'ENOENT'` is the same condition as reported by the
 * probe (`runner-probe.js`) on any platform. Either names the runner — the
 * remedy is the host toolchain, not the tests — and still blocks review. The
 * check runs before the `prepare` branch so a `prepare` whose runner is
 * absent is not misread as a failed build. `spawnError` and `runner` are
 * optional: a call without them behaves exactly as before.
 *
 * A command the shell refused to start is a fifth (#3778). cmd.exe answers a
 * line over 8,191 characters with "The command line is too long." and exit
 * 1 — the code a test failure uses — so without this check the verdict blamed
 * the tests for a command that never started. It is recognized from the
 * captured `output`, or — only when no output was captured — on a platform
 * with a limit, from an integer non-zero exit of a `command` longer than it;
 * the verdict names the limit and the length. Checked after the missing-runner
 * check and before `prepare` (#3831): neither the build nor the tests ran, and
 * a null exit (timeout or signal kill) is never read as a refusal. A `.cmd`
 * shim's refusal (#3855) is recognized too: "The input line is too long."
 * always, and "The syntax of the command is incorrect." only for a command
 * over `commandLineBudget`, since cmd.exe prints it for ordinary bad syntax.
 *
 * @returns {{verdict: string, phase: string, blocksReview: boolean, runner?: string|null,
 *            length?: number, limit?: number}}
 */
function classifyRunResult({ phase, exitCode, spawnError, command, runner, output, platform = process.platform } = {}) {
  // #3831: a missing runner is decided before the length heuristic, so an
  // over-limit command whose runner is absent still names the runner.
  if (exitCode === 127 || spawnError === 'ENOENT') {
    const name = runner || firstToken(command);
    return { verdict: 'runner not found', phase, blocksReview: true, runner: name || null };
  }
  // Only an integer non-zero exit can be a refusal: null (timeout, signal
  // kill) never is. Captured output decides when there is any; the
  // length-only rule applies only when nothing was captured.
  if (Number.isInteger(exitCode) && exitCode !== 0) {
    const captured = typeof output === 'string' && output.trim() !== '';
    const limit = commandLineLimit(platform);
    const length = typeof command === 'string' ? command.length : null;
    const budget = commandLineBudget(platform);
    const overBudget = budget !== null && length !== null && length > budget;
    const refused = captured && (TOO_LONG_RE.test(output) || (overBudget && SYNTAX_REFUSAL_RE.test(output)));
    const overLimit = !captured && limit !== null && length !== null && length > limit;
    if (refused || overLimit) {
      return { verdict: 'command line too long', phase, blocksReview: true, length, limit: limit || COMMAND_LINE_LIMITS.win32 };
    }
  }
  if (exitCode === 0) {
    return { verdict: 'passed', phase, blocksReview: false };
  }
  if (phase === 'prepare') {
    return { verdict: 'prerequisite failed', phase: 'prepare', blocksReview: true };
  }
  return { verdict: 'tests failed', phase: 'full', blocksReview: true };
}

/**
 * The per-AC run as a plan an agent can execute (#3880): the commands to run
 * after an acceptance criterion's change, each with its suite ids and its
 * selection report.
 *
 * Resolves the suites, runs each selector at the per-AC tier (`scopedSelect`,
 * else `sweepSelect`) through `runSelector`, and hands the results to
 * `scopedInvocations` as `selections`. Runs no test: the caller runs each
 * printed command. `runSelector` is the one side effect, injected so the plan
 * is testable without a subprocess; the command line passes
 * runner-probe.js's `runSelectorCommand`.
 *
 * @param {{root?: string, changedFiles?: string[], platform?: string,
 *   runSelector: (run: {suiteId: string, command: string, cwd: string|null, selector: string}) =>
 *     {exitCode: number|null, stdout: string, spawnError?: string}}} input
 * @returns {object} `ok: false` with `error` when the config cannot be read;
 *   otherwise `runs[]` (`command`, `suiteIds`, `cwd`, `files`, `selection`,
 *   `selectionReason` when the selector gave one (#3885), `chunk` when split), `selectors[]`, `selectedNone`, `notRun`, `unmatched`,
 *   `reason`, `scopedSkipped`, `manualOnly` and `warnings`.
 */
function scopedPlan({ root = process.cwd(), changedFiles = [], runSelector, platform = process.platform } = {}) {
  const resolved = resolveSuites(root);
  if (resolved.source === 'unreadable') {
    return { ok: false, tier: 'scoped', source: resolved.source, error: `framework-config.json could not be read: ${resolved.error}` };
  }
  const files = changedFiles.map((f) => String(f).replace(/\\/g, '/'));
  const selectorSet = selectorInvocations({ suites: resolved.suites, changedFiles: files, tier: 'scoped', platform });
  // #4164: the built-in paired selector is answered here, never spawned.
  // #4271: a split selector's parts are merged into one result per suite.
  const { selections, results } = collectSelections(selectorSet.runs, (run) => (run.builtin === PAIRED_SELECTOR
    ? pairedSelection({ root, suite: resolved.suites.find((s) => s.id === run.suiteId), changedFiles: files })
    : runSelector(run)));
  const selectors = results.map(({ run, result }) => ({
    suiteId: run.suiteId, selector: run.selector, command: run.command, exitCode: result.exitCode,
    ...(run.chunk ? { chunk: run.chunk } : {}),
    ...(run.builtin ? { builtin: run.builtin } : {}),
    ...(result.spawnError ? { spawnError: result.spawnError } : {}),
  }));
  // #4034: a changed file absent from the root was deleted by the change.
  const fs = require('fs');
  const path = require('path');
  const exists = (f) => fs.existsSync(path.join(root, f));
  // #4115: launched from the project root, an unnarrowed run carries its
  // suite's worktreeExclude, as leftoverWorktrees' root pass does.
  const scoped = scopedInvocations({ suites: resolved.suites, changedFiles: files, selections, platform, exists, excludeWorktrees: !isWorktreePath(path.resolve(root)) });
  return {
    ok: true,
    tier: 'scoped',
    source: resolved.source,
    changedFiles: files,
    selectors,
    runs: scoped.runs.map((r) => ({
      command: r.command,
      suiteIds: r.suiteIds,
      cwd: r.cwd,
      files: r.files,
      selection: r.selection ? r.selection.report : 'touched tree',
      ...(r.selection && r.selection.reason ? { selectionReason: r.selection.reason } : {}),
      ...(r.chunk ? { chunk: r.chunk } : {}),
    })),
    selectedNone: scoped.selectedNone || [],
    notRun: [...selectorSet.notRun, ...scoped.notRun],
    unmatched: scoped.unmatched,
    reason: scoped.reason,
    scopedSkipped: scoped.scopedSkipped,
    manualOnly: scoped.manualOnly,
    warnings: scoped.warnings,
    ...(resolved.source === 'none' ? { message: 'No suite is declared in framework-config.json, so there is nothing to run.' } : {}),
  };
}

/**
 * Run one sweep run's phases in order (#4130). Every phase is classified with
 * `classifyRunResult()`; a failed `prepare` leaves `full` unrun and named.
 * `prepareFailed` names suites whose prepare already failed on an earlier
 * chunk — none of their later parts runs either.
 *
 * Only the verdict is kept: the phase's captured output goes to
 * `classifyRunResult()` (which reads it for a shell refusal) and nowhere else,
 * so no test count is ever parsed from runner output into the report.
 */
function runSweepPhases(run, runPhase, platform, prepareFailed) {
  const results = [];
  const blocked = run.suiteIds.some((id) => prepareFailed.has(id));
  for (const { phase, command } of run.phases) {
    if (blocked || results.some((r) => r.phase === 'prepare' && r.blocksReview)) {
      results.push({ phase, command, verdict: 'not run — prerequisite failed', blocksReview: true });
      continue;
    }
    const raw = runPhase({ phase, command, cwd: run.cwd, suiteIds: run.suiteIds }) || {};
    const exitCode = raw.exitCode === undefined ? null : raw.exitCode;
    const verdict = classifyRunResult({ phase, exitCode, spawnError: raw.spawnError, command, output: raw.output, platform });
    results.push({ phase, command, exitCode, ...(raw.spawnError ? { spawnError: raw.spawnError } : {}), ...verdict });
    if (phase === 'prepare' && verdict.blocksReview) run.suiteIds.forEach((id) => prepareFailed.add(id));
  }
  return results;
}

/**
 * Whether a sweep report discharges a test-suite AC (#3316, #4493): an AC that
 * restates the project's test command passing (`dischargedByWorkflow` in
 * ac-feasibility-prompts.json) is checked from the Step 4f result, never worked
 * as a run of its own — but only a passing, unnarrowed sweep discharges it. A
 * selection-mode run (`selected N of M`) or a suite that selected none ran
 * fewer tests than the AC names; nothing declared ran nothing. A suite the
 * `touched` sweep scope skipped (`skipped[].touchedScope`, #4589) was not run
 * either; a `sweep: false` or manual-only suite is declared outside the sweep
 * and does not count. `commands` is every `full` command the sweep ran, so the
 * session can tell whether the AC's named command differs from all of them.
 * Pure — reads the report only.
 * @param {{ok?: boolean, source?: string, runs?: object[], skipped?: {suiteId: string, touchedScope?: boolean}[],
 *   selectedNone?: object[], blocksReview?: boolean}} report
 * @returns {{discharged: boolean, reason: string, commands: string[]}}
 */
function testSuiteAcVerdict(report = {}) {
  const runs = report.runs || [];
  const commands = [...new Set(runs.flatMap((r) => (r.phases || []).filter((p) => p.phase === 'full').map((p) => p.command)))];
  const verdict = (discharged, reason) => ({ discharged, reason, commands });
  if (report.source === 'none') return verdict(false, 'nothing is declared (source none): run the AC\'s named command itself');
  if (report.ok === false || report.blocksReview) return verdict(false, 'the sweep did not pass');
  const unswept = (report.skipped || []).filter((s) => s.touchedScope).map((s) => s.suiteId);
  if (unswept.length > 0) return verdict(false, `the touched sweep scope did not sweep: ${unswept.join(', ')}`);
  if (runs.length === 0) return verdict(false, 'the sweep did not pass');
  if ((report.selectedNone || []).length > 0 || runs.some((r) => !String(r.selection || '').startsWith('full'))) {
    return verdict(false, 'a selection-mode sweep (selected N of M) ran fewer tests than the AC names');
  }
  return verdict(true, 'the full sweep passed');
}

/**
 * The Step 4f sweep as one call (#4130): resolve the suites, run each
 * `sweepSelect` selector through `runSelector`, hand the results to
 * `sweepInvocations()` as `selections`, then run every phase of every run
 * through `runPhase` — continuing after a failure, so one passing run never
 * masks another failing — and classify each with `classifyRunResult()`.
 *
 * The report carries verdicts only: no test count parsed from runner output.
 * `manualOnly` (declared, not run), `skipped` (NOT SWEPT) and `selectedNone`
 * (NOT A PASS) are named, never passes. An unreadable config runs nothing and
 * blocks.
 *
 * `deferred` (#4742) adds the end-of-run deferred set — the exclusive suites
 * and the `cannotNarrow` ones a member's Tier 1 named — to this one call, so a
 * command in both sets runs once, on one tree, and `deferredSuites[]` shows its
 * result for both; a deferred command the sweep does not hold runs after it.
 * Nothing is cached, so no result, failing or passing, is ever reused.
 * `deferredNotes` names what that set left unrun.
 *
 * @param {{root?: string, changedFiles?: string[], platform?: string,
 *   deferred?: {cannotNarrow?: string[]},
 *   runSelector: (run: {suiteId: string, command: string, cwd: string|null}) =>
 *     {exitCode: number|null, stdout: string, spawnError?: string},
 *   runPhase: (p: {phase: string, command: string, cwd: string|null, suiteIds: string[]}) =>
 *     {exitCode: number|null, spawnError?: string, output?: string}}} input
 * @returns {object} `blocksReview` true when any verdict carries it.
 */
function sweepReport({ root = process.cwd(), changedFiles = [], deferred, runSelector, runPhase, platform = process.platform } = {}) {
  const resolved = resolveSuites(root);
  const files = changedFiles.map((f) => String(f).replace(/\\/g, '/'));
  if (resolved.source === 'unreadable') {
    const blocked = sweepInvocations({ source: resolved.source, error: resolved.error });
    const report = {
      ok: false, tier: 'sweep', source: resolved.source, changedFiles: files,
      runs: [], manualOnly: [], skipped: [], selectedNone: [], warnings: [],
      blocksReview: true, verdict: blocked.verdict, message: blocked.message,
    };
    return { ...report, testSuiteAc: testSuiteAcVerdict(report) };
  }

  const selectorSet = selectorInvocations({ suites: resolved.suites, sweepScope: resolved.sweepScope, changedFiles: files, tier: 'sweep', platform });
  // #4271: a split selector's parts are merged into one result per suite.
  const { selections, results } = collectSelections(selectorSet.runs, runSelector);
  const selectors = results.map(({ run, result }) => ({
    suiteId: run.suiteId, command: run.command, exitCode: result.exitCode,
    ...(run.chunk ? { chunk: run.chunk } : {}),
    ...(result.spawnError ? { spawnError: result.spawnError } : {}),
  }));
  // #4114: launched from the project root, a full run carries its suite's
  // worktreeExclude; launched inside a .tmp-wt-* worktree it is untouched.
  const path = require('path');
  const set = sweepInvocations({ suites: resolved.suites, sweepScope: resolved.sweepScope, changedFiles: files, selections, platform, excludeWorktrees: !isWorktreePath(path.resolve(root)) });

  const prepareFailed = new Set();
  const execute = (run) => {
    const phases = runSweepPhases(run, runPhase, platform, prepareFailed);
    return {
      suiteIds: run.suiteIds,
      cwd: run.cwd,
      selection: run.selection.report,
      ...(run.chunk ? { chunk: run.chunk } : {}),
      phases,
      blocksReview: phases.some((p) => p.blocksReview),
    };
  };
  const runs = set.runs.map(execute);
  const late = deferred
    ? runDeferredSet(deferredInvocations({ suites: resolved.suites, changedFiles: files, cannotNarrow: deferred.cannotNarrow, root }), runs, execute, resolved.suites)
    : null;

  const warnings = [
    ...set.warnings,
    ...selectorSet.notRun.map((n) => `Selector for suite "${n.suiteId}" was not run: ${n.reason}`),
  ];
  // #4589: a skipped suite that did not declare `sweep: false` was left out by
  // `sweepScope: touched`, so the sweep that ran is not the full one.
  const declaredOutside = new Set(resolved.suites.filter((s) => s.sweep === false).map((s) => s.id));
  const report = {
    ok: true,
    tier: 'sweep',
    source: resolved.source,
    changedFiles: files,
    selectors,
    runs,
    collapsed: set.collapsed,
    manualOnly: set.manualOnly.map((suiteId) => ({ suiteId, status: 'declared, not run' })),
    skipped: set.skipped.map((suiteId) => ({ suiteId, status: 'NOT SWEPT', ...(declaredOutside.has(suiteId) ? {} : { touchedScope: true }) })),
    selectedNone: set.selectedNone.map((s) => ({ ...s, status: 'NOT A PASS' })),
    warnings,
    blocksReview: runs.some((r) => r.blocksReview) || Boolean(late) && late.deferredSuites.some((d) => d.blocksReview),
    ...(resolved.source === 'none'
      ? { message: 'No verificationCommands or testCommand is declared in framework-config.json, so the verification sweep was NOT run.' }
      : {}),
  };
  // #4493: the test-suite AC discharge verdict rule 08 Step 4 acts on, read
  // over the sweep's own runs: a deferred-only run is no part of the sweep.
  const testSuiteAc = testSuiteAcVerdict(report);
  if (!late) return { ...report, testSuiteAc };
  return { ...report, runs: [...runs, ...late.runs], deferredSuites: late.deferredSuites, deferredNotes: late.notes, testSuiteAc };
}

/**
 * The deferred set run against the sweep's finished runs (#4742): a command a
 * sweep run already executed in the same directory is not run again; every
 * other one runs through `execute`. Each deferred suite gets its command's
 * verdict. A suite whose command could not be built, and which no sweep run
 * holds, did not run at all and blocks, as it does Tier 1. A run of its own
 * carries its suites' `prepare` as a sweep run does, less a prepare command
 * that already passed in the same directory in this call.
 */
function runDeferredSet(plan, sweepRuns, execute, suites) {
  const key = (command, cwd) => JSON.stringify([command, cwd]);
  const swept = new Map();
  const prepared = new Set();
  const notePrepared = (run) => {
    for (const p of run.phases.filter((phase) => phase.phase === 'prepare' && !phase.blocksReview)) prepared.add(key(p.command, run.cwd));
  };
  for (const run of sweepRuns) {
    for (const p of run.phases.filter((phase) => phase.phase === 'full')) swept.set(key(p.command, run.cwd), run);
    notePrepared(run);
  }
  const preparesFor = ({ suiteIds, cwd }) => [...new Set(suites
    .filter((s) => suiteIds.includes(s.id) && typeof s.prepare === 'string' && s.prepare.trim() !== '')
    .map((s) => s.prepare))]
    .filter((command) => !prepared.has(key(command, cwd)));
  const runs = [];
  const deferredSuites = [];
  for (const planned of plan.runs) {
    let ran = swept.get(key(planned.command, planned.cwd));
    const ranBy = ran ? 'sweep' : 'deferred-suites';
    if (!ran) {
      ran = execute({
        suiteIds: planned.suiteIds, cwd: planned.cwd,
        selection: { report: planned.narrowed ? 'touched tree — deferred suite' : 'full — deferred suite' },
        phases: [...preparesFor(planned).map((command) => ({ phase: 'prepare', command })), { phase: 'full', command: planned.command }],
      });
      notePrepared(ran);
      runs.push(ran);
    }
    const phase = ran.phases.find((p) => p.blocksReview) || ran.phases[ran.phases.length - 1];
    for (const suiteId of planned.suiteIds) {
      deferredSuites.push({ suiteId, command: planned.command, ranBy, verdict: phase.verdict, blocksReview: ran.blocksReview });
    }
  }
  const sweptIds = new Set(sweepRuns.flatMap((r) => r.suiteIds));
  for (const { suiteId, reason } of plan.notRun.filter((n) => !sweptIds.has(n.suiteId))) {
    deferredSuites.push({ suiteId, ranBy: 'none', verdict: `not run — ${reason}`, blocksReview: true });
  }
  const { manualOnly, invalid, unmatchedExclusive, unmatchedCannotNarrow, warnings } = plan;
  return { runs, deferredSuites, notes: { manualOnly, invalid, unmatchedExclusive, unmatchedCannotNarrow, warnings } };
}

/**
 * The Merge-Back Review Gate's Tier 1 test selection as one call (#4134), for
 * an implementer to run before it returns: exactly what merge-back-gate.js
 * runTier1 runs over a member's changed files, so a failure is fixed in the
 * worktree rather than spending the gate's fix cycle. The selection is Tier
 * 1's — each `sweepSelect` selector (the sweep tier, never the per-AC
 * `scopedSelect`), then `scopedInvocations({ inWorktree: true, selectionTier:
 * 'sweep' })` — and so are its deferrals: an exclusive suite, a run that cannot
 * narrow, and a matched suite whose selector chose nothing are named and not
 * run, each with the note runTier1 gives it (merge-back-gate.js `deferredNote`,
 * #4148). Each narrowed run goes through `runPhase` and is classified with
 * `classifyRunResult()`; every run runs, so one passing never masks another.
 *
 * Tier 1's pass/fail rule too, from merge-back-gate.js itself rather than a
 * copy: a suite scopedInvocations could not run (`notRun` other than a
 * selector fallback, or an invalid declaration) fails the run through
 * `notRunFailure`, and a run that failed for an environmental reason
 * (`classifyEnvironmentalFailure`) is retried once after a pause, as Tier 1
 * retries it (#4117). Required lazily: merge-back-gate.js requires this module.
 *
 * Tier 1's deferrals too, through the gate's `applyTier1Deferrals`, the one
 * chain runTier1 also applies (#4585). First the minimize-staleness deferral
 * (#4336), the gate's `deferOwnStaleness` (#4000, #4014): when the selection holds
 * minimize-staleness.test.js and a stale minimize-records.json entry is on a
 * source or output among the changed files, the test is not run and is named
 * in `deferred[]` (reason `minimize-staleness`, the note runTier1 gives it),
 * and a stale entry on any other source, a record history over the cap or an
 * output-unverified record fails the run (`minimizeStaleness`). Then, over
 * what that left, the command-validation deferral (#4322), the gate's
 * `deferOwnCommandValidation` (#4319): when the selection holds
 * validate-minimized-commands.test.js and a Step-heading mismatch is on a
 * `CommandsSrc/` source among the changed files, the test is not run and is
 * named in `deferred[]` (reason `minimized-commands`), and a mismatch on any
 * other command fails the run (`minimizedCommands`). Where the minimize chain
 * is absent either check returns null and the selection is left alone.
 *
 * And, last, the /work step-parity deferral (#4578), the gate's
 * `deferOwnStepParity` (#4563): when the selection holds the step-parity tests
 * (work-shell-step-parity.test.js, command-instruction-set.test.js), the change
 * touched `CommandsSrc/work.md` and a Stage 1 / Stage 2 copy lists a different
 * step list, the tests are not run and are named in `deferred[]` (reason
 * `minimized-commands`, the note runTier1 gives each; a gate that can narrow a parity file
 * (#4577) runs its other tests, each narrowed run through `runPhase`, and names only the
 * deferred ones), and a step list that
 * disagrees with rule 08, or a task-definition gap the change added, fails the
 * run (`stepParity`). The gaps are measured against the files at the change's
 * merge base (`readBaseFile`, by default `baseFileReader` over the git of the
 * command line). The parity is guarded by
 * tests/scripts/shared/lib/test-runner.test.js against runTier1 itself.
 *
 * @param {{root?: string, changedFiles?: string[], platform?: string,
 *   runSelector: Function, runPhase: Function, settle?: Function, staleMirrors?: Function,
 *   commandMismatches?: Function, stepListDrift?: Function, readBaseFile?: Function}} input - the seams `sweepReport` takes, plus
 *   `settle`, the pause before an environmental retry — by default merge-back-gate.js's
 *   `settleEnvironment` (its `ENV_SETTLE_MS`), read at call time, so the pause has one owner (#4147),
 *   `staleMirrors`, the minimize-staleness check — by default merge-back-gate.js's `defaultStaleMirrors`,
 *   `commandMismatches`, the Step-heading check — by default merge-back-gate.js's `defaultCommandMismatches`,
 *   `stepListDrift`, the /work step-list check — by default merge-back-gate.js's `defaultStepListDrift`,
 *   and `readBaseFile`, a reader of a file at the change's merge base (null for a path not there; it throws
 *   when the base cannot be found) — without one, a gap in the task definitions cannot be compared and is reported
 * @returns {object} `runs[]`, `deferred[]`, `notRun`, `minimizeStaleness`, `minimizedCommands`, `stepParity` and `blocksReview`; `ok: false` for an unreadable config.
 */
function tier1Report({ root = process.cwd(), changedFiles = [], runSelector, runPhase, platform = process.platform, settle, staleMirrors, commandMismatches, stepListDrift, readBaseFile } = {}) {
  const gate = require('./merge-back-gate.js');
  const { notRunFailure, classifyEnvironmentalFailure, settleEnvironment, deferredNote } = gate;
  const pause = settle || settleEnvironment;
  const resolved = resolveSuites(root);
  const files = changedFiles.map((f) => String(f).replace(/\\/g, '/'));
  if (resolved.source === 'unreadable') {
    return { ok: false, tier: 'tier1', source: resolved.source, changedFiles: files, error: `framework-config.json could not be read: ${resolved.error}`, runs: [], deferred: [], blocksReview: true };
  }
  const suites = resolved.suites;
  const selectorSet = selectorInvocations({ suites, changedFiles: files, platform });
  // Tier 1's deferral chain, from the gate itself (#4585).
  // #4271: a split selector's parts are merged into one result per suite.
  const deferrals = gate.applyTier1Deferrals({
    selections: collectSelections(selectorSet.runs, runSelector).selections,
    touched: files, root, suites, readBaseFile, staleMirrors, commandMismatches, stepListDrift,
  });
  const { selections } = deferrals;
  const fs = require('fs');
  const path = require('path');
  // A changed file absent from the worktree was deleted by the change (#4034).
  const exists = (f) => fs.existsSync(path.join(root, f));
  const scoped = scopedInvocations({ suites, changedFiles: files, inWorktree: true, selections, selectionTier: 'sweep', platform, exists, root });
  // #4577: the tests of a deferred file that stay in Tier 1, a run of their own each, as runTier1 runs them.
  scoped.runs.push(...deferrals.narrowedRuns);

  const deferred = (scoped.deferred || []).map((d) => ({ suiteId: d.suiteId, reason: 'exclusive' }));
  for (const run of scoped.runs.filter((r) => !r.narrowed)) {
    for (const suiteId of run.suiteIds || [run.suiteId]) deferred.push({ suiteId, reason: 'cannot-narrow' });
  }
  // A selector that chose nothing over files its suite matches is not a check (#3889).
  const none = new Set((scoped.selectedNone || []).map((s) => s.suiteId));
  const matched = scopedInvocations({ suites: suites.filter((s) => none.has(s.id)), changedFiles: files, inWorktree: true, exists });
  for (const suiteId of new Set([...matched.runs.flatMap((r) => r.suiteIds || [r.suiteId]), ...(matched.notRun || []).map((n) => n.suiteId)])) {
    deferred.push({ suiteId, reason: 'cannot-narrow', cause: 'selected-none' });
  }

  const runs = scoped.runs.filter((r) => r.narrowed).map((run) => {
    const suiteIds = run.suiteIds || [run.suiteId];
    const invoke = () => runPhase({ phase: 'full', command: run.command, cwd: run.cwd, suiteIds }) || {};
    let raw = invoke();
    // Tier 1's environmental retry (#4117): once, after the condition settles.
    const reason = raw.exitCode !== 0 ? classifyEnvironmentalFailure(raw) : null;
    let environmental = null;
    if (reason) {
      pause();
      raw = invoke();
      const again = raw.exitCode !== 0 ? classifyEnvironmentalFailure(raw) : null;
      environmental = { reason, retried: true, ...(again ? { persisted: again } : {}) };
    }
    const exitCode = raw.exitCode === undefined ? null : raw.exitCode;
    const verdict = classifyRunResult({ phase: 'full', exitCode, spawnError: raw.spawnError, command: run.command, output: raw.output, platform });
    return {
      suiteIds, command: run.command, cwd: run.cwd, files: run.files,
      selection: run.selection ? run.selection.report : 'touched tree',
      exitCode, ...(raw.spawnError ? { spawnError: raw.spawnError } : {}), ...verdict,
      ...(environmental ? { environmental } : {}),
    };
  });
  // A suite that could not run fails, as it fails Tier 1 (#3169).
  const notRun = notRunFailure(scoped);
  return {
    ok: true,
    tier: 'tier1',
    source: resolved.source,
    changedFiles: files,
    runs,
    deferred: [
      ...deferred.map((d) => ({ ...d, note: deferredNote(d.suiteId, d.cause || d.reason) })),
      ...deferrals.deferredSuites,
    ],
    ...(notRun ? { notRun: notRun.message } : {}),
    // A check a deferral made itself and failed (minimizeStaleness, minimizedCommands, stepParity) fails as it fails Tier 1.
    ...deferrals.failureMessages,
    warnings: [...(scoped.warnings || []), ...selectorSet.notRun.map((n) => `Selector for suite "${n.suiteId}" was not run: ${n.reason}`)],
    blocksReview: runs.some((r) => r.blocksReview) || notRun !== null || deferrals.failures.length > 0,
  };
}

/** The run record's file name for a tree (#4158), at the parent's project root. */
function tier1RecordFile(tree) {
  return `.tmp-tier1-run-${tree}.json`;
}

/**
 * A top-level run record's name (#4173): tier1RecordFile over a tree as
 * worktreeState accepts one (40–64 hex). merge-back-gate.js checkReviewerTree
 * matches it, so a sibling implementer's record is never charged to a reviewer.
 */
const TIER1_RECORD_FILE = /^\.tmp-tier1-run-[0-9a-f]{40,64}\.json$/;

/** The stdout of an injected git call, trimmed. */
const gitOut = (v) => String(v && v.stdout !== undefined ? v.stdout : v || '').trim();

/**
 * The worktree's state a run record binds to (#4158): HEAD's tree and whether
 * the worktree is clean. Host-written paths (merge-back-gate.js
 * isHostWritten: .claude/settings.local.json and a /work run record, #4634)
 * are not changes, exactly as the gate's own uncommitted check does not count
 * them. Read before and
 * after the run: a record is written only when the two agree.
 *
 * @param {Function} git - `git(args)`, run in the worktree root
 * @returns {{tree: string|null, dirty: string[], error?: string}}
 */
function worktreeState(git) {
  const { parsePorcelain, isHostWritten } = require('./merge-back-gate.js');
  try {
    // Untrimmed: a porcelain line's leading space is part of its status code.
    const raw = git(['status', '--porcelain']);
    const dirty = parsePorcelain(String(raw && raw.stdout !== undefined ? raw.stdout : raw || '')).filter((p) => !isHostWritten(p));
    const tree = gitOut(git(['rev-parse', 'HEAD^{tree}']));
    return { tree: /^[0-9a-f]{40,64}$/.test(tree) ? tree : null, dirty };
  } catch (e) {
    return { tree: null, dirty: [], error: String(e && e.message ? e.message : e).split('\n')[0] };
  }
}

/**
 * Record a tier1 run so merge-back-gate.js tier1 may reuse it (#4158): the
 * tree it ran over and, per run, the suite ids, command, selection and exit
 * code. Written at the PARENT's project root — the directory holding the
 * worktree's common git dir (`git rev-parse --git-common-dir`, resolved
 * against `root`; no --path-format, which older git lacks) — never in the
 * worktree, keyed by the tree. Written only when the worktree was clean and on
 * the same tree both before the run (`before`) and after it: an uncommitted
 * change, or a commit landing mid-run, means the files tested are not the
 * tree. A failing run is recorded as it is; the gate refuses to reuse it.
 * Never throws: a git failure writes nothing and says why, and never fails
 * the run.
 *
 * @param {{report: object, git: Function, root: string, before: {tree: string|null, dirty: string[], error?: string}}} input
 * @returns {{written: true, path: string, tree: string}|{written: false, reason: string}}
 */
function writeTier1Record({ report, git, root, before }) {
  const fs = require('fs');
  const path = require('path');
  const after = worktreeState(git);
  for (const st of [before, after]) {
    if (!st || st.error) return { written: false, reason: (st && st.error) || 'the worktree state before the run was not read' };
    if (st.dirty.length) return { written: false, reason: `uncommitted changes in the worktree (${st.dirty.join(', ')}) — the files tested are not the tree` };
    if (!st.tree) return { written: false, reason: 'git returned no tree for HEAD' };
  }
  if (before.tree !== after.tree) return { written: false, reason: `HEAD's tree changed during the run (${before.tree} → ${after.tree}) — the record cannot say which tree was tested` };
  try {
    const common = gitOut(git(['rev-parse', '--git-common-dir']));
    if (!common || /[\r\n]/.test(common) || path.basename(common) !== '.git') return { written: false, reason: `the common git directory ${JSON.stringify(common)} is not a project root's .git` };
    const file = path.join(path.dirname(path.resolve(root, common)), tier1RecordFile(after.tree));
    const record = {
      version: 1, tree: after.tree, branch: checkedOutBranch(git), changedFiles: report.changedFiles,
      runs: (report.runs || []).map((r) => ({ suiteIds: r.suiteIds, command: r.command, selection: r.selection, exitCode: r.exitCode })),
    };
    fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
    return { written: true, path: file, tree: after.tree };
  } catch (e) {
    return { written: false, reason: String(e && e.message ? e.message : e).split('\n')[0] };
  }
}

/**
 * The branch the worktree has checked out, for the run record (#4198): the
 * member's teardown clears every record naming its branch, so one left by a
 * tree a later fix-cycle commit superseded goes too. Null on a detached HEAD
 * or a git failure — the record is still written, and only the tip-tree
 * lookup can then clear it.
 */
function checkedOutBranch(git) {
  try {
    const name = gitOut(git(['symbolic-ref', '--short', '-q', 'HEAD']));
    return name && !/[\r\n]/.test(name) ? name : null;
  } catch (_e) {
    return null;
  }
}

/**
 * The command line's git for the run record: merge-back-gate.js's bounded
 * cliGit, so this module stays spawn-free. Required lazily, as tier1Report
 * requires it: merge-back-gate.js requires this module.
 */
function defaultGit(root) {
  return require('./merge-back-gate.js').cliGit(root);
}

/**
 * A reader of files at the change's merge base (#4578), the baseline
 * merge-back-gate.js `deferOwnStepParity` measures task-definition gaps
 * against. runTier1 reads it at `memberBase` of the HEAD of the checkout it
 * runs in (the project root, git's main worktree, whatever branch it has
 * checked out) and the member branch. From inside a linked worktree that
 * checkout is the first entry of `git worktree list --porcelain`, always the
 * main worktree, so the base is gate.memberBase of that HEAD and this
 * worktree's HEAD: the same commit runTier1 takes, which a tracker that has
 * moved on since the worktree was cut does not change. Resolved on the first read, so a run that
 * never compares a gap asks git nothing. The reader returns null for a path not
 * at the base and throws when no base can be found, which the gate reports and
 * never takes as no gap.
 *
 * @param {Function} git - `git(args)`, run in the worktree root
 * @returns {(rel: string) => string|null}
 */
function baseFileReader(git) {
  let base;
  const resolve = () => {
    if (base !== undefined) return base;
    base = null;
    try {
      const out = git(['worktree', 'list', '--porcelain']);
      // Only the first entry (up to the first blank line): a bare main repository's
      // entry has no HEAD line, and the next entry's HEAD is a linked worktree's, never the tracker's.
      const first = String(out && out.stdout !== undefined ? out.stdout : out || '').split(/\r?\n\r?\n/)[0];
      const head = /^HEAD ([0-9a-f]{7,64})\s*$/m.exec(first);
      if (head) base = require('./merge-back-gate.js').memberBase({ git, trackerTip: null, branch: head[1] }) || null;
    } catch (_e) {
      base = null;
    }
    return base;
  };
  return (rel) => {
    const at = resolve();
    if (!at) throw new Error('the worktree has no merge base with the tracker checkout');
    try {
      const out = git(['show', `${at}:${rel}`]);
      return String(out && out.stdout !== undefined ? out.stdout : out);
    } catch (_e) {
      return null;
    }
  };
}

/**
 * The command line's selector runner. The spawn is runner-probe.js's, through
 * lib/exec.js — this module stays spawn-free. Required here, not at the top:
 * runner-probe.js requires this module.
 */
function defaultSelectorRunner(root) {
  const { runSelectorCommand } = require('./runner-probe.js');
  return (run) => runSelectorCommand(run, { root });
}

/**
 * The command line's phase runner for `sweep` (#4130). The spawn is
 * runner-probe.js's `runPhaseCommand`, as the selector's is, so this module
 * stays spawn-free. Each phase's captured output is echoed to stderr, so a
 * failure stays readable while stdout carries only the JSON report.
 */
function defaultPhaseRunner(root, write = (s) => process.stderr.write(s)) {
  const { runPhaseCommand } = require('./runner-probe.js');
  return (run) => {
    const result = runPhaseCommand(run, { root });
    if (result.output) write(result.output);
    return result;
  };
}

const USAGE = [
  'node .claude/scripts/shared/lib/test-runner.js scoped --files <changed-file...> [--root <project-root>]',
  'node .claude/scripts/shared/lib/test-runner.js sweep --files <changed-file...> [--deferred [<cannot-narrow-suite-id...>]] [--root <project-root>]',
  'node .claude/scripts/shared/lib/test-runner.js tier1 --files <changed-file...> [--root <project-root>]',
].join('\n');

const SUBCOMMANDS = Object.freeze(['scoped', 'sweep', 'tier1']);

/**
 * Command line (#3880). `scoped --files <changed...>` prints the per-AC plan
 * as JSON. Exit 0 with a plan, 1 when the config cannot be read, 2 on a usage
 * error. `sweep --files <changed...>` (#4130) runs the Step 4f sweep and
 * prints its report; exit 1 when any verdict blocks review, the unreadable
 * config included. `tier1 --files <changed...>` (#4134) runs the Merge-Back
 * Review Gate's Tier 1 selection and prints its report; exit 1 when any run
 * fails. `seams.runSelector`, `seams.runPhase`, `seams.platform` and
 * `seams.log` replace the spawns, the platform and stdout in tests;
 * `seams.staleMirrors` replaces tier1's minimize-staleness check (#4336) and
 * `seams.commandMismatches` its Step-heading check (#4322); `seams.stepListDrift`
 * its /work step-list check and `seams.readBaseFile` its merge-base reader (#4578).
 */
function cli(argv = process.argv.slice(2), seams = {}) {
  const log = seams.log || ((s) => console.log(s));
  const print = (doc) => log(JSON.stringify(doc, null, 2));
  const [sub, ...rest] = argv;
  if (!SUBCOMMANDS.includes(sub)) {
    print({ ok: false, error: sub ? `unknown subcommand: ${sub}` : 'missing subcommand', usage: USAGE });
    return 2;
  }
  let files = null;
  let deferred = null;
  let root = process.cwd();
  const values = (i) => {
    const out = [];
    while (i + 1 < rest.length && !rest[i + 1].startsWith('--')) out.push(rest[++i]);
    return out;
  };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--files') {
      files = values(i);
      i += files.length;
    } else if (rest[i] === '--deferred') {
      deferred = { cannotNarrow: values(i) };
      i += deferred.cannotNarrow.length;
    } else if (rest[i] === '--root' && i + 1 < rest.length) {
      root = rest[++i];
    } else {
      print({ ok: false, error: `unrecognized argument: ${rest[i]}`, usage: USAGE });
      return 2;
    }
  }
  if (!files || files.length === 0) {
    print({ ok: false, error: '--files takes at least one changed file', usage: USAGE });
    return 2;
  }
  if (deferred && sub !== 'sweep') {
    print({ ok: false, error: '--deferred applies to sweep alone', usage: USAGE });
    return 2;
  }
  const runSelector = seams.runSelector || defaultSelectorRunner(root);
  const platform = seams.platform || process.platform;
  if (sub === 'sweep') {
    const report = sweepReport({ root, changedFiles: files, ...(deferred ? { deferred } : {}), runSelector, runPhase: seams.runPhase || defaultPhaseRunner(root), platform });
    print(report);
    return report.blocksReview ? 1 : 0;
  }
  if (sub === 'tier1') {
    // #4158: the record merge-back-gate.js tier1 may reuse for this tree —
    // its state read before the run and again after, so a mid-run commit never binds.
    const git = seams.git || defaultGit(root);
    const before = worktreeState(git);
    const report = tier1Report({ root, changedFiles: files, runSelector, runPhase: seams.runPhase || defaultPhaseRunner(root), platform, ...(seams.settle ? { settle: seams.settle } : {}), ...(seams.staleMirrors ? { staleMirrors: seams.staleMirrors } : {}), ...(seams.commandMismatches ? { commandMismatches: seams.commandMismatches } : {}), ...(seams.stepListDrift ? { stepListDrift: seams.stepListDrift } : {}), readBaseFile: seams.readBaseFile || baseFileReader(git) });
    if (report.ok) report.runRecord = writeTier1Record({ report, git, root, before });
    print(report);
    return report.blocksReview ? 1 : 0;
  }
  const plan = scopedPlan({ root, changedFiles: files, runSelector, platform });
  print(plan);
  return plan.ok ? 0 : 1;
}

module.exports = {
  scopedPlan,
  sweepReport,
  tier1Report,
  baseFileReader,
  tier1RecordFile,
  TIER1_RECORD_FILE,
  writeTier1Record,
  USAGE,
  cli,
  resolveSelection,
  pairedSelection,
  PAIRED_SELECTOR,
  pairedFileForm,
  verifiedFileForm,
  npmTestFileForm,
  goPackageForm,
  PAIRING_CONVENTIONS_REL,
  PAIRING_SKIP_DIRS,
  resolveSuites,
  scopedInvocations,
  sweepInvocations,
  selectorInvocations,
  collectSelections,
  resolveConcurrency,
  isWholeRepo,
  deferredInvocations,
  leftoverWorktrees,
  worktreeExcludeWarnings,
  CONCURRENCY_VALUES,
  EXCLUSIVE_BY_ROLE,
  WORKTREE_PREFIX,
  isWorktreePath,
  classifyRunResult,
  testSuiteAcVerdict,
  commandLineLimit,
  commandLineBudget,
  expandChunked,
  firstToken,
  SCOPING_MODES,
  DEFAULT_SCOPING_MODE,
  SELECTION_TIERS,
};

// After module.exports: runner-probe.js, which the command line requires,
// requires this module back and must find its exports complete.
if (require.main === module) {
  process.exitCode = cli();
}
