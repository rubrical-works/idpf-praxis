// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description Whether a `/sweep` run is due, for the startup hook's `Sweep:`
 *   row (#4753). Local reads only: no child process.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { CATEGORY_SPECS, listSources } = require('./construction-sweep.js');

const DAY_MS = 86400000;

const SIGNALS_REL_PATH = path.join('.claude', 'metadata', 'sweep-signals.json');

/** Used when the signals file cannot be used: the shipped top-level values, no category of its own. */
const DEFAULT_SIGNALS = Object.freeze({ minUnswept: 10, maxAgeDays: 90 });

const KNOWN_KEYS = Object.freeze(['$schema', 'version', '_meta', 'minUnswept', 'maxAgeDays', 'categories', 'rationale']);

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPositiveInteger = (value) => Number.isInteger(value) && value >= 1;
const optional = (value, test) => value === undefined || test(value);

/** A category's own thresholds: a known category holding `minUnswept` alone. */
const isOverride = ([category, value]) => Object.hasOwn(CATEGORY_SPECS, category)
  && isObject(value) && Object.keys(value).length === 1 && isPositiveInteger(value.minUnswept);

/** The constraints of sweep-signals-schema.json, applied without loading a validator. */
function isValidSignals(data) {
  return isObject(data)
    && Object.keys(data).every((key) => KNOWN_KEYS.includes(key))
    && ['version', 'minUnswept', 'maxAgeDays'].every((key) => isPositiveInteger(data[key]))
    && optional(data.$schema, (v) => typeof v === 'string')
    && optional(data._meta, isObject)
    && optional(data.categories, (v) => isObject(v) && Object.entries(v).every(isOverride))
    && optional(data.rationale, (v) => isObject(v) && Object.values(v).every((s) => typeof s === 'string'));
}

/**
 * The thresholds of a project, read from disk at every call.
 *
 * @param {string} root - Project root
 * @returns {{minUnswept: number, maxAgeDays: number, categories: object, invalid: boolean}}
 *   `invalid` says the file was absent, unreadable or broke its schema, and the
 *   defaults stand in for it.
 */
function loadSignals(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, SIGNALS_REL_PATH), 'utf8'));
    if (isValidSignals(data)) {
      return { minUnswept: data.minUnswept, maxAgeDays: data.maxAgeDays, categories: data.categories || {}, invalid: false };
    }
  } catch {
    // Reported through `invalid`.
  }
  return { ...DEFAULT_SIGNALS, categories: {}, invalid: true };
}

/** The `minUnswept` of one category: its own, else the top-level one. */
function minUnsweptFor(signals, category) {
  return signals.categories[category]?.minUnswept ?? signals.minUnswept;
}

/** The midnight of the first `YYYY-MM-DD` in a file name, or null when it holds no date. */
function dateInName(name) {
  const found = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(name);
  if (!found) return null;
  const [text, year, month, day] = found;
  const time = Date.UTC(Number(year), Number(month) - 1, Number(day));
  // Date.UTC carries an overflow (February 30) into the next month.
  return new Date(time).toISOString().startsWith(text) ? time : null;
}

/**
 * The unswept sources of each category, as `/sweep` enumerates them: a
 * directory listing and the date in each file name, nothing else. A file's
 * modification time is never read: it does not survive a clone.
 *
 * @param {string} root - Project root
 * @param {number} now - Epoch milliseconds
 * @returns {Array<{category: string, directory: string, count: number, oldestAgeDays: number|null}>}
 *   `oldestAgeDays` is null when no source has a date. A missing directory
 *   counts zero; any other read failure throws.
 */
function surveyUnswept(root, now) {
  return Object.entries(CATEGORY_SPECS).map(([category, { directory }]) => {
    const { sources } = listSources(root, category);
    const ages = sources.map(dateInName).filter((time) => time !== null)
      // A name is dated in local time, which can be a day ahead of UTC.
      .map((time) => Math.max(0, Math.floor((now - time) / DAY_MS)));
    const oldestAgeDays = ages.length > 0 ? ages.reduce((a, b) => Math.max(a, b)) : null;
    return { category, directory, count: sources.length, oldestAgeDays };
  });
}

/**
 * Whether a sweep is due: a category holds its `minUnswept` unswept sources, or
 * a source is more than `maxAgeDays` old.
 *
 * @param {string} root - Project root
 * @param {{now?: number}} [options] - `now` in epoch milliseconds
 * @returns {{status: 'not-due'}|{status: 'failed'}|{status: 'due', categories: object[], oldestAgeDays: number|null, invalidSignals: boolean}}
 *   `categories` and `oldestAgeDays` are surveyUnswept's, over all four.
 *   `failed` says a directory could not be read, or the check threw: it is
 *   never reported as not due. Does not throw.
 */
function checkSweepDue(root, { now = Date.now() } = {}) {
  try {
    const signals = loadSignals(root);
    const categories = surveyUnswept(root, now);
    const ages = categories.map((c) => c.oldestAgeDays).filter((age) => age !== null);
    const oldestAgeDays = ages.length > 0 ? Math.max(...ages) : null;
    const due = categories.some((c) => c.count >= minUnsweptFor(signals, c.category))
      || (oldestAgeDays !== null && oldestAgeDays > signals.maxAgeDays);
    if (!due) return { status: 'not-due' };
    return { status: 'due', categories, oldestAgeDays, invalidSignals: signals.invalid };
  } catch {
    return { status: 'failed' };
  }
}

module.exports = { checkSweepDue, loadSignals, minUnsweptFor, surveyUnswept, DEFAULT_SIGNALS, SIGNALS_REL_PATH };
