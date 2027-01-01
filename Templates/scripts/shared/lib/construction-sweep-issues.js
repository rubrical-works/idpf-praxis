// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description `/sweep --create-issues` (#4752): the live Tech-Debt and
 *   Code-Reviews entries with no tracking issue, shown as one preview, and the
 *   approved rows filed through the file-issue.js queue and duplicate check.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * Usage, from the project root:
 *   node .claude/scripts/shared/lib/construction-sweep-issues.js preview [--count <N|all>] [--dry-run] <category>
 *   node .claude/scripts/shared/lib/construction-sweep-issues.js queue <approved.json>
 *   node .claude/scripts/shared/lib/construction-sweep-issues.js file <batch> [<duplicates.json>]
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseSweepArgs } = require('./construction-sweep-args.js');
const {
  CATEGORY_SPECS, DEFAULT_COUNT, readPeriodEntries, withLock, setTracking, today,
} = require('./construction-sweep.js');
const { loadRubric, readPriorityScale } = require('./priority-scale.js');
const { checkDuplicates } = require('./issue-duplicates.js');
const { atomicWriteSync } = require('./shell-safe.js');

// The filing queue, outside the four category directories, so no run reads it as a source.
const MANIFEST = '.sweep-manifest.json';
// Shared by every run on purpose, and shaped like the sweep's own `.tmp-lock`.
const MANIFEST_LOCK = '.tmp-sweep-manifest-lock';
// A proposed title; GitHub takes 256 characters, the type prefix included.
const TITLE_LENGTH = 120;
// The queue states that say an issue holds the row, so it is never filed again.
const ON_BOARD = Object.freeze(['filed', 'duplicate', 'updated']);
// What a row of the approval may give; its priority is never given.
const ROW_FIELDS = Object.freeze(['id', 'type', 'title', 'class', 'acceptanceCriteria', 'gatesApplied']);

/** A value as one line. */
const inline = (value) => String(value ?? '').split(/\s*[\r\n]\s*/).filter(Boolean).join(' ').trim();

/** The one-line value of a field the period file holds beside the standard ones, or empty. */
const extraOf = (entry, name) => inline((entry.extra ?? []).find((field) => field.name === name)?.value);

/** A class id as a source may write it, without code marks. */
const classOf = (entry) => extraOf(entry, 'Class').replace(/`/g, '').trim();

/** `summary` as a title, cut at a word when it is too long. */
function titleOf(summary) {
  const line = inline(summary);
  if (line.length <= TITLE_LENGTH) return line;
  const head = line.slice(0, TITLE_LENGTH - 2);
  const space = head.lastIndexOf(' ');
  return `${head.slice(0, space > 0 ? space : TITLE_LENGTH - 3).trimEnd()}...`;
}

const byId = (a, b) => a.id.localeCompare(b.id, 'en', { numeric: true });

const rubricClass = (rubric, id) => rubric.classes.find((cls) => cls.id === id);

/**
 * The type and priority proposed for an entry with the recorded class
 * `recorded`, or none. A null type is the user's to set.
 */
function proposalOf(rubric, recorded) {
  if (!recorded) return { type: 'enhancement', priority: rubric.settings.enhancementDefault };
  const cls = rubricClass(rubric, recorded);
  if (!cls) return { type: null, priority: rubric.fallback.priority, classUnknown: true };
  return { type: cls.issueType ?? null, priority: cls.priority };
}

/**
 * The priority of an approved row: its class's in the rubric, the recorded one
 * or else the one judged for it, and with neither the rubric's fallback or, for
 * an enhancement with no class at all, its enhancement default.
 */
function priorityOf(rubric, type, recorded, given) {
  if (given !== undefined) {
    if (!rubricClass(rubric, given)) throw new Error(`no rubric class \`${given}\``);
    if (rubricClass(rubric, recorded)) throw new Error(`its entry records its class, \`${recorded}\``);
  }
  const cls = rubricClass(rubric, recorded) ?? rubricClass(rubric, given);
  if (cls) return cls.priority;
  return recorded || type === 'bug' ? rubric.fallback.priority : rubric.settings.enhancementDefault;
}

/** What makes two entries one finding logged twice; null when one of the three is missing. */
function repeatKey(entry) {
  const origin = inline(entry.origin);
  const criterion = extraOf(entry, 'Criterion').toLowerCase();
  const file = extraOf(entry, 'File').replace(/`/g, '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  return origin && criterion && file ? JSON.stringify([origin, criterion, file]) : null;
}

const isCandidate = (entry) => entry.disposition === 'Active' && !inline(entry.tracking);
// A decline names no issue, so a declined entry is not a tracked one.
const isTracked = (entry) => /#\d/.test(entry.tracking);

/** For each repeat key, the candidates and tracked entries that have it. */
function repeatGroups(entries) {
  const groups = new Map();
  for (const entry of entries.filter((e) => isCandidate(e) || isTracked(e)).sort(byId)) {
    const key = repeatKey(entry);
    if (key) groups.set(key, [...(groups.get(key) ?? []), entry.id]);
  }
  return groups;
}

/** The live entries with no tracking issue and no decline, in ID order. */
function candidatesOf(entries, rubric) {
  const groups = repeatGroups(entries);
  return entries
    .filter(isCandidate)
    .sort(byId)
    .map((entry) => ({
      id: entry.id,
      ...proposalOf(rubric, classOf(entry)),
      title: titleOf(entry.summary),
      summary: inline(entry.summary),
      source: entry.source,
      periodFile: entry.periodFile,
      origin: inline(entry.origin),
      criterion: extraOf(entry, 'Criterion'),
      file: extraOf(entry, 'File'),
      lines: extraOf(entry, 'Lines'),
      severity: extraOf(entry, 'Severity'),
      class: classOf(entry),
      reason: inline(entry.reason),
      repeatOf: (groups.get(repeatKey(entry)) ?? []).filter((id) => id !== entry.id),
    }));
}

/** A Markdown code span: a backtick run closes on the next run of its own length. */
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

/**
 * A value as one table cell: `\` is escaped before `|`, or `\|` would end the
 * cell (#4801). In a code span a backslash shows as written, so only a run
 * before a pipe is escaped there; that run shows longer than written, which
 * keeps the row whole. Not scope-drift-check.js `escapeTableCell`: it ships
 * only with the GitHub workflow, and the preview runs without it.
 */
function cell(value) {
  const text = inline(value);
  const spans = [...text.matchAll(CODE_SPAN)].map((m) => [m.index, m.index + m[0].length]);
  const shownAsWritten = (at) => spans.some(([from, to]) => at > from && at < to)
    && !/^\\+\|/.test(text.slice(at));
  return text.replace(/\\/g, (bs, at) => (shownAsWritten(at) ? bs : '\\\\')).replace(/\|/g, '\\|');
}

/** What the preview says about a candidate beside its type, priority and title. */
function notesOf({ repeatOf, classUnknown, class: recorded, reason }) {
  return [
    repeatOf.length > 0 && `possible repeat of ${repeatOf.map((id) => `\`${id}\``).join(', ')}`,
    classUnknown && `class ${recorded} is not in the priority rubric`,
    reason,
  ].filter(Boolean).join('; ');
}

/** The preview table, one row per candidate. */
function renderPreview(candidates) {
  if (candidates.length === 0) return 'No candidates.';
  const rows = candidates.map((c) =>
    `| \`${c.id}\` | ${c.type ?? '(choose)'} | ${c.priority ?? ''} | ${cell(c.title)} | ${cell(notesOf(c))} |`);
  return ['| Entry | Type | Priority | Title | Notes |', '|---|---|---|---|---|', ...rows].join('\n');
}

/** What `preview` was given, checked as `/sweep --create-issues` checks it. */
function previewArgs(args) {
  const argv = args.map((arg, i) => (arg.startsWith('--') || args[i - 1] === '--count' ? arg : `--${arg}`));
  const parsed = parseSweepArgs(['--create-issues', ...argv]);
  if (parsed.help) throw new Error('`preview` takes no --help.');
  if (!parsed.ok) throw new Error(parsed.errors.join(' '));
  return { category: parsed.categories[0], count: parsed.count ?? DEFAULT_COUNT, dryRun: parsed.dryRun };
}

/** file-issue.js, which loads only where the GitHub workflow is installed. */
function loadFiler() {
  try {
    return require('../file-issue.js');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error('Filing goes through file-issue.js, which needs the GitHub workflow '
      + `(framework-config.json \`enableGitHubWorkflow\`): ${error.message.split('\n')[0]}`);
  }
}

/** Why nothing could be filed here, or undefined. */
function filingProblem() {
  try {
    loadFiler();
    return undefined;
  } catch (error) {
    return error.message;
  }
}

const readJson = (root, file) => JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));

/** The filing queue, or null when no run has made one. One that does not parse throws. */
function readManifest(root) {
  try {
    return readJson(root, MANIFEST);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`${MANIFEST}: ${error.message}`);
  }
}

const writeManifest = (root, manifest) =>
  atomicWriteSync(path.join(root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);

const withManifestLock = (root, action) => withLock(path.join(root, MANIFEST_LOCK), MANIFEST_LOCK, action);

/** An Error that carries every problem found, so one run names them all. */
const problemsError = (errors) => Object.assign(new Error(errors.join(' ')), { errors });

/** The description of the issue filed for a candidate: what it is and where it is recorded. */
function descriptionOf(category, candidate) {
  const swept = `Construction/${CATEGORY_SPECS[category].directory}/Swept`;
  const details = [
    ['File', candidate.file],
    ['Lines', candidate.lines],
    ['Criterion', candidate.criterion],
    ['Severity', candidate.severity],
    ['Origin', candidate.origin],
    ['Recorded note', candidate.reason],
  ].filter(([, value]) => value).map(([name, value]) => `- **${name}:** ${value}`);
  return [
    candidate.summary,
    `Recorded as \`${candidate.id}\` in \`${swept}/${candidate.periodFile}\`, from \`${swept}/Archive/${candidate.source}\`.`,
    details.join('\n'),
  ].filter(Boolean).join('\n\n');
}

/** The file-issue.js entry of one approved row; throws saying what is wrong with it. */
function entryFor({ category, batch, rubric, filer, board }, candidate, row) {
  const unknown = Object.keys(row).filter((key) => !ROW_FIELDS.includes(key));
  if (unknown.length > 0) throw new Error(`a row takes no field \`${unknown.join('`, `')}\``);
  const type = row.type ?? candidate.type;
  if (!type) throw new Error('it needs a type, bug or enhancement: none is proposed');
  const missing = filer.JUDGED_GATES.filter((gate) => !(Array.isArray(row.gatesApplied) && row.gatesApplied.includes(gate)));
  if (missing.length > 0) throw new Error(`gatesApplied must name both judged gates; ${missing.join(', ')} is missing`);
  const criteria = row.acceptanceCriteria ?? [`The item recorded as \`${candidate.id}\` is resolved: ${candidate.summary}`];
  if (!Array.isArray(criteria) || criteria.length === 0 || !criteria.every((c) => typeof c === 'string' && c.trim())) {
    throw new Error('acceptanceCriteria is a list of criteria, or left out');
  }
  const summary = candidate.summary;
  const fields = { description: descriptionOf(category, candidate), acceptanceCriteria: criteria };
  const entry = {
    type,
    title: row.title ?? candidate.title,
    priority: priorityOf(rubric, type, candidate.class, row.class),
    gatesApplied: row.gatesApplied,
    fields: type === 'bug'
      ? { ...fields, actualBehavior: summary }
      : { ...fields, motivation: 'Recorded as outstanding, and filed by `/sweep --create-issues`.' },
    // What the duplicate check matches on.
    source: {
      file: candidate.file, lines: candidate.lines, severity: candidate.severity,
      category: candidate.criterion, class: candidate.class,
    },
    sweep: { category, id: candidate.id, batch },
  };
  const problem = filer.validateEntry(entry, board);
  if (problem) throw new Error(problem);
  return entry;
}

/** The approval file: `{ category, rows: [{ id, ... }], dropped: [id] }`. */
function readApproval(root, file) {
  const approval = readJson(root, file);
  const { category, rows, dropped = [] } = approval ?? {};
  if (!Array.isArray(rows) || !rows.every((row) => typeof row?.id === 'string')
    || !Array.isArray(dropped) || !dropped.every((id) => typeof id === 'string')) {
    throw new Error(`${file} does not hold { "category": "...", "rows": [{ "id": "..." }], "dropped": ["..."] }.`);
  }
  // The name itself, never a flag: the lookups after this take it as written.
  if (!Object.hasOwn(CATEGORY_SPECS, category)) throw new Error(`${file}: \`${category}\` is no category.`);
  previewArgs([category]);
  const ids = [...rows.map((row) => row.id), ...dropped];
  const twice = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (twice.length > 0) throw new Error(`${twice.join(', ')} is given twice in ${file}.`);
  return { category, rows, dropped };
}

/** Stamp each `{ category, id, tracking }`; one that cannot be is named, and the others are still stamped. */
function stampAll(root, stamps) {
  const stamped = [];
  const errors = [];
  for (const { category, id, tracking } of stamps) {
    try {
      setTracking(root, category, id, tracking);
      stamped.push({ id, tracking });
    } catch (error) {
      errors.push(`${id}: not stamped ${tracking}: ${error.message}`);
    }
  }
  return { stamped, errors };
}

/**
 * What the queue records as on the board: `ids`, every such entry; `stamps`,
 * those whose entry says nothing yet; `unnumbered`, those filed with no number
 * printed, which only a person can stamp.
 */
function recordOf(root, manifest) {
  const entries = new Map();
  const held = (category, id) => {
    if (!entries.has(category)) entries.set(category, new Map(readPeriodEntries(root, category).map((e) => [e.id, e])));
    return entries.get(category).get(id);
  };
  const ids = new Set();
  const stamps = [];
  const unnumbered = [];
  for (const item of manifest?.filingQueue ?? []) {
    if (!ON_BOARD.includes(item.status) || !item.entry?.sweep) continue;
    const { category, id } = item.entry.sweep;
    ids.add(id);
    const entry = held(category, id);
    if (!entry || inline(entry.tracking)) continue;
    if (Number.isInteger(item.issue)) stamps.push({ category, id, tracking: `#${item.issue}` });
    else unnumbered.push(id);
  }
  return { ids, stamps, unnumbered };
}

/**
 * `preview`: stamp what the queue records, then the candidates of one category,
 * capped by the count. Under `--dry-run` nothing is written: the stamps are only
 * named, as `wouldStamp`.
 */
function previewRun(root, args, runners) {
  const { category, count, dryRun } = previewArgs(args);
  const { ids, stamps, unnumbered } = recordOf(root, readManifest(root));
  const { stamped, errors } = stampAll(root, dryRun ? [] : stamps);
  // The rubric as priority-scale.js reads it: the one beside these scripts.
  const rubric = loadRubric(runners.rubricPath);
  const candidates = candidatesOf(readPeriodEntries(root, category), rubric).filter((c) => !ids.has(c.id));
  const shown = count === 'all' ? candidates : candidates.slice(0, count);
  const warning = filingProblem();
  return {
    ok: errors.length === 0,
    category,
    candidates: shown,
    remainder: candidates.length - shown.length,
    preview: renderPreview(shown),
    ...(warning && { warning }),
    dryRun,
    stamped,
    ...(dryRun && { wouldStamp: stamps.map(({ id, tracking }) => ({ id, tracking })) }),
    ...(unnumbered.length > 0 && { unnumbered }),
    ...(errors.length > 0 && { errors }),
  };
}

/**
 * `queue`: check the whole approval, put its rows in the filing queue in place
 * of any an earlier batch left unfiled, stamp the dropped ones declined and run
 * the duplicate check. Files nothing; a row or ID that is wrong queues and
 * stamps none.
 */
function queueRun(root, file, runners) {
  const { category, rows, dropped } = readApproval(root, file);
  const filer = loadFiler();
  return withManifestLock(root, () => {
    const rubric = loadRubric(runners.rubricPath);
    const record = recordOf(root, readManifest(root));
    const resumed = stampAll(root, record.stamps);
    const held = readPeriodEntries(root, category);
    const candidates = new Map(candidatesOf(held, rubric).filter((c) => !record.ids.has(c.id)).map((c) => [c.id, c]));
    // A row or dropped ID an earlier run of this approval already dealt with.
    const done = (id) => record.ids.has(id) || held.some((entry) => entry.id === id && inline(entry.tracking));
    const batch = crypto.randomBytes(4).toString('hex');
    const context = { category, batch, rubric, filer, board: { scale: readPriorityScale(root) } };
    const errors = [];
    const entries = [];
    const skipped = [];
    for (const row of rows) {
      const candidate = candidates.get(row.id);
      if (!candidate && done(row.id)) {
        skipped.push({ id: row.id, tracking: inline(held.find((entry) => entry.id === row.id)?.tracking) });
        continue;
      }
      try {
        if (!candidate) throw new Error(`no live entry of ${category} with no tracking issue has this ID`);
        entries.push(entryFor(context, candidate, row));
      } catch (error) {
        errors.push(`${row.id}: ${error.message}.`);
      }
    }
    const declines = [];
    for (const id of dropped) {
      if (candidates.has(id)) declines.push({ category, id, tracking: `declined ${runners.today ?? today()}` });
      else if (!done(id)) {
        errors.push(`${id}: no ${category} entry with this ID is live or already tracked.`);
      }
    }
    if (errors.length > 0) throw problemsError(errors);
    const declined = stampAll(root, declines);
    const problems = [...resumed.errors, ...declined.errors];

    const manifest = readManifest(root) ?? (entries.length > 0 ? {} : null);
    if (manifest) {
      // An approval covers its own batch: what an earlier one did not file goes.
      const unfiled = new Set(filer.queuedEntries(manifest));
      manifest.filingQueue = (manifest.filingQueue ?? []).filter((item) => !unfiled.has(item));
      filer.enqueue(manifest, entries);
      writeManifest(root, manifest);
    }
    const checked = entries.length > 0
      ? checkDuplicates({ entries, manifest, runGh: runners.runGh })
      : { results: [] };
    return {
      ok: problems.length === 0,
      category,
      batch,
      declined: declined.stamped.map((s) => s.id),
      stamped: resumed.stamped,
      skipped,
      ...(problems.length > 0 && { errors: problems }),
      queued: entries.map(({ type, title, priority, sweep }, i) => {
        const { classification, match, reasons } = checked.results[i];
        return { id: sweep.id, type, title, priority, classification, match, reasons };
      }),
      ...(checked.searchError && { searchError: checked.searchError }),
    };
  });
}

/** The rows the user confirmed as duplicates, `{ "<entry ID>": <issue number> }`, as pairs. */
function readDuplicates(root, file) {
  const confirmed = readJson(root, file);
  if (typeof confirmed !== 'object' || confirmed === null || Array.isArray(confirmed)) {
    throw new Error(`${file} does not hold { "<entry ID>": <issue number> }.`);
  }
  const pairs = Object.entries(confirmed);
  const bad = pairs.filter(([, issue]) => !Number.isInteger(issue) || issue < 1);
  if (bad.length > 0) throw problemsError(bad.map(([id, issue]) => `${id}: \`${JSON.stringify(issue)}\` is no issue number.`));
  return pairs;
}

/**
 * Record each confirmed duplicate in the queue, so its row is never filed. Every
 * pair names a row of this batch, or none is recorded.
 */
function markDuplicates(root, manifest, batch, pairs) {
  const rows = (manifest?.filingQueue ?? []).filter((item) => item.entry?.sweep?.batch === batch);
  const rowOf = new Map(rows.map((item) => [item.entry.sweep.id, item]));
  const unknown = pairs.filter(([id]) => !rowOf.has(id));
  if (unknown.length > 0) throw problemsError(unknown.map(([id]) => `${id}: it is not a row of this batch.`));
  const filed = pairs.filter(([id]) => rowOf.get(id).status === 'filed');
  if (filed.length > 0) throw problemsError(filed.map(([id]) => `${id}: it is already filed as #${rowOf.get(id).issue}.`));
  for (const [id, issue] of pairs) Object.assign(rowOf.get(id), { status: 'duplicate', issue });
  if (pairs.length > 0) writeManifest(root, manifest);
}

/**
 * `file`: file every row the batch queued through file-issue.js, except those
 * confirmed as duplicates, and stamp each entry with its issue.
 */
function fileRun(root, batch, duplicatesFile, runners) {
  const filer = loadFiler();
  const pairs = duplicatesFile === undefined ? [] : readDuplicates(root, duplicatesFile);
  return withManifestLock(root, () => {
    const manifest = readManifest(root);
    if (manifest && filer.queuedEntries(manifest).some((item) => item.entry?.sweep?.batch !== batch)) {
      throw new Error(`The filing queue holds rows of another batch than ${batch}; run \`queue\` again with what was approved.`);
    }
    // With no row of the batch there is nothing it can report as done.
    if (!(manifest?.filingQueue ?? []).some((item) => item.entry?.sweep?.batch === batch)) {
      throw new Error(`The filing queue holds no row of batch ${batch}.`);
    }
    markDuplicates(root, manifest, batch, pairs);
    const unfiled = filer.queuedEntries(manifest);
    const sweepOf = new Map(unfiled.map((item) => [item.id, item.entry.sweep]));
    const { results } = unfiled.length > 0
      ? filer.fileQueue(path.join(root, MANIFEST), { runGh: runners.runGh, projectDir: root, cwd: root, requireGates: true })
      : { results: [] };
    const filed = results.filter((r) => r.ok)
      .map(({ id, number, url, warning }) => ({ id: sweepOf.get(id).id, number, url, ...(warning && { warning }) }));
    const failed = results.filter((r) => !r.ok).map(({ id, error }) => ({ id: sweepOf.get(id).id, error }));
    const duplicates = pairs.map(([id, issue]) => ({ id, issue }));
    const { stamped, errors } = stampAll(root, recordOf(root, readManifest(root)).stamps);
    return {
      ok: failed.length === 0 && errors.length === 0,
      filed,
      failed,
      duplicates,
      stamped,
      ...(errors.length > 0 && { errors }),
    };
  });
}

const USAGE = 'Usage: construction-sweep-issues.js preview [--count <N|all>] [--dry-run] <category> '
  + '| queue <approved.json> | file <batch> [<duplicates.json>]';

/** The result of one command line, which `ok: false` fails. */
function runCli([command, ...args], root, runners = {}) {
  try {
    if (command === 'preview') return previewRun(root, args, runners);
    if (command === 'queue' && args.length === 1) return queueRun(root, args[0], runners);
    if (command === 'file' && (args.length === 1 || args.length === 2)) return fileRun(root, args[0], args[1], runners);
    throw new Error(USAGE);
  } catch (error) {
    return { ok: false, errors: error.errors ?? [error.message] };
  }
}

if (require.main === module) {
  const result = runCli(process.argv.slice(2), process.cwd());
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

module.exports = { runCli };
