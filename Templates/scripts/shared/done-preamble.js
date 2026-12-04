#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.126.0
 * @description Consolidate deterministic validation and status transitions for the /done command into a single script invocation. Replaces 6-8 sequential tool round-trips. Validates issue state, checks acceptance criteria, detects epic membership, and returns structured JSON envelope for LLM continuation.
 *
 * Epic guard (#2367): the conditional auto-move-to-done is skipped when the
 * issue has the `epic` label. The /done command spec's Step 1a epic flow
 * expects sub-issues to transition to Done first, then the epic itself.
 * Skipping the move here lets the caller orchestrate that ordering instead
 * of inverting it (which would require post-hoc recovery via `gh pmu move`).
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const fs = require('fs');
const path = require('path');
const { execTimedAsync, DEFAULT_TIMEOUT_MS } = require('./lib/exec.js');
const { findRetired, wantsHelp, helpEnvelope } = require('./lib/command-args.js');

// Every spawn here goes through the timed wrapper (#2469). classifyError has
// always had a TIMEOUT branch; until these spawns were bounded there was no
// input that could reach it.
// #4090: every gh command here runs through this one executor, which refuses
// a mutation inside an idpf-implementer run before it spawns (a rejection,
// as a failed spawn would be).
const { guardGhCommand } = require('./lib/gh.js');
async function execAsync(cmd, opts) {
  guardGhCommand(cmd, { spawnFns: [execTimedAsync], source: 'done-preamble.js' });
  return execTimedAsync(cmd, opts);
}
const SCHEMA_VERSION = 1;
const EXEC_OPTS = { encoding: 'utf-8' };

// ─── Error Classification ───

/**
 * Classify an error message into a specific error code
 * @param {string} errorMessage - Raw error message or stderr content
 * @param {string} defaultCode - Default code if no pattern matches
 * @returns {string} Classified error code
 */
function classifyError(errorMessage, defaultCode) {
  if (!errorMessage) return defaultCode;
  const msg = errorMessage.toLowerCase();

  if (msg.includes('etimedout') || msg.includes('timed out') || msg.includes('timeout')) {
    return 'TIMEOUT';
  }
  if (msg.includes('rate limit')) {
    return 'RATE_LIMIT';
  }
  if (msg.includes('authentication required') || msg.includes('auth login') || msg.includes('not logged')) {
    return 'AUTH_FAILED';
  }
  if (msg.includes('unknown command') && msg.includes('pmu')) {
    return 'PMU_MISSING';
  }

  return defaultCode;
}

// ─── Execution Safety ───

/**
 * Safe async exec wrapper — never throws
 * @param {string} cmd
 * @returns {Promise<string|null>} Trimmed output or null on failure
 */
async function execSafe(cmd) {
  try {
    const { stdout } = await execAsync(cmd, EXEC_OPTS);
    return stdout.trim();
  } catch (_e) {
    return null;
  }
}

/**
 * Async exec wrapper that returns parsed JSON or an error object.
 * @param {string} cmd
 * @param {string} errorCode - Default error code to use on failure
 * @param {string} errorMsg - Error message prefix
 * @returns {Promise<{ data: object } | { error: { code: string, message: string } }>}
 */
async function execJSON(cmd, errorCode, errorMsg) {
  let output;
  try {
    const { stdout } = await execAsync(cmd, EXEC_OPTS);
    output = stdout.trim();
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    const code = classifyError(msg, errorCode);
    return { error: { code, message: `${errorMsg}: ${msg}` } };
  }
  try {
    return { data: JSON.parse(output) };
  } catch (_e) {
    return { error: { code: 'INVALID_RESPONSE', message: `${errorMsg}: could not parse JSON` } };
  }
}

// ─── Argument Parsing ───

/**
 * Parse command-line arguments for done-preamble
 * @param {string[]} args
 * @returns {{ mode: string, issues?: number[], forceMove?: boolean, yes?: boolean } | { error: { code: string, message: string } }}
 */
function parseArgs(args) {
  // No args → discovery mode (will be implemented in Story #1557)
  if (args.length === 0) {
    return { mode: 'discovery' };
  }

  // --help takes precedence over every other argument and performs no action (#3030).
  if (wantsHelp(args)) return { mode: 'help' };
  // `-y` was dropped for `--yes` (#3030); refused rather than silently ignored.
  const retired = findRetired('done', args);
  if (retired) return { error: { code: 'RETIRED_ARGUMENT', message: retired.message } };

  const forceMove = args.includes('--force-move');
  const yes = args.includes('--yes');
  // --release-handoff performs the post-release gate hand-off (#3453); only
  // carried when given, so existing envelopes are unchanged.
  const releaseHandoff = args.includes('--release-handoff');
  const hasAll = args.includes('--all');

  // --all conflicts with --issue/--issues
  if (hasAll) {
    if (args.includes('--issue') || args.includes('--issues')) {
      return { error: { code: 'CONFLICTING_ARGS', message: '--all cannot be combined with --issue or --issues.' } };
    }
    const result = { mode: 'discovery', all: true };
    if (yes) result.yes = true;
    return result;
  }

  const flagIndex = args.indexOf('--issue');
  if (flagIndex !== -1) {
    const raw = args[flagIndex + 1];
    if (!raw) {
      return { error: { code: 'MISSING_ARGUMENT', message: '--issue requires a value.' } };
    }
    const cleaned = raw.replace(/^#/, '');
    const num = parseInt(cleaned, 10);
    if (isNaN(num) || num <= 0 || String(num) !== cleaned) {
      return { error: { code: 'INVALID_ARGUMENT', message: `Invalid issue number: "${raw}". Must be a positive integer.` } };
    }
    const result = { mode: 'single', issues: [num], forceMove };
    if (releaseHandoff) result.releaseHandoff = true;
    if (yes) result.yes = true;
    return result;
  }

  const issuesIndex = args.indexOf('--issues');
  if (issuesIndex !== -1) {
    const raw = args[issuesIndex + 1];
    if (!raw) {
      return { error: { code: 'MISSING_ARGUMENT', message: '--issues requires a comma-separated list.' } };
    }
    // #3668: the same round-trip check --issue applies, per element — parseInt
    // alone read '12abc' as 12.
    const tokens = raw.split(',').map(s => s.trim().replace(/^#/, ''));
    const nums = tokens.map(t => parseInt(t, 10));
    if (nums.some((n, i) => isNaN(n) || n <= 0 || String(n) !== tokens[i])) {
      return { error: { code: 'INVALID_ARGUMENT', message: `Invalid issue numbers in: "${raw}".` } };
    }
    const result = { mode: 'batch', issues: nums, forceMove };
    if (releaseHandoff) result.releaseHandoff = true;
    if (yes) result.yes = true;
    return result;
  }

  // Unrecognized args with only --force-move
  if (forceMove && args.length === 1) {
    return { error: { code: 'MISSING_ARGUMENT', message: '--force-move requires --issue or --issues.' } };
  }

  return { error: { code: 'MISSING_ARGUMENT', message: 'No recognized arguments. Use --issue N or --issues "N,N".' } };
}

// ─── Data Gathering ───

/**
 * Fetch all issue data (issue fields + project status) in a single API call.
 * Replaces separate gatherIssueData + gatherStatusData calls.
 * @param {number} issueNum
 * @returns {Promise<{ issue: object, status: string } | { error: { code: string, message: string } }>}
 */
async function gatherAllData(issueNum) {
  const result = await execJSON(
    `gh pmu view ${issueNum} --json=number,title,labels,body,state,status,parentIssue`,
    'NOT_FOUND',
    `Issue #${issueNum} not found`
  );
  if (result.error) return result;
  if (result.data.state === 'CLOSED') {
    return { error: { code: 'CLOSED', message: `Issue #${issueNum} is already closed.` } };
  }
  // Normalize labels: gh pmu view returns flat strings, gh issue view returned objects.
  // Downstream code accesses label.name — wrap strings in objects for compatibility.
  const rawLabels = result.data.labels || [];
  const labels = rawLabels.map(l => typeof l === 'string' ? { name: l } : l);

  return {
    issue: {
      number: result.data.number,
      title: result.data.title,
      labels,
      body: result.data.body,
      state: result.data.state
    },
    status: (result.data.status || '').toLowerCase(),
    parent: result.data.parentIssue || null
  };
}

// ─── Default-Mode Epic Continuation (#3325) ───

const labelNames = (labels) => (labels || []).map(l => (typeof l === 'string' ? l : l && l.name));
/** The one epic-label predicate (#3667): labels as objects or strings; null entries tolerated. */
const hasEpicLabel = (labels) => labelNames(labels).includes('epic');
const PROCESSED_STATUSES = new Set(['in review', 'in_review', 'done']);

/**
 * Decide whether /done on a sub-issue hands back to /work on its parent epic.
 * A default-mode epic advances one sub-issue per `/work #<epic>` invocation, so
 * the continuation is due while an open sibling is still unprocessed — not In
 * review, not Done, and not qa-required (which /work skips for /qa).
 * @param {{ issueNumber: number, parent: { number: number, labels: Array }|null,
 *           siblings: Array<{ number: number, status?: string, labels?: Array }> }} input
 * @returns {{ epic: number, remaining: number[], guidance: string[] }|null}
 */
function buildEpicContinuation({ issueNumber, parent, siblings }) {
  if (!parent || !hasEpicLabel(parent.labels)) return null;
  const remaining = (siblings || [])
    .filter(s => s.number !== issueNumber)
    .filter(s => !PROCESSED_STATUSES.has(String(s.status || '').toLowerCase()))
    .filter(s => !labelNames(s.labels).includes('qa-required'))
    .map(s => s.number);
  if (remaining.length === 0) return null;
  return { epic: parent.number, remaining, guidance: [`Next: /work #${parent.number}`] };
}

/**
 * Look up the parent epic's open siblings and build the continuation.
 * No parent → no call. Every lookup failure is a warning, never a /done failure.
 * @param {number} issueNum
 * @param {{ number: number }|null} parentRef - `parentIssue` from the issue view
 * @param {Function} [execJSONFn] - injectable for tests
 * @param {Map<number, object>|null} [parentViews] - a batch's cache of parent
 *   `labels,subIssues` views (#4029): every child of one parent shares a single
 *   lookup. A hit costs no call; a failed lookup is never cached.
 * @returns {Promise<{ nextSteps: object|null, calls: number, warning?: string }>}
 */
async function resolveEpicContinuation(issueNum, parentRef, execJSONFn = execJSON, parentViews = null) {
  if (!parentRef || !parentRef.number) return { nextSteps: null, calls: 0 };
  const epicNum = parentRef.number;
  // A { code, message } object like every other warnings[] entry (#3357).
  const warning = {
    code: 'EPIC_CONTINUATION_UNAVAILABLE',
    message: `Could not check parent #${epicNum} for unprocessed sub-issues; run /work #${epicNum} if any remain.`,
  };
  let calls = 0;
  let parentResult = parentViews ? parentViews.get(epicNum) : undefined;
  if (!parentResult) {
    parentResult = await execJSONFn(`gh pmu view ${epicNum} --json=labels,subIssues`, 'NOT_FOUND', `Issue #${epicNum} not found`);
    calls++;
    if (parentViews && !parentResult.error) parentViews.set(epicNum, parentResult);
  }
  if (parentResult.error) return { nextSteps: null, calls, warning };
  const parent = { number: epicNum, labels: parentResult.data.labels };
  if (!hasEpicLabel(parent.labels)) return { nextSteps: null, calls };
  const open = (parentResult.data.subIssues || [])
    .filter(s => String(s.state || '').toUpperCase() === 'OPEN' && s.number !== issueNum)
    .map(s => s.number);
  if (open.length === 0) return { nextSteps: null, calls };
  const sibResult = await execJSONFn(`gh pmu view ${open.join(' ')} --json=number,status,labels`, 'NOT_FOUND', 'Sub-issues not found');
  calls++;
  if (sibResult.error) return { nextSteps: null, calls, warning };
  const siblings = Array.isArray(sibResult.data) ? sibResult.data : [sibResult.data];
  return { nextSteps: buildEpicContinuation({ issueNumber: issueNum, parent, siblings }), calls };
}

// ─── Label Detection ───

/**
 * Check if issue has PRD label
 * @param {Array<{ name: string }>} labels
 * @returns {boolean}
 */
function hasPrdLabel(labels) {
  return labelNames(labels).includes('prd');
}

/**
 * Check if issue is an approval gate (test-plan + approval-required)
 * @param {Array<{ name: string }>} labels
 * @returns {boolean}
 */
function isApprovalGate(labels) {
  const names = labelNames(labels);
  return names.includes('test-plan') && names.includes('approval-required');
}

// ─── Move Eligibility and the Epic Guard Skip Signal (#2670) ───

/**
 * Would a move to Done be attempted, ignoring the epic guard?
 * @param {boolean} forceMove
 * @param {{ requiresConfirmation?: boolean }|null} diffVerification
 * @returns {boolean}
 */
function isMoveEligible(forceMove, diffVerification) {
  return Boolean(forceMove || (diffVerification && !diffVerification.requiresConfirmation));
}

/**
 * Classify whether the epic guard (#2367) suppressed a move that would
 * otherwise have happened, so the envelope can report it (#2670).
 *
 * Emits a reason ONLY when a move was actually suppressed. An epic reached
 * without --force-move and without a clean diff verification would not have
 * moved anyway, so reporting a skip there would restate the guard rather than
 * report an event -- the same vacuous signal this exists to replace.
 *
 * @param {{ labels?: Array<{ name: string }>, forceMove?: boolean, diffVerification?: object|null }} input
 * @returns {{ skippedReason: string|null, warning: { code: string, message: string }|null }}
 */
function classifyMoveSkip({ labels, forceMove, diffVerification } = {}) {
  if (!hasEpicLabel(labels) || !isMoveEligible(forceMove, diffVerification)) {
    return { skippedReason: null, warning: null };
  }
  return {
    skippedReason: 'epic-guard',
    warning: {
      code: 'EPIC_MOVE_SKIPPED',
      message: 'Move to Done was suppressed by the epic guard (#2367): this issue '
        + 'carries the epic label, so the /done epic flow closes sub-issues first, '
        + 'then closes the epic explicitly with gh pmu move <epic> --status done '
        + '--force. The preamble will not move it.'
    }
  };
}

// ─── PRD Reference Parsing ───

/**
 * Parse PRD reference from issue body (**PRD:** #NNN or **PRD Tracker:** #NNN)
 * @param {string|null|undefined} body
 * @returns {number|null}
 */
function parsePrdReference(body) {
  if (!body) return null;
  // Try **PRD Tracker:** first (more specific)
  const trackerMatch = body.match(/\*\*PRD Tracker:\*\*\s*#(\d+)/);
  if (trackerMatch) return parseInt(trackerMatch[1], 10);
  // Fall back to **PRD:**
  const prdMatch = body.match(/\*\*PRD:\*\*\s*#(\d+)/);
  if (prdMatch) return parseInt(prdMatch[1], 10);
  return null;
}

/**
 * Next-step guidance for an approval-gate issue (#1481, #1867, #3641).
 *
 * The tracker comes from the body's `#N` reference when there is one; for a
 * test plan approval that cites its PRD by file path, it comes from the
 * lifecycle-box lookup (#3636) this run already made — never a second search,
 * so the guidance and `gates.lifecycleBox` cannot name different trackers. An
 * ambiguous, failed or empty lookup names no tracker.
 *
 * @param {{ labels: Array<{name:string}>, body: string, lifecycleBox?: object|null }} input
 * @returns {{ prdTracker: number|null, guidance: string[] }|null} null when not an approval gate
 */
function buildApprovalNextSteps({ labels, body, lifecycleBox = null }) {
  if (!isApprovalGate(labels)) return null;
  const isTestPlanApproval = labelNames(labels).includes('test-plan');
  let prdRef = parsePrdReference(body);
  if (!prdRef && isTestPlanApproval && lifecycleBox && lifecycleBox.tracker
      && lifecycleBox.reason !== 'ambiguous-tracker') {
    prdRef = lifecycleBox.tracker;
  }
  // A test plan approval implies a reviewed PRD (test plans are derived from
  // reviewed PRDs) — no PRD review suggestion (#1867).
  if (prdRef && isTestPlanApproval) {
    return { prdTracker: prdRef, guidance: [`/create-backlog #${prdRef} — decompose into epics/stories`] };
  }
  if (prdRef) {
    return {
      prdTracker: prdRef,
      guidance: [
        `/review-prd #${prdRef} — review the PRD before decomposition`,
        `/create-backlog #${prdRef} — decompose into epics/stories (after review)`
      ]
    };
  }
  return { prdTracker: null, guidance: ['Review the linked PRD before running /create-backlog.'] };
}

/** Combine approval guidance with the epic continuation (#3325); either may be null. */
function mergeNextSteps(approval, continuation) {
  if (!continuation) return approval;
  if (!approval) return continuation;
  return { ...approval, ...continuation, guidance: [...approval.guidance, ...continuation.guidance] };
}

// ─── Status Validation ───

/**
 * Validate that issue is in in_review status (required for /done)
 * @param {string} status - Lowercase status string
 * @param {number} issueNum
 * @returns {{ valid: true } | { error: { code: string, message: string, suggestion?: string } }}
 */
function validateStatus(status, issueNum) {
  const normalized = status.replace(/_/g, ' ').toLowerCase().trim();
  if (normalized === 'in review') {
    return { valid: true };
  }

  const suggestions = {
    'in progress': `Issue #${issueNum} is still in progress. Complete work first via /work.`,
    'done': `Issue #${issueNum} is already done.`,
    'backlog': `Issue #${issueNum} is in backlog. Move to in_progress first via /work.`
  };

  const suggestion = suggestions[normalized] ||
    `Issue #${issueNum} is in "${status}" status. Move to in_review first via /work.`;

  return {
    error: {
      code: normalized === 'done' ? 'ALREADY_DONE' : 'WRONG_STATUS',
      message: suggestion,
      suggestion: normalized === 'in progress' ? 'Use /work to complete the issue first.' : undefined
    }
  };
}

// ─── Envelope Builders ───

/**
 * Build a success envelope
 * @param {object} context
 * @param {object} gates
 * @param {Array} warnings
 * @returns {object}
 */
function buildSuccessEnvelope(context, gates, warnings) {
  return {
    ok: true,
    version: SCHEMA_VERSION,
    context: context || {},
    gates: gates || {},
    errors: [],
    warnings: warnings || [],
    roundTrips: 0
  };
}

/**
 * Build an error envelope
 * @param {Array<{ code: string, message: string, suggestion?: string }>} errors
 * @returns {object}
 */
function buildErrorEnvelope(errors) {
  return {
    ok: false,
    version: SCHEMA_VERSION,
    context: {},
    gates: {},
    errors,
    warnings: [],
    roundTrips: 0
  };
}

// ─── CI Pre-Check ───

/**
 * Gather CI workflow data using ci-watch.js's hasPushWorkflows()
 * @returns {{ hasPushWorkflows: boolean, workflowFiles: string[] }}
 */
function gatherCiData() {
  let hasPush = false;
  let workflowFiles = [];

  try {
    const ciWatch = require(path.join(__dirname, 'ci-watch.js'));
    hasPush = ciWatch.hasPushWorkflows();
  } catch (_e) {
    // ci-watch.js not available — default to false
  }

  // List workflow files
  const workflowsDir = path.join(process.cwd(), '.github', 'workflows');
  try {
    workflowFiles = fs.readdirSync(workflowsDir)
      .filter(f => f.endsWith('.yml') || f.endsWith('.yaml'));
  } catch (_e) {
    // No workflows directory
  }

  return { hasPushWorkflows: hasPush, workflowFiles };
}

// ─── Branch Tracker ───

/**
 * Resolve the branch tracker for the current branch
 * @returns {number|null}
 */
function resolveTracker() {
  try {
    const activeLabel = require(path.join(__dirname, 'lib', 'active-label.js'));
    return activeLabel.getTrackerForBranch();
  } catch (_e) {
    return null;
  }
}

/**
 * Link a completed issue to the branch tracker (best-effort)
 * @param {number} issueNum
 * @param {number|null} trackerNum
 * @returns {Promise<{ linked: boolean, warning?: { code: string, message: string } }>}
 */
async function linkToTracker(issueNum, trackerNum) {
  if (!trackerNum) {
    return { linked: false };
  }
  try {
    await execAsync(`gh pmu sub add ${trackerNum} ${issueNum}`, EXEC_OPTS);
    return { linked: true };
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    // Best-effort — "already a sub-issue" is success
    if (msg.includes('already')) {
      return { linked: true };
    }
    return {
      linked: false,
      warning: { code: 'TRACKER_LINK_FAILED', message: `Failed to link #${issueNum} to tracker #${trackerNum}: ${msg}` }
    };
  }
}

// ─── Diff Verification ───

/**
 * Run diff verification by calling done-verify.js
 * @param {number} issueNum
 * @returns {Promise<{ diffVerification: object } | { error: { code: string, message: string } }>}
 */
async function runDiffVerification(issueNum) {
  const verifyScript = path.join(__dirname, 'done-verify.js');
  let output;
  try {
    const { stdout } = await execAsync(
      `node "${verifyScript}" --issue ${issueNum}`,
      EXEC_OPTS
    );
    output = stdout.trim();
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    return {
      error: {
        code: 'VERIFY_ERROR',
        message: `done-verify.js failed: ${msg}`
      }
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch (_e) {
    return {
      error: {
        code: 'INVALID_JSON',
        message: 'done-verify.js returned invalid JSON'
      }
    };
  }

  // Determine if confirmation is needed
  const hasWarnings = (parsed.warnings || []).length > 0;
  const noCommits = (parsed.commits || []).length === 0;
  const requiresConfirmation = hasWarnings || noCommits;

  return {
    diffVerification: {
      ...parsed,
      requiresConfirmation
    }
  };
}

// ─── Status Transitions ───

/**
 * Move an issue to done status
 * @param {number} issueNum
 * @returns {Promise<{ moved: boolean, error?: { code: string, message: string } }>}
 */
async function moveToDone(issueNum) {
  try {
    await execAsync(`gh pmu move ${issueNum} --status done`, EXEC_OPTS);
    return { moved: true };
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    return {
      moved: false,
      error: { code: 'MOVE_FAILED', message: `Failed to move #${issueNum} to done: ${msg}` }
    };
  }
}

/**
 * Bound on the one batched `gh pmu move` spawn (#4050). It grows with the
 * batch — one call does every member's mutation — but never past
 * BATCH_MOVE_TIMEOUT_CAP_MS. The cap dates from when /done --all ran the
 * preamble as one foreground Bash call, whose default limit is 120000 ms; an
 * uncapped bound reached that at 30 issues before a single fallback move was
 * counted (#4238 moved the call to the background). The same
 * ceiling as assign-branch.js's batched move; moveManyToDone further clips
 * it to what is left of MOVE_BUDGET_MS, less MOVE_VERIFY_RESERVE_MS (#4092).
 */
const BATCH_MOVE_TIMEOUT_CAP_MS = 90000;

/**
 * Budget for a /done --issues run's moves (#4050), measured from the start of
 * the batched move (#4238). #4050 measured it from runBatch's start so the
 * whole run fit one foreground Bash call; a 46-issue preparation then left the
 * batched move 4185 ms. /done Step 1 now runs the moving call in the
 * background, so preparation is no longer deducted. The batched call's
 * timeout is clipped to what is left; each fallback move is bounded by
 * lib/exec.js DEFAULT_TIMEOUT_MS and only started when that bound still fits.
 * A member that does not fit is reported MOVE_FAILED without another move
 * spawn (a batch cut off at its timeout first reads unconfirmed members' board
 * status, within MOVE_VERIFY_RESERVE_MS — #4092 — and, when no fallback fits,
 * reads them once more after CUTOFF_RECHECK_DELAY_MS — #4238). The finish
 * phase's own gh calls are bounded per call only, and its post-move state
 * check by CLOSE_CHECK_BUDGET_MS (#4070). The batched move and its fallbacks
 * share this one budget; assign-branch.js assignIssuesToBranch shares the
 * same MOVE_BUDGET_MS between its batched move and fallbacks (#4091), but
 * still measures it from its own run's start: /assign-branch runs in the
 * foreground.
 */
const MOVE_BUDGET_MS = 90000;

/**
 * Part of MOVE_BUDGET_MS the batched spawn leaves unused (#4092), so a board
 * status read still fits when that spawn is cut off at its timeout. It is also
 * each status read's own bound; the reads run side by side, so together they
 * take about one reserve, however many members went unconfirmed. The
 * re-check after a failed fallback is not given this reserve: it is clipped to
 * what is left of MOVE_BUDGET_MS, and skipped once that is spent (#4174).
 */
const MOVE_VERIFY_RESERVE_MS = 10000;

/**
 * Wait, after a batched move cut off at its timeout, before unconfirmed
 * members not yet Done are read once more (#4238). The timeout kill can miss
 * a gh grandchild that goes on moving members after the first read.
 */
const CUTOFF_RECHECK_DELAY_MS = 5000;

/**
 * Read one issue's board status (`gh pmu view <n> --json=status`).
 * @param {number} issueNum
 * @param {number} timeout - bound on the spawn, in ms
 * @param {Function} [exec] - injectable for tests; defaults to the guarded executor
 * @returns {Promise<string|null>} the status name, or null when the output carries none
 * @throws when the spawn fails or its output is not JSON (moveManyToDone reads that as unreadable)
 */
async function readBoardStatus(issueNum, timeout, exec = execAsync) {
  const { stdout } = await exec(`gh pmu view ${issueNum} --json=status`, { ...EXEC_OPTS, timeout });
  const data = JSON.parse(String(stdout || '').trim());
  return data && typeof data.status === 'string' ? data.status : null;
}

/**
 * Added to the batched move's bound per member, below the cap (#4091). Equal
 * to assign-branch.js PER_ISSUE_MOVE_MS; the parity test in
 * tests/scripts/shared/done-preamble.test.js pins the two together.
 */
const PER_MEMBER_MOVE_MS = 3000;

/**
 * @param {number} count - members in the batch
 * @returns {number} timeout in ms for the batched move spawn
 */
function batchMoveTimeoutMs(count) {
  return Math.min(DEFAULT_TIMEOUT_MS + PER_MEMBER_MOVE_MS * Math.max(0, count), BATCH_MOVE_TIMEOUT_CAP_MS);
}

/**
 * Move several issues to Done in one `gh pmu move <n> <n> … --status done --yes`
 * call (#4029). The project and field metadata every move fetches — most of
 * its time — is then paid once per batch instead of once per issue.
 *
 * Each issue's outcome is still its own. The multi-issue form validates every
 * member's checkboxes before it changes anything, and refuses the whole batch
 * when one member fails; it prints `Updating #N... done` for each member it
 * did move. A member with no `done` line — the whole batch refused, a member
 * skipped or failed — is moved again on its own with moveToDone, so it reports
 * exactly what a one-issue run would: moved, or MOVE_FAILED with its own error.
 *
 * The gh-pmu contract this relies on, read from gh-pmu 1.8.0 source
 * (`cmd/move.go`, `runMoveWithDeps`, at commit f4df12b):
 * - Checkbox validation (`validateStatusTransition`, line 429) runs for every
 *   member before any change, and a failure returns the errors without
 *   updating anything (line 451: `if !opts.dryRun && validationErrors.HasErrors()`).
 *   That happens before `--yes` is read (line 520), so `--yes` only answers the
 *   bulk-update confirmation. It never waives validation: only `--force` does.
 * - With more than one issue argument (`multiIssueMode`, line 475), each member
 *   prints `Updating #N... ` (line 605) followed by `done` (line 704),
 *   `failed` (lines 633, 681) or `skipped (not in project)` (line 611).
 * The fixtures in tests/scripts/shared/done-preamble.test.js (#4029) follow
 * that output shape.
 *
 * A member with no `done` line ends in one of three outcomes (#4092):
 * - **Unknown, then resolved:** the batched call was cut off by its timeout,
 *   so gh-pmu may have moved the member before its `done` line was written.
 *   Its board status is read (`readStatus`, bounded by
 *   MOVE_VERIFY_RESERVE_MS, which the batched spawn leaves unused). Done
 *   reports it moved; otherwise it falls back to moveToDone when the budget
 *   fits. When not, it is read once more after CUTOFF_RECHECK_DELAY_MS
 *   (#4238): Done then reports it moved, and anything else is MOVE_FAILED
 *   with an "outcome unknown" message. Every member reported moved, however
 *   it was confirmed, goes through runBatch's post-move close-state check. A
 *   fallback that fails is checked against the board once more, bounded by
 *   what is left of the move budget (at most MOVE_VERIFY_RESERVE_MS), and not
 *   at all once the budget is spent: it then keeps the fallback's error (#4174).
 * - **Attempted, not moved:** the batched call returned or failed on its own.
 *   The member falls back to moveToDone when the budget fits; otherwise it is
 *   MOVE_FAILED saying the batched call did not move it and no fallback fit.
 * - **Not attempted:** no call ran for it — a single issue, or a batch whose
 *   budget was spent before the batched call could start. MOVE_FAILED with
 *   "not attempted — the … move budget was spent".
 *
 * @param {number[]} issueNums
 * @param {{ moveOne?: Function, exec?: Function, readStatus?: Function, now?: Function, wait?: Function, start?: number, budgetMs?: number }} [deps] -
 *   `start` is when the budget began, this call's own start by default (runBatch
 *   never passes one, so preparation time does not count — #4238);
 *   `readStatus(n, timeoutMs)` resolves an issue's
 *   board status name; the rest are injectable for tests
 * @returns {Promise<{ results: Map<number, object>, calls: number, fallback: number[] }>}
 *   `results` holds a moveToDone-shaped result per issue; `fallback` names the
 *   issues moved on their own after the batched call. A member the move
 *   budget cannot fit (#4050) is MOVE_FAILED and not in `fallback`. `calls`
 *   counts move spawns only, not status reads.
 */
async function moveManyToDone(issueNums, deps = {}) {
  const moveOne = deps.moveOne || moveToDone;
  const exec = deps.exec || execAsync;
  const readStatus = deps.readStatus || readBoardStatus;
  const now = deps.now || Date.now;
  const wait = deps.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const budgetMs = deps.budgetMs ?? MOVE_BUDGET_MS;
  // The budget runs from the caller's start when given, else from here: the
  // batched move's own start (#4238).
  const start = deps.start ?? now();
  const remaining = () => budgetMs - (now() - start);
  const budgetSpent = (n) => ({
    moved: false,
    error: { code: 'MOVE_FAILED', message: `Failed to move #${n} to done: not attempted — the ${budgetMs} ms move budget was spent` },
  });
  const noFallback = (n) => ({
    moved: false,
    error: { code: 'MOVE_FAILED', message: `Failed to move #${n} to done: the batched move did not report it done, and no fallback move fit the ${budgetMs} ms move budget` },
  });
  // `cutAfterMs` is the batched spawn's own timeout — the limit that cut it
  // off — never budgetMs, which the spawn is clipped below.
  const outcomeUnknown = (n, status, cutAfterMs) => ({
    moved: false,
    error: {
      code: 'MOVE_FAILED',
      message: `Failed to move #${n} to done: the batched move attempted it and was cut off by its ${cutAfterMs} ms timeout; its outcome is unknown (board status ${status == null ? 'unreadable' : `"${status}"`}, and a gh process the kill did not reach may still move it), and no fallback move fit the ${budgetMs} ms move budget`,
    },
  });
  const nums = [...new Set(issueNums)];
  const results = new Map();
  if (nums.length === 0) return { results, calls: 0, fallback: [] };
  if (nums.length === 1) {
    if (remaining() < DEFAULT_TIMEOUT_MS) {
      results.set(nums[0], budgetSpent(nums[0]));
      return { results, calls: 0, fallback: [] };
    }
    results.set(nums[0], await moveOne(nums[0]));
    return { results, calls: 1, fallback: [] };
  }
  let stdout = '';
  let calls = 0;
  let cutOff = false;
  // One call does every member's mutation, so its bound grows with the
  // batch — capped below the caller's budget, and never past what is left
  // of the move budget (#4050) less the status-read reserve (#4092).
  const timeout = Math.min(batchMoveTimeoutMs(nums.length), remaining() - MOVE_VERIFY_RESERVE_MS);
  if (timeout > 0) {
    calls = 1;
    try {
      ({ stdout } = await exec(`gh pmu move ${nums.join(' ')} --status done --yes`, { ...EXEC_OPTS, timeout }));
    } catch (e) {
      stdout = e && e.stdout ? e.stdout.toString() : '';
      // lib/exec.js normalizes a timeout kill to ETIMEDOUT (#2469): the call
      // was stopped, not finished, so its output may lack members it moved.
      cutOff = Boolean(e && e.code === 'ETIMEDOUT');
    }
  }
  const moved = new Set([...String(stdout || '').matchAll(/Updating #(\d+)\.\.\. done\b/g)].map((m) => Number(m[1])));
  // After a cut-off, every unconfirmed member's board status is read, side by
  // side, within the reserve the batched spawn left unused (#4092).
  const boardStatus = new Map();
  if (cutOff) {
    const unconfirmed = nums.filter((n) => !moved.has(n));
    const read = await Promise.all(unconfirmed.map(async (n) => {
      try { return await readStatus(n, MOVE_VERIFY_RESERVE_MS); } catch (_e) { return null; }
    }));
    unconfirmed.forEach((n, i) => boardStatus.set(n, read[i]));
  }
  const isDone = (status) => typeof status === 'string' && status.trim().toLowerCase() === 'done';
  // A gh grandchild the kill did not reach can still be moving members after
  // that first read (#4238: 26 of 32 reached Done later). When no fallback
  // fits — so no fallback's own re-check will catch them — every member not
  // yet Done is read once more, side by side, after CUTOFF_RECHECK_DELAY_MS.
  // This wait and read run past the move budget, by at most the delay plus
  // MOVE_VERIFY_RESERVE_MS; /done runs the moving call in the background.
  if (cutOff && remaining() < DEFAULT_TIMEOUT_MS) {
    const late = nums.filter((n) => !moved.has(n) && !isDone(boardStatus.get(n)));
    if (late.length) {
      await wait(CUTOFF_RECHECK_DELAY_MS);
      const reread = await Promise.all(late.map(async (n) => {
        try { return await readStatus(n, MOVE_VERIFY_RESERVE_MS); } catch (_e) { return boardStatus.get(n); }
      }));
      late.forEach((n, i) => boardStatus.set(n, reread[i]));
    }
  }
  // The post-fallback re-check runs after a fallback that may have taken its
  // whole DEFAULT_TIMEOUT_MS, so it gets only what is left of the move
  // budget, never past the reserve, and no read at all once that is spent (#4174).
  const readDone = async (n) => {
    const left = remaining();
    if (left <= 0) return false;
    try { return isDone(await readStatus(n, Math.min(MOVE_VERIFY_RESERVE_MS, left))); } catch (_e) { return false; }
  };
  const fallback = [];
  for (const n of nums) {
    if (moved.has(n) || isDone(boardStatus.get(n))) {
      results.set(n, { moved: true });
    } else if (remaining() < DEFAULT_TIMEOUT_MS) {
      // A fallback starts only when its own bound still fits the budget.
      if (calls === 0) results.set(n, budgetSpent(n));
      else if (cutOff) results.set(n, outcomeUnknown(n, boardStatus.get(n), timeout));
      else results.set(n, noFallback(n));
    } else {
      fallback.push(n);
      let result = await moveOne(n);
      // The timeout kill stops the shell lib/exec.js spawns; a gh grandchild
      // can outlive it (Windows) and move this member while the fallback
      // runs, making the fallback fail. Both target Done, so after a cut-off
      // a failed fallback is checked against the board once more: Done there
      // is the true outcome, whichever call made it (#4092). That read is
      // clipped to the budget left, and skipped once it is spent (#4174).
      if (cutOff && !(result && result.moved) && await readDone(n)) result = { moved: true };
      results.set(n, result);
    }
  }
  return { results, calls: calls + fallback.length, fallback };
}

// ─── Post-move state check (#4070) ───

/**
 * Waits before each read round of confirmClosed, in ms. A Done move does not
 * close the issue itself: the project's "Auto-close issue" workflow does, a
 * few seconds later and not always, so the first round usually finds the
 * issue still OPEN and later rounds re-read only the issues not yet CLOSED.
 * Before the third round (CLOSE_RETRY_ROUND) an issue still OPEN has its Done
 * status re-applied, when the budget left holds it (#4239).
 */
const CLOSE_CHECK_DELAYS_MS = [1500, 2500, 4000];

/**
 * Bound on the whole post-move state check, in ms. It runs in the finish
 * phase, after the moves (a single /done --issue run is a foreground Bash
 * call; /done Step 1 runs a --issues batch in the background — #4238);
 * no read round starts once this is spent, and each read is bounded by what
 * is left of it. Raised from 12000 ms (#4239, user decision 2026-12-03) so
 * the Done retry's two CLOSE_RETRY_STEP_MS mutations and its
 * CLOSE_RETRY_READ_MS re-check fit after the first two read rounds.
 */
const CLOSE_CHECK_BUDGET_MS = 14000;

/**
 * @param {string|null|undefined} state - a GitHub issue state as read
 * @returns {boolean} whether it is CLOSED; null, unreadable and OPEN are not
 */
function isClosedState(state) {
  return typeof state === 'string' && state.trim().toUpperCase() === 'CLOSED';
}

/**
 * The repository the board's issues live in: `.gh-pmu.json` `repositories[0]`
 * as `owner/name`, the repository `gh pmu move` acts on. Null when the file is
 * absent, unreadable or names no well-formed slug; gh then resolves the
 * repository from the git remote, as before.
 * @param {string} [root] - the project root holding `.gh-pmu.json`
 * @returns {string|null}
 */
function boardRepo(root = process.cwd()) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, '.gh-pmu.json'), 'utf8'));
    const slug = Array.isArray(cfg.repositories) ? cfg.repositories[0] : null;
    return typeof slug === 'string' && /^[\w.-]+\/[\w.-]+$/.test(slug) ? slug : null;
  } catch (_e) {
    return null;
  }
}

/**
 * Read one issue's GitHub open/closed state (`gh issue view <n> --json state
 * [--repo <owner/name>]`). gh prints `{"state":"OPEN"}` or `{"state":"CLOSED"}`
 * (checked against rubrical-worker/idpf-praxis-dev #3882 and #4070, 2026-12-01).
 * @param {number} issueNum
 * @param {number} timeout - bound on the spawn, in ms
 * @param {Function} [exec] - injectable for tests; defaults to the guarded executor
 * @param {string|null} [repo] - `owner/name`; defaults to boardRepo(), the repository the board move used
 * @returns {Promise<string|null>} `OPEN`, `CLOSED`, or null when the output carries no state
 * @throws when the spawn fails or its output is not JSON (confirmClosed reads that as unreadable)
 */
async function readIssueState(issueNum, timeout, exec = execAsync, repo = boardRepo()) {
  const repoFlag = repo ? ` --repo ${repo}` : '';
  const { stdout } = await exec(`gh issue view ${issueNum} --json state${repoFlag}`, { ...EXEC_OPTS, timeout });
  const data = JSON.parse(String(stdout || '').trim());
  return data && typeof data.state === 'string' ? data.state : null;
}

/**
 * The read round of confirmClosed (an index into CLOSE_CHECK_DELAYS_MS) that
 * the Done retry replaces (#4239): an issue still OPEN after the rounds before
 * it has its Status cleared and set to Done again, and this round's read is
 * the re-check.
 */
const CLOSE_RETRY_ROUND = 2;

/**
 * Bound on each of the retry's two board mutations, in ms (#4239): clearing
 * the Status (its ID read and the edit together) and setting Done again. The
 * retry starts only when what is left of CLOSE_CHECK_BUDGET_MS holds both and
 * CLOSE_RETRY_READ_MS for the re-check after them.
 */
const CLOSE_RETRY_STEP_MS = 3000;

/**
 * Part of CLOSE_CHECK_BUDGET_MS kept for the read that re-checks a retried
 * issue (#4239): the mutations and the wait after them are clipped so at least
 * this much is left when that read starts, so a retry is always re-checked.
 */
const CLOSE_RETRY_READ_MS = 1500;

/**
 * The board coordinates of `.gh-pmu.json`: the project's number and owner and
 * its Status field's name. Null when the file is absent, unreadable or names
 * no project number. Values that would not be safe on a command line are
 * dropped (the owner) or refused (the field name falls back to `Status`).
 * @param {string} [root] - the project root holding `.gh-pmu.json`
 * @returns {{ number: number, owner: string|null, statusField: string }|null}
 */
function boardProject(root = process.cwd()) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, '.gh-pmu.json'), 'utf8'));
    const number = cfg && cfg.project ? Number(cfg.project.number) : NaN;
    if (!Number.isInteger(number) || number <= 0) return null;
    const owner = typeof cfg.project.owner === 'string' && /^[\w.-]+$/.test(cfg.project.owner) ? cfg.project.owner : null;
    const field = cfg.fields && cfg.fields.status && cfg.fields.status.field;
    const statusField = typeof field === 'string' && /^[\w .-]+$/.test(field) ? field : 'Status';
    return { number, owner, statusField };
  } catch (_e) {
    return null;
  }
}

/**
 * Clear one issue's board Status, leaving no status (#4239). The three IDs
 * `gh project item-edit --clear` needs — the issue's project item, the project
 * and its Status field — come from one GraphQL read. Until gh-pmu ships
 * `gh pmu move --clear status` (rubrical-worker/gh-pmu#995) this is the only
 * way to de-assign a status; switch to it once #995 is released.
 * @param {number} issueNum
 * @param {number} timeout - bound on the read and the edit together, in ms
 * @param {{ exec?: Function, now?: Function, root?: string }} [opts] - injectable for tests
 * @returns {Promise<number>} the spawns made (2)
 * @throws when the board cannot be resolved, the issue is not on it, or a spawn fails
 */
async function clearBoardStatus(issueNum, timeout, opts = {}) {
  const exec = opts.exec || execAsync;
  const now = opts.now || Date.now;
  const root = opts.root || process.cwd();
  const deadline = now() + timeout;
  const repo = boardRepo(root);
  const project = boardProject(root);
  if (!repo || !project) throw new Error('.gh-pmu.json names no board repository or project number');
  const [owner, name] = repo.split('/');
  const query = `query { repository(owner: "${owner}", name: "${name}") { issue(number: ${Number(issueNum)}) { projectItems(first: 50) { nodes { id project { id number owner { ... on User { login } ... on Organization { login } } field(name: "${project.statusField}") { ... on ProjectV2SingleSelectField { id } } } } } } } }`;
  // `\"` is a literal quote inside double quotes to sh and to gh's own
  // argument parser on Windows; the query holds no `$`, so sh expands nothing.
  // Checked 2026-12-03: this command, run through execAsync on Windows against
  // the live API for rubrical-worker/idpf-praxis-dev #4239, returned the shape
  // read below; the test 'the GraphQL query reaches gh with its quotes intact
  // through the real shell' (tests/scripts/shared/done-preamble.test.js)
  // runs it through the platform shell, and RECORDED_ITEMS there is that output.
  const { stdout } = await exec(`gh api graphql -f query="${query.replace(/"/g, '\\"')}"`, { ...EXEC_OPTS, timeout });
  const data = JSON.parse(String(stdout || '').trim());
  const nodes = (((((data || {}).data || {}).repository || {}).issue || {}).projectItems || {}).nodes || [];
  const item = nodes.find((n) => n && n.project && n.project.number === project.number
    && (!project.owner || !n.project.owner || String(n.project.owner.login).toLowerCase() === project.owner.toLowerCase()));
  const ids = item ? [item.id, item.project.id, item.project.field && item.project.field.id] : [];
  if (!ids.length || !ids.every((id) => typeof id === 'string' && /^[\w-]+$/.test(id))) {
    throw new Error(`#${issueNum} has no ${project.statusField} field item on project ${project.number}`);
  }
  const left = deadline - now();
  if (left <= 0) throw new Error(`no time left to clear #${issueNum}'s ${project.statusField}`);
  // `gh project item-edit --help` (gh CLI, checked 2026-12-03): "Remove project
  // item field value using `--clear` flag", with --id (item), --project-id and
  // --field-id, e.g. `gh project item-edit --id <item-id> --field-id
  // <field-id> --project-id <project-id> --clear`.
  await exec(`gh project item-edit --id ${ids[0]} --project-id ${ids[1]} --field-id ${ids[2]} --clear`, { ...EXEC_OPTS, timeout: left });
  return 2;
}

/**
 * Set one issue's board Status to Done (`gh pmu move <n> --status done`),
 * bounded by `timeout` (#4239).
 * @param {number} issueNum
 * @param {number} timeout - bound on the spawn, in ms
 * @param {Function} [exec] - injectable for tests; defaults to the guarded executor
 * @returns {Promise<number>} the spawns made (1)
 */
async function setBoardDone(issueNum, timeout, exec = execAsync) {
  await exec(`gh pmu move ${issueNum} --status done`, { ...EXEC_OPTS, timeout });
  return 1;
}

/**
 * Confirm that issues moved to Done actually closed (#4070). The board move
 * and the issue's open/closed state are separate: a Done move leaves closing
 * to the project's auto-close workflow, which runs asynchronously and is not
 * guaranteed. On 2026-11-29 one of 38 issues a batch moved stayed OPEN and
 * nothing in the run noticed. Each round reads, side by side, every issue not
 * yet CLOSED; the check ends when all are CLOSED, the rounds run out, or the
 * budget is spent.
 *
 * Retry (#4239): re-applying Done re-triggers the auto-close, which a first
 * Done move does not always fire (2026-12-02: four issues left OPEN, one closed
 * when its Status was unset and set to Done again). Before round
 * CLOSE_RETRY_ROUND, every issue still reading OPEN has its Status cleared and
 * set to Done again, once, side by side; that round's read is the re-check.
 * @param {number[]} issueNums
 * @param {{ readState?: Function, wait?: Function, delaysMs?: number[], now?: Function, budgetMs?: number, clearStatus?: Function, setDone?: Function }} [deps] -
 *   injectable for tests; `readState(n, timeoutMs)` resolves an issue's state;
 *   `clearStatus(n, timeoutMs)` and `setDone(n, timeoutMs)` are the retry's
 *   two board mutations
 * @returns {Promise<{ states: Map<number, string|null>, reads: number, retries: Map<number, object>, retrySpawns: number }>}
 *   the last state read per issue — null when never readable — the reads
 *   made, the retry outcome per issue that reached it, and the retry's spawns
 */
async function confirmClosed(issueNums, deps = {}) {
  const readState = deps.readState || readIssueState;
  const wait = deps.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const delays = deps.delaysMs || CLOSE_CHECK_DELAYS_MS;
  const now = deps.now || Date.now;
  const budgetMs = deps.budgetMs ?? CLOSE_CHECK_BUDGET_MS;
  const clearStatus = deps.clearStatus || clearBoardStatus;
  const setDone = deps.setDone || setBoardDone;
  const start = now();
  const states = new Map(issueNums.map((n) => [n, null]));
  const retries = new Map();
  let reads = 0;
  let retrySpawns = 0;
  const spawned = (r, fallback) => { retrySpawns += Number.isInteger(r) ? r : fallback; };
  const retryOne = async (n) => {
    // Each mutation leaves the re-check read its reserve.
    const step = () => Math.max(0, Math.min(CLOSE_RETRY_STEP_MS, budgetMs - (now() - start) - CLOSE_RETRY_READ_MS));
    // A failed clear may still have taken effect — an edit killed by its
    // timeout after GitHub applied it, or a gh grandchild that outlives the
    // kill (#4092) — so Done is set again either way: it is right whatever
    // the clear did, and only a failed re-set can leave the Status empty.
    // A spent step is never spawned: a 0 ms timeout disables lib/exec.js's
    // timer, so the spawn would run unbounded past the budget.
    const bounded = async (fn) => {
      const ms = step();
      if (ms <= 0) throw new Error(`no time was left of the ${budgetMs} ms close-check budget`);
      spawned(await fn(n, ms), 1);
    };
    let clearError = null;
    try { await bounded(clearStatus); } catch (e) { clearError = `clearing its Status failed: ${errorText(e)}`; }
    let setError = null;
    try { await bounded(setDone); } catch (e) { setError = `setting Done again failed: ${errorText(e)}`; }
    if (!clearError && !setError) return { made: true };
    const error = [clearError, setError].filter(Boolean).join(', and ');
    return { made: !clearError, error, statusMayBeEmpty: Boolean(setError) };
  };
  for (let round = 0; round < delays.length; round++) {
    const delay = delays[round];
    const pending = [...states.keys()].filter((n) => !isClosedState(states.get(n)));
    if (pending.length === 0) break;
    // Kept back from this round's wait so the re-check read after a retry fits.
    let readReserve = 0;
    if (round === CLOSE_RETRY_ROUND) {
      const open = pending.filter((n) => typeof states.get(n) === 'string' && states.get(n).trim().toUpperCase() === 'OPEN');
      // The retry runs before this round's wait-and-read only when what is
      // left holds both of its mutations and the re-check read; otherwise
      // the round runs as a plain read.
      const left = budgetMs - (now() - start);
      const needed = 2 * CLOSE_RETRY_STEP_MS + CLOSE_RETRY_READ_MS;
      const noRoom = { made: false, error: `the retry did not fit — ${Math.max(0, left)} ms was left of the ${budgetMs} ms close-check budget, and its two board mutations and re-check read need ${needed} ms` };
      const fits = left >= needed;
      const outcomes = fits ? await Promise.all(open.map(retryOne)) : open.map(() => noRoom);
      open.forEach((n, i) => retries.set(n, { ...outcomes[i], ...(fits ? { rechecked: false } : {}) }));
      if (fits && open.length) readReserve = CLOSE_RETRY_READ_MS;
    }
    // The wait is clipped to what is left (less the re-check reserve), and each
    // read is bounded by what is left after it, so the whole check stays within budgetMs.
    const beforeWait = budgetMs - (now() - start);
    if (beforeWait <= 0) break;
    if (delay > 0) await wait(Math.max(0, Math.min(delay, beforeWait - readReserve)));
    const left = budgetMs - (now() - start);
    if (left <= 0) break;
    const read = await Promise.all(pending.map(async (n) => {
      try { return await readState(n, Math.min(left, MOVE_VERIFY_RESERVE_MS)); } catch (_e) { return null; }
    }));
    reads += pending.length;
    pending.forEach((n, i) => {
      states.set(n, read[i]);
      if (retries.has(n) && retries.get(n).rechecked === false) retries.get(n).rechecked = true;
    });
  }
  return { states, reads, retries, retrySpawns };
}

/**
 * What a NOT_CLOSED warning says about the Done retry (#4239).
 * @param {number} issueNum
 * @param {{ made: boolean, statusMayBeEmpty?: boolean, error?: string }|undefined} retry -
 *   confirmClosed's outcome for the issue; absent when it never reached the retry
 * @returns {string}
 */
function closeRetryNote(issueNum, retry) {
  if (!retry) return '(no Done retry was made)';
  // A state the check never read after the retry is the pre-retry one.
  if (retry.rechecked === false) {
    return `before a Done retry (${retry.error || 'its Status was cleared and set to Done again'}); its state after the retry could not be read — check it with gh issue view ${issueNum} --json state`;
  }
  const restore = `its board Status may be empty — restore it with gh pmu move ${issueNum} --status done`;
  if (retry.made && retry.error) return `after a retry that cleared its Status, where ${retry.error}, so ${restore}`;
  if (retry.made) return 'after a retry that cleared its Status and set it to Done again';
  if (retry.statusMayBeEmpty) return `(no Done retry was made: ${retry.error}, so ${restore})`;
  if (/^clearing its Status failed/.test(retry.error || '')) return `(no Done retry was made: ${retry.error}; Done was set again)`;
  return `(no Done retry was made: ${retry.error})`;
}

/**
 * @param {*} e - a thrown value
 * @returns {string} its stderr when it carries one, else its message
 */
function errorText(e) {
  const stderr = e && e.stderr ? e.stderr.toString().trim() : '';
  return stderr || (e && e.message) || String(e);
}

/**
 * Attach each moved issue's checked GitHub state to its move result, so
 * finishIssue can say whether it closed. Results for issues not moved are
 * left as they are.
 * @param {Map<number, object>} results - moveToDone-shaped results, by issue
 * @param {object} [deps] - passed to confirmClosed
 * @returns {Promise<number>} the state reads and Done-retry spawns made
 */
async function checkMovedClosed(results, deps = {}) {
  const moved = [...results.entries()].filter(([, r]) => r && r.moved).map(([n]) => n);
  if (moved.length === 0) return 0;
  const { states, reads, retries, retrySpawns } = await confirmClosed(moved, deps);
  for (const n of moved) {
    const checked = { ...results.get(n), issueState: states.get(n) };
    if (retries.has(n)) checked.closeRetry = retries.get(n);
    results.set(n, checked);
  }
  return reads + retrySpawns;
}

// ─── PRD tracker lifecycle box (#3636) ───

/**
 * Check `Test plan approved` on the PRD tracker when a test plan approval
 * issue — `test-plan` + `approval-required`, per isApprovalGate — moves to Done. #2694 left this box to "the command that closes" the
 * approval issue; /done is that command and never wrote it, so the box stayed
 * unchecked for the life of every tracker.
 *
 * The tracker is resolved by prd-tracker-lookup.js (the approval issue cites
 * the PRD file, not the tracker), and the box is written by label and
 * fence-aware through review-ac-checkoff.js — with this approval issue as the
 * reference, so a box naming another approval issue is left alone.
 *
 * Advisory: never throws, never blocks the close. No tracker (an Extract Mode
 * PRD) is a reported outcome, not a warning; a failed lookup or write is a
 * coded warning.
 *
 * @returns {null | { result: {tracker, label, checked, reason}, warning?: {code, message} }}
 */
function applyTestPlanApprovedBox({ issueNum, labels, body, deps = {} }) {
  // One predicate with the approval guidance (#3667): a bare `test-plan`
  // issue is not an approval issue and never claims the box.
  if (!isApprovalGate(labels)) return null;
  const label = 'Test plan approved';
  const fail = (tracker, reason, detail) => ({
    result: { tracker, label, checked: false, reason },
    warning: { code: 'LIFECYCLE_BOX_FAILED', message: `Could not check "${label}" for approval issue #${issueNum}${tracker ? ` on PRD tracker #${tracker}` : ''}: ${detail}` },
  });
  // Dependencies resolve inside the try (#3667): this runs after the move to
  // Done, so a module that fails to load is a lookup failure, never a throw.
  const load = deps.load || require;
  let lookup;
  let check;
  try {
    const resolve = deps.resolvePrdTracker || load('./lib/prd-tracker-lookup.js').resolvePrdTracker;
    check = deps.checkLifecycleBox || load('./review-ac-checkoff.js').checkLifecycleBox;
    lookup = resolve({ approvalIssue: issueNum, body });
  } catch (e) {
    return fail(null, 'lookup-failed', e.message);
  }
  if (!lookup || lookup.ok !== true) {
    return fail(null, 'lookup-failed', ((lookup && lookup.warnings) || []).join('; ') || 'tracker search failed');
  }
  if (!lookup.tracker) return { result: { tracker: null, label, checked: false, reason: 'no-tracker' } };
  // Several trackers name the same PRD path: resolvePrdTracker picks the
  // first, and a box with no `#N` would pass the reference guard. Writing a
  // guess is worse than writing nothing — warn, name the candidates, skip.
  if ((lookup.warnings || []).includes('ambiguous-path-match')) {
    const names = (lookup.candidates || [lookup.tracker]).map((n) => `#${n}`).join(', ');
    return fail(lookup.tracker, 'ambiguous-tracker', `${names} all name the same PRD path; check the box on the right tracker by hand`);
  }
  let out;
  try {
    out = check(lookup.tracker, label, { reference: issueNum });
  } catch (e) {
    return fail(lookup.tracker, 'write-failed', e.message);
  }
  if (!out || out.ok !== true) return fail(lookup.tracker, (out && out.reason) || 'write-failed', (out && out.error) || 'unknown error');
  return { result: { tracker: lookup.tracker, label, checked: out.checked === true, reason: out.reason } };
}

// ─── Post-release gate hand-off (#3453) ───
//
// A `→ GATE: release` criterion whose check can only run after the release
// deploys has no step that can check it: /prepare-release closes the branch
// tracker (moving every open sub-issue to Backlog) before the tag push that
// starts the deploy. When an issue's only unchecked boxes are such gates,
// /done hands each to a standalone QA issue — off the tracker, in qa_required
// — checks the box with a pointer to it, and lets the issue close. Detection
// runs before any `gh pmu move`, so a `.gh-pmu.json` `checkboxGateMarkers`
// that lets the move accept gate lines can never skip the hand-off.

const GATE_MARKERS_PATH = path.join(__dirname, '..', '..', 'metadata', 'ac-gate-markers.json');
const QA_CONFIG_PATH = path.join(__dirname, 'lib', 'qa-config.json');

/**
 * The release-gate and QA-pointer patterns, both from ac-gate-markers.json.
 * Throws on a missing file, bad JSON or an absent gate-release marker (#3465).
 * A missing qa marker leaves `qa` null: no box is then read as a pointer.
 */
function gatePatterns(markersPath = GATE_MARKERS_PATH) {
  const markers = JSON.parse(fs.readFileSync(markersPath, 'utf8')).markers || [];
  const release = markers.find((m) => m.id === 'gate-release');
  if (!release) throw new Error('ac-gate-markers.json has no gate-release marker');
  const qa = markers.find((m) => m.id === 'qa');
  return { release: new RegExp(release.pattern), qa: qa ? new RegExp(qa.pattern) : null };
}

/**
 * A box's post-release QA pointer, read from the loaded patterns (#3823): the
 * box carries both the release-gate and the qa marker, in either order. The
 * QA number is the qa marker's own match; the criterion is the text with every
 * occurrence of both markers removed. Null when the box is not a pointer —
 * including a qa match with no digits (#3866): a box is never checked off
 * against a QA issue it cannot name. classifyReleaseGates blocks that box.
 * @param {string} text - the checkbox text, without its `- [ ]` prefix
 * @param {RegExp} release - the gate-release marker pattern
 * @param {RegExp|null} qa - the qa marker pattern; null reads no pointer
 * @returns {{criterion: string, qaNumber: number}|null}
 */
function readPostReleasePointer(text, release, qa) {
  if (!qa || !release.test(text)) return null;
  const match = text.match(qa);
  if (!match) return null;
  const digits = match[0].match(/\d+/);
  if (!digits) return null;
  const strip = new RegExp(`\\s*(?:${release.source}|${qa.source})`, 'g');
  return { criterion: text.replace(strip, '').trim(), qaNumber: Number(digits[0]) };
}

/**
 * Whether an issue body can be handed off: every unchecked checkbox line
 * carries `→ GATE: release`. Any other unchecked line — plain work, an open
 * `→ QA: #N` gate, a `→ GATE: review` — blocks, so the move refuses it as
 * before. Checkboxes are read by lib/checkbox-scan.js — line-start, outside
 * code fences — the way `gh pmu move` counts them.
 *
 * A box already pointing at its post-release QA issue — `→ GATE: release →
 * QA: #N`, the form /done's hand-off and qa-extract.js's post-release kind
 * write checked (#3817) — is `pointed`: its check is owned by that QA issue,
 * so it neither blocks nor is offered for a second hand-off. Written
 * unchecked, it is checked in place before the move; nothing is filed again.
 * A plain `→ QA: #N` box is still blocking: that gate is unchanged. So is a
 * release-gated box whose qa marker yields no QA number (#3866): it is
 * neither checked off nor offered for a second hand-off.
 * @param {string} body
 * @returns {{eligible: boolean, gated: Array<{index: number, line: string, criterion: string}>,
 *   pointed: Array<{index: number, line: string, criterion: string, qaNumber: number}>, blocking: string[]}}
 *   `index` is the box's line index in the LF-normalized body, as scanCheckboxes returns it.
 */
function classifyReleaseGates(body, markersPath = GATE_MARKERS_PATH) {
  const { scanCheckboxes } = require('./lib/checkbox-scan.js');
  const { release: pattern, qa } = gatePatterns(markersPath);
  const text = String(body || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const gated = [];
  const pointed = [];
  const blocking = [];
  for (const box of scanCheckboxes(text)) {
    if (box.checked) continue;
    const line = lines[box.line];
    const pointer = readPostReleasePointer(box.text, pattern, qa);
    if (pointer) {
      pointed.push({ index: box.line, line, ...pointer });
    } else if (qa && qa.test(box.text)) {
      // A qa marker that yields no QA number (#3866), or a plain `→ QA: #N` gate.
      blocking.push(line.trim());
    } else if (pattern.test(box.text)) {
      gated.push({ index: box.line, line, criterion: box.text.replace(new RegExp(`\\s*${pattern.source}\\s*$`), '').trim() });
    } else {
      blocking.push(line.trim());
    }
  }
  return { eligible: gated.length > 0 && blocking.length === 0, gated, pointed, blocking };
}

/**
 * The body with each pointed box checked in place (#3817). Its pointer is
 * already there, so only the box changes. Addressed by line index, as
 * applyReleaseHandoff is.
 * @param {string} body
 * @param {Array<{index: number}>} pointed
 */
function checkPointedBoxes(body, pointed) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  for (const { index } of pointed || []) {
    if (!Number.isInteger(index) || index < 0 || index >= lines.length) continue;
    lines[index] = lines[index].replace('[ ]', '[x]');
  }
  return lines.join('\n');
}

/**
 * classifyReleaseGates for runSingleIssue, which must not throw (#3465): an
 * unreadable ac-gate-markers.json — missing, not JSON, no gate-release marker
 * — is a coded warning, never an UNEXPECTED envelope. No hand-off is offered
 * then; `gh pmu move` still validates the checkboxes itself.
 * @returns {{ gates: {eligible: boolean, gated: Array, pointed: Array, blocking?: string[]}, warning: {code: string, message: string}|null }}
 *   `gates` is classifyReleaseGates' result; on the warning path it is
 *   `{eligible: false, gated: [], pointed: []}` and `blocking` is absent.
 */
function readReleaseGates(issueNum, body, markersPath) {
  try {
    return { gates: classifyReleaseGates(body, markersPath), warning: null };
  } catch (e) {
    return {
      gates: { eligible: false, gated: [], pointed: [] },
      warning: { code: 'RELEASE_GATE_MARKERS_UNREADABLE', message: `Release-gate markers could not be read, so no post-release hand-off was offered for #${issueNum}: ${(e && e.message) || e}` },
    };
  }
}

/**
 * The body with each handed-off box checked and pointed at its QA issue.
 * Boxes are addressed by the line index classifyReleaseGates reports, never
 * by line text (#3470): two identical gated lines are two boxes, and each
 * gets its own QA number.
 * @param {string} body
 * @param {Array<{index: number, qaNumber: number}>} handoffs
 */
function applyReleaseHandoff(body, handoffs) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  for (const { index, qaNumber } of handoffs) {
    if (!Number.isInteger(index) || index < 0 || index >= lines.length) continue;
    lines[index] = `${lines[index].replace('[ ]', '[x]').replace(/\s+$/, '')} → QA: #${qaNumber}`;
  }
  return lines.join('\n');
}

/** The QA issue body, in the same template /work Step 4a files. */
function buildHandoffQaBody({ parent, parentTitle, criterion }, configPath = QA_CONFIG_PATH) {
  const template = JSON.parse(fs.readFileSync(configPath, 'utf8')).bodyTemplate;
  const steps = [
    `1. After the release that ships #${parent} has deployed, check: ${criterion}`,
    '2. Record the evidence (run or scan URL, output) in a comment on this issue.',
    `3. Close with \`/qa\` once it holds. #${parent} was closed by \`/done\` with this check handed off (post-release gate, #3453).`,
  ].join('\n');
  const values = {
    acDescription: criterion,
    parentIssue: String(parent),
    parentTitle: parentTitle || '',
    steps,
    expectedResult: `${criterion} — holds after the release deploys.`,
  };
  // One pass with a replacer function: values are inserted verbatim — no `$&`
  // expansion (#3826) — and never rescanned, so a literal `{steps}` in a
  // criterion or title is not taken for a placeholder (#3866).
  return template.replace(/\{(acDescription|parentIssue|parentTitle|steps|expectedResult)\}/g, (_, key) => values[key]);
}

async function defaultWriteBody(issueNum, body) {
  const tmp = `.tmp-${issueNum}.md`;
  fs.writeFileSync(tmp, body);
  try {
    await execAsync(`gh pmu edit ${issueNum} -F ${tmp}`, EXEC_OPTS);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * File one standalone QA issue per gated criterion, then rewrite the parent's
 * boxes. A filing failure — returned `ok: false` or thrown (#3734) — stops
 * the run; the boxes already filed are still
 * rewritten, so no QA issue is left without the pointer that explains it.
 * A body write that fails returns `BODY_WRITE_FAILED` with `handedOff`, so
 * the numbers of the issues already filed are never lost (#3465).
 */
async function runReleaseHandoff(issueNum, { issue, fileQaFn, writeBodyFn = defaultWriteBody, markersPath } = {}) {
  const classified = classifyReleaseGates(issue.body, markersPath);
  if (!classified.eligible) {
    return {
      ok: false,
      handedOff: [],
      error: { code: 'NOT_RELEASE_GATED', message: `#${issueNum} has unchecked criteria that are not post-release gates`, blocking: classified.blocking },
    };
  }
  const file = fileQaFn || require('./lib/qa-issue.js').fileQaIssue;
  const handedOff = [];
  const lines = [];
  let failure = null;
  for (const { index, criterion } of classified.gated) {
    const bodyPath = `.tmp-qa-body-${require('crypto').randomBytes(4).toString('hex')}.md`;
    fs.writeFileSync(bodyPath, buildHandoffQaBody({ parent: issueNum, parentTitle: issue.title, criterion }));
    let r;
    try {
      r = await file({ title: `QA: ${criterion}`, bodyPath });
    } catch (e) {
      // A throw is a failed filing like any other (#3734): rejecting here
      // would discard handedOff and leave the boxes already filed unrewritten.
      r = { ok: false, error: (e && e.message) || String(e) };
    } finally {
      fs.rmSync(bodyPath, { force: true });
    }
    if (!r || !r.ok) {
      failure = { code: 'QA_FILING_FAILED', message: `QA issue for "${criterion}" was not filed: ${(r && r.error) || 'unknown error'}` };
      break;
    }
    handedOff.push({ criterion, qaNumber: r.number, status: r.status });
    lines.push({ index, qaNumber: r.number });
  }
  let body = issue.body;
  if (lines.length) {
    // A box already pointing at its post-release QA issue is checked in the
    // same write (#3817), so the move that follows sees no unchecked box.
    body = checkPointedBoxes(applyReleaseHandoff(issue.body, lines), classified.pointed);
    try {
      await writeBodyFn(issueNum, body);
    } catch (e) {
      // The QA issues exist but the parent's boxes do not point at them
      // (#3465). Return their numbers: a re-run would file each one again.
      const filed = handedOff.map((h) => `#${h.qaNumber}`).join(', ');
      return {
        ok: false,
        handedOff,
        error: {
          code: 'BODY_WRITE_FAILED',
          message: `QA issue${handedOff.length === 1 ? '' : 's'} ${filed} filed, but the body of #${issueNum} was not rewritten: ${(e && e.message) || e}. `
            + `Check each handed-off box by hand and append its "→ QA: #N" pointer; do not re-run --release-handoff, which would file duplicates.`
            + (failure ? ` Also: ${failure.message}` : ''),
        },
      };
    }
  }
  return failure ? { ok: false, handedOff, body, error: failure } : { ok: true, handedOff, body };
}

// ─── Single Issue Flow ───

/**
 * Run the done preamble for a single issue.
 * Parallelizes data gathering and diff verification for performance.
 * @param {number} issueNum
 * @param {object} [options]
 * @param {boolean} [options.forceMove] - Move to Done without diff verification
 *   (verification is skipped entirely, and the move needs no confirmation).
 * @param {boolean} [options.releaseHandoff] - Consent to hand each post-release
 *   `→ GATE: release` criterion to a standalone QA issue before the move (#3453).
 * @param {boolean} [options.yes] - Fix both consents in advance (#3658): the move
 *   a requiresConfirmation would ask about, and the release hand-off. Unlike
 *   forceMove, diff verification still runs, so its warnings stay in the envelope.
 * @param {object} [options.deps] - Injected collaborators for tests: `fileQaFn`
 *   `writeBodyFn` and `gateMarkersPath` (release hand-off), `resolvePrdTracker`, `checkLifecycleBox`
 *   and `load` (the PRD tracker lifecycle box, see applyTestPlanApprovedBox),
 *   `moveOne` (the move to Done) and `closeCheck` (confirmClosed's deps, #4070).
 * @param {object} [options.batch] - Set by runBatch (#4029): the batch-invariant
 *   lookups (branch tracker, parent views) one batch shares. Absent for one issue.
 * @returns {Promise<object>} JSON envelope
 */
async function runSingleIssue(issueNum, options = {}) {
  const prepared = await prepareIssue(issueNum, options);
  if (prepared.envelope) return prepared.envelope;
  const { state } = prepared;
  const deps = options.deps || {};
  let moveResult = null;
  if (state.wantsMove) {
    state.roundTrips++;
    moveResult = await (deps.moveOne || moveToDone)(issueNum);
    // #4070: a Done move does not close the issue; read whether it closed.
    const results = new Map([[issueNum, moveResult]]);
    state.roundTrips += await checkMovedClosed(results, deps.closeCheck);
    moveResult = results.get(issueNum);
  }
  return finishIssue(state, moveResult);
}

/**
 * The branch tracker, resolved once per batch (#4029): `gh pmu branch current`
 * names the same tracker for every issue in a run. Without a batch it is
 * resolved on each call, as before.
 * @param {object|undefined} batch
 * @returns {number|null}
 */
function trackerFor(batch) {
  if (!batch) return resolveTracker();
  if (!('tracker' in batch)) batch.tracker = resolveTracker();
  return batch.tracker;
}

/**
 * Everything runSingleIssue does before the move to Done: data gathering,
 * diff verification, the PRD redirect, status validation, the epic
 * continuation, and the release hand-off and post-release pointers (steps
 * 1–6b). runBatch calls it for every issue before it moves any of them.
 * @param {number} issueNum
 * @param {object} options - as runSingleIssue
 * @returns {Promise<{ envelope: object } | { state: object }>} a finished
 *   envelope when the run ends before the move; otherwise the state finishIssue
 *   needs, with `wantsMove` saying whether a move to Done is due.
 */
async function prepareIssue(issueNum, options = {}) {
  const warnings = [];
  let roundTrips = 0;
  // --yes fixes the answer to both consents in advance (#3658): the move a
  // requiresConfirmation would ask about, and the release hand-off. Verification
  // still runs under --yes, so its warnings stay in the envelope for audit.
  const consentMove = Boolean(options.forceMove || options.yes);
  const consentHandoff = Boolean(options.releaseHandoff || options.yes);

  // 1. Parallel: gather all data (single API call) + diff verification
  //    These are independent — diff verification only needs issueNum.
  const needsVerify = !options.forceMove;
  const [dataResult, verifyResult] = await Promise.all([
    gatherAllData(issueNum),
    needsVerify ? runDiffVerification(issueNum) : Promise.resolve(null)
  ]);
  roundTrips++; // gatherAllData = 1 consolidated call
  if (needsVerify) roundTrips++; // diff verification subprocess

  // 2. Validate data result
  if (dataResult.error) {
    return { envelope: buildErrorEnvelope([dataResult.error]) };
  }

  // 3. Check for PRD label (redirect)
  if (hasPrdLabel(dataResult.issue.labels)) {
    return { envelope: buildErrorEnvelope([{
      code: 'PRD_REDIRECT',
      message: `Issue #${issueNum} has the "prd" label.`,
      suggestion: `Use /complete-prd #${issueNum} to close PRD trackers.`
    }]) };
  }

  // 4. Check status (must be in_review) — status from consolidated call
  const statusValidation = validateStatus(dataResult.status, issueNum);
  if (statusValidation.error) {
    return { envelope: buildErrorEnvelope([statusValidation.error]) };
  }

  // Computed once (#3667): gates the release hand-off (6a) and the move (7).
  const isEpic = hasEpicLabel(dataResult.issue.labels);

  // 5. Approval-gate guidance. Built from the body here; rebuilt after 7a
  // once the lifecycle-box lookup has resolved a path-cited tracker (#3641).
  const approvalInput = { labels: dataResult.issue.labels, body: dataResult.issue.body };

  // 5a. Default-mode epic continuation (#3325): a sub-issue whose parent epic
  // still has unprocessed siblings hands back to a fresh /work #<epic>. A
  // batch shares one view of each parent across its children (#4029).
  const parentViews = options.batch ? options.batch.parentViews : null;
  const continuation = await resolveEpicContinuation(issueNum, dataResult.parent, execJSON, parentViews);
  roundTrips += continuation.calls;
  if (continuation.warning) warnings.push(continuation.warning);
  const nextSteps = mergeNextSteps(buildApprovalNextSteps(approvalInput), continuation.nextSteps);

  // 6. Process diff verification result
  let diffVerification = null;
  if (verifyResult !== null) {
    if (verifyResult.error) {
      // Diff verification crash is non-fatal — report as warning, require confirmation
      warnings.push(verifyResult.error);
      diffVerification = { requiresConfirmation: true, error: verifyResult.error };
    } else {
      diffVerification = verifyResult.diffVerification;
    }
  }

  // 6a. Post-release gate hand-off (#3453), before any move. Offered by
  // default; performed with --release-handoff, after which the rewritten body
  // has no unchecked box and the move below proceeds.
  let releaseHandoff = null;
  const deps = options.deps || {};
  let gates0 = { eligible: false, gated: [] };
  if (!isEpic) {
    const releaseGates = readReleaseGates(issueNum, dataResult.issue.body, deps.gateMarkersPath);
    gates0 = releaseGates.gates;
    if (releaseGates.warning) warnings.push(releaseGates.warning);
  }
  // The hand-off files issues and rewrites the body, so it is performed only
  // when the move that follows it will run (#3470). Consent to hand off on an
  // unconfirmed diff is refused back to the offer — nothing filed, written or
  // moved — and `refused` says why; a re-run adds --force-move or --yes.
  const moveEligible = isMoveEligible(consentMove, diffVerification);
  const performHandoff = gates0.eligible && consentHandoff && moveEligible;
  if (gates0.eligible && !performHandoff) {
    const context = { issue: dataResult.issue, status: dataResult.status, ci: gatherCiData(), tracker: trackerFor(options.batch), trackerLinked: false };
    if (nextSteps) context.nextSteps = nextSteps;
    const gates = { movedToDone: false, releaseHandoff: { offered: true, criteria: gates0.gated.map((g) => g.criterion) } };
    if (consentHandoff) gates.releaseHandoff.refused = 'move-unconfirmed';
    const envelope = attachDiffVerification(buildSuccessEnvelope(context, gates, warnings), diffVerification);
    envelope.roundTrips = roundTrips;
    return { envelope };
  }
  if (performHandoff) {
    const handoff = await runReleaseHandoff(issueNum, { issue: dataResult.issue, fileQaFn: deps.fileQaFn, writeBodyFn: deps.writeBodyFn, markersPath: deps.gateMarkersPath });
    roundTrips += handoff.handedOff.length + (handoff.handedOff.length ? 1 : 0);
    if (!handoff.ok) {
      return { envelope: buildErrorEnvelope([{ ...handoff.error, handedOff: handoff.handedOff }]) };
    }
    dataResult.issue.body = handoff.body;
    releaseHandoff = { offered: false, handedOff: handoff.handedOff };
  }

  // 6b. Post-release QA pointers (#3817). A box already pointing at its
  // post-release QA issue owns no open work here: when it is the only kind
  // of unchecked box left and the move will run, it is checked in place —
  // nothing is filed — so the move sees none. A blocking box beside it leaves
  // everything as found; the move refuses that issue as before.
  let postReleaseQa = null;
  const pointed = gates0.pointed || [];
  if (pointed.length) postReleaseQa = { checked: pointed.map(({ criterion, qaNumber }) => ({ criterion, qaNumber })) };
  if (pointed.length && !performHandoff) {
    const clear = (gates0.blocking || []).length === 0 && gates0.gated.length === 0;
    if (!clear || !moveEligible) {
      postReleaseQa = null;
    } else {
      const body = checkPointedBoxes(dataResult.issue.body, pointed);
      try {
        await (deps.writeBodyFn || defaultWriteBody)(issueNum, body);
      } catch (e) {
        return { envelope: buildErrorEnvelope([{ code: 'BODY_WRITE_FAILED', message: `The post-release QA pointer box${pointed.length === 1 ? '' : 'es'} of #${issueNum} could not be checked: ${(e && e.message) || e}. Nothing was moved.` }]) };
      }
      roundTrips++;
      dataResult.issue.body = body;
    }
  }

  // 7. The move to done is due unless the epic guard (#2367) holds it: an
  // issue with the `epic` label is never auto-moved, so the /done command
  // spec's epic flow can process sub-issues first, then close the epic
  // explicitly. The end state (epic reaches Done only after sub-issues)
  // otherwise gets inverted and has to be recovered in a follow-up batch.
  return {
    state: {
      issueNum, options, warnings, roundTrips, dataResult, approvalInput, continuation,
      nextSteps, diffVerification, consentMove, releaseHandoff, postReleaseQa,
      wantsMove: !isEpic && moveEligible,
    }
  };
}

/**
 * Everything runSingleIssue does after the move to Done (steps 7–9): the epic
 * guard's skip signal, the PRD tracker lifecycle box, CI data and the branch
 * tracker link. The move itself is made by the caller — one moveToDone for a
 * single issue, one moveManyToDone for a batch — and passed in.
 * @param {object} state - prepareIssue's state
 * @param {{ moved: boolean, error?: object }|null} moveResult - null when no move was due
 * @returns {Promise<object>} JSON envelope
 */
async function finishIssue(state, moveResult) {
  const { issueNum, options, warnings, dataResult, approvalInput, continuation, diffVerification, releaseHandoff, postReleaseQa } = state;
  let { roundTrips, nextSteps } = state;

  let movedToDone = false;
  if (moveResult) {
    if (moveResult.error) {
      return buildErrorEnvelope([moveResult.error]);
    }
    movedToDone = moveResult.moved;
  }

  // #4070: the board says Done; the issue may still be OPEN. A moved issue
  // whose checked state is not CLOSED — OPEN, unreadable, or never checked —
  // is never reported Done without this warning.
  const closed = movedToDone ? isClosedState(moveResult.issueState) : null;
  if (closed === false) {
    const seen = moveResult.issueState == null ? 'its GitHub state could not be read' : `its GitHub state is ${moveResult.issueState}`;
    const notClosedWarning = { code: 'NOT_CLOSED', message: `Issue #${issueNum} moved to Done, but ${seen} ${closeRetryNote(issueNum, moveResult.closeRetry)}: the project's auto-close did not close it. Close it by hand: gh issue close ${issueNum}` };
    warnings.push(notClosedWarning);
  }

  // The guard above is silent by construction: movedToDone is false both when
  // no move was due and when the epic guard suppressed one. Name the second
  // case so a caller can tell them apart (#2670).
  const moveSkip = classifyMoveSkip({
    labels: dataResult.issue.labels,
    forceMove: state.consentMove,
    diffVerification
  });
  if (moveSkip.warning) {
    warnings.push(moveSkip.warning);
  }

  // 7a. PRD tracker lifecycle box (#3636): only after the approval issue
  // actually reached Done — a box claiming approval must not precede it.
  let lifecycleBoxResult = null;
  if (movedToDone) {
    const lifecycleBox = applyTestPlanApprovedBox({
      issueNum, labels: dataResult.issue.labels, body: dataResult.issue.body, deps: options.deps || {}
    });
    if (lifecycleBox) {
      lifecycleBoxResult = lifecycleBox.result;
      if (lifecycleBox.warning) warnings.push(lifecycleBox.warning);
      nextSteps = mergeNextSteps(
        buildApprovalNextSteps({ ...approvalInput, lifecycleBox: lifecycleBoxResult }),
        continuation.nextSteps
      );
    }
  }

  // 8. CI pre-check data + tracker resolution (once per batch, #4029)
  const ciData = gatherCiData();
  const trackerNum = trackerFor(options.batch);

  // 9. Branch tracker linking (only after successful move to done). An issue
  // whose parent already is the tracker is linked: no `gh pmu sub add` (#4029).
  let trackerLinked = false;
  if (movedToDone && trackerNum) {
    if (dataResult.parent && dataResult.parent.number === trackerNum) {
      trackerLinked = true;
    } else {
      const linkResult = await linkToTracker(issueNum, trackerNum);
      trackerLinked = linkResult.linked;
      if (linkResult.warning) {
        warnings.push(linkResult.warning);
      }
    }
  }

  // Build context
  const context = {
    issue: dataResult.issue,
    status: movedToDone ? 'done' : dataResult.status
  };

  context.ci = ciData;
  context.tracker = trackerNum;
  context.trackerLinked = trackerLinked;

  if (nextSteps) {
    context.nextSteps = nextSteps;
  }

  const gates = {
    movedToDone
  };
  if (closed !== null) {
    gates.closed = closed;
  }
  if (moveSkip.skippedReason) {
    gates.skippedReason = moveSkip.skippedReason;
  }
  if (releaseHandoff) {
    gates.releaseHandoff = releaseHandoff;
  }
  if (postReleaseQa) {
    gates.postReleaseQa = postReleaseQa;
  }
  if (lifecycleBoxResult) {
    gates.lifecycleBox = lifecycleBoxResult;
  }

  const envelope = attachDiffVerification(buildSuccessEnvelope(context, gates, warnings), diffVerification);
  envelope.roundTrips = roundTrips;
  return envelope;
}

/**
 * The --issues run (#4029). Every issue goes through prepareIssue first, in
 * argument order; then the issues whose move is due move to Done in one
 * moveManyToDone call; then each is finished, in argument order. Every
 * per-issue gate — AC verification, the epic guard, the release hand-off —
 * runs in prepareIssue exactly as for one issue; only the moves, the branch
 * tracker and shared parent views are batched.
 *
 * A member that throws, in preparation or when it is finished, gets its own
 * UNEXPECTED error envelope and the batch goes on. Members prepared before it
 * may already have filed QA issues or rewritten their bodies, so they are
 * still moved and reported, never abandoned.
 * @param {number[]} issues
 * @param {object} options - as runSingleIssue, applied to every issue
 * @param {{ moveOne?: Function, prepare?: Function, finish?: Function, now?: Function, closeCheck?: object }} [batchDeps] -
 *   injectable for tests: `moveOne` and `now` are passed to moveManyToDone,
 *   whose move budget starts at the batched move, never at this run's start
 *   (#4238); `prepare` and
 *   `finish` replace prepareIssue and finishIssue; `closeCheck` is passed to
 *   confirmClosed (#4070)
 * @returns {Promise<object>} the batch envelope, with `moveBatch` naming the
 *   issues moved, the move calls made, and any issue moved on its own
 */
async function runBatch(issues, options = {}, batchDeps = {}) {
  const prepare = batchDeps.prepare || prepareIssue;
  const finish = batchDeps.finish || finishIssue;
  const thrown = (num, e) => ({ envelope: buildErrorEnvelope([{ code: 'UNEXPECTED', message: `#${num}: ${(e && e.message) || e}` }]) });
  // A repeated number is one issue (#4029): processed once, at its first
  // position. Processing it twice would finish both entries as moved and
  // link it and write its lifecycle box twice.
  const unique = [...new Set(issues)];
  const repeated = [...new Set(issues.filter((n, i) => issues.indexOf(n) !== i))];
  const batch = { parentViews: new Map() };
  const memberOptions = { ...options, batch };
  const prepared = [];
  for (const num of unique) {
    try {
      prepared.push(await prepare(num, memberOptions));
    } catch (e) {
      prepared.push(thrown(num, e));
    }
  }
  const movers = prepared.filter((p) => p.state && p.state.wantsMove).map((p) => p.state.issueNum);
  // The move budget starts at the batched move, not at this run's start, so
  // preparing the members never starves the move (#4238; #4050 had started
  // it here only to fit a foreground Bash call, which /done no longer makes).
  const moves = await moveManyToDone(movers, { ...batchDeps, start: undefined });
  // #4070: every moved member's GitHub state, read before any is finished.
  const stateReads = await checkMovedClosed(moves.results, batchDeps.closeCheck);
  const results = [];
  for (const p of prepared) {
    if (p.envelope) {
      results.push(p.envelope);
    } else {
      try {
        results.push(await finish(p.state, p.state.wantsMove ? moves.results.get(p.state.issueNum) : null));
      } catch (e) {
        results.push(thrown(p.state.issueNum, e).envelope);
      }
    }
  }
  const envelope = buildBatchEnvelope(unique, results, moves.calls + stateReads);
  if (repeated.length) {
    const duplicateWarning = { code: 'DUPLICATE_ISSUES', message: `Repeated in --issues and processed once: ${repeated.map((n) => `#${n}`).join(', ')}.` };
    envelope.warnings.push(duplicateWarning);
  }
  envelope.moveBatch = { issues: movers, calls: moves.calls, fallback: moves.fallback };
  // #4070: every member the batch moved to Done that did not close, by number.
  envelope.notClosed = movers.filter((n) => {
    const r = moves.results.get(n);
    return r && r.moved && !isClosedState(r.issueState);
  });
  if (envelope.notClosed.length) {
    const notClosedBatchWarning = { code: 'NOT_CLOSED', message: `Moved to Done but not closed: ${envelope.notClosed.map((n) => `#${n} ${closeRetryNote(n, moves.results.get(n).closeRetry)}`).join('; ')}. The project's auto-close did not close ${envelope.notClosed.length === 1 ? 'it' : 'them'}; close each by hand with gh issue close <N>.` };
    envelope.warnings.push(notClosedBatchWarning);
  }
  return envelope;
}

/**
 * Attach a diff-verification result to a success envelope. buildSuccessEnvelope
 * never carries one; runSingleIssue adds it here, and only when verification ran.
 * @param {object} envelope
 * @param {object|null} diffVerification
 * @returns {object} the same envelope
 */
function attachDiffVerification(envelope, diffVerification) {
  if (diffVerification) {
    envelope.diffVerification = diffVerification;
  }
  return envelope;
}

// ─── Discovery Mode ───

/**
 * Query in_review issues for /done selection (no-args mode).
 * Read-only — no mutations, no moves, no tracker linking.
 * @returns {Promise<object>} JSON envelope with discovery data or error
 */
async function runDiscovery(options = {}) {
  let roundTrips = 0;

  // Query in_review issues
  roundTrips++;
  let output;
  try {
    const { stdout } = await execAsync(
      'gh pmu list --branch current --status in_review',
      EXEC_OPTS
    );
    output = stdout.trim();
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    const code = classifyError(msg, 'DISCOVERY_FAILED');
    const envelope = buildErrorEnvelope([{ code, message: `Failed to query in_review issues: ${msg}` }]);
    envelope.roundTrips = roundTrips;
    return envelope;
  }

  // Parse the output — gh pmu list returns one issue per line: "NUMBER\tTITLE\tSTATUS"
  const lines = output ? output.split('\n').filter(l => l.trim()) : [];

  if (lines.length === 0) {
    const envelope = buildErrorEnvelope([{
      code: 'NONE_IN_REVIEW',
      message: 'No issues in review. Specify issue number or complete work first.'
    }]);
    envelope.roundTrips = roundTrips;
    return envelope;
  }

  // Parse each line into { number, title, status }
  const issues = lines.map(line => {
    const parts = line.split('\t');
    const num = parseInt((parts[0] || '').replace(/^#/, ''), 10);
    return {
      number: isNaN(num) ? 0 : num,
      title: (parts[1] || '').trim(),
      status: (parts[2] || 'in_review').trim()
    };
  }).filter(i => i.number > 0);

  if (issues.length === 0) {
    const envelope = buildErrorEnvelope([{
      code: 'NONE_IN_REVIEW',
      message: 'No issues in review. Specify issue number or complete work first.'
    }]);
    envelope.roundTrips = roundTrips;
    return envelope;
  }

  const envelope = buildSuccessEnvelope({}, {}, []);
  envelope.discovery = {
    mode: options.all ? 'all' : 'query',
    issues
  };
  envelope.roundTrips = roundTrips;
  return envelope;
}

/**
 * The --issues envelope (#3054 item 4). A batch in which every issue failed is
 * a failed batch: ok:false, ALL_MEMBERS_FAILED, exit 1 — the shape
 * work-preamble.js has used since #3260. A batch with any issue that succeeded
 * stays ok, its failures in results[].
 *
 * @param {number[]} issues   The batch, in argument order
 * @param {object[]} results  One runSingleIssue envelope per issue
 * @param {number} [batchCalls]  Calls made for the batch as a whole, not by
 *   any one issue: the batched move (#4029)
 * @returns {object}
 */
function buildBatchEnvelope(issues, results, batchCalls = 0) {
  const allFailed = results.length > 0 && results.every((r) => !r.ok);
  return {
    ok: !allFailed,
    version: SCHEMA_VERSION,
    results,
    errors: allFailed
      ? [{ code: 'ALL_MEMBERS_FAILED', message: `Every issue in the batch failed: ${issues.map((n) => `#${n}`).join(', ')}.` }]
      : [],
    warnings: [],
    roundTrips: results.reduce((sum, r) => sum + (r.roundTrips || 0), batchCalls)
  };
}

// ─── Main Entry Point ───

/**
 * The per-issue options main passes to runSingleIssue, single and batch alike.
 * `yes` is carried so the preamble applies --force-move and --release-handoff
 * itself under --yes (#3658) instead of the spec re-running it with them.
 * @param {{ forceMove?: boolean, releaseHandoff?: boolean, yes?: boolean }} parsed
 * @returns {{ forceMove: boolean, releaseHandoff: boolean, yes: boolean }}
 */
function issueOptions(parsed) {
  return { forceMove: Boolean(parsed.forceMove), releaseHandoff: Boolean(parsed.releaseHandoff), yes: Boolean(parsed.yes) };
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseArgs(args);

  if (parsed.error) {
    const envelope = buildErrorEnvelope([parsed.error]);
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    process.exit(1);
    return;
  }

  if (parsed.mode === 'help') {
    process.stdout.write(JSON.stringify(helpEnvelope('done'), null, 2) + '\n');
    process.exit(0);
    return;
  }

  if (parsed.mode === 'discovery') {
    const result = await runDiscovery({ all: parsed.all || false });
    if (parsed.yes) result.yes = true;
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok ? 0 : 1);
    return;
  }

  if (parsed.mode === 'single') {
    const result = await runSingleIssue(parsed.issues[0], issueOptions(parsed));
    if (parsed.yes) result.yes = true;
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok ? 0 : 1);
    return;
  }

  if (parsed.mode === 'batch') {
    // Batch mode (#4029): every issue's gates in argument order, then one
    // batched move, then each issue finished in argument order.
    const envelope = await runBatch(parsed.issues, issueOptions(parsed));
    if (parsed.yes) envelope.yes = true;
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    process.exit(envelope.ok ? 0 : 1);
    return;
  }
}

// ─── Module Guard ───

if (require.main === module) {
  main().catch(err => {
    const envelope = buildErrorEnvelope([{
      code: 'UNEXPECTED',
      message: err.message
    }]);
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    process.exit(1);
  });
}

module.exports = {
  applyReleaseHandoff,
  checkPointedBoxes,
  applyTestPlanApprovedBox,
  attachDiffVerification,
  buildHandoffQaBody,
  classifyReleaseGates,
  runReleaseHandoff,
  buildBatchEnvelope,
  classifyError,
  execSafe,
  execJSON,
  parseArgs,
  gatherAllData,
  hasPrdLabel,
  hasEpicLabel,
  isApprovalGate,
  buildEpicContinuation,
  resolveEpicContinuation,
  isMoveEligible,
  issueOptions,
  classifyMoveSkip,
  parsePrdReference,
  buildApprovalNextSteps,
  mergeNextSteps,
  validateStatus,
  runDiffVerification,
  moveToDone,
  moveManyToDone,
  batchMoveTimeoutMs,
  BATCH_MOVE_TIMEOUT_CAP_MS,
  PER_MEMBER_MOVE_MS,
  MOVE_BUDGET_MS,
  MOVE_VERIFY_RESERVE_MS,
  readBoardStatus,
  readIssueState,
  boardRepo,
  confirmClosed,
  CLOSE_CHECK_DELAYS_MS,
  CLOSE_CHECK_BUDGET_MS,
  CLOSE_RETRY_ROUND,
  CLOSE_RETRY_STEP_MS,
  CLOSE_RETRY_READ_MS,
  clearBoardStatus,
  setBoardDone,
  boardProject,
  prepareIssue,
  finishIssue,
  runBatch,
  gatherCiData,
  resolveTracker,
  linkToTracker,
  buildSuccessEnvelope,
  buildErrorEnvelope,
  runDiscovery,
  runSingleIssue,
  main
};
