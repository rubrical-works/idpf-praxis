// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Compose a proposed change for an AskUserQuestion prompt: the changed lines (each BEFORE and AFTER, with one unchanged line either side) by default, or pages through the full section when asked or over the character budget, with the option set for each view and page, plus a backup copy of the complete change in a scratch file outside the repository root (#4438). Returned as questionText, the question sentence first, within a character budget for the active question-field shape, and as preview within the 14-line budget for the suspended preview shape, and printedContext, the Finding-resolution fields printed before the call (#3859, #3848, #3909, #4353, #4372, #4396, #4409).
 *
 * change-preview.js
 *
 * `/resolve-review` Step 3 (and `/review-issue` Step 3c, which runs it) asks
 * the user to accept a change in an AskUserQuestion. The user decides from
 * the prompt itself: markdown printed before the call collapses once a tool
 * call precedes it in the turn. The format —
 * `{frameworkPath}/Reference/AskUserQuestion-Shape.md` § Changes shown in the
 * question — was prose the model executed; this module makes it deterministic
 * and testable. The two summary lines (`Changes:` / `Effect:`) are Claude's;
 * the verbatim BEFORE and AFTER below them are built here, BEFORE first, in
 * the order the edit happens (#4372).
 *
 * Two forms from one build (#4353): `questionText`, the whole `question`
 * field — the question sentence `For Issue: #N — <criterion>? How should
 * this be resolved?`, a blank line, then the change — and `preview`, the
 * change alone for an option `preview`. The sentence comes first so the user
 * learns what is being decided before reading the change, and this module
 * owns that order: no caller appends the sentence (#4372). Claude Code
 * 2.1.339 refuses every option `preview` in the terminal, so the preview
 * shape is suspended; `preview` stays built and tested so restoring that
 * shape is a spec change only.
 *
 * Beside them it builds `printedContext`, the three bold-label fields
 * AskUserQuestion-Shape.md § Finding resolution prints before the call —
 * `**Issue:** #N`, `**Criterion:** <criterion>`, `**Detail:** <clause>` —
 * so the transcript record follows the template rather than a hand-written
 * heading (#4409). The detail is one clause; none given is `not stated`.
 *
 * Each form has its own budget (#4396). Claude Code cuts the `question` text
 * at 2,000 characters and silently drops the rest, while the field scrolls
 * rather than clipping by height, so the whole questionText — sentence,
 * change and the blank line that ends it to keep the change off the option
 * list (#4391) — stays within QUESTION_CHAR_BUDGET. `preview` keeps the
 * 14-line budget measured on the option preview pane, which counts the change
 * alone. `condensed` and `description` follow questionText, the active shape;
 * `previewCondensed` and `previewDescription` follow preview.
 *
 *   node .claude/scripts/shared/lib/change-preview.js --issue N --criterion-file <path> [--detail-file <path>] \
 *     --summary-file <path> --before-file <path> --after-file <path> --scratch-dir <dir> [--budget N] [--full-section]
 *
 * The labels carry no line position: a change is `Change K of N` and a page
 * `Page P of T` with its BEFORE/AFTER segments. Issue-body line numbers
 * (#4486) and section ones (#4484) pointed at nothing the user can find, so
 * the caller passes no body position (#4501).
 *
 * prints `{ ok, printedContext, questionText, preview, description, previewDescription, scratchPath, condensed, previewCondensed, lines }`, or
 * `{ ok: false, error: { code, message } }`. Exit 0 / 1.
 *
 * The scratch directory is refused when it lies inside the repository root: a
 * root `.tmp-` file lands in the tree a still-running reviewer agent reads.
 *
 * Built-ins only (runtime dependency contract, #2418).
 */

'use strict';

const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isIssueNumber } = require('./input-validation.js');
const { parseIssueArgument } = require('./issue-ref-match.js');

/**
 * parseIssueArgument's options: input.localRepo when given, else read from
 * input.repoRoot or the checkout root above the cwd (findRepoRoot), so a run
 * from a subdirectory still finds `.gh-pmu.json` (#4510).
 */
function repoOptions(input) {
  if (Object.prototype.hasOwnProperty.call(input, 'localRepo')) return { localRepo: input.localRepo };
  return { root: input.repoRoot ? path.resolve(input.repoRoot) : findRepoRoot(process.cwd(), nodeFs) };
}

/**
 * Change lines visible before the option preview pane clips in the smaller
 * window measured on 2026-11-23 (AskUserQuestion-Shape.md § Line budget,
 * #3909). It governs `preview` only: the question field is budgeted in
 * characters (#4396).
 */
const DEFAULT_BUDGET = 14;
/**
 * Claude Code cuts the AskUserQuestion `question` text at 2,000 characters,
 * draws `…` and silently drops the rest, the trailing U+2800 line included.
 * Measured on 2026-12-09 (Claude Code 2.1.340, Windows 11, #4396): the cut
 * landed on the same character at full and short window height and with one-
 * and three-line sentences; window height and line count do not move it.
 */
const QUESTION_CHAR_LIMIT = 2000;
/**
 * The most characters (`String#length`, UTF-16 code units) a questionText may
 * hold. The 100-character margin under QUESTION_CHAR_LIMIT is not measured:
 * it covers a counting unit that was inferred from the payloads, not read
 * from Claude Code, and a later build moving the cut a little. A code-unit
 * count is never below a code-point or grapheme count, so the margin is
 * never spent on astral characters.
 */
const QUESTION_CHAR_BUDGET = QUESTION_CHAR_LIMIT - 100;
/**
 * Lines a clipped preview spends outside AFTER's content: the two summary
 * lines, the blank line after them, the BEFORE (clipped) heading and its one
 * line, the blank line before `AFTER`, and `AFTER`. The two blank lines are
 * counted here so they never push the change past the budget (#4392).
 */
const FIXED_LINES = 7;
/**
 * A clipped preview needs FIXED_LINES plus one AFTER line and the
 * `… (+N more lines)` marker — any less and the marker displaces the only
 * AFTER line (code review 2026-11-22).
 */
const MIN_BUDGET = FIXED_LINES + 2;
/** Longest one-line BEFORE in a clipped preview. */
const BEFORE_WIDTH = 120;
/** Heading over BEFORE's one clipped line when the change is over budget (#3909). */
const CLIPPED_HEADING = 'BEFORE (clipped)';
const ABSENT = '(section absent)';
/** A printed field with no honest one-clause answer (AskUserQuestion-Shape.md § Templates). */
const NOT_STATED = 'not stated';
/** The accepting option's description when its form shows the whole change. */
const SHOWN = 'Apply the change shown';
/**
 * Ends questionText: the terminal draws the first option (`1. Accept`) on the
 * line after the question text, so without it the last change line runs into
 * the option list (#4391). In questionText only — preview and its line
 * budget leave it out, as they leave out the question sentence; the
 * character budget counts both, since Claude Code's cut does (#4396). It stays the
 * last line: a caller adding another option's content (`Provide alternative:`)
 * inserts it before this line, never after (AskUserQuestion-Shape.md).
 *
 * The line holds U+2800 BRAILLE PATTERN BLANK, not nothing: whether the
 * terminal keeps a trailing newline in the `question` field is unverified, and
 * a bare `\n` would vanish under a trim. U+2800 is not whitespace, so trim()
 * keeps it, and not a format character (\p{Cf}, which a zero-width space is),
 * so a strip of those keeps it too; it draws as an empty cell, so the line
 * reads as blank.
 */
const TRAILING_BLANK_LINE = '\u2800';
const TRAILING_BLANK = `\n${TRAILING_BLANK_LINE}`;

function normalize(text) {
  return typeof text === 'string' ? text.replace(/\r\n?/g, '\n').replace(/\n+$/, '') : '';
}

/** Whether `child` is `root` or lies beneath it. Case-insensitive on Windows. */
function isInside(root, child) {
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(fold(path.resolve(root)), fold(path.resolve(child)));
  // Segment-exact: `..scratch` is a directory inside the root, not a parent.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The nearest directory at or above `start` holding `.git`; `start` when none does. */
function findRepoRoot(start = process.cwd(), fs = nodeFs) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync && fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

/** `Changes: <clause>` then `Effect: <clause>` — exactly two lines, each clause non-blank. */
const SUMMARY_PATTERN = /^Changes: *\S[^\n]*\nEffect: *\S[^\n]*$/;

/**
 * Validate the two-line /bluf-style summary Claude writes for the change.
 *
 * @param {*} summary
 * @returns {{ summary: string } | { error: object }}
 */
function checkSummary(summary) {
  const text = normalize(summary).trim();
  if (text === '') {
    return { error: fail('SUMMARY_REQUIRED', 'A summary is required: two lines, "Changes: <clause>" and "Effect: <clause>" ("not stated" when a clause is unknown).') };
  }
  if (!SUMMARY_PATTERN.test(text)) {
    return { error: fail('INVALID_SUMMARY', 'The summary must be exactly two lines, "Changes: <clause>" then "Effect: <clause>", each clause non-blank.') };
  }
  return { summary: text };
}

function fullPreview(summary, before, after) {
  return `${summary}\n\nBEFORE\n${before === '' ? ABSENT : before}\n\nAFTER\n${after}`;
}

/**
 * The question sentence that opens `questionText`: `For Issue: #N —
 * <criterion>? How should this be resolved?`. The criterion is its
 * human-readable question (the criteria metadata `name`), given a `?` when
 * it lacks one, so every prompt reads the same (#4372).
 *
 * @param {number} issue
 * @param {string} criterion - trimmed, one line
 * @returns {string}
 */
function questionSentence(issue, criterion) {
  const question = criterion.endsWith('?') ? criterion : `${criterion}?`;
  return `For Issue: #${issue} — ${question} How should this be resolved?`;
}

/**
 * Validate the criterion question the sentence names: required, one line.
 *
 * @param {*} criterion
 * @returns {{ criterion: string } | { error: object }}
 */
function checkCriterion(criterion) {
  const text = typeof criterion === 'string' ? criterion.trim() : '';
  if (text === '') {
    return { error: fail('CRITERION_REQUIRED', 'A criterion is required: its human-readable question, e.g. "Scope boundaries defined?", names what the prompt decides.') };
  }
  if (/[\r\n]/.test(text)) {
    return { error: fail('INVALID_CRITERION', 'The criterion must be one line: it is set into the question sentence.') };
  }
  return { criterion: text };
}

/**
 * Validate the finding's detail for the `**Detail:**` field: one clause, so
 * one line, as checkSummary() holds the summary to its two lines (#4409).
 * Absent or blank is allowed and prints `not stated`.
 *
 * @param {*} detail
 * @returns {{ detail: string } | { error: object }}
 */
function checkDetail(detail) {
  const text = normalize(detail).trim();
  if (text.includes('\n')) {
    return { error: fail('DETAIL_NOT_ONE_CLAUSE', 'The detail must be one clause on one line: it is printed as the one-line Detail field.') };
  }
  return { detail: text };
}

/**
 * Over the budget: the summary, then BEFORE as exactly one clipped line under
 * CLIPPED_HEADING, then AFTER clipped with a `… (+N more lines)` marker when
 * it overflows. A blank line follows the summary and precedes AFTER, as in
 * fullPreview(), so the long-change case reads in the same parts (#4392);
 * FIXED_LINES counts both, so they come out of AFTER's room, never the budget.
 */
function clippedPreview(summary, before, after, budget) {
  const room = budget - FIXED_LINES;
  const afterLines = nonBlankLines(after);
  const shown = afterLines.length > room
    ? [...afterLines.slice(0, room - 1), moreLines(afterLines.length - (room - 1))]
    : afterLines;
  return [summary, '', CLIPPED_HEADING, clippedBefore(before), '', 'AFTER', ...shown].join('\n');
}

/** BEFORE as the one line a clipped change keeps, at most BEFORE_WIDTH long. */
function clippedBefore(before) {
  const oneLine = before === '' ? ABSENT : before.split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
  return oneLine.length > BEFORE_WIDTH ? `${oneLine.slice(0, BEFORE_WIDTH - 1)}…` : oneLine;
}

/** AFTER's lines, blank ones dropped: a clipped change spends no room on them. */
function nonBlankLines(after) {
  return after.split('\n').filter((l) => l.trim() !== '');
}

/** The marker standing in for the AFTER lines a clipped change does not show whole. */
function moreLines(count) {
  return `… (+${count} more lines)`;
}

/** The options each view or page offers (#4438). Accept appears only where the change is shown whole. */
const OPTION_ACCEPT = 'Accept suggestion';
const OPTION_ALTERNATIVE = 'Provide alternative';
const OPTION_SKIP = 'Skip';
const OPTION_SHOW_MORE = 'Show more';
const OPTION_NEXT_PAGE = 'Next page';
const OPTION_BACK = 'Back to changes';
const CHANGES_OPTIONS = [OPTION_ACCEPT, OPTION_ALTERNATIVE, OPTION_SKIP, OPTION_SHOW_MORE];
const LAST_PAGE_OPTIONS = [OPTION_ACCEPT, OPTION_ALTERNATIVE, OPTION_SKIP, OPTION_BACK];
const EARLIER_PAGE_OPTIONS = [OPTION_NEXT_PAGE, OPTION_BACK, OPTION_SKIP];
/** Past this the diff is not computed: the whole middle is one replaced span. */
const DIFF_CELL_LIMIT = 4000000;
/** Least characters a page must have for content; less and the sentence and summary leave no room. */
const MIN_PAGE_ROOM = 100;

/**
 * Line diff of `a` against `b` as ops `{ type: 'eq' | 'del' | 'add', text, ai, bi }`
 * (indexes into `a` / `b`): common head and tail trimmed, longest common
 * subsequence between. A middle too large to compare is one delete and one add.
 */
function diffLines(a, b) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const ops = [];
  for (let i = 0; i < head; i++) ops.push({ type: 'eq', text: a[i], ai: i, bi: i });
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  if ((am.length + 1) * (bm.length + 1) > DIFF_CELL_LIMIT) {
    am.forEach((text, i) => ops.push({ type: 'del', text, ai: head + i, bi: -1 }));
    bm.forEach((text, i) => ops.push({ type: 'add', text, ai: -1, bi: head + i }));
  } else {
    const lcs = Array.from({ length: am.length + 1 }, () => new Array(bm.length + 1).fill(0));
    for (let i = am.length - 1; i >= 0; i--) {
      for (let j = bm.length - 1; j >= 0; j--) {
        lcs[i][j] = am[i] === bm[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < am.length || j < bm.length) {
      if (i < am.length && j < bm.length && am[i] === bm[j]) {
        ops.push({ type: 'eq', text: am[i], ai: head + i, bi: head + j });
        i += 1; j += 1;
      } else if (j >= bm.length || (i < am.length && lcs[i + 1][j] >= lcs[i][j + 1])) {
        ops.push({ type: 'del', text: am[i], ai: head + i, bi: -1 });
        i += 1;
      } else {
        ops.push({ type: 'add', text: bm[j], ai: -1, bi: head + j });
        j += 1;
      }
    }
  }
  for (let k = tail; k > 0; k--) ops.push({ type: 'eq', text: a[a.length - k], ai: a.length - k, bi: b.length - k });
  return ops;
}

/**
 * The changed lines of `before` against `after`, one entry per changed line:
 * a removed line paired with the added line that replaces it, or an added
 * line alone (ADDED), or a removed line alone (REMOVED). `above` and `below`
 * are the unchanged lines next to the changed run, when there are any (#4438).
 */
function changedLines(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  const ops = diffLines(a, b);
  const changes = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].type === 'eq') { k += 1; continue; }
    const start = k;
    while (k < ops.length && ops[k].type !== 'eq') k += 1;
    const run = ops.slice(start, k);
    const dels = run.filter((o) => o.type === 'del');
    const adds = run.filter((o) => o.type === 'add');
    const above = start > 0 ? ops[start - 1].text : null;
    const below = k < ops.length ? ops[k].text : null;
    const first = changes.length;
    for (let n = 0; n < Math.max(dels.length, adds.length); n++) {
      const del = dels[n];
      const add = adds[n];
      changes.push({
        kind: del && add ? 'changed' : (add ? 'added' : 'removed'),
        before: del ? del.text : null,
        after: add ? add.text : null,
        above: changes.length === first ? above : null,
        below: null,
      });
    }
    changes[changes.length - 1].below = below;
  }
  return changes;
}

/**
 * One change of the changed-lines view: its header, context, and labeled
 * lines. The header is `Change K of N` alone: a line position pointed at
 * nothing the user can find in the issue (#4501).
 */
function changeBlock(change, index, count) {
  const out = [`Change ${index + 1} of ${count}`];
  if (change.above !== null && change.above.trim() !== '') out.push(change.above);
  if (change.kind === 'changed') out.push('BEFORE', change.before, 'AFTER', change.after);
  else if (change.kind === 'added') out.push('ADDED', change.after);
  else out.push('REMOVED', change.before);
  if (change.below !== null && change.below.trim() !== '') out.push(change.below);
  return out.join('\n');
}

/**
 * The changed-lines view (#4438): each changed line with one unchanged line
 * above and below and BEFORE / AFTER labels, never `-` / `+` markers. A
 * section absent before is BEFORE, `(section absent)`, then the whole AFTER.
 */
function changesView(before, after) {
  if (before === '') return `BEFORE\n${ABSENT}\n\nAFTER\n${after}`;
  const changes = changedLines(before, after);
  if (changes.length === 0) return '(no lines changed)';
  return changes.map((c, i) => changeBlock(c, i, changes.length)).join('\n\n');
}

/** A full-section block's lines: the whole text, with a stand-in for an empty one. */
function blockLines(text, empty) {
  return text === '' ? [empty] : text.split('\n');
}

/**
 * Page through the full section (#4438): BEFORE's lines, then AFTER's, packed
 * into pages that each keep the whole questionText within QUESTION_CHAR_BUDGET.
 * A page opens with `Page P of T · <BEFORE|AFTER>[ (continued)]`, one
 * segment per block it carries joined by ` · `, with no line range (#4501),
 * and a heading over each block's lines, and carries the options for its
 * place: Accept only on the last page, which shows the end of AFTER. A line
 * longer than a page is split across pages.
 *
 * @returns {{ pages: object[] } | { error: object }}
 */
function pageSection(sentence, summary, before, after) {
  const blocks = [
    { name: 'BEFORE', lines: blockLines(before, ABSENT) },
    { name: 'AFTER', lines: blockLines(after, '(empty)') },
  ];
  // The widest page: a label and heading for each block, both continued.
  const reserve = 'Page 999 of 999 · BEFORE (continued) · AFTER (continued)\nBEFORE (continued)\n\nAFTER (continued)\n';
  const frame = `${sentence}\n\n${reserve}${TRAILING_BLANK}`;
  const firstRoom = QUESTION_CHAR_BUDGET - frame.length - summary.length - 2;
  const laterRoom = QUESTION_CHAR_BUDGET - frame.length;
  if (firstRoom < MIN_PAGE_ROOM) {
    return { error: fail('QUESTION_TOO_LONG', `The question sentence and summary leave no room for a page within ${QUESTION_CHAR_BUDGET} characters; shorten the summary.`) };
  }
  // One page holds both blocks when the whole view fits the budget (#4491).
  const whole = [{ segments: blocks.map((block) => ({ block, lines: block.lines })) }];
  const wholeText = renderPages(sentence, summary, whole)[0].questionText;
  if (wholeText.length <= QUESTION_CHAR_BUDGET) return { pages: renderPages(sentence, summary, whole) };
  // Otherwise fill each page greedily across the BEFORE/AFTER boundary.
  const pages = [];
  let current = null;
  for (const block of blocks) {
    block.lines.forEach((text) => {
      let from = 0;
      // Once per line, then while text remains: an empty line is one empty
      // piece, never an endless run of them (#4485).
      do {
        // A piece never ends on the high half of a surrogate pair.
        let end = Math.min(text.length, from + firstRoom - 1);
        const last = text.charCodeAt(end - 1);
        if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
        const piece = text.slice(from, end);
        from = end;
        const room = current === pages[0] ? firstRoom : laterRoom;
        if (current === null || current.size + 1 + piece.length > room) {
          current = { segments: [], size: -1 };
          pages.push(current);
        }
        let segment = current.segments[current.segments.length - 1];
        if (!segment || segment.block !== block) {
          segment = { block, lines: [] };
          current.segments.push(segment);
        }
        segment.lines.push(piece);
        current.size += 1 + piece.length;
      } while (from < text.length);
    });
  }
  return { pages: renderPages(sentence, summary, pages) };
}

/**
 * Render packed pages: each page's label names every block it carries, each
 * block under its own heading, and only the last page offers Accept.
 */
function renderPages(sentence, summary, pages) {
  const total = pages.length;
  const shownBlocks = new Set();
  return pages.map((page, index) => {
    const parts = page.segments.map((segment) => {
      const { block } = segment;
      const heading = shownBlocks.has(block.name) ? `${block.name} (continued)` : block.name;
      shownBlocks.add(block.name);
      return { heading, lines: segment.lines };
    });
    const label = `Page ${index + 1} of ${total} · ${parts.map((p) => p.heading).join(' · ')}`;
    const head = index === 0 ? `${sentence}\n\n${summary}\n\n` : `${sentence}\n\n`;
    const body = parts.map((p) => `${p.heading}\n${p.lines.join('\n')}`).join('\n\n');
    const last = index === total - 1;
    return {
      page: index + 1,
      of: total,
      questionText: `${head}${label}\n${body}${TRAILING_BLANK}`,
      options: last ? LAST_PAGE_OPTIONS : EARLIER_PAGE_OPTIONS,
      description: last ? SHOWN : 'Not offered on this page: it does not show the whole change',
    };
  });
}

/**
 * The Finding-resolution fields printed before the call
 * (AskUserQuestion-Shape.md § Finding resolution): `**Issue:** #N`, then
 * `**Criterion:** <criterion>`, then `**Detail:** <clause>`, one line each,
 * in the template's order. A missing or blank detail is `not stated`, never
 * an inferred clause (#4409).
 *
 * @param {number} issue
 * @param {string} criterion - trimmed, one line
 * @param {string} detail - trimmed, one line; '' when none was given
 * @returns {string}
 */
function printedFields(issue, criterion, detail) {
  return [`**Issue:** #${issue}`, `**Criterion:** ${criterion}`, `**Detail:** ${detail === '' ? NOT_STATED : detail}`].join('\n');
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

/**
 * Build the question text and the preview for one proposed change.
 *
 * @param {object} input
 * @param {number|string} input.issue - the issue the change is for (names the scratch file and the question sentence);
 *   a number, or owner/repo#N or an issue URL naming this repository (#4510)
 * @param {?string} [input.localRepo] - this repository's owner/repo; absent reads `.gh-pmu.json` under repoRoot or the cwd
 * @param {string} input.criterion - the criterion's human-readable question, one line; required
 * @param {string} [input.detail] - the finding's detail, one clause; absent or blank prints `not stated`
 * @param {string} input.summary - two lines, `Changes: <clause>` then `Effect: <clause>`; required
 * @param {string} input.before - text replaced, verbatim; '' when the section is absent
 * @param {string} input.after - text that would be written
 * @param {boolean} [input.fullSection] - return `pages[]` through the whole section (Show more, #4438)
 * @param {number} [input.budget] - preview line budget (default DEFAULT_BUDGET, 14); never questionText's
 * @param {string} [input.scratchDir] - session scratchpad; required when either form is clipped
 * @param {string} [input.repoRoot] - defaults to the git root above the cwd
 * @param {object} [input.fs] - injectable `{ writeFileSync, existsSync }`
 * @param {Function} [input.random] - injectable suffix generator
 * @returns {{ ok: true, printedContext: string, questionText: string, preview: string, description: string, previewDescription: string, scratchPath: ?string, options: string[], pages?: object[], condensed: boolean, previewCondensed: boolean, lines: number }
 *   | { ok: false, error: { code: string, message: string } }}
 *   printedContext is the three Finding-resolution fields, one line each.
 *   questionText is the question sentence, a blank line, the summary, then
 *   the changed-lines view (each changed line BEFORE / AFTER, ADDED or
 *   REMOVED, one unchanged line either side), then a trailing blank line, and
 *   options its option labels. Over QUESTION_CHAR_BUDGET, or with fullSection,
 *   pages[] pages the whole section: each page `{ page, of, questionText,
 *   options, description }`, Accept only on the last; over budget questionText
 *   is page 1 and condensed is true (#4438). preview is the
 *   change whole or clipped to the line budget; previewCondensed and
 *   previewDescription say which, and lines counts its lines. The scratch
 *   file, a backup only, is written when pages are returned or preview is clipped.
 */
function buildChangePreview(input = {}) {
  const fs = input.fs || nodeFs;
  // Checked as text: Number() reads '1e2' as 100 and '0x1A' as 26 (#3675).
  // #4510: /review-issue's $ISSUE, so owner/repo#N or an issue URL naming this
  // repository is resolved by the preambles' parseIssueArgument.
  const parsedIssue = isIssueNumber(input.issue) ? { issue: Number(input.issue) } : parseIssueArgument(input.issue, repoOptions(input));
  if (parsedIssue && parsedIssue.companion) {
    const { ref, repo } = parsedIssue.companion;
    return fail('COMPANION_ISSUE', `${ref} belongs to ${repo}, not to this repository: a change preview is for this repository's issues only.`);
  }
  if (!parsedIssue || !parsedIssue.issue) return fail('INVALID_ISSUE', `An issue number is required; got ${String(input.issue).slice(0, 20)}.`);
  const { issue } = parsedIssue;
  const budget = input.budget === undefined ? DEFAULT_BUDGET : Number(input.budget);
  if (!Number.isInteger(budget) || budget < MIN_BUDGET) {
    return fail('INVALID_BUDGET', `The line budget must be an integer of at least ${MIN_BUDGET}; got ${input.budget}.`);
  }

  const repoRoot = input.repoRoot ? path.resolve(input.repoRoot) : findRepoRoot(process.cwd(), fs);
  const scratchDir = input.scratchDir ? path.resolve(input.scratchDir) : null;
  if (scratchDir && isInside(repoRoot, scratchDir)) {
    return fail('SCRATCH_IN_REPO', `Scratch directory ${input.scratchDir} is inside the repository root ${repoRoot}; use the session scratchpad.`);
  }

  const checked = checkSummary(input.summary);
  if (checked.error) return checked.error;
  const { summary } = checked;
  const named = checkCriterion(input.criterion);
  if (named.error) return named.error;
  const sentence = questionSentence(issue, named.criterion);
  const detailed = checkDetail(input.detail);
  if (detailed.error) return detailed.error;
  const printedContext = printedFields(issue, named.criterion, detailed.detail);
  const before = normalize(input.before);
  const after = normalize(input.after);
  const whole = fullPreview(summary, before, after);
  const wholeLines = whole.split('\n').length;
  // Each form has its own budget (#4396): questionText characters, preview lines.
  const changesQuestion = `${sentence}\n\n${summary}\n\n${changesView(before, after)}${TRAILING_BLANK}`;
  const changesOverBudget = changesQuestion.length > QUESTION_CHAR_BUDGET;
  const previewCondensed = wholeLines > budget;
  // The default is the changed-lines view; pages carry the full section when
  // asked for, or when the view is itself over the budget (#4438).
  let pages = null;
  if (changesOverBudget || input.fullSection === true) {
    const paged = pageSection(sentence, summary, before, after);
    if (paged.error) return paged.error;
    pages = paged.pages;
  }
  const questionText = changesOverBudget ? pages[0].questionText : changesQuestion;
  const options = changesOverBudget ? pages[0].options : CHANGES_OPTIONS;
  const condensed = changesOverBudget;
  const result = { ok: true, printedContext, questionText, options, preview: whole, description: SHOWN, previewDescription: SHOWN, scratchPath: null, condensed, previewCondensed, lines: wholeLines };
  if (pages) result.pages = pages;
  if (!previewCondensed && pages === null) return result;

  if (!scratchDir) {
    return fail('SCRATCH_DIR_REQUIRED', 'The change is over the question\'s character budget or the preview\'s line budget; a scratch directory is required for the complete text.');
  }
  const suffix = (input.random || (() => crypto.randomBytes(4).toString('hex')))();
  const scratchPath = path.join(scratchDir, `.tmp-${issue}-change-${suffix}.md`);
  try {
    fs.writeFileSync(scratchPath, `# Proposed change for #${issue}\n\n${whole}\n`, 'utf8');
  } catch (e) {
    return fail('SCRATCH_UNWRITABLE', `Cannot write ${scratchPath}: ${e.code || e.message}`);
  }
  const preview = previewCondensed ? clippedPreview(summary, before, after, budget) : whole;
  // The scratch path is named in the preview description only, never in the
  // change text (#3909). The question carries the whole change in pages, so
  // the file is a backup (#4438).
  return {
    ...result,
    preview,
    previewDescription: previewCondensed ? `Change clipped — complete change in ${scratchPath}` : SHOWN,
    scratchPath,
    lines: preview.split('\n').length,
  };
}

const FLAGS = {
  '--issue': 'issue',
  '--criterion-file': 'criterionFile',
  '--detail-file': 'detailFile',
  '--summary-file': 'summaryFile',
  '--before-file': 'beforeFile',
  '--after-file': 'afterFile',
  '--scratch-dir': 'scratchDir',
  '--budget': 'budget',
};
/** Flags that take no value (#4438). */
const SWITCHES = { '--full-section': 'fullSection' };

/**
 * Parse the CLI arguments. Every token must be a known flag followed by its
 * value: a typo such as `--scratchdir` is refused here rather than surfacing
 * later as SCRATCH_DIR_REQUIRED.
 *
 * @param {string[]} argv
 * @returns {{ args: object } | { error: object }}
 */
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (SWITCHES[argv[i]]) { args[SWITCHES[argv[i]]] = true; continue; }
    const key = FLAGS[argv[i]];
    if (!key) return { error: fail('INVALID_ARGS', `Unknown argument ${argv[i]}; expected ${[...Object.keys(FLAGS), ...Object.keys(SWITCHES)].join(', ')}.`) };
    if (i + 1 >= argv.length) return { error: fail('INVALID_ARGS', `${argv[i]} requires a value.`) };
    args[key] = argv[++i];
  }
  return { args };
}

/**
 * CLI entry point. Prints one JSON envelope to stdout — the
 * buildChangePreview() result, or `{ ok: false, error: { code, message } }`
 * with code INVALID_ARGS, FILE_UNREADABLE, INVALID_ISSUE, COMPANION_ISSUE (#4510), INVALID_BUDGET,
 * SUMMARY_REQUIRED, INVALID_SUMMARY, CRITERION_REQUIRED, INVALID_CRITERION,
 * DETAIL_NOT_ONE_CLAUSE, QUESTION_TOO_LONG, SCRATCH_IN_REPO, SCRATCH_DIR_REQUIRED, SCRATCH_UNWRITABLE or INTERNAL (an
 * unexpected throw).
 *
 * @param {string[]} [argv] - arguments after the script path
 * @returns {number} exit code: 0 when the envelope is ok, 1 otherwise
 */
function main(argv = process.argv.slice(2)) {
  const emit = (r) => { process.stdout.write(`${JSON.stringify(r, null, 2)}\n`); return r.ok ? 0 : 1; };
  try {
    return run(argv, emit);
  } catch (e) {
    return emit(fail('INTERNAL', `Unexpected error: ${e && e.message ? e.message : String(e)}`));
  }
}

function run(argv, emit) {
  const parsed = parseArgs(argv);
  if (parsed.error) return emit(parsed.error);
  const { args } = parsed;
  if (!args.afterFile) return emit(fail('INVALID_ARGS', '--after-file is required.'));
  // A named file that cannot be read is an error, never an empty change: an
  // omitted --before-file is the only way to say the section is absent.
  const read = (p) => {
    try { return { text: nodeFs.readFileSync(p, 'utf8') }; } catch (e) { return { error: fail('FILE_UNREADABLE', `Cannot read ${p}: ${e.code || e.message}`) }; }
  };
  const before = args.beforeFile ? read(args.beforeFile) : { text: '' };
  if (before.error) return emit(before.error);
  const after = read(args.afterFile);
  if (after.error) return emit(after.error);
  // No --summary-file reaches buildChangePreview as an absent summary: SUMMARY_REQUIRED.
  const summary = args.summaryFile ? read(args.summaryFile) : { text: undefined };
  if (summary.error) return emit(summary.error);
  // A file, never an argument: the criterion is review-comment text, and a
  // quote in it would break a shell-quoted argument (#4372).
  const criterion = args.criterionFile ? read(args.criterionFile) : { text: undefined };
  if (criterion.error) return emit(criterion.error);
  // No --detail-file is a finding with no detail: printed as `not stated`.
  const detail = args.detailFile ? read(args.detailFile) : { text: undefined };
  if (detail.error) return emit(detail.error);
  return emit(buildChangePreview({
    issue: args.issue,
    criterion: criterion.text,
    detail: detail.text,
    summary: summary.text,
    before: before.text,
    after: after.text,
    budget: args.budget,
    scratchDir: args.scratchDir,
    fullSection: args.fullSection === true,
  }));
}

if (require.main === module) process.exitCode = main();

module.exports = { buildChangePreview, questionSentence, isInside, findRepoRoot, DEFAULT_BUDGET, MIN_BUDGET, QUESTION_CHAR_LIMIT, QUESTION_CHAR_BUDGET, CLIPPED_HEADING, TRAILING_BLANK_LINE, CHANGES_OPTIONS, LAST_PAGE_OPTIONS, EARLIER_PAGE_OPTIONS, main };
