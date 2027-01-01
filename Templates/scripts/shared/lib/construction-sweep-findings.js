// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description Reads a Construction/Code-Reviews/ file into one entry per
 *   finding, for the ingest path of construction-sweep.js (#4750). The file name
 *   picks the parser: work-review log, `/bad-test-review` report, `--refactor`
 *   report or `/code-review` report.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

'use strict';

const { fencedLines } = require('./charter-template.js');
const { normalizeEol } = require('./normalize-eol.js');

/** The first parser whose pattern takes the file name reads it. */
const PARSERS = Object.freeze([
  { name: /^\d{4}-\d{2}-\d{2}-work-review-\d+\.md$/, read: readLog },
  { name: /^\d{4}-\d{2}-\d{2}-bad-test-report[\d-]*\.md$/, read: readReport },
  { name: /^\d{4}-\d{2}-\d{2}-refactor[\d-]*\.md$/, read: readReport },
  { name: /^\d{4}-\d{2}-\d{2}[\w.-]*-report[\d-]*\.md$/, read: readReport },
]);

/** The fields an entry adds, in order: its name and the parser's key. */
const EXTRA_FIELDS = Object.freeze([
  ['Criterion', 'criterion'],
  ['File', 'file'],
  ['Lines', 'lines'],
  ['Severity', 'severity'],
  ['Class', 'class'],
  ['Sites', 'sites'],
  ['Resolution', 'resolution'],
]);

const SUMMARY_LENGTH = 240;

/** `text` as one line of at most SUMMARY_LENGTH characters. */
function oneLine(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > SUMMARY_LENGTH ? `${line.slice(0, SUMMARY_LENGTH - 3).trimEnd()}...` : line;
}

// A code span is kept as written; `**` outside one is emphasis.
const plain = (text) => text.split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part : part.replace(/\*\*/g, ''))).join('');

/**
 * The cells of one table row: `\|` is a pipe and `\\` a backslash, as
 * formatReviewLog writes them. With `spans`, a pipe between backticks stays in
 * its cell too.
 */
function tableCells(line, spans = false) {
  const cells = [];
  let cell = '';
  const text = line.trim().replace(/^\|/, '');
  const quoted = spans ? [...text.matchAll(/`[^`]*`/g)].map((m) => [m.index, m.index + m[0].length]) : [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && (text[i + 1] === '\\' || text[i + 1] === '|')) cell += text[++i];
    else if (text[i] === '|' && !quoted.some(([from, to]) => i > from && i < to)) {
      cells.push(cell.trim());
      cell = '';
    } else cell += text[i];
  }
  if (cell.trim() !== '') cells.push(cell.trim());
  return cells;
}

const SEPARATOR_ROW = /^\|[\s:|-]+$/;

/**
 * The `count` cells of a report's row, or null when no reading gives that many.
 * A report may leave a pipe in a cell unescaped, inside a code span or with no
 * space beside it.
 */
function cellsOf(line, count) {
  const readings = [
    () => tableCells(line),
    () => tableCells(line, true),
    () => line.trim().replace(/^\|\s*/, '').replace(/\s*\|$/, '').split(' | ')
      .map((cell) => cell.replace(/\\([\\|])/g, '$1').trim()),
  ];
  for (const read of readings) {
    const cells = read();
    if (cells.length === count) return cells;
  }
  return null;
}

/** A row's cells by lower-cased column name; a dash stands for no value. */
const rowOf = (columns, cells) => Object.fromEntries(
  columns.map((column, i) => [column, /^[—-]?$/.test(cells[i] ?? '') ? '' : cells[i]]),
);

// ─── Work-review logs (#4340) ───

/** File and line of a `Location` cell, written `<file>:<line>` or `(no file)`. */
function logLocation(cell = '') {
  const at = /:(\d+)$/.exec(cell);
  const file = at ? cell.slice(0, at.index) : cell;
  return file === '' || file === '(no file)' ? {} : { file, lines: at?.[1] };
}

/**
 * The rows of a `formatReviewLog` table, one finding each. A `## Resolution`
 * section goes on every finding, as evidence for whoever judges it.
 */
function readLog(lines, source) {
  // The log's findings came out of this issue's review; none was filed (#4340).
  const origin = `#${/-(\d+)\.md$/.exec(source)[1]}`;
  const findings = [];
  const unparsed = [];
  const resolution = [];
  let columns = null;
  let resolving = false;
  const fenced = fencedLines(lines);
  lines.forEach((line, i) => {
    const heading = !fenced[i] && /^## (Resolution\b)?(.*)$/.exec(line);
    if (heading) resolving = Boolean(heading[1]);
    if (resolving) {
      resolution.push(heading ? heading[2].trim() : line);
    } else if (line.startsWith('|')) {
      if (SEPARATOR_ROW.test(line)) return;
      if (!columns) columns = tableCells(line).map((name) => name.toLowerCase());
      else if (tableCells(line).length !== columns.length) unparsed.push(i + 1);
      else if (columns.includes('evidence')) {
        const row = rowOf(columns, tableCells(line));
        findings.push({
          summary: oneLine(row.evidence),
          origin,
          criterion: row.criterion,
          ...logLocation(row.location),
          class: row.class,
        });
      }
    } else if (line.trim() !== '' && !/^# |^Findings of #\d+/.test(line)) unparsed.push(i + 1);
  });
  // A finding's summary is its evidence; a table without it is not the log's.
  if (columns && !columns.includes('evidence')) return { findings: [], reason: 'the log table has no Evidence column' };
  const evidence = resolution.join('\n').trim();
  return {
    findings: findings.map((finding) => ({ ...finding, resolution: evidence })),
    unparsed,
    clean: columns !== null && findings.length === 0 && unparsed.length === 0,
  };
}

// ─── Locations ───

// File extensions a location may end in; without one, a path needs `:<line>`.
const EXTENSION = 'js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|py|sh|ps1|toml|css|html|go|rs|java|rb|txt|sql|c|h|cpp|cs|kt|swift|php';
// Each pattern is flat: one quantified class at a time (security/detect-unsafe-regex).
const PATH = `(?:[\\w@./-]*\\.(?:${EXTENSION})(?![\\w-])|[\\w@.-]*/[\\w@./-]+(?=:\\d))`;
// `12`, `12-20`, `12–20, 31`; it may end in a separator, which lineList trims.
const LINE_LIST = '\\d[\\d\\s,–-]*';
// `path:12-20`, `path lines 12–20` or `path 12-20`.
const LINES_AFTER = `(?::|\\s+lines?\\s+|\\s+(?=\\d[\\d–-]*\\s*(?:$|[—·(\\[,:])))(${LINE_LIST})`;
const ANY_PATH = new RegExp(PATH);
const PATH_WITH_LINES = new RegExp(`${PATH}${LINES_AFTER}`);
const LEADING_PATH = new RegExp(`^${PATH}`);
const LEADING_LINES = new RegExp(`^${LINES_AFTER}`);
// A code span may close before or after the lines: `path` 12-20 and `path:12-20`.
const AFTER_PATH = [/^`/, LEADING_LINES, /^`/];

/** Text without emphasis and code marks, as locations are matched. */
const bare = (text) => text.replace(/\*\*|`/g, '').replace(/^\s*\*/, '').trim();

/** Text without a leading finding label such as `S1` or `F12 —`. */
const unlabeled = (text) => text.replace(/^[A-Z]{1,3}\d+[\s—:-]*/, '');

const lineList = (text) => text.replace(/[\s,–-]+$/, '');

/** `{ file, lines }` of the first location in `text`, or `{}`. */
function locationOf(text = '') {
  const clean = bare(text);
  const found = ANY_PATH.exec(clean);
  if (!found) return {};
  const lines = LEADING_LINES.exec(clean.slice(found.index + found[0].length));
  return { file: found[0], lines: lines ? lineList(lines[1]) : undefined };
}

/** `header` without the location it starts with. */
function afterLocation(header) {
  const text = unlabeled(header).replace(/^`/, '');
  const found = LEADING_PATH.exec(text);
  return found ? AFTER_PATH.reduce((rest, pattern) => rest.replace(pattern, ''), text.slice(found[0].length)) : text;
}

// ─── Tags and labels ───

const CATEGORIES = new Set(['correctness', 'security', 'maintainability', 'naming', 'error-handling', 'documentation', 'performance', 'accessibility']);
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'info']);
// Tags that say something about a finding and are none of an entry's fields.
const OTHER_TAG = /^(?:introduced|pre-existing|new|review-note|carried\b.*|and \w.*|domain:.*|(?:issue|updated): ?#\d+.*|no issue.*)$/i;

/** Whether `token` is a tag; what it says goes into `found`. */
function readTag(token, found) {
  const text = token.replace(/[`*]/g, '').trim().replace(/\.$/, '');
  const lower = text.toLowerCase();
  if (CATEGORIES.has(lower)) found.criterion ??= lower;
  else if (SEVERITIES.has(lower)) found.severity ??= lower;
  else if (/^class \S+$/i.test(text)) found.class ??= text.slice(6);
  else if (/^lines? \d[\d–-]*$/i.test(text)) found.lines ??= text.replace(/^lines? /i, '');
  else if (OTHER_TAG.test(text)) return true;
  // `high · security-hardening · …`: a class id follows the severity.
  else if (found.severity && /^[a-z]+-[a-z-]+$/.test(text)) found.class ??= text;
  else return false;
  return true;
}

/** The tags a finding's first line opens with, once its location is off, and what follows them. */
function readHeader(header) {
  const tags = {};
  let rest = afterLocation(plain(header));
  for (;;) {
    rest = rest.replace(/^[\s—:·,.|\])-]+/, '');
    const group = /^[([]([^()[\]]*)[)\]]/.exec(rest);
    if (group) {
      group[1].split(/[,·—]/).forEach((token) => readTag(token, tags));
      rest = rest.slice(group[0].length);
      continue;
    }
    const end = rest.search(/[—·,([]|\.(?:\s|$)/);
    const token = end < 0 ? rest : rest.slice(0, end);
    if (token === '' || !readTag(token, tags)) return { tags, rest };
    rest = rest.slice(token.length);
  }
}

// Matched once a list marker and emphasis are taken off.
const LABEL = /^(?:(?:Category|Class|Issue|Updated|File|Domain|Criterion|Sites?|Severity|Priority)(?: \/ class)?|Recommendation)\s*:|^(?:No issue|Already filed)\b/i;
const FIELD_LABEL = /^(category \/ class|category|criterion|severity|class|file)\s*:\s*(.*)$/i;

const unmarked = (text) => text.replace(/\*\*/g, '').trim().replace(/^[-*+]\s+/, '');

/** A label's value without code marks and parentheticals. */
const labelValue = (text) => text.replace(/\([^()]*\)/g, '').replace(/`/g, '').trim();

/** The criterion, severity, class and location the labeled lines of a finding give. */
function labeledFields(lines) {
  const found = {};
  for (const l of lines) {
    const text = unmarked(l.text);
    if (l.fenced || !LABEL.test(text)) continue;
    for (const part of text.split(' · ')) {
      const match = FIELD_LABEL.exec(part.trim());
      if (!match) continue;
      const label = match[1].toLowerCase();
      const value = labelValue(match[2]);
      if (label === 'file') found.location ??= locationOf(value);
      else if (label === 'category / class') {
        const [criterion, cls] = value.split(' / ');
        found.criterion ??= criterion;
        found.class ??= cls;
      } else if (label === 'severity') found.severity ??= value.toLowerCase();
      else found[label === 'class' ? 'class' : 'criterion'] ??= value;
    }
  }
  return found;
}

/** The sites a `Sites:` line and the items indented under it name. */
function sitesOf(lines) {
  const sites = [];
  let indent = null;
  for (const l of lines) {
    const depth = l.text.search(/\S/);
    const label = /^Sites?\s*:(.*)$/i.exec(unmarked(l.text));
    let text = null;
    if (label) {
      indent = depth;
      text = label[1];
    } else if (indent !== null && (depth > indent || depth < 0)) text = l.text;
    else indent = null;
    const site = text === null ? {} : locationOf(text);
    if (site.file) sites.push(site);
  }
  return sites;
}

// The labels that open a finding's words.
const OPENING_LABEL = /^(Finding|Description|Failure scenario)\s*:\s*/i;

/** The first line of a body that describes the finding. */
function describingLine(lines) {
  for (const l of lines) {
    const text = plain(l.text).trim().replace(/^[-*+]\s+/, '').replace(OPENING_LABEL, '');
    if (text !== '' && !l.fenced && !isRule(l.text) && !LABEL.test(text) && !/^\S+\s*:$/.test(text)) return text;
  }
  return '';
}

// ─── Filed issues ───

/** Where a report says a finding was filed; the value follows. Case and colon keep prose out. */
const FILING = /\b(?:Issue|Updated):|\bAlready filed\b|\bFiled (?:in|by) (?:an |a |the )?(?:earlier|previous|prior)\b/g;
// Italic or bold, with `*` or `_`, `no issue` also declines after a comma, an en
// dash, a closing bracket (a bold one too) or a blockquote mark, where the
// emphasis ends what is said: the line ends or punctuation follows. A sentence
// that goes on is the finding's own prose. An `_` inside a word does not close
// it. `filedIn` also tests this with `**` kept, which alone tells `**` bold from
// the plain words.
const EMPHASIS_DECLINES = /(?:^[\s>]*>|[–,)\]])(?:\*\*)?\s*(?:\*{1,2}|_{1,3})no issue(?![A-Za-z\d])(?:[^*_]|(?<=[A-Za-z\d])_(?=[A-Za-z\d]))*[*_]+(?=\s*(?:$|[.,;:()\]|·—–-]))/;
// `No issue`, or a filing label that names none: the finding was not filed.
// Lowercase `no issue` declines where it opens a line or field. `*` and `+`
// open one only as a list marker, since prose also holds `*no issue*` and `C++`.
// `_` is a word character to `\b`, so these ends are spelled out.
const NOT_FILED = new RegExp([
  /(?<![A-Za-z\d])No issue(?![A-Za-z\d])/, // capitalized, wherever it stands
  /(?:^|^\s*[*+]\s|[.·—|:;(-])\s*no issue\b/, // plain
  /(?:^|^\s*[*+]\s|[.·—|:;(-])\s*(?:\*|_{1,3})no issue(?![A-Za-z\d])/, // italic, or `_` bold
  EMPHASIS_DECLINES, // emphasis ending what is said
  /\b(?:Issue|Updated): ?(?:[Nn]one\b|—)/, // a filing label that names none
].map((form) => form.source).join('|'));
const UNNUMBERED = 'the report calls it filed without giving an issue number';
// In any case, a claim that prose cannot be taken for, its number following
// directly: `already filed #N` wherever it stands, and `filed as #N` or
// `tracked in #N` where it opens a clause.
const DIRECT_CLAIM = /(?:\balready (?:filed|tracked)|[.·—|;] ?(?:filed|tracked)(?= (?:as|in|under)\b)|^ *(?:[-*+] )?(?:filed|tracked)(?= (?:as|in|under)\b))(?=(?: as| in| under)?:? (?:issue )?#\d)/gi;

const CLAIM = /^(?:already )?(?:filed|tracked)\b/i;
// The words that can stand between a claim and the number it names. Any other
// word ends the claim, so a number further on in the sentence is not taken.
const BEFORE_NUMBER = [
  /^[\s:,]*/, /^(?:in|by) /i, /^(?:an |a |the )?(?:earlier|previous|prior)\b/i, /^[\s,]*/,
  /^(?:review|run|report|pass|round|session)\b/i, /^[\s,]*/, /^(?:as|by|in|under|with)\b/i, /^[\s:]*/,
  /^issue /i, /^[\s([]*/, /^see /i,
];

/**
 * What the value after a filing label, or an `Issue` cell, says: the issue
 * numbers, `unnumbered` for filed with none, or null for not filed.
 */
function filingOf(value) {
  const stated = value.replace(/^[\s:*_`[(]+/, '').replace(/^(?:issue|updated)\b:?\s*/i, '');
  const claim = CLAIM.exec(stated);
  const named = claim
    ? BEFORE_NUMBER.reduce((text, pattern) => text.replace(pattern, ''), stated.slice(claim[0].length))
    : stated;
  const numbers = /^#\d[\d#, ]*/.exec(named)?.[0].match(/#\d+/g);
  if (numbers) return { tracking: numbers.join(', ') };
  return claim ? { unnumbered: true } : null;
}

/**
 * The filing the lines of a finding record: the first number named, else an
 * unnumbered claim, else `declined` where they say it was not filed; null when
 * they say nothing about it.
 */
function filedIn(lines) {
  let unnumbered = null;
  let declined = null;
  for (const line of lines) {
    const spoken = line.replace(/`[^`]*`/g, '');
    const text = spoken.replace(/\*\*/g, '');
    if (NOT_FILED.test(text) || EMPHASIS_DECLINES.test(spoken)) declined = { declined: true };
    for (const found of text.matchAll(FILING)) {
      const value = text.slice(found.index + found[0].length);
      // `Already filed` and `Filed in an earlier …` are the claim themselves.
      const filed = filingOf(found[0].endsWith(':') ? value : `${found[0]}${value}`);
      if (filed?.tracking) return filed;
      unnumbered ??= filed;
    }
    for (const found of text.matchAll(DIRECT_CLAIM)) {
      const filed = filingOf(text.slice(found.index).replace(/^[^a-z]+/i, ''));
      if (filed?.tracking) return filed;
    }
  }
  return unnumbered ?? declined;
}

const unfenced = (lines) => lines.filter((l) => !l.fenced).map((l) => l.text);

/** A finding's fields, from the tags, the labeled lines and the section it is in. */
function findingOf(summary, { tags, labels, location, context, filed }) {
  return {
    summary: oneLine(summary),
    filed: filed ?? context.filed,
    criterion: tags.criterion ?? labels.criterion,
    file: location.file,
    lines: location.lines ?? tags.lines,
    severity: tags.severity ?? labels.severity ?? context.severity,
    class: tags.class ?? labels.class,
  };
}

// ─── Reports ───

const SEVERITY_HEADING = /^(critical|high|medium|low|info)\b/i;
// A word a group heading says after its severity, before a parenthetical or a dash.
const GROUP_WORD = /^[- &/]+(?:severity|priority|findings|finding|issues|issue|and|critical|high|medium|low|info)\b/i;

/** A heading without the word that says when its findings arose. */
const afterOrigin = (title) => title.replace(/^(?:introduced|pre-existing|new)\s+/i, '');

/** The severity a heading groups findings under, or undefined. */
function severityOf(title, level) {
  const stated = afterOrigin(title);
  const word = SEVERITY_HEADING.exec(stated);
  if (!word) return undefined;
  let after = stated.slice(word[0].length);
  while (GROUP_WORD.test(after)) after = after.replace(GROUP_WORD, '');
  const rest = after.trim().replace(/^\([^()]*\)/, '').trim();
  // From level 3 down a heading may be one finding's title, which says more.
  if (level >= 3 && !/^(?:$|[—–]|- |[:.]$)/.test(rest)) return undefined;
  return word[1].toLowerCase();
}

const FINDINGS_HEADING = /\bfindings\b|^noticed\b|^proposals?\b|^carried forward\b|^coverage gaps\b/i;
const EXCLUDED_HEADING = /^(?:summary|findings summary|issues? (?:created|updated)|created issues|per[- ]file|aggregate|statistics|resolved|retracted|skipped|unreviewed|not checked|not filed|earlier|domain extension|shards|process|method|clean tests|charter|auto-loaded|themes|release[- ]gate)/i;
const LABEL_LINE = /^(?:[-*+] )?\*{0,2}(?:File|Criterion|Sites?|Category(?: \/ class)?)\*{0,2}\s*:/;
// A list item's marker, matched once the indent is off, and the same at any indent.
const ITEM_START = /^(?:[-*+] |\d+[.)] |\*\*\d+[.)] )/;
const MARKER = /^\s*(?:[-*+] |\d+[.)] |\*\*\d+[.)] )/;
// The labels that say a finding is written here; a filing label says it too.
const FINDING_LABEL = /^(?:File|Criterion|Sites?|Category(?: \/ class)?)\s*:/i;

/** Whether a line is labeled as a finding's lines are. */
function isFindingLine(l) {
  if (l.fenced) return false;
  const parts = unmarked(l.text.replace(MARKER, '')).split(' · ');
  return parts.some((part) => FINDING_LABEL.test(part)) || filedIn([l.text]) !== null;
}

/** The heading blocks of a document, each with its body lines. */
function blocksOf(lines) {
  const fenced = fencedLines(lines);
  const blocks = [{ level: 0, title: '', line: 0, body: [] }];
  lines.forEach((text, i) => {
    const heading = !fenced[i] && /^(#{1,6})\s+(.*)$/.exec(text);
    if (heading) blocks.push({ level: heading[1].length, title: heading[2].trim(), line: i + 1, body: [] });
    else blocks[blocks.length - 1].body.push({ line: i + 1, text, fenced: fenced[i] });
  });
  return blocks;
}

// What a per-file group heading may say after its file: numbers, what they count
// (findings, severities, origins) and the marks between them.
const COUNT_WORD = /^(?:--?|plus|\d+|findings?|issues?|items?|bugs?|concerns?|gaps?|warnings?|violations?|total|and|critical|high|medium|low|info|severity|priority|introduced|pre-existing|new)$/i;
const BETWEEN_WORDS = /[\s()[\],.:;·|/&+—–]+/;

// What may stand around a heading's file and count: a list number before them,
// and after them a note of the issue the findings are filed under.
const ORDINAL = /^\d+[.)]\s+/;
const FILING_NOTE = /[\s—–·,.;|(-]+(?:Issue|Updated): ?#\d[\d#, ]*\)?$/;

/**
 * The `name` and `count` of a heading that is a file name alone, or one followed
 * only by a count of its findings: `(2)`, `— 2 findings`, `(3: 1 high, 2 low)`.
 */
function fileHeading(title) {
  const text = title.replace(ORDINAL, '').replace(FILING_NOTE, '');
  const name = LEADING_PATH.exec(text)?.[0];
  if (!name) return undefined;
  const count = text.slice(name.length);
  // An ordinal or a note is taken off a counted heading only.
  if (count === '') return text === title ? { name, count } : undefined;
  // `:12` after a path is a line, not a count.
  if (!/^(?:[\s(—–]|:(?!\d))/.test(count)) return undefined;
  const words = count.split(BETWEEN_WORDS).filter(Boolean);
  const counted = words.some((word) => /^\d+$/.test(word)) && words.every((word) => COUNT_WORD.test(word));
  return counted ? { name, count } : undefined;
}

/** The file such a heading names, or undefined. */
const fileNamed = (title) => fileHeading(title)?.name;

// A word for what a count counts, as in `2 findings` or `2 code smells`.
const COUNTED_NOUN = /^(?:findings?|issues?|items?|bugs?|concerns?|gaps?|warnings?|violations?|smells?)$/i;

/** Whether a word says what a number counts: a counted noun or a severity. */
const saysCounted = (word) => COUNTED_NOUN.test(word) || SEVERITIES.has(word.toLowerCase());

/** Whether words open with a severity, then `severity` or `priority`. */
const isRanked = ([severity = '', rank = '']) => SEVERITIES.has(severity.toLowerCase()) && /^(?:severity|priority)$/i.test(rank);

/**
 * Whether words name what a number counts and say no more: at most one word,
 * then a counted noun or severity (`code smells`, `low`). A ranked severity may
 * stand before them, alone (`high severity`) or with a noun (`high severity
 * code smells`).
 */
function namesCount(words) {
  const ranked = isRanked(words);
  const rest = ranked ? words.slice(2) : words;
  if (rest.length === 0) return ranked;
  const last = rest[rest.length - 1];
  return rest.length <= 2 && (ranked ? COUNTED_NOUN.test(last) : saysCounted(last));
}

/**
 * Whether a segment is a count: a number and at most three words or a ranked
 * count, or in a parenthetical any number of words when what is counted is named
 * among the first three. `afterComma` is true after a comma or another mark or word that
 * carries a list on: there a number alone or in a list or range of them
 * (`lines 12, 14 and 20`, `lines 12, 14 to 20`) is a line, not a count.
 */
function isCount(segment, afterComma, bracketed) {
  const [number, ...words] = segment.trim().split(/\s+/);
  if (!/^\d+$/.test(number)) return false;
  if (afterComma && /^(?:and|or|&|to|through|thru)?$/i.test(words[0] ?? '')) return false;
  return words.length <= 3 || (isRanked(words) && namesCount(words))
    || (bracketed && words.slice(0, 3).some((word) => COUNTED_NOUN.test(word)));
}

// A dash and the number after it, where a number stands before the dash, with the
// words that follow. The number before is looked at, not taken.
const NUMBER_DASH = /(?<=(\d+))(\s*[—–]\s*| - )(\d+)(?=([^—–:()[\].;,·|]*))/g;
// What stands before a number of a list of lines.
const LINE_LIST_BEFORE = /\b(?:lines?|lns?)\b(?:[\s:~,&\d—–-]|and|or|to|through|thru)*$/i;
// What stands before the end of a range written with a hyphen or a word.
const HYPHEN_RANGE_BEFORE = /\d\s*(?:-|to|through|thru)\s*$/i;
// The shape of a plural, as `leaks`, `call-sites`, `PRs` and `criteria` are
// and `unguarded` and `parseArgs` are not, with the endings in `s` that are none.
const PLURAL = /^(?:[A-Za-z][a-z-]*s|[A-Z]{2,}s|criteria)$/;
const NOT_PLURAL = /(?:ss|us|is|wards)$/i;
// Plurals with such an ending: an acronym's, whatever it ends in (`APIs`,
// `CPUs`), and these, alone or ending a hyphenated word.
const ACRONYM_PLURAL = /^[A-Z]{2,}s$/;
const PLURAL_DESPITE_ENDING = new Set('menus submenus apis clis uris cpus gpus guis skus rewards awards'.split(' '));
const hasPluralEnding = (word) => !NOT_PLURAL.test(word) || ACRONYM_PLURAL.test(word)
  || PLURAL_DESPITE_ENDING.has(word.toLowerCase().split('-').pop());
// A plural after one of these is not what the number counts (`20 in helpers`);
// the last few end in `s` themselves.
const ENDS_COUNT = new Set(`about above across after against along among around as at before behind below beneath
  beside between beyond by down during except for from in inside into near of off on onto out outside over past
  since through throughout thru till to toward under underneath until up upon via with within without and or but so
  then plus if when where while because though although unless the a an this that these those its their all both
  has was does always perhaps sometimes besides thereabouts`.split(/\s+/));
// After a plural, one of these makes it a verb (`20 skips the walk`); `this` and
// `that` do not, since `5 leaks this run` is a count.
const DETERMINER = /^(?:the|a|an|its|their)$/i;

/** Whether a plural among the first three words names what a number counts. */
function namesPlural(words) {
  for (const [i, written] of words.slice(0, 3).entries()) {
    const word = written.replace(/[?!]+$/, '');
    // A mark such as `&` or `+` carries the list on.
    if (!/[A-Za-z0-9]/.test(word) || ENDS_COUNT.has(word.toLowerCase())) return false;
    if (PLURAL.test(word) && hasPluralEnding(word)) return !DETERMINER.test(words[i + 1] ?? '');
  }
  return false;
}

/**
 * `text` without the end of each line range: the dash stays, so the parts split
 * as before and the end reads as no count. A range runs upward, across an
 * unspaced en dash or in a list of lines, and no finding or severity word
 * follows it. Across any other dash no plural names what it counts either: in
 * `line 3 — 5 leaks` the 5 is a count. The dash after a range's end starts no
 * range: in `40–52 — 60` it opens a count.
 */
function withoutRangeEnds(text) {
  let ended = -1; // where the last range ended
  return text.replace(NUMBER_DASH, (found, start, dash, end, after, at) => {
    const words = after.split(' - ')[0].trim().split(/\s+/);
    const tight = dash === '–';
    const counted = words.some(saysCounted) || (!tight && namesPlural(words));
    const before = text.slice(0, at - start.length);
    const written = tight || LINE_LIST_BEFORE.test(before);
    const closed = at === ended || HYPHEN_RANGE_BEFORE.test(before);
    if (closed || !written || counted || Number(end) <= Number(start)) return found;
    ended = at + dash.length + end.length;
    return dash;
  });
}

// What parts text into segments: punctuation, a period only where it ends a
// sentence (not the one in `v1.2`), and then a word or mark that joins counts.
const STOP = /([,;·|—–:]| - |\.(?=\s|$))/;
const JOINER = /(\s(?:and|[&+/])\s)/i;
// Where the counted text outside a parenthetical starts.
const DASH_OR_COLON = /[—–:]| - /;
// Where the text leading such a part ends: any period, stop or bracket.
const LEAD_STOP = /[()[\].;·|]/;
// After these a number alone is a count; after any other it is a line.
const OPENS_COUNT = /^(?:[—–:]| - )$/;
// A period, and the joiners, are common in prose too (`p. 2 of notes`,
// `12 and 20 only`): after one, a number is a count only when what it counts is
// named among the three words that follow.
const IN_PROSE = /^(?:\.|\s(?:and|[&+/])\s)$/i;

/** Whether a segment, after the mark that opens it, is a count. */
function countsAfter(mark, segment, bracketed) {
  if (IN_PROSE.test(mark) && !segment.trim().split(/\s+/).slice(1, 4).some(saysCounted)) return false;
  return isCount(segment, mark !== '' && !OPENS_COUNT.test(mark), bracketed);
}

// Where a segment's leading part ends: at a nested parenthetical, or at the
// period of a dotted name (`walk.js`, `.env`) or of a relative path (`./lib`,
// `../walk`). The period in `v1.2` is followed by a digit, and the one in a
// leading `2.x` follows the number itself: neither ends it.
const LEAD_END = /[([]|(?<!^\s*\d+)\.(?=[A-Za-z_]|\.?\/)/;

/** Whether a segment, whole or its leading part, is a count. */
function segmentCounts(mark, segment, bracketed) {
  return [segment.replace(/[([]/g, ''), segment.split(LEAD_END)[0]].some((read) => countsAfter(mark, read, bracketed));
}

// A number and at most three words.
const isShort = (piece) => piece.trim().split(/\s+/).length <= 4;

// What opens a phrase that says where the counted things are.
const PLACE_WORD = new RegExp(`^(?:${`above across against along alongside amid among around at behind below beneath
  beside between beyond by down for from in inside into near of off on onto out outside over past through throughout
  thru toward towards under underneath up upon via within`.split(/\s+/).join('|')})$`, 'i');

// A finding by a name COUNTED_NOUN does not list, alone before such a phrase.
const NIT = /^nits?$/i;

/**
 * Whether a piece is a number, then words that name what it counts, then such a
 * phrase, however long: `1 low in the walk code`. `1 landed in this one` names
 * nothing counted.
 */
function isPlacedCount(piece) {
  const [number, ...words] = piece.trim().split(/\s+/);
  const at = words.findIndex((word) => PLACE_WORD.test(word));
  return /^\d+$/.test(number) && at > 0
    && (namesCount(words.slice(0, at)) || (at === 1 && NIT.test(words[0])));
}

/**
 * Whether a segment of `text` is a count. Outside a parenthetical a joiner parts
 * a segment only where all that is joined on is short, or where the first that
 * is not is a placed count, whose phrase takes in what follows. `2 findings and
 * 1 nit were merged into this one` is a sentence, read whole.
 */
function holdsCount(text, bracketed) {
  const stopped = ['', ...text.split(STOP)]; // each segment after its mark
  return stopped.some((segment, i) => {
    if (i % 2 === 0) return false;
    const joined = segment.split(JOINER);
    const long = joined.find((piece, at) => at > 0 && at % 2 === 0 && !isShort(piece));
    const parted = bracketed || long === undefined || isPlacedCount(long);
    const pieces = [stopped[i - 1], ...(parted ? joined : [segment])];
    return pieces.some((piece, at) => at % 2 === 1 && segmentCounts(pieces[at - 1], piece, bracketed));
  });
}

/**
 * The text outside all parentheticals and brackets, and what each holds up to its
 * own closer. A level's text is marked by the opener of each one nested directly
 * in it, whose words it does not hold.
 */
function byParenthetical(text) {
  const open = ['']; // the text of each level, outermost first
  const held = [];
  for (const part of text.split(/([()[\]])/)) {
    if (part === '(' || part === '[') {
      open[open.length - 1] += part;
      open.push('');
    } else if ((part === ')' || part === ']') && open.length > 1) held.push(open.pop());
    else open[open.length - 1] += part;
  }
  // One never closed holds all that follows it.
  const [outside, ...unclosed] = open;
  return { outside, held: [...held, ...unclosed] };
}

/**
 * Whether a part that a dash or colon opens counts in the text leading it, so a
 * count before an unmatched closer (`2 smells) in …`) or in `2 places in v1.2 …`
 * is read.
 */
const leadCounts = (part) => part.split(LEAD_STOP)[0].split(',').some((segment, at) => isCount(segment, at > 0, false));

// What a count may also follow (#4774): `plus`, a double hyphen, and a `?` or
// `!` that ends a sentence. Unspaced, a double hyphen is read between a word
// and a number only: elsewhere it may open an option name (`--force`).
const ALSO_PARTS = /\s+plus\s+|\s+--\s+|(?<=[A-Za-z])--(?=\d)|[?!](?=\s|$)/i;
// After the parentheticals that open the rest, a count is opened by each mark or
// word that parts or joins counts elsewhere, or by several (`, and`, `?!`). No
// word stands before an unspaced double hyphen there, so a number after it is
// enough. A dash or colon is read by DASH_OR_COLON.
const PARENTHETICAL_LEAD = /^\s*[([][\s([]*/;
const LEADING_MARK = /^(?:[,;·|]|\.(?=\s)|(?:and|plus|[&+/])(?=\s)|--(?=[\s\d])|[?!]+(?=\s|$))\s*/i;

/** What follows the marks after those parentheticals, or '' where there are none. */
function pastParenthetical(outside) {
  const lead = PARENTHETICAL_LEAD.exec(outside);
  if (!lead) return '';
  const after = outside.slice(lead[0].length);
  let rest = after;
  while (LEADING_MARK.test(rest)) rest = rest.replace(LEADING_MARK, '');
  return rest === after ? '' : rest;
}

/**
 * Whether `text` opens with a count that names what it counts and says no more:
 * a number and the words namesCount takes (`2 smells`, `1 low`, `2 high
 * severity code smells`). The forms of #4774 are read this strictly, so that
 * prose (`2 retries plus a timeout`, `2 warnings are dropped`) is left alone.
 */
function opensNamedCount(text) {
  const part = [ALSO_PARTS, STOP, JOINER, /[()[\]]/].reduce((rest, mark) => rest.split(mark)[0], text);
  const [number, ...words] = part.trim().split(/\s+/);
  return /^\d+$/.test(number) && namesCount(words);
}

/** Whether such a count follows one of the marks in ALSO_PARTS. */
const countsPast = (text) => text.split(ALSO_PARTS).slice(1).some(opensNamedCount);

/**
 * Whether what follows a heading's file states a count, whatever it counts, in a
 * parenthetical or after a dash or colon. Prose with none of these opens none.
 */
function statesCount(rest) {
  const { outside, held } = byParenthetical(withoutRangeEnds(rest));
  if (held.some((inner) => holdsCount(inner, true) || countsPast(inner))) return true;
  if (opensNamedCount(pastParenthetical(outside))) return true;
  // Outside one, only what a dash or colon opens is read: the text leading each
  // such part, then every segment from the first of them on.
  const opened = outside.search(DASH_OR_COLON);
  if (opened < 0) return false;
  const after = outside.slice(opened);
  return outside.split(DASH_OR_COLON).slice(1).some(leadCounts) || holdsCount(after, false) || countsPast(after);
}

/** Whether a heading is a file name, not a location, that states a count. */
function countsUnderFile(title) {
  const text = title.replace(ORDINAL, '').replace(FILING_NOTE, '');
  const name = LEADING_PATH.exec(text)?.[0];
  return name !== undefined && !PATH_WITH_LINES.test(title) && statesCount(text.slice(name.length));
}

/** Whether a title is a file name that promises no findings: alone, or counting none. */
function isPlainFile(title) {
  const heading = fileHeading(title);
  return heading !== undefined && !/[1-9]/.test(heading.count);
}

/** Whether a title is a file name that counts findings. */
const countsFindings = (title) => fileNamed(title) !== undefined && !isPlainFile(title);

/** What a heading and its ancestors make of the blocks under them. */
function contextOf(parent, block, isFinding) {
  const title = bare(block.title);
  const severity = severityOf(title, block.level);
  let section = parent.section;
  // A finding's own title may begin with a word that names an excluded section.
  if (section !== 'excluded' && !isFinding && EXCLUDED_HEADING.test(title)) section = 'excluded';
  // A title beginning with a severity word still heads a finding, group or not.
  else if (section !== 'excluded' && (SEVERITY_HEADING.test(afterOrigin(title)) || FINDINGS_HEADING.test(title))) section = 'findings';
  return {
    level: block.level,
    section,
    severity: severity ?? parent.severity,
    // A heading that is a file name alone says which file its items are in, whatever
    // a parenthetical after the name says.
    file: fileNamed(title) ?? fileNamed(title.replace(/\s*\([^()]*\)$/, '')) ?? parent.file,
    // Whether this heading, or one above it, counts the findings of a file.
    counted: countsFindings(title) || (parent.counted && !isPlainFile(title)),
    // A group heading may name the issue its findings are filed under.
    filed: (!isFinding && filedIn([block.title])) || parent.filed,
  };
}

/** Whether a heading under a findings section is one finding, not a group of them. */
function isFindingHeading(block) {
  const title = bare(block.title);
  if (block.level < 3 || severityOf(title, block.level)) return false;
  if (PATH_WITH_LINES.test(title)) return true;
  // A file name and a count head a group; only a labeled line makes them one finding.
  if (!fileNamed(title) && ANY_PATH.test(title) && /[—(]/.test(title)) return true;
  return block.body.some((l) => !l.fenced && LABEL_LINE.test(l.text));
}

// What opens an indented line that is detail of the finding above it: a field
// label or a filing note.
const DETAIL = /^(?:(?:Category(?: \/ class)?|Class|Issue|Updated|File|Domain|Criterion|Sites?|Severity|Priority|Recommendation|Evidence|Finding|Description|Failure scenario|Lines?|Location|Fix|Impact|Note)\s*:|(?:No issue(?: filed)?|Already filed)\s*(?:$|[.:;,(—–-])|(?:already )?(?:filed|tracked)(?: as| in| under)?:? (?:issue )?#\d|filed (?:in|by) (?:an |a |the )?(?:earlier|previous|prior)\b)/i;

// A thematic break, such as `---` or `* * *`: it parts blocks and is no item.
const isRule = (text) => /^(?:-{3,}|\*{3,}|_{3,})$/.test(text.replace(/\s/g, ''));

const indentOf = (text) => /^ */.exec(text)[0].length;

/** A line's text as its label is matched, however the label is emphasized. */
const labelText = (l) => fieldText(l.text).replace(/[*_]/g, '');

/** Whether a line opens as detail does. */
const isDetail = (l) => DETAIL.test(labelText(l));

/** The label a line opens a finding's words with, or undefined. */
const openingLabel = (l) => OPENING_LABEL.exec(labelText(l))?.[1].toLowerCase();

/** Whether a line is a list item that opens a finding's words. */
const isWordsItem = (l) => !l.fenced && MARKER.test(l.text) && openingLabel(l) !== undefined;

/**
 * Whether a line opens a list item beside or above the one `unit` holds, not
 * inside it: two spaces past that item's indent nest, and so does detail, save a
 * line beside the item that opens a finding with the same label as it does.
 */
function opensItem(l, unit) {
  const indent = indentOf(l.text);
  const rest = l.text.slice(indent);
  if (l.fenced || !ITEM_START.test(rest)) return false;
  const beside = unit?.type === 'item' && indent < indentOf(unit.lines[0].text) + 2;
  if (indent > 0 && isDetail(l)) {
    const label = openingLabel(l);
    return beside && label !== undefined && label === openingLabel(unit.lines[0]);
  }
  if (unit?.type === 'item') return beside;
  // Markdown allows three spaces, but a list a field label heads is its sub-list.
  const headed = unit?.type === 'text' && unit.lines.some((x) => !x.fenced && isDetail(x));
  return indent < (headed ? 2 : 4);
}

/**
 * The tables, list items and paragraphs of a block body. An item runs over the
 * lines that open no item of their own, indented or following it directly.
 */
function unitsOf(body) {
  const units = [];
  let unit = null;
  let blank = false;
  for (const l of body) {
    if (l.text.trim() === '' || isRule(l.text)) {
      blank = true;
      continue;
    }
    const table = !l.fenced && l.text.startsWith('|');
    const item = opensItem(l, unit);
    // An item's labeled lines stay its own across a blank line.
    const attached = /^\s/.test(l.text) || l.fenced || !blank || (unit?.type === 'item' && LABEL.test(unmarked(l.text)));
    const continues = unit && unit.type !== 'table' && !table && !item && attached;
    if (table && unit?.type === 'table' && !blank) unit.lines.push(l);
    else if (continues) unit.lines.push(l);
    else {
      unit = { type: table ? 'table' : item ? 'item' : 'text', lines: [l] };
      units.push(unit);
    }
    blank = false;
  }
  return units;
}

const lineNumbers = (unit) => unit.lines.map((l) => l.line);

/** One finding from a heading and the lines under it. */
function headingFinding(block, context) {
  const title = bare(block.title);
  const labels = labeledFields(block.body);
  const sites = sitesOf(block.body);
  // A title that is a location says nothing about the finding; its body does.
  const located = LEADING_PATH.test(unlabeled(title));
  const location = (located && locationOf(title)) || labels.location || sites[0] || locationOf(title);
  return {
    ...findingOf((located && describingLine(block.body)) || plain(block.title), {
      tags: located ? readHeader(block.title).tags : {},
      labels,
      location: location.file ? location : { file: context.file },
      context,
      filed: filedIn([block.title, ...unfenced(block.body)]),
    }),
    sites: sites.length > 1 ? sites.map((s) => (s.lines ? `${s.file}:${s.lines}` : s.file)).join(', ') : undefined,
  };
}

/** Whether `text` is one location, or the line numbers that go on from one. */
const isPlace = (text) => /^[\d–-]*$/.test(text) || [LEADING_PATH, PATH_WITH_LINES].some((pattern) => pattern.exec(text)?.[0] === text);

// Notes that say when a finding arose, its priority or how far it was read. Any
// other parenthetical on a labeled line may be all there is of a finding.
const FIELD_NOTE = / ?\((?:introduced|pre-existing|new|p\d|not reviewed|not reviewed this run)\)/gi;

/** A labeled line without marker, emphasis, code marks and those notes. */
const fieldText = (line) => unmarked(line.replace(MARKER, '')).replace(FIELD_NOTE, '').replace(/`/g, '').trim();

/**
 * Whether `value` is all a field of this label holds: one place, issue numbers or
 * one name (`a / b`). A recommendation is prose of its finding, but written as a
 * list item it may be a finding of its own.
 */
function holdsOnly(label, value, listed) {
  const said = value.replace(/\.$/, '');
  if (label === 'recommendation') return !listed || said === '';
  if (/^(?:file|sites?)$/.test(label)) return isPlace(said);
  if (label !== 'issue' && label !== 'updated') return said.split('/').every((name) => /^[\w-]*$/.test(name.trim()));
  const number = said.replace(/^already /i, '').replace(/^(?:filed|tracked) ?/i, '').replace(/^(?:as|in) /i, '');
  // A note after a number is about the issue filed; without one it may say more.
  return /^#\d[\d#, ]*$/.test(number.replace(/ ?\([^()]*\)$/, '')) || /^(?:none|not filed|—|-|)$/i.test(number);
}

/**
 * The label of a filing note written without a colon, or null. A sentence that
 * opens with the same words goes on, and so does a reason for not filing.
 */
function filingNoteOf(text) {
  const declined = /^no issue(?: filed)?/i.exec(text);
  if (declined) return /^[.:;,—–-]?$/.test(text.slice(declined[0].length).trim()) ? 'no issue' : null;
  const filed = /^already filed:?/i.exec(text);
  return filed && holdsOnly('issue', text.slice(filed[0].length).trim()) ? 'already filed' : null;
}

/** The labels of a line that holds fields and nothing else, or null. */
function fieldsOf(line) {
  const text = fieldText(line);
  const filing = filingNoteOf(text);
  if (filing) return [filing];
  const names = [];
  for (const part of text.split(' · ')) {
    const at = part.indexOf(':');
    const name = part.slice(0, at).trim();
    // `LABEL` also takes a filing note with no colon, which is no name of a field.
    if (at < 0 || !LABEL.test(`${name}:`) || /^(?:no issue|already filed)/i.test(name)) return null;
    if (!holdsOnly(name.toLowerCase(), part.slice(at + 1).trim(), MARKER.test(line))) return null;
    names.push(name.toLowerCase());
  }
  return names;
}

// A line that ends a sentence, whatever closes after the stop.
const SENTENCE_END = /[.!?]["'”’)\]*_`]*\s*$/;

/**
 * The lines under a counted heading read as one finding that the finding does
 * not record: all but its fields, the places listed under `Sites`, the line that
 * gave the summary with those that wrap on from it mid-sentence, and fenced code.
 * A table is named whole.
 */
function unreadLines(block, { summary, file }) {
  const units = unitsOf(block.body);
  // A unit may open with a fence and go on with text, so lines are left out, not units.
  const texts = units.filter((u) => u.type !== 'table').map((u) => u.lines);
  const fields = new Map(texts.flat().filter((l) => !l.fenced).map((l) => [l, fieldsOf(l.text)]));
  const names = [...fields.values()].flatMap((found) => found ?? []);
  // A label written twice is of two findings.
  const isField = (found) => found !== null && found.every((name) => names.indexOf(name) === names.lastIndexOf(name));
  const elsewhere = (l) => (labeledFields([l]).location?.file ?? file) !== file;
  const unread = units.filter((u) => u.type === 'table').flatMap(lineNumbers);
  let summarized = false;
  let sites = Infinity; // the indent of a Sites label, whose places sit deeper
  for (const lines of texts) {
    let wraps = false; // whether a line with no marker goes on from the one above
    for (const l of lines) {
      if (l.fenced) {
        wraps = false;
        continue;
      }
      const goesOn = !SENTENCE_END.test(l.text);
      const depth = l.text.search(/\S/);
      if (depth > sites && isPlace(fieldText(l.text))) continue;
      const found = fields.get(l);
      if (isField(found) && !elsewhere(l)) {
        wraps = found.includes('recommendation') && goesOn;
        sites = found.some((name) => /^sites?$/.test(name)) ? depth : Infinity;
        continue;
      }
      sites = Infinity;
      if (wraps && !MARKER.test(l.text) && !LABEL.test(unmarked(l.text))) {
        wraps = goesOn;
        continue;
      }
      const own = !summarized && oneLine(describingLine([l])) === summary;
      summarized ||= own;
      wraps = own && goesOn;
      if (!own) unread.push(l.line);
    }
  }
  return unread;
}

/** One finding from a list item, or null when it names no file. */
function itemFinding(unit, context) {
  const [first, ...rest] = unit.lines;
  const header = first.text.replace(/^\s*(?:[-*+] |\d+[.)] )/, '').replace(/^\s*\*\*\d+[.)] /, '**');
  const labels = labeledFields(rest);
  const leading = LEADING_PATH.test(unlabeled(bare(header)));
  if (!leading && !labels.location && !context.file && !PATH_WITH_LINES.test(bare(header))) return null;
  let location = labels.location ?? (context.file ? { file: context.file } : locationOf(header));
  if (leading) location = locationOf(header);
  const { tags, rest: said } = readHeader(header);
  const filed = filedIn([header, ...unfenced(rest)]);
  return findingOf(said || describingLine(rest) || plain(header), { tags, labels, location, context, filed });
}

const FILE_COLUMN = ['file', 'test file', 'source file', 'file : lines'];

/**
 * One finding per row of a table that has a file column, and the lines of the
 * rows whose cells do not match its header.
 */
function tableFindings(unit, context) {
  const findings = [];
  const broken = [];
  const [head, ...rows] = unit.lines.filter((l) => !SEPARATOR_ROW.test(l.text));
  const columns = head ? tableCells(head.text).map((name) => bare(name).toLowerCase()) : [];
  const fileColumn = columns.find((column) => FILE_COLUMN.includes(column));
  for (const l of fileColumn ? rows : []) {
    const cells = cellsOf(l.text, columns.length);
    if (!cells) {
      broken.push(l.line);
      continue;
    }
    const row = rowOf(columns, cells);
    const location = locationOf(row[fileColumn]);
    const file = location.file ?? bare(row[fileColumn] ?? '');
    const said = row.finding || row.description || row.evidence;
    // A coverage-gap row says only its category; the file tells one from the next.
    const summary = said ? [row['test name'], said] : [row.category, file];
    const cell = row.issue ?? row.issues;
    findings.push({
      summary: oneLine(summary.filter(Boolean).join(': ')),
      filed: cell === undefined ? filedIn([l.text]) ?? context.filed : filingOf(cell),
      criterion: bare(row.criterion || row.category || row.concern || ''),
      file,
      lines: row.lines || row.line || location.lines,
      severity: row.severity ? row.severity.toLowerCase() : context.severity,
      class: bare(row.class || ''),
    });
  }
  return { findings, broken };
}

/** Whether a table holds rows of findings, read or not. */
const hasRows = (unit, context) => {
  const { findings, broken } = tableFindings(unit, context);
  return findings.length + broken.length > 0;
};

// A unit says there is nothing to report only when that is all it says.
const NONE = /^(?:none|no findings|no issues found)\.?$/i;
// The same, outside a findings section, where a bare `none` answers something else.
const NONE_STATED = /^(?:no findings|no issues found)\.?$/i;

/**
 * A unit's words: its lines joined, without list marker, emphasis, parentheses
 * and the `Approved.` a file's status may add.
 */
const wordsOf = (unit) => unit.lines.map((l) => l.text).join(' ')
  .replace(/^\s*(?:[-*+] |\d+[.)] )/, '').replace(/[*_()]/g, '').replace(/\s+/g, ' ').trim()
  .replace(/\. approved\.?$/i, '.');

const ANY_COUNT = /^[\d\s*—-]*$/;
const NO_COUNT = /^[0\s*—-]*$/;

/** Whether a table holds only counts beside its first column. */
const isCounts = (unit, count = ANY_COUNT) => unit.lines.filter((l) => !SEPARATOR_ROW.test(l.text)).slice(1)
  .every((l) => tableCells(l.text).slice(1).every((cell) => count.test(cell)));

// A `**Key:** value` line of a report's header or run record.
const HEADER_LINE = /^\*\*(?:base|range|reviewers?|branch|mode|review mode|files|tests|run|domains?|domain extensions|method|command|invoked by|invocation|follows|charter|scope|warnings|trigger|earlier runs? today|repository|why all files|date|findings|specialist)\b[^*\n]*(?::\*\*|\*\*:)/i;

/**
 * Whether a unit cannot be a finding: it says there is nothing, or holds only
 * header lines or counts.
 */
function isAccounted(unit, count) {
  if (unit.type === 'table') return isCounts(unit, count);
  return NONE.test(wordsOf(unit)) || unit.lines.every((l) => HEADER_LINE.test(l.text.replace(MARKER, '')));
}

const FINDING_COLUMNS = ['finding', 'concern', 'criterion', 'category', 'issue'];

/** Whether a unit outside a findings section is written as a finding is. */
function looksLikeFinding(unit, context) {
  const [first] = unit.lines;
  if (unit.type === 'table') {
    const columns = tableCells(first.text).map((name) => bare(name).toLowerCase());
    return columns.some((c) => FINDING_COLUMNS.includes(c)) && hasRows(unit, context);
  }
  if (unit.lines.some(isFindingLine)) return true;
  const header = unlabeled(bare(first.text.replace(MARKER, '')));
  return unit.type === 'item' && LEADING_PATH.test(header) && PATH_WITH_LINES.test(header);
}

/** Whether a block's units are there and each says there is nothing. */
const saysNone = (units) => units.length > 0 && units.every((u) => NONE.test(wordsOf(u)));

/**
 * The findings of one block of a findings section, and the lines no form reads.
 * A `leaf` block has no heading under it.
 */
function readBlock(block, context, leaf) {
  const findings = [];
  const unparsed = [];
  let none = false;
  const units = unitsOf(block.body).filter((u) => !u.lines[0].fenced);
  // Items beside a findings table are its notes.
  const tabled = units.some((u) => u.type === 'table' && hasRows(u, context));
  const said = [];
  for (const unit of units) {
    const [first] = unit.lines;
    if (unit.type === 'table') {
      const table = tableFindings(unit, context);
      // Under a counted file, numbers alone may be the rows its count promises.
      if (!hasRows(unit, context) && (context.counted || !isCounts(unit))) unparsed.push(...lineNumbers(unit));
      findings.push(...table.findings);
      unparsed.push(...table.broken);
      continue;
    }
    if (NONE.test(wordsOf(unit))) {
      none = true;
      continue;
    }
    said.push(unit);
    const finding = unit.type === 'item' ? itemFinding(unit, context) : null;
    if (finding) findings.push(finding);
    // A paragraph may have taken in an indented item with a finding's words.
    else if (unit.lines.some(isFindingLine) || (unit.type === 'item' ? !tabled : unit.lines.some(isWordsItem) || PATH_WITH_LINES.test(bare(first.text)))) {
      unparsed.push(...lineNumbers(unit));
    }
  }
  // A heading with prose and nothing read under it is a finding in a form not
  // known here: a title of its own, or a severity with no heading below. So is a
  // file heading that counts findings, when there is no heading below to hold them.
  const title = bare(block.title);
  const group = leaf ? isPlainFile(title) : fileNamed(title) !== undefined;
  const holds = severityOf(title, block.level) ? leaf : block.level >= 3 && !group;
  if (holds && findings.length === 0 && said.some((u) => u.type === 'text')) {
    unparsed.push(block.line, ...said.flatMap(lineNumbers));
  }
  // What a count promised and nothing gave is named: an empty body, fenced text.
  if (leaf && context.counted && !none && findings.length === 0 && unparsed.length === 0) {
    const held = block.body.filter((l) => l.text.trim() !== '' && !isRule(l.text));
    unparsed.push(block.line, ...held.map((l) => l.line));
  }
  return { findings, unparsed, none };
}

/**
 * Whether a heading an excluded word opens goes on for more than one word, as a
 * finding's title does and `Issues Created (Run 2)` or `Skipped files` does not.
 */
const saysMore = (title) => bare(title).replace(/\([^()]*\)/g, '').replace(EXCLUDED_HEADING, '').trim().split(/\s+/).length > 1;

/**
 * The lines of a block that could be a finding, read or not: those of units not
 * accounted for, and a heading with nothing under it that names no known section.
 */
function doubtfulLines(block, leaf) {
  const units = unitsOf(block.body);
  const title = bare(block.title);
  const known = () => severityOf(title, block.level) || FINDINGS_HEADING.test(title) || isPlainFile(title);
  if (units.length === 0 && leaf && block.level >= 2 && !known()) return [block.line];
  return units.filter((unit) => !isAccounted(unit, NO_COUNT)).flatMap((unit) => unit.lines.map((l) => l.line));
}

/** The findings of a report: one per heading, table row or list item. */
function readReport(lines) {
  const findings = [];
  const unparsed = [];
  const doubtful = [];
  let none = false;
  const stack = [{ level: -1, section: 'neutral', file: undefined, severity: undefined }];
  let within = null; // the level of the heading finding the blocks belong to
  let counted = false; // whether that heading states a count of them under its file
  const blocks = blocksOf(lines);
  for (const [i, block] of blocks.entries()) {
    if (within !== null && block.level > within) {
      // Nothing under a counted heading is read, so it is named.
      const units = unitsOf(block.body);
      if (counted && !saysNone(units)) unparsed.push(block.line, ...units.flatMap(lineNumbers));
      continue;
    }
    within = null;
    while (stack[stack.length - 1].level >= block.level) stack.pop();
    const parent = stack[stack.length - 1];
    const context = contextOf(parent, block, isFindingHeading(block));
    stack.push(context);
    const leaf = !(blocks[i + 1]?.level > block.level);
    // From level 3 down, the word that excluded a heading may only open a
    // finding's title, so what is under it still keeps a report from clean.
    const excluded = context.section === 'excluded';
    const titleLike = parent.section !== 'excluded' && block.level >= 3 && saysMore(block.title);
    if (!excluded || titleLike) doubtful.push(...doubtfulLines(block, leaf));
    if (excluded) continue;
    if (context.section !== 'findings') {
      const units = unitsOf(block.body);
      // Under an unknown heading, what is not accounted for may be a finding;
      // before the first section it is a note, unless the report reads as clean.
      const unknown = block.level >= 2 ? units.filter((unit) => !isAccounted(unit)) : [];
      // A title of its own with such content under it is named whole.
      const titled = block.level >= 3 && unknown.length > 0;
      if (titled || PATH_WITH_LINES.test(bare(block.title))) unparsed.push(block.line);
      for (const unit of units) {
        if (titled || unknown.includes(unit) || looksLikeFinding(unit, context)) unparsed.push(...unit.lines.map((l) => l.line));
        none ||= NONE_STATED.test(wordsOf(unit));
      }
    } else if (isFindingHeading(block)) {
      const finding = headingFinding(block, context);
      findings.push(finding);
      within = block.level;
      // A count promises more findings than the one, in words no list may hold.
      counted = countsUnderFile(bare(block.title));
      if (counted) unparsed.push(...unreadLines(block, finding));
    } else {
      const read = readBlock(block, context, leaf);
      findings.push(...read.findings);
      unparsed.push(...read.unparsed);
      none ||= read.none;
    }
  }
  const total = statedTotal(lines);
  const denied = total === 0 || (total === undefined && none);
  // A clean report holds nothing that could be a finding; what could is named.
  if (denied && findings.length === 0 && unparsed.length === 0) unparsed.push(...doubtful);
  return { findings, unparsed, clean: denied && unparsed.length === 0 };
}

/** The number of findings a report says it has, or undefined. */
function statedTotal(lines) {
  const fenced = fencedLines(lines);
  for (const line of lines.filter((_, i) => !fenced[i])) {
    const found = /^[\s>|*+-]*Findings:?[\s|]*(\d+)/.exec(line.replace(/\*\*/g, ''));
    if (found) return Number(found[1]);
  }
  return undefined;
}

/**
 * The entries of one Code-Reviews/ file, one per finding, in the shape
 * construction-sweep.js takes a judgment in.
 *
 * @param {string} source  The source file name, without a directory.
 * @param {string} text  The file's content.
 * @returns {object[]}  `{ finding, summary, disposition?, tracking?, origin?,
 *   reason?, extra }`, numbered from 1 in file order; `extra` holds the fields
 *   the source gives. A file with no findings gives one `Resolved` entry, a file
 *   that cannot be read one entry with the reason, and a file read in part one
 *   more entry naming the lines that were not.
 */
function parseReportFindings(source, text) {
  const parser = PARSERS.find((p) => p.name.test(source));
  const unreadable = `Unparseable: ${source}`;
  if (!parser) return [reasonEntry(1, unreadable, 'no parser reads this file name')];
  const lines = normalizeEol(text).replace(/^\uFEFF/, '').split('\n');
  const { findings, unparsed = [], clean, reason } = parser.read(lines, source);
  if (reason) return [reasonEntry(1, unreadable, reason)];
  // The period file takes no entry without a summary.
  const entries = findings.map((finding, i) => entryOf({ ...finding, summary: finding.summary || `Finding ${i + 1} of ${source}` }, i));
  const named = unparsed.length > 0 ? lineRanges(unparsed) : null;
  if (entries.length === 0) {
    if (clean) return [{ ...reasonEntry(1, 'no findings', 'no findings'), disposition: 'Resolved' }];
    return [reasonEntry(1, unreadable, named
      ? `no finding was parsed; not parsed: ${named}`
      : 'no finding was recognized, and the file does not say there is none')];
  }
  if (named) entries.push(reasonEntry(entries.length + 1, `Not parsed: ${named} of ${source}`, `not parsed: ${named}`));
  return entries;
}

const reasonEntry = (finding, summary, reason) => ({ finding, summary, reason, extra: [] });

/** `line 5`, or `lines 12-13, 15`. */
function lineRanges(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const runs = [];
  for (const n of sorted) {
    const last = runs[runs.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  return `line${sorted.length > 1 ? 's' : ''} ${runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ')}`;
}

function entryOf({ summary, origin, filed, ...given }, index) {
  return {
    finding: index + 1,
    summary,
    ...(filed?.tracking && { tracking: filed.tracking }),
    ...(origin && { origin }),
    ...(filed?.unnumbered && { reason: UNNUMBERED }),
    extra: EXTRA_FIELDS.filter(([, key]) => given[key]).map(([name, key]) => ({ name, value: given[key] })),
  };
}

module.exports = { parseReportFindings };
