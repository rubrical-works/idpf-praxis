// Rubrical Works (c) 2026
/**
 * @framework-script 0.133.0
 * harness-registry.js — merge the shipped harness registry with a project's
 * local one (#2848).
 *
 * A project may ADD a language, ADD a role, REPLACE a shipped harness by id, or
 * HIDE one, without editing the hub. Those four intents are reconciled here,
 * and the `report` is what makes the outcome auditable: a merge that silently
 * dropped a shipped entry would be indistinguishable from one the project never
 * had.
 *
 * NEVER THROWS. The caller is charter-time selection, so a malformed local file
 * must degrade to the shipped registry with a warning rather than abort the
 * interview. Every failure is a `report.warnings` entry naming the file and the
 * error — a silent fallback would leave a project believing its local registry
 * was in force.
 *
 * PERMISSIVE ON THE LOCAL SIDE, deliberately. The shipped registry is validated
 * by a closed schema (#2847); the local one is not. An unknown role and an
 * unknown key are PRESERVED and SURFACED, because a project adding `smoke`, or
 * a vendor field, is the entire point of the file. Validating it with a strict
 * clone would reproduce #2596 one layer down.
 *
 * Node built-ins only, so it resolves from the hub in deployed projects
 * (`04-deployment-awareness.md` § Runtime Dependency Contract).
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** Roles the shipped registry closes over. Anything else is local-only. */
const KNOWN_ROLES = Object.freeze(['unit', 'e2e', 'integration', 'compile-check']);

/**
 * Harness keys the shipped schema defines, plus the local-only `hidden`.
 * Kept in step with `test-harnesses-schema.json` `$defs.harness.properties` by
 * a drift test in harness-registry.test.js (#4167).
 */
const KNOWN_HARNESS_KEYS = Object.freeze([
  'id', 'role', 'name', 'kind', 'requires', 'full', 'sweep', 'scoped', 'scopedSelect',
  'sweepSelect', 'sweepSelectLimits', 'hidden',
]);

const SHIPPED_REL = '.claude/metadata/test-harnesses.json';
const LOCAL_REL = '.claude/local-metadata/test-harnesses.json';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const firstLine = (err) => String((err && err.message) || err).split('\n')[0];

/**
 * Merge a local registry over a shipped one.
 *
 * PURE, and the shipped input is never mutated — callers hold it from their own
 * config read, and mutating in place would make a second merge compound the
 * first.
 *
 * @returns {{merged: object, report: {warnings: string[], conflicts: string[],
 *   unknownRoles: string[], unknownKeys: string[], added: number,
 *   replaced: number, hidden: number}}}
 */
function mergeRegistries(shipped, local) {
  const report = {
    warnings: [], conflicts: [], unknownRoles: [], unknownKeys: [],
    added: 0, replaced: 0, hidden: 0,
  };

  const merged = isPlainObject(shipped) ? clone(shipped) : { languages: {}, platforms: {} };
  if (!isPlainObject(merged.languages)) merged.languages = {};
  if (!isPlainObject(merged.platforms)) merged.platforms = {};

  if (!isPlainObject(local)) {
    // `null`/`undefined` is the normal state — no local file. Anything else is
    // a malformed declaration and is reported rather than ignored.
    if (local !== null && local !== undefined) {
      report.warnings.push(
        `Local harness registry ignored: expected an object, got ${Array.isArray(local) ? 'array' : typeof local}.`
      );
    }
    return { merged, report };
  }

  const shippedVersion = isPlainObject(shipped) && isPlainObject(shipped._meta)
    ? shipped._meta.schemaVersion : undefined;
  const localVersion = isPlainObject(local._meta) ? local._meta.schemaVersion : undefined;
  if (typeof localVersion === 'number' && typeof shippedVersion === 'number'
      && localVersion < shippedVersion) {
    report.warnings.push(
      `Local harness registry declares schemaVersion ${localVersion}, older than the shipped `
      + `${shippedVersion}. Keys introduced since then are not recognized by that version and `
      + `were merged as written; review them against the current schema.`
    );
  }

  for (const group of ['languages', 'platforms']) {
    const localGroup = local[group];
    if (!isPlainObject(localGroup)) continue;

    for (const [entryName, roles] of Object.entries(localGroup)) {
      if (!isPlainObject(roles)) continue;
      if (!isPlainObject(merged[group][entryName])) merged[group][entryName] = {};

      for (const [role, list] of Object.entries(roles)) {
        if (!KNOWN_ROLES.includes(role) && !report.unknownRoles.includes(role)) {
          report.unknownRoles.push(role);
        }
        if (!Array.isArray(list)) continue;
        if (!Array.isArray(merged[group][entryName][role])) merged[group][entryName][role] = [];

        const target = merged[group][entryName][role];
        const where = `${group}.${entryName}.${role}`;

        for (const entry of list) {
          if (!isPlainObject(entry) || !entry.id) continue;

          for (const key of Object.keys(entry)) {
            if (KNOWN_HARNESS_KEYS.includes(key)) continue;
            const tag = `${entry.id}.${key}`;
            if (!report.unknownKeys.includes(tag)) report.unknownKeys.push(tag);
          }

          const idx = target.findIndex((h) => isPlainObject(h) && h.id === entry.id);

          if (entry.hidden === true) {
            if (idx === -1) {
              // A typo'd id would otherwise read as a successful hide while the
              // option kept appearing, with nothing to explain it.
              report.warnings.push(
                `Local harness registry hides "${entry.id}" in ${where}, but no shipped harness `
                + `with that id exists there. Nothing was removed.`
              );
              continue;
            }
            const body = Object.keys(entry).filter((k) => k !== 'id' && k !== 'hidden');
            if (body.length > 0) {
              report.conflicts.push(
                `"${entry.id}" in ${where} both replaces and hides. Hidden wins; the replacement `
                + `body was ignored.`
              );
            }
            target.splice(idx, 1);
            report.hidden += 1;
            continue;
          }

          if (idx === -1) {
            target.push(clone(entry));
            report.added += 1;
          } else {
            // IN POSITION: the prompt offers these in order, so a replacement
            // appended to the end would silently reorder what the user sees.
            target[idx] = clone(entry);
            report.replaced += 1;
          }
        }
      }
    }
  }

  return { merged, report };
}

/**
 * Read both registry files from a project root.
 *
 * An ABSENT local file is not a warning — it is the normal state of every
 * project that has not customized selection. Only an unreadable or unparseable
 * one is.
 *
 * @returns {{shipped: object, local: object|null, warnings: string[]}} Never throws.
 */
function readRegistries(cwd) {
  const warnings = [];

  let shipped;
  try {
    shipped = JSON.parse(fs.readFileSync(path.join(cwd, SHIPPED_REL), 'utf8'));
  } catch (err) {
    shipped = { languages: {}, platforms: {} };
    warnings.push(
      `Shipped harness registry at ${SHIPPED_REL} could not be read: ${firstLine(err)}. `
      + `Selection has no harnesses to offer.`
    );
  }

  let local = null;
  const localPath = path.join(cwd, LOCAL_REL);
  try {
    // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
    if (fs.existsSync(localPath)) {
      local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    }
  } catch (err) {
    local = null;
    warnings.push(
      `Local harness registry at ${LOCAL_REL} could not be parsed: ${firstLine(err)}. `
      + `Falling back to the shipped registry.`
    );
  }

  return { shipped, local, warnings };
}

/**
 * Read both registries from a project root and merge them.
 *
 * @returns {{merged: object, report: object}} Never throws.
 */
function loadMergedRegistry(cwd = process.cwd()) {
  const { shipped, local, warnings } = readRegistries(cwd);
  const { merged, report } = mergeRegistries(shipped, local);
  report.warnings = warnings.concat(report.warnings);
  return { merged, report };
}

/** Every harness in a registry's two groups, in offer order. */
function harnessesOf(reg) {
  const out = [];
  for (const group of [reg && reg.languages, reg && reg.platforms]) {
    for (const roles of Object.values(isPlainObject(group) ? group : {})) {
      for (const list of Object.values(isPlainObject(roles) ? roles : {})) {
        out.push(...(Array.isArray(list) ? list : []).filter((h) => isPlainObject(h) && typeof h.id === 'string'));
      }
    }
  }
  return out;
}

/** c8's flags that take a value, from the option definitions behind `c8 --help`, c8 12.0.0. */
const C8_VALUE_FLAGS = [
  '-c', '--config', '-r', '--reporter', '-o', '--reports-dir', '--report-dir', '--src', '-n', '--include',
  '-x', '--exclude', '-e', '--extension', '--branches', '--functions', '--lines', '--statements',
  '--temp-directory', '--resolve', '--wrapper-length',
];

/**
 * nyc's, from nyc 18.0.0, which registers its options from `@istanbuljs/schema`
 * 0.1.6 `nyc.properties`: every property not typed boolean, with its aliases,
 * including the hidden `--temp-directory`. Plus three that nyc blocks from
 * registration, so `nyc --help` omits them: `--coverage-variable`,
 * `--coverage-global-scope` and `--coverage-global-scope-func`. Its parser hands
 * an unregistered flag the next word, the boolean one included. camelCase
 * spellings (`--reportDir`) are not listed.
 */
const NYC_VALUE_FLAGS = [
  '--cwd', '--nycrc-path', '-t', '--temp-dir', '--temp-directory', '-x', '--exclude', '-n', '--include',
  '-e', '--extension', '--ignore-class-methods', '--parser-plugins', '-i', '--require', '--branches',
  '--functions', '--lines', '--statements', '-r', '--reporter', '--report-dir', '--cache-dir',
  '--coverage-variable', '--coverage-global-scope', '--coverage-global-scope-func',
];

/** Programs that run the program named after them, each with its flags that take a value. */
const LAUNCHERS = new Map([
  ['npx', ['-p', '--package', '-w', '--workspace']],
  ['bunx', ['-p', '--package']],
  ['yarn', ['--cwd']],
  ['pnpm', ['--filter', '-F', '-C', '--dir']],
  ['cross-env', []],
  ['env', []],
  ['dotenv', ['-e', '-v', '-p']],
  ['nyc', NYC_VALUE_FLAGS],
  ['c8', C8_VALUE_FLAGS],
]);

/** `node` flags that take a value. */
const NODE_VALUE_FLAGS = ['-r', '--require', '--import', '--loader', '--experimental-loader'];

/** `npm` and `bun` run a named program only through these subcommands; a script name says nothing. */
const EXEC_ONLY = new Set(['npm', 'bun']);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_]\w*=/;

/**
 * The words of each simple command in a shell line: split on `;`, `&`, `|` and
 * newlines outside quotes, quotes removed. A subshell's parentheses are dropped
 * too: a `(` that starts a word and the `)` that closes it, which also ends the
 * word. Any other pair, as in `$(which jest)`, stays in its words.
 */
function simpleCommands(line) {
  const commands = [[]];
  let word = '';
  let quote = '';
  const parens = []; // per open `(`, whether it opened a subshell
  for (const ch of `${line}\n`) {
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      const subshell = word === '';
      parens.push(subshell);
      if (!subshell) word += ch;
    } else if (ch === ')' && !parens.pop()) {
      word += ch;
    } else if (/[\s;&|)]/.test(ch)) {
      if (word) commands[commands.length - 1].push(word);
      word = '';
      if (/[\n;&|]/.test(ch)) commands.push([]);
    } else {
      word += ch;
    }
  }
  return commands;
}

/** The program one simple command runs, past env assignments, launchers and their flags. */
function programOf(words) {
  let i = 0;
  const skipFlags = (valueFlags) => {
    while (i < words.length && (words[i].startsWith('-') || ENV_ASSIGNMENT_RE.test(words[i]))) {
      i += valueFlags.includes(words[i]) ? 2 : 1;
    }
  };
  skipFlags([]);
  while (i < words.length) {
    const name = words[i].replace(/\\/g, '/').split('/').pop().replace(/\.(cmd|exe)$/, '');
    if (name === 'node') {
      // Node runs a script by path: a bare word names a file, not an installed program.
      i += 1;
      skipFlags(NODE_VALUE_FLAGS);
      return /[\\/]/.test(words[i] || '') ? words[i] : null;
    }
    if (EXEC_ONLY.has(name)) {
      i += 1;
      skipFlags(['--prefix', '-w', '--workspace']);
      if (words[i] !== 'exec' && words[i] !== 'x') return name;
      i += 1;
      skipFlags(['-p', '--package', '-w', '--workspace']);
    } else if (LAUNCHERS.has(name)) {
      i += 1;
      skipFlags(LAUNCHERS.get(name));
      if (name === 'yarn' && words[i] === 'workspace') i += 2;
      if ((name === 'yarn' || name === 'pnpm') && ['exec', 'dlx', 'run'].includes(words[i])) {
        i += 1;
        skipFlags([]);
      }
    } else {
      return words[i];
    }
  }
  return null;
}

/** Whether a program word is Jest: `jest`, a version-pinned `jest@…`, or its bin under `node_modules`. */
function isJestProgram(program) {
  if (program === null) return false;
  const bin = program.replace(/\\/g, '/').replace(/\.(js|cmd)$/, '');
  return bin === 'jest' || bin.startsWith('jest@')
    || bin.endsWith('node_modules/.bin/jest') || bin.endsWith('node_modules/jest/bin/jest');
}

/**
 * Whether a harness `full` command runs Jest: the program of one of its simple
 * commands is Jest. The word `jest` as an argument to another program
 * (`eslint --env jest`), and a package script's name, do not count: a wrong
 * yes writes the Jest selector onto a suite without asking.
 * @param {string} command
 * @returns {boolean}
 */
function runsJest(command) {
  if (typeof command !== 'string') return false;
  return simpleCommands(command).some((words) => isJestProgram(programOf(words)));
}

const nonBlank = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null);

/**
 * The sweep selector each harness recommends (#4665), keyed by harness id:
 * what `/charter` offers and `/charter --sweep-select` sets.
 *
 * An entry recommends one by carrying `sweepSelect`, whatever its name
 * (`source: "entry"`). One exception: a locally declared harness carrying none
 * whose `full` command runs Jest takes the shipped Jest recommendation
 * (`source: "jest-full"`) — read from the shipped registry, so hiding the
 * shipped Jest entry in favor of an organization's own does not lose it.
 *
 * @returns {Object<string, {sweepSelect: string, sweepSelectLimits: string|null,
 *   source: 'entry'|'jest-full'}>} a harness with no recommendation is absent
 */
function sweepRecommendations(shipped, local) {
  const { merged } = mergeRegistries(shipped, local);
  const localIds = new Set(harnessesOf(local).map((h) => h.id));
  const jest = harnessesOf(shipped).find((h) => h.name === 'Jest' && nonBlank(h.sweepSelect));
  // Trimmed here, once: a suite's declared selector is compared trimmed.
  const from = (h, source) => ({ sweepSelect: h.sweepSelect.trim(), sweepSelectLimits: nonBlank(h.sweepSelectLimits), source });

  const found = new Map();
  for (const h of harnessesOf(merged)) {
    if (found.has(h.id)) continue;
    if (nonBlank(h.sweepSelect)) found.set(h.id, from(h, 'entry'));
    else if (jest && localIds.has(h.id) && runsJest(h.full)) found.set(h.id, from(jest, 'jest-full'));
  }
  return Object.fromEntries(found);
}

/** sweepRecommendations over a project root's two registry files. Never throws. */
function loadSweepRecommendations(cwd = process.cwd()) {
  const { shipped, local } = readRegistries(cwd);
  return sweepRecommendations(shipped, local);
}

module.exports = {
  mergeRegistries,
  loadMergedRegistry,
  sweepRecommendations,
  loadSweepRecommendations,
  runsJest,
  KNOWN_ROLES,
  KNOWN_HARNESS_KEYS,
  SHIPPED_REL,
  LOCAL_REL,
};
