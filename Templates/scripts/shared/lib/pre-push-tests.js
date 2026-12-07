#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.128.0
 *
 * The pre-push test run (#3973): the tests covering every file a push would
 * publish, run locally before the push. One implementation for `/done` Step 0
 * and `/prepare-release` Step 3.2 (#3677), so the two cannot drift.
 *
 * RANGE. `@{u}..HEAD` when the branch tracks an upstream; otherwise the
 * merge-base with the default branch (`origin/HEAD`) — a branch with no
 * upstream publishes everything since it left the default branch.
 *
 * RUN. The project's suites, never a named runner: `resolveSuites()` →
 * `selectorInvocations()` (a suite declaring `sweepSelect` is narrowed by its
 * own selector) → `sweepInvocations()`, then each run's phases in order
 * (`prepare`, then `full`; a failed `prepare` skips `full`), each classified by
 * `classifyRunResult()`. The same plan `/work` Step 4f runs.
 *
 * VERDICT. `fail` (a run did not pass) and `stop` (no range, or an unreadable
 * `framework-config.json`) block. `untested` (no declared suite, or declared
 * suites none of which was swept for these files — then `reason` names the
 * unswept suites), `partial` (a swept suite's selector chose no test, even
 * when it was the only swept suite) and `nothing-to-test` (nothing unpushed)
 * do not block, and none of them is a pass: each names the files no test ran
 * against. A failing run carries the tail of its output so the caller can name
 * each failing test; this helper parses no runner's output.
 *
 * REUSE (#4316). Given the issue set and the last `/work` end-of-run sweep
 * verdict (`--issues`, `--sweep-verdict`), a run is skipped when that verdict
 * `passed`, covers every issue in the set, was taken over `range.head`'s tree,
 * and records each of the run's suites as run unnarrowed (`full`) with the
 * identical command. Skipped runs are listed in `reused`; `reused` is the
 * verdict only when every swept run was. A reuse is trusted, not verified
 * (`sweepReuse.verified: false`). Absent either flag, every suite runs.
 *
 * NEVER THROWS for an expected outcome. Node built-ins and relative
 * `shared/lib` requires only (runtime dependency contract,
 * `04-deployment-awareness.md`).
 *
 * CLI: `node pre-push-tests.js [--root <dir>] [--issues <N,...> --sweep-verdict <file>]`
 * prints one JSON envelope and exits 1 when it blocks, 0 otherwise.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const testRunner = require('./test-runner.js');

const { runSelectorCommand } = require('./runner-probe.js');

/** How much of a failing run's output the envelope keeps, and how many failure-looking lines. */
const OUTPUT_TAIL_LINES = 200;
const FAILURE_LINES_MAX = 60;
// Runner-agnostic failure markers: no runner's format is parsed, the caller
// names the failing tests from these lines (and the tail) as /work Step 4f does.
// The word forms stand alone (#3979): `fail` inside a path such as
// `done-fail-path.test.js` or `tests\fail\x.test.js` is not a marker, so a word
// character (`_` included), `-`, `/`, `\` or `.` before it, or after it one of
// those or a `.` that continues the path, rules it out. A sentence-ending
// period does not: `Test failed.` is still a marker. A line that marks a pass
// is never a failure line.
const FAILURE_LINE_RE = /(?<![\w./\\-])(fail(ed|ing|ure|s)?|error)(?![\w/\\-]|\.\w)|✕|✖|●|^not ok\b/i;
const PASSING_LINE_RE = /^\s*(✓|✔|√|PASS\b|ok\b)/;

/** Default-branch refs tried, in order, for a branch with no upstream (origin/HEAD is set only by a clone or `git remote set-head`). */
const DEFAULT_BRANCH_REFS = ['origin/HEAD', 'origin/main', 'origin/master'];

/**
 * Bounds on this helper's spawns (#2469), the same as merge-back-gate.js's CLI:
 * a git lookup, and one declared suite run. A run that hits its bound returns a
 * null exit code with `spawnError: 'ETIMEDOUT'`, which classifyRunResult()
 * reports as a failure — a hung suite blocks the push, it never hangs `/done`.
 */
const GIT_TIMEOUT_MS = 60_000;
const SUITE_TIMEOUT_MS = 30 * 60_000;

/** Run git with an argument list; never throws. */
function defaultGit(root) {
  return (args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
    return { status: r.status, stdout: r.stdout || '' };
  };
}

/**
 * Run one shell command; never throws. Output is stdout and stderr together.
 * The caller's `timeout` bounds the spawn (#3985): runSelectorCommand passes
 * runner-probe.js SELECTOR_TIMEOUT_MS, so a hung selector cannot run under the
 * suite bound. A suite run passes none and gets SUITE_TIMEOUT_MS.
 */
function defaultExec(command, { cwd, timeout: boundMs = SUITE_TIMEOUT_MS } = {}) {
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: boundMs });
  return {
    exitCode: r.status,
    spawnError: r.error ? r.error.code : undefined,
    stdout: r.stdout || '',
    output: `${r.stdout || ''}${r.stderr || ''}`,
  };
}

/**
 * The commits a push would publish, as a base, the head they end at, and the
 * files they change.
 *
 * The diff is three-dot (`base...HEAD`): only the commits this push publishes,
 * never a diverged upstream's own. `core.quotePath=false` and `-z` return each
 * path as itself — a non-ASCII or special path is not C-quoted — the same
 * form as branch-diff.js. `head` is the commit tested, so a caller can see the
 * branch moved before it pushes.
 * @returns {{ok: true, source: 'upstream'|'merge-base', base: string, head: string, files: string[]}
 *          | {ok: false, reason: string}}
 */
function resolvePushRange({ root = process.cwd(), git = defaultGit(root) } = {}) {
  let base;
  let source;
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (upstream.status === 0) {
    const sha = git(['rev-parse', '@{u}']);
    if (sha.status !== 0 || !sha.stdout.trim()) return { ok: false, reason: 'git rev-parse @{u} failed' };
    base = sha.stdout.trim();
    source = 'upstream';
  } else {
    for (const ref of DEFAULT_BRANCH_REFS) {
      const mb = git(['merge-base', 'HEAD', ref]);
      if (mb.status === 0 && mb.stdout.trim()) { base = mb.stdout.trim(); break; }
    }
    if (!base) {
      return { ok: false, reason: `no upstream, and git merge-base HEAD failed against ${DEFAULT_BRANCH_REFS.join(', ')} — the unpushed range is unknown` };
    }
    source = 'merge-base';
  }
  const headSha = git(['rev-parse', 'HEAD']);
  if (headSha.status !== 0 || !headSha.stdout.trim()) return { ok: false, reason: 'git rev-parse HEAD failed — the head to test is unknown' };
  const diff = git(['-c', 'core.quotePath=false', 'diff', '--name-only', '-z', `${base}...HEAD`]);
  if (diff.status !== 0) return { ok: false, reason: `git diff --name-only ${base}...HEAD failed` };
  const files = diff.stdout.split('\0').filter((f) => f !== '');
  return { ok: true, source, base, head: headSha.stdout.trim(), files };
}

function tail(text, lines = OUTPUT_TAIL_LINES) {
  return String(text || '').replace(/\s+$/, '').split('\n').slice(-lines).join('\n');
}

/**
 * Lines that look like a failure, anywhere in the output — a test named above
 * the tail is still found. Passing lines are dropped before the cap (#3979), so
 * a run whose passing titles say "fail" cannot push the real markers past it.
 */
function failureLines(text) {
  return String(text || '').split('\n').map((l) => l.replace(/\r$/, ''))
    .filter((l) => !PASSING_LINE_RE.test(l) && FAILURE_LINE_RE.test(l))
    .slice(0, FAILURE_LINES_MAX);
}

/**
 * A suite's cwd resolved inside the project root, or null when it escapes it.
 * The same rule as runner-probe.js runSelectorCommand: a config-declared cwd
 * reaches a spawn, so it is contained before anything runs.
 */
function containedCwd(root, dir) {
  const base = path.resolve(root);
  const cwd = dir ? path.resolve(base, dir) : base;
  const rel = path.relative(base, cwd);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return cwd;
}

/** Adapt an `{exitCode, stdout}`-returning exec to the throw-on-failure shape runSelectorCommand expects. */
function throwingExec(exec) {
  return (command, opts) => {
    const r = exec(command, opts);
    if (r.exitCode === 0) return r.stdout !== undefined ? r.stdout : r.output;
    const err = new Error(`selector exited ${r.exitCode}`);
    if (Number.isInteger(r.exitCode)) { err.status = r.exitCode; err.stdout = r.stdout !== undefined ? r.stdout : r.output; } else err.code = r.spawnError || 'ESPAWN';
    throw err;
  };
}

const REUSE_NOTE = 'The sweep verdict is read from a tracker comment anyone with write access can post, with no signature: a reused suite is trusted, not verified.';

/**
 * Whether the last `/work` end-of-run sweep verdict may stand in for this
 * push's suite runs (#4316). Eligible only when it `passed`, covers every
 * issue in `issues`, and its tree is `headTree` — any HEAD move (a rebase, a
 * peer commit, a fix) changes the tree and re-runs. Which suites are then
 * reused is decided per suite in runPrePushTests. Pure.
 * @param {{sweep?: object|null, issues?: number[]|null, headTree?: string|null}} input
 * @returns {{eligible: boolean, reason: string, tree: string|null, suites: object[], verified: false, note: string}}
 */
function sweepReuse({ sweep = null, issues = null, headTree = null } = {}) {
  const tree = sweep && typeof sweep.tree === 'string' ? sweep.tree.toLowerCase() : null;
  const out = (eligible, reason) => ({
    eligible, reason, tree, suites: eligible ? sweep.suites : [], verified: false, note: REUSE_NOTE,
  });
  if (!sweep || !Array.isArray(issues) || issues.length === 0) return out(false, 'no-input');
  if (sweep.verdict !== 'passed') return out(false, 'verdict-not-passed');
  const covered = Array.isArray(sweep.issues) ? sweep.issues.map(Number) : [];
  if (!issues.every((n) => covered.includes(n))) return out(false, 'issues-not-covered');
  // A marker that predates #4316 records neither.
  if (!tree) return out(false, 'no-tree');
  if (!Array.isArray(sweep.suites) || sweep.suites.length === 0) return out(false, 'no-suites');
  if (!headTree) return out(false, 'tree-unknown');
  if (tree !== String(headTree).toLowerCase()) return out(false, 'tree-differs');
  return out(true, 'tree-matches');
}

/**
 * The plan run a passing sweep already covered (#4316), or null: the run is
 * unnarrowed (`full`) here, and every suite it carries is recorded by the
 * sweep as run unnarrowed with exactly this `full`-phase command. A suite the
 * sweep ran by selection is never reused — the sweep selected over the
 * processed issues' changes, this run over the unpushed range.
 */
function reusedBy(run, reuse) {
  if (!reuse || !reuse.eligible || !run.selection || run.selection.mode !== 'full') return null;
  const full = run.phases.find((p) => p.phase === 'full');
  if (!full) return null;
  const suiteIds = run.suiteIds || [run.suiteId];
  const covered = suiteIds.every((id) => reuse.suites.some((s) => s && s.id === id && s.mode === 'full' && s.command === full.command));
  return covered ? { suiteIds, command: full.command, selection: run.selection.report } : null;
}

/**
 * Run the tests covering `files` and decide whether the push may proceed.
 * `reuse` (#4316) is sweepReuse()'s answer; absent, every suite runs.
 * @returns {{verdict: 'pass'|'reused'|'partial'|'fail'|'stop'|'untested'|'nothing-to-test',
 *            blocks: boolean, source?: string, reason?: string, runs: object[], reused: object[],
 *            failed: object[], notAPass: object[], untestedFiles: string[],
 *            manualOnly: string[], skipped: string[], warnings: string[]}}
 */
function runPrePushTests({
  root = process.cwd(), files = [], resolve = testRunner.resolveSuites, exec = defaultExec, platform = process.platform, reuse = null,
} = {}) {
  const base = { runs: [], reused: [], failed: [], notAPass: [], untestedFiles: [], manualOnly: [], skipped: [], warnings: [] };
  if (files.length === 0) return { ...base, verdict: 'nothing-to-test', blocks: false };

  const resolved = resolve(root);
  if (resolved.source === 'unreadable') {
    return { ...base, source: 'unreadable', verdict: 'stop', blocks: true, reason: `framework-config.json could not be read: ${resolved.error}` };
  }
  if (resolved.source === 'none' || resolved.suites.length === 0) {
    return { ...base, source: resolved.source, verdict: 'untested', blocks: false, untestedFiles: [...files],
      reason: 'no test suite is declared, so no test ran against the files this push publishes' };
  }

  // Selectors run through runner-probe.js runSelectorCommand — the runner the
  // per-AC plan uses — which contains the suite cwd and bounds the run.
  // #4271: a selector over the command-line budget is split into parts, and
  // collectSelections merges their answers into one result per suite.
  const sel = testRunner.selectorInvocations({ suites: resolved.suites, sweepScope: resolved.sweepScope, changedFiles: files, platform });
  const { selections } = testRunner.collectSelections(sel.runs,
    (s) => runSelectorCommand({ command: s.command, cwd: s.cwd }, { root, exec: throwingExec(exec) }));

  const plan = testRunner.sweepInvocations({
    suites: resolved.suites, sweepScope: resolved.sweepScope, changedFiles: files, selections, source: resolved.source, platform,
    // #4114: a push launched inside a .tmp-wt-* worktree has it as its root;
    // only a root launch appends the suites' worktreeExclude.
    excludeWorktrees: !testRunner.isWorktreePath(path.resolve(root)),
  });

  const runs = [];
  const reused = [];
  const failed = [];
  for (const run of plan.runs) {
    const covered = reusedBy(run, reuse);
    if (covered) { reused.push(covered); continue; }
    const suiteIds = run.suiteIds || [run.suiteId];
    let outcome = { verdict: 'passed' };
    const phases = [];
    const cwd = containedCwd(root, run.cwd);
    if (cwd === null) {
      // A config-declared cwd outside the project is refused, never run — and
      // a refused suite is not a pass, so it blocks like any failure.
      outcome = { verdict: `suite cwd ${JSON.stringify(run.cwd)} resolves outside the project root`, outputTail: '', failureLines: [] };
    } else {
      for (const p of run.phases) {
        const r = exec(p.command, { cwd });
        const c = testRunner.classifyRunResult({ phase: p.phase, exitCode: r.exitCode, spawnError: r.spawnError, command: p.command, output: r.output, platform });
        phases.push({ phase: p.phase, command: p.command, exitCode: r.exitCode, verdict: c.verdict });
        if (c.verdict !== 'passed') {
          outcome = { verdict: c.verdict, outputTail: tail(r.output), failureLines: failureLines(r.output) };
          break;
        }
      }
    }
    const entry = { suiteIds, selection: run.selection && run.selection.report, phases, verdict: outcome.verdict };
    runs.push(entry);
    if (outcome.verdict !== 'passed') failed.push({ ...entry, outputTail: outcome.outputTail, failureLines: outcome.failureLines });
  }

  const notAPass = plan.selectedNone.map((s) => ({ suiteIds: [s.suiteId], report: s.report, reason: s.reason, untestedFiles: [...files] }));
  // #3980: a selector that chose no test is `partial` even when it was the only
  // swept suite — a suite was declared and asked. `untested` with suites
  // declared means none was swept for these files; the reason names them.
  let verdict = 'pass';
  let reason;
  if (failed.length) verdict = 'fail';
  else if (notAPass.length) verdict = 'partial';
  // #4316: every swept suite was covered by the passing sweep, so none ran.
  else if (runs.length === 0 && reused.length > 0) verdict = 'reused';
  else if (runs.length === 0) {
    verdict = 'untested';
    const notSwept = [...(plan.skipped || []), ...(plan.manualOnly || [])];
    reason = `no declared suite was swept for the files this push publishes (not swept: ${notSwept.join(', ') || 'none'})`;
  }

  return {
    ...base,
    source: resolved.source,
    verdict,
    ...(reason ? { reason } : {}),
    blocks: verdict === 'fail',
    runs,
    reused,
    failed,
    notAPass,
    untestedFiles: verdict === 'untested' ? [...files] : [],
    manualOnly: plan.manualOnly || [],
    skipped: plan.skipped || [],
    warnings: [...(sel.notRun || []).map((n) => `selector for ${n.suiteId} not run: ${n.reason}`), ...(plan.warnings || [])],
  };
}

/**
 * Resolve the range and run the tests; the envelope and the exit code.
 * @returns {{exitCode: 0|1, envelope: object}}
 */
function cli({ argv = [], root, git, resolve, exec, platform, readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  };
  const dir = flag('--root') || root || process.cwd();
  const runGit = git || defaultGit(dir);
  const range = resolvePushRange({ root: dir, git: runGit });
  if (!range.ok) {
    return { exitCode: 1, envelope: { ok: false, verdict: 'stop', blocks: true, reason: range.reason, range: null } };
  }
  const reuse = reuseFromArgs({ issuesArg: flag('--issues'), verdictArg: flag('--sweep-verdict'), dir, head: range.head, git: runGit, readFile });
  const result = runPrePushTests({ root: dir, files: range.files, resolve, exec, platform, reuse });
  return {
    exitCode: result.blocks ? 1 : 0,
    envelope: { ok: true, range: { source: range.source, base: range.base, head: range.head, files: range.files }, ...result, sweepReuse: summarizeReuse(reuse) },
  };
}

/**
 * sweepReuse() from the CLI's `--issues <N,...>` and `--sweep-verdict <file>`
 * (the `sweep` object push-ride-alongs.js returns, which /done writes to a
 * scratch file). Absent either, `no-input`; an unreadable file, or a head
 * whose tree git cannot name, is never eligible. This helper reads no tracker.
 */
function reuseFromArgs({ issuesArg, verdictArg, dir, head, git, readFile }) {
  const issues = issuesArg ? issuesArg.split(',').map((s) => Number(s.trim().replace(/^#/, ''))).filter((n) => Number.isInteger(n) && n > 0) : null;
  if (!verdictArg || !issues || issues.length === 0) return sweepReuse({});
  // /done writes the file in the project root; a path outside it is not read.
  const file = containedCwd(dir, verdictArg);
  if (file === null) return { ...sweepReuse({}), reason: 'verdict-outside-root' };
  let sweep;
  try {
    sweep = JSON.parse(readFile(file));
  } catch (e) {
    return { ...sweepReuse({}), reason: 'verdict-unreadable', error: String((e && e.message) || e).split('\n')[0] };
  }
  const t = git(['rev-parse', `${head}^{tree}`]);
  const headTree = t.status === 0 && t.stdout.trim() ? t.stdout.trim() : null;
  return sweepReuse({ sweep, issues, headTree });
}

/** The envelope's `sweepReuse`: the decision, without the marker's suite list. */
function summarizeReuse(reuse) {
  const rest = { ...reuse };
  delete rest.suites;
  return rest;
}

module.exports = {
  resolvePushRange, runPrePushTests, sweepReuse, cli, containedCwd, defaultExec,
  OUTPUT_TAIL_LINES, FAILURE_LINES_MAX, DEFAULT_BRANCH_REFS, GIT_TIMEOUT_MS, SUITE_TIMEOUT_MS,
};

if (require.main === module) {
  const { exitCode, envelope } = cli({ argv: process.argv.slice(2) });
  process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
  process.exitCode = exitCode;
}
