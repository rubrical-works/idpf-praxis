#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.124.0
 * @description Mechanics for `/nonstop-config` (#4042): show and set
 *   `framework-config.json` → `nonstopFixes.attempts`, the per-failure fix-attempt
 *   limit `/work --nonstop` uses before it halts (#4035).
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * Usage: node .claude/scripts/shared/nonstop-config.js [--attempts N | --reset] [--help]
 *
 * READ THROUGH THE RESOLVER, WRITE THROUGH THE HELPER. The value reported is
 * always `resolveNonstopFixes()`'s, so this command and `/work --nonstop` can
 * never disagree about what a stored value means; every write goes through
 * `framework-config.js` `write()`, which validates the whole config against the
 * schema and leaves every other key as it found it.
 *
 * THE LOAD-BEARING FIELD IS `changed`. The script cannot prompt, so the command
 * spec offers a commit of `framework-config.json` exactly when `changed` is
 * true. A run that wrote nothing — a read, a refused value, a set to the stored
 * value, a reset with no key — reports `changed: false` and `commitOffer: null`,
 * and every rejection returns before any write.
 *
 * Node built-ins and relative `shared/lib` requires only, per the runtime
 * dependency contract in `04-deployment-awareness.md`.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileTimed } = require('./lib/exec.js');

const cfgHelper = require('./lib/framework-config.js');
const { helpEnvelope } = require('./lib/command-args.js');

const COMMAND = 'nonstop-config';
const CONFIG_FILE = 'framework-config.json';

/**
 * Parse the command's arguments.
 *
 * `--help` wins over everything, including an invalid value: the likeliest
 * reason to type it is not knowing the valid range.
 *
 * @param {string[]} argv
 * @returns {{ok: boolean, mode: 'show'|'set'|'reset'|'help', value: string|null, errors: string[]}}
 */
function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  if (list.some((a) => a === '--help' || a === '-h')) return { ok: true, mode: 'help', value: null, errors: [] };
  const out = { ok: true, mode: 'show', value: null, errors: [] };
  const fail = (msg) => { out.errors.push(msg); out.ok = false; };
  let reset = false;
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (arg === '--attempts' || arg.startsWith('--attempts=')) {
      let value;
      if (arg === '--attempts') {
        const next = list[i + 1];
        // A following flag is not this flag's value.
        if (next === undefined || next.startsWith('--')) { fail('--attempts was given without a value.'); continue; }
        value = next;
        i++;
      } else {
        value = arg.slice('--attempts='.length);
      }
      out.mode = 'set';
      out.value = value;
      continue;
    }
    if (arg === '--reset') { reset = true; continue; }
    fail(`Unknown argument: ${arg}. Valid flags are --attempts N, --reset and --help.`);
  }
  if (reset && out.mode === 'set') {
    fail('--reset and --attempts were both given; they are opposite intents. Pass one.');
  } else if (reset) {
    out.mode = 'reset';
  }
  return out;
}

/**
 * Validate an `--attempts` value against the schema bounds.
 *
 * Strict on the string form: `3abc` and `2.5` are refused rather than read
 * as 3 and 2, because a typo that silently became a different limit would be
 * reported as a successful set.
 *
 * @param {string} raw
 * @returns {{ok: true, value: number} | {ok: false, error: string}}
 */
function validateAttempts(raw) {
  const { minimum, maximum } = cfgHelper.NONSTOP_FIX_ATTEMPT_BOUNDS;
  const text = String(raw).trim();
  const n = /^-?\d+$/.test(text) ? Number(text) : NaN;
  if (Number.isInteger(n) && n >= minimum && n <= maximum) return { ok: true, value: n };
  return {
    ok: false,
    error: `--attempts must be an integer from ${minimum} to ${maximum}; got ${JSON.stringify(String(raw))}. Nothing was written.`,
  };
}

/**
 * How git sees framework-config.json: `tracked`, `untracked`, `ignored`, or
 * `unavailable` (not a work tree, or git missing).
 *
 * WHY THIS IS ASKED. `git commit -- <path>` commits a path git already
 * tracks; for an untracked or ignored one git refuses with "pathspec did not
 * match any file(s) known to git". Offering that command blind would put a
 * known-failing commit in front of the user. Read-only git plumbing only.
 */
function configTracking(cwd) {
  const probe = (args) => {
    try {
      execFileTimed('git', args, { cwd, stdio: 'pipe' });
      return true;
    } catch {
      return false;
    }
  };
  if (!probe(['rev-parse', '--is-inside-work-tree'])) return 'unavailable';
  if (probe(['ls-files', '--error-unmatch', '--', CONFIG_FILE])) return 'tracked';
  if (probe(['check-ignore', '-q', '--', CONFIG_FILE])) return 'ignored';
  return 'untracked';
}

/**
 * The commit the command spec offers after a write — that file alone — or the
 * reason none is offered.
 *
 * - `tracked`   → `git commit -m "<message>" -- framework-config.json`
 * - `untracked` → the same, preceded by `git add -- framework-config.json`
 * - `ignored`, `unavailable` → no offer; `skipped` says why
 */
function commitOffer(message, tracking) {
  const commit = `git commit -m "${message}" -- ${CONFIG_FILE}`;
  if (tracking === 'tracked') return { offer: { path: CONFIG_FILE, message, tracking, command: commit } };
  if (tracking === 'untracked') {
    return { offer: { path: CONFIG_FILE, message, tracking, command: `git add -- ${CONFIG_FILE} && ${commit}` } };
  }
  if (tracking === 'ignored') {
    return { offer: null, skipped: `${CONFIG_FILE} is ignored by git, so no commit is offered; the change is written but not committable.` };
  }
  return { offer: null, skipped: 'The project is not inside a git work tree (or git is unavailable), so no commit is offered.' };
}

/**
 * Read the config for a write, or explain why not. The file is never created:
 * this command owns one key, not the file.
 */
function readForWrite(cwd) {
  if (!fs.existsSync(path.join(cwd, CONFIG_FILE))) {
    return { error: `No ${CONFIG_FILE} at ${path.join(cwd, CONFIG_FILE)}. Nothing was written.` };
  }
  try {
    const config = cfgHelper.read(cwd);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return { error: `${CONFIG_FILE} is not a JSON object. Nothing was written.` };
    }
    return { config };
  } catch (err) {
    return { error: `${CONFIG_FILE} could not be read: ${err.message}. Nothing was written.` };
  }
}

/** Write through the validating helper; a refusal is an error, not a throw. */
function writeConfig(cwd, config) {
  try {
    cfgHelper.write(cwd, config);
    return null;
  } catch (err) {
    return `Write refused: ${err.message}`;
  }
}

/** The stored `nonstopFixes` block when it is an object, else null. */
function storedBlock(config) {
  const b = config.nonstopFixes;
  return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
}

function setAttempts(cwd, raw) {
  const v = validateAttempts(raw);
  if (!v.ok) return { errors: [v.error] };
  const { config, error } = readForWrite(cwd);
  if (error) return { errors: [error] };
  const block = storedBlock(config);
  if (block && block.attempts === v.value) return { changed: false };
  const next = { ...config, nonstopFixes: { ...(block || {}), attempts: v.value } };
  const refused = writeConfig(cwd, next);
  if (refused) return { errors: [refused] };
  return { changed: true, message: `Set nonstopFixes.attempts to ${v.value}` };
}

/**
 * Remove `nonstopFixes.attempts`. An emptied block is removed with it, so a
 * reset leaves the config as it was before the first set; a block still
 * carrying a later nonstop-fix setting keeps it.
 */
function resetAttempts(cwd) {
  const { config, error } = readForWrite(cwd);
  if (error) return { errors: [error] };
  const block = storedBlock(config);
  if (!block || !Object.prototype.hasOwnProperty.call(block, 'attempts')) return { changed: false };
  const restBlock = { ...block };
  delete restBlock.attempts;
  const next = { ...config };
  if (Object.keys(restBlock).length) next.nonstopFixes = restBlock;
  else delete next.nonstopFixes;
  const refused = writeConfig(cwd, next);
  if (refused) return { errors: [refused] };
  return { changed: true, message: 'Reset nonstopFixes.attempts to the default' };
}

/** The resolved value, in the envelope's shape. */
function resolved(cwd) {
  const r = cfgHelper.resolveNonstopFixes(cwd);
  const out = { attempts: r.attempts, source: r.source };
  if (r.warning) out.warning = r.warning;
  return out;
}

/**
 * Run one invocation.
 *
 * @param {{cwd?: string, argv?: string[]}} [opts]
 * @returns {object} Envelope: `ok`, `mode`, `attempts`, `source`, optional
 *   `warning`, `changed`, `path`, `commitOffer` (with `tracking`),
 *   `commitSkipped` (why a write carries no offer), `errors`.
 */
function run({ cwd = process.cwd(), argv = [] } = {}) {
  const parsed = parseArgs(argv);
  const base = { mode: parsed.mode, changed: false, path: CONFIG_FILE, commitOffer: null, commitSkipped: null };
  if (!parsed.ok) return { ok: false, ...base, errors: parsed.errors };
  if (parsed.mode === 'help') return { ...base, errors: [], ...helpEnvelope(COMMAND) };
  if (parsed.mode === 'set' || parsed.mode === 'reset') {
    const r = parsed.mode === 'set' ? setAttempts(cwd, parsed.value) : resetAttempts(cwd);
    if (r.errors) return { ok: false, ...base, errors: r.errors };
    if (r.changed) {
      const { offer, skipped } = commitOffer(r.message, configTracking(cwd));
      Object.assign(base, { changed: true, commitOffer: offer, commitSkipped: skipped || null });
    }
  }
  return { ok: true, ...base, ...resolved(cwd), errors: [] };
}

module.exports = { parseArgs, validateAttempts, run };

if (require.main === module) {
  const envelope = run({ cwd: process.cwd(), argv: process.argv.slice(2) });
  process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
  process.exit(envelope.ok ? 0 : 1);
}
