#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Consolidate /resolve-review setup into a single script call. Parses review comments from the issue, extracts individual findings with severity and status, classifies each as auto-fixable or requiring user input, reports the issue's type so an epic can be expanded, and returns structured envelope for LLM-driven resolution.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const {
  EMOJI,
  SECTION_HEADERS,
  FINDING_LINE_PATTERN,
  FINDING_ID_PATTERN,
  criterionNameKey,
  acVerdictRows,
  acVerdictId,
} = require('./lib/review-format');
const { repairEntry } = require('./lib/review-repair.js');
const fs = require('fs');
const path = require('path');
const { resolveIssueType } = require('./lib/issue-type.js');
const { normalizeEol } = require('./lib/normalize-eol.js');
const { reportUnrecognizedFlags } = require('./lib/command-args.js');
const { findLatestReview, extractRecommendation, classifyReviewState, STATES, readReviewStatusesMarker } = require('./review-state.js');
const { parseIssueArgument, companionIssueError } = require('./lib/issue-ref-match.js');

// ─── Argument Parsing ───

function parseArgs(args) {
  if (!Array.isArray(args)) args = [];
  // Flags are read in any position, as review-preamble.js reads them (#3900):
  // `--accept 12` is the issue 12 with --accept, not an invalid issue number.
  // Flag-shaped tokens are collected and reported, never fatal and never
  // silently dropped (#3545) — 02-github-workflow.md's pass-through
  // convention, so a `--step-wise` passed here is visible rather than lost.
  // `--accept` (#3879) is the one recognized flag: Pass 2 applies each finding
  // the shared accept-classifier marks `accept` and asks only the held ones.
  const isFlag = (a) => /^--[A-Za-z]/.test(a);
  const flags = args.filter(isFlag);
  const positionals = args.filter((a) => !isFlag(a));
  if (positionals.length === 0) {
    return { error: { code: 'MISSING_ARGUMENT', message: 'No issue number provided. Usage: node resolve-preamble.js <issue>' } };
  }

  // The same parser review-preamble.js uses, so the two halves of one review
  // cycle read the argument identically (#3600, #4217): '12abc' and '12.5' are
  // not issue 12, and owner/repo#N or an issue URL naming another repository
  // is a companion issue, refused before anything reads the board.
  const parsed = parseIssueArgument(positionals[0]);
  if (parsed && parsed.companion) {
    return { error: companionIssueError(parsed.companion, '/resolve-review') };
  }
  if (!parsed) {
    return { error: { code: 'INVALID_ARGUMENT', message: `Invalid issue number: ${positionals[0]}` } };
  }
  const num = parsed.issue;

  // One issue per call: a second positional is refused by name, never
  // silently dropped (#3900). /resolve-review runs this once per issue.
  if (positionals.length > 1) {
    const extra = positionals.slice(1).join(' ');
    return { error: { code: 'EXTRA_ARGUMENTS', message: `resolve-preamble.js takes one issue number; unexpected argument(s): ${extra}. Run it once per issue.` } };
  }

  const unrecognizedFlags = flags.filter((a) => a !== '--accept');
  const result = { issue: num };
  if (flags.includes('--accept')) result.accept = true;
  if (unrecognizedFlags.length > 0) result.unrecognizedFlags = unrecognizedFlags;
  return result;
}

/**
 * Carry this run's recognized flags into the envelope's `context` (#3879):
 * `accept` only when passed — absent, never false, as review-preamble.js
 * contextFlags does. Rule 09's Pass 2 reads it; Step 4's re-review is never
 * handed it, since that run is `--step-wise` and could not act on it.
 *
 * @param {object} envelope - buildSuccessEnvelope() result
 * @param {{accept?: boolean}} args - parseArgs() result
 * @returns {object} The envelope, updated
 */
function applyRunFlags(envelope, args) {
  if (args && args.accept && envelope && envelope.context) envelope.context.accept = true;
  return envelope;
}

// ─── Issue Type (#2872) ───
//
// `/resolve-review <epic>` has to expand the epic into its children before any
// finding is classified, so the envelope carries the issue's type. It comes from
// `resolveIssueType` in lib/issue-type.js — the one review-preamble.js uses too
// (#3605) — so the two halves of one review cycle cannot disagree about what an
// issue is. A second classifier here is how they would.

// ─── Review Comment Matching ───

// findLatestReview moved to review-state.js (#3632), which reads the latest
// review's recommendation to classify a stale issue swapped to `pending`; required below.

// ─── Finding Parsing ───

/**
 * Map a finding emoji to its status. An unmapped emoji is `'unknown'`, never
 * `'skip'` (#2989): skip no longer reaches the user, so a skip fallback would
 * silently drop any line the parser cannot map, where `'unknown'` still routes
 * to needsUserInput. Unreachable while FINDING_LINE_PATTERN matches only the
 * four mapped emoji; this keeps it safe if the two ever drift.
 */
function statusForEmoji(emoji) {
  const emojiToStatus = {
    [EMOJI.pass]: 'pass',
    [EMOJI.fail]: 'fail',
    [EMOJI.warn]: 'warn',
    [EMOJI.skip]: 'skip',
  };
  return emojiToStatus[emoji] || 'unknown';
}

function parseFindings(body) {
  const findings = [];
  // A CRLF comment would leave `\r` before FINDING_LINE_PATTERN's `$` (#3064).
  const lines = normalizeEol(body).split('\n');

  for (const line of lines) {
    const match = line.match(FINDING_LINE_PATTERN);
    if (match) {
      const emoji = match[1];
      const criterion = match[2];
      const status = statusForEmoji(emoji);
      // The criterion id finalize appends as a hidden marker (#3544).
      const idMatch = match[3].match(FINDING_ID_PATTERN);
      const evidence = idMatch ? match[3].replace(FINDING_ID_PATTERN, '').trimEnd() : match[3];

      const finding = { status, criterion, evidence };
      if (idMatch) finding.id = idMatch[1];
      findings.push(finding);
    }
  }

  return [...findings, ...countedPasses(body, findings)];
}

/**
 * The passes a delta re-review counted instead of listing (#4519), read back
 * from its hidden `review-statuses` line so `passed` holds every criterion, as
 * it does for a full-format comment. Each comes back as a pass finding keyed by
 * its criterion id (or, with none, its name key). A comment without the line —
 * every full-format comment — adds nothing.
 *
 * @param {string} body - Review comment body
 * @param {object[]} listed - the finding lines already parsed from it
 * @returns {object[]}
 */
function countedPasses(body, listed) {
  const statuses = readReviewStatusesMarker(body);
  if (!statuses) return [];
  const keyOf = (f) => f.id || `name:${criterionNameKey(f.criterion)}`;
  const seen = new Set(listed.map(keyOf));
  const out = [];
  for (const [key, status] of Object.entries(statuses.criteria)) {
    if (status !== 'pass' || seen.has(key)) continue;
    const named = key.startsWith('name:');
    const finding = { status: 'pass', criterion: named ? key.slice(5) : key, evidence: 'passes as in the previous review (counted, not repeated)' };
    if (!named) finding.id = key;
    out.push(finding);
  }
  return out;
}

// ─── Acceptance-Criterion Verdicts (#4614) ───

/**
 * The warn and fail rows of a review comment's verdict table as findings. A
 * verdict has no finding line, so the table is the only place it is recorded.
 * Kept apart from parseFindings(), which reads finding lines only.
 *
 * @param {string} body - Review comment body
 * @returns {object[]}
 */
function parseAcVerdictFindings(body) {
  const findings = [];
  for (const [index, emoji, criterion, , evidence = ''] of acVerdictRows(body)) {
    const status = statusForEmoji(emoji);
    // A pass or a gate verdict leaves nothing to resolve.
    if (status !== 'warn' && status !== 'fail') continue;
    findings.push({ status, criterion, evidence, id: acVerdictId(index) });
  }
  return findings;
}

// ─── Suggestions (#2717) ───

/**
 * Read the `### Suggestions` section back out of a review comment.
 *
 * Suggestions are findings that are NOT criteria: free text, no `status`, no
 * criterion id. Before #2717 `review-finalize.js` discarded them at write time;
 * surfacing them here is the other half, because rendering alone still leaves
 * the resolve cycle blind — a suggestion-only defect passed through
 * `/resolve-review` untouched and emerged under a clean "Ready for work".
 *
 * **Not a fourth classification, deliberately.** `classifyFindings` sorts on
 * `f.status`, derived from the finding emoji. Suggestions have no status, so
 * placing them in autoFixable / needsUserInput / passed would mean inventing
 * one — and its `warn, skip, or unknown` fallback would silently swallow them
 * into needsUserInput, asserting a severity nobody expressed. They travel as a
 * sibling key that `/resolve-review` reports and never auto-applies.
 *
 * Bounded by the next `###` heading rather than by a blank line: the section is
 * rendered with a blank line after its heading, so a blank-line terminator
 * would return nothing at all.
 *
 * @param {string} body - Review comment body
 * @returns {string[]} Suggestion strings in document order; `[]` when the
 *   section is absent or empty.
 */
function parseSuggestions(body) {
  if (typeof body !== 'string') return [];
  const lines = normalizeEol(body).split('\n');
  const start = lines.findIndex((l) => l.trim() === SECTION_HEADERS.suggestions);
  if (start === -1) return [];

  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^#{2,4}\s/.test(line.trim())) break;   // next section
    const m = line.match(/^-\s+(.*\S)\s*$/);
    // Emoji-prefixed lines are criteria findings, never suggestions. They
    // cannot appear inside this section as rendered, but a hand-edited comment
    // is not guaranteed to respect that.
    if (m && !FINDING_LINE_PATTERN.test(line)) out.push(m[1]);
  }
  return out;
}

// ─── Repairs (#4615) ───

/**
 * The criterion ids the review comment's `### Repairs` table records as
 * repaired (`review-finalize.js` formatRepairsTable). Finalize now records a
 * repaired finding as passing (`applySettledStatuses`, #4613); in a comment
 * posted earlier it keeps its warn or fail line, and the table is the only
 * record that it is settled.
 *
 * @param {string} body - Review comment body
 * @returns {Set<string>}
 */
function parseRepaired(body) {
  const repaired = new Set();
  const lines = normalizeEol(String(body || '')).split('\n');
  const start = lines.findIndex((l) => l.trim() === '### Repairs');
  if (start === -1) return repaired;
  for (let i = start + 1; i < lines.length && !lines[i].startsWith('#'); i++) {
    const [, criterion = '', result = ''] = lines[i].split('|').map((c) => c.trim());
    if (result === `${EMOJI.pass} repaired`) repaired.add(criterion.replace(/`/g, ''));
  }
  return repaired;
}

// ─── Recommendation Extraction ───

// extractRecommendation moved to review-state.js with findLatestReview (#3632).

// ─── Classification ───

function slugify(criterion) {
  return criterion
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Display name → criterion id, from the criteria metadata (#3544). Names are
 * compared lower-cased with punctuation dropped, so "AC present and testable?"
 * finds `ac-present-testable` where its slug never could. Built once per
 * root (#3603) — a later call with a different root gets that root's index,
 * never the first one's; a missing file contributes nothing. Names reduce
 * through review-format.js criterionNameKey, shared with review-finalize.js (#3624).
 */
const _namesToIdsByRoot = new Map();
function criterionNameIndex(root = process.cwd()) {
  const key = path.resolve(root);
  if (_namesToIdsByRoot.has(key)) return _namesToIdsByRoot.get(key);
  const index = new Map();
  const read = (rel) => { try { return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')); } catch { return null; } };
  const typeSpecific = (read('.claude/metadata/review-criteria.json') || {}).typeSpecific || {};
  for (const t of Object.values(typeSpecific)) {
    for (const c of t.criteria || []) if (c && c.id && c.name) index.set(criterionNameKey(c.name), c.id);
  }
  const common = (read('.claude/metadata/review-mode-criteria.json') || {}).criteria || {};
  for (const [id, c] of Object.entries(common)) if (c && c.name) index.set(criterionNameKey(c.name), id);
  _namesToIdsByRoot.set(key, index);
  return index;
}

/** The finding's criterion id: its marker, else its metadata name, else its slug. */
function resolveCriterionId(f) {
  if (f.id) return f.id;
  return criterionNameIndex().get(criterionNameKey(f.criterion)) || slugify(f.criterion);
}

const ISSUE_TYPES = new Set(['bug', 'enhancement', 'story', 'epic', 'generic']);

// preFinalize repair kinds Pass 1 cannot apply: a warn or fail of these kinds is
// never auto-fixable (#3588, #4131). It is user input, except a `title` one the
// Repairs table records as repaired, which is settled (#4615) — a line only a
// comment posted earlier carries.
const REVIEW_REFUSED_KINDS = new Set(['test-ac', 'deployment-impact', 'title']);

/**
 * Sort findings into passed / autoFixable / needsUserInput. The bucket is
 * decided by the shared repair data (`review-repair.js` `repairEntry`, #3544)
 * from the criterion **id**, for warn and fail alike — never from a slug of
 * the display name, which drifts between reviews. Only a `preFinalize: true`
 * entry is auto-fixable; a `preFinalize: false` one is user input carrying
 * `repair: { kind, description }` (#3548).
 *
 * Exception (#3588): a `test-ac` entry is `preFinalize: true`, but a test-ac
 * finding that reaches /resolve-review was refused by the review's test-only
 * guard (`review-repair.js` `checkTestAc`), and Pass 1 cannot apply an AC — so
 * it is user input carrying `repair: { kind, description }`, like #3548's.
 * The same holds for `deployment-impact` (#4131): such a finding survived the
 * review's 2a-vi `applyDeploymentImpactRepair()`, which refused it
 * (`already-present` or `unclassified`), and Pass 1 cannot write the line.
 * And for `title` (#4615): the review renames an issue itself, and finalize
 * records a repaired finding as passing, so a renamed `title-clear` takes the
 * pass branch. The `repaired: true` branch serves a comment posted earlier,
 * whose renamed `title-clear` kept its warn or fail line: one `ctx.repaired`
 * names goes to `passed` carrying `repaired: true`, neither asked nor accepted
 * again. A warn or fail it does not name had no concrete new title, or the
 * write was refused, and the user settles the wording.
 *
 * @param {object[]} findings
 * @param {{ type?: string, repaired?: Set<string> }} [ctx] - the issue type, when
 *   known, filters entries; `repaired` is parseRepaired()'s set
 */
function classifyFindings(findings, ctx = {}) {
  const passed = [];
  const autoFixable = [];
  const needsUserInput = [];
  const type = ISSUE_TYPES.has(ctx.type) ? ctx.type : undefined;

  for (const raw of findings) {
    const f = { ...raw, id: resolveCriterionId(raw) };
    // skip joins pass (#2989): a ⊘ is a deliberate no-action — the prior-art
    // `recommend` advisory, a `flag-only`/`off` opt-out, a pre-feature
    // `not-applicable` — so asking the user to resolve it is a question that
    // declining cannot answer. `passed` rather than a fourth bucket, following
    // #2717's precedent: nothing downstream distinguishes skip from pass, and a
    // new bucket would need a reader it does not have.
    const entry = (f.status === 'fail' || f.status === 'warn') ? repairEntry(f.id, { type }) : null;
    if (f.status === 'pass' || f.status === 'skip') {
      passed.push(f);
    } else if (entry && entry.kind === 'title' && ctx.repaired && ctx.repaired.has(f.id)) {
      passed.push({ ...f, repaired: true });
    } else if (entry && entry.preFinalize && !REVIEW_REFUSED_KINDS.has(entry.kind)) {
      // A deterministic repair (priority, Depends on).
      autoFixable.push(f);
    } else if (entry) {
      // #3548: a content repair (preFinalize: false) needs content only the
      // user can approve — a decision, not an auto-fix. It is asked in Pass 2,
      // carrying the entry's description to shape the suggested change.
      needsUserInput.push({ ...f, repair: { kind: entry.kind, description: entry.description } });
    } else {
      // a non-repairable warn/fail, or an unknown status → needs user input
      needsUserInput.push(f);
    }
  }

  return { passed, autoFixable, needsUserInput };
}

// ─── Envelope Builders ───

function buildSuccessEnvelope(reviewInfo, classified, suggestions, issueType, recommendation) {
  // `recommendation` is extractRecommendation()'s `{ recommendation, reason }`.
  const rec = recommendation && typeof recommendation === 'object' ? recommendation : null;
  const text = rec && typeof rec.recommendation === 'string' ? rec.recommendation : '';
  return {
    ok: true,
    version: 1,
    context: {
      reviewType: reviewInfo.reviewType,
      reviewNumber: reviewInfo.reviewNumber,
      // Always present (#2872): `generic` when unknown, never an absent key —
      // the same reasoning as `suggestions` below.
      type: typeof issueType === 'string' && issueType ? issueType : 'generic',
    },
    findings: classified,
    // Sibling of `findings`, not a member of it (#2717): these are
    // unclassified by construction. ALWAYS present, empty array included — an
    // absent key is indistinguishable from a producer that forgot to set it,
    // which is the exact shape of the defect this issue fixed.
    suggestions: Array.isArray(suggestions) ? suggestions : [],
    recommendation: rec,
    // Rule 09 (`/resolve-review` Step 1): `earlyExit: true` ends the run when
    // the latest review already recommends "Ready for …" (#3616).
    earlyExit: text.startsWith('Ready for'),
    errors: [],
  };
}

/**
 * A latest review recommending Ready ends /resolve-review as "Already ready" —
 * unless the body changed after that review (#3632). A stale issue — `reviewed`
 * (a stale review keeps its label, #4030), or `pending` from a swap made
 * before #4030 retired it — has no findings to resolve and needs a re-review: `earlyExit` becomes false
 * and `staleReview` names the command. Always sets `staleReview` (null when
 * not stale), so an absent key never means "not checked".
 *
 * @param {object} envelope - buildSuccessEnvelope() result
 * @param {{labels?: Array, body?: string, comments?: Array}} issueData
 * @param {number} issue
 * @returns {object} The envelope, updated
 */
function applyStaleReview(envelope, issueData, issue) {
  const out = { ...envelope, staleReview: null };
  if (!envelope.earlyExit) return out;
  const verdict = classifyReviewState(issueData);
  if (verdict.state !== STATES.STALE_REVIEWED) return out;
  // No --force (#4030): review-preamble.js early-exits neither a stale
  // `reviewed` issue (#3554) nor a `pending` one.
  const reReview = `/review-issue #${issue}`;
  const reviewNumber = envelope.context && envelope.context.reviewNumber;
  out.earlyExit = false;
  out.staleReview = {
    reReview,
    relabeled: Boolean(verdict.signals && verdict.signals.relabeled),
    message: `#${issue}'s body has changed since review #${reviewNumber} recommended Ready, so there are no findings to resolve — re-review it: ${reReview}`,
  };
  return out;
}

/**
 * A `pending` issue whose latest review recommends Ready but still lists an
 * unresolved finding is not "Already ready" (#4215): that label has no other
 * exit, so `earlyExit` becomes false and the findings are resolved. Runs after
 * applyStaleReview(); an envelope that does not early-exit is returned as is.
 * Labels are `{ name }` objects (`gh issue view`) or strings (`gh pmu view`).
 *
 * @param {object} envelope - applyStaleReview() result
 * @param {{labels?: Array}} issueData
 * @returns {object} The envelope, updated
 */
function applyPendingFindings(envelope, issueData) {
  if (!envelope.earlyExit) return envelope;
  const labels = (issueData && issueData.labels) || [];
  const pending = labels.some((l) => (typeof l === 'string' ? l : l && l.name) === 'pending');
  const f = envelope.findings || {};
  const unresolved = (f.autoFixable || []).length + (f.needsUserInput || []).length;
  return pending && unresolved > 0 ? { ...envelope, earlyExit: false } : envelope;
}

function buildErrorEnvelope(errors) {
  return {
    ok: false,
    errors: Array.isArray(errors) ? errors : [errors],
  };
}

// ─── Main ───

async function main() {
  // Spawns bounded via lib/exec.js (#2469).
  const { execTimedAsync: execAsync } = require('./lib/exec.js');

  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    process.stdout.write(JSON.stringify(buildErrorEnvelope([args.error]), null, 2) + '\n');
    process.exit(1);
  }

  const { issue } = args;

  // Fetch comments and labels in one call — labels decide the type (#2872).
  let comments;
  let issueType;
  let issueData;
  try {
    // nosemgrep: child-process-exec-interpolated -- issue is an integer from parseIssueArgument
    const { stdout } = await execAsync(
      `gh issue view ${issue} --json comments,labels,body`,
      { encoding: 'utf-8' }
    );
    const data = JSON.parse(stdout.trim());
    comments = data.comments || [];
    issueData = { labels: data.labels, body: data.body, comments };
    issueType = resolveIssueType(data);
  } catch (e) {
    process.stdout.write(JSON.stringify(buildErrorEnvelope([{
      code: 'FETCH_FAILED',
      message: `Failed to fetch comments for issue #${issue}: ${e.message}`,
    }]), null, 2) + '\n');
    process.exit(1);
  }

  // Find latest review
  const reviewResult = findLatestReview(comments);
  if (!reviewResult.found) {
    process.stdout.write(JSON.stringify(buildErrorEnvelope([{
      code: 'NO_REVIEW',
      message: `No review comments found on issue #${issue}`,
    }]), null, 2) + '\n');
    process.exit(1);
  }

  if (reviewResult.malformed) {
    process.stdout.write(JSON.stringify(buildErrorEnvelope([{
      code: 'MALFORMED_REVIEW',
      message: `Issue #${issue} has a malformed review comment (undefined values in header). Re-run /review-issue --force to generate a valid review.`,
    }]), null, 2) + '\n');
    process.exit(1);
  }

  // Parse findings from review body
  const findings = [...parseFindings(reviewResult.body), ...parseAcVerdictFindings(reviewResult.body)];
  const recommendation = extractRecommendation(reviewResult.body);
  const classified = classifyFindings(findings, { type: issueType, repaired: parseRepaired(reviewResult.body) });

  const suggestions = parseSuggestions(reviewResult.body);

  const envelope = applyPendingFindings(applyStaleReview(
    buildSuccessEnvelope(reviewResult, classified, suggestions, issueType, recommendation),
    issueData, issue
  ), issueData);
  applyRunFlags(envelope, args);
  reportUnrecognizedFlags(envelope, args);
  process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
}

// ─── Module Guard ───

if (require.main === module) {
  main().catch(err => {
    process.stdout.write(JSON.stringify(buildErrorEnvelope([{
      code: 'UNEXPECTED',
      message: err.message,
    }]), null, 2) + '\n');
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  resolveIssueType,
  findLatestReview,
  parseFindings,
  parseAcVerdictFindings,
  parseSuggestions,
  classifyFindings,
  criterionNameIndex,
  criterionNameKey,
  statusForEmoji,
  extractRecommendation,
  buildSuccessEnvelope,
  applyStaleReview,
  applyPendingFindings,
  applyRunFlags,
  buildErrorEnvelope,
  reportUnrecognizedFlags,
};
