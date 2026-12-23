#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Consolidate all review cleanup into a single script call. Updates issue body metadata (review count, reviewed-by), formats and posts the review comment with findings, and assigns labels (reviewed/pending) to the reviewed issue only — never to its sub-issues (#2869).
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

// Spawns bounded via lib/exec.js (#2469) — aliased to the original name
// so call sites are unchanged.
const { execTimedAsync } = require('./lib/exec.js');
const fs = require('fs');
const path = require('path');

// #4090: every gh command here runs through this one executor, which refuses
// a mutation inside an idpf-implementer run before it spawns (a rejection,
// as a failed spawn would be).
const { guardGhCommand } = require('./lib/gh.js');
async function execAsync(cmd, opts) {
  guardGhCommand(cmd, { spawnFns: [execTimedAsync], source: 'review-finalize.js' });
  return execTimedAsync(cmd, opts);
}
const EXEC_OPTS = { encoding: 'utf-8' };

// ─── Shared Constants ───

const crypto = require('crypto');
const {
  EMOJI, SECTION_HEADERS, REVIEW_TYPES, findReviewsMarker, REVIEW_HEADER_PATTERN,
  FINDING_LINE_PATTERN, FINDING_ID_PATTERN, criterionNameKey, acVerdictRows,
} = require('./lib/review-format');
const { normalizeEol } = require('./lib/normalize-eol.js');
// The hidden statuses line a delta re-review carries (#4519), one definition
// shared with the readers in review-state.js and resolve-preamble.js.
const { formatReviewStatusesMarker, readReviewStatusesMarker } = require('./review-state.js');
// The name → criterion id index /resolve-review reads findings with (#4613).
const { criterionNameIndex } = require('./resolve-preamble.js');
// The /work Step 4c parser, reused so "declared" means here exactly what the
// gate that consumes the declaration will read (#2891). No second parser.
const { parseDeclaredScope, escapeTableCell } = require('./scope-drift-check.js');
const { extractAcceptanceCriteria } = require('./lib/checkbox-scan.js');
// The issue-argument parser review-preamble.js and resolve-preamble.js use
// (#3600, #4217), so both halves of one review cycle read $ISSUE identically (#4263).
const { parseIssueArgument, companionIssueError } = require('./lib/issue-ref-match.js');
const { computeReviewHash, writeReviewHash } = require('./lib/review-body-hash.js');
const { classifyMarker } = require('./lib/prior-art-marker.js');
// The reviewer labels the closing roster prints (#3807) — one table, so the
// comment and the roster name a reviewer identically.
const { REVIEWER_LABELS, formatReviewerLabel, reviewerLabel } = require('./lib/review-roster.js');
const { SPAWN_LABEL } = require('./lib/agent-override.js');

// Header verb per review type, inverted from REVIEW_TYPES rather than copied
// (#2594). REVIEW_TYPES is the same table REVIEW_HEADER_PATTERN's alternation
// is built from, so deriving the verb here means the header we *write* and the
// header /resolve-review *reads* cannot drift apart. A second hand-maintained
// copy would reintroduce exactly the divergence this fixes.
const REVIEW_VERBS = Object.fromEntries(
  Object.entries(REVIEW_TYPES).map(([verb, type]) => [type, verb])
);

// Every issue-shaped type (bug/enhancement/story/epic/generic) and any
// unrecognized or absent value resolves here — which is the header every
// review carried before this change, so existing behavior is preserved.
const DEFAULT_REVIEW_VERB = 'Issue';

function reviewVerb(type) {
  return (typeof type === 'string' && REVIEW_VERBS[type]) || DEFAULT_REVIEW_VERB;
}

const TYPE_LABELS = {
  bug: 'Bug',
  enhancement: 'Enhancement',
  story: 'Story',
  epic: 'Epic',
  generic: 'Generic',
  // prd / proposal / test-plan draw their label from the same inverted table
  // that drives the header, so `**Type:**` and the header verb cannot disagree.
  ...REVIEW_VERBS,
};

// ─── Argument Parsing ───

function parseArgs(args) {
  let issue = null;
  let findingsFile = null;
  // Optional (#3807): who ran this review, written into the comment. A key
  // (`dispatched`/`inline`) or the full label; anything else is refused rather
  // than recorded as an unknown reviewer.
  let reviewer = null;
  // Optional (#4566): the `(model, effort)` the reviewer's spawn description
  // named (`spawnLabels` on the planned request). The comment's Reviewer line
  // names a dispatched reviewer with it; without it the line says no model was recorded.
  let spawnLabel = null;
  let spawnLabelGiven = false;

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '-F') {
      findingsFile = args[i + 1] || null;
      i += 2;
    } else if (arg === '--reviewer') {
      const value = args[i + 1];
      reviewer = formatReviewerLabel(value);
      if (!reviewer) {
        return { error: { code: 'INVALID_REVIEWER', message: `--reviewer must be one of: ${Object.keys(REVIEWER_LABELS).join(', ')} (or its label: ${Object.values(REVIEWER_LABELS).join(', ')}); got ${value === undefined ? 'nothing' : `"${value}"`}.` } };
      }
      i += 2;
    } else if (arg === '--spawn-label') {
      const value = args[i + 1];
      if (typeof value !== 'string' || !SPAWN_LABEL.test(value)) {
        return { error: { code: 'INVALID_SPAWN_LABEL', message: `--spawn-label must be a "(model, effort)" pair such as "(sonnet, medium)"; got ${value === undefined ? 'nothing' : `"${value}"`}.` } };
      }
      spawnLabel = value;
      spawnLabelGiven = true;
      i += 2;
    } else {
      // An issue number, or owner/repo#N or an issue URL naming this
      // repository; one naming another repository is a companion issue,
      // refused as the preambles refuse it (#4263).
      const parsed = parseIssueArgument(arg);
      if (parsed && parsed.companion) {
        return { error: companionIssueError(parsed.companion, 'review-finalize.js') };
      }
      if (!parsed) {
        return { error: { code: 'INVALID_ARGUMENT', message: `Invalid issue number: "${arg}". Must be a positive integer, owner/repo#N or an issue URL naming this repository.` } };
      }
      issue = parsed.issue;
      i += 1;
    }
  }

  if (issue === null) {
    return { error: { code: 'MISSING_ARGUMENT', message: 'No issue number provided. Usage: node review-finalize.js <issue> -F <findings.json>' } };
  }
  if (!findingsFile) {
    return { error: { code: 'MISSING_FINDINGS_FILE', message: 'No findings file specified. Use -F <path>.' } };
  }

  if (spawnLabelGiven) {
    if (reviewer !== REVIEWER_LABELS.dispatched) {
      return { error: { code: 'INVALID_SPAWN_LABEL', message: '--spawn-label names a dispatched reviewer\'s model and effort: it needs --reviewer dispatched.' } };
    }
    reviewer = reviewerLabel('dispatched', spawnLabel);
  }

  return { issue, findingsFile, reviewer };
}

// ─── Findings File Parsing ───

function parseFindingsFile(filePath) {
  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  if (!fs.existsSync(filePath)) {
    return { error: { code: 'FILE_NOT_FOUND', message: `Findings file not found: ${filePath}` } };
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(raw);
    return { data };
  } catch (e) {
    return { error: { code: 'INVALID_JSON', message: `Failed to parse findings file: ${e.message}` } };
  }
}

// ─── Findings Normalization (#1828) ───

/**
 * Normalize alternate field names to the canonical schema before validation.
 * Accepts common aliases the AI may produce when the schema isn't explicit.
 * Mutates and returns the same object.
 */
function normalizeFindings(data) {
  if (!data || typeof data !== 'object') return data;

  // Top-level field aliases (from findings-schema.json alternateFields)
  const alternates = findingsSchema.alternateFields || {};
  for (const [alt, canonical] of Object.entries(alternates)) {
    if (data[alt] !== undefined && data[canonical] === undefined) {
      data[canonical] = data[alt];
      delete data[alt];
    }
  }

  // criteria → findings structure transformation
  if (data.criteria && !data.findings) {
    const autoEvaluated = [];
    const userEvaluated = [];

    // criteria.common: keyed object → autoEvaluated array
    if (data.criteria.common && typeof data.criteria.common === 'object') {
      for (const [id, entry] of Object.entries(data.criteria.common)) {
        autoEvaluated.push({
          id,
          criterion: entry.name || entry.criterion || id,
          status: entry.status || entry.result || 'skip',
          evidence: entry.evidence || '',
        });
      }
    }

    // criteria.typeSpecific: keyed object → autoEvaluated array (appended)
    if (data.criteria.typeSpecific && typeof data.criteria.typeSpecific === 'object') {
      for (const [id, entry] of Object.entries(data.criteria.typeSpecific)) {
        autoEvaluated.push({
          id,
          criterion: entry.name || entry.criterion || id,
          status: entry.status || entry.result || 'skip',
          evidence: entry.evidence || '',
        });
      }
    }

    // criteria.extensions: keyed object → every entry is appended to autoEvaluated
    // (userEvaluated is not populated by this transformation)
    if (data.criteria.extensions && typeof data.criteria.extensions === 'object') {
      for (const [id, entry] of Object.entries(data.criteria.extensions)) {
        autoEvaluated.push({
          id,
          criterion: entry.name || entry.criterion || id,
          status: entry.status || entry.result || 'skip',
          evidence: entry.evidence || '',
        });
      }
    }

    data.findings = { autoEvaluated, userEvaluated };
    delete data.criteria;
  }

  // Normalize finding entry field aliases (from findings-schema.json alternateFields)
  if (data.findings && typeof data.findings === 'object') {
    for (const key of ['autoEvaluated', 'userEvaluated']) {
      const arr = data.findings[key];
      if (Array.isArray(arr)) {
        for (const entry of arr) {
          for (const [alt, canonical] of Object.entries(alternates)) {
            if (entry[alt] !== undefined && entry[canonical] === undefined) {
              entry[canonical] = entry[alt];
              delete entry[alt];
            }
          }
        }
      }
    }
  }

  // Normalize recommendation shorthand values (#1958)
  if (typeof data.recommendation === 'string') {
    const RECOMMENDATION_ALIASES = {
      'ready': 'Ready for work',
      'minor': 'Needs minor revision',
      'revision': 'Needs revision',
      'rework': 'Needs major rework',
    };
    const lower = data.recommendation.toLowerCase().trim();
    if (RECOMMENDATION_ALIASES[lower]) {
      data.recommendation = RECOMMENDATION_ALIASES[lower];
    }
  }

  return data;
}

// ─── Findings Validation (#1825) ───

const findingsSchema = require('./lib/findings-schema.json');
const REQUIRED_FIELDS = findingsSchema.required;

function validateFindings(findings) {
  if (!findings || typeof findings !== 'object') {
    return {
      ok: false,
      error: {
        code: 'INVALID_FINDINGS',
        message: 'Findings data is null or not an object',
        missingFields: REQUIRED_FIELDS,
      },
    };
  }

  const missing = [];
  for (const field of REQUIRED_FIELDS) {
    if (findings[field] === undefined || findings[field] === null) {
      missing.push(field);
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_FINDINGS',
        message: `Findings JSON is missing required fields: ${missing.join(', ')}. Expected schema: { issue, title, reviewNumber, type, findings: { autoEvaluated: [], userEvaluated: [] }, recommendation }`,
        missingFields: missing,
      },
    };
  }

  return { ok: true };
}

// ─── Body Metadata Update ───

function updateBodyReviewCount(body) {
  if (!body) return '**Reviews:** 1\n';

  // Only a standalone marker line counts (#2880), outside every code fence
  // (#4612). A marker quoted in prose or a fence is left exactly as written;
  // with no such line, one is appended below. Only the digits change, so the
  // line keeps its own spacing and line ending.
  const match = findReviewsMarker(body);
  if (match) {
    const line = match[0].replace(match[1], String(parseInt(match[1], 10) + 1));
    return body.slice(0, match.index) + line + body.slice(match.index + match[0].length);
  }

  // Append Reviews field at end
  return body.trimEnd() + '\n**Reviews:** 1\n';
}

// ─── Files-to-modify Post-condition (#2891) ───

// The types rule 09 § 2a-ii runs for (Bug, Enhancement, Story; NOT epic).
const FILES_TO_MODIFY_TYPES = new Set(['bug', 'enhancement', 'story']);

/**
 * Report whether the body finalize read carries an authored declaration.
 *
 * Rule 09 § 2a-ii (b) writes `**Files to modify:**` into the body before this
 * script runs, and is model-executed: nothing returned an outcome, so a skipped
 * write was silent and surfaced only later as a /work Step 4c halt or an
 * `undeclared` concurrency classification (#2888, #2882, #3239). This checks
 * the post-condition from the body itself — never whether the step "ran".
 *
 * Declared means `parseDeclaredScope(body).authoredPaths` is non-empty, the
 * same scope the always-protected guard reads, so a `### Files Changed`
 * section, inline header text, or a header naming no backticked path all
 * count as missing.
 *
 * @param {{ type: string, body: string|null }} params - `body` null when the
 *   read failed.
 * @returns {{ filesToModifyMissing: boolean|null }} null for an out-of-scope
 *   type or an unread body: unknown is not missing.
 */
function checkFilesToModify({ type, body }) {
  if (!FILES_TO_MODIFY_TYPES.has(type) || typeof body !== 'string') {
    return { filesToModifyMissing: null };
  }
  const { authoredPaths } = parseDeclaredScope(body);
  return { filesToModifyMissing: !(authoredPaths && authoredPaths.length > 0) };
}

// ─── Acceptance-criteria Coverage (#3541) ───

// Issue-shaped types carry acceptance criteria; prd/proposal/test-plan are
// reviewed by their own commands and never reach this check.
const AC_COVERAGE_TYPES = new Set(['bug', 'enhancement', 'story', 'epic', 'generic']);
const AC_STATUSES = new Set(['pass', 'warn', 'fail', 'gate']);
const AC_PHASES = new Set(['implementation', 'review', 'release']);

/** Comparable criterion text: no markdown emphasis or code ticks, one space, lower case. */
function normalizeAcText(text) {
  return String(text == null ? '' : text)
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Does `acVerdicts` cover every acceptance criterion in the body, one verdict
 * each? Matched by 1-based index plus normalized text, so a verdict for the
 * wrong criterion at a real index counts that index missing AND the entry
 * extra. A review that sampled the criteria is rejected here, before any
 * comment, label or `**Reviews:**` write (#3541; ordering per #3374/#3401).
 *
 * @param {{ type: string, body: string|null, acVerdicts: object[]|undefined }} params
 * @returns {{ ok: boolean, checked: boolean, criteriaCount: number, sectionFound: boolean,
 *   missing: number[], extra: number[], invalid: number[], error?: object }}
 */
function checkAcCoverage({ type, body, acVerdicts }) {
  const skipped = { ok: true, checked: false, criteriaCount: 0, sectionFound: false, missing: [], extra: [], invalid: [] };
  if (!AC_COVERAGE_TYPES.has(type) || typeof body !== 'string') return skipped;

  const { items, sectionFound } = extractAcceptanceCriteria(body);
  const verdicts = Array.isArray(acVerdicts) ? acVerdicts : [];
  const covered = new Set();
  const extra = [];
  const invalid = [];

  for (const v of verdicts) {
    const index = Number(v && v.index);
    const item = Number.isInteger(index) && index >= 1 ? items[index - 1] : undefined;
    if (!item || covered.has(index) || normalizeAcText(item.text) !== normalizeAcText(v.text)) {
      extra.push(Number.isFinite(index) ? index : v && v.index);
      continue;
    }
    covered.add(index);
    if (!AC_STATUSES.has(v.status) || !AC_PHASES.has(v.phase)) invalid.push(index);
  }
  const missing = items.map((_, i) => i + 1).filter((i) => !covered.has(i));

  const result = { ok: true, checked: true, criteriaCount: items.length, sectionFound, missing, extra, invalid };
  if (missing.length === 0 && extra.length === 0 && invalid.length === 0) return result;

  const parts = [];
  if (missing.length) parts.push(`missing verdicts for criteria ${missing.join(', ')}`);
  if (extra.length) parts.push(`verdicts matching no criterion at index ${extra.join(', ')}`);
  if (invalid.length) parts.push(`unknown status or phase at index ${invalid.join(', ')}`);
  return {
    ...result,
    ok: false,
    error: {
      code: 'AC_COVERAGE_INCOMPLETE',
      message: `acVerdicts does not cover the ${items.length} acceptance criteria in the body of the issue: ${parts.join('; ')}. ` +
        'Record one verdict per criterion (index, text as written, status pass|warn|fail|gate, phase, evidence) and re-run. Nothing was posted.',
      missing,
      extra,
      invalid,
    },
  };
}

// Not a `- <emoji> criterion — evidence` line, so resolve-preamble.js does not
// parse it as a finding; and never the bare header shape, so it cannot be
// mistaken for a declaration if pasted into a body.
const FILES_TO_MODIFY_MISSING_LINE =
  '⚠️ No top-level `Files to modify:` / `Files:` block with backticked paths was in the issue body at finalize — ' +
  'rule 09 § 2a-ii (b) did not leave one. /work Step 4c has no authored scope to compare against.';

// ─── Comment Formatting ───

/**
 * The hidden criterion-id marker on a finding line (#3544): resolve-preamble.js
 * reads it back so /resolve-review classifies by id, not display name. Empty
 * when the finding carries no well-formed id.
 */
function findingIdMarker(f) {
  // Flat class, no nested quantifier (security/detect-unsafe-regex).
  return f && typeof f.id === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(f.id) ? ` <!-- id: ${f.id} -->` : '';
}

// An advisory criterion's warning (#3587), marked after the evidence so the
// criterion name resolve-preamble.js parses back is unchanged.
function advisoryMarker(f) {
  return f && f.advisory === true ? ' (advisory)' : '';
}

const AC_VERDICTS_HEADER = SECTION_HEADERS.acVerdicts;

/** A table cell: one line, backslashes then pipes escaped (#4362). */
const cell = escapeTableCell;

// ─── Delta Re-review (#4519) ───
//
// A re-review compares itself with the previous review of the same kind on the
// issue: a criterion or acceptance-criterion verdict passing in both is counted
// on one line instead of restated. The statuses compared come from the previous
// comment's hidden `review-statuses` line, or — for a full-format comment, which
// has none — from its finding lines and verdict table.

const STATUS_BY_EMOJI = Object.fromEntries(Object.entries(EMOJI).map(([status, emoji]) => [emoji, status]));

/** A finding's comparison key: its criterion id, else its display name's key. */
function findingKey(f) {
  if (f && typeof f.id === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(f.id)) return f.id;
  return `name:${criterionNameKey(f && f.criterion)}`;
}

/** A status safe to record: a known status, else `unknown`. */
function recordedStatus(status) {
  return typeof status === 'string' && Object.prototype.hasOwnProperty.call(EMOJI, status) ? status : 'unknown';
}

/** A verdict's recorded value: its status and a short hash of its criterion text. */
function acStatusKey(status, text) {
  const hash = crypto.createHash('sha256').update(normalizeAcText(text)).digest('hex').slice(0, 8);
  return `${recordedStatus(status)}:${hash}`;
}

/** The statuses a review records for the next one to compare against. */
function reviewStatuses(findings) {
  const f = (findings && findings.findings) || {};
  const criteria = {};
  for (const x of [...(f.autoEvaluated || []), ...(f.userEvaluated || [])]) {
    if (x) criteria[findingKey(x)] = recordedStatus(x.status);
  }
  const ac = {};
  for (const v of Array.isArray(findings && findings.acVerdicts) ? findings.acVerdicts : []) {
    const index = Number(v && v.index);
    if (Number.isInteger(index) && index >= 1) ac[String(index)] = acStatusKey(v.status, v.text);
  }
  return { criteria, ac };
}

/** The statuses a full-format comment shows: its finding lines and verdict rows. */
function parseCommentStatuses(body) {
  const criteria = {};
  const ac = {};
  for (const line of normalizeEol(String(body || '')).split('\n')) {
    const m = line.match(FINDING_LINE_PATTERN);
    if (m) {
      const idMatch = m[3].match(FINDING_ID_PATTERN);
      criteria[findingKey({ id: idMatch ? idMatch[1] : undefined, criterion: m[2] })] = recordedStatus(STATUS_BY_EMOJI[m[1]]);
    }
  }
  for (const [index, emoji, text] of acVerdictRows(body)) {
    ac[String(Number(index))] = acStatusKey(STATUS_BY_EMOJI[emoji], text);
  }
  return { criteria, ac };
}

/**
 * The previous review of this kind among the issue's comments (the highest
 * numbered `## <Verb> Review #N` for this review's verb) with the statuses it
 * recorded; null when there is none, so the review is a first review.
 *
 * @param {Array<{body: string}>} comments
 * @param {string} type - the findings `type`, which decides the header verb
 * @returns {{reviewNumber: number, statuses: {criteria: object, ac: object}}|null}
 */
/**
 * The review header a comment opens with, or null. Only the first line counts:
 * finalize writes the header there, and a comment quoting a review further
 * down is not a review — never compared against, never minimized.
 */
function openingReviewHeader(c) {
  const body = c && typeof c.body === 'string' ? c.body : '';
  return normalizeEol(body).split('\n', 1)[0].match(REVIEW_HEADER_PATTERN);
}

function priorReviewFrom(comments, type) {
  const verb = reviewVerb(type);
  let latest = null;
  for (const c of Array.isArray(comments) ? comments : []) {
    const body = c && typeof c.body === 'string' ? c.body : '';
    const m = openingReviewHeader(c);
    if (!m || m[1] !== verb) continue;
    const reviewNumber = parseInt(m[2], 10);
    if (!latest || reviewNumber >= latest.reviewNumber) latest = { reviewNumber, body };
  }
  if (!latest) return null;
  return { reviewNumber: latest.reviewNumber, statuses: readReviewStatusesMarker(latest.body) || parseCommentStatuses(latest.body) };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * The per-AC verdict table (#3541) as comment lines; `[]` when there are no
 * verdicts. Non-pass rows (fail, warn, gate) first, each group in index order.
 * With `prior` (#4519), a verdict passing in both reviews over the same
 * criterion text is counted on one line, not listed.
 */
function formatAcVerdictTable(acVerdicts, prior = null) {
  if (!Array.isArray(acVerdicts) || acVerdicts.length === 0) return [];
  const byIndex = (a, b) => (Number(a.index) || 0) - (Number(b.index) || 0);
  const carried = (v) => Boolean(prior) && v.status === 'pass'
    && prior.statuses.ac[String(Number(v.index))] === acStatusKey('pass', v.text);
  const nonPass = acVerdicts.filter((v) => v && v.status !== 'pass').sort(byIndex);
  const pass = acVerdicts.filter((v) => v && v.status === 'pass' && !carried(v)).sort(byIndex);
  const carriedCount = acVerdicts.filter((v) => v && carried(v)).length;
  const lines = [AC_VERDICTS_HEADER, ''];
  if (nonPass.length + pass.length > 0) {
    lines.push('| # | Status | Criterion | Phase | Evidence |', '|---|---|---|---|---|');
    for (const v of [...nonPass, ...pass]) {
      const emoji = EMOJI[v.status] || EMOJI.skip;
      lines.push(`| ${cell(v.index)} | ${emoji} | ${cell(v.text)} | ${cell(v.phase)} | ${cell(v.evidence)} |`);
    }
    lines.push('');
  }
  if (prior) {
    lines.push(`${EMOJI.pass} ${plural(carriedCount, 'acceptance-criteria verdict passes', 'acceptance-criteria verdicts pass')} as in review #${prior.reviewNumber} and ${carriedCount === 1 ? 'is' : 'are'} not repeated.`);
    lines.push('');
  }
  return lines;
}

const REPAIRS_HEADER = '### Repairs';

/** The pre-finalize repairs table (#3544) as comment lines; `[]` when none. */
function formatRepairsTable(repairs) {
  if (!Array.isArray(repairs) || repairs.length === 0) return [];
  const lines = [REPAIRS_HEADER, '', '| Criterion | Result | Before | After |', '|---|---|---|---|'];
  for (const r of repairs) {
    if (!r) continue;
    const before = typeof r.before === 'string' && r.before.trim() ? cell(r.before) : '(absent)';
    lines.push(`| \`${cell(r.criterion)}\` | ✅ repaired | ${before} | ${cell(r.after)} |`);
  }
  lines.push('');
  return lines;
}

function formatReviewComment(findings, options = {}) {
  const date = new Date().toISOString().slice(0, 10);
  const typeLabel = TYPE_LABELS[findings.type] || findings.type || 'Generic';
  const extensions = findings.extensions && findings.extensions.length > 0
    ? findings.extensions.join(', ')
    : 'None';

  // The previous review of this kind (priorReviewFrom), or null for a first
  // review, which keeps the full format (#4519).
  const prior = options.prior && options.prior.statuses ? options.prior : null;

  const lines = [];
  lines.push(`## ${reviewVerb(findings.type)} Review #${findings.reviewNumber} — ${date}`);
  lines.push('');
  lines.push(`**Issue:** #${findings.issue} — ${findings.title}`);
  lines.push(`**Type:** ${typeLabel}`);
  lines.push(`**Total Reviews:** ${findings.reviewNumber}`);
  lines.push(`**Extensions Applied:** ${extensions}`);
  if (options.reviewer) lines.push(`**Reviewer:** ${options.reviewer}`);
  if (findings.priorArtVerdict) lines.push(`**Prior-Art Verdict:** ${findings.priorArtVerdict}`);
  if (prior) lines.push(`**Compared with:** review #${prior.reviewNumber} — what passes in both is counted, not repeated`);
  lines.push('');
  if (options.filesToModifyMissing === true) {
    lines.push(FILES_TO_MODIFY_MISSING_LINE);
    lines.push('');
  }
  lines.push(SECTION_HEADERS.findings);
  lines.push('');

  // Delta re-review (#4519): a criterion passing here and in the previous
  // review is counted on one line, not restated. The count line never takes
  // the `- <emoji> criterion — evidence` finding shape, so no parser reads it
  // as a finding.
  const autoFindings = (findings.findings && findings.findings.autoEvaluated) || [];
  const userFindings = (findings.findings && findings.findings.userEvaluated) || [];
  const carried = (f) => Boolean(prior) && Boolean(f) && f.status === 'pass' && prior.statuses.criteria[findingKey(f)] === 'pass';
  if (prior) {
    const n = [...autoFindings, ...userFindings].filter(carried).length;
    lines.push(`${EMOJI.pass} ${plural(n, 'criterion passes', 'criteria pass')} as in review #${prior.reviewNumber} and ${n === 1 ? 'is' : 'are'} not repeated.`);
    lines.push('');
  }

  for (const [header, list] of [[SECTION_HEADERS.autoEvaluated, autoFindings], [SECTION_HEADERS.userEvaluated, userFindings]]) {
    lines.push(header);
    const shown = list.filter((f) => !carried(f));
    if (shown.length === 0) {
      lines.push(list.length === 0 ? '- (none)' : '- (no changes)');
    } else {
      for (const f of shown) {
        const emoji = EMOJI[f.status] || EMOJI.skip;
        lines.push(`- ${emoji} ${f.criterion} — ${f.evidence}${advisoryMarker(f)}${findingIdMarker(f)}`);
      }
    }
    lines.push('');
  }

  // Per-AC verdicts (#3541): one row per acceptance criterion, non-pass rows
  // first so the criteria that need attention lead. Table rows never match the
  // `- <emoji> criterion — evidence` finding shape; resolve-preamble.js reads
  // the warn and fail rows from the table itself (#4614).
  lines.push(...formatAcVerdictTable(findings.acVerdicts, prior));

  // Pre-finalize repairs (#3544): what the review wrote itself, into the body or
  // as a new title, which writes no body (#4615) — before and after, so each can
  // be reverted. Table rows, not finding lines.
  lines.push(...formatRepairsTable(findings.repairs));

  // Suggestions (#2717)
  //
  // Findings that are not criteria: they carry no `status`, so they cannot be
  // classified, and before this they were accepted by the schema and dropped
  // without trace. Rendered between Findings and Recommendation so a parser
  // reading by section header finds them outside the recommendation block.
  //
  // Guarded on Array.isArray AND length, NOT modeled on `extensions` above:
  // that one falls back to the literal 'None' and pushes its line
  // unconditionally, which here would emit a heading over a placeholder — the
  // empty section this must never produce. Absent, empty, and non-array all
  // push nothing at all.
  const suggestions = Array.isArray(findings.suggestions) ? findings.suggestions : [];
  if (suggestions.length > 0) {
    lines.push(SECTION_HEADERS.suggestions);
    lines.push('');
    for (const s of suggestions) lines.push(`- ${s}`);
    lines.push('');
  }

  // Recommendation
  lines.push(SECTION_HEADERS.recommendation);
  lines.push(`**${findings.recommendation}** — ${findings.recommendationReason || ''}`);

  // What this review recorded, for the next re-review to compare against —
  // the counted passes are not listed, so they are read from here (#4519).
  if (prior) {
    lines.push('');
    lines.push(formatReviewStatusesMarker(reviewStatuses(findings)));
  }

  return lines.join('\n');
}

// ─── Label Determination ───

/**
 * The LABEL predicate. Deliberately looser than the GATE predicate in
 * review-ac-checkoff.js, which tests startsWith('Ready for') (#2694).
 *
 * They disagree on exactly one value: `Ready with minor revisions` earns the
 * `reviewed` label here — it HAS been reviewed — but must not earn the
 * `PRD reviewed` gate, because it is not yet decomposable. Do not unify them;
 * unifying either way trades one correct behavior for a broken one.
 * Rationale: Construction/Design-Decisions/2026-08-30-review-clean-predicates-diverge-deliberately.md
 */
function determineLabel(recommendation) {
  if (!recommendation) return 'pending';
  return recommendation.startsWith('Ready') ? 'reviewed' : 'pending';
}

// Recommendations that say the issue must change before work: a repair can
// never outrank them.
const BLOCKING_RECOMMENDATIONS = new Set(['Needs revision', 'Needs major rework']);

const READY_RECOMMENDATION = 'Ready for work';

// The recommendation a repaired review is lowered to when a problem remains (#4215).
const MINOR_REVISION_RECOMMENDATION = 'Needs minor revision';

/**
 * Criterion ids and name keys (criterionNameKey) forming one advisory set.
 * @typedef {{ ids: Set<string>, names: Set<string> }} AdvisorySet
 */

/**
 * One issue type's advisory criteria — its always-advisory set. The #3609
 * conditional set is retired (#3645): charter-scope.js returns no verdict, so
 * a charter-alignment warning blocks like any other.
 * @typedef {AdvisorySet} TypeAdvisorySet
 */

/**
 * The advisory criteria for every type, as loadAdvisoryCriteria returns them.
 * @typedef {{ ids: Set<string>, names: Set<string>, byType: Object<string, TypeAdvisorySet> }} AdvisoryCriteria
 */

/**
 * The criteria review-criteria.json marks `advisory: true` (#3587), by id and
 * by name, keyed by issue type (#3594): `byType[type]` holds only that type's
 * advisory criteria, so a criterion advisory for one type is never advisory
 * for another. `ids`/`names` are the union of the always-advisory
 * criteria across types, kept for reporting. Read from the project first,
 * then beside this script (the hub). Nothing readable → nothing advisory, so
 * every warning blocks as before.
 *
 * @param {string[]} [candidates] - review-criteria.json paths, tried in order
 * @returns {AdvisoryCriteria}
 */
function loadAdvisoryCriteria(candidates) {
  const paths = candidates || [
    path.join(process.cwd(), '.claude', 'metadata', 'review-criteria.json'),
    path.join(__dirname, '..', '..', 'metadata', 'review-criteria.json'),
  ];
  const ids = new Set();
  const names = new Set();
  const byType = {};
  for (const p of paths) {
    let data;
    try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_e) { continue; }
    for (const [type, t] of Object.entries((data && data.typeSpecific) || {})) {
      const own = { ids: new Set(), names: new Set() };
      byType[type] = own;
      for (const c of (t && t.criteria) || []) {
        if (!c) continue;
        if (c.advisory !== true) continue;
        if (c.id) { ids.add(c.id); own.ids.add(c.id); }
        if (c.name) { names.add(criterionNameKey(c.name)); own.names.add(criterionNameKey(c.name)); }
      }
    }
    return { ids, names, byType };
  }
  return { ids, names, byType };
}

const NO_ADVISORY = { ids: new Set(), names: new Set() };

/**
 * The advisory set that applies to one review (#3594). A typed set
 * (`byType`, as loadAdvisoryCriteria returns) yields the reviewed type's own
 * criteria — an unknown type has none. A flat `{ ids, names }` set, as callers
 * and tests pass directly, applies as given.
 */
function advisoryForType(advisory, type) {
  if (!advisory) return NO_ADVISORY;
  if (advisory.byType) return advisory.byType[type] || NO_ADVISORY;
  return advisory;
}

/**
 * The review outcome for a whole findings document: label, recorded
 * recommendation, and whether the recommendation was changed.
 *
 * Advisory criteria (#3587): when every remaining non-pass criterion is
 * advisory and no acceptance-criterion verdict is warn or fail, the label is
 * `reviewed` and the recommendation `Ready for work` — reported as
 * `recommendationAdjusted: { from, to }` when it changed. A blocking
 * recommendation (BLOCKING_RECOMMENDATIONS) is never lifted (#3594): the
 * reviewer may block for reasons no criterion records. Advisory criteria are
 * the reviewed type's own (`findings.type`), matched by id when the finding
 * has one and by display name only when it does not (#3594).
 *
 * Only a warning is ever advisory (#3624): a fail is never lifted, even on an
 * always-advisory criterion (`advisory: true`). A failing advisory criterion
 * therefore keeps the recommendation as given — 'Needs minor revision' stays
 * 'Needs minor revision', labeled `pending` — and is not listed among the
 * advisory findings.
 *
 * Repairs (#3544): when the review repaired anything, the label follows the
 * criteria, not the recommendation string — any non-pass criterion left
 * unrepaired is `pending`. A `pending` repair outcome never keeps a "Ready …"
 * recommendation (#4215): it is lowered to 'Needs minor revision' and reported
 * in `recommendationAdjusted`, its cause in `adjustmentReason`. With neither, this is determineLabel(recommendation).
 *
 * @param {{ findings?: object, repairs?: object[], acVerdicts?: object[], recommendation?: string }} findings
 * @param {{ advisory?: AdvisoryCriteria|TypeAdvisorySet|AdvisorySet }} [options] - `advisory`
 *   defaults to loadAdvisoryCriteria(). A typed set (`byType`) yields the
 *   reviewed type's own set; a flat `{ ids, names }` set applies as given.
 */
function decideReviewOutcome(findings, options = {}) {
  const advisory = advisoryForType(options.advisory || loadAdvisoryCriteria(), findings && findings.type);
  const recommendation = findings && findings.recommendation;
  const repairs = Array.isArray(findings && findings.repairs) ? findings.repairs : [];
  const nonPass = (x) => x && (x.status === 'warn' || x.status === 'fail');
  // #3624: only a warning is ever advisory — a fail always blocks. A
  // per-finding `advisory` flag decides nothing (#3645): the criterion does.
  const isAdvisory = (x) => x.status === 'warn' && (x.id
    ? advisory.ids.has(x.id)
    : advisory.names.has(criterionNameKey(x.criterion)));
  const verdicts = Array.isArray(findings && findings.acVerdicts) ? findings.acVerdicts : [];
  const acBlocked = verdicts.some(nonPass);
  const repaired = new Set(repairs.map((r) => r && r.criterion));
  const f = (findings && findings.findings) || {};
  const all = [...(f.autoEvaluated || []), ...(f.userEvaluated || [])];
  const remaining = all.filter((x) => nonPass(x) && !repaired.has(x.id));
  const advisoryFindings = remaining.filter(isAdvisory);
  const keep = (label) => ({ label, recommendation, recommendationAdjusted: null, advisoryFindings });

  // Only advisory warnings remain: they never lower the recommendation — but
  // never lift a blocking one either (#3594), as the repair path below refuses.
  if (!acBlocked && !BLOCKING_RECOMMENDATIONS.has(recommendation)
    && advisoryFindings.length > 0 && advisoryFindings.length === remaining.length) {
    const adjusted = typeof recommendation === 'string' && recommendation.startsWith('Ready') ? null
      : { from: recommendation || null, to: READY_RECOMMENDATION };
    return { label: 'reviewed', recommendation: adjusted ? READY_RECOMMENDATION : recommendation, recommendationAdjusted: adjusted, advisoryFindings };
  }
  if (repairs.length === 0) return keep(determineLabel(recommendation));
  // A repair never masks a remaining problem: a blocking recommendation, an
  // unrepaired non-pass criterion, or a warn/fail acceptance-criterion verdict
  // — which is where rule 09 2a-vi's re-check over the repaired body lands.
  if (BLOCKING_RECOMMENDATIONS.has(recommendation)) return keep('pending');
  if (!acBlocked && remaining.length === 0) return keep('reviewed');
  // #4215: `pending` under a "Ready …" recommendation has no exit —
  // /resolve-review early-exits on Ready — so the recommendation is lowered,
  // the advisory path's adjustment in the other direction.
  if (typeof recommendation === 'string' && recommendation.startsWith('Ready')) {
    // The comment names what blocked: an unrepaired non-advisory finding, a
    // warn/fail acceptance-criterion verdict, or both.
    const why = [
      remaining.length > advisoryFindings.length ? 'a non-advisory finding remains unrepaired' : null,
      acBlocked ? 'an acceptance-criterion verdict is warn or fail' : null,
    ].filter(Boolean).join(' and ');
    return { label: 'pending', recommendation: MINOR_REVISION_RECOMMENDATION,
      recommendationAdjusted: { from: recommendation, to: MINOR_REVISION_RECOMMENDATION }, adjustmentReason: why, advisoryFindings };
  }
  return keep('pending');
}

/**
 * The label for a whole findings document (#3544): the `label` of
 * decideReviewOutcome(findings, options), to which it delegates — the rules
 * (advisory criteria, repairs, blocking recommendations) are documented there.
 *
 * @param {{ findings?: object, repairs?: object[], acVerdicts?: object[], recommendation?: string }} findings
 * @param {{ advisory?: AdvisoryCriteria|TypeAdvisorySet|AdvisorySet }} [options] - as decideReviewOutcome
 * @returns {'reviewed'|'pending'}
 */
function decideReviewLabel(findings, options) {
  return decideReviewOutcome(findings, options).label;
}

const REPAIRED_EVIDENCE = 'repaired by this review; the Repairs table shows the text before and after';
const SWEPT_EVIDENCE = 'the body holds a complete Prior Art section';
// `priorArtVerdict` values that let a complete section settle the criterion: no
// sweep reported, or a verdict other than already-shipped. A misspelled or
// unknown value settles nothing.
const SETTLING_VERDICTS = [undefined, null, 'found-but-warranted', 'none-found'];

/**
 * A finding's criterion id: its own, else the one its name stands for, found as
 * resolve-preamble.js resolveCriterionId finds it (the criteria metadata name,
 * else the name as a slug).
 */
function findingCriterionId(f) {
  if (f.id) return f.id;
  const key = criterionNameKey(f.criterion);
  return criterionNameIndex().get(key) || key.replace(/ /g, '-');
}

/**
 * The findings with the statuses the review settled before finalize (#4613),
 * whatever the reviewer supplied: a criterion the `repairs` array lists passes,
 * and `prior-art-checked` passes when the body holds a complete Prior Art
 * section (a PARTIAL one is not complete), unless `priorArtVerdict` is
 * `already-shipped` or a value outside SETTLING_VERDICTS. The label, the comment and /resolve-review all read this
 * copy; the input is not mutated.
 *
 * @param {object} findings
 * @param {{ body?: string|null }} [ctx] - the issue body as read at finalize
 */
function applySettledStatuses(findings, { body } = {}) {
  const repairs = Array.isArray(findings.repairs) ? findings.repairs : [];
  const repaired = new Set(repairs.map((r) => r && r.criterion).filter(Boolean));
  const swept = SETTLING_VERDICTS.includes(findings.priorArtVerdict) && classifyMarker(body) === 'complete';
  const settle = (x) => {
    if (!x) return x;
    const id = findingCriterionId(x);
    if (repaired.has(id)) return { ...x, status: 'pass', evidence: REPAIRED_EVIDENCE };
    // A reviewer's pass keeps its own evidence.
    if (swept && id === 'prior-art-checked' && x.status !== 'pass') return { ...x, status: 'pass', evidence: SWEPT_EVIDENCE };
    return x;
  };
  const settleAll = (arr) => (Array.isArray(arr) ? arr.map(settle) : arr);
  const f = findings.findings || {};
  return { ...findings, findings: { ...f, autoEvaluated: settleAll(f.autoEvaluated), userEvaluated: settleAll(f.userEvaluated) } };
}

/**
 * The findings as recorded (#3587): a copy with advisory findings flagged for
 * the comment, each listed among the suggestions, and the recommendation the
 * outcome settled on. The input is not mutated.
 */
function applyReviewOutcome(findings, outcome) {
  const flagged = new Set(outcome.advisoryFindings);
  // An input `advisory` flag the outcome did not honor is dropped, so the
  // comment never marks a blocking finding "(advisory)" (#3645: the flag
  // itself decides nothing; the criterion's `advisory: true` does).
  const unflag = (x) => {
    if (!x || !Object.prototype.hasOwnProperty.call(x, 'advisory')) return x;
    const rest = { ...x };
    delete rest.advisory;
    return rest;
  };
  const mark = (arr) => (Array.isArray(arr) ? arr.map((x) => (flagged.has(x) ? { ...x, advisory: true } : unflag(x))) : arr);
  const f = findings.findings || {};
  const out = { ...findings, findings: { ...f, autoEvaluated: mark(f.autoEvaluated), userEvaluated: mark(f.userEvaluated) } };
  if (outcome.advisoryFindings.length > 0) {
    const base = Array.isArray(findings.suggestions) ? findings.suggestions : [];
    out.suggestions = [...base, ...outcome.advisoryFindings.map((x) => `Advisory: ${x.criterion} — ${x.evidence || ''}`.trimEnd())];
  }
  if (outcome.recommendationAdjusted) {
    const { from, to } = outcome.recommendationAdjusted;
    const why = outcome.adjustmentReason || (to === READY_RECOMMENDATION ? 'every remaining warning is advisory' : 'a problem remains');
    const note = `Recommendation adjusted from "${from}": ${why}.`;
    out.recommendation = outcome.recommendation;
    out.recommendationReason = findings.recommendationReason ? `${note} ${findings.recommendationReason}` : note;
  }
  return out;
}

/**
 * Swap the review outcome label, reporting a failure instead of absorbing it.
 *
 * Previously inline in main(): `if (labelResult.ok) labelAssigned = '...'` and
 * nothing on the else branch, so a failed swap produced `labelAssigned: null`
 * inside an `ok: true` envelope — the same value a run that never reached the
 * label step produces. One value, two unrelated meanings, no way to tell them
 * apart (#2694; same class as #2682).
 *
 * That mattered because review-state.js classifies "Reviews marker >= 1 with
 * no label" as `indeterminate`, which passes gates by design (#2577). The
 * fail-open is intentional; inheriting it from an *undetected* failure is not.
 *
 * `exec` is injected so the failure path is testable — execSafe is module-local
 * and main() is not exported, so there was nothing to drive a failure through.
 *
 * @param {{ issue: number, label: 'reviewed'|'pending', exec: Function }} params
 * @returns {Promise<{ labelAssigned: string|null, labelError: string|null }>}
 */
async function applyReviewLabel({ issue, label, exec }) {
  const [add, remove] = label === 'reviewed' ? ['reviewed', 'pending'] : ['pending', 'reviewed'];
  // nosemgrep: child-process-exec-interpolated -- issue is an integer from parseIssueArgument; add and remove are literals
  const result = await exec(`gh issue edit ${issue} --add-label=${add} --remove-label=${remove}`);
  if (result && result.ok) return { labelAssigned: label, labelError: null };
  const detail = (result && result.message) || 'unknown error';
  return {
    labelAssigned: null,
    labelError: `Failed to assign "${label}" label to #${issue}: ${detail}`,
  };
}

// ─── Envelope Builders ───

/**
 * The review is recorded only when its body marker was written and its comment
 * posted (#3054). Returns null when both succeeded, else the error naming each
 * step that failed and why.
 *
 * @param {{issue: number|string, bodyExport: object, bodyEditResult: object|null, commentResult: object}} steps
 * @returns {{code: string, message: string, failed: string[]}|null}
 */
function checkReviewRecorded({ issue, bodyExport, bodyEditResult, commentResult }) {
  const failed = [];
  const why = (r) => (r && r.message) || 'unknown error';
  const commentOk = Boolean(commentResult && commentResult.ok);
  if (!bodyExport || !bodyExport.ok) failed.push(`body export (${why(bodyExport)})`);
  // The edit runs only after the comment posts (#3374); skipped is not failed.
  else if (commentOk && (!bodyEditResult || !bodyEditResult.ok)) failed.push(`body edit (${why(bodyEditResult)})`);
  if (!commentOk) failed.push(`review comment (${why(commentResult)})`);
  if (!failed.length) return null;
  return {
    code: 'REVIEW_NOT_RECORDED',
    message: `Review of #${issue} not recorded — failed: ${failed.join('; ')}. No label applied.`,
    failed,
  };
}

function buildSuccessResult(data) {
  return {
    ok: true,
    bodyUpdated: data.bodyUpdated,
    commentPosted: data.commentPosted,
    commentUrl: data.commentUrl || null,
    labelAssigned: data.labelAssigned,
    // Present-and-null, never absent (#2694): a caller must not have to tell an
    // envelope that predates this field from a run where the swap succeeded.
    labelError: data.labelError || null,
    // Present-and-null, never absent (#2891): true/false only for a
    // bug/enhancement/story review whose body was read.
    filesToModifyMissing: typeof data.filesToModifyMissing === 'boolean' ? data.filesToModifyMissing : null,
    closingNotification: data.closingNotification || null,
    // Present-and-null, never absent (#3587): { from, to } only when advisory-only
    // warnings changed the recommendation finalize recorded.
    recommendationAdjusted: data.recommendationAdjusted || null,
    // Present-and-empty, never absent (#4519): the earlier review comments
    // minimized as outdated, and one message per minimize that failed.
    commentsMinimized: Array.isArray(data.commentsMinimized) ? data.commentsMinimized : [],
    minimizeErrors: Array.isArray(data.minimizeErrors) ? data.minimizeErrors : [],
  };
}

function buildErrorResult(error) {
  return {
    ok: false,
    error,
  };
}

// ─── Execution Helpers ───

/**
 * Post the review comment and write the incremented Reviews marker (#3401).
 *
 * The comment posts only once the body has been read: a failed export cannot
 * be recorded, so a comment then would be an orphan. The marker is written only
 * once the comment exists (#3374). If that edit fails, the comment just posted
 * is deleted, since the retry the failure calls for posts it again — leaving
 * one `## Issue Review #N` comment rather than two. A failed delete is returned
 * as `commentRemoveError` for the caller to report.
 *
 * @param {{issue: number, bodyExport: {ok: boolean, output?: string}, comment: string,
 *          exec: (cmd: string) => Promise<{ok: boolean, output?: string, message?: string}>}} args
 * @returns {Promise<{commentResult: object, commentPosted: boolean, commentUrl: string|null,
 *          bodyEditResult: object|null, bodyUpdated: boolean, commentRemoved: boolean,
 *          commentRemoveError: string|null}>}
 */
async function postAndCount({ issue, bodyExport, comment, exec }) {
  const out = {
    commentResult: null, commentPosted: false, commentUrl: null,
    bodyEditResult: null, bodyUpdated: false, commentRemoved: false, commentRemoveError: null,
  };
  if (!bodyExport || !bodyExport.ok) {
    out.commentResult = { ok: false, message: 'not posted — the issue body could not be read' };
    return out;
  }

  const tmpCommentFile = `.tmp-${issue}-review-comment.${process.pid}.md`;
  fs.writeFileSync(tmpCommentFile, comment);
  // nosemgrep: child-process-exec-interpolated -- issue is an integer from parseIssueArgument; the file is .tmp-<issue>-review-comment.<pid>.md
  out.commentResult = await exec(`gh issue comment ${issue} -F ${tmpCommentFile}`);
  try { fs.unlinkSync(tmpCommentFile); } catch (_e) { /* ignore */ }
  if (!out.commentResult.ok) return out;
  out.commentPosted = true;
  const urlMatch = String(out.commentResult.output || '').match(/(https:\/\/\S+)/);
  if (urlMatch) out.commentUrl = urlMatch[1];

  const tmpBodyFile = `.tmp-${issue}-body.${process.pid}.md`;
  // The body hash rides the same write as the **Reviews:** increment (#3543),
  // computed over the body this review read; review-state.js compares it later.
  const counted = updateBodyReviewCount(bodyExport.output);
  fs.writeFileSync(tmpBodyFile, writeReviewHash(counted, computeReviewHash(bodyExport.output)));
  // nosemgrep: child-process-exec-interpolated -- issue is an integer from parseIssueArgument; the file is .tmp-<issue>-body.<pid>.md
  out.bodyEditResult = await exec(`gh pmu edit ${issue} -F ${tmpBodyFile}`);
  try { fs.unlinkSync(tmpBodyFile); } catch (_e) { /* ignore */ }
  out.bodyUpdated = out.bodyEditResult.ok;
  if (out.bodyUpdated) return out;

  const id = out.commentUrl && (out.commentUrl.match(/#issuecomment-(\d+)/) || [])[1];
  const removal = id
    // nosemgrep: child-process-exec-interpolated -- id is digits from #issuecomment-(\d+)
    ? await exec(`gh api -X DELETE repos/{owner}/{repo}/issues/comments/${id}`)
    : { ok: false, message: 'the posted comment\'s id was not in gh\'s output' };
  out.commentRemoved = removal.ok;
  if (removal.ok) out.commentPosted = false;
  else out.commentRemoveError = removal.message || 'unknown error';
  return out;
}

/**
 * The issue's comments, for the previous review (#4519). Never throws: a
 * failed or unparsable read comes back `ok: false` with the reason.
 *
 * @param {{issue: number, exec: (cmd: string) => Promise<{ok: boolean, output?: string, message?: string}>}} args
 * @returns {Promise<{ok: boolean, comments: object[], message?: string}>}
 */
async function fetchIssueComments({ issue, exec }) {
  // nosemgrep: child-process-exec-interpolated -- issue is an integer from parseIssueArgument
  const result = await exec(`gh issue view ${issue} --json=comments`);
  if (!result || !result.ok) return { ok: false, comments: [], message: (result && result.message) || 'unknown error' };
  try {
    const parsed = JSON.parse(result.output);
    if (!parsed || !Array.isArray(parsed.comments)) return { ok: false, comments: [], message: 'gh returned no comments array' };
    return { ok: true, comments: parsed.comments };
  } catch (e) {
    return { ok: false, comments: [], message: `unparsable gh output: ${e.message}` };
  }
}

// A GraphQL node id as gh returns it (`IC_kwDO…`): letters, digits, `_`, `-`.
// Checked before it is written into the mutation, which runs through a shell.
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * The earlier review comments of this review's kind (same header verb) not
 * yet minimized, each carrying a node id the mutation can name (#4519).
 *
 * @param {Array<{id?: string, body?: string, isMinimized?: boolean}>} comments
 * @param {string} type - the findings `type`
 * @returns {object[]}
 */
function earlierReviewComments(comments, type) {
  const verb = reviewVerb(type);
  return (Array.isArray(comments) ? comments : []).filter((c) => {
    const m = openingReviewHeader(c);
    return Boolean(m) && m[1] === verb && c.isMinimized !== true
      && typeof c.id === 'string' && NODE_ID_PATTERN.test(c.id);
  });
}

/**
 * Minimize each earlier review comment as outdated (GitHub's minimizeComment,
 * classifier OUTDATED), so the thread shows the latest review expanded and the
 * history one click away (#4519). `comments` is the list read before the new
 * review posted, so it never holds that review. Never throws: each failure
 * comes back in `errors`, and nothing else in the review depends on it.
 *
 * @param {{comments: object[], type: string, exec: (cmd: string) => Promise<{ok: boolean, message?: string}>}} args
 * @returns {Promise<{minimized: string[], errors: string[]}>}
 */
async function minimizeEarlierReviews({ comments, type, exec }) {
  const out = { minimized: [], errors: [] };
  for (const c of earlierReviewComments(comments, type)) {
    const query = `mutation { minimizeComment(input: {subjectId: \\"${c.id}\\", classifier: OUTDATED}) { minimizedComment { isMinimized } } }`;
    let result;
    try {
      // nosemgrep: child-process-exec-interpolated -- c.id matched NODE_ID_PATTERN; the rest is a literal
      result = await exec(`gh api graphql -f query="${query}"`);
    } catch (e) {
      result = { ok: false, message: e.message };
    }
    if (result && result.ok) out.minimized.push(c.id);
    else out.errors.push(`Could not minimize review comment ${c.id}: ${(result && result.message) || 'unknown error'}`);
  }
  return out;
}

async function execSafe(cmd) {
  try {
    const { stdout } = await execAsync(cmd, EXEC_OPTS);
    return { ok: true, output: stdout.trim() };
  } catch (e) {
    return { ok: false, message: e.stderr ? e.stderr.toString().trim() : e.message };
  }
}

/**
 * Build context-aware closing notification based on review outcome and issue status.
 *
 * Outcome takes precedence over status: unresolved findings block progress
 * regardless of where the issue sits on the board, so a 'pending' review routes
 * to /resolve-review even from in_progress/in_review. Omitting `outcome` yields
 * the pre-#2565 status-only behavior.
 *
 * @param {number} issue - Issue number
 * @param {string} title - Issue title
 * @param {string} status - Normalized status (e.g., 'in_progress', 'backlog')
 * @param {string} [outcome] - Review outcome label from determineLabel ('pending'|'reviewed')
 * @returns {string} Closing notification text
 */
function buildClosingNotification(issue, title, status, outcome) {
  const header = `---\nReview complete: #${issue} — ${title}`;
  const footer = '---';

  if (outcome === 'pending') {
    return `${header}\nRun /resolve-review #${issue} to address the findings.\n${footer}`;
  }
  if (status === 'in_progress' || status === 'in_review') {
    return `${header}\nSay "done" or run /done #${issue} to close this issue.\n${footer}`;
  }
  return `${header}\nSay "work #${issue}" to start working on this issue.\n${footer}`;
}

// ─── Main ───

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    const result = buildErrorResult(args.error);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(1);
  }

  const { issue, findingsFile, reviewer } = args;

  // Parse findings
  const findingsResult = parseFindingsFile(findingsFile);
  if (findingsResult.error) {
    const result = buildErrorResult(findingsResult.error);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(1);
  }
  const findings = normalizeFindings(findingsResult.data);

  // Validate required fields before proceeding (#1825)
  const validation = validateFindings(findings);
  if (!validation.ok) {
    const result = buildErrorResult(validation.error);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(1);
  }

  // Read the body first; the **Reviews:** increment is written only after the
  // comment posts (#3374). Edited first, a failed comment left the marker with
  // no label — `indeterminate`, which the /work gate passes — and a retry
  // counted the one review twice.
  let bodyUpdated = false;
  let bodyEditResult = null;
  const bodyExport = await execSafe(`gh pmu view ${issue} --body-stdout`);

  // Every acceptance criterion carries a verdict (#3541), checked before any
  // write: a rejected review posts no comment, swaps no label and leaves the
  // **Reviews:** marker untouched.
  const coverage = checkAcCoverage({ type: findings.type, body: bodyExport.ok ? bodyExport.output : null, acVerdicts: findings.acVerdicts });
  if (!coverage.ok) {
    const result = { ...buildErrorResult(coverage.error), bodyUpdated: false, commentPosted: false, commentUrl: null, labelAssigned: null, labelError: null };
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(1);
  }

  // 2a-ii (b) post-condition (#2891), from the body read above — after the
  // model's pre-finalize writes, before this script's own.
  const { filesToModifyMissing } = checkFilesToModify({ type: findings.type, body: bodyExport.ok ? bodyExport.output : null });
  if (filesToModifyMissing) {
    process.stderr.write(`Warning: #${issue} has no Files to modify declaration after review (rule 09 § 2a-ii (b)).\n`);
  }

  // The outcome is decided before the comment so the comment records it (#3587).
  const settled = applySettledStatuses(findings, { body: bodyExport.ok ? bodyExport.output : null });
  const outcome = decideReviewOutcome(settled);
  const recordedFindings = applyReviewOutcome(settled, outcome);

  // The issue's comments, read before this review posts (#4519): the previous
  // review makes this one a delta re-review. A failed read is reported and the
  // comment keeps the full format — longer, never wrong.
  const commentsRead = await fetchIssueComments({ issue, exec: execSafe });
  if (!commentsRead.ok) {
    process.stderr.write(`Warning: could not read the comments on #${issue} (${commentsRead.message}); posting the full-format review.\n`);
  }
  const prior = commentsRead.ok ? priorReviewFrom(commentsRead.comments, findings.type) : null;

  // Post the comment and write the Reviews marker it stands for (#3374, #3401).
  const comment = formatReviewComment(recordedFindings, { filesToModifyMissing, reviewer, prior });
  const recorded = await postAndCount({ issue, bodyExport, comment, exec: execSafe });
  const { commentResult, commentPosted, commentUrl } = recorded;
  bodyEditResult = recorded.bodyEditResult;
  bodyUpdated = recorded.bodyUpdated;
  if (recorded.commentRemoveError) {
    process.stderr.write(`Warning: the review comment for #${issue} could not be removed after the body edit failed (${recorded.commentRemoveError}); delete ${commentUrl} before retrying.\n`);
  }

  // Fail closed (#3054): the label is what review-state.js reads as "reviewed",
  // so it is applied only once the comment and the Reviews marker it stands for
  // exist. Either failing is the whole result, never an ok:true footnote.
  const notRecorded = checkReviewRecorded({ issue, bodyExport, bodyEditResult, commentResult });
  if (notRecorded) {
    const result = {
      ...buildErrorResult(notRecorded),
      bodyUpdated,
      commentPosted,
      commentUrl,
      labelAssigned: null,
      labelError: null,
    };
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(1);
  }

  // Assign label
  const label = outcome.label;
  const { labelAssigned, labelError } = await applyReviewLabel({ issue, label, exec: execSafe });
  if (labelError) {
    // Reported, never swallowed. A dropped label leaves the Reviews marker at
    // >= 1 with no label, which review-state.js classifies `indeterminate` —
    // a verdict that passes by design (#2577). Silently absorbing the failure
    // would hand the downstream gate a fail-open it cannot see (#2694).
    process.stderr.write(`Warning: ${labelError}\n`);
  }

  // Collapse the reviews this one supersedes (#4519) — after the label, so a
  // failed minimize is reported and never touches the review's outcome.
  // A failed comments read leaves nothing to minimize, so it is reported here
  // too: an empty minimizeErrors must mean the earlier reviews were collapsed.
  const collapsed = commentsRead.ok
    ? await minimizeEarlierReviews({ comments: commentsRead.comments, type: findings.type, exec: execSafe })
    : { minimized: [], errors: [`Could not read the comments on #${issue}, so earlier review comments were not minimized: ${commentsRead.message}`] };
  for (const err of collapsed.errors) process.stderr.write(`Warning: ${err}\n`);

  // No label propagation to sub-issues (#2869). An epic review used to end
  // here by listing the epic's children and stamping the EPIC's verdict onto
  // each — a `reviewed` label with no comment, no `**Reviews:**` marker and
  // no findings behind it, which review-state.js read as reviewed-clean and
  // the /work gate passed silently. Since #2869 an epic expands into the
  // multi-issue set (rule 09 § 2a-iii) and every child reaches this script
  // through its own finalize, so each label is earned by the review that
  // wrote it. A child not reached keeps no label and classifies never-reviewed.
  // tests/scripts/shared/review-finalize-epic-propagation.test.js pins this.

  // Findings file cleanup is owned by the caller (#2396) — the /review-issue
  // spec chains `&& rm .tmp-<issue>-findings.json`. Do not delete here or
  // the caller's rm fails with "No such file or directory" and its
  // non-zero exit masks the script's success.

  // Query issue status for context-aware closing notification
  let issueStatus = '';
  const statusResult = await execSafe(`gh pmu view ${issue} --json=status`);
  if (statusResult.ok) {
    try {
      const parsed = JSON.parse(statusResult.output);
      issueStatus = (parsed.status || '').toLowerCase().replace(/\s+/g, '_');
    } catch (_e) { /* fall through to default */ }
  }

  // Build closing notification — `label` carries the review outcome, so a
  // pending review routes to /resolve-review rather than the status-derived arm.
  const closingNotification = buildClosingNotification(issue, findings.title, issueStatus, label);

  const result = buildSuccessResult({
    bodyUpdated,
    commentPosted,
    commentUrl,
    labelAssigned,
    labelError,
    filesToModifyMissing,
    closingNotification,
    recommendationAdjusted: outcome.recommendationAdjusted,
    commentsMinimized: collapsed.minimized,
    minimizeErrors: collapsed.errors,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

// ─── Module Guard ───

if (require.main === module) {
  main().catch(err => {
    const result = buildErrorResult({
      code: 'UNEXPECTED',
      message: err.message,
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(1);
  });
}

module.exports = {
  postAndCount,
  parseArgs,
  parseFindingsFile,
  normalizeFindings,
  validateFindings,
  updateBodyReviewCount,
  formatReviewComment,
  priorReviewFrom,
  fetchIssueComments,
  earlierReviewComments,
  minimizeEarlierReviews,
  reviewVerb,
  determineLabel,
  decideReviewLabel,
  decideReviewOutcome,
  applyReviewOutcome,
  loadAdvisoryCriteria,
  criterionNameKey,
  applyReviewLabel,
  execSafe,
  checkReviewRecorded,
  checkFilesToModify,
  checkAcCoverage,
  buildClosingNotification,
  buildSuccessResult,
  buildErrorResult,
  EMOJI,
  SECTION_HEADERS,
};
