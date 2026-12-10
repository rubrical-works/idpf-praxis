#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * select-related-tests.js — a generic Jest `sweepSelect` selector (#4181).
 *
 * Given the files a change touched, asks the project's own Jest which test
 * files can observe them — `jest --listTests --findRelatedTests <files>`, the
 * module graph Jest already keeps — and prints the selector contract
 * `test-runner.js` parses: one JSON document,
 *
 *   { "mode": "selected" | "none" | "full", "tests": [...], "total": N, "reason": "..." }
 *
 * `tests` are relative to the working directory, `/`-separated; `total` is
 * every test file Jest lists, so the sweep can report "selected N of M".
 *
 * A selector that cannot decide never decides fewer tests. Each of these
 * resolves to `mode: "full"`, naming why:
 *   - no changed files;
 *   - a change to a file that alters how every test runs — a `package.json`,
 *     a lockfile, a Jest config or setup file, a Babel config (FULL_TRIGGERS);
 *   - a changed file that no longer exists: what required it cannot be traced;
 *   - Jest not found under any `node_modules` from the working directory up;
 *   - Jest exiting non-zero, or any other error.
 *
 * What it does not see: Jest's graph follows `require`/`import`, so a test
 * reading a changed data file with `fs` is not related to it. A project whose
 * tests read fixtures that way writes its own selector to the same contract
 * (`Reference/work-execution.md`, Step 4f).
 *
 * Declared in a suite as:
 *   "sweepSelect": "node .claude/scripts/shared/select-related-tests.js --files {files}"
 *
 * Node built-ins only, per the runtime dependency contract: it runs the
 * project's Jest as a child process, never `require`s it.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const toPosix = (p) => String(p).replace(/\\/g, '/');

/** Basenames whose change alters how every test runs, wherever they sit. */
const FULL_TRIGGER_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  '.babelrc',
]);

/** Basename prefixes for the same — Jest config and setup files, Babel config — with a script or JSON extension. */
const FULL_TRIGGER_PREFIXES = ['jest.config.', 'jest.setup.', 'babel.config.'];
const CONFIG_EXTENSIONS = ['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.json'];

/**
 * @param {string} file a changed path
 * @returns {boolean} whether a change to it forces the full suite
 */
function isFullTrigger(file) {
  const base = path.posix.basename(toPosix(file));
  if (FULL_TRIGGER_NAMES.has(base)) return true;
  return FULL_TRIGGER_PREFIXES.some((p) => base.startsWith(p))
    && CONFIG_EXTENSIONS.some((ext) => base.endsWith(ext));
}

/**
 * Jest's bin, found by walking up from `cwd` through each `node_modules` —
 * so a worktree reading its parent's install resolves it too. Walked by hand:
 * Jest's package `exports` hides `bin/jest.js` from `require.resolve`.
 * @param {string} cwd
 * @returns {string|null} the bin's path, or null when no Jest is installed
 */
function findJest(cwd) {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const bin = path.join(dir, 'node_modules', 'jest', 'bin', 'jest.js');
    if (fs.existsSync(bin)) return bin;
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * Each Jest listing's time limit. The sweep kills a selector at runner-probe.js
 * SELECTOR_TIMEOUT_MS (120 s); two listings inside that budget let a slow Jest
 * end in this script's own `full` verdict, naming why, rather than a kill.
 */
const JEST_TIMEOUT_MS = 50000;

/** Run the Jest bin under this Node; throws on a non-zero exit or a timeout. */
function execJest(bin, args, cwd) {
  return execFileSync(process.execPath, [bin, ...args], {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: JEST_TIMEOUT_MS,
  });
}

/**
 * Decide which Jest tests a change set needs. Every repository fact is
 * injected, so the rules are testable without spawning Jest.
 *
 * @param {object} input
 * @param {string[]} input.files the changed paths, relative to `cwd`
 * @param {string} input.cwd the project directory Jest runs in
 * @param {(cwd: string) => string|null} input.findJest the Jest bin, or null
 * @param {(bin: string, args: string[], cwd: string) => string} input.exec runs the bin, returns stdout; throws on failure
 * @param {(p: string) => boolean} input.exists whether a changed path (relative to `cwd`) exists
 * @returns {{mode: 'selected'|'none'|'full', tests: string[], total?: number, reason: string}}
 */
function selectRelated({ files, cwd, findJest: find, exec, exists }) {
  const full = (reason) => ({ mode: 'full', tests: [], reason });
  const changed = [...new Set((files || []).map(toPosix).filter(Boolean))];
  if (changed.length === 0) return full('no changed files to select from');

  const trigger = changed.find(isFullTrigger);
  if (trigger) return full(`${trigger} changes how every test runs`);

  const gone = changed.find((f) => !exists(f));
  if (gone) return full(`${gone} is deleted, so what required it cannot be traced`);

  const bin = find(cwd);
  if (!bin) return full('Jest not found in any node_modules from the working directory up');

  const list = (args) => String(exec(bin, ['--listTests', ...args], cwd))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && path.isAbsolute(l))
    .map((l) => toPosix(path.relative(cwd, l)));

  let all;
  let tests;
  try {
    all = list([]);
    tests = [...new Set(list(['--findRelatedTests', ...changed]))].sort();
  } catch (err) {
    return full(`Jest failed, running everything: ${String(err.message).split('\n')[0]}`);
  }
  return tests.length > 0
    ? { mode: 'selected', tests, total: all.length, reason: `${tests.length} Jest test file(s) relate to the ${changed.length} changed file(s)` }
    : { mode: 'none', tests: [], total: all.length, reason: 'no Jest test relates to the changed files' };
}

/** `--files` takes every following argument up to the next `--` flag. */
function parseFiles(argv) {
  const at = argv.indexOf('--files');
  if (at === -1) return [];
  const files = [];
  for (let i = at + 1; i < argv.length && !argv[i].startsWith('--'); i++) files.push(argv[i]);
  return files;
}

/**
 * CLI: `node select-related-tests.js --files <path...>`. Prints one JSON
 * verdict; any thrown error resolves to mode full, still printed.
 * @returns {object} the verdict
 */
function main(argv = process.argv.slice(2), deps = {}) {
  const cwd = deps.cwd || process.cwd();
  const log = deps.log || ((s) => console.log(s));
  let verdict;
  try {
    verdict = selectRelated({
      files: parseFiles(argv),
      cwd,
      findJest: deps.findJest || findJest,
      exec: deps.exec || execJest,
      exists: deps.exists || ((p) => fs.existsSync(path.resolve(cwd, p))),
    });
  } catch (err) {
    verdict = { mode: 'full', tests: [], reason: `selection failed, running everything: ${String(err.message).split('\n')[0]}` };
  }
  log(JSON.stringify(verdict));
  return verdict;
}

if (require.main === module) {
  main();
}

module.exports = { JEST_TIMEOUT_MS, selectRelated, isFullTrigger, findJest, parseFiles, main };
