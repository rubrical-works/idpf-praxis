#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description Arguments of `/sweep` (#4745): which Construction/ categories a
 *   run names, checked before anything is read or written.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * Usage: node .claude/scripts/shared/lib/construction-sweep-args.js <arguments>
 */

'use strict';

const { wantsHelp, helpEnvelope } = require('./command-args.js');

/** The categories /sweep sweeps, in the order a run reports them. */
const CATEGORIES = Object.freeze(['design-decisions', 'tech-debt', 'code-reviews', 'test-plans']);

const CATEGORY_FLAGS = Object.freeze(CATEGORIES.map((c) => `--${c}`));
const VALID_CATEGORIES = `Valid categories are ${[...CATEGORY_FLAGS, '--all'].join(', ')}.`;
const OTHER_OPTIONS = 'Other options are --count N|all, --dry-run, --create-issues, --help.';
const VALID_FORMS = `Name one or more of ${CATEGORY_FLAGS.join(', ')}, or --all alone.`;

// Why `--create-issues` (#4752) files nothing from the categories left out of it.
const NOT_FILABLE = Object.freeze({
  'design-decisions': 'a decision records a choice the repository follows, not outstanding work',
  'test-plans': "a plan's disposition follows its release tag or the issues it references, which already track its work",
});
const ONE_FILABLE = '--create-issues takes one category: --tech-debt or --code-reviews.';

/** Why `--create-issues` cannot run over the categories named, or null. */
function createIssuesProblem(all, named) {
  if (all || named.size !== 1) {
    const given = all ? '--all' : named.size === 0 ? 'no category' : 'two or more categories';
    return `--create-issues was given with ${given}. ${ONE_FILABLE}`;
  }
  const [category] = named;
  if (!Object.hasOwn(NOT_FILABLE, category)) return null;
  return `--create-issues files nothing from ${category.replace('-', ' ')}: ${NOT_FILABLE[category]}. ${ONE_FILABLE}`;
}

/**
 * The value after `--count`. A flag in the value position is a missing value,
 * never the value; `-1` is a value, and a refused one.
 *
 * @param {string|undefined} value
 * @returns {{count: number|'all'} | {missing: true, error: string} | {error: string}}
 */
function readCount(value) {
  if (value === undefined || value.startsWith('--')) return { missing: true, error: '--count was given without a value.' };
  if (value === 'all') return { count: 'all' };
  if (/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) return { count: Number(value) };
  return { error: `--count takes a positive integer or \`all\`; got \`${value}\`.` };
}

/**
 * Every argument is matched exactly: a misspelled category is refused, never
 * read as the nearest one.
 *
 * @param {string[]} argv  The arguments as typed.
 * @returns {object} `{ ok: true, categories, count, dryRun, createIssues }`
 *   (`count` is null when `--count` is not given), `{ ok: false, errors }`, or
 *   the help envelope when `--help` is present.
 */
function parseSweepArgs(argv) {
  if (wantsHelp(argv)) return helpEnvelope('sweep');
  const named = new Set();
  const errors = [];
  let all = false;
  let unknown = false;
  let dryRun = false;
  let createIssues = false;
  let count = null;
  let countGiven = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--count') {
      const read = readCount(argv[i + 1]);
      if (countGiven) errors.push('--count was given more than once.');
      else if (read.error) errors.push(read.error);
      else count = read.count;
      countGiven = true;
      if (!read.missing) i++;
    } else if (arg === '--all') all = true;
    else if (CATEGORY_FLAGS.includes(arg)) named.add(arg.slice(2));
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--create-issues') createIssues = true;
    else {
      unknown = true;
      errors.push(`Unknown argument \`${arg}\`. ${VALID_CATEGORIES} ${OTHER_OPTIONS}`);
    }
  }
  // With an unknown argument, what the run would file from is not known yet.
  const filing = createIssues && !unknown ? createIssuesProblem(all, named) : null;
  if (filing) errors.push(filing);
  else if (all && named.size > 0) errors.push(`--all was given with a category flag. ${VALID_FORMS}`);
  // Only an unknown argument's error already names the valid categories.
  else if (!all && named.size === 0 && !unknown) errors.push(`No category was named. ${VALID_FORMS}`);
  if (errors.length > 0) return { ok: false, errors };
  const categories = CATEGORIES.filter((c) => all || named.has(c));
  return { ok: true, categories, count, dryRun, createIssues };
}

if (require.main === module) {
  const result = parseSweepArgs(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

module.exports = { CATEGORIES, parseSweepArgs };
