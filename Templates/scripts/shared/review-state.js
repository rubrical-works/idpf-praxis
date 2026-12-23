#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Classify an issue's review state for the /work review-state gate (#2577).
 * Returns exactly one of never-reviewed, findings-pending, reviewed-clean, stale-reviewed (#3543) or indeterminate,
 * reading the two signals the review subsystem already writes: the reviewed/pending labels
 * from review-finalize.js determineLabel(), and the `**Reviews:** N` body marker from
 * updateBodyReviewCount(). A stale review keeps its `reviewed` label and is read
 * from the body hash; it is never relabeled `pending` (#4030), and the command line names which reviewed part
 * changed — acceptance criteria, `Files to modify:` or other author content — from the issue's edit history (#4549).
 * Emits a JSON verdict on stdout. Exits 0 on any classification
 * (indeterminate included — the gate fails open), 2 on bad arguments.
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const { execTimed, execFileTimed } = require('./lib/exec.js');
const {
  findReviewsMarker,
  REVIEW_HEADER_PATTERN,
  MALFORMED_REVIEW_HEADER_PATTERN,
  REVIEW_TYPES,
  RECOMMENDATION_PATTERN,
} = require('./lib/review-format.js');

const { computeReviewHash, readReviewHash, changedParts } = require('./lib/review-body-hash.js');
const { validateIssueNumber } = require('./lib/input-validation.js');

/**
 * The five verdicts. Exactly one is returned per classification — the caller's
 * behavior matrix in the /work review-state gate is keyed on these values.
 * `stale-reviewed` (#3543): a `reviewed` label whose recorded body hash no
 * longer matches the body — the issue was rewritten after its review.
 */
const STATES = {
  NEVER_REVIEWED: 'never-reviewed',
  FINDINGS_PENDING: 'findings-pending',
  REVIEWED_CLEAN: 'reviewed-clean',
  STALE_REVIEWED: 'stale-reviewed',
  INDETERMINATE: 'indeterminate'
};

function parseArgs(argv) {
  let raw = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--issue' && argv[i + 1]) raw = argv[++i];
  }
  // #3668: validateIssueNumber, not parseInt — '12abc' and '-5' reached the
  // relabel write (`gh issue edit ${issueNumber}`) as 12 and -5.
  try {
    return { issue: validateIssueNumber(raw === null ? NaN : raw) };
  } catch {
    return { error: 'Missing or invalid --issue <number> argument.' };
  }
}

/**
 * Read the `**Reviews:** N` marker review-finalize.js writes into the issue body.
 *
 * Returns null — not 0 — when the body is unreadable. The distinction is
 * load-bearing: 0 means "readable body, no review recorded" (a genuine
 * never-reviewed signal), while null means "cannot tell" and must route to
 * indeterminate rather than being folded into never-reviewed.
 *
 * @param {string|null|undefined} body - Issue body
 * @returns {number|null} Review count, or null when the body is unreadable
 */
function parseReviewCount(body) {
  if (typeof body !== 'string') return null;
  // Standalone marker line only (#2880), outside every code fence (#4612). A
  // quoted marker read as a recorded review let a bare `reviewed` label
  // classify reviewed-clean, defeating #2869's rule that a label with no
  // marker counts for nothing.
  const match = findReviewsMarker(body);
  return match ? parseInt(match[1], 10) : 0;
}

// ─── Review comments (moved from resolve-preamble.js, #3632) ───
// review-state.js reads the latest review's recommendation to tell a stale
// issue relabeled `pending` from a findings-pending one, and resolve-preamble.js
// requires this file for the same check — so the parsers live here, once.

/**
 * The highest-numbered review comment.
 * @param {Array<{body: string}>} comments
 * @returns {{found: boolean, malformed?: boolean, reviewType?: string, reviewNumber?: number, body?: string}}
 */
function findLatestReview(comments) {
  if (!comments || comments.length === 0) {
    return { found: false };
  }

  let latest = null;
  let malformedFound = false;

  for (const comment of comments) {
    const body = comment && typeof comment.body === 'string' ? comment.body : '';
    const match = body.match(REVIEW_HEADER_PATTERN);
    if (match) {
      const rawType = match[1];
      const reviewNumber = parseInt(match[2], 10);
      const reviewType = REVIEW_TYPES[rawType] || rawType.toLowerCase();

      if (!latest || reviewNumber > latest.reviewNumber) {
        latest = { found: true, reviewType, reviewNumber, body };
      }
    } else if (body.match(MALFORMED_REVIEW_HEADER_PATTERN)) {
      // Track malformed reviews — only report if no well-formed review found
      malformedFound = true;
    }
  }

  if (!latest && malformedFound) {
    return { found: true, malformed: true };
  }

  return latest || { found: false };
}

/**
 * The `### Recommendation` line of a review comment body.
 * @param {string} body
 * @returns {{recommendation: string|null, reason: string|null}}
 */
function extractRecommendation(body) {
  const recIdx = body.indexOf('### Recommendation');
  if (recIdx === -1) {
    return { recommendation: null, reason: null };
  }

  const recSection = body.slice(recIdx);
  const match = recSection.match(RECOMMENDATION_PATTERN);
  if (match) {
    return { recommendation: match[1], reason: match[2] || null };
  }

  return { recommendation: null, reason: null };
}

/**
 * The latest review comment's recommendation, or null when comments are
 * absent or carry no well-formed review.
 * @param {Array<{body: string}>|undefined} comments
 * @returns {string|null}
 */
function latestReviewRecommendation(comments) {
  if (!Array.isArray(comments)) return null;
  const latest = findLatestReview(comments);
  if (!latest.found || latest.malformed) return null;
  return extractRecommendation(latest.body).recommendation;
}

// ─── Review statuses marker (#4519) ───
// A re-review comment counts the criteria and verdicts that passed in both
// reviews instead of listing them, so the statuses behind it ride along in one
// hidden line: review-finalize.js compares the next review against it, and
// resolve-preamble.js reads the collapsed passes back. Values are criterion
// ids or name keys, statuses and short hashes — never text that could hold `-->`.
const REVIEW_STATUSES_PATTERN = /^<!-- review-statuses: (\{.*\}) -->[ \t]*\r?$/m;

/**
 * The hidden statuses line for a review comment.
 * @param {{criteria: Object<string, string>, ac: Object<string, string>}} statuses
 * @returns {string}
 */
function formatReviewStatusesMarker(statuses) {
  return `<!-- review-statuses: ${JSON.stringify(statuses)} -->`;
}

/**
 * The statuses a review comment's hidden line records, or null when the
 * comment has none (a full-format comment) or it does not parse.
 * @param {string} body
 * @returns {{criteria: Object<string, string>, ac: Object<string, string>}|null}
 */
function readReviewStatusesMarker(body) {
  const match = typeof body === 'string' ? body.match(REVIEW_STATUSES_PATTERN) : null;
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    return { criteria: obj(parsed.criteria), ac: obj(parsed.ac) };
  } catch {
    return null;
  }
}

function labelNames(labels) {
  if (!Array.isArray(labels)) return null;
  return labels.map(l => (typeof l === 'string' ? l : l && l.name)).filter(Boolean);
}

/**
 * Classify a single issue's review state.
 *
 * Labels are consulted first because they are the signal review-finalize.js
 * writes last and always. A `pending` label decides on its own — it only ever
 * makes the gate stricter. A `reviewed` label decides only when the body's
 * `**Reviews:** N` marker corroborates it (#2869): the two are written in one
 * finalize run, so a label with no marker was not written by a review.
 *
 * @param {object} issue - Issue object with `labels` and `body`
 * @returns {{state: string, reason: string, signals: object}} Verdict
 */
function classifyReviewState(issue) {
  const indeterminate = (reason, signals) => ({
    state: STATES.INDETERMINATE,
    reason,
    signals: signals || { hasReviewedLabel: null, hasPendingLabel: null, reviewCount: null }
  });

  if (!issue || typeof issue !== 'object') {
    return indeterminate('Issue data absent or not an object.');
  }

  const names = labelNames(issue.labels);
  if (names === null) {
    return indeterminate('Issue labels missing or not an array.');
  }

  const hasReviewedLabel = names.includes('reviewed');
  const hasPendingLabel = names.includes('pending');
  const reviewCount = parseReviewCount(issue.body);
  const signals = { hasReviewedLabel, hasPendingLabel, reviewCount };

  // review-finalize.js adds one review label while removing the other, so both
  // present means a writer outside the review path set one of them.
  if (hasReviewedLabel && hasPendingLabel) {
    return indeterminate('Contradictory labels: both `reviewed` and `pending` present.', signals);
  }

  if (hasPendingLabel) {
    // A stale issue swapped to `pending` before #4030 retired the swap
    // (#3632): the body has moved past the recorded hash and the latest
    // review recommended Ready, so no finding is outstanding — it still needs
    // the re-review `stale-reviewed` gets, not the resolve offer
    // `findings-pending` gets. Nothing writes this shape any more; it is read
    // so issues already swapped classify correctly and are restored.
    // Without comments the recommendation is unknown and `pending` decides.
    const latestRecommendation = latestReviewRecommendation(issue.comments);
    if (typeof latestRecommendation === 'string' && latestRecommendation.startsWith('Ready')) {
      const recorded = readReviewHash(issue.body);
      if (recorded !== null && recorded !== computeReviewHash(issue.body)) {
        return {
          state: STATES.STALE_REVIEWED,
          reason: 'Label `pending` from a stale-review relabel: the latest review recommended Ready, but the body has changed since — re-review before work.',
          signals: { ...signals, hashRecorded: true, hashMatches: false, latestRecommendation, relabeled: true },
          warnings: []
        };
      }
      // The same relabel, with the body edited back to the text the Ready
      // review hashed (#3666): no finding is outstanding and nothing in the
      // body is new, so it is reviewed-clean. review-finalize.js never writes
      // `pending` beside a Ready recommendation, so this is the stale swap,
      // and `restoreReviewed` asks classifyAndRelabel to swap it back.
      if (recorded !== null) {
        return {
          state: STATES.REVIEWED_CLEAN,
          reason: 'Label `pending` from a stale-review relabel, but the body matches the hash the Ready review recorded again — reviewed, no unresolved findings.',
          signals: { ...signals, hashRecorded: true, hashMatches: true, latestRecommendation, restoreReviewed: true },
          warnings: []
        };
      }
    }
    return {
      state: STATES.FINDINGS_PENDING,
      reason: 'Label `pending` — a review completed with findings still unresolved.',
      signals
    };
  }

  if (hasReviewedLabel) {
    // A `reviewed` label is trusted only when the body corroborates it (#2869).
    // review-finalize.js writes the `**Reviews:** N` marker and the label in
    // the same run, so a label with no marker behind it was written by
    // something other than a recorded review — until #2869, the epic
    // propagation block stamping the epic's verdict onto every child. Read
    // as reviewed-clean, that label passed the /work gate silently on stories
    // nobody had reviewed. It is never-reviewed rather than indeterminate
    // because indeterminate fails open and never prompts, which reproduces
    // the symptom under a different name. An unreadable body stays
    // indeterminate: "cannot tell" is not "never".
    if (reviewCount === null) {
      return indeterminate('Label `reviewed` present but the issue body is unreadable.', signals);
    }
    if (reviewCount === 0) {
      return {
        state: STATES.NEVER_REVIEWED,
        reason: 'Label `reviewed` with no `**Reviews:**` marker — the label was written without a recorded review, so it counts for nothing.',
        signals
      };
    }
    // The body hash the review recorded (#3543). A mismatch means the body was
    // rewritten after the review — new criteria, a changed design — which the
    // label alone cannot show. No marker is a review from before the hash
    // existed: reviewed-clean with an `unhashed` warning, so every existing
    // issue does not turn stale at once.
    const recorded = readReviewHash(issue.body);
    const hashMatches = recorded === null ? null : recorded === computeReviewHash(issue.body);
    const hashed = { ...signals, hashRecorded: recorded !== null, hashMatches };
    if (hashMatches === false) {
      return {
        state: STATES.STALE_REVIEWED,
        reason: 'Label `reviewed`, but the body has changed since the review recorded its hash — re-review before work.',
        signals: hashed,
        warnings: []
      };
    }
    // The latest recommendation rides along (#3637): `reviewed` is earned by
    // any "Ready…" recommendation, but /review-prd withholds the PRD reviewed
    // box from "Ready with minor revisions", and create-backlog-review-gate.js
    // needs the string to tell that from a failed box write. Null when the
    // comments are absent or carry no well-formed review.
    return {
      state: STATES.REVIEWED_CLEAN,
      reason: 'Label `reviewed` — a review completed with no unresolved findings.',
      signals: { ...hashed, latestRecommendation: latestReviewRecommendation(issue.comments) },
      warnings: recorded === null ? ['unhashed'] : []
    };
  }

  if (reviewCount === null) {
    return indeterminate('Issue body unreadable and no review label present.', signals);
  }

  if (reviewCount > 0) {
    // The body records a review; the labels cannot say whether it left
    // findings. Picking either state would be wrong roughly half the time.
    return indeterminate(
      `Body records ${reviewCount} review(s) but carries no \`reviewed\`/\`pending\` label.`,
      signals
    );
  }

  return {
    state: STATES.NEVER_REVIEWED,
    reason: 'No review label and no `**Reviews:**` marker — never reviewed.',
    signals
  };
}

/**
 * Undo a stale-review relabel whose cause is gone (#3666): for a verdict
 * flagged `restoreReviewed`, remove `pending` and add `reviewed` back. Any
 * other verdict makes no call. Never throws — a failed swap comes back as
 * `warning`, and the caller's verdict is unchanged.
 *
 * @param {number} issueNumber
 * @param {{state: string, signals?: object}} verdict - classifyReviewState() result
 * @param {Function} [execFn]
 * @returns {{swapped: boolean, removed?: string, added?: string, warning: string|null}}
 */
function restoreReviewed(issueNumber, verdict, execFn = execTimed) {
  if (!verdict || !verdict.signals || !verdict.signals.restoreReviewed) return { swapped: false, warning: null };
  try {
    execFn(`gh issue edit ${issueNumber} --remove-label pending --add-label reviewed`, { encoding: 'utf8' });
    return { swapped: true, removed: 'pending', added: 'reviewed', warning: null };
  } catch (e) {
    return {
      swapped: false,
      warning: `Could not restore #${issueNumber} from \`pending\` to \`reviewed\`: ${e.message}`
    };
  }
}

function fetchIssue(issueNumber, execFn = execTimed) {
  // `comments` lets classifyReviewState recognize a relabeled stale issue (#3632).
  const raw = execFn(`gh issue view ${issueNumber} --json=number,labels,body,comments`, {
    encoding: 'utf8'
  });
  return JSON.parse(typeof raw === 'string' ? raw : String(raw));
}

/**
 * Read the issue, never throwing: a fetch or parse failure comes back as a
 * null issue with a warning.
 */
function tryFetch(issueNumber, execFn) {
  try {
    return { issue: fetchIssue(issueNumber, execFn), warnings: [] };
  } catch (e) {
    return { issue: null, warnings: [`Could not read issue #${issueNumber}: ${e.message}`] };
  }
}

const UNREADABLE_VERDICT = Object.freeze({
  state: STATES.INDETERMINATE,
  reason: 'Issue could not be read.',
  signals: { hasReviewedLabel: null, hasPendingLabel: null, reviewCount: null }
});

function envelope(issueNumber, verdict, warnings) {
  return {
    ok: true,
    issue: issueNumber,
    state: verdict.state,
    reason: verdict.reason,
    signals: verdict.signals,
    warnings: [...warnings, ...(verdict.warnings || [])]
  };
}

/**
 * Fetch and classify. Never throws: a fetch or parse failure is reported as
 * indeterminate with a warning, so a GitHub outage degrades the gate to
 * "proceed" rather than blocking work (the fail-open choice, AC9 of #2577).
 */
function run(issueNumber, execFn = execTimed) {
  const { issue, warnings } = tryFetch(issueNumber, execFn);
  return envelope(issueNumber, issue ? classifyReviewState(issue) : UNREADABLE_VERDICT, warnings);
}

/**
 * The one classify-and-relabel rule (#3666) — the command line, the /work
 * preamble and the tree review gate all call it, so the three cannot drift.
 * Classify the issue; the only label write left is restoreReviewed(): an
 * issue an earlier stale swap (#3632) left on `pending` whose body matches
 * the Ready review's hash again goes back to `reviewed`. A stale review
 * keeps its `reviewed` label (#4030): `stale-reviewed` is read from the
 * hash, so no relabel and no board-status read is ever made for it — the
 * `pending` label means a review left findings, and only that.
 * `relabel` is the restore result, or null when none is called for.
 * Called through module.exports so tests can observe it.
 *
 * @param {object} issue - Issue object with `number`, `labels`, `body` (and `comments`)
 * @param {Function} [execFn]
 * @returns {{verdict: object, relabel: object|null}}
 */
function classifyAndRelabel(issue, execFn = execTimed) {
  const verdict = classifyReviewState(issue);
  if (verdict.signals && verdict.signals.restoreReviewed) {
    return { verdict, relabel: module.exports.restoreReviewed(issue && issue.number, verdict, execFn) };
  }
  return { verdict, relabel: null };
}

// ─── What changed on a stale review (#4549) ───

// The issue body's edit history, newest first: each node's `diff` is the whole
// body as that edit left it. 100 is GitHub's page limit; a review older than
// the last 100 edits is reported as not found.
const EDIT_HISTORY_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { userContentEdits(first: 100) { nodes { diff } } } } }';
// Node's 1 MiB default overflows on a long history (#4586). 100 bodies of
// GitHub's 65,536 characters at 4 bytes each is 25 MiB; the rest is JSON.
const HISTORY_MAX_BUFFER_MIB = 32;
const PART_NAMES = Object.freeze({
  'acceptance-criteria': 'acceptance criteria',
  'files-to-modify': '`Files to modify:`',
  other: 'other author content',
});

/**
 * The issue body as each of its last 100 edits left it, newest first. Throws
 * on a failed call or a response with no edit list.
 * @returns {string[]}
 */
function fetchBodyHistory(issueNumber, execFileFn = execFileTimed) {
  const raw = execFileFn('gh', [
    'api', 'graphql',
    '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `number=${issueNumber}`,
    '-f', `query=${EDIT_HISTORY_QUERY}`,
  ], { encoding: 'utf8', maxBuffer: HISTORY_MAX_BUFFER_MIB * 1024 * 1024 });
  const parsed = JSON.parse(typeof raw === 'string' ? raw : String(raw));
  const edits = parsed && parsed.data && parsed.data.repository && parsed.data.repository.issue
    && parsed.data.repository.issue.userContentEdits;
  if (!edits || !Array.isArray(edits.nodes)) throw new Error('the response carries no edit history');
  return edits.nodes.map((n) => (n && typeof n.diff === 'string' ? n.diff : null)).filter((b) => b !== null);
}

/**
 * Which reviewed parts changed on a stale-reviewed issue: the body diffed
 * against the newest version in its edit history whose hash is the one the
 * review recorded. `changed` is null, with a warning, when that version
 * cannot be read or found. Never throws.
 * @returns {{changed: string[]|null, warning: string|null}}
 */
function staleCause(issueNumber, body, execFileFn = execFileTimed) {
  const recorded = readReviewHash(body);
  let history;
  try {
    history = fetchBodyHistory(issueNumber, execFileFn);
  } catch (e) {
    const why = e.code === 'ENOBUFS' ? `its edit history is larger than the ${HISTORY_MAX_BUFFER_MIB} MiB read limit.` : e.message;
    return { changed: null, warning: `Could not read what changed on #${issueNumber} since its review: ${why}` };
  }
  // A review recorded before #4549 hashed the work-record lines too.
  const reviewed = history.find((b) => computeReviewHash(b) === recorded || computeReviewHash(b, { workRecords: false }) === recorded);
  if (reviewed === undefined) {
    return { changed: null, warning: `Could not read what changed on #${issueNumber} since its review: no version in its last ${history.length} edits matches the recorded review hash.` };
  }
  return { changed: changedParts(reviewed, body), warning: null };
}

/** The reason sentence for a stale verdict's `changed`, or '' when it is unknown. */
function causeSentence(changed) {
  if (!Array.isArray(changed)) return '';
  // Empty: the reviewed version and the body differ only in what the hash now
  // excludes, so only a hash recorded before #4549 can have read them as different.
  if (changed.length === 0) return ' No reviewed part changed: the difference is work-record lines a hash recorded before #4549 counted.';
  return ` Changed since the review: ${changed.map((id) => PART_NAMES[id]).join(', ')}.`;
}

/**
 * The command line's call: fetch, then classifyAndRelabel (#3666, #4030).
 * `relabel` is the restore made, or null when none was called for; a failed
 * restore joins `warnings` and changes nothing else. A stale-reviewed verdict
 * also names what changed (#4549): `signals.changed` and a sentence in
 * `reason`, or null and a warning when the edit history cannot say.
 */
function runAndRelabel(issueNumber, execFn = execTimed, execFileFn = execFileTimed) {
  const { issue, warnings } = tryFetch(issueNumber, execFn);
  if (!issue) return { ...envelope(issueNumber, UNREADABLE_VERDICT, warnings), relabel: null };
  const { verdict: classified, relabel } = module.exports.classifyAndRelabel({ ...issue, number: issueNumber }, execFn);
  let verdict = classified;
  const extra = relabel && relabel.warning ? [relabel.warning] : [];
  if (verdict.state === STATES.STALE_REVIEWED) {
    const cause = staleCause(issueNumber, issue.body, execFileFn);
    verdict = {
      ...verdict,
      reason: `${verdict.reason}${causeSentence(cause.changed)}`,
      signals: { ...verdict.signals, changed: cause.changed },
    };
    if (cause.warning) extra.push(cause.warning);
  }
  const out = envelope(issueNumber, verdict, warnings);
  return {
    ...out,
    relabel,
    warnings: [...out.warnings, ...extra]
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    process.stderr.write(args.error + '\n');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(runAndRelabel(args.issue), null, 2) + '\n');
  process.exit(0);
}

module.exports = {
  STATES,
  parseArgs,
  parseReviewCount,
  labelNames,
  classifyReviewState,
  findLatestReview,
  extractRecommendation,
  latestReviewRecommendation,
  formatReviewStatusesMarker,
  readReviewStatusesMarker,
  restoreReviewed,
  classifyAndRelabel,
  fetchIssue,
  fetchBodyHistory,
  staleCause,
  run,
  runAndRelabel
};

// After the exports (#3680): runAndRelabel calls module.exports.classifyAndRelabel,
// which is still the empty default object if main() runs above this assignment.
if (require.main === module) main();
