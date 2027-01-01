// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description The shared `/sweep` helper (#4746): the one code path the four
 *   Construction/ categories run through, the ingest pass over them (#4747) and
 *   the budgeted re-judging of their live entries (#4748).
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * Usage, from the project root:
 *   node .claude/scripts/shared/lib/construction-sweep.js open [--count <N|all>] [--dry-run] <category>...
 *   node .claude/scripts/shared/lib/construction-sweep.js findings <source>
 *   node .claude/scripts/shared/lib/construction-sweep.js lookup <source>...
 *   node .claude/scripts/shared/lib/construction-sweep.js ingest <judged.json>
 *   node .claude/scripts/shared/lib/construction-sweep.js rejudge <rejudged.json>
 */

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { parseSweepArgs } = require('./construction-sweep-args.js');
const { parseReportFindings } = require('./construction-sweep-findings.js');
const { releaseVersion, lookupTestPlans } = require('./construction-sweep-test-plans.js');
const { fencedLines } = require('./charter-template.js');
const { normalizeEol } = require('./normalize-eol.js');
const { atomicWriteSync } = require('./shell-safe.js');

const TRACKED_WORK = Object.freeze(['Active', 'Resolved', 'OBE']);
const DECISIONS = Object.freeze(['In-Force', 'Superseded', 'Retired']);
// The dispositions still open to re-judging; every other one is terminal.
const LIVE = Object.freeze(['Active', 'In-Force']);

const spec = (directory, prefix, dispositions, section) => Object.freeze({ directory, prefix, dispositions, section });

/**
 * What differs between categories, keyed by the names `/sweep` accepts
 * (construction-sweep-args.js `CATEGORIES`): the directory under Construction/,
 * the entry ID prefix, the dispositions an entry may carry and, where a source
 * is checked for it, the first section of its template. That is a copy of what
 * doc-templates.json holds, which not every install has.
 */
const CATEGORY_SPECS = Object.freeze({
  'design-decisions': spec('Design-Decisions', 'DD', DECISIONS, 'Decision'),
  'tech-debt': spec('Tech-Debt', 'TD', TRACKED_WORK, 'Description'),
  'code-reviews': spec('Code-Reviews', 'CR', TRACKED_WORK),
  'test-plans': spec('Test-Plans', 'TP', TRACKED_WORK),
});

/** The table row of `category`; an unknown name throws. */
function specOf(category) {
  if (!Object.hasOwn(CATEGORY_SPECS, category)) throw new Error(`Unknown sweep category \`${category}\`.`);
  return CATEGORY_SPECS[category];
}

/** A source is a Markdown file that is neither a README nor a dotfile. */
function isSourceName(name) {
  return name.endsWith('.md') && !name.startsWith('.') && name.toLowerCase() !== 'readme.md';
}

/** The files directly in `directory` whose name `accepts` takes, sorted; null when there is no directory. */
function listFiles(directory, accepts) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return entries.filter((e) => e.isFile() && accepts(e.name)).map((e) => e.name).sort();
}

/**
 * The unswept sources of one category: the files directly in its directory, so
 * nothing under Swept/ is read.
 *
 * @param {string} root  The project root, which holds Construction/.
 * @param {string} category  A CATEGORY_SPECS key.
 * @returns {{exists: boolean, sources: string[]}}  File names, sorted. A missing
 *   directory is `exists: false`; any other read failure throws.
 */
function listSources(root, category) {
  const sources = listFiles(path.join(root, 'Construction', specOf(category).directory), isSourceName);
  return sources === null ? { exists: false, sources: [] } : { exists: true, sources };
}

/**
 * The ID of a source's entry: the category prefix and the file stem, date or
 * version kept, so it does not depend on the order sources are processed in. A
 * code-review finding adds its ordinal in the file.
 *
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {string} source  The source file name, without a directory.
 * @param {number} [finding]  1-based finding number, code reviews only.
 * @returns {string}  e.g. `CR-2026-11-25-report#F3`
 */
function entryId(category, source, finding) {
  const { prefix } = specOf(category);
  if (typeof source !== 'string' || /[\\/\r\n]/.test(source) || !isSourceName(source)) {
    throw new Error(`Not a source file name: \`${source}\`.`);
  }
  const id = `${prefix}-${source.slice(0, -'.md'.length)}`;
  if (finding === undefined) return id;
  if (category !== 'code-reviews') throw new Error(`Only a code-review entry has a finding number, not ${category}.`);
  if (!Number.isInteger(finding) || finding < 1) throw new Error(`A finding number is a positive integer; got \`${finding}\`.`);
  return `${id}#F${finding}`;
}

/** Whether `id` is that of a finding of the code review whose stem ID is `stem`. */
const isFindingId = (id, stem) => id.startsWith(stem) && /^#F[1-9]\d*$/.test(id.slice(stem.length));

/**
 * The fields the helper knows, in the order they are written. `Superseded-By`
 * and `Reason` are the ones that may be left out; a missing Summary or Source is
 * no entry.
 */
const FIELDS = Object.freeze([
  ['summary', 'Summary'],
  ['source', 'Source'],
  ['disposition', 'Disposition'],
  ['supersededBy', 'Superseded-By'],
  ['origin', 'Origin'],
  ['tracking', 'Tracking'],
  ['swept', 'Swept'],
  ['reason', 'Reason'],
]);
const KEY_OF = new Map(FIELDS.map(([key, name]) => [name, key]));
const ONE_LINE = Object.freeze(['summary', 'source']);

const PREFIXES = Object.values(CATEGORY_SPECS).map((s) => s.prefix).join('|');
const ENTRY_ID = new RegExp(`^(?:${PREFIXES})-[^\\r\\n]+$`);
// A heading ends with this when its ID would not survive without it: parsing
// drops the trailing whitespace of a heading line, which an editor can add.
const CLOSE = ' ###';
const FIELD_NAME = /^[^*\r\n]+$/;
// Not `.`, which stops at U+2028 and U+2029; lines are already split on \n.
const FIELD_LINE = /^- \*\*([^*]+):\*\* ?([\s\S]*)$/;
// A period file ends with this section: one `- <source file name>` row per source
// its entries came from. The archive check compares the rows with Swept/Archive/.
const MANIFEST_HEADING = '## Source Manifest';
const MANIFEST_LINE = /^## Source Manifest[ \t]*$/;
// MANIFEST_LINE, found in the bytes of a file read as latin1.
const MANIFEST_AT = /(?:(?<![^\r\n])|(?<=^\xEF\xBB\xBF))## Source Manifest[ \t]*(?![^\r\n])/;

const isOneLine = (value) => typeof value === 'string' && value !== '' && !/[\r\n]/.test(value);
const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whether a `supersededBy` value names anything: a judgment may give it empty. */
const isNamed = (value) => value !== undefined && value !== null && value !== '';

/** One field as written: the lines after the first are indented two spaces, so none reads as a field or heading. */
function fieldText(name, value) {
  const [first, ...rest] = String(value ?? '').split(/\r\n?|\n/);
  return [`- **${name}:** ${first}`, ...rest.map((line) => `  ${line}`)].join('\n');
}

/**
 * One entry as Markdown: a `### <ID>` heading and one list item per field.
 *
 * @param {object} entry  `{ id, summary, source, disposition, supersededBy?,
 *   origin, tracking, swept, reason?, extra? }`. `extra` holds the fields the
 *   helper does not know, as `{ name, value }`, written back in their order.
 * @returns {string}  Ends with a newline; join entries with `\n`.
 */
function serializeEntry(entry) {
  if (!ENTRY_ID.test(entry.id || '')) throw new Error(`Not an entry ID: \`${entry.id}\`.`);
  for (const key of ONE_LINE) {
    if (!isOneLine(entry[key])) throw new Error(`Entry ${entry.id} needs a one-line ${key}.`);
  }
  const closed = entry.id !== entry.id.trimEnd() || entry.id.endsWith(CLOSE);
  const lines = [`### ${entry.id}${closed ? CLOSE : ''}`, ''];
  for (const [key, name] of FIELDS) {
    if (key === 'reason' && (entry.reason === undefined || entry.reason === null)) continue;
    if (key === 'supersededBy' && !isNamed(entry.supersededBy)) continue;
    lines.push(fieldText(name, entry[key]));
  }
  const extra = entry.extra ?? [];
  if (!Array.isArray(extra)) throw new Error(`Not a list of extra fields: \`${JSON.stringify(extra)}\` (${entry.id}).`);
  for (const field of extra) {
    // Anything else would be written as an `undefined` or `[object Object]` line.
    if (!isMap(field) || typeof field.name !== 'string' || !(typeof field.value === 'string' || field.value === null)) {
      throw new Error(`Not an extra field: \`${JSON.stringify(field)}\` (${entry.id}).`);
    }
    const { name, value } = field;
    if (!FIELD_NAME.test(name) || KEY_OF.has(name)) throw new Error(`Not an extra field name: \`${name}\` (${entry.id}).`);
    lines.push(fieldText(name, value));
  }
  return `${lines.join('\n')}\n`;
}

/** An Error naming the line, so a caller can report it with the file and leave the file unwritten. */
function parseError(line, problem) {
  return Object.assign(new Error(`Line ${line}: ${problem}`), { line });
}

/** The entry one parsed block holds. */
function toEntry({ id, line, fields }) {
  const entry = { id, disposition: '', origin: '', tracking: '', swept: '' };
  const extra = [];
  for (const { name, lines } of fields) {
    const value = lines.join('\n');
    const key = KEY_OF.get(name);
    if (key) entry[key] = value;
    else extra.push({ name, value });
  }
  for (const key of ONE_LINE) {
    if (!isOneLine(entry[key])) throw parseError(line, `entry ${id} needs a one-line ${key}.`);
  }
  if (extra.length > 0) entry.extra = extra;
  return entry;
}

/**
 * The blocks of entry text, each field with the 1-based number of the line that
 * names it, and the rows of the Source Manifest that may follow them.
 */
function parseDocument(text) {
  if (typeof text !== 'string') throw new TypeError('Entry text must be a string.');
  const blocks = [];
  const rows = [];
  let inManifest = false;
  let block = null;
  let field = null;
  let blanks = 0;
  normalizeEol(text).replace(/^\uFEFF/, '').split('\n').forEach((line, index) => {
    const number = index + 1;
    if (inManifest) {
      if (line.startsWith('- ')) rows.push(line.slice(2).trimEnd());
      else if (line.trim() !== '') throw parseError(number, `expected a manifest row, got \`${line}\`.`);
      return;
    }
    if (field && line.startsWith('  ')) {
      // Blank lines an editor stripped of their indent belong to the value too.
      field.lines.push(...Array(blanks).fill(''), line.slice(2));
      blanks = 0;
      return;
    }
    if (line.trim() === '') {
      blanks++;
      return;
    }
    blanks = 0;
    if (MANIFEST_LINE.test(line)) {
      inManifest = true;
      return;
    }
    const found = FIELD_LINE.exec(line);
    let id = line.startsWith('### ') ? line.slice(4).trimEnd() : '';
    if (id.endsWith(CLOSE)) id = id.slice(0, -CLOSE.length);
    if (ENTRY_ID.test(id)) {
      block = { id, line: number, fields: [] };
      blocks.push(block);
      field = null;
    } else if (found && block) {
      const [, name, value] = found;
      if (KEY_OF.has(name) && block.fields.some((f) => f.name === name)) {
        throw parseError(number, `**${name}:** is given twice in ${block.id}.`);
      }
      field = { name, line: number, lines: [value] };
      block.fields.push(field);
    } else {
      throw parseError(number, `expected an entry heading or field, got \`${line}\`.`);
    }
  });
  return { blocks, rows };
}

/**
 * Read the entries serializeEntry wrote. Anything else throws: a line read past
 * would be lost when the text is rewritten.
 *
 * @param {string} text  Entries, then at most a Source Manifest, with either line ending.
 * @returns {object[]}  In order, in the shape serializeEntry takes.
 */
function parseEntries(text) {
  return parseDocument(text).blocks.map(toEntry);
}

/** Throws unless `disposition` is one an entry of `category` may carry. */
function assertDisposition(category, id, disposition) {
  const { dispositions } = specOf(category);
  if (!dispositions.includes(disposition)) {
    throw new Error(`Entry ${id} has \`${disposition}\`, which is no ${category} disposition (${dispositions.join(', ')}).`);
  }
}

/** Whether `stem` names a design-decision file, swept or not. */
function isDecisionStem(root, stem) {
  if (typeof stem !== 'string') return false;
  // The names listed, so no path passes and letter case counts on every system.
  // The directory first: a run that archives the file meanwhile moves it to the second.
  return [
    path.join(root, 'Construction', specOf('design-decisions').directory),
    path.join(sweptDirectory(root, 'design-decisions'), ARCHIVE),
  ].some((directory) => (listFiles(directory, isSourceName) || []).includes(`${stem}.md`));
}

const DECISION_ID = `${CATEGORY_SPECS['design-decisions'].prefix}-`;

/**
 * Throws unless `supersededBy` suits the disposition: a Superseded entry names
 * the later decision by its file stem, and no other entry names one. Later means
 * not dated earlier, by sourceDate: one of the same day may be it, and
 * assertNoCycle keeps that to one direction.
 */
function assertSupersededBy(root, id, disposition, supersededBy) {
  if (disposition !== 'Superseded') {
    if (isNamed(supersededBy)) throw new Error(`Entry ${id} is ${disposition}; only a Superseded entry names a later decision.`);
    return;
  }
  if (!isNamed(supersededBy)) throw new Error(`Entry ${id} is Superseded and names no later decision.`);
  if (!isDecisionStem(root, supersededBy) || id === `${DECISION_ID}${supersededBy}`) {
    throw new Error(`Entry ${id} names \`${supersededBy}\`, which is no later decision file stem in Design-Decisions/ or its Swept/Archive/.`);
  }
  // An archived source is dated as before: by its name, or by the commit that added it where it was.
  const dated = (stem) => sourceDate(root, 'design-decisions', `${stem}.md`);
  if (dated(supersededBy) < dated(id.slice(DECISION_ID.length))) {
    throw new Error(`Entry ${id} names \`${supersededBy}\`, which is dated earlier than it; only a later decision supersedes one.`);
  }
}

/**
 * Throws when the decision `id` names is already superseded, itself or through
 * others, by that of `id`. `entries` are all of the category, read under the lock.
 */
function assertNoCycle(entries, id, supersededBy) {
  const next = new Map(entries.map((entry) => [entry.id, entry.supersededBy]));
  const seen = new Set();
  for (let stem = supersededBy; isNamed(stem) && !seen.has(stem); stem = next.get(`${DECISION_ID}${stem}`)) {
    if (`${DECISION_ID}${stem}` === id) {
      throw new Error(`Entry ${id} names \`${supersededBy}\`, which that entry itself supersedes, directly or through others.`);
    }
    seen.add(stem);
  }
}

const PERIODS = Object.freeze(['month', 'quarter']);
const DEFAULT_PERIOD = 'quarter';
const CONFIG_FILE = 'framework-config.json';
const GIT_TIMEOUT_MS = 30000;

/**
 * The period setting of a config: `sweep.period`, absent meaning `quarter`.
 *
 * @param {object} [config]  A parsed framework-config.json.
 * @returns {{period: 'month'|'quarter', warning?: string}}  `warning` says the
 *   value is invalid and `quarter` stands in; the caller reports it.
 */
function resolvePeriod(config) {
  const settings = config?.sweep ?? {};
  if (typeof settings !== 'object' || Array.isArray(settings)) {
    return { period: DEFAULT_PERIOD, warning: `sweep is ${JSON.stringify(settings)}, not an object; sweep.period is treated as quarter.` };
  }
  const value = settings.period;
  if (value === undefined) return { period: DEFAULT_PERIOD };
  if (PERIODS.includes(value)) return { period: value };
  return {
    period: DEFAULT_PERIOD,
    warning: `sweep.period is ${JSON.stringify(value)}, which is neither "month" nor "quarter"; treated as quarter.`,
  };
}

/** resolvePeriod over the project's framework-config.json; a file that cannot be read is reported too. */
function readPeriod(root) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(root, CONFIG_FILE), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { period: DEFAULT_PERIOD };
    return { period: DEFAULT_PERIOD, warning: `${CONFIG_FILE} cannot be read (${error.message}); sweep.period is treated as quarter.` };
  }
  return resolvePeriod(config);
}

/**
 * @param {string} date  `YYYY-MM-DD`.
 * @param {'month'|'quarter'} period  As resolvePeriod returns it.
 * @returns {string}  The period file name, `YYYY-MM.md` or `YYYY-Qn.md`.
 */
function periodFileName(date, period) {
  const found = /^(\d{4})-(0[1-9]|1[0-2])-\d{2}$/.exec(date);
  if (!found) throw new Error(`Not a date: \`${date}\`.`);
  if (!PERIODS.includes(period)) throw new Error(`Not a sweep period: \`${period}\`.`);
  const [, year, month] = found;
  return period === 'month' ? `${year}-${month}.md` : `${year}-Q${Math.ceil(Number(month) / 3)}.md`;
}

/** The first `YYYY-MM-DD` in a file name, or null when it holds no date, as the `Sweep:` row reads it. */
function dateInName(name) {
  const found = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(name);
  if (!found) return null;
  const [text, year, month, day] = found;
  // Date.UTC carries an overflow (February 30) into the next month.
  return new Date(Date.UTC(year, month - 1, day)).toISOString().startsWith(text) ? text : null;
}

/** git in `root`; a failure throws, so it never reads as an empty answer. */
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: GIT_TIMEOUT_MS }).trim();
}

/**
 * Whether `source` is untracked, ignored or has uncommitted changes, so a run
 * leaves it where it is. A git failure throws: no source passes for committed.
 * Git is only read: no index is written and nothing is committed.
 */
function isUncommitted(root, category, source) {
  const file = `Construction/${specOf(category).directory}/${source}`;
  const found = git(root, ['--no-optional-locks', '--literal-pathspecs', 'status', '--porcelain', '--ignored',
    '--untracked-files=all', '--', file]);
  // Asked after git answers: a source another run has moved reads as deleted, and is not one left here.
  return found !== '' && fs.existsSync(path.join(root, file));
}

/** A source where it is until it is archived. */
const sourceFile = (root, category, source) => path.join(root, 'Construction', specOf(category).directory, source);

/**
 * The bytes of a source that git holds as it is on disk, null for one it does
 * not. Asked without the Swept/ lock, since git can outlast another run's wait
 * for it; under the lock, isAsCommitted compares the file with them.
 */
function committedBytes(root, category, source) {
  // Read first: a change made while git answers then differs from these.
  const bytes = readIfPresent(sourceFile(root, category, source));
  return isUncommitted(root, category, source) ? null : bytes;
}

/** Whether git said a source was committed, of the bytes that are still there. */
const isAsCommitted = (root, category, source, bytes) => bytes !== null
  && readIfPresent(sourceFile(root, category, source)).equals(bytes);

const uncommittedWarning = (sources) => `Left in place, untracked or with uncommitted changes: ${sources.join(', ')}. `
  + 'Commit them and run /sweep again.';

/** The date of the last commit that added `file`, a path under `root`; throws when none can be named. */
function addedDate(root, file) {
  // The pathspec is literal, and log.follow is pinned: a user's setting must not move an entry.
  const found = git(root, ['--literal-pathspecs', '-c', 'log.follow=false', 'log', '-1', '--diff-filter=A',
    '--no-show-signature', '--date=short', '--format=%ad %P', '--', file]);
  if (!found) throw new Error(`${file} has no date in its name and no commit added it.`);
  const [date, ...parents] = found.split(' ');
  // The oldest commit of a shallow clone seems to add every file it holds.
  if (parents.length === 0 && git(root, ['rev-parse', '--is-shallow-repository']) === 'true') {
    throw new Error(`${file} has no date in its name, and this shallow clone does not reach the commit that added it.`);
  }
  return date;
}

/**
 * The date that places a source in its period: the tag date for a release plan
 * already tagged, else the date in its name, else the date of the commit that
 * added it.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {string} source  The source file name, without a directory.
 * @returns {string}  `YYYY-MM-DD`; a source that cannot be dated throws.
 */
function sourceDate(root, category, source) {
  entryId(category, source); // refuses anything but a source file name
  const release = category === 'test-plans' && releaseVersion(source);
  // `tag --list <name>` matches that tag alone, so a beta tag is not the release.
  const tagged = release && git(root, ['tag', '--list', release, '--format=%(creatordate:short)']);
  return tagged || dateInName(source)
    || addedDate(root, `Construction/${specOf(category).directory}/${source}`);
}

// The derived listings and INDEX.md share Swept/ with the period files.
const PERIOD_FILE = /^\d{4}-(?:0[1-9]|1[0-2]|Q[1-4])\.md$/;

const sweptDirectory = (root, category) => path.join(root, 'Construction', specOf(category).directory, 'Swept');
/** A period file as a message names it: relative to the project root. */
const sweptName = (category, periodFile) => `Construction/${specOf(category).directory}/Swept/${periodFile}`;

/**
 * Each period file of one category, of either form, with its entries and the
 * rows of its Source Manifest. A file that does not parse throws, naming it and
 * the line.
 */
function readPeriodFiles(root, category) {
  const directory = sweptDirectory(root, category);
  const periodFiles = listFiles(directory, (name) => PERIOD_FILE.test(name)) || [];
  return periodFiles.map((periodFile) => {
    const text = fs.readFileSync(path.join(directory, periodFile), 'utf8');
    try {
      const { blocks, rows } = parseDocument(text);
      return { periodFile, rows, entries: blocks.map((block) => ({ ...toEntry(block), periodFile })) };
    } catch (error) {
      const file = sweptName(category, periodFile);
      throw Object.assign(new Error(`${file}: ${error.message}`), { file, line: error.line });
    }
  });
}

/**
 * Every entry of one category, from its period files of either form.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @returns {object[]}  As parseEntries returns them, each with the `periodFile`
 *   that holds it. A file that does not parse throws, naming it and the line.
 */
function readPeriodEntries(root, category) {
  return readPeriodFiles(root, category).flatMap((file) => file.entries);
}

/** The bytes of `file`, none when there is no file. */
function readIfPresent(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  }
}

// Not a period file, and under the `.tmp-*` ignore rule.
const LOCK_NAME = '.tmp-lock';
const LOCK_WAIT_MS = 5000;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Run `action` holding the lock file `lock`, in a directory that must exist, so
 * no other run writes between what `action` reads and what it writes. A lock a
 * killed run left is never taken over, since two waiters could both take it:
 * after LOCK_WAIT_MS the error names it, as `name`.
 */
function withLock(lock, name, action) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (error) {
      // EPERM: Windows reports a file pending deletion this way.
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      if (Date.now() >= deadline) {
        throw new Error(`${name} is held by another /sweep run (${error.code}); delete it if none is running.`);
      }
      sleepSync(10);
    }
  }
  try {
    return action();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** withLock over the write lock of a category's Swept/. */
const withSweptLock = (root, category, action) =>
  withLock(path.join(sweptDirectory(root, category), LOCK_NAME), sweptName(category, LOCK_NAME), action);

/**
 * The bytes of a period file with `text` added to its entries and the Source
 * Manifest, naming `sources`, written again after them. The entries the file
 * holds stay as written.
 */
function withEntry(existing, text, sources) {
  const at = existing.toString('latin1').search(MANIFEST_AT);
  const head = at < 0 ? existing : existing.subarray(0, at);
  let gap = '';
  if (head.length > 0) {
    const tail = normalizeEol(head.subarray(-4).toString('latin1'));
    if (!tail.endsWith('\n\n')) gap = tail.endsWith('\n') ? '\n' : '\n\n';
  }
  const manifest = [MANIFEST_HEADING, '', ...sources.map((source) => `- ${source}`)].join('\n');
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  return Buffer.concat([head, Buffer.from(`${gap}${text && `${text}\n`}${manifest}\n`.replace(/\n/g, eol))]);
}

/**
 * Add one entry to the period file of its source, after the entries the file
 * holds, and regenerate that file's Source Manifest, the disposition listings
 * and INDEX.md. The period file is replaced whole, so a write that stops
 * part-way changes nothing, and an entry is never there without its row. An ID
 * that any period file already holds, a period file that does not parse or an
 * entry no listing can take throws and nothing is written.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {object} entry  As serializeEntry takes it; `source` is still in the category directory.
 * @param {'month'|'quarter'} period  As readPeriod returns it.
 * @returns {string}  The period file name, under the category's Swept/.
 */
function writeEntry(root, category, entry, period) {
  const stemId = entryId(category, entry.source);
  if (entry.id !== stemId && !(category === 'code-reviews' && isFindingId(String(entry.id), stemId))) {
    throw new Error(`\`${entry.id}\` is not the ID of an entry for ${entry.source}.`);
  }
  const prepared = prepareEntries(root, category, [entry], period);
  fs.mkdirSync(sweptDirectory(root, category), { recursive: true });
  withSweptLock(root, category, () => storeEntries(root, category, prepared));
  return prepared.name;
}

/**
 * The entries of one source as text, and the period file they go in. Reads
 * only, so it runs before the lock is taken: dating can run git.
 */
function prepareEntries(root, category, entries, period) {
  const text = entries.map((entry) => {
    assertDisposition(category, entry.id, entry.disposition);
    assertSupersededBy(root, entry.id, entry.disposition, entry.supersededBy);
    return serializeEntry(entry);
  }).join('\n');
  return { entries, text, name: periodFileName(sourceDate(root, category, entries[0].source), period) };
}

/**
 * Write what prepareEntries returned, in one replacement of the period file, so
 * a source never has only some of its entries. Run under the lock.
 */
function storeEntries(root, category, { entries, text, name }) {
  const files = readPeriodFiles(root, category);
  const held = files.flatMap((file) => file.entries);
  for (const { id, supersededBy } of entries) {
    const other = held.find((entry) => entry.id === id);
    if (other) throw new Error(`${id} is already in ${sweptName(category, other.periodFile)}.`);
    assertNoCycle(held, id, supersededBy);
  }
  // Built before the first write, so an entry no listing can take stops it.
  const derived = renderDerived(category, [...held, ...entries.map((entry) => ({ ...entry, periodFile: name }))]);
  const inFile = files.find((file) => file.periodFile === name)?.entries || [];
  const sources = [...new Set([...inFile, ...entries].map((entry) => entry.source))];
  const file = path.join(sweptDirectory(root, category), name);
  atomicWriteSync(file, withEntry(readIfPresent(file), text, sources));
  writeDerived(root, category, derived);
}

/**
 * Rewrite the `**Disposition:**` line of one entry where it stands, adding or
 * dropping its `**Superseded-By:**` line with it. Every other byte of its period
 * file is kept, UTF-8 or not, and the entry stays in that file.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {string} id  The entry ID.
 * @param {string} disposition  One of the category's dispositions.
 * @param {string} [supersededBy]  For `Superseded`, the later decision's file stem.
 * @returns {string}  The period file that holds the entry. Throws, writing
 *   nothing, when the line cannot be named or rewritten.
 */
function setDisposition(root, category, id, disposition, supersededBy) {
  assertDisposition(category, id, disposition);
  assertSupersededBy(root, id, disposition, supersededBy);
  // With no Swept/ there is no entry, and nowhere to lock.
  if (!fs.existsSync(sweptDirectory(root, category))) throw new Error(`No period file holds ${id}.`);
  const values = { Disposition: disposition, 'Superseded-By': isNamed(supersededBy) ? supersededBy : null };
  const check = (_entry, entries) => assertNoCycle(entries, id, supersededBy);
  return withSweptLock(root, category, () => rewriteFields(root, category, id, values, check));
}

// What a Tracking line records: the issue paying an item down, or its decline.
const STAMP = /^(?:#\d+|declined \d{4}-\d{2}-\d{2})$/;

/**
 * Stamp the `**Tracking:**` line of one entry where it stands (#4752), and
 * regenerate the listings and INDEX.md. A stamp the entry already holds is
 * written again; one that differs is refused, never overwritten.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {string} id  The entry ID.
 * @param {string} tracking  `#N` or `declined YYYY-MM-DD`.
 * @returns {string}  The period file that holds the entry.
 */
function setTracking(root, category, id, tracking) {
  if (!STAMP.test(tracking)) throw new Error(`Not a tracking stamp: \`${tracking}\`.`);
  // With no Swept/ there is no entry, and nowhere to lock.
  if (!fs.existsSync(sweptDirectory(root, category))) throw new Error(`No period file holds ${id}.`);
  const check = (entry) => {
    const held = inline(entry.tracking);
    if (held && held !== tracking) throw new Error(`${id} is already tracked: ${held}.`);
  };
  return withSweptLock(root, category, () => rewriteFields(root, category, id, { Tracking: tracking }, check));
}

// Written only when they hold something, so a rewrite may have to add their
// line: after which field's.
const ADDED_AFTER = Object.freeze({ 'Superseded-By': 'Disposition', Reason: 'Swept' });

/**
 * Replace the value of the fields named in `values`, each on the line where it
 * stands, run under the lock. An ADDED_AFTER field with no line gets one, and a
 * null value drops the line. `check` sees the entry, and all of the category, as
 * they are then and throws to refuse the rewrite. Returns the period file that
 * holds the entry.
 */
function rewriteFields(root, category, id, values, check = () => {}) {
  const entries = readPeriodEntries(root, category);
  const held = entries.filter((entry) => entry.id === id);
  if (held.length === 0) throw new Error(`No period file holds ${id}.`);
  if (held.length > 1) {
    const files = held.map((entry) => sweptName(category, entry.periodFile)).join(', ');
    throw new Error(`${id} is in more than one place: ${files}.`);
  }
  check(held[0], entries);
  const [{ periodFile }] = held;
  const file = path.join(sweptDirectory(root, category), periodFile);
  const bytes = fs.readFileSync(file);
  const { fields } = parseDocument(bytes.toString('utf8')).blocks.find((block) => block.id === id);
  // Edited as latin1, one character a byte, so what is not UTF-8 stays as it is.
  // Lines sit at the even indices, their endings kept between them.
  const parts = bytes.toString('latin1').split(/(\r\n|\r|\n)/);
  for (const [name, value] of Object.entries(values)) {
    const field = fields.find((f) => f.name === name);
    if (value === null) {
      // The line goes with its ending.
      if (field) parts.splice((field.line - 1) * 2, 2, '', '');
      continue;
    }
    const written = Buffer.from(`- **${name}:** ${value}`).toString('latin1');
    if (field) {
      const at = (field.line - 1) * 2;
      parts[at] = written;
      // A reason may run over several lines, and goes whole. Any other field is
      // left to the check below, which refuses what a hand edit wrapped.
      const wrapped = name === 'Reason' ? 2 * (field.lines.length - 1) : 0;
      parts.splice(at + 1, wrapped, ...Array(wrapped).fill(''));
      continue;
    }
    const before = fields.find((f) => f.name === ADDED_AFTER[name]);
    if (!before) throw new Error(`${id} has no ${name} line in ${sweptName(category, periodFile)}.`);
    const at = (before.line - 1) * 2;
    parts[at] += `${parts[at + 1] || '\n'}${written}`;
  }
  const rewritten = Buffer.from(parts.join(''), 'latin1');
  const after = parseEntries(rewritten.toString('utf8')).find((entry) => entry.id === id);
  const changes = {};
  for (const [name, value] of Object.entries(values)) {
    const key = KEY_OF.get(name);
    // Compared as encoded: half a surrogate pair is written as U+FFFD.
    if ((after[key] ?? null) !== (value === null ? null : Buffer.from(value).toString())) {
      throw new Error(`The ${name} of ${id} in ${sweptName(category, periodFile)} runs over more than one line, so it cannot be rewritten in place.`);
    }
    changes[key] = value;
  }
  const derived = renderDerived(category, entries.map((e) => (e.id === id ? { ...e, ...changes } : e)));
  atomicWriteSync(file, rewritten);
  writeDerived(root, category, derived);
  return periodFile;
}

/** A value as one line: a line break would end the list item it is written in. */
const inline = (value) => String(value ?? '').split(/\s*[\r\n]\s*/).filter(Boolean).join(' ');

/** One line of a view; the period file and tracking issue are named when the entry has them. */
function listing({ id, summary, periodFile, tracking }) {
  const issue = inline(tracking);
  const where = [periodFile && `period: ${periodFile}`, issue && `tracking: ${issue}`].filter(Boolean);
  return `- \`${id}\`: ${inline(summary)}${where.length > 0 ? ` (${where.join('; ')})` : ''}`;
}

const byId = (entries) => [...entries].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));

/**
 * The derived disposition listings of one category, one per disposition, built
 * from the entries alone. An entry no listing can take throws, as does a
 * repeated ID, so each entry is listed exactly once.
 *
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {object[]} entries  Every entry of the category; `periodFile` names the
 *   file that holds it, when the caller knows it.
 * @returns {Object<string, string>}  File name (`<Disposition>.md`) to content,
 *   for every disposition, so an emptied listing is overwritten too.
 */
function renderViews(category, entries) {
  const { directory, prefix, dispositions } = specOf(category);
  const seen = new Set();
  for (const { id, disposition } of entries) {
    if (!id.startsWith(`${prefix}-`)) throw new Error(`Entry ${id} is not a ${category} entry.`);
    if (seen.has(id)) throw new Error(`Entry ${id} is listed twice.`);
    assertDisposition(category, id, disposition);
    seen.add(id);
  }
  const ordered = byId(entries);
  return Object.fromEntries(dispositions.map((disposition) => {
    const lines = ordered.filter((e) => e.disposition === disposition).map(listing);
    const body = lines.length > 0 ? lines.join('\n') : 'No entries.';
    return [`${disposition}.md`, `# ${directory}: ${disposition}\n\n${body}\n`];
  }));
}

/** INDEX.md: every entry that names an issue or a decline in its `**Tracking:**`. */
function renderIndex(category, entries) {
  const lines = byId(entries).filter((entry) => inline(entry.tracking)).map((entry) =>
    `- ${inline(entry.tracking)}: \`${entry.id}\` (source: ${entry.source}; period: ${entry.periodFile}; disposition: ${entry.disposition})`);
  const body = lines.length > 0 ? lines.join('\n') : 'No entries.';
  return `# ${specOf(category).directory}: Index\n\n${body}\n`;
}

/** Every file derived from the entries of one category, name to content. */
function renderDerived(category, entries) {
  return { ...renderViews(category, entries), 'INDEX.md': renderIndex(category, entries) };
}

/** Replace the derived files under Swept/ with `derived`, as renderDerived returns it. */
function writeDerived(root, category, derived) {
  for (const [name, text] of Object.entries(derived)) {
    atomicWriteSync(path.join(sweptDirectory(root, category), name), text);
  }
}

// Consumed sources, under Swept/.
const ARCHIVE = 'Archive';

/** Where `source` goes in Swept/Archive/; throws when a file is already there, which is never overwritten. */
function archiveTarget(root, category, source) {
  const target = path.join(sweptDirectory(root, category), ARCHIVE, source);
  if (fs.existsSync(target)) {
    throw new Error(`${source} is already in ${sweptName(category, ARCHIVE)}/; it is not overwritten. `
      + `If Construction/${specOf(category).directory}/${source} is a different file, rename it there, commit it and run /sweep again; `
      + 'if it is only a copy of the archived one, remove it.');
  }
  return target;
}

/** Move one source, and that file alone, to Swept/Archive/. A move that fails throws, naming the source. */
function archiveSource(root, category, source) {
  const target = archiveTarget(root, category, source);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(path.join(root, 'Construction', specOf(category).directory, source), target);
  } catch (error) {
    throw new Error(`${source} could not be moved to ${sweptName(category, ARCHIVE)}/ (${error.message}); `
      + 'run /sweep again once the cause is gone.');
  }
}

/**
 * The entries of `files` that came from `source`, by ID: its own or, for a code
 * review, that of any of its findings. Each names `source` too, since a file
 * name can end as a finding ID does.
 */
function heldEntries(files, category, source) {
  const stem = entryId(category, source);
  return files.flatMap((file) => file.entries).filter((entry) => entry.source.trimEnd() === source
    && (entry.id === stem || (category === 'code-reviews' && isFindingId(entry.id, stem))));
}

/**
 * Give a source with an entry and no Source Manifest row its row, in the file of
 * that entry, so the archived file is not then a mismatch. No entry changes.
 */
function listSource(root, category, files, source) {
  if (files.some((file) => file.rows.includes(source))) return;
  const [{ periodFile }] = heldEntries(files, category, source);
  const holding = files.find((file) => file.periodFile === periodFile);
  holding.rows.push(source);
  const file = path.join(sweptDirectory(root, category), periodFile);
  atomicWriteSync(file, withEntry(fs.readFileSync(file), '', holding.rows));
}

/**
 * Archive a source whose entry is already written, with its Source Manifest row
 * and the derived files brought up to date first. Under `dryRun` nothing is
 * written, and what would refuse the move still throws.
 */
function finishMove(root, category, files, source, dryRun = false) {
  const derived = renderDerived(category, files.flatMap((file) => file.entries));
  if (dryRun) {
    archiveTarget(root, category, source);
    return;
  }
  listSource(root, category, files, source);
  writeDerived(root, category, derived);
  archiveSource(root, category, source);
}

/**
 * Compare the Source Manifest rows of every period file with Swept/Archive/ and
 * the category directory. A mismatch throws before anything is written: a row
 * whose source is in neither place, or an archived file with no row. A source
 * still in the directory that is listed, or whose ID a period file holds, is an
 * unfinished move, which is finished and added to `finished`, or, when the source
 * is uncommitted, left and given to `keep`. Run under the lock, except under
 * `dryRun`, which writes nothing: `finished` then holds the moves a run would
 * finish. `asked` maps a source to its committedBytes; with one of the moves
 * not in it, nothing is written.
 *
 * @returns {{sources: string[], files: object[]}|{unasked: string[]}}  The
 *   sources to ingest and the period files as readPeriodFiles returns them, or
 *   the sources git has to be asked about first.
 */
function checkArchive(root, category, asked, { finished, keep }, dryRun) {
  const files = readPeriodFiles(root, category);
  const listed = new Set(files.flatMap((file) => file.rows));
  const { sources } = listSources(root, category);
  const archived = listFiles(path.join(sweptDirectory(root, category), ARCHIVE), isSourceName) || [];
  const lost = [...listed].filter((name) => !sources.includes(name) && !archived.includes(name)).sort();
  const unlisted = archived.filter((name) => !listed.has(name));
  if (lost.length > 0 || unlisted.length > 0) {
    const problems = [
      lost.length > 0 && `listed in a Source Manifest but in neither place: ${lost.join(', ')}`,
      unlisted.length > 0 && `in Swept/${ARCHIVE}/ but in no Source Manifest: ${unlisted.join(', ')}`,
    ].filter(Boolean);
    throw new Error(`The Source Manifest and Swept/${ARCHIVE}/ of ${specOf(category).directory} disagree; ${problems.join('; ')}.`);
  }
  const unfinished = sources.filter((name) => listed.has(name) || heldEntries(files, category, name).length > 0);
  const unasked = unfinished.filter((name) => !asked.has(name));
  if (unasked.length > 0) return { unasked };
  for (const source of unfinished) {
    if (isAsCommitted(root, category, source, asked.get(source))) {
      finishMove(root, category, files, source, dryRun);
      finished.push(source);
    } else {
      // A taken name halts the category, whatever git says of the source.
      archiveTarget(root, category, source);
      keep(source);
    }
  }
  return { sources: sources.filter((name) => !unfinished.includes(name)), files };
}

/**
 * The archive check, then the one listing of the sources a run takes, so a
 * source added later waits for the next run.
 */
function openCategory(root, category, moves, dryRun = false) {
  // With no Swept/ there is nothing to check, and nowhere to lock.
  if (!fs.existsSync(sweptDirectory(root, category))) return { sources: listSources(root, category).sources, files: [] };
  // Git is asked about the moves between two holds of the lock, never under one.
  const asked = new Map();
  const check = () => checkArchive(root, category, asked, moves, dryRun);
  for (;;) {
    // A dry run takes no lock, which is itself a file written.
    const found = dryRun ? check() : withSweptLock(root, category, check);
    if (!found.unasked) return found;
    for (const source of found.unasked) asked.set(source, committedBytes(root, category, source));
  }
}

// What a judgment may give for an entry; the helper sets its ID, source and date.
const JUDGED_FIELDS = Object.freeze([
  'summary', 'disposition', 'supersededBy', 'origin', 'tracking', 'reason', 'extra', 'finding',
]);

const isExtraText = (field) => isMap(field) && Object.keys(field).length === 2
  && typeof field.name === 'string' && typeof field.value === 'string';

/**
 * The reason to record for a source that lacks the first section of its
 * template; null when it has it, or its category is not checked for one.
 */
function missingSection(root, category, source) {
  const { directory, section } = specOf(category);
  if (!section) return null;
  // No bytes for a source that has gone, which then gets no entry anyway.
  const text = readIfPresent(path.join(root, 'Construction', directory, source)).toString('utf8');
  const lines = normalizeEol(text).replace(/^\uFEFF/, '').split('\n');
  // A heading quoted in a code block is not the source's own.
  const fenced = fencedLines(lines);
  const found = lines.some((line, i) => !fenced[i] && line.trimEnd() === `## ${section}`);
  return found ? null : `No \`## ${section}\` heading`;
}

/**
 * The entries of one source from what was judged for it: one object, or a list
 * of them, each with its `finding` number, for a code review. A field the
 * entry would drop or garble is refused, as is an empty list. With `missing`,
 * as missingSection returns it, the entry carries that reason before its own,
 * and one given no disposition stays live.
 */
function judgedEntries(category, source, judged, swept, missing) {
  const list = Array.isArray(judged) ? judged : [judged];
  if (list.length === 0) throw new Error('A source needs at least one entry.');
  return list.map((item) => {
    if (!isMap(item)) throw new Error(`\`${JSON.stringify(item)}\` is not an entry.`);
    const unknown = Object.keys(item).filter((key) => !JUDGED_FIELDS.includes(key));
    if (unknown.length > 0) throw new Error(`An entry takes no field \`${unknown.join('`, `')}\`.`);
    if (item.extra !== undefined && !(Array.isArray(item.extra) && item.extra.every(isExtraText))) {
      throw new Error(`\`extra\` is a list of { name, value } texts, not \`${JSON.stringify(item.extra)}\`.`);
    }
    for (const key of ['origin', 'tracking', 'reason']) {
      if (typeof item[key] === 'object' && item[key] !== null) {
        throw new Error(`\`${key}\` is text, not \`${JSON.stringify(item[key])}\`.`);
      }
    }
    const { finding, ...fields } = item;
    const entry = { ...fields, id: entryId(category, source, finding), source, swept };
    if (!missing) return entry;
    // The first disposition of a category is its live one.
    const disposition = item.disposition || specOf(category).dispositions[0];
    return { ...entry, disposition, reason: [missing, item.reason].filter(Boolean).join('; ') };
  });
}

/**
 * Write the entries of one source and then archive it, under one lock, so
 * another run never sees one without the other.
 *
 * @returns {'ingested'|'archived'|'left'|'uncommitted'}  `archived` when a row
 *   or an entry has named the source since the run was opened, so it gets no
 *   second entry. Nothing is written for one `left`, no longer in its
 *   directory, or `uncommitted`.
 */
function ingestSource(root, category, source, entries, period) {
  const prepared = prepareEntries(root, category, entries, period);
  // Asked again here: judging takes time, and the source can change during it.
  const committed = committedBytes(root, category, source);
  fs.mkdirSync(sweptDirectory(root, category), { recursive: true });
  return withSweptLock(root, category, () => {
    if (!listSources(root, category).sources.includes(source)) return 'left';
    // Nor one changed since git answered, such as while the lock was waited for.
    if (!isAsCommitted(root, category, source, committed)) return 'uncommitted';
    const files = readPeriodFiles(root, category);
    if (files.some((file) => file.rows.includes(source)) || heldEntries(files, category, source).length > 0) {
      finishMove(root, category, files, source);
      return 'archived';
    }
    // A name the archive holds refuses the entry too, so the source stays unswept.
    archiveTarget(root, category, source);
    storeEntries(root, category, prepared);
    archiveSource(root, category, source);
    return 'ingested';
  });
}

/** Today by the local calendar, as `YYYY-MM-DD`. */
function today() {
  const now = new Date();
  const two = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/**
 * Ingest the unswept sources of one category, one at a time: its entries are
 * written, the derived files regenerated and that file archived before the next
 * is taken. Nothing is enumerated until the archive check has passed. An
 * uncommitted source is left, and `warning` names it.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {object} options
 * @param {'month'|'quarter'} options.period  As readPeriod returns it.
 * @param {(source: string) => (object|object[]|undefined)} options.judge  What
 *   was judged for a source, as judgedEntries takes it; undefined leaves the
 *   source where it is.
 * @param {string} [options.swept]  The run's date, `YYYY-MM-DD`.
 * @returns {{category: string, halted: boolean, archived: string[], ingested: string[], left: string[], error?: string,
 *   warning?: string}}
 *   Does not throw: a failure halts the category, and `error` says why.
 */
function ingestCategory(root, category, { period, judge, swept = today() }) {
  const result = { category, halted: false, archived: [], ingested: [], left: [] };
  const kept = [];
  const keep = (source) => {
    kept.push(source);
    result.left.push(source);
  };
  const report = (more) => ({ ...result, ...more, ...(kept.length > 0 && { warning: uncommittedWarning(kept) }) });
  let at = '';
  try {
    for (const source of openCategory(root, category, { finished: result.archived, keep }).sources) {
      at = `${source}: `;
      if (isUncommitted(root, category, source)) {
        keep(source);
        continue;
      }
      const judged = judge(source);
      const outcome = judged === undefined
        ? 'left'
        : ingestSource(root, category, source,
          judgedEntries(category, source, judged, swept, missingSection(root, category, source)), period);
      if (outcome === 'uncommitted') keep(source);
      else result[outcome].push(source);
    }
  } catch (error) {
    return report({ halted: true, error: `${at}${error.message}` });
  }
  return report();
}

/**
 * ingestCategory over several categories, as `--all` runs it: one that halts is
 * reported in its result and the others still run.
 *
 * @param {string} root  The project root.
 * @param {string[]} categories  CATEGORY_SPECS keys.
 * @param {object} options  As ingestCategory takes them, with
 *   `judge(category, source)`.
 * @returns {object[]}  One ingestCategory result each, in the order given.
 */
function ingestCategories(root, categories, { judge, ...options }) {
  return categories.map((category) => ingestCategory(root, category, { ...options, judge: (source) => judge(category, source) }));
}

// Artifacts a run takes from one category when no count is given.
const DEFAULT_COUNT = 10;

// Oldest `**Swept:**` first; byId has ordered equal dates, and the sort is stable.
const oldestFirst = (entries) => byId(entries).sort((a, b) => (a.swept < b.swept ? -1 : Number(a.swept > b.swept)));

/**
 * What one run does in a category, after its archive check and unfinished
 * moves: one budget, taken by the unswept sources first, with live entries
 * filling what is left.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {object} [options]
 * @param {number|'all'} [options.count]  The budget; `all` removes the cap.
 * @param {boolean} [options.dryRun]  Plan only: nothing is written or moved, and
 *   `archived` names the moves a run would finish.
 * @returns {{category: string, halted: boolean, sources: string[], archived: string[], rejudge: object[],
 *   ingestRemainder?: number, rejudgeRemainder?: number, nothingToSweep?: boolean, error?: string, warning?: string}}
 *   `sources` to ingest and `rejudge`, the live entries to judge again; the
 *   remainders count the unswept sources and live entries left for later runs.
 *   `nothingToSweep` says the category has no unswept source and no live entry,
 *   and that no move was left to finish. `warning` names the uncommitted files
 *   passed over, which `sources` leaves out. Does not throw: a failure halts the category, `error` says
 *   why and neither remainder is given.
 */
function planCategory(root, category, { count = DEFAULT_COUNT, dryRun = false } = {}) {
  const archived = [];
  const kept = [];
  try {
    const moves = { finished: archived, keep: (source) => kept.push(source) };
    const { sources, files } = openCategory(root, category, moves, dryRun);
    const live = oldestFirst(files.flatMap((file) => file.entries).filter((entry) => LIVE.includes(entry.disposition)));
    const budget = count === 'all' ? Infinity : count;
    // An uncommitted source takes no budget: ingest would leave it run after run.
    const ingest = [];
    for (const source of sources) {
      if (ingest.length >= budget) break;
      (isUncommitted(root, category, source) ? kept : ingest).push(source);
    }
    const rejudge = live.slice(0, budget - ingest.length);
    return {
      category, halted: false, sources: ingest, archived, rejudge,
      ingestRemainder: sources.length - ingest.length, rejudgeRemainder: live.length - rejudge.length,
      nothingToSweep: sources.length + live.length + archived.length + kept.length === 0,
      ...(kept.length > 0 && { warning: uncommittedWarning(kept) }),
    };
  } catch (error) {
    return {
      category, halted: true, sources: [], archived, rejudge: [], error: error.message,
      ...(kept.length > 0 && { warning: uncommittedWarning(kept) }),
    };
  }
}

function assertLive({ id, disposition }) {
  if (!LIVE.includes(disposition)) throw new Error(`${id} is ${disposition}; a terminal entry is never re-judged.`);
}

// What a re-judgment may give for an entry beside its disposition alone.
const REJUDGED_FIELDS = Object.freeze(['disposition', 'supersededBy', 'reason']);

/** One judgment as a map: a disposition given alone, or the REJUDGED_FIELDS of one. */
function rejudgment(given) {
  if (!isMap(given)) return { disposition: given };
  const unknown = Object.keys(given).filter((key) => !REJUDGED_FIELDS.includes(key));
  if (unknown.length > 0) throw new Error(`A re-judgment takes no field \`${unknown.join('`, `')}\`.`);
  return given;
}

/**
 * Judge live entries again: each gets its disposition and the date of the run
 * as its `**Swept:**`, also when the disposition does not change.
 *
 * @param {string} root  The project root.
 * @param {string} category  A CATEGORY_SPECS key.
 * @param {Object<string, string|object>} judgments  Entry ID to disposition, or
 *   to `{ disposition, supersededBy?, reason? }`. A `reason` replaces the one the
 *   entry holds; with none, that one stays.
 * @param {string} [swept]  The run's date, `YYYY-MM-DD`.
 * @param {(id: string, judgment: object) => (object|null)} [settle]  The judgment
 *   to apply in place of the one given, for a category whose dispositions are
 *   looked up; null leaves the entry as it is.
 * @returns {{category: string, halted: boolean, rejudged: string[], error?: string}}
 *   Does not throw: a failure halts the category, and `error` says why.
 */
function rejudgeCategory(root, category, judgments, swept = today(), settle = (_id, judgment) => judgment) {
  const result = { category, halted: false, rejudged: [] };
  let at = '';
  try {
    for (const [id, given] of Object.entries(judgments)) {
      at = `${id}: `;
      const judgment = settle(id, rejudgment(given));
      if (!judgment) continue;
      const { disposition, supersededBy } = judgment;
      const reason = judgment.reason ?? '';
      if (typeof reason !== 'string') throw new Error(`\`reason\` is text, not \`${JSON.stringify(reason)}\`.`);
      assertDisposition(category, id, disposition);
      assertSupersededBy(root, id, disposition, supersededBy);
      if (!fs.existsSync(sweptDirectory(root, category))) throw new Error(`No period file holds ${id}.`);
      const values = {
        Disposition: disposition,
        Swept: swept,
        ...(isNamed(supersededBy) && { 'Superseded-By': supersededBy }),
        ...(inline(reason) && { Reason: inline(reason) }),
      };
      const check = (entry, entries) => {
        assertLive(entry);
        assertNoCycle(entries, id, supersededBy);
      };
      withSweptLock(root, category, () => rewriteFields(root, category, id, values, check));
      result.rejudged.push(id);
    }
  } catch (error) {
    return { ...result, halted: true, error: `${at}${error.message}` };
  }
  return result;
}

/** A judged file: one object per category, holding what `of` names. */
function readJudged(file, of) {
  const judged = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isMap(judged) || !Object.values(judged).every(isMap)) {
    throw new Error(`${file} does not hold { "<category>": { ${of} } }.`);
  }
  return judged;
}

/** Where the test plan `source` is, unswept or consumed; null when neither place holds it. */
function planFile(root, source) {
  const places = [
    path.join(root, 'Construction', specOf('test-plans').directory),
    path.join(sweptDirectory(root, 'test-plans'), ARCHIVE),
  ];
  // The names listed, so no path passes.
  const place = places.find((directory) => (listFiles(directory, isSourceName) || []).includes(source));
  return place ? path.join(place, source) : null;
}

/** The looked-up disposition of each of `sources` that is a test plan here, by source name. */
function lookupPlans(root, sources, runners) {
  const plans = sources.flatMap((source) => {
    const file = planFile(root, source);
    if (!file) return [];
    try {
      return [{ source, text: fs.readFileSync(file, 'utf8') }];
    } catch (error) {
      // Moved by another run since it was listed: left, as any other source is.
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  });
  return new Map(lookupTestPlans(plans, { ...runners, root }).map((found) => [found.source, found]));
}

const NO_REFERENCE = 'It has no usable issue reference: give its `disposition` and the `reason` for it.';

/** `lookup`: what each of the test plans named gets, for judging. */
function lookupRun(root, sources, runners) {
  const found = lookupPlans(root, sources, runners);
  const missing = sources.filter((source) => !found.has(source));
  if (missing.length > 0) {
    throw new Error(`No test plan in Construction/Test-Plans/ or its Swept/Archive/: ${missing.join(', ')}.`);
  }
  return { plans: [...found.values()] };
}

/**
 * What was judged for a test plan: the looked-up disposition in place of its own,
 * or, with no usable reference, a disposition and the reason for it. Undefined,
 * which leaves the source where it is, for one not judged or gone since.
 */
function judgedPlan(given, found) {
  if (!found || found.notJudged) return undefined;
  if (!isMap(given)) throw new Error('A test plan is judged as one object.');
  if (found.disposition) return { ...given, disposition: found.disposition };
  if (found.judge && !(given.disposition && given.reason)) throw new Error(NO_REFERENCE);
  return given;
}

/**
 * The settling of a test-plan re-judgment, as rejudgeCategory takes it, and the
 * entries it left as they are, each with why.
 */
function planSettler(root, ids, runners) {
  const notJudged = [];
  let entries;
  let looked;
  const settle = (id, judgment) => {
    if (!looked) {
      entries = new Map(readPeriodEntries(root, 'test-plans').map((entry) => [entry.id, entry]));
      looked = lookupPlans(root, ids.flatMap((key) => entries.get(key)?.source ?? []), runners);
    }
    const entry = entries.get(id);
    // With no entry, the rewrite refuses the ID.
    if (!entry) return judgment;
    const found = looked.get(entry.source);
    if (!found || found.notJudged) {
      const reason = found?.notJudged ?? 'Its source is in neither Test-Plans/ nor Swept/Archive/.';
      notJudged.push({ id, reason });
      return null;
    }
    if (found.disposition) return { ...judgment, disposition: found.disposition };
    // The reason the entry holds stands for as long as its disposition does.
    if (!judgment.reason && !(entry.reason && entry.disposition === judgment.disposition)) throw new Error(NO_REFERENCE);
    return judgment;
  };
  return { settle, notJudged };
}

/**
 * `rejudge`: the categories and entries a judged file names,
 * `{ "<category>": { "<entry ID>": "<disposition>" or a rejudgment map } }`.
 */
function rejudgeRun(root, file, runners) {
  const judged = readJudged(file, '"<entry ID>": "<disposition>"');
  const categories = Object.entries(judged).map(([category, judgments]) => {
    if (category !== 'test-plans') return rejudgeCategory(root, category, judgments);
    const { settle, notJudged } = planSettler(root, Object.keys(judgments), runners);
    const result = rejudgeCategory(root, category, judgments, undefined, settle);
    return notJudged.length > 0 ? { ...result, notJudged } : result;
  });
  return { categories };
}

/** What `open` was given; the options are checked as /sweep checks them. */
function openArgs(args) {
  const categories = [];
  const options = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--count') {
      options.push(args[i]);
      // A flag is never the value: it is read as the next option.
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) options.push(args[++i]);
    } else if (args[i] === '--dry-run') options.push(args[i]);
    // Read as a category name, a mistyped --dry-run would leave the others to run.
    else if (args[i].startsWith('--')) throw new Error(`\`open\` takes no option \`${args[i]}\`.`);
    else categories.push(args[i]);
  }
  const { ok, count, dryRun, errors } = parseSweepArgs(['--all', ...options]);
  if (!ok) throw new Error(errors.join(' '));
  return { categories, count: count ?? DEFAULT_COUNT, dryRun };
}

/** The findings of one unswept Code-Reviews source, as its parser reads them. */
function readFindings(root, source) {
  const file = path.join(root, 'Construction', specOf('code-reviews').directory, source);
  return parseReportFindings(source, fs.readFileSync(file, 'utf8'));
}

// What a judgment may give for one code-review finding; the rest is read from its source.
const FINDING_FIELDS = Object.freeze(['finding', 'disposition', 'summary', 'reason']);

/**
 * The entries to write for a Code-Reviews source: each finding read from it,
 * with what was judged for it. Every finding is listed once; one given no
 * disposition keeps the one read, or stays live.
 */
function judgedFindings(root, source, judged) {
  if (!Array.isArray(judged)) throw new Error('A code review is judged as a list, one object per finding.');
  const read = readFindings(root, source);
  const given = new Map();
  for (const item of judged) {
    if (!isMap(item)) throw new Error(`\`${JSON.stringify(item)}\` is not an entry.`);
    const unknown = Object.keys(item).filter((key) => !FINDING_FIELDS.includes(key));
    if (unknown.length > 0) throw new Error(`A judged finding takes no field \`${unknown.join('`, `')}\`.`);
    if (item.reason !== undefined && typeof item.reason !== 'string') {
      throw new Error(`\`reason\` is text, not \`${JSON.stringify(item.reason)}\`.`);
    }
    if (!read.some((entry) => entry.finding === item.finding)) throw new Error(`The source has no finding ${item.finding}.`);
    if (given.has(item.finding)) throw new Error(`The finding ${item.finding} is judged twice.`);
    given.set(item.finding, item);
  }
  const missing = read.filter((entry) => !given.has(entry.finding)).map((entry) => entry.finding);
  if (missing.length > 0) throw new Error(`The judged list leaves out finding ${missing.join(', ')}.`);
  return read.map((entry) => {
    const { disposition, summary, reason } = given.get(entry.finding);
    const reasons = [entry.reason, reason].filter(Boolean).join('; ');
    return {
      ...entry,
      // The first disposition of a category is its live one.
      disposition: disposition || entry.disposition || specOf('code-reviews').dispositions[0],
      ...(summary && { summary }),
      ...(reasons && { reason: reasons }),
    };
  });
}

/** `findings`: what an unswept Code-Reviews source holds, for judging. */
function findingsRun(root, source) {
  if (!listSources(root, 'code-reviews').sources.includes(source)) {
    throw new Error(`\`${source}\` is no unswept source in Construction/Code-Reviews/.`);
  }
  return { source, findings: readFindings(root, source) };
}

/**
 * `ingest`: the categories and sources a judged file names,
 * `{ "<category>": { "<source>": entry or list of entries } }`. A code review's
 * list is judged finding by finding, over what `findings` reads. A name that no
 * run took is reported as `unmatched`.
 */
function ingestRun(root, file, runners) {
  const judged = readJudged(file, '"<source>": entry');
  const { period, warning } = readPeriod(root);
  // One lookup for all the test plans the file names, made when the first is taken.
  let looked;
  const results = ingestCategories(root, Object.keys(judged), {
    period,
    judge: (category, source) => {
      if (!Object.hasOwn(judged[category], source)) return undefined;
      const given = judged[category][source];
      if (category === 'test-plans') {
        looked ??= lookupPlans(root, Object.keys(judged[category]), runners);
        return judgedPlan(given, looked.get(source));
      }
      if (category !== 'code-reviews') return given;
      try {
        return judgedFindings(root, source, given);
      } catch (error) {
        // Moved by another run since this one listed it: left, as any other source is.
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
  });
  const categories = results.map((result) => {
    const notJudged = result.category === 'test-plans'
      ? result.left.flatMap((source) => {
        const reason = looked?.get(source)?.notJudged;
        return reason ? [{ source, reason }] : [];
      })
      : [];
    const reported = notJudged.length > 0 ? { ...result, notJudged } : result;
    // A halted category did not reach every source, so no name can be called unmatched.
    if (result.halted) return reported;
    const taken = new Set([...result.ingested, ...result.archived, ...result.left]);
    return { ...reported, unmatched: Object.keys(judged[result.category]).filter((name) => !taken.has(name)) };
  });
  return { categories, ...(warning && { warning }) };
}

/** The result of one command line, which `ok: false` fails. */
function runCli([command, ...args], root, runners = {}) {
  try {
    if (command === 'findings' && args.length === 1) return { ok: true, ...findingsRun(root, args[0]) };
    if (command === 'lookup' && args.length > 0) return { ok: true, ...lookupRun(root, args, runners) };
    let result;
    const open = command === 'open' ? openArgs(args) : null;
    if (open && open.categories.length > 0) {
      result = { categories: open.categories.map((category) => planCategory(root, category, open)) };
    } else if (command === 'ingest' && args.length === 1) result = ingestRun(root, path.resolve(root, args[0]), runners);
    else if (command === 'rejudge' && args.length === 1) result = rejudgeRun(root, path.resolve(root, args[0]), runners);
    else {
      throw new Error('Usage: construction-sweep.js open [--count <N|all>] [--dry-run] <category>... '
        + '| findings <source> | lookup <source>... | ingest <judged.json> | rejudge <rejudged.json>');
    }
    return { ok: result.categories.every((c) => !c.halted && !c.unmatched?.length), ...result };
  } catch (error) {
    return { ok: false, errors: [error.message] };
  }
}

if (require.main === module) {
  const result = runCli(process.argv.slice(2), process.cwd());
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

module.exports = {
  CATEGORY_SPECS, listSources, entryId, serializeEntry, parseEntries, renderViews,
  resolvePeriod, readPeriod, periodFileName, sourceDate, readPeriodEntries, writeEntry, setDisposition,
  ingestCategory, ingestCategories, planCategory, rejudgeCategory, runCli,
  DEFAULT_COUNT, withLock, setTracking, today,
};
