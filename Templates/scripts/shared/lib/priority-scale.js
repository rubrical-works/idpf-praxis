// Rubrical Works (c) 2026
/**
 * @framework-script 0.129.0
 * @description The board-declared priority scale (#4342): reads `.gh-pmu.json`
 * `fields.priority.values` and returns the board's priority aliases ordered by
 * numeric suffix, `p0` most urgent.
 *
 * WHY ONE READER. Each filing path used to hold its own `['p0','p1','p2']`
 * list, so a board carrying P3, P4 or P5 could not use them. The board already
 * declares its aliases in `.gh-pmu.json`; this helper is the one place that
 * reads them, so the scale changes with the board and no framework edit.
 *
 * ORDER. By the number after `p`, never by JSON key order: `gh pmu` may
 * re-serialize the file in any order, and `p10` follows `p9`.
 *
 * ERRORS. Every failure is a `PriorityScaleError` with a `code`, never a
 * silently shorter scale.
 *
 * Dependency contract: Node built-ins only (`04-deployment-awareness.md`).
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** A board priority alias: `p` and a level number. */
const ALIAS_PATTERN = /^p[0-9]+$/;

class PriorityScaleError extends Error {
  /**
   * @param {string} code Stable error name a caller can branch on.
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'PriorityScaleError';
    this.code = code;
  }
}

/** The level number of an alias already known to match ALIAS_PATTERN. */
function levelOf(alias) {
  return Number(alias.slice(1));
}

/**
 * Order a `fields.priority.values` map into a scale.
 * @param {object} values Alias → board option name.
 * @returns {string[]} Aliases, most urgent first.
 */
function scaleFromValues(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).length === 0) {
    throw new PriorityScaleError('MISSING_PRIORITY_FIELD',
      '.gh-pmu.json declares no priority scale: fields.priority.values is missing or empty');
  }
  const aliases = Object.keys(values);
  const bad = aliases.find((a) => !ALIAS_PATTERN.test(a));
  if (bad !== undefined) {
    throw new PriorityScaleError('INVALID_PRIORITY_ALIAS',
      `.gh-pmu.json priority alias "${bad}" is not shaped p<N> (p0, p1, …); the scale is ordered by that number`);
  }
  const sorted = aliases.slice().sort((a, b) => levelOf(a) - levelOf(b));
  const dup = sorted.find((a, i) => i > 0 && levelOf(a) === levelOf(sorted[i - 1]));
  if (dup !== undefined) {
    throw new PriorityScaleError('DUPLICATE_PRIORITY_LEVEL',
      `.gh-pmu.json declares priority level ${levelOf(dup)} twice ("${dup}")`);
  }
  return sorted;
}

/**
 * Read the board's priority scale from a project's `.gh-pmu.json`.
 * @param {string} [projectDir] Project root; defaults to the working directory.
 * @returns {string[]} Aliases, most urgent first.
 */
function readPriorityScale(projectDir = process.cwd()) {
  const file = path.join(projectDir, '.gh-pmu.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new PriorityScaleError('GH_PMU_CONFIG_NOT_FOUND', `No .gh-pmu.json in ${projectDir}: the board's priority scale cannot be read`);
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    throw new PriorityScaleError('GH_PMU_CONFIG_INVALID', `.gh-pmu.json is not valid JSON: ${err.message}`);
  }
  const priority = config && config.fields && config.fields.priority;
  return scaleFromValues(priority && priority.values);
}

/** The shared rubric (#2992, generalized in #4342), resolved beside this script's framework root. */
const RUBRIC_PATH = path.join(__dirname, '..', '..', '..', 'metadata', 'priority-rubric.json');

/** The rubric's named settings under `settings`; the fallback is the third, under `fallback`. */
const SETTINGS = ['enhancementDefault', 'fileAtOrAbove'];

/**
 * Throw unless `priority` is on `scale`.
 * @param {string} priority
 * @param {string[]} scale
 * @param {string} where What carries the priority, for the message.
 */
function assertOnScale(priority, scale, where) {
  if (!scale.includes(priority)) {
    throw new PriorityScaleError('PRIORITY_NOT_ON_SCALE',
      `${where} priority "${priority}" is not on the board's priority scale (${scale.join(', ')})`);
  }
}

/**
 * The rubric's precedence: of the priorities a finding's matching classes
 * carry, the one earliest on the scale wins.
 * @param {string[]} priorities Priorities of every matching class.
 * @param {string[]} scale
 * @returns {string|null} The winner, or null when nothing matched (apply the fallback).
 */
function resolvePriority(priorities, scale) {
  let best = null;
  for (const p of priorities) {
    assertOnScale(p, scale, 'Matched class');
    if (best === null || scale.indexOf(p) < scale.indexOf(best)) best = p;
  }
  return best;
}

/**
 * Whether `priority` is at or above `threshold` on the scale (equal counts).
 * @param {string} priority
 * @param {string} threshold
 * @param {string[]} scale
 * @returns {boolean}
 */
function isAtOrAbove(priority, threshold, scale) {
  assertOnScale(priority, scale, 'Compared');
  assertOnScale(threshold, scale, 'Threshold');
  return scale.indexOf(priority) <= scale.indexOf(threshold);
}

/**
 * Read the rubric JSON.
 * @param {string} [rubricPath]
 * @returns {object}
 */
function loadRubric(rubricPath = RUBRIC_PATH) {
  try {
    return JSON.parse(fs.readFileSync(rubricPath, 'utf8'));
  } catch (err) {
    throw new PriorityScaleError('RUBRIC_UNREADABLE', `Priority rubric ${rubricPath} cannot be read: ${err.message}`);
  }
}

/**
 * Check every priority the rubric names — each class, the fallback and the
 * named settings — against the board's scale. The schema checks only the
 * `p<N>` shape; membership is checked here because the scale lives in another
 * file.
 * @param {object} rubric
 * @param {string[]} scale
 * @returns {{fallback: string, enhancementDefault: string, fileAtOrAbove: string}}
 */
function validateRubric(rubric, scale) {
  for (const cls of (rubric && rubric.classes) || []) {
    assertOnScale(cls.priority, scale, `Rubric class "${cls.id}"`);
  }
  const fallback = rubric && rubric.fallback && rubric.fallback.priority;
  if (fallback === undefined) {
    throw new PriorityScaleError('RUBRIC_SETTING_MISSING', 'Priority rubric declares no fallback.priority');
  }
  assertOnScale(fallback, scale, 'Rubric fallback');
  const settings = { fallback };
  for (const name of SETTINGS) {
    const value = rubric.settings && rubric.settings[name];
    if (value === undefined) {
      throw new PriorityScaleError('RUBRIC_SETTING_MISSING', `Priority rubric declares no settings.${name}`);
    }
    assertOnScale(value, scale, `Rubric setting ${name}`);
    settings[name] = value;
  }
  return settings;
}

/**
 * The board's scale and the rubric's named settings, validated together — the
 * one call a filing script makes.
 * @param {string} [projectDir]
 * @returns {{scale: string[], fallback: string, enhancementDefault: string, fileAtOrAbove: string}}
 */
function readRubricSettings(projectDir = process.cwd()) {
  const scale = readPriorityScale(projectDir);
  return { scale, ...validateRubric(loadRubric(), scale) };
}

// CLI: `node priority-scale.js` prints the board's scale and the rubric's
// named settings as JSON — what a command spec reads instead of naming levels.
if (require.main === module) {
  try {
    process.stdout.write(JSON.stringify({ ok: true, ...readRubricSettings() }, null, 2) + '\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, code: err.code || null, error: err.message }, null, 2) + '\n');
    process.exitCode = 1;
  }
}

module.exports = {
  ALIAS_PATTERN,
  RUBRIC_PATH,
  PriorityScaleError,
  scaleFromValues,
  readPriorityScale,
  assertOnScale,
  resolvePriority,
  isAtOrAbove,
  loadRubric,
  validateRubric,
  readRubricSettings,
};
