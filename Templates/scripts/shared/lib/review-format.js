// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Shared review format constants, emoji markers, section headers, and regex patterns for deterministic comment formatting and parsing. Exports EMOJI, SECTION_HEADERS, PATTERNS, and formatting helpers. Used by review-finalize.js and resolve-preamble.js.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * Shared Review Format Constants
 */

// ─── Emoji Markers (derived from findings-schema.json) ───

const findingsSchema = require('./findings-schema.json');
const { computeFenceMask } = require('./checkbox-scan.js');
const { normalizeEol } = require('./normalize-eol.js');
const EMOJI = { ...findingsSchema.statusEmoji };

// ─── Section Headers ───

const SECTION_HEADERS = {
  findings: '### Findings',
  autoEvaluated: '#### Auto-Evaluated',
  userEvaluated: '#### User-Evaluated',
  acVerdicts: '### Acceptance Criteria Verdicts',
  suggestions: '### Suggestions',
  recommendation: '### Recommendation',
  strengths: '**Strengths:**',
  concerns: '**Concerns:**',
  recommendations: '**Recommendations:**',
};

// ─── Review Comment Header Patterns ───

// Matches: ## Issue Review #1 — 2026-03-12
// Matches: ## Proposal Review #2 — 2026-03-12
// Matches: ## PRD Review #1 — 2026-03-12
// Matches: ## Test Plan Review #3 — 2026-03-12
const REVIEW_HEADER_PATTERN = /^## (Issue|Proposal|PRD|Test Plan) Review #(\d+)\s*—\s*(\d{4}-\d{2}-\d{2})/m;

// The `**Reviews:** N` body marker review-finalize.js writes (#2880). One
// definition for its readers, which take it through findReviewsMarker, and the
// two locators that insert above it.
//
// Anchored to a whole line: the marker is only ever written as a line of its
// own, and an unanchored match read — and finalize then rewrote — the first
// occurrence anywhere, including one quoted in prose or inline code. `[ \t]`
// rather than `\s` so a match can never run past the end of its line (under the
// `m` flag `\s*$` swallows the following newlines, and a replace would delete
// them); `\r?` so a CRLF body still matches. Non-global, so exec, match and
// replace act on the first standalone line only and carry no lastIndex state.
// Matches: **Reviews:** 3
// Does not match: the issue carries `**Reviews:** 1` in the body
const REVIEWS_MARKER_PATTERN = /^\*\*Reviews:\*\*[ \t]*(\d+)[ \t]*\r?$/m;

/**
 * The first standalone marker line outside every fenced code block (#4612): a
 * line quoted in a fence belongs to the quote, so it is neither read nor
 * incremented.
 *
 * @param {string} [body]
 * @returns {RegExpExecArray|null} REVIEWS_MARKER_PATTERN's match on that line,
 *   `index` being its offset in the whole body
 */
function findReviewsMarker(body) {
  const lines = String(body || '').split('\n');
  const fenced = computeFenceMask(lines);
  let lineStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const match = fenced[i] ? null : REVIEWS_MARKER_PATTERN.exec(lines[i]);
    if (match) {
      match.index += lineStart;
      return match;
    }
    lineStart += lines[i].length + 1;
  }
  return null;
}

// Matches malformed headers: ## Issue Review #undefined — 2026-03-13
const MALFORMED_REVIEW_HEADER_PATTERN = /^## (Issue|Proposal|PRD|Test Plan) Review #(undefined|NaN|null)\s*—\s*(\d{4}-\d{2}-\d{2})/m;

// ─── Review Types ───

const REVIEW_TYPES = {
  'Issue': 'issue',
  'Proposal': 'proposal',
  'PRD': 'prd',
  'Test Plan': 'test-plan',
};

// ─── Finding Line Pattern ───

// Matches: - ✅ Title — evidence
// Matches: - ❌ Title — what's missing
// Matches: - ⚠️ Title — concern
const FINDING_LINE_PATTERN = /^- (✅|❌|⚠️|⊘)\s+(.+?)\s*—\s*(.+)$/;

// ─── Recommendation Pattern ───

// Matches: **Ready for work** — explanation
// Matches: **Needs revision** — explanation
const RECOMMENDATION_PATTERN = /^\*\*(.+?)\*\*\s*—\s*(.*)$/m;

// ─── Named Emoji Exports ───

const EMOJI_PASS = EMOJI.pass;
const EMOJI_WARN = EMOJI.warn;
const EMOJI_FAIL = EMOJI.fail;

// ─── Named Section Exports ───

const SECTION_AUTO_EVALUATED = SECTION_HEADERS.autoEvaluated;
const SECTION_USER_EVALUATED = SECTION_HEADERS.userEvaluated;
const SECTION_RECOMMENDATION = SECTION_HEADERS.recommendation;

// ─── Formatting Functions ───

const EMOJI_MAP = { pass: EMOJI.pass, fail: EMOJI.fail, warn: EMOJI.warn, skip: EMOJI.skip };

function formatFindingLine(status, criterion, evidence) {
  const emoji = EMOJI_MAP[status] || EMOJI.skip;
  return `- ${emoji} ${criterion} — ${evidence}`;
}

// ─── Parsing Functions ───

function parseFindingLines(text) {
  const findings = [];
  const lines = normalizeEol(text).split('\n');
  for (const line of lines) {
    const match = line.match(FINDING_LINE_PATTERN);
    if (match) {
      const emojiChar = match[1];
      let status = 'unknown';
      if (emojiChar === EMOJI.pass) status = 'pass';
      else if (emojiChar === EMOJI.fail) status = 'fail';
      else if (emojiChar === EMOJI.warn) status = 'warn';
      else if (emojiChar === EMOJI.skip) status = 'skip';
      findings.push({ status, criterion: match[2], detail: match[3] });
    }
  }
  return findings;
}

function parseReviewComment(commentBody) {
  // CRLF bodies (GitHub web UI edits) parse as their LF equivalent (#3064).
  commentBody = normalizeEol(commentBody);
  const result = { autoEvaluated: [], userEvaluated: [], recommendation: null };

  // Split into sections
  const autoIdx = commentBody.indexOf(SECTION_HEADERS.autoEvaluated);
  const userIdx = commentBody.indexOf(SECTION_HEADERS.userEvaluated);
  const recIdx = commentBody.indexOf(SECTION_HEADERS.recommendation);

  if (autoIdx !== -1) {
    const endIdx = userIdx !== -1 ? userIdx : (recIdx !== -1 ? recIdx : commentBody.length);
    const section = commentBody.slice(autoIdx, endIdx);
    result.autoEvaluated = parseFindingLines(section);
  }

  if (userIdx !== -1) {
    const endIdx = recIdx !== -1 ? recIdx : commentBody.length;
    const section = commentBody.slice(userIdx, endIdx);
    result.userEvaluated = parseFindingLines(section);
  }

  if (recIdx !== -1) {
    const section = commentBody.slice(recIdx);
    const match = section.match(RECOMMENDATION_PATTERN);
    if (match) {
      result.recommendation = match[1];
    }
  }

  return result;
}

// ─── Verdict Table (#4614) ───

// review-finalize.js writes the verdict table and reads it back on a re-review;
// resolve-preamble.js reads it too, so both split a row with this one helper.

/** Table cells split as GFM splits them: a backslash escapes the next character. */
function tableCells(row) {
  const t = row.trim().replace(/^\|/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\' && i + 1 < t.length) { cur += t[i + 1]; i++; continue; }
    if (t[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += t[i];
  }
  if (cur.trim() !== '') cells.push(cur.trim());
  return cells;
}

/**
 * The verdict table's rows in a review comment, each as its cells: index,
 * status emoji, criterion, phase, evidence. Only rows under the table's own
 * heading count, so the Repairs table and a quoted row are never read.
 *
 * @param {string} body - Review comment body
 * @returns {string[][]}
 */
function acVerdictRows(body) {
  const rows = [];
  let inTable = false;
  for (const line of normalizeEol(String(body || '')).split('\n')) {
    if (/^#{2,4}\s/.test(line)) inTable = line.trim() === SECTION_HEADERS.acVerdicts;
    else if (inTable && /^\|\s*\d+\s*\|/.test(line)) rows.push(tableCells(line));
  }
  return rows;
}

// An acceptance criterion has no criterion id, so its verdict finding is named
// by its index. resolve-preamble.js writes the id and accept-classifier.js
// holds by it, so both take the shape from here.
const acVerdictId = (index) => `ac-verdict-${Number(index)}`;
const AC_VERDICT_ID_PATTERN = /^ac-verdict-\d+$/;

// ─── Finding Criterion Id (#3544) ───

// review-finalize.js appends a finding's criterion id to its line as a hidden
// marker; resolve-preamble.js reads it back, so /resolve-review classifies by
// id. Which criteria are auto-fixable is data: .claude/metadata/review-repairs.json
// (the retired AUTO_FIXABLE_CRITERIA list lives on there).
// Flat character class, no nested quantifier (security/detect-unsafe-regex).
const FINDING_ID_PATTERN = /\s*<!-- id: ([a-z0-9][a-z0-9-]*) -->\s*$/;

// ─── Criterion Name Key (#3624) ───

/**
 * A criterion display name reduced to a comparable key: lower-cased, each run
 * of non-alphanumerics collapsed to one space, trimmed. One review cycle
 * matches names in two places — review-finalize.js (advisory criteria) and
 * resolve-preamble.js (name → criterion id) — and both must reduce a name the
 * same way, so both import this one helper rather than keeping copies.
 *
 * @param {string} [name]
 * @returns {string}
 */
function criterionNameKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

module.exports = {
  EMOJI,
  EMOJI_PASS,
  EMOJI_WARN,
  EMOJI_FAIL,
  SECTION_HEADERS,
  SECTION_AUTO_EVALUATED,
  SECTION_USER_EVALUATED,
  SECTION_RECOMMENDATION,
  REVIEW_HEADER_PATTERN,
  REVIEWS_MARKER_PATTERN,
  findReviewsMarker,
  MALFORMED_REVIEW_HEADER_PATTERN,
  REVIEW_TYPES,
  FINDING_LINE_PATTERN,
  RECOMMENDATION_PATTERN,
  FINDING_ID_PATTERN,
  criterionNameKey,
  acVerdictRows,
  acVerdictId,
  AC_VERDICT_ID_PATTERN,
  formatFindingLine,
  parseReviewComment,
};

if (require.main === module) {
  console.log('review-format.js — no standalone execution');
}
