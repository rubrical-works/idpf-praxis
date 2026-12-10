// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * @description Timed child-process wrappers. Exports execTimed(), execTimedAsync(), execFileTimed(), execFileTimedAsync() and withTimeout() — every spawn under shared/ routes through one of these so a hung gh/git call fails with ETIMEDOUT instead of blocking the workflow forever.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * lib/exec.js — bounded child-process execution
 *
 * Why this exists: an unbounded spawn turns a hung `gh` call, a credential
 * prompt, or `index.lock` contention into an indefinite freeze of the calling
 * workflow — no feedback, no upper bound, nothing to report. A timeout converts
 * that into an actionable error.
 *
 * Why a helper rather than `timeout:` at each call site: Node reports a timeout
 * kill inconsistently across the two forms.
 *
 *   execFileSync  -> { code: 'ETIMEDOUT', signal: 'SIGTERM', status: null }
 *   execFile (promisified)
 *                 -> { code: null,        signal: 'SIGTERM', killed: true }
 *
 * A caller branching on `err.code === 'ETIMEDOUT'` therefore works for sync
 * spawns and silently never fires for async ones. These wrappers normalize both
 * to a single contract so `done-preamble.js`'s TIMEOUT classification (and any
 * future retry policy) can rely on it.
 *
 * Node built-ins only — deployed helpers may not require undeclared externals
 * (see Reference/Deployment-Awareness.md § Runtime Dependency Contract).
 *
 * Refs #2469
 */

'use strict';

// The module object is held rather than its members destructured, and the
// promisified forms are built on first use rather than at load.
//
// Both choices exist for the same reason: a large number of existing suites mock
// child_process partially (execSync + spawnSync, say). Destructuring at load
// captures `undefined` for whatever the mock omits, and `promisify(undefined)`
// throws — so importing this helper anywhere in a mocked module graph would fail
// the suite at import time, before a single test ran. A helper should not
// explode on load over a function it may never call.
const cp = require('child_process');
const os = require('os');
const { promisify } = require('util');

// Each cache records the child_process function it was built from and is
// rebuilt when that function is no longer the live one, so the async spawn goes
// through whatever cp.exec / cp.execFile is at call time — the same function
// spawnTarget reports to the #4090 guard (#4205).
let _execAsync = null;
let _execAsyncSrc = null;
let _execFileAsync = null;
let _execFileAsyncSrc = null;

function execAsync(command, options) {
  if (!_execAsync || _execAsyncSrc !== cp.exec) {
    // Built into a local first: a promisify that throws leaves the cache whole.
    const src = cp.exec;
    const built = promisify(src);
    _execAsync = built;
    _execAsyncSrc = src;
  }
  return _execAsync(command, options);
}

function execFileAsync(file, args, options) {
  if (!_execFileAsync || _execFileAsyncSrc !== cp.execFile) {
    const src = cp.execFile;
    const built = promisify(src);
    _execFileAsync = built;
    _execFileAsyncSrc = src;
  }
  return _execFileAsync(file, args, options);
}

/** Default ceiling for any spawn that does not name its own. */
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Merge the default budget into an options object.
 *
 * Uses `??` rather than `||` deliberately: `timeout: 0` disables Node's timer,
 * and `||` would rewrite that to 30s — handing back an unbounded spawn from the
 * helper whose entire job is bounding it.
 *
 * @param {object} [options] - Caller options
 * @returns {object} Options with a `timeout` guaranteed present
 */
function withTimeout(options = {}) {
  return { ...options, timeout: options.timeout ?? DEFAULT_TIMEOUT_MS };
}

/**
 * Resolve a kill signal to its name — Node reports `err.signal` by name even
 * when the spawn was given a number.
 *
 * @param {string|number} [signal] - Signal name or number
 * @returns {string} The signal name; SIGTERM (Node's default) when none is given
 */
function signalName(signal) {
  if (signal == null) return 'SIGTERM';
  if (typeof signal === 'number') {
    const found = Object.entries(os.constants.signals).find(([, n]) => n === signal);
    return found ? found[0] : String(signal);
  }
  return signal;
}

/**
 * Normalize a spawn error so a timeout always carries `code: 'ETIMEDOUT'`.
 *
 * Detection differs by form. Sync spawns already set the code, so they pass
 * through. Async spawns report only `killed: true` plus the kill signal, so the
 * signal is what identifies them — checked together with `killed` so an ordinary
 * non-zero exit is never relabeled as a hang.
 *
 * A kill that carries a code of its own is not a timeout: Node's async exec
 * also kills with the same signal on a maxBuffer overflow
 * (`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) or an abort (`ABORT_ERR`), and
 * relabeling those ETIMEDOUT would misclassify them for every caller that
 * branches on the code (#4031). Only a code-less kill is read as a timeout.
 *
 * The signal compared is the spawn's effective `killSignal`, not a hardcoded
 * SIGTERM: a caller passing `killSignal: 'SIGKILL'` has its timeout kill
 * reported with that signal. Node accepts a numeric killSignal too, while
 * `err.signal` is always a name, so a number is resolved to its name first.
 *
 * @param {Error} err - Error thrown/rejected by child_process
 * @param {string} label - Command shown in the message
 * @param {number} timeoutMs - Budget that was applied
 * @param {string|number} [killSignal='SIGTERM'] - Signal the spawn kills with
 * @returns {Error} The same error, annotated when it was a timeout
 */
function normalizeTimeoutError(err, label, timeoutMs, killSignal) {
  const timedOut = err.code === 'ETIMEDOUT' ||
    (err.code == null && err.killed === true && err.signal === signalName(killSignal));
  if (!timedOut) return err;
  err.code = 'ETIMEDOUT';
  err.timeout = timeoutMs;
  err.message = `Command timed out after ${timeoutMs}ms: ${label}`;
  return err;
}

/**
 * Run a shell command synchronously under a timeout.
 *
 * Shell form is retained because a number of call sites pass a single command
 * string and depend on shell semantics; rewriting those to execFile would be a
 * behavior change well beyond adding a bound.
 *
 * @param {string} command - Command line to run
 * @param {object} [options] - execSync options; `timeout` defaults to 30s
 * @returns {string} stdout
 * @throws {Error} `code: 'ETIMEDOUT'` on timeout; original error otherwise
 */
function execTimed(command, options = {}) {
  const opts = withTimeout({ encoding: 'utf-8', ...options });
  try {
    // nosemgrep: detect-child-process -- execTimed is the shell-form wrapper by design; its call sites are held by child-process-exec-interpolated
    return cp.execSync(command, opts);
  } catch (err) {
    throw normalizeTimeoutError(err, command, opts.timeout, opts.killSignal);
  }
}

/**
 * Run a shell command asynchronously under a timeout.
 *
 * @param {string} command - Command line to run
 * @param {object} [options] - exec options; `timeout` defaults to 30s
 * @returns {Promise<{stdout: string, stderr: string}>}
 * @throws {Error} `code: 'ETIMEDOUT'` on timeout; original error otherwise
 */
async function execTimedAsync(command, options = {}) {
  const opts = withTimeout({ encoding: 'utf-8', ...options });
  try {
    return await execAsync(command, opts);
  } catch (err) {
    throw normalizeTimeoutError(err, command, opts.timeout, opts.killSignal);
  }
}

/**
 * Run a binary synchronously under a timeout, without a shell.
 *
 * @param {string} file - Executable to run
 * @param {string[]} [args] - Arguments
 * @param {object} [options] - execFileSync options; `timeout` defaults to 30s
 * @returns {string} stdout
 * @throws {Error} `code: 'ETIMEDOUT'` on timeout; original error otherwise
 */
function execFileTimed(file, args = [], options = {}) {
  const opts = withTimeout({ encoding: 'utf-8', ...options });
  try {
    return cp.execFileSync(file, args, opts);
  } catch (err) {
    throw normalizeTimeoutError(err, `${file} ${args.join(' ')}`.trim(), opts.timeout, opts.killSignal);
  }
}

/**
 * Run a binary asynchronously under a timeout, without a shell.
 *
 * @param {string} file - Executable to run
 * @param {string[]} [args] - Arguments
 * @param {object} [options] - execFile options; `timeout` defaults to 30s
 * @returns {Promise<{stdout: string, stderr: string}>}
 * @throws {Error} `code: 'ETIMEDOUT'` on timeout; original error otherwise
 */
async function execFileTimedAsync(file, args = [], options = {}) {
  const opts = withTimeout({ encoding: 'utf-8', ...options });
  try {
    return await execFileAsync(file, args, opts);
  } catch (err) {
    throw normalizeTimeoutError(err, `${file} ${args.join(' ')}`.trim(), opts.timeout, opts.killSignal);
  }
}

// Each wrapper names the child_process function it spawns through, read at
// call time so a test's mock of child_process is what it returns. The async
// wrappers spawn through that same live function: execAsync / execFileAsync
// rebuild their promisified cache when cp.exec / cp.execFile changes (#4205).
// The #4090 implementer guard (lib/gh.js guardGhArgs) is handed these wrappers, and a
// spawn a test has mocked reaches nothing, so the guard stands down (#4129).
execTimed.spawnTarget = () => cp.execSync;
execTimedAsync.spawnTarget = () => cp.exec;
execFileTimed.spawnTarget = () => cp.execFileSync;
execFileTimedAsync.spawnTarget = () => cp.execFile;

module.exports = {
  DEFAULT_TIMEOUT_MS,
  withTimeout,
  normalizeTimeoutError,
  execTimed,
  execTimedAsync,
  execFileTimed,
  execFileTimedAsync,
};
