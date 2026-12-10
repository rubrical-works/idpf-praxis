// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 *
 * Jest per-run temp root (#4224): a test run leaves the OS temp directory as
 * it found it.
 *
 * Setup creates one directory, `<os.tmpdir()>/idpf-jest-run-<pid>-<random>`,
 * and points TEMP, TMP and TMPDIR at it before any worker starts. Workers, and
 * every child a test spawns with the inherited environment, then resolve
 * `os.tmpdir()` inside that root: fixture directories and the caches of nested
 * Jest runs land there, and teardown removes the root with everything in it.
 * Jest runs globalTeardown after a failing run too, so the root goes either way.
 * A root a process a test started still holds after the retries is left
 * behind with a warning naming it, never a failed run (#4279).
 *
 * The top-level run's own cache is not moved: Jest resolves its default
 * `cacheDirectory` while reading the config, before globalSetup runs, so that
 * cache stays where it was and is reused run after run.
 *
 * One module serves both hooks, because Jest's globalSetup and globalTeardown
 * each take a path to a module whose export is a function:
 *
 *   globalSetup:    '<rootDir>/.claude/scripts/shared/jest-temp-root.js',
 *   globalTeardown: '<rootDir>/.claude/scripts/shared/jest-temp-root.js',
 *
 * The first call in a process sets up; the next call in the same process tears
 * down. A run recorded by another process — the parent of a nested Jest run,
 * whose environment the child inherits — is left alone, and the child sets up
 * its own root inside the parent's. A project with its own globalSetup calls
 * `setup()` and `teardown()` from it instead; `teardown()` writes the
 * left-behind warning to stderr itself and returns the path as `leftBehind`.
 *
 * Node built-ins only: deployed to projects, run from the hub.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Prefix of every per-run root; teardown removes nothing else. */
const RUN_PREFIX = 'idpf-jest-run-';
/** Environment key carrying the run record from setup to teardown. */
const STATE_KEY = 'IDPF_JEST_TEMP_ROOT_STATE';
/** The variables `os.tmpdir()` reads: TEMP/TMP on Windows, TMPDIR elsewhere. */
const TEMP_KEYS = ['TEMP', 'TMP', 'TMPDIR'];

function readState(env) {
  if (!env[STATE_KEY]) return null;
  try {
    const state = JSON.parse(env[STATE_KEY]);
    return state && typeof state.root === 'string' ? state : null;
  } catch (_) {
    return null;
  }
}

/**
 * Create the per-run root and point the temp variables at it.
 * @param {{env?: object, tmpdir?: string}} [opts]
 * @returns {string} the root
 */
function setup({ env = process.env, tmpdir = os.tmpdir() } = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir, `${RUN_PREFIX}${process.pid}-`));
  const prior = {};
  for (const key of TEMP_KEYS) if (env[key] !== undefined) prior[key] = env[key];
  for (const key of TEMP_KEYS) env[key] = root;
  env[STATE_KEY] = JSON.stringify({ root, pid: process.pid, prior });
  return root;
}

/**
 * Retried removal: on Windows a worker or child still exiting can hold a handle
 * under the root for a moment (EBUSY, EPERM, ENOTEMPTY), and one transient
 * failure must not fail an otherwise passing run.
 */
const RM_OPTIONS = Object.freeze({ recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
/**
 * Removal errors that mean something still holds a folder under the root
 * (#4279): after the retries the root is left behind and reported, never
 * thrown, because the run's own result is already decided.
 */
const HELD_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);

/**
 * Restore the temp variables setup replaced and remove the root. Without a
 * recorded run, or with a recorded root that is not a per-run directory, it
 * changes nothing. A root still held after the retries is warned about,
 * naming it, through `warn` (stderr by default; `null` when the caller reports
 * it itself) and returned as `leftBehind` with the error; any other removal
 * error is thrown. The variables are restored either way.
 * @param {{env?: object, rm?: Function, warn?: Function|null}} [opts]
 * @returns {{removed: string|null, leftBehind?: string, error?: Error}}
 */
function teardown({ env = process.env, rm = fs.rmSync, warn = defaultWarn } = {}) {
  const state = readState(env);
  if (!state || !path.basename(state.root).startsWith(RUN_PREFIX)) return { removed: null };
  for (const key of TEMP_KEYS) {
    if (Object.prototype.hasOwnProperty.call(state.prior || {}, key)) env[key] = state.prior[key];
    else delete env[key];
  }
  delete env[STATE_KEY];
  try {
    rm(state.root, RM_OPTIONS);
  } catch (error) {
    if (!HELD_CODES.has(error.code)) throw error;
    const out = { removed: null, leftBehind: state.root, error };
    if (warn) warn(leftBehindWarning(out));
    return out;
  }
  return { removed: state.root };
}

/**
 * The function Jest calls for globalSetup and for globalTeardown: tear down a
 * run this process set up, otherwise set one up.
 * A root left behind at teardown is a warning, never a failed run (#4279).
 * @param {{env?: object, tmpdir?: string, rm?: Function, warn?: Function}} [opts]
 */
async function jestEntry(opts = {}) {
  const env = opts.env || process.env;
  const state = readState(env);
  if (state && state.pid === process.pid) teardown({ env, rm: opts.rm, warn: opts.warn || defaultWarn });
  else setup({ env, tmpdir: opts.tmpdir || os.tmpdir() });
}

/** The warning for a root teardown could not remove: names it and why. */
function leftBehindWarning({ leftBehind, error }) {
  const why = error ? `${error.code || error.name}: ${error.message}` : 'unknown error';
  return `jest-temp-root: the per-run temp root was left behind (${why}); a process a test started ` +
    `probably still holds a folder in it. Tests are not affected; delete it once that process ends: ${leftBehind}`;
}

const defaultWarn = (message) => process.stderr.write(`Warning: ${message}\n`);

/** The value both Jest hooks are given when this helper is wired in. */
const ENTRY = '<rootDir>/.claude/scripts/shared/jest-temp-root.js';
const HOOK_KEYS = ['globalSetup', 'globalTeardown'];
/**
 * What a wired config now depends on. In a Praxis Hub Manager project
 * `.claude/scripts/shared` is a link into the hub, not a committed directory, so
 * a checkout without it (CI, a teammate without the hub) cannot load the hooks
 * and Jest fails before any test runs.
 */
const HUB_LINK_NOTE = 'The Jest config now loads .claude/scripts/shared/jest-temp-root.js on every run. ' +
  'Where .claude/scripts/shared is a link into the Praxis Hub Manager hub, every checkout that runs Jest ' +
  '(CI included) needs that link or a copy of the file, or Jest fails to load globalSetup; remove the two keys to undo.';
/** Jest's config files, in the order Jest itself looks for them. */
const CONFIG_FILES = ['jest.config.js', 'jest.config.ts', 'jest.config.mjs', 'jest.config.cjs', 'jest.config.json'];

const manualLines = () => HOOK_KEYS.map((k) => `${k}: '${ENTRY}'`).join(', ');

function conflictMessage(file, conflicts) {
  return `${file} already sets ${conflicts.join(' and ')}; it is not overwritten. ` +
    'To keep its own hook and still get a per-run temp root, call this helper\'s setup() from ' +
    'your globalSetup and teardown() from your globalTeardown (.claude/scripts/shared/jest-temp-root.js). ' +
    'A root a running process still holds is left behind with a warning on stderr naming it, not a failed run.';
}

const manualMessage = (file, why) =>
  `${file} cannot be edited safely (${why}); nothing was written. Add these two keys yourself: ${manualLines()}.`;

/** Classify the hook keys an existing config sets: all ours, some set otherwise, or none. */
function hookState(values) {
  const set = HOOK_KEYS.filter((k) => values[k] !== undefined);
  if (set.length === HOOK_KEYS.length && set.every((k) => values[k] === ENTRY)) return { unchanged: true };
  return { conflicts: set };
}

function wireJsonObject({ root, file, dryRun, get, put }) {
  const full = path.join(root, file);
  const text = fs.readFileSync(full, 'utf8');
  let doc;
  try { doc = JSON.parse(text); } catch (err) {
    return { ok: false, status: 'manual', file, message: manualMessage(file, `not valid JSON: ${err.message}`) };
  }
  const raw = get(doc);
  // A string (a path to a config file) or an array is not an object to add keys to.
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    return { ok: false, status: 'manual', file, message: manualMessage(file, 'its Jest config is not an object') };
  }
  const cfg = raw || {};
  const state = hookState(cfg);
  if (state.unchanged) return { ok: true, status: 'unchanged', file };
  if (state.conflicts.length) return { ok: false, status: 'conflict', file, conflicts: state.conflicts, message: conflictMessage(file, state.conflicts) };
  if (cfg.rootDir !== undefined) return { ok: false, status: 'manual', file, message: manualMessage(file, 'it sets rootDir, so <rootDir> is not the project root') };
  if (dryRun) return { ok: true, status: 'would-wire', file, note: HUB_LINK_NOTE };
  put(doc, { ...cfg, globalSetup: ENTRY, globalTeardown: ENTRY });
  const indent = (text.match(/^[ \t]+(?=")/m) || ['  '])[0];
  // Keep the file's line endings: a CRLF file stays CRLF.
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const body = JSON.stringify(doc, null, indent).replace(/\n/g, eol);
  fs.writeFileSync(full, body + (/\r?\n$/.test(text) ? eol : ''));
  return { ok: true, status: 'wired', file, note: HUB_LINK_NOTE };
}

/**
 * The config's text with `//` and block comments blanked to spaces (same
 * length, newlines kept), string and template
 * literals kept whole (so `'http://x'` and `'<rootDir>/...'` survive). A
 * `jest --init` config lists every option commented out (`// globalSetup:
 * undefined,`); those are not set keys (#4261). A regex literal is kept
 * whole too (`testRegex: /https?:\/\//`), so a `//` or a quote inside one
 * neither cuts the line nor opens a string. A `/` starts a regex where a value
 * is expected: at the start, after an operator or opening punctuator, or after
 * a keyword that takes an operand (`return /\/\//`, `typeof /x/`), or right
 * after the `)` that closes an if/while/for/with head (`if (x) /\/\//.test(y)`).
 * After any other `)` it is division (`f(4) / 2`). A trailing `+` or `-` is
 * an operator, except a postfix `++` or `--` (`i++ / 2`): its `/` is division
 * (`POSTFIX_UPDATE`), since a prefix `++`/`--` cannot take a regex operand (#4312).
 */
const REGEX_BEFORE = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await))\s*$/;

/**
 * `out` ends in a postfix `++` or `--`: a `/` after it is division, not a regex
 * (#4312). The tokenizer takes `++` greedily, so an unbroken run of one sign ends
 * in `++` only when its length is even: `a+++/re/` is `a ++ + /re/`, a regex.
 */
const POSTFIX_UPDATE = /(?:^|[^+])(?:\+\+)+\s*$|(?:^|[^-])(?:--)+\s*$/;

/** The index just past the regex literal that opens at `start` (its flags included). */
function regexEnd(text, start) {
  let j = start + 1;
  let inClass = false;
  while (j < text.length && text[j] !== '\n') {
    const ch = text[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) break;
    j++;
  }
  j++;
  while (j < text.length && /[a-z]/i.test(text[j])) j++;
  return Math.min(j, text.length);
}

/** A `(` that opens a statement head: after it closes, a statement (so a regex) may follow. */
const STATEMENT_HEAD = /(?:^|[^\w$.])(?:if|while|for|with)\s*$/;

function stripJsComments(text) {
  let out = '';
  let i = 0;
  // One entry per open `(`: whether it opens an if/while/for/with head.
  const parens = [];
  // The length of `out` just after the last `)` that closed a statement head.
  let headClosedAt = -1;
  const afterHead = () => headClosedAt !== -1 && out.trimEnd().length === headClosedAt;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '(' || c === ')') {
      if (c === '(') parens.push(STATEMENT_HEAD.test(out));
      else if (parens.pop()) headClosedAt = out.length + 1;
      out += c;
      i++;
    } else if (c === '/' && (next === '/' || next === '*')) {
      // Blank the comment out character for character (newlines kept), so an
      // index into the stripped code is the same index into the real text.
      let end = next === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
      end = end === -1 ? text.length : (next === '/' ? end : end + 2);
      out += text.slice(i, end).replace(/[^\r\n]/g, ' ');
      i = end;
    } else if (c === '/' && ((REGEX_BEFORE.test(out) && !POSTFIX_UPDATE.test(out)) || afterHead())) {
      const j = regexEnd(text, i);
      out += text.slice(i, j);
      i = j;
    } else if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function wireJsConfig({ root, file, dryRun }) {
  const full = path.join(root, file);
  const text = fs.readFileSync(full, 'utf8');
  // Keys, the helper's own entries and the export object are all read from code
  // only. The stripped code keeps the text's length, so the insertion index found
  // in it applies to the real text.
  const code = stripJsComments(text);
  const set = HOOK_KEYS.filter((k) => new RegExp(`\\b${k}\\b`).test(code));
  if (set.length) {
    const ours = set.length === HOOK_KEYS.length && code.split(ENTRY).length - 1 >= HOOK_KEYS.length;
    if (ours) return { ok: true, status: 'unchanged', file };
    return { ok: false, status: 'conflict', file, conflicts: set, message: conflictMessage(file, set) };
  }
  if (file.endsWith('.ts')) return { ok: false, status: 'manual', file, message: manualMessage(file, 'a TypeScript config is not edited') };
  const opens = code.match(/(module\.exports\s*=\s*\{|export\s+default\s*\{)/g) || [];
  if (opens.length !== 1) return { ok: false, status: 'manual', file, message: manualMessage(file, 'its export is not one object literal') };
  if (/\.\.\.|\brootDir\b/.test(code)) return { ok: false, status: 'manual', file, message: manualMessage(file, 'it spreads another config or sets rootDir') };
  if (dryRun) return { ok: true, status: 'would-wire', file, note: HUB_LINK_NOTE };
  const at = code.indexOf(opens[0]) + opens[0].length;
  const indent = (text.slice(at).match(/^\r?\n([ \t]+)/) || [null, '  '])[1];
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = HOOK_KEYS.map((k) => `${eol}${indent}${k}: '${ENTRY}',`).join('');
  fs.writeFileSync(full, text.slice(0, at) + lines + text.slice(at));
  return { ok: true, status: 'wired', file, note: HUB_LINK_NOTE };
}

/**
 * Wire this helper into a project's Jest config as its globalSetup and
 * globalTeardown — /charter's offer (#4224). Never overwrites a hook the
 * project already sets (`conflict`), never edits a config it cannot edit
 * safely (`manual`, naming the two keys to add), and writes nothing under
 * `dryRun`. Statuses: wired, would-wire, unchanged, conflict, manual, no-config,
 * error (a read or write failed).
 * @param {{root?: string, dryRun?: boolean}} [opts]
 */
function wireJestConfig(opts = {}) {
  // A read or write failure (an unreadable or locked file, a directory with a
  // config file's name) is a result too, never an exception: /charter reports
  // the status this returns, and the CLI must print JSON whatever happens.
  try {
    return wireJestConfigUnguarded(opts);
  } catch (err) {
    return { ok: false, status: 'error', file: err.path ? path.basename(err.path) : null,
      message: `Could not read or write the Jest config (${err.code || err.name}: ${err.message}); nothing more was written.` };
  }
}

function wireJestConfigUnguarded({ root = process.cwd(), dryRun = false } = {}) {
  const found = CONFIG_FILES.filter((f) => fs.existsSync(path.join(root, f)));
  if (found.length > 1) return { ok: false, status: 'manual', file: found[0], message: manualMessage(found.join(' and '), 'more than one Jest config file') };
  if (found.length === 1) {
    const file = found[0];
    if (file.endsWith('.json')) return wireJsonObject({ root, file, dryRun, get: (d) => d, put: (d, cfg) => Object.assign(d, cfg) });
    return wireJsConfig({ root, file, dryRun });
  }
  if (fs.existsSync(path.join(root, 'package.json'))) {
    return wireJsonObject({ root, file: 'package.json', dryRun, get: (d) => d.jest, put: (d, cfg) => { d.jest = cfg; } });
  }
  return { ok: false, status: 'no-config', file: null, message: 'No Jest config file and no package.json; nothing was written.' };
}

// Jest passes (globalConfig, projectConfig); neither is used.
module.exports = async function jestTempRoot() {
  await jestEntry();
};
module.exports.wireJestConfig = wireJestConfig;
module.exports.RM_OPTIONS = RM_OPTIONS;
module.exports.HUB_LINK_NOTE = HUB_LINK_NOTE;
module.exports.ENTRY = ENTRY;
module.exports.jestEntry = jestEntry;
module.exports.setup = setup;
module.exports.teardown = teardown;
module.exports.leftBehindWarning = leftBehindWarning;
module.exports.RUN_PREFIX = RUN_PREFIX;
module.exports.STATE_KEY = STATE_KEY;
module.exports.TEMP_KEYS = TEMP_KEYS;

// CLI: `node jest-temp-root.js --wire [--root <dir>] [--dry-run]` prints the
// wireJestConfig() result as JSON; exit 0 when ok, 1 otherwise.
if (require.main === module) {
  const argv = process.argv.slice(2);
  if (!argv.includes('--wire')) {
    process.stderr.write('usage: node jest-temp-root.js --wire [--root <dir>] [--dry-run]\n');
    process.exit(2);
  }
  const at = argv.indexOf('--root');
  const out = wireJestConfig({ root: at >= 0 ? argv[at + 1] : process.cwd(), dryRun: argv.includes('--dry-run') });
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(out.ok ? 0 : 1);
}
