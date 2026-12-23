#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * Section-scoped loading of /review-issue's and /resolve-review's conditional
 * bodies (#4512).
 *
 * @framework-script 0.132.0
 *
 * Rule 09 Step 1d used to read all of `Reference/review-execution-conditional.md`
 * whenever any one trigger fired, so a single-issue `--prior-art` review held
 * the concurrent multi-issue run, Step 3a and both commands' `--accept`
 * sections. This emits only the sections a run shape needs, as
 * work-conditional-sections.js does for rule 08 Step 1d (#3325).
 *
 * A section is a `### ` heading under a `## `/<command>` — Workflow` heading,
 * through the line before the next `##`/`###` heading or the closing `---`
 * rule; a heading inside fenced code does not count (checkbox-scan.js
 * computeFenceMask). Its id is `<command>:<local>`, scoped by command because
 * `--accept` and the multi-issue run appear under both commands: `<local>` is
 * the step id of a `### Step <id>:` heading, otherwise the heading text
 * slugged without its `(#N)` references (`### `--accept` (#3879)` →
 * `accept`). A repeated id is an error. Each id's trigger is the predicate in
 * SECTIONS; the test keeps the ids and the file's headings in correspondence.
 *
 * CLI:
 *   node .claude/scripts/shared/lib/review-conditional-sections.js \
 *     --command review-issue|resolve-review [--epic] [--prior-art] [--accept]
 *     [--label test-plan|prd] [--issues N] [--json] [--file <path>]
 *     [--section <id>]
 *   Prints the sections' text (or, with --json, { shape, sections, chars, text }).
 *   --section <id> prints that one section regardless of the run shape (e.g.
 *   `--section review-issue:2a-iv` when a sweep starts that Step 1d did not
 *   load); an unknown id exits 2.
 *   An unknown argument, a flag with no value, an unlisted --label or an
 *   --issues that is not a positive integer exits 2 (#4599).
 *   The file defaults to {frameworkPath}/Reference/review-execution-conditional.md,
 *   frameworkPath read from the working directory's framework-config.json.
 */

const fs = require('fs');
const path = require('path');
const { computeFenceMask } = require('./checkbox-scan.js');

const CONDITIONAL_REL = path.join('Reference', 'review-execution-conditional.md');
const COMMANDS = ['review-issue', 'resolve-review'];
const BRANCH_LABELS = ['test-plan', 'prd'];

const review = (s) => s.command === 'review-issue';
const resolve = (s) => s.command === 'resolve-review';
const multi = (s) => (s.issues || 0) >= 2;
// Rule 09 sends an expanded epic's turns through the multi-issue run (#2869).
const reviewSet = (s) => review(s) && (multi(s) || !!s.epic);

/** Every section of the conditional file, in file order, with when it loads. */
const SECTIONS = [
  { id: 'review-issue:2a-iii', applies: (s) => review(s) && !!s.epic },
  { id: 'review-issue:2a-iv', applies: (s) => review(s) && !!s.priorArt },
  { id: 'review-issue:2a-v', applies: (s) => review(s) && BRANCH_LABELS.includes(s.label) },
  { id: 'review-issue:concurrent-multi-issue-run', applies: reviewSet },
  { id: 'review-issue:3c', applies: reviewSet },
  { id: 'review-issue:3a', applies: reviewSet },
  { id: 'review-issue:4', applies: reviewSet },
  { id: 'review-issue:accept', applies: (s) => review(s) && !!s.accept },
  { id: 'resolve-review:multi-issue-run', applies: (s) => resolve(s) && multi(s) },
  // /review-issue's inline Pass 2 runs as /resolve-review § Pass 2 under --accept.
  { id: 'resolve-review:accept', applies: (s) => !!s.accept && (resolve(s) || review(s)) },
  { id: 'resolve-review:epic-expansion', applies: (s) => resolve(s) && !!s.epic },
];

/** Named run shapes the size report measures. */
const SHAPES = [
  { name: 'review-issue-prior-art', shape: { command: 'review-issue', priorArt: true } },
  { name: 'review-issue-test-plan', shape: { command: 'review-issue', label: 'test-plan' } },
  { name: 'review-issue-accept', shape: { command: 'review-issue', accept: true } },
  { name: 'review-issue-epic', shape: { command: 'review-issue', epic: true } },
  { name: 'review-issue-multi', shape: { command: 'review-issue', issues: 2 } },
  { name: 'resolve-review-accept', shape: { command: 'resolve-review', accept: true } },
  { name: 'resolve-review-epic', shape: { command: 'resolve-review', epic: true } },
  { name: 'resolve-review-multi', shape: { command: 'resolve-review', issues: 2 } },
];

/**
 * The section ids a run shape loads, in file order.
 * @param {{command: string, epic?: boolean, priorArt?: boolean, accept?: boolean, label?: string|null, issues?: number}} shape
 * @returns {string[]}
 */
function sectionsForShape(shape) {
  return SECTIONS.filter((s) => s.applies(shape || {})).map((s) => s.id);
}

/** The local id of a `### ` heading's text. */
function localId(heading) {
  const step = /^Step ([0-9][0-9a-z-]*):/.exec(heading);
  if (step) return step[1];
  return heading
    .replace(/\(#[\d, #]*\)/g, '')
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Split the conditional file into its command-scoped sections.
 * @param {string} text
 * @returns {Object<string, string>} id → section text (heading included)
 */
function parseSections(text) {
  const lines = text.split(/(?<=\n)/);
  const fenced = computeFenceMask(lines.map((l) => l.replace(/\r?\n$/, '')));
  const out = {};
  let command = null;
  let current = null;
  lines.forEach((line, i) => {
    if (!fenced[i]) {
      const cmd = /^## `\/([a-z-]+)` — Workflow\s*$/.exec(line);
      if (/^## /.test(line) || /^---\s*$/.test(line)) {
        command = cmd ? cmd[1] : null;
        current = null;
      }
      const head = command && /^### (.+?)\s*$/.exec(line);
      if (head) {
        current = `${command}:${localId(head[1])}`;
        if (out[current] !== undefined) throw new Error(`Duplicate conditional section id ${current}`);
        out[current] = '';
      }
    }
    if (current) out[current] += line;
  });
  return out;
}

/** {frameworkPath}/Reference/review-execution-conditional.md for a working directory. */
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

/** The flags that take the next argument as their value. */
const VALUE_FLAGS = ['--command', '--label', '--issues', '--file', '--section'];

function parseArgs(argv) {
  const shape = { command: null };
  const opts = { json: false, file: null, section: null };
  const errors = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--epic') shape.epic = true;
    else if (a === '--prior-art') shape.priorArt = true;
    else if (a === '--accept') shape.accept = true;
    else if (a === '--json') opts.json = true;
    else if (VALUE_FLAGS.includes(a)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        errors.push(`${a} requires a value.`);
        continue;
      }
      i++;
      if (a === '--command') shape.command = value;
      else if (a === '--label') {
        if (BRANCH_LABELS.includes(value)) shape.label = value;
        else errors.push(`--label must be ${BRANCH_LABELS.join(' or ')} (got "${value}").`);
      } else if (a === '--issues') {
        // `--issues abc` was NaN, read as one issue: the multi-issue sections went unloaded.
        if (/^[1-9]\d*$/.test(value)) shape.issues = Number(value);
        else errors.push(`--issues must be a positive integer (got "${value}").`);
      } else if (a === '--file') opts.file = value;
      else opts.section = value;
    } else errors.push(`Unknown argument: ${a}`);
  }
  return { shape, opts, errors };
}

function main(argv) {
  const { shape, opts, errors } = parseArgs(argv);
  // #4599: a skipped flag loads fewer sections than the run needs and exits 0.
  if (errors.length > 0) {
    process.stderr.write(errors.join('\n') + '\n');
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
  if (!COMMANDS.includes(shape.command)) {
    process.stderr.write(`--command must be review-issue or resolve-review (got ${shape.command})\n`);
    return 2;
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
