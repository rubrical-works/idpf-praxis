#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.128.0
 * @description Mechanics for `/nonstop-config` (#4042, #4117, #4340): show and
 *   set `framework-config.json` → `nonstopFixes.attempts`, the per-failure
 *   fix-attempt limit `/work --nonstop` uses before it halts (#4035), and the
 *   top-level `reviewCycles`, the review fix-cycle limit every /work mode reads.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * Usage: node .claude/scripts/shared/nonstop-config.js [--attempts N] [--review-cycles N] | [--reset] [--help]
 *
 * READ THROUGH THE RESOLVER, WRITE THROUGH THE HELPER. The values reported are
 * always `resolveNonstopFixes()`'s and `resolveReviewCycles()`'s, so this
 * command and `/work` can never disagree about what a stored value means;
 * every write goes through `framework-config.js` `write()`, which validates
 * the whole config against the schema and leaves every other key as it found
 * it.
 *
 * THE RETIRED KEY (#4340). `nonstopFixes.reviewCycles` is never written. A
 * config that still carries it has it moved out on any write — its value
 * carried to the top-level `reviewCycles` when that is absent — because the
 * schema no longer admits it, so write() would refuse the whole config.
 *
 * TWO LIMITS, KEPT DISTINCT. `attempts` counts Step 4f sweep fix attempts;
 * `reviewCycles` counts review fix cycles (Step 4g and the Merge-Back Review
 * Gate). Each has its own flag, its own source and its own warning.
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
 * The settable keys (#4117, #4340): flag, key, where it lives — `attempts`
 * inside `nonstopFixes`, `reviewCycles` at the top level — and its name in a
 * commit message.
 */
const KEYS = Object.freeze([
  Object.freeze({ flag: '--attempts', key: 'attempts', block: 'nonstopFixes', name: 'nonstopFixes.attempts' }),
  Object.freeze({ flag: '--review-cycles', key: 'reviewCycles', block: null, name: 'reviewCycles' }),
]);

/**
 * Parse the command's arguments.
 *
 * `--help` wins over everything, including an invalid value: the likeliest
 * reason to type it is not knowing the valid range. `value` is the
 * `--attempts` value (null when not given), `reviewCycles` the
 * `--review-cycles` value; either or both make the mode `set`.
 *
 * @param {string[]} argv
 * @returns {{ok: boolean, mode: 'show'|'set'|'reset'|'help', value: string|null, reviewCycles: string|null, errors: string[]}}
 */
function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  if (list.some((a) => a === '--help' || a === '-h')) return { ok: true, mode: 'help', value: null, reviewCycles: null, errors: [] };
  const out = { ok: true, mode: 'show', value: null, reviewCycles: null, errors: [] };
  const fail = (msg) => { out.errors.push(msg); out.ok = false; };
  let reset = false;
  const setFlags = [];
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    const spec = KEYS.find((k) => arg === k.flag || arg.startsWith(`${k.flag}=`));
    if (spec) {
      let value;
      if (arg === spec.flag) {
        const next = list[i + 1];
        // A following flag is not this flag's value.
        if (next === undefined || next.startsWith('--')) { fail(`${spec.flag} was given without a value.`); continue; }
        value = next;
        i++;
      } else {
        value = arg.slice(spec.flag.length + 1);
      }
      out.mode = 'set';
      if (spec.key === 'attempts') out.value = value;
      else out.reviewCycles = value;
      setFlags.push(spec.flag);
      continue;
    }
    if (arg === '--reset') { reset = true; continue; }
    fail(`Unknown argument: ${arg}. Valid flags are --attempts N, --review-cycles N, --reset and --help.`);
  }
  if (reset && out.mode === 'set') {
    fail(`--reset and ${setFlags.join(' and ')} were both given; they are opposite intents. Pass one.`);
  } else if (reset) {
    out.mode = 'reset';
  }
  return out;
}

/**
 * Validate a value against a key's schema bounds.
 *
 * Strict on the string form: `3abc` and `2.5` are refused rather than read
 * as 3 and 2, because a typo that silently became a different limit would be
 * reported as a successful set.
 */
function validateBounded(raw, flag, { minimum, maximum }) {
  const text = String(raw).trim();
  const n = /^-?\d+$/.test(text) ? Number(text) : NaN;
  if (Number.isInteger(n) && n >= minimum && n <= maximum) return { ok: true, value: n };
  return {
    ok: false,
    error: `${flag} must be an integer from ${minimum} to ${maximum}; got ${JSON.stringify(String(raw))}. Nothing was written.`,
  };
}

/**
 * Validate an `--attempts` value against the schema bounds.
 *
 * @param {string} raw
 * @returns {{ok: true, value: number} | {ok: false, error: string}}
 */
function validateAttempts(raw) {
  return validateBounded(raw, '--attempts', cfgHelper.NONSTOP_FIX_ATTEMPT_BOUNDS);
}

/**
 * Validate a `--review-cycles` value against the schema bounds (#4117, #4340).
 *
 * @param {string} raw
 * @returns {{ok: true, value: number} | {ok: false, error: string}}
 */
function validateReviewCycles(raw) {
  return validateBounded(raw, '--review-cycles', cfgHelper.REVIEW_CYCLE_BOUNDS);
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
 * this command owns one block, not the file.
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

const has = (obj, key) => !!obj && Object.prototype.hasOwnProperty.call(obj, key);

/** `config` with `nonstopFixes` set to `block`, or without it when `block` is empty. */
function withBlock(config, block) {
  const next = { ...config };
  if (block && Object.keys(block).length) next.nonstopFixes = block;
  else delete next.nonstopFixes;
  return next;
}

/** The stored value of a KEYS entry, undefined when absent. */
function storedValue(config, spec) {
  if (spec.block === null) return config[spec.key];
  const block = storedBlock(config);
  return block ? block[spec.key] : undefined;
}

/**
 * `config` without the retired `nonstopFixes.reviewCycles` (#4340), its
 * in-bounds value carried to the top-level `reviewCycles` when that is
 * absent — so a write never drops a limit the resolver was honoring.
 * `retired` says whether there was one.
 */
function withoutRetired(config) {
  const block = storedBlock(config);
  if (!has(block, 'reviewCycles')) return { config, retired: false };
  const { reviewCycles: legacy, ...rest } = block;
  const next = withBlock(config, rest);
  const { minimum, maximum } = cfgHelper.REVIEW_CYCLE_BOUNDS;
  if (next.reviewCycles === undefined && Number.isInteger(legacy) && legacy >= minimum && legacy <= maximum) next.reviewCycles = legacy;
  return { config: next, retired: true };
}

/** `config` with one KEYS entry set to `value`. */
function withValue(config, spec, value) {
  if (spec.block === null) return { ...config, [spec.key]: value };
  return withBlock(config, { ...(storedBlock(config) || {}), [spec.key]: value });
}

const RETIRED_MOVED = 'moved the retired nonstopFixes.reviewCycles to the top-level reviewCycles';

/**
 * Set every given key in one validated write. Every value is validated
 * before the file is read, so a refused value writes nothing at all.
 *
 * @param {string} cwd
 * @param {{attempts?: string|null, reviewCycles?: string|null}} raw
 */
function setLimits(cwd, raw) {
  const wanted = {};
  const errors = [];
  if (raw.attempts !== null && raw.attempts !== undefined) {
    const v = validateAttempts(raw.attempts);
    if (v.ok) wanted.attempts = v.value; else errors.push(v.error);
  }
  if (raw.reviewCycles !== null && raw.reviewCycles !== undefined) {
    const v = validateReviewCycles(raw.reviewCycles);
    if (v.ok) wanted.reviewCycles = v.value; else errors.push(v.error);
  }
  if (errors.length) return { errors };
  const { config: stored, error } = readForWrite(cwd);
  if (error) return { errors: [error] };
  const { config: migrated, retired } = withoutRetired(stored);
  const changed = KEYS.filter((s) => has(wanted, s.key) && storedValue(migrated, s) !== wanted[s.key]);
  if (!changed.length && !retired) return { changed: false };
  const next = changed.reduce((c, s) => withValue(c, s, wanted[s.key]), migrated);
  const refused = writeConfig(cwd, next);
  if (refused) return { errors: [refused] };
  const set = changed.length ? `Set ${changed.map((s) => `${s.name} to ${wanted[s.key]}`).join(' and ')}` : '';
  const message = set && retired ? `${set}; ${RETIRED_MOVED}` : set || `${RETIRED_MOVED.charAt(0).toUpperCase()}${RETIRED_MOVED.slice(1)}`;
  return { changed: true, message };
}

/**
 * Remove `nonstopFixes.attempts` and the top-level `reviewCycles` — and the
 * retired `nonstopFixes.reviewCycles` when a config still carries it
 * (#4340). An emptied block is removed with them, so a reset leaves the
 * config as it was before the first set; a block still carrying another
 * nonstop-fix setting keeps it.
 */
function resetLimits(cwd) {
  const { config, error } = readForWrite(cwd);
  if (error) return { errors: [error] };
  const block = storedBlock(config);
  const present = KEYS.filter((s) => (s.block === null ? has(config, s.key) : has(block, s.key)));
  const retired = has(block, 'reviewCycles');
  if (!present.length && !retired) return { changed: false };
  const restBlock = { ...(block || {}) };
  delete restBlock.attempts;
  delete restBlock.reviewCycles;
  const next = withBlock(config, restBlock);
  delete next.reviewCycles;
  const refused = writeConfig(cwd, next);
  if (refused) return { errors: [refused] };
  const names = [...present.map((s) => s.name), ...(retired ? ['the retired nonstopFixes.reviewCycles'] : [])];
  return { changed: true, message: `Reset ${names.join(' and ')} to the default${names.length > 1 ? 's' : ''}` };
}

/** The resolved values, in the envelope's shape: each with its own source. */
function resolved(cwd) {
  const r = cfgHelper.resolveNonstopFixes(cwd);
  const out = { attempts: r.attempts, source: r.source };
  if (r.warning) out.warning = r.warning;
  const c = cfgHelper.resolveReviewCycles(cwd);
  out.reviewCycles = c.reviewCycles;
  out.reviewCyclesSource = c.source;
  if (c.warning) out.reviewCyclesWarning = c.warning;
  return out;
}

/**
 * Run one invocation.
 *
 * @param {{cwd?: string, argv?: string[]}} [opts]
 * @returns {object} Envelope: `ok`, `mode`, `attempts`, `source`, optional
 *   `warning`, `reviewCycles`, `reviewCyclesSource`, optional
 *   `reviewCyclesWarning`, `changed`, `path`, `commitOffer` (with
 *   `tracking`), `commitSkipped` (why a write carries no offer), `errors`.
 */
function run({ cwd = process.cwd(), argv = [] } = {}) {
  const parsed = parseArgs(argv);
  const base = { mode: parsed.mode, changed: false, path: CONFIG_FILE, commitOffer: null, commitSkipped: null };
  if (!parsed.ok) return { ok: false, ...base, errors: parsed.errors };
  if (parsed.mode === 'help') return { ...base, errors: [], ...helpEnvelope(COMMAND) };
  if (parsed.mode === 'set' || parsed.mode === 'reset') {
    const r = parsed.mode === 'set'
      ? setLimits(cwd, { attempts: parsed.value, reviewCycles: parsed.reviewCycles })
      : resetLimits(cwd);
    if (r.errors) return { ok: false, ...base, errors: r.errors };
    if (r.changed) {
      const { offer, skipped } = commitOffer(r.message, configTracking(cwd));
      Object.assign(base, { changed: true, commitOffer: offer, commitSkipped: skipped || null });
    }
  }
  return { ok: true, ...base, ...resolved(cwd), errors: [] };
}

module.exports = { parseArgs, validateAttempts, validateReviewCycles, run };

if (require.main === module) {
  const envelope = run({ cwd: process.cwd(), argv: process.argv.slice(2) });
  process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
  process.exit(envelope.ok ? 0 : 1);
}
