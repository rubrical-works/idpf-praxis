#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * Section-scoped loading of /work's conditional bodies (#3325).
 *
 * @framework-script 0.132.0
 *
 * Rule 08 Step 1d used to read all of `Reference/work-execution-conditional.md`
 * for any epic, branch tracker or multi-issue run. This emits only the
 * `### Step` sections a run shape needs, so Step 1d holds the helper's output
 * instead of the file. A run shape is the issue type and a selection's size
 * alone: the run-level steps — 1b (epic), 2b-ii, 2c and 6a — since #4529, and
 * the concurrent plan's test scope (3) and lifecycle (6) since #4533, when the
 * removed run-shape flags (#4526) stopped selecting any section.
 *
 * A section is a `### Step <id>:` or `#### Step <id>:` heading through the line
 * before the next such heading; a heading inside fenced code does not count
 * (checkbox-scan.js computeFenceMask, the one fence-state implementation).
 * Each id's trigger is the predicate in SECTIONS; it restates the trigger line
 * at the top of that section in the conditional file, and the test keeps the
 * ids and the file's headings in correspondence. An entry marked `onDemand`
 * (#3918: `3-host`, keyed to the verification mode rather than a run shape)
 * is loaded by no shape; its trigger line names the `--section <id>` call
 * that reads it instead.
 *
 * CLI:
 *   node .claude/scripts/shared/lib/work-conditional-sections.js \
 *     --type epic|branch|standard [--selection N] [--json] [--file <path>]
 *     [--section <id>]
 *   Prints the sections' text (or, with --json, { shape, sections, chars, text }).
 *   --section <id> prints that one section regardless of the run shape (e.g.
 *   `--section 4g` for a single standard issue); an unknown id exits 2.
 *   An unknown argument, a flag with no value or a --selection that is not a
 *   positive integer exits 2 with the usage (#4599).
 *   The file defaults to {frameworkPath}/Reference/work-execution-conditional.md,
 *   frameworkPath read from the working directory's framework-config.json.
 */

const fs = require('fs');
const path = require('path');
const { computeFenceMask } = require('./checkbox-scan.js');

const CONDITIONAL_REL = path.join('Reference', 'work-execution-conditional.md');

const tree = (s) => s.type === 'epic' || s.type === 'branch';
// #3681, #4527: a selection of two or more issues is planned and run as a
// tree's members are, so it loads the concurrent plan's bodies too.
const multiIssue = (s) => tree(s) || (s.selection || 0) >= 2;

/** Every section of the conditional file, in file order, with when it loads. */
const SECTIONS = [
  // #4529: every epic assesses its complexity, flag or not.
  { id: '1b', applies: (s) => s.type === 'epic' },
  { id: '2b', applies: (s) => tree(s) },
  // #4529: every epic, branch tracker and selection of two or more is gated
  // up front, flag or not.
  { id: '2b-ii', applies: multiIssue },
  // #4529: every epic and branch tracker run reports its work order.
  { id: '2c', applies: (s) => tree(s) },
  // #4533: every run of two or more issues has a concurrent plan, so its test
  // scope and Merge-Back Review Gate body load with no flag.
  { id: '3', applies: multiIssue },
  // #3918: keyed to verificationMode, not a run shape — rule 08 Step 2a reads
  // it with --section 3-host when the mode resolves to host-process.
  { id: '3-host', applies: () => false, onDemand: true },
  // #4536: every run of two or more issues sweeps once at its end, flag or
  // not, so its body loads with the same shapes as Step 4g's.
  { id: '4f', applies: multiIssue },
  // Step 4g runs for every issue (#3457); a shape Step 1d loads carries it, and
  // a single standard issue reads it with --section 4g.
  { id: '4g', applies: multiIssue },
  // #4533: the multi-issue run's lifecycle, on every such run.
  { id: '6', applies: multiIssue },
  // #4529: every epic and branch tracker run ends with the post-run audit.
  { id: '6a', applies: (s) => tree(s) },
];

/** Named run shapes the size report measures. */
const SHAPES = [
  { name: 'epic', shape: { type: 'epic' } },
  { name: 'branch', shape: { type: 'branch' } },
  { name: 'selection', shape: { type: 'standard', selection: 2 } },
];

/**
 * The section ids a run shape loads, in file order.
 * @param {{type: string, selection?: number}} shape
 * @returns {string[]}
 */
function sectionsForShape(shape) {
  return SECTIONS.filter((s) => s.applies(shape || {})).map((s) => s.id);
}

/**
 * Split the conditional file into its Step sections.
 * @param {string} text
 * @returns {Object<string, string>} id → section text (heading included)
 */
function parseSections(text) {
  // Keep each line's terminator so the sections sum to the file's own length.
  const lines = text.split(/(?<=\n)/);
  const fenced = computeFenceMask(lines.map((l) => l.replace(/\r?\n$/, '')));
  const out = {};
  let current = null;
  lines.forEach((line, i) => {
    const m = !fenced[i] && /^#{3,4} Step ([0-9][0-9a-z-]*):/.exec(line);
    if (m) {
      current = m[1];
      out[current] = '';
    }
    if (current) out[current] += line;
  });
  return out;
}

/** {frameworkPath}/Reference/work-execution-conditional.md for a working directory. */
function resolveConditionalFile(cwd = process.cwd()) {
  let frameworkPath = '.';
  try {
    const config = JSON.parse(fs.readFileSync(path.join(cwd, 'framework-config.json'), 'utf8'));
    if (typeof config.frameworkPath === 'string' && config.frameworkPath.trim() !== '') frameworkPath = config.frameworkPath;
  } catch (_) { /* no config: the framework root is the working directory */ }
  return path.resolve(cwd, frameworkPath, CONDITIONAL_REL);
}

/**
 * The sections a shape loads, with their sizes.
 * @param {object} shape
 * @param {{text?: string, file?: string}} [opts]
 * @returns {{shape: object, file: string|null, sections: Array<{id: string, heading: string, chars: number}>, chars: number, text: string}}
 */
function loadSections(shape, opts = {}) {
  const file = opts.text === undefined ? (opts.file || resolveConditionalFile()) : null;
  const text = opts.text === undefined ? fs.readFileSync(file, 'utf8') : opts.text;
  const parsed = parseSections(text);
  const sections = sectionsForShape(shape)
    .filter((id) => parsed[id] !== undefined)
    .map((id) => ({ id, heading: parsed[id].split('\n')[0].trim(), chars: parsed[id].length }));
  const body = sections.map((s) => parsed[s.id]).join('');
  return { shape, file, sections, chars: body.length, text: body };
}

const USAGE = 'Usage: work-conditional-sections.js --type epic|branch|standard [--selection N] [--json] [--file <path>] [--section <id>]';

/** The flags that take the next argument as their value. */
const VALUE_FLAGS = ['--type', '--selection', '--file', '--section'];

function parseArgs(argv) {
  const shape = { type: 'standard' };
  const opts = { json: false, file: null, section: null };
  const errors = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (VALUE_FLAGS.includes(a)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        errors.push(`${a} requires a value.`);
        continue;
      }
      i++;
      if (a === '--type') shape.type = value;
      else if (a === '--selection') {
        // `--selection abc` was NaN, read as 0: no section, exit 0.
        if (/^[1-9]\d*$/.test(value)) shape.selection = Number(value);
        else errors.push(`--selection must be a positive integer (got "${value}").`);
      } else if (a === '--file') opts.file = value;
      else opts.section = value;
    } else errors.push(`Unknown argument: ${a}`);
  }
  return { shape, opts, errors };
}

function main(argv) {
  const { shape, opts, errors } = parseArgs(argv);
  // #4599: `--section` with its id omitted used to print the shape output and exit 0.
  if (errors.length > 0) {
    process.stderr.write(`${errors.join('\n')}\n${USAGE}\n`);
    return 2;
  }
  if (!['epic', 'branch', 'standard'].includes(shape.type)) {
    process.stderr.write(`--type must be epic, branch or standard (got ${shape.type})\n`);
    return 2;
  }
  if (opts.section) {
    let parsed;
    try {
      parsed = parseSections(fs.readFileSync(opts.file || resolveConditionalFile(), 'utf8'));
    } catch (e) {
      process.stderr.write(`Cannot read the conditional file: ${e.message}\n`);
      return 1;
    }
    if (parsed[opts.section] === undefined) {
      process.stderr.write(`No section ${opts.section} in the conditional file (have: ${Object.keys(parsed).join(', ')})\n`);
      return 2;
    }
    process.stdout.write(parsed[opts.section]);
    return 0;
  }
  let result;
  try {
    result = loadSections(shape, { file: opts.file || undefined });
  } catch (e) {
    process.stderr.write(`Cannot read the conditional file: ${e.message}\n`);
    return 1;
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else if (result.sections.length === 0) {
    process.stdout.write('No conditional sections apply to this run shape.\n');
  } else {
    process.stdout.write(result.text);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { SECTIONS, SHAPES, sectionsForShape, parseSections, resolveConditionalFile, loadSections, main };
