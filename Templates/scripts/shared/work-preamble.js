#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.133.0
 * @description Consolidate deterministic setup for the /work command into a single script invocation. Replaces 7-9 sequential tool round-trips. Fetches issue metadata, validates state and labels, detects epic vs story vs branch tracker, checks branch assignment, and returns structured JSON envelope for LLM workflow routing.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const fs = require('fs');
const path = require('path');
const { validateIssueNumber } = require('./lib/input-validation.js');
const { execFileTimedAsync } = require('./lib/exec.js');
const { extractAcceptanceCriteria } = require('./lib/checkbox-scan.js');
const { normalizeEol } = require('./lib/normalize-eol.js');
const { findRetired, wantsHelp, helpEnvelope } = require('./lib/command-args.js');
// Relative path under shared/lib, per the runtime dependency contract —
// never an external package (#2418).
const { REDIRECT_LABELS, resolveIssueType } = require('./lib/issue-type.js');
// #3126: the concurrent grouping plan; #4525: the run's agent count.
const { resolveAgentCount, writeWorkRunRecord, removeWorkRunRecord, buildPlan, resolveWorktreeHook, worktreeHookRefusal, classifyResume, parseWorktreeList, matchKeptWorktrees, isFrameworkWorktree, classifyReclaim, normalizeWorktreePath, declaredScopeOf } = require('./lib/concurrency-plan.js');
const { issueRefGrepPattern } = require('./lib/issue-ref-match.js');
// #3811: shared with review-preamble.js --status — one definition, not a copy.
const { resolveStatusIssues, classifyError } = require('./lib/status-selection.js');
// #3128: processing order is a topological sort of the **Depends on:** graph.
const { topoOrder } = require('./lib/topo-order.js');
// #3129: the parent's step sequence and member spawn requests for --concurrent.
const { nextSteps, carryOwedTier1, memberTasks, memberBriefs, extractBriefSections, MEMBER_TEMPLATES, pruneRunLedger, reclaimOfferStep, decideImplementationPath, buildImplementerRequests, buildUnsweptMarker, agentCountLine } = require('./lib/concurrent-orchestration.js');
// #3259: the status move waits on the Review-State Gate's decision, computed
// from the same classifier and aggregator the gate itself uses.
// #3666: required as a module so classifyAndRelabel is called through it
// (tests observe the calls). A stale issue keeps its `reviewed` label (#4030).
const reviewState = require('./review-state.js');
const { evaluateBranchReviewGate } = require('./lib/branch-review-gate.js');
// #4529: Step 1b's classifier, run on every epic. Shipped under the same
// enableGitHubWorkflow gate as this script, so every install that has one has both.
const { classifyEpic } = require('./epic-complexity.js');
// #4094: the worktree-exclusion preflight of a --concurrent plan.
const { resolveSuites, worktreeExcludeWarnings } = require('./lib/test-runner.js');

/**
 * The project's resolved suites for the #4094 preflight: `options.resolveSuites()`
 * when injected, else test-runner.js resolveSuites() at the working directory.
 * A declaration that cannot be resolved checks nothing and says so: `error`.
 *
 * @returns {{suites: object[], error: string|null}}
 */
function resolveProjectSuites(options = {}) {
  try {
    const suites = options.resolveSuites ? options.resolveSuites() : resolveSuites(process.cwd()).suites;
    return { suites: Array.isArray(suites) ? suites : [], error: null };
  } catch (e) {
    return { suites: [], error: e && e.message ? e.message : String(e) };
  }
}
const { dirtyTrackerPaths } = require('./lib/merge-back-gate.js');

/**
 * The Step 3 gate's action matrix. Loaded by require, not fs, so it resolves
 * beside this script wherever the hub links it. Unreadable → null, and the
 * decision below fails open to today's behavior (move), naming the reason.
 */
function loadGateActions() {
  try {
    return require('../../metadata/review-state-gate-actions.json');
  } catch (_e) {
    return null;
  }
}

/**
 * Would the review gate stop before the first AC is worked (#3259)? When it
 * would, the preamble must not move the issue, its PRD tracker or the tree's
 * root to in_progress: accepting the gate's offer leaves everything as found,
 * and a decline is moved by the Step 3 Pre-Work Status Gate as usual.
 *
 * - standard issue: the Step 3 matrix, shape `single`;
 * - epic or branch tracker, flag or not (#4529): the Step 2b-ii tree gate
 *   over the epic (classified) or the tracker (dropped) plus its active members.
 *
 * Not side-effect free: an issue an earlier stale swap (#3632) left on
 * `pending` whose body matches its Ready review again is restored to
 * `reviewed` through `execFn` (#3666) — pass a recording execFn to observe it.
 * A stale-reviewed issue makes no label write (#4030).
 *
 * @returns {{ defer: boolean, state?: string, action?: string, reason?: string }}
 */
function decideStartMove({ type, issue, active = [], skipped = [], unreviewed = false, execFn }) {
  // --unreviewed (#3537) waives the gate, so nothing waits on it.
  if (unreviewed) return { defer: false, waived: true };
  // #3666: a swapped issue whose cause is gone is restored pending → reviewed;
  // `restored` lists the restores, `restoreWarnings` the failures. Neither
  // changes the state classified. A stale review is never relabeled (#4030).
  const restored = [];
  const restoreWarnings = [];
  // #3666: review-state's one shared rule; the label write goes through
  // `execFn` (review-state's execTimed when omitted), an explicit dependency.
  const classify = (iss) => {
    const { verdict, relabel } = reviewState.classifyAndRelabel(iss, execFn);
    if (relabel && relabel.swapped) restored.push({ number: iss.number, removed: relabel.removed, added: relabel.added });
    if (relabel && relabel.warning) restoreWarnings.push(relabel.warning);
    return verdict.state;
  };
  const done = (decision) => ({ ...decision, restored, restoreWarnings });
  if (type === 'epic' || type === 'branch') {
    const members = [
      { number: issue.number, state: classify(issue), boardStatus: null, isTracker: type === 'branch' },
      ...active.map((s) => ({ number: s.number, state: classify(s), boardStatus: s.status || null })),
    ];
    const verdict = evaluateBranchReviewGate({ members, skipped, setShape: 'tree' });
    if (!verdict.gate) return done({ defer: false });
    return done({
      defer: true,
      action: 'stop',
      reason: `nothing was moved — the Step 2b-ii tree gate will stop on ${[...(verdict.neverReviewed || []), ...(verdict.findingsPending || [])].map((n) => `#${n}`).join(', ')}`,
    });
  }

  const matrix = loadGateActions();
  const state = classify(issue);
  const entry = matrix && matrix.actions && matrix.actions[state] && matrix.actions[state].single;
  if (!entry) return done({ defer: false });
  // `review` (#3537) defers too: /work reviews the issue before its first AC,
  // and no status moves until that review's verdict lets the gate pass.
  if (!['stop', 'halt', 'review'].includes(entry.action)) return done({ defer: false });
  const verb = entry.action === 'review' ? 'review first' : entry.action;
  return done({ defer: true, state, action: entry.action, reason: `nothing was moved — the Step 3 Review-State Gate will ${verb} on a ${state} issue` });
}

// Every spawn here goes through the timed wrapper (#2469). These are /work's
// Step 1 critical path — including the `gh pmu move --status in_progress` calls —
// so an unbounded one froze the command with no feedback and no upper bound.
const execFileAsync = execFileTimedAsync;
const SCHEMA_VERSION = 1;
const EXEC_OPTS = { encoding: 'utf-8' };

// ─── Error Classification ───

// classifyError lives in lib/status-selection.js beside resolveStatusIssues
// (#3811) — one definition, imported at the top and re-exported here.

// ─── Execution Safety ───

/**
 * Safe async exec wrapper — never throws. Bypasses shell via execFileAsync.
 * @param {string} cmd - Command string (split on whitespace)
 * @returns {Promise<string|null>} Trimmed output or null on failure
 */
async function execSafe(cmd) {
  try {
    const parts = cmd.split(/\s+/);
    const { stdout } = await execFileAsync(parts[0], parts.slice(1), EXEC_OPTS);
    return stdout.trim();
  } catch (_e) {
    return null;
  }
}

/**
 * Async exec wrapper that returns parsed JSON or an error object.
 * Bypasses shell via execFileAsync. Classifies errors using stderr patterns.
 * @param {string} command - Executable name
 * @param {string[]} args - Argument array
 * @param {string} errorCode - Default error code to use on failure
 * @param {string} errorMsg - Error message prefix
 * @returns {Promise<{ data: object } | { error: { code: string, message: string } }>}
 */
async function execJSON(command, args, errorCode, errorMsg) {
  let output;
  try {
    const { stdout } = await execFileAsync(command, args, EXEC_OPTS);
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

// ─── Review-State Gate Reads ───

/**
 * The issue with the comments the Review-State Gate needs to classify it
 * (#3632, #4596): a `pending` issue may be a stale one swapped before #4030,
 * and only its latest review's recommendation tells. Only `pending` issues
 * cost the read (`read: true`); a failed one returns the issue as it was with
 * a warning, and `pending` decides. Never throws.
 * @param {{number: number, labels?: Array}} iss
 * @returns {Promise<{iss: object, warning: {code: string, message: string}|null, read: boolean}>}
 */
async function readGateComments(iss) {
  if (!(reviewState.labelNames(iss.labels) || []).includes('pending')) return { iss, warning: null, read: false };
  const commentsResult = await execJSON(
    'gh', ['issue', 'view', String(iss.number), '--json=comments'],
    'ISSUE_COMMENTS_FAILED',
    `Failed to read comments on #${iss.number}`
  );
  if (!commentsResult.error && commentsResult.data && Array.isArray(commentsResult.data.comments)) {
    return { iss: { ...iss, comments: commentsResult.data.comments }, warning: null, read: true };
  }
  return {
    iss,
    warning: {
      code: 'COMMENTS_UNREAD',
      message: `Could not read comments on #${iss.number}, so a stale review swapped to pending cannot be told from unresolved findings; it is treated as findings-pending.`
    },
    read: true
  };
}

// ─── Argument Parsing ───

/**
 * Parse command-line arguments
 * @param {string[]} args
 * @returns {{ mode: string, issues: number[] } | { error: { code: string, message: string } }}
 */
// #2414 — find a flag in either space form (--flag value) or equals form (--flag=value).
// Empty equals values (`--flag=`) are returned as `value: ''` so callers can emit MISSING_ARGUMENT.
function findFlag(args, name) {
  const exact = `--${name}`;
  const i = args.indexOf(exact);
  if (i !== -1) return { index: i, value: args[i + 1] };
  const prefix = `${exact}=`;
  const j = args.findIndex(a => a.startsWith(prefix));
  if (j !== -1) return { index: j, value: args[j].slice(prefix.length) };
  return null;
}

// #4526: the removed run-shape flags. Each is still accepted, so an old
// invocation runs, but it is dropped from the parsed options and reported by
// one REMOVED_FLAG notice — a warning, never an error — so the run continues
// as if it were absent. The notices are built apart from --agents handling,
// so a warning about the agent count prints beside them.
const REMOVED_RUN_SHAPE_FLAGS = [
  ['--concurrent', '/work runs two or more issues at once on its own.'],
  ['--nonstop', '/work always runs this way.'],
  ['--inline', 'every issue goes to an idpf-implementer agent; a session with no Agent tool works inline on its own.'],
];

/**
 * One REMOVED_FLAG notice per removed run-shape flag present in args, in the
 * fixed order above; a flag given twice is one notice.
 * @param {string[]} args
 * @returns {Array<{code: string, flag: string, message: string}>}
 */
function removedFlagNotices(args) {
  return REMOVED_RUN_SHAPE_FLAGS
    .filter(([flag]) => args.includes(flag))
    .map(([flag, reason]) => ({ code: 'REMOVED_FLAG', flag, message: `${flag} is no longer needed — ${reason}` }));
}

function parseArgs(args) {
  if (args.length === 0) {
    return { error: { code: 'MISSING_ARGUMENT', message: 'No arguments provided. Use --issue N, --issues "N,N", or --status <status>.' } };
  }

  // --help takes precedence over every other argument and performs no action (#3030).
  if (wantsHelp(args)) return { mode: 'help' };
  // `all in <status>` was replaced by `--status <status>` (#3030).
  const retired = findRetired('work', args);
  if (retired) return { error: { code: 'RETIRED_ARGUMENT', message: retired.message } };

  // Detect --schema flag (mutually exclusive with other flags)
  const hasSchema = args.includes('--schema');
  if (hasSchema) {
    const hasOther = findFlag(args, 'issue') || findFlag(args, 'issues') || findFlag(args, 'status');
    if (hasOther) {
      return { error: { code: 'MUTUAL_EXCLUSION', message: '--schema cannot be combined with --issue, --issues, or --status.' } };
    }
    return { mode: 'schema' };
  }

  // Detect boolean modifier flags (combinable with any mode)
  const hasAssign = args.includes('--assign');
  const hasWait = args.includes('--wait');
  // #3265: an issue already In review or Done is refused unless --reopen.
  const hasReopen = args.includes('--reopen');

  // #4525: --agents N is recorded raw here and never stops the run — an
  // out-of-range value is clamped and a non-integer or missing one falls back
  // to the machine probe, each with a warning, when resolveRunAgents sizes
  // the run's agent count (once, before the first round trip). null = the
  // flag was typed with no value.
  const agentsFlag = findFlag(args, 'agents');
  let agentsArg;
  if (agentsFlag) {
    const v = agentsFlag.value;
    agentsArg = (v === undefined || v === '' || v.startsWith('--')) ? null : v;
  }
  const parseWarnings = removedFlagNotices(args);
  // --no-review skips the independent review: the Merge-Back Review Gate's
  // Tier 3 (#3269), or the Step 4g review (#3457) — so it applies in every
  // mode and is never reported as ignored.
  const hasNoReview = args.includes('--no-review');
  // --unreviewed (#3537) waives the clean-review requirement (never-reviewed,
  // stale-reviewed, findings-pending). Not --no-review, which skips Step 4g.
  const hasUnreviewed = args.includes('--unreviewed');
  // --no-agent (#4527): the session has no Agent tool, so it implements
  // inline — it needs no worktree, so a missing WorktreeCreate hook is not
  // refused; an open tracker still is required.
  const hasNoAgent = args.includes('--no-agent');

  // The modifier flags attach identically to every mode. One place, so a
  // flag added later cannot be carried by two modes and dropped by the third
  // (the #2624 wire defect, one layer up).
  const withModifiers = (result) => {
    if (hasAssign) result.assign = true;
    if (hasWait) result.wait = true;
    if (hasReopen) result.reopen = true;
    if (hasNoReview) result.noReview = true;
    if (hasUnreviewed) result.unreviewed = true;
    if (hasNoAgent) result.noAgent = true;
    if (agentsArg !== undefined) result.agentsArg = agentsArg;
    if (parseWarnings.length > 0) result.parseWarnings = parseWarnings;
    return result;
  };

  const issueFlag = findFlag(args, 'issue');
  if (issueFlag) {
    const raw = issueFlag.value;
    if (!raw) {
      return { error: { code: 'MISSING_ARGUMENT', message: '--issue requires a value.' } };
    }
    const cleaned = raw.replace(/^#/, '');
    let num;
    try {
      num = validateIssueNumber(cleaned);
    } catch (_e) {
      return { error: { code: 'INVALID_ARGUMENT', message: `Invalid issue number: "${raw}". Must be a positive integer.` } };
    }
    return withModifiers({ mode: 'single', issues: [num] });
  }

  const issuesFlag = findFlag(args, 'issues');
  if (issuesFlag) {
    const raw = issuesFlag.value;
    if (!raw) {
      return { error: { code: 'MISSING_ARGUMENT', message: '--issues requires a comma-separated list.' } };
    }
    let nums;
    try {
      nums = raw.split(',').map(s => validateIssueNumber(s.trim().replace(/^#/, '')));
    } catch (_e) {
      return { error: { code: 'INVALID_ARGUMENT', message: `Invalid issue numbers in: "${raw}".` } };
    }
    // #3694: a repeated number would be worked twice (and planned twice under
    // --concurrent); de-duplicated as tree-review-gate.js does (#3600).
    return withModifiers({ mode: 'batch', issues: [...new Set(nums)] });
  }

  const statusFlag = findFlag(args, 'status');
  if (statusFlag) {
    const status = statusFlag.value;
    if (!status) {
      return { error: { code: 'MISSING_ARGUMENT', message: '--status requires a value.' } };
    }
    return withModifiers({ mode: 'status', status });
  }

  return { error: { code: 'MISSING_ARGUMENT', message: 'No recognized arguments. Use --issue N, --issues "N,N", or --status <status>.' } };
}

// ─── Data Gathering ───

/**
 * Fetch all issue data (issue fields + project status + branch) in a single API call.
 * Replaces separate gatherIssueData + gatherBranchData calls.
 * @param {number} issueNum
 * @returns {Promise<{ issue: object, branch: object } | { error: { code: string, message: string, suggestion?: string } }>}
 */
/**
 * Label names from either shape `gh` returns: flat strings (`gh pmu view`)
 * or `{ name }` objects (`gh issue view`). Null-safe, so callers can pass
 * `data.labels` straight through.
 * @param {Array<string|{ name: string }>|null|undefined} labels
 * @returns {string[]}
 */
function labelNamesOf(labels) {
  return Array.isArray(labels)
    ? labels.map(l => typeof l === 'string' ? l : (l && l.name)).filter(Boolean)
    : [];
}

async function gatherAllData(issueNum) {
  const result = await execJSON(
    'gh', ['pmu', 'view', String(issueNum), '--json=number,title,labels,body,state,status,branch'],
    'NOT_FOUND',
    `Issue #${issueNum} not found`
  );
  if (result.error) return result;
  if (result.data.state === 'CLOSED') {
    return { error: { code: 'CLOSED', message: `Issue #${issueNum} is already closed.` } };
  }
  if (!result.data.branch) {
    // This error fires BEFORE detectRedirect() runs, so an unassigned
    // qa-required issue never reaches the /qa redirect (#2824). The labels are
    // already here, so the pointer names the command that owns the assignment
    // for a QA issue rather than sending the user to /assign-branch and back.
    const suggestion = labelNamesOf(result.data.labels).includes('qa-required')
      ? `Run /qa #${issueNum} — a qa-required issue is verified there, and /qa handles the branch assignment itself.`
      : `Run /assign-branch #${issueNum} first.`;
    return { error: { code: 'NO_BRANCH', message: `Issue #${issueNum} is not assigned to a branch.`, suggestion } };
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
    branch: {
      branch: result.data.branch,
      status: result.data.status
    }
  };
}

/**
 * Fetch issue data only (without branch requirement) for assignability check.
 * @param {number} issueNum
 * @returns {Promise<{ issue: object } | { error: { code: string, message: string } }>}
 */
async function gatherIssueOnly(issueNum) {
  const result = await execJSON(
    'gh', ['pmu', 'view', String(issueNum), '--json=number,title,labels,body,state'],
    'NOT_FOUND',
    `Issue #${issueNum} not found`
  );
  if (result.error) return result;
  if (result.data.state === 'CLOSED') {
    return { error: { code: 'CLOSED', message: `Issue #${issueNum} is already closed.` } };
  }
  // Normalize labels: gh pmu view returns flat strings, wrap in objects for compatibility
  const rawLabels = result.data.labels || [];
  const normalizedLabels = rawLabels.map(l => typeof l === 'string' ? { name: l } : l);
  return { issue: { ...result.data, labels: normalizedLabels } };
}

/**
 * Check branch assignment for an issue (used by checkAssignability).
 * @param {number} issueNum
 * @returns {Promise<{ branch: object } | { error: { code: string, message: string, suggestion?: string } }>}
 */
async function gatherBranchData(issueNum) {
  const result = await execJSON(
    'gh', ['pmu', 'view', String(issueNum), '--json=status,branch'],
    'NO_BRANCH',
    `Failed to get branch data for #${issueNum}`
  );
  if (result.error) return result;
  if (!result.data.branch) {
    return { error: { code: 'NO_BRANCH', message: `Issue #${issueNum} is not assigned to a branch.`, suggestion: `Run /assign-branch #${issueNum} first.` } };
  }
  return { branch: result.data };
}

// ─── Type Detection ───

/**
 * Detect issue type from labels
 * @param {{ labels: Array<{ name: string }> }} issueData
 * @returns {string} "branch" | "epic" | "standard"
 */
function detectIssueType(issueData) {
  const labels = (issueData.labels || []).map(l => l.name);
  if (labels.includes('branch')) return 'branch';
  if (labels.includes('epic')) return 'epic';
  const redirect = detectRedirect(issueData);
  if (redirect) return redirect.label;
  return 'standard';
}

/**
 * Labels `/work` redirects on, and the reason the set is narrower than
 * `issue-type.js`'s (#2784).
 *
 * `test-plan` ONLY. An approval issue's six gates are not implementation
 * work: they are a checklist `/review-test-plan` Step 5a already computes,
 * confirms with the user and checks off on both surfaces. Classified
 * `standard`, `/work` loaded them as `autoTask` items instead, matched none
 * against `qa-config.json`, and reached Step 4b with six unchecked ACs
 * carrying no marker.
 *
 * `prd` and `proposal` are deliberately absent. They share the fall-through
 * and the map, but neither `/review-prd` nor `/review-proposal` has an
 * equivalent of the gate rollup for a redirected user to land in, so
 * redirecting there would hand someone a review with nothing to confirm.
 * #2784 records that as a separate decision rather than folding it in.
 *
 * `qa-required` → `/qa` (#2824) lives HERE and not in the shared map, and
 * that is the point of this being a map rather than a filter over
 * `REDIRECT_LABELS`. `review-preamble.js` acts on every key of the shared
 * map with no honored set of its own, so adding the label there would
 * redirect `review #N` — and a story that also carries the label — into
 * `/qa`. The shared map exists so two commands cannot route ONE label to
 * DIFFERENT targets; here the second command must not route it at all, so
 * there is nothing to keep in sync and the map gains nothing.
 *
 * Single-issue shape only. Under an epic or branch-tracker run a
 * `qa-required` sub-issue is skipped with a pointer by
 * `checkSubIssueStatuses` — a mid-loop Skill redirect never returns to the
 * sub-issue loop.
 */
const WORK_REDIRECT_LABELS = Object.freeze({
  'test-plan': REDIRECT_LABELS['test-plan'],
  'qa-required': '/qa'
});

/**
 * The redirect target for an issue, or null.
 *
 * `test-plan`'s COMMAND comes from `issue-type.js` rather than a literal, so
 * `/work` and `/review-issue` cannot drift to different targets for that
 * label. A label in the shared map but not in `WORK_REDIRECT_LABELS` returns
 * null — that is the out-of-scope case above, not a lookup failure.
 *
 * @param {{ labels?: Array<{ name: string }> }} issueData
 * @returns {{ label: string, command: string }|null}
 */
function detectRedirect(issueData) {
  const labels = ((issueData && issueData.labels) || []).map(l => l.name);
  for (const label of labels) {
    if (WORK_REDIRECT_LABELS[label]) {
      return { label, command: WORK_REDIRECT_LABELS[label] };
    }
  }
  return null;
}

/**
 * Test whether an issue is a branch tracker (carries the 'branch' label).
 * Used by --assign rejection (#2403): branch trackers represent a working
 * branch, not implementation work, so assigning them to a branch is always
 * a user mistake.
 * @param {{ labels: Array<{ name: string }> }} issueData
 * @returns {boolean}
 */
function isBranchTracker(issueData) {
  const labels = (issueData.labels || []).map(l => l.name);
  return labels.includes('branch');
}

// ─── Acceptance Criteria Parsing ───

/**
 * Parse acceptance criteria from an issue body (#2600).
 *
 * Previously a bare `/^- \[([ x])\] (.+)$/gm` over the whole body: no fence
 * tracking, no section anchor. It returned every checkbox anywhere, including
 * ones quoted inside code fences and ones belonging to other sections, and
 * reported `source: 'acceptance_criteria'` for all of them — so a caller could
 * not tell a real criterion from a quoted example.
 *
 * `/work` builds its per-AC subtasks, its commit-per-AC gate and its Step 4
 * verification from this list, while `gh pmu move --status in_review` validates
 * the same body correctly. The two silently disagreed, and because `gh pmu` was
 * the right one the `in_review` transition always succeeded — so nothing ever
 * surfaced the overcount.
 *
 * `sectionFound` is additive: `source` keeps its value, because the /work rule
 * and two existing suites branch on that literal.
 *
 * @param {string|null|undefined} body
 * @returns {{ source: string, items: Array<{ text: string, checked: boolean }>, sectionFound: boolean }}
 */
function parseAcceptanceCriteria(body) {
  const { items, sectionFound } = extractAcceptanceCriteria(body);
  return { source: 'acceptance_criteria', items, sectionFound };
}

/**
 * Turn an empty acceptance-criteria result into a reportable warning.
 *
 * #2600 added `sectionFound` so a caller could tell "this issue has no
 * acceptance-criteria section" from "it has one that parsed to nothing", and
 * #2614 is the consumer: nothing read the flag, so the distinction it exists to
 * draw never reached anyone.
 *
 * Why it matters that the two are distinguishable: a silent zero passes every
 * downstream gate VACUOUSLY. No per-AC subtasks are created, Step 4 has nothing
 * to verify, Step 4b finds no unchecked boxes, Step 6a's checkbox audit reports
 * clean. An overcount announces itself; a vacuous pass does not. Naming which
 * of the two happened makes a failed parse visible at the one moment it is
 * still cheap to notice — before any criterion is worked.
 *
 * Reporting only, never blocking. A proposal issue correctly has no
 * acceptance-criteria section, so blocking would halt a legitimate and common
 * case. Same fail-open-but-visible choice /work's Review-State Gate makes for
 * `indeterminate`.
 *
 * Silent for the epic/branch `sub_issues` shape, which carries no
 * `sectionFound` and must not be described as a missing AC section.
 *
 * @param {{source?: string, items?: Array, sectionFound?: boolean}|null} autoTask
 * @param {number} issueNum
 * @returns {{code: string, message: string}|null}
 */
function buildAcSectionWarning(autoTask, issueNum) {
  if (!autoTask || autoTask.source !== 'acceptance_criteria') return null;
  if (Array.isArray(autoTask.items) && autoTask.items.length > 0) return null;

  return autoTask.sectionFound
    ? {
        code: 'EMPTY_ACCEPTANCE_CRITERIA_SECTION',
        message: `Issue #${issueNum} has an acceptance-criteria section, but no criteria were parsed from it. Verify the section before working the issue — an empty list satisfies every downstream AC gate without checking anything.`
      }
    : {
        code: 'NO_ACCEPTANCE_CRITERIA_SECTION',
        message: `Issue #${issueNum} has no acceptance-criteria section — working as a single unit, no auto-tasks. Expected for a proposal issue; unexpected for a story, bug or enhancement.`
      };
}

// ─── Epic Sub-Issue Loading ───

/**
 * Load sub-issues for an epic
 * @param {number} issueNum
 * Each child carries the GitHub `state` (`OPEN`/`CLOSED`) that `sub list`
 * already returns, so checkSubIssueStatuses can skip a closed child without a
 * per-child call (#2970).
 *
 * @returns {Promise<{ subIssues: Array<{ number: number, title: string, state?: string }>, warning?: object }>}
 */
async function loadSubIssues(issueNum) {
  const result = await execJSON(
    'gh', ['pmu', 'sub', 'list', String(issueNum), '--json'],
    'SUB_ISSUE_LOAD_FAILED',
    `Failed to load sub-issues for #${issueNum}`
  );
  // #3265: an enumeration that failed is an error, not an empty tree. As a
  // warning it let the run continue with zero members and move the tracker —
  // for an epic, on to in_review with nothing worked.
  if (result.error) {
    return { subIssues: [], error: { code: 'SUB_ISSUE_LOAD_FAILED', message: result.error.message } };
  }
  const children = (result.data.children || []).map(c => ({
    number: c.number,
    title: c.title,
    ...(c.state ? { state: c.state } : {})
  }));
  return { subIssues: children };
}

/**
 * Check statuses of sub-issues and classify as skipped or active.
 * Parallelizes status checks for all sub-issues.
 *
 * Active entries carry `body` and `labels` (#2622). `gh pmu sub list` returns
 * number/title/state only, so before this the ordering decision was made from
 * issue NUMBERS while the content that should drive it sat in the bodies,
 * unread. The fields ride along on the status query that already runs once per
 * sub-issue, so bodies cost zero additional round trips.
 *
 * Skipped entries stay `{ number, status }`. They feed a report line rather than
 * the ordering pass, and two existing suites assert that exact shape. The one
 * addition is `reason: 'qa-required'` on a child skipped for its label rather
 * than its status (#2824); status skips are unchanged.
 *
 * A child whose GitHub `state` is `CLOSED` is skipped as
 * `{ number, status: 'Closed', reason: 'closed' }` with NO `gh pmu view` call
 * (#2970). Without this the per-child cost scaled with the tracker's history
 * rather than its remaining work: every closed child was fetched in full only
 * to be skipped. Completed and `not_planned` children are treated alike —
 * `sub list` carries no stateReason, and reading it would cost the call this
 * removes. A child with no `state` is fetched as before: absence never skips.
 *
 * @param {Array<{ number: number, title: string, state?: string }>} subIssues
 * @returns {Promise<{ skipped: Array<{ number: number, status: string, reason?: 'qa-required' | 'closed' }>, active: Array<{ number: number, title: string, body: string, labels: string[] }> }>}
 */
async function checkSubIssueStatuses(subIssues, timeoutMs = 30000) {
  const skipped = [];
  const active = [];
  const skipStatuses = ['in review', 'done'];

  // Closed children are settled from `sub list` alone (#2970).
  const toFetch = [];
  for (const sub of subIssues) {
    if (sub.state === 'CLOSED') {
      skipped.push({ number: sub.number, status: 'Closed', reason: 'closed' });
    } else {
      toFetch.push(sub);
    }
  }

  // Parallelize all sub-issue status checks with timeout (#1883)
  //
  // The timer handle is captured and cleared in a `finally` (#2469). Without it
  // the losing side of the race keeps a 30s timer pending after the checks have
  // already resolved. Every CLI path here ends in process.exit(), so a real run
  // never waits on it — but under Jest it holds the worker open, which is how
  // this surfaced.
  let timeoutHandle;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`Sub-issue status check timed out after ${timeoutMs / 1000}s`)),
      timeoutMs
    );
  });

  let statusResults;
  try {
    statusResults = await Promise.race([
      Promise.all(
        toFetch.map(async (sub) => {
          try {
            const { stdout } = await execFileAsync('gh', ['pmu', 'view', String(sub.number), '--json=status,body,labels'], EXEC_OPTS);
            const data = JSON.parse(stdout.trim());
            return { sub, status: data.status, body: data.body, labels: data.labels };
          } catch (e) {
            // #3265: an unreadable sub-issue is its own bucket, never active.
            // Its status is unknown — it may be In review, or carry
            // qa-required — so working it could reopen finished work.
            return { sub, unreadable: true, reason: e && e.message ? e.message : String(e) };
          }
        })
      ),
      timeoutPromise
    ]);
  } finally {
    clearTimeout(timeoutHandle);
  }

  const unreadable = [];
  for (const { sub, status, body, labels, unreadable: failed, reason } of statusResults) {
    if (failed) {
      unreadable.push({ number: sub.number, reason });
      continue;
    }
    // A qa-required child is a gate on the PARENT's closure, not implementation
    // work in sequence with its siblings (#2824). It is skipped with a pointer
    // whatever its board status — never redirected mid-loop, because a Skill
    // transfer would end at /qa's own STOP and nothing would return here. The
    // `reason` field is what lets the caller print `run /qa #N` rather than a
    // status; status-skipped entries keep their two-field shape.
    if (labelNamesOf(labels).includes('qa-required')) {
      skipped.push({ number: sub.number, status, reason: 'qa-required' });
    } else if (status && skipStatuses.includes(status.toLowerCase())) {
      skipped.push({ number: sub.number, status });
    } else {
      // Normalize to '' / [] rather than passing null through. Every downstream
      // body consumer stays total, instead of each one guarding separately.
      active.push({
        ...sub,
        body: typeof body === 'string' ? body : '',
        labels: Array.isArray(labels) ? labels : []
      });
    }
  }
  return { skipped, active, unreadable };
}

/**
 * Parse processing order from an epic or branch tracker body (#2544)
 * @param {string|null} body
 * @param {number[]} subIssueNums - All sub-issue numbers
 * @returns {number[]} Ordered issue numbers
 */
function parseProcessingOrder(body, subIssueNums) {
  return parseProcessingOrderDetail(body, subIssueNums).order;
}

const PO_BOLD = /^\s*\*\*Processing Order:\*\*\s*(.*)$/;
const PO_HEADING = /^\s*#{1,6}\s+Processing Order:?\s*$/;
const PO_ITEM = /^\s*(?:\d+[.)]|[-*+])\s+/;

/**
 * Locate a Processing Order section in normalized body lines (#3270). One
 * definition for the reader and the writer, so a section the parser reads is
 * exactly the section applyProcessingOrder replaces. Recognized: the bold
 * header with items below or inline after it, and a markdown heading. Items
 * are list lines; blank lines between items do not end the section — the
 * first non-blank, non-item line, any heading, or an item with no `#N`
 * reference does. The inline form is the header line alone (#3291): lines
 * below it are body content the reader never used, so the writer must not
 * replace them.
 *
 * @param {string[]} lines
 * @returns {{start: number, end: number, inline: string, items: string[]}|null}
 */
function findProcessingOrderSection(lines) {
  const start = lines.findIndex((l) => PO_BOLD.test(l) || PO_HEADING.test(l));
  if (start === -1) return null;
  const bold = PO_BOLD.exec(lines[start]);
  const inline = bold ? bold[1].trim() : '';
  const items = [];
  let end = start + 1;
  if (inline) return { start, end, inline, items };
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i++; continue; }
    if (!PO_ITEM.test(line) || /^\s*#{1,6}\s/.test(line) || !/#\d+/.test(line)) break;
    items.push(line);
    i++;
    end = i;
  }
  return { start, end, inline, items };
}

/**
 * parseProcessingOrder with what it set aside (#3270). Each item contributes
 * its FIRST `#N`; further references in the same item (`#12 (after #13
 * lands)`) and references to issues that are not members are ignored and
 * named in `warnings`, never dropped silently. Members the section does not
 * mention are appended in ascending order, as before.
 *
 * @returns {{order: number[], warnings: string[], found: boolean}}
 */
function parseProcessingOrderDetail(body, subIssueNums) {
  const ascending = [...subIssueNums].sort((a, b) => a - b);
  if (!body) return { order: ascending, warnings: [], found: false };

  // A CRLF body would let the section read on past its blank line (#3064).
  const section = findProcessingOrderSection(normalizeEol(body).split('\n'));
  if (!section) return { order: ascending, warnings: [], found: false };

  const entries = section.inline
    ? section.inline.split(',').map((s) => s.trim()).filter(Boolean)
    : section.items;
  const order = [];
  const warnings = [];
  for (const entry of entries) {
    const refs = [...entry.matchAll(/#(\d+)/g)].map((m) => parseInt(m[1], 10));
    if (refs.length === 0) continue;
    const [first, ...rest] = refs;
    if (rest.length > 0) {
      warnings.push(`Processing Order item "${entry.trim()}": only #${first} is read; ${rest.map((n) => `#${n}`).join(', ')} ignored`);
    }
    if (!subIssueNums.includes(first)) {
      warnings.push(`Processing Order names #${first}, which is not a sub-issue of this tracker; ignored`);
      continue;
    }
    if (!order.includes(first)) order.push(first);
  }

  for (const num of ascending) {
    if (!order.includes(num)) order.push(num);
  }
  return { order, warnings, found: true };
}

/**
 * Render a **Processing Order:** section (#2622).
 *
 * Pure string builder, deliberately separate from any write: the caller shows
 * the user exactly what would be persisted before anything is. The format is
 * the one `parseProcessingOrder` already reads — this issue changes what WRITES
 * a Processing Order, not what reads one, so an accepted order is durable
 * through the existing #2544 parser with no new state store.
 *
 * @param {number[]} order
 * @returns {string} section text, newline-terminated
 */
function buildProcessingOrderSection(order) {
  const lines = order.map((num, i) => `${i + 1}. #${num}`);
  return `**Processing Order:**\n${lines.join('\n')}\n`;
}

/**
 * Return a copy of `body` carrying `order` as its **Processing Order:** section.
 *
 * Replaces an existing section in place rather than appending a second — two
 * sections would leave `parseProcessingOrder` reading whichever came first,
 * which is not necessarily the accepted one.
 *
 * Pure: the input string is never mutated and nothing is written anywhere.
 * Persisting is the caller's separate, explicit step (#2622 AC7).
 *
 * @param {string} body
 * @param {number[]} order
 * @returns {string}
 */
function applyProcessingOrder(body, order) {
  const section = buildProcessingOrderSection(order);
  // Normalized so a CRLF body's `\r\n\r\n` reads as the blank line it is (#3064).
  const text = typeof body === 'string' ? normalizeEol(body) : '';
  const lines = text.split('\n');

  // The same locator the parser uses (#3270), so the inline form, a
  // `## Processing Order` heading and a blank-line list are all replaced in
  // place — matching only the bare bold header appended a second section.
  const found = findProcessingOrderSection(lines);
  if (!found) {
    const sep = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    return text + sep + section;
  }

  const replacement = section.replace(/\n$/, '').split('\n');
  return [...lines.slice(0, found.start), ...replacement, ...lines.slice(found.end)].join('\n');
}

// The durable not-swept record a halt leaves on its tracker (#3270) is
// concurrent-orchestration.js buildUnsweptMarker — every halt report names it
// (#4536) — re-exported here beside its reader.

/**
 * The latest unswept marker among a tracker's comments (#3270); [] when the
 * newest marker is the clearing one or there is none. Ordered by createdAt.
 * @param {Array<{body: string, createdAt?: string}>} comments
 * @returns {number[]}
 */
function parseLatestUnswept(comments) {
  const marked = (comments || [])
    .filter((c) => c && typeof c.body === 'string' && /<!-- unswept: [^>]*-->/.test(c.body))
    .sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0));
  if (marked.length === 0) return [];
  const m = /<!-- unswept: ([^>]*?) -->/.exec(marked[marked.length - 1].body);
  if (!m || m[1].trim() === 'none') return [];
  return [...m[1].matchAll(/#(\d+)/g)].map((x) => parseInt(x[1], 10));
}

/**
 * The durable record of a run's end-of-run Step 4f sweep verdict (#3775;
 * every run of two or more members since #4536), posted on the tracker as an
 * HTML comment line beside #3270's unswept marker, so `/done` can name the failing tests before it pushes. A
 * later passing sweep posts `passed`, and the latest marker wins.
 *
 * Test names are made safe for the comment: `-->` cannot close it early and
 * ` | `, the list separator, cannot split a name.
 *
 * #4316: `tree` (the `HEAD^{tree}` the sweep ran over) and `suites` (per run
 * suite: its id, `full` when it ran unnarrowed or `selected`, and its `full`
 * phase command) let `/done`'s pre-push test reuse a passing sweep over the
 * same tree (`pre-push-tests.js`). Ids and commands are percent-encoded, so
 * no character of a command can close the comment or split a field.
 *
 * @param {{verdict: 'passed'|'failed', issues: number[], failing?: string[], tree?: string,
 *          suites?: Array<{id: string, mode: 'full'|'selected', command: string}>}} input
 * @returns {string}
 */
function buildSweepVerdictMarker({ verdict, issues = [], failing = [], tree, suites = [] } = {}) {
  if (verdict !== 'passed' && verdict !== 'failed') {
    throw new Error(`sweep verdict must be passed or failed, got ${JSON.stringify(verdict)}`);
  }
  if (tree !== undefined && tree !== null && !SWEEP_TREE_RE.test(String(tree))) {
    throw new Error(`sweep verdict tree must be a hex object name, got ${JSON.stringify(tree)}`);
  }
  const suiteEntries = (suites || []).map((s) => {
    if (!s || typeof s.id !== 'string' || s.id === '') throw new Error('a sweep verdict suite needs an id');
    if (s.mode !== 'full' && s.mode !== 'selected') throw new Error(`sweep verdict suite ${s.id}: mode must be full or selected, got ${JSON.stringify(s.mode)}`);
    if (typeof s.command !== 'string' || s.command === '') throw new Error(`sweep verdict suite ${s.id}: a command is required`);
    return `${encodeURIComponent(s.id)}=${s.mode}:${encodeURIComponent(s.command)}`;
  });
  // A name stays on the marker's one line, cannot close the comment (`-->`,
  // or `--!>`, which ends an HTML comment too: #4361) and cannot split the
  // list (` | `).
  const names = [...new Set((failing || []).map((f) => String(f).replace(/[\r\n]+/g, ' ').replace(/--(!?)>/g, '- -$1>').split('|').map((s) => s.trim()).join('/').trim()).filter(Boolean))].sort();
  if (verdict === 'failed' && names.length === 0) {
    throw new Error('a failed sweep verdict must name at least one failing test');
  }
  const nums = [...new Set((issues || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  const issuePart = nums.length ? nums.map((n) => `#${n}`).join(', ') : 'none';
  const failingPart = verdict === 'failed' ? `; failing: ${names.join(' | ')}` : '';
  // Before `failing`, whose names are free text: the parser splits at it.
  const treePart = tree ? `; tree: ${String(tree).toLowerCase()}` : '';
  const suitesPart = suiteEntries.length ? `; suites: ${suiteEntries.join(', ')}` : '';
  return `<!-- sweep-verdict: ${verdict}; issues: ${issuePart}${treePart}${suitesPart}${failingPart} -->`;
}

/** A git object name, SHA-1 or SHA-256, as `git rev-parse HEAD^{tree}` prints it. */
const SWEEP_TREE_RE = /^[0-9a-fA-F]{40}$|^[0-9a-fA-F]{64}$/;

/** One `suites:` entry, `<id>=<mode>:<command>`, id and command percent-encoded; null when malformed. */
function parseSweepSuite(entry) {
  const m = /^([^=]+)=(full|selected):(.+)$/.exec(entry.trim());
  if (!m) return null;
  try {
    return { id: decodeURIComponent(m[1]), mode: m[2], command: decodeURIComponent(m[3]) };
  } catch {
    return null;
  }
}

/**
 * The latest sweep-verdict marker among a tracker's comments (#3775), or null
 * when there is none. Ordered by createdAt, like parseLatestUnswept. A marker
 * that predates #4316 has `tree: null` and `suites: []`; a malformed `suites`
 * entry is dropped, so it can only make a reuse less likely.
 * @param {Array<{body: string, createdAt?: string}>} comments
 * @returns {{verdict: string, issues: number[], failing: string[], tree: string|null,
 *            suites: Array<{id: string, mode: string, command: string}>, createdAt: string|null}|null}
 */
function parseLatestSweepVerdict(comments) {
  // One lazy group, no nesting: the fields are split out of it below.
  const MARKER = /<!-- sweep-verdict: (passed|failed); (.*?) -->/;
  const marked = (comments || [])
    .filter((c) => c && typeof c.body === 'string' && MARKER.test(c.body))
    .sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0));
  if (marked.length === 0) return null;
  const latest = marked[marked.length - 1];
  const m = MARKER.exec(latest.body);
  const rest = m[2];
  const at = rest.indexOf('; failing: ');
  const head = at < 0 ? rest : rest.slice(0, at);
  const failingPart = at < 0 ? '' : rest.slice(at + '; failing: '.length);
  // The fields before `failing` never contain `; `: issues are `#N`, the tree
  // is hex and suite ids and commands are percent-encoded.
  const fields = head.split('; ');
  const field = (name) => {
    const f = fields.find((x) => x.startsWith(`${name}: `));
    return f === undefined ? null : f.slice(name.length + 2);
  };
  const tree = field('tree');
  const suites = field('suites');
  return {
    verdict: m[1],
    issues: [...(field('issues') || '').matchAll(/#(\d+)/g)].map((x) => parseInt(x[1], 10)),
    failing: m[1] === 'failed' ? failingPart.split(' | ').map((s) => s.trim()).filter(Boolean) : [],
    tree: tree && SWEEP_TREE_RE.test(tree.trim()) ? tree.trim().toLowerCase() : null,
    suites: suites ? suites.split(', ').map(parseSweepSuite).filter(Boolean) : [],
    createdAt: latest.createdAt || null,
  };
}

/**
 * Derive a proposed processing order from sub-issue CONTENT (#2622).
 *
 * Wires two pieces that already existed but were never connected:
 * `parseProcessingOrder` reads a **Processing Order:** the author wrote by hand,
 * and `review-interdependence.js` derives an order from issue bodies — but only
 * inside `/review-issue`, and its `suggestedOrder` was persisted nowhere. This
 * consumes the engine as it stands rather than adding a second implementation.
 *
 * Returns a PROPOSAL. Nothing here writes to an issue: `differs` tells the
 * caller whether the proposal changes anything, and persistence is a separate,
 * explicitly-invoked step. The engine's measured miss rate on #2614–#2620 is
 * why — an unattended reorder would replace a knowably-wrong order with an
 * unaccountably-wrong one.
 *
 * Sub-issues the engine cannot analyze (ineligible labels, no body) are not
 * dropped: they keep their existing relative position after the ordered ones,
 * so a derivation failure degrades to the current order rather than losing work.
 *
 * @param {Array<{ number: number, title: string, body?: string, labels?: string[] }>} activeSubIssues
 * @param {number[]} processingOrder - the order in effect today
 * @returns {{ order: number[], differs: boolean, rationale: Array<object>, warning?: object }}
 */
function deriveProposedOrder(activeSubIssues, processingOrder) {
  const current = processingOrder.filter(n => activeSubIssues.some(s => s.number === n));

  if (activeSubIssues.length < 2) {
    return { order: current, differs: false, rationale: [] };
  }

  let engine;
  try {
    engine = require('./review-interdependence.js');
  } catch (e) {
    // Fail-open: no ordering proposal is strictly better than halting /work.
    return {
      order: current,
      differs: false,
      rationale: [],
      warning: {
        code: 'ORDER_DERIVATION_UNAVAILABLE',
        message: `Could not load the interdependence engine — proposing no reorder: ${e.message}`
      }
    };
  }

  const eligible = activeSubIssues.filter(s =>
    engine.isEligibleForInterdependence(s.labels || [])
  );

  if (eligible.length < 2) {
    return {
      order: current,
      differs: false,
      rationale: [],
      warning: {
        code: 'ORDER_DERIVATION_SKIPPED',
        message: `Fewer than 2 sub-issues are eligible for interdependence analysis (${eligible.length} of ${activeSubIssues.length}) — proposing no reorder.`
      }
    };
  }

  let result;
  try {
    result = engine.analyzeInterdependence(eligible.map(s => ({
      number: s.number,
      title: s.title,
      // resolveIssueType, as the /review-issue path derives it (#4011) — not
      // labels[0], which made a bug labeled ['reviewed','bug'] lose fix-first.
      type: resolveIssueType({ labels: s.labels || [] }),
      labels: s.labels || [],
      body: s.body || ''
    })));
  } catch (e) {
    return {
      order: current,
      differs: false,
      rationale: [],
      warning: {
        code: 'ORDER_DERIVATION_FAILED',
        message: `Interdependence analysis threw — proposing no reorder: ${e.message}`
      }
    };
  }

  // Ordered sub-issues first, then anything the engine did not rank, each in its
  // existing relative position.
  const ranked = result.suggestedOrder.filter(n => current.includes(n));
  const order = [...ranked, ...current.filter(n => !ranked.includes(n))];

  const rationale = result.findings
    .filter(f => f.dimension === 'ordering')
    .map(f => ({ issues: f.issues, source: f.source || 'body-mention', evidence: f.evidence }));

  return {
    order,
    differs: order.length !== current.length || order.some((n, i) => n !== current[i]),
    rationale
  };
}

/**
 * Order the tree by its **Depends on:** graph (#3128).
 *
 * The declared order (`**Processing Order:**`, else ascending) is the
 * tie-break; only an explicit dependency moves a member. Active members are
 * reordered within their own slots of the declared order, so skipped members
 * keep their positions and a tree with no dependency lines comes back exactly
 * as declared. Skipped members count as merged (`satisfied`) — except a
 * `qa-required` skip, which this run never works (`blocked`).
 *
 * @param {Array<{number: number, body?: string}>} active
 * @param {Array<{number: number, reason?: string}>} skipped
 * @param {number[]} declaredOrder
 * @returns {{ok: boolean, order: number[], graph: object}}
 *   `graph` is the topoOrder result; on a cycle `ok` is false and `order` is
 *   the declared order, unused.
 */
function orderByDependencies(active, skipped, declaredOrder) {
  const graph = topoOrder({
    members: active,
    tiebreak: declaredOrder,
    satisfied: skipped.filter(s => s.reason !== 'qa-required').map(s => s.number),
    blocked: skipped.filter(s => s.reason === 'qa-required').map(s => s.number)
  });
  if (!graph.ok) return { ok: false, order: declaredOrder, graph };

  const activeSet = new Set(active.map(s => s.number));
  const queue = [...graph.order];
  const order = declaredOrder.map(n => (activeSet.has(n) ? queue.shift() : n));
  // Active members missing from the declared order (none today — the
  // declared order covers every sub-issue) are appended rather than lost.
  order.push(...queue);
  return { ok: true, order, graph };
}

/**
 * Read the TDD checklist a member brief carries (#3129). The checklist is an
 * imported skill file; an absent or malformed one yields null, and the brief
 * says it fell back to the inline cycle rather than failing the preamble.
 * @returns {object|null}
 */
function loadTddChecklist() {
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), TDD_CHECKLIST_REL), 'utf8');
    const checklist = JSON.parse(raw);
    return isValidTddChecklist(checklist) ? checklist : null;
  } catch (_e) {
    return null;
  }
}

const TDD_CHECKLIST_REL = '.claude/skills/tdd-process/tdd-checklist.json';
const TDD_CHECKLIST_WARNING = 'TDD checklist not found or invalid — using inline TDD behavior.';

/**
 * Every phase `red`/`green`/`refactor` carries a `required` array and a `gate`,
 * and `failure-recovery` is present — the top-level keys
 * tdd-checklist-schema.json requires (#4493 review).
 */
function isValidTddChecklist(checklist) {
  return !!checklist
    && ['red', 'green', 'refactor'].every(p => checklist[p] && Array.isArray(checklist[p].required) && checklist[p].gate)
    && !!checklist['failure-recovery'] && typeof checklist['failure-recovery'] === 'object';
}

/**
 * /work Steps 2 and 2a (#4493): the framework core file and the TDD checklist,
 * resolved here rather than by the session. Each is `{ path }` when usable, or
 * `{ path: null, warning }` — the warning is the one line to relay, and the
 * run continues (Step 2), or falls back to the inline TDD cycle (Step 2a).
 * The core file is `{frameworkPath}/{framework}/<framework minus IDPF->-Core.md`.
 * @param {{framework: string|null, frameworkPath: string|null, cwd?: string,
 *   exists?: (p: string) => boolean, read?: (p: string) => string}} input
 * @returns {{frameworkCore: {path: string|null, warning?: string}, tddChecklist: {path: string|null, warning?: string}}}
 */
function resolveStepResources({ framework, frameworkPath, cwd = process.cwd(), exists = fs.existsSync, read = (p) => fs.readFileSync(p, 'utf8'), checklist: loaded } = {}) {
  let frameworkCore;
  if (!framework || !frameworkPath) {
    frameworkCore = { path: null, warning: 'No framework is configured in framework-config.json (processFramework, frameworkPath), so no framework core file was loaded.' };
  } else {
    const rel = path.posix.join(String(frameworkPath).replace(/\\/g, '/'), framework, `${String(framework).replace(/^IDPF-/, '')}-Core.md`);
    frameworkCore = exists(path.resolve(cwd, rel)) ? { path: rel } : { path: null, warning: `The framework core file ${rel} is missing; continuing without it.` };
  }
  // `checklist`, when given, is one loadTddChecklist() already read (a batch reads it once).
  let checklist = loaded === undefined ? null : loaded;
  if (loaded === undefined) {
    try {
      checklist = JSON.parse(read(path.join(cwd, TDD_CHECKLIST_REL)));
    } catch (_e) {
      checklist = null;
    }
  }
  const tddChecklist = isValidTddChecklist(checklist) ? { path: TDD_CHECKLIST_REL } : { path: null, warning: TDD_CHECKLIST_WARNING };
  return { frameworkCore, tddChecklist };
}

/**
 * Resolve, from the Claude Code settings layers on disk, whether the
 * WorktreeCreate hook (worktree-create-hook.js) is registered (#3224).
 * Without it a member's worktree branches from the remote default branch.
 * @param {{cwd?: string, homedir?: string}} [where]
 * @returns {{registered: boolean, layer: string|null, warnings: Array<{code: string, message: string}>}}
 */
function resolveWorktreeHookFromDisk({ cwd = process.cwd(), homedir = require('os').homedir() } = {}) {
  const layers = [
    { label: 'project', path: path.join(cwd, '.claude', 'settings.json') },
    { label: 'project-local', path: path.join(cwd, '.claude', 'settings.local.json') },
    { label: 'user', path: path.join(homedir, '.claude', 'settings.json') }
  ];
  return resolveWorktreeHook({ layers, readFile: (p) => fs.readFileSync(p, 'utf-8') });
}

/**
 * Per member, the `Refs #N` commits reachable from the tracker (HEAD) and
 * those on its first-parent line (#3264), for classifyResume. A git failure
 * reads as no commits: the member is planned as before, never skipped.
 *
 * @param {number[]} numbers
 * @returns {Promise<Object<number, {all: string[], firstParent: string[]}>>}
 */
async function readResumeLogsFromGit(numbers) {
  const shas = async (args) => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: process.cwd() });
      return String(stdout || '').split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f]{7,40}$/.test(l));
    } catch (_e) {
      return [];
    }
  };
  const logs = {};
  for (const n of numbers) {
    const grep = `--grep=${issueRefGrepPattern(n, { keywords: ['Refs'] })}`;
    logs[n] = { all: await shas(['log', '--format=%H', grep, 'HEAD']), firstParent: await shas(['log', '--first-parent', '--format=%H', grep, 'HEAD']) };
  }
  return logs;
}

/** The tracker tree's `git status --porcelain` (#3277); unreadable reads as clean. */
async function readTrackerStatusFromGit() {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: process.cwd() });
    return String(stdout || '');
  } catch (_e) {
    return '';
  }
}

/**
 * TRACKER_TREE_DIRTY (#3277): uncommitted paths on the tracker, named before
 * any worktree is spawned. group-tier1 fails only on those inside a batch's
 * touched set, so this is advisory: a pre-existing bump or a peer's edit is
 * seen at the start of the run, not discovered at the end of a batch.
 */
function trackerTreeDirtyWarning(raw) {
  const paths = dirtyTrackerPaths(raw);
  if (paths.length === 0) return null;
  return {
    code: 'TRACKER_TREE_DIRTY',
    paths,
    message: `Uncommitted on the tracker before any worktree is spawned: ${paths.join(', ')}. group-tier1 fails on one only if a batch touches it — commit, move or leave each knowingly.`,
  };
}

/**
 * The worktrees git knows and this tracker's run ledger (#3264), for
 * matchKeptWorktrees. Either read failing reads as none: a missing ledger
 * lists every wt/* worktree unmatched rather than skipping them.
 *
 * A tracker-rooted run also reads the selection run's ledger on the same
 * tracker (`.tmp-concurrent-<tracker>-selection.json`, #4100), whether or not
 * it has its own, so a worktree a halted selection run kept is matched and
 * held, never planned as a fresh spawn. `ledgers` lists each ledger read with
 * its key, its own first — a prune writes back only the run's own ledger,
 * never the selection run's (#4175); `ledger` is their union and `ledgerKey` the first one's key.
 *
 * @param {number|string} tracker - the run key
 * @returns {Promise<{worktrees: object[], ledger: object|null, ledgerKey: number|string, ledgers: Array<{key: number|string, ledger: object}>}>}
 */
async function readResumeWorktreesFromDisk(tracker) {
  let worktrees = [];
  try {
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: process.cwd() });
    worktrees = parseWorktreeList(stdout);
  } catch (_e) { /* no worktrees readable */ }
  const readLedger = (key) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(process.cwd(), `.tmp-concurrent-${key}.json`), 'utf8'));
      return parsed && Array.isArray(parsed.members) ? parsed : null;
    } catch (_e) {
      return null;
    }
  };
  const keys = String(tracker).endsWith('-selection') ? [tracker] : [tracker, selectionRunKey(tracker)];
  const ledgers = keys.map((key) => ({ key, ledger: readLedger(key) })).filter((l) => l.ledger);
  return { worktrees, ledger: unionLedgers(ledgers), ledgerKey: ledgers.length ? ledgers[0].key : tracker, ledgers };
}

/**
 * The union of several run ledgers (#4100), the first's fields kept and each
 * worktree named once — the earlier ledger's entry wins. null when none.
 * @param {Array<{key: number|string, ledger: object}>} ledgers
 * @returns {object|null}
 */
function unionLedgers(ledgers) {
  if (!ledgers.length) return null;
  const seen = new Set();
  const members = [];
  for (const { ledger } of ledgers) {
    for (const m of ledger.members || []) {
      const at = m && m.worktreePath ? normalizeWorktreePath(m.worktreePath) : null;
      if (at && seen.has(at)) continue;
      if (at) seen.add(at);
      members.push(m);
    }
  }
  return { ...ledgers[0].ledger, members };
}

/**
 * Each framework worktree's reclaim state (#3714), for classifyReclaim:
 * `merged` — its branch is an ancestor of the tracker HEAD (an empty one at
 * the tip qualifies); `clean` — no uncommitted or untracked change in it.
 * Read-only git. A worktree either read fails for is left out, so it is
 * never offered.
 *
 * @param {Array<{worktreePath: string, branch: string|null}>} worktrees
 * @param {{cwd?: string}} [opts] - the tracker checkout (default: the current directory)
 * @returns {Promise<Object<string, {merged: boolean, clean: boolean}>>}
 */
async function readWorktreeStatesFromGit(worktrees, { cwd = process.cwd() } = {}) {
  const states = {};
  for (const w of worktrees.filter(isFrameworkWorktree)) {
    let merged;
    try {
      await execFileAsync('git', ['merge-base', '--is-ancestor', w.branch, 'HEAD'], { cwd });
      merged = true;
    } catch (e) {
      // Exit 1 is git's "not an ancestor"; anything else is an unreadable state.
      if (e && e.code === 1) merged = false; else continue;
    }
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: w.worktreePath });
      states[w.worktreePath] = { merged, clean: String(stdout).trim() === '' };
    } catch (_e) { /* unreadable: never offered */ }
  }
  return states;
}

/** Write the pruned run ledger back to `.tmp-concurrent-<tracker>.json` (#3350). */
function writeResumeLedgerToDisk(tracker, ledger) {
  fs.writeFileSync(path.join(process.cwd(), `.tmp-concurrent-${tracker}.json`), JSON.stringify(ledger, null, 2));
}

/**
 * An earlier run's rolling state file (#4068): null when there is none; any
 * other read or parse failure throws, for the caller to report.
 */
function readRunStateFromDisk(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(text);
}

/**
 * The members an earlier rolling state on the same key finished before this
 * rebuild (#4272). A resumed run plans only the members still workable — one
 * already In review is skipped — so the state the preamble writes would
 * start with a smaller `selection` and an empty `passed`, and the end-of-run
 * report, Step 4f sweep and audit (6) would never see the members finished
 * earlier. Returns the fields to merge into the new run's input:
 *   selection — the earlier selection, less any member its review gate
 *               excluded that this run does not plan again;
 *   passed, carried — the earlier `passed` members this run does not plan
 *               again (one workable again is worked, so never counted passed);
 *   merged, batched — those of them the earlier state merged, so no batch is
 *               issued for them again.
 * A selection run carries only from a resume of the same selection: every
 * member it plans now was a member of the earlier one. A different
 * selection on the key carries nothing.
 * @param {{prior: object|null, input: object}} args
 * @returns {object}
 */
function carryFinishedMembers({ prior, input }) {
  if (!prior || typeof prior !== 'object') return {};
  const nums = (v) => (Array.isArray(v) ? v.filter(Number.isInteger) : []);
  const current = Array.isArray(input.selection) ? input.selection : null;
  const priorSelection = nums(prior.selection);
  if (current && !current.every((n) => priorSelection.includes(n))) return {};
  const inRun = new Set([...(input.layers || []).flat(), ...(input.finishOnly || []), ...(input.tail || [])]);
  const out = {};
  if (current) {
    const excluded = new Set(nums(prior.excluded));
    out.selection = priorSelection.filter((n) => inRun.has(n) || !excluded.has(n));
  }
  const carried = nums(prior.passed).filter((n) => !inRun.has(n));
  if (carried.length) {
    const merged = nums(prior.merged).filter((n) => carried.includes(n));
    Object.assign(out, { passed: carried, carried, merged, batched: [...merged] });
  }
  // #4537: an issue added to the earlier run keeps its `added` marker, and one it
  // never finished is still a member: re-added from the earlier state's own layers
  // or tail (`readded`), so the resumed run schedules it and its brief is rewritten.
  const priorAdded = nums(prior.added);
  if (priorAdded.length) {
    const excluded = new Set(nums(prior.excluded));
    const priorLayers = Array.isArray(prior.layers) ? prior.layers.flat() : [];
    const priorTail = nums(prior.tail);
    const keptPassed = new Set(carried);
    const priorMerged = nums(prior.merged);
    const open = priorAdded.filter((n) => !inRun.has(n) && !keptPassed.has(n) && !nums(prior.passed).includes(n) && !excluded.has(n)
      && prior.members && prior.members[n] && (priorLayers.includes(n) || priorTail.includes(n)));
    // Merged back but not yet passed when the run halted: finished on resume, never spawned again.
    const finishing = open.filter((n) => priorMerged.includes(n));
    const readded = open.filter((n) => !priorMerged.includes(n));
    const inTail = readded.filter((n) => priorTail.includes(n));
    const inLayers = readded.filter((n) => !inTail.includes(n));
    const known = new Set([...inRun, ...keptPassed, ...readded, ...finishing]);
    if (inLayers.length) {
      out.layers = [...(input.layers || []), ...inLayers.map((n) => [n])];
      out.dependsOn = { ...(input.dependsOn || {}), ...Object.fromEntries(inLayers.map((n) => [n, nums((prior.dependsOn || {})[n]).filter((d) => known.has(d))])) };
    }
    if (inTail.length) {
      out.tail = [...(input.tail || []), ...inTail];
      out.tailCauses = { ...(input.tailCauses || {}), ...Object.fromEntries(inTail.map((n) => [n, (prior.tailCauses || {})[n] || { cause: 'added', reason: 'added mid-run' }])) };
    }
    if (finishing.length) out.finishOnly = [...(input.finishOnly || []), ...finishing];
    if (readded.length || finishing.length) out.members = { ...(input.members || {}), ...Object.fromEntries([...readded, ...finishing].map((n) => [n, prior.members[n]])) };
    const added = priorAdded.filter((n) => known.has(n));
    if (added.length) out.added = added;
    if (readded.length) out.readded = readded;
    if ((readded.length || finishing.length) && current) out.selection = [...new Set([...(out.selection || current), ...readded, ...finishing])];
  }
  return out;
}

/**
 * The run's project context, resolved once (#3561): the specialist, domains
 * and absolute frameworkPath every member brief carries (#3501), plus the
 * rendered brief lines and the notice the parent reports once for the run —
 * on every run. concurrent-orchestration.js takes it as an input and
 * reads no disk itself.
 *
 * @param {string} [root]
 * @returns {{frameworkPath: string, specialist: object, domains: string[], notice: string|null, lines: string[]}}
 */
function resolveRunBriefContext(root = process.cwd()) {
  const { resolveBriefContext, briefContextLines } = require('./lib/specialist-resolver.js');
  const ctx = resolveBriefContext({ root });
  return { ...ctx, lines: briefContextLines(ctx) };
}

/**
 * The concurrent run the parent executes (#3129): its step sequence, with a
 * worktree spawn request carrying each member's brief, and one task per
 * member naming its layer, or the run-last tail.
 *
 * Each member's brief is written to `.tmp-brief-<N>.md` at the root and the
 * spawn request names that file (#3280), so the envelope never carries the
 * brief. The member's scratch-clear step removes it once the member is
 * merged and In review (#3360); the startup sweep is only the fallback, for a
 * halted or interrupted run. Written on every preamble run, so a resumed run
 * rewrites a file either removed. A failed write inlines every brief and warns.
 *
 * Every run of two or more members is the rolling schedule (#3274, #4528 —
 * `schedule: 'rolling'`; the fixed groups are removed): the steps are
 * nextSteps' first output, and the run state — layers, dependencies, the
 * run-last tail and its causes, cap, members — is written to
 * `.tmp-rolling-<tracker>.json` for the `next-steps` CLI. With `deferStart`
 * (a selection, #3846) nothing starts yet: the one step is `rolling-start`,
 * run after the selection review gate with `--excluded N` for each member it
 * dropped.
 * @param {object} plan - buildPlan result
 * @param {Array<{number: number, title?: string, body?: string}>} active
 * @param {{writeBrief?: function(string, string): void, warnings?: object[], tracker?: number, noReview?: boolean, briefContext?: object, deferStart?: boolean}} [io] -
 *   writeBrief (also writes the rolling state file) injectable for tests; a
 *   failed write is pushed onto `warnings`, and a failed state-file write
 *   returns no `stateFile` (#3867); `noReview` (`--no-review`, #3269) turns every Tier 3 spawn into a review-skip;
 *   `briefContext` (#3570) is the resolveRunBriefContext() result, injectable so a
 *   test never reads the real framework-config.json or specialist file — absent, it is resolved from disk;
 *   `deferStart` (#3846): `rolling-start` is the only step — nothing starts until the selection review gate has run;
 *   `readRunState` (#4068) reads an earlier rolling state file on the same key (null when absent), injectable for tests;
 *   `selection` (#4100): a selection run's members, recorded in the run state so its halt reports resume it with --issues;
 *   `tddChecklist` (#4527): a checklist the caller already read (a batch reads it once) — absent, it is read here
 */
function buildConcurrentRun(plan, active, io = {}) {
  // #4528: the third argument was once the nonstop flag; a caller still passing
  // it would destructure no injected writer and write to the real root.
  if (!io || typeof io !== 'object') throw new TypeError('buildConcurrentRun(plan, active, io): io must be an options object — the nonstop argument was removed (#4528)');
  const { writeBrief = (p, text) => fs.writeFileSync(p, text), readRunState = readRunStateFromDisk, warnings = [], tracker, noReview = false, unreviewed = false, briefContext: injectedBriefContext, deferStart = false, selection = null, tddChecklist: injectedTddChecklist } = io;
  // #4100: a selection run records its members, so every halt it prints
  // resumes it with /work --issues — its ledger is <tracker>-selection.
  const selectionState = Array.isArray(selection) && selection.length ? { selection: [...selection] } : {};
  const members = {};
  const scopeOf = (n) => {
    const info = ((plan && plan.members) || []).find(m => m.number === n);
    return info && Array.isArray(info.scope) ? info.scope : [];
  };
  for (const s of active) {
    // The brief carries the approach and declared scope the issue was reviewed
    // with (#3203); the scope is the plan's own parse of `Files to modify:`.
    members[s.number] = {
      title: s.title,
      acceptanceCriteria: extractAcceptanceCriteria(s.body || '').items.map(i => i.text),
      ...extractBriefSections(s.body || ''),
      declaredScope: scopeOf(s.number)
    };
  }
  const tddChecklist = injectedTddChecklist !== undefined ? injectedTddChecklist : loadTddChecklist();
  // Called through module.exports so a test can observe the default path
  // (#3570); an injected io.briefContext skips it and reads no disk.
  const briefContext = injectedBriefContext || module.exports.resolveRunBriefContext();
  // #3882: the parent resolves the verification mode once per run and every
  // member brief carries it — the brief files and the inline fallback alike.
  const verificationMode = require('./lib/framework-config.js').resolveVerificationModeDetail(process.cwd()).mode;
  let inlineBriefs = false;
  for (const brief of memberBriefs({ plan, members, tddChecklist, root: process.cwd(), briefContext, verificationMode })) {
    try {
      writeBrief(brief.path, brief.text);
    } catch (err) {
      inlineBriefs = true;
      warnings.push({ code: 'BRIEF_WRITE_FAILED', message: `Could not write ${brief.path} (${err && err.message ? err.message : String(err)}); every member brief is inline in its spawn request instead.` });
    }
  }
  const rootDir = process.cwd().replace(/\\/g, '/').replace(/\/+$/, '');
  // The run ledger (#3264): record-spawn creates it on the first spawn; a
  // resumed run reads it to map kept worktrees back to their members.
  const ledgerFile = `${rootDir}/.tmp-concurrent-${tracker}.json`;
  const stateFile = `${rootDir}/.tmp-rolling-${tracker}.json`;
  // #4528: the run-last tail's causes ride in the run state, so each tail
  // member's tail-start step reports why it waited.
  const tailCauses = Object.fromEntries((plan.tail || []).map(t => [t.number, { cause: t.cause, reason: t.reason }]));
  const input = {
    layers: plan.layers || [], dependsOn: plan.dependsOn || {}, maxAgents: plan.maxAgents, agentSource: plan.source, otherSessions: plan.otherSessions === undefined ? null : plan.otherSessions, ...(plan.sizing ? { agentSizing: plan.sizing } : {}), members, tddChecklist,
    root: process.cwd(), inlineBriefs, noReview, tail: (plan.tail || []).map(t => t.number), tailCauses, stateFile, ledgerFile, finishOnly: plan.finishOnly || [], briefContext, verificationMode, ...selectionState,
    // #4532: an issue added to the running run is gated under the run's --unreviewed.
    ...(unreviewed ? { unreviewed: true } : {}),
  };
  // #4068: the write below replaces an earlier run's state file on this
  // key, so the tier1 cleanup it still owed (pendingTier1) is reconciled
  // first — carried forward, or cleared now — never silently dropped.
  let prior = null;
  try {
    prior = readRunState(stateFile);
  } catch (err) {
    warnings.push({ code: 'RUN_STATE_READ_FAILED', message: `Could not read the earlier run state ${stateFile} (${err && err.message ? err.message : String(err)}); any .tmp-gate-<N>-tier1.json it owed cleanup is not cleared by this run — remove it with \`node .claude/scripts/shared/lib/merge-back-gate.js clear-member --issue <N> --tier1-only\`.` });
  }
  // #4272: a resumed run's preamble plans only the members still workable,
  // so the members finished before the rebuild are carried from the earlier
  // state — kept in `selection`, and in `passed` (merged and batched, so no
  // batch is issued for them again) — for the end-of-run report, sweep and audit.
  const { readded = [], ...carry } = carryFinishedMembers({ prior, input });
  Object.assign(input, carry);
  // #4528: a tail member is spawned and reaches passed like any other, so an
  // entry held for it is carried too. #4595: read after the merge above, so a
  // re-added member counts as a holder in this run.
  const owed = carryOwedTier1({ prior, runMembers: [...input.layers.flat(), ...input.tail, ...input.finishOnly], ledgerFile });
  if (Object.keys(owed.carried).length) input.pendingTier1 = owed.carried;
  // #4537: an added member carried from the earlier state needs its brief file again.
  if (readded.length) {
    const tailNums = new Set(input.tail);
    for (const brief of memberBriefs({ plan: { layers: readded.filter((n) => !tailNums.has(n)).map((n) => [n]), tail: readded.filter((n) => tailNums.has(n)).map((n) => ({ number: n })) }, members: input.members, tddChecklist, root: process.cwd(), briefContext, verificationMode })) {
      try {
        writeBrief(brief.path, brief.text);
      } catch (err) {
        input.inlineBriefs = true;
        warnings.push({ code: 'BRIEF_WRITE_FAILED', message: `Could not write ${brief.path} (${err && err.message ? err.message : String(err)}); every member brief is inline in its spawn request instead.` });
      }
    }
  }
  // #3846: a selection's review gate decides before anything starts, so the
  // first next-steps call is the parent's, with --excluded for its drops.
  let first = deferStart ? { start: [], state: input, steps: [] } : nextSteps(input);
  // #4076: the entries cleared now stay in the written state (owedTier1)
  // until the parent's next next-steps call, which runs after their clear
  // steps; a run interrupted before then re-issues them on a re-run.
  const withOwed = (state) => (Object.keys(owed.clearing).length ? { ...state, owedTier1: owed.clearing } : state);
  // #3867: a failed write returns no stateFile, so no step (nor planSelection's gate text) names a file never written.
  // The state written is nextSteps' own output, so the steps are built
  // first; on a failed write they are rebuilt without the file (#3893).
  let written = true;
  try {
    writeBrief(stateFile, JSON.stringify(withOwed(first.state), null, 2));
  } catch (err) {
    written = false;
    const effect = deferStart
      ? 'nothing in this run can start, since the rolling-start step needs it'
      : 'the rolling schedule cannot advance past its first steps';
    warnings.push({ code: 'RUN_STATE_WRITE_FAILED', message: `Could not write ${stateFile} (${err && err.message ? err.message : String(err)}); ${effect} — re-run the preamble.` });
    // nextSteps is pure, so the rebuild matches the first call bar the file.
    if (!deferStart) first = nextSteps({ ...input, stateFile: null });
  }
  first.steps.unshift(...owed.steps);
  if (deferStart) {
    first.steps.push({
      kind: 'rolling-start', step: 'rolling-start', owner: 'parent', scope: 'run',
      instruction: written
        ? `Once the selection review gate has decided (and after any reclaim offer), run \`node .claude/scripts/shared/lib/concurrent-orchestration.js next-steps --state ${stateFile}\`, adding \`--excluded N\` for each member the gate excluded, and execute what it prints; from then on follow the rolling schedule as on an epic or branch tracker.`
        : 'The rolling run state could not be written, so the schedule cannot start: once the selection review gate has decided, re-run the preamble without the members it excluded. Nothing has started yet.',
    });
  }
  const total = input.layers.flat().length + input.tail.length + (input.carried || []).length;
  // #4552: one task per member the run schedules, as `total` counts them — an added
  // member carryFinishedMembers re-added included, with its layer or tail cause.
  const scheduled = { layers: input.layers, tail: input.tail.map((n) => ({ number: n, ...((input.tailCauses || {})[n] || {}) })) };
  return { schedule: 'rolling', start: first.start, steps: first.steps, total, ...(written ? { stateFile } : {}), ledgerFile, templates: { ...MEMBER_TEMPLATES }, tasks: memberTasks({ plan: scheduled, members: input.members }), specialistNotice: briefContext.notice };
}

/**
 * The WorktreeCreate hook as this run sees it (#3224): `options.resolveWorktreeHook`
 * when injected, else the settings layers on disk. Read through module.exports
 * so a test replaces the disk reader once for a whole file.
 * @param {object} [options]
 * @returns {{registered: boolean, layer: string|null, warnings: object[]}}
 */
function resolveRunWorktreeHook(options) {
  const injected = options && options.resolveWorktreeHook;
  return (injected || module.exports.resolveWorktreeHookFromDisk)();
}

/**
 * The refusal a /work run gets when the current branch has no open tracker
 * (#4527): every run merges its issues back onto the tracker branch, so
 * nothing is worked without one — no sequential fallback.
 * @returns {{code: string, message: string}}
 */
function noTrackerRefusal() {
  return {
    code: 'NO_TRACKER',
    message: 'The current branch has no open tracker, and every /work run merges its issues back onto the tracker branch. '
      + '/work stopped before any work. Create a tracked branch with /create-branch, or move to one with /switch-branch, then re-run.'
  };
}

/**
 * The run-level prerequisites every /work run needs before any work (#4527):
 * the WorktreeCreate hook (each issue is worked in a framework worktree) and
 * an open tracker for the branch (each worktree merges back onto it). Under
 * `noAgent` (--no-agent: no Agent tool, inline) the hook is not required.
 * Each missing one is an error naming its remedy; none missing is [].
 * @param {{tracker: number|null, hook: object|null, noAgent?: boolean}} input
 * @returns {Array<{code: string, message: string}>}
 */
function runPrerequisiteErrors({ tracker, hook, noAgent = false }) {
  const errors = [];
  // A session with no Agent tool (--no-agent) works inline and creates no
  // worktree, so only the tracker is required of it.
  if (!noAgent && !(hook && hook.registered)) errors.push(worktreeHookRefusal());
  if (!tracker) errors.push(noTrackerRefusal());
  return errors;
}

/**
 * The concurrency plan and run for a set of members (#3126, shared with a
 * selection run by #3681): worktree-hook check, tracker-tree check, resume
 * (merged members, kept worktrees through the run ledger), buildPlan, then
 * buildConcurrentRun. `runKey` keys every per-run state file —
 * `.tmp-concurrent-<key>.json` and `.tmp-rolling-<key>.json`:
 * the epic or tracker number for a tree, selectionRunKey(tracker) for a
 * selection. Every disk and git read is injectable through `options`.
 *
 * @param {{active: object[], processingOrder: number[], dependencyGraph: object,
 *   runKey: number|string, options: object, warnings: object[],
 *   deferStart?: boolean, selection?: number[]}} input - `deferStart` (#3846): `rolling-start` is the only
 *   step of a rolling run — nothing starts until the selection review gate has run;
 *   `selection` (#4100): a selection run's members, for its halt reports' resume command
 * @returns {Promise<{concurrencyPlan: object, concurrentRun: object}>}
 */
async function planConcurrentRun({ active, processingOrder, dependencyGraph, runKey, options, warnings, deferStart = false, selection = null, hook = null }) {
  // #3224, #4527: a member worktree starts from the tracker's HEAD through the
  // WorktreeCreate hook. The caller resolved it before any work and refused
  // the run without it (runPrerequisiteErrors), so a plan is only ever built
  // with the hook registered — there is no sequential fallback.
  // #3277: the tracker tree is checked before any spawn step. Injectable
  // so tests run no git.
  const dirtyTree = trackerTreeDirtyWarning(await (options.readTrackerStatus || readTrackerStatusFromGit)());
  if (dirtyTree) warnings.push(dirtyTree);
  // #3264: a resumed run's members already merged on the tracker are
  // finished, not re-spawned. Injectable so tests run no git.
  const numbers = active.map((s) => s.number);
  const logs = await (options.readResumeLogs || readResumeLogsFromGit)(numbers);
  const { merged } = classifyResume({ members: numbers, logs });
  const found = await (options.readResumeWorktrees || readResumeWorktreesFromDisk)(runKey);
  // #4100: a tracker-rooted run reads the selection run's ledger on this
  // tracker too — with or without its own — so a worktree a halted
  // selection run kept is matched. Each ledger is pruned on its own and
  // matching uses their union; only this run's own ledger is written back
  // (#4175) — the selection ledger belongs to another run, whose live
  // record-spawn could append an entry between this read and a write-back
  // that would drop it, so its prune applies in memory only.
  const sources = Array.isArray(found.ledgers)
    ? found.ledgers.filter((l) => l && l.ledger)
    : (found.ledger ? [{ key: found.ledgerKey !== undefined && found.ledgerKey !== null ? found.ledgerKey : runKey, ledger: found.ledger }] : []);
  for (const s of sources.filter((l) => String(l.key) !== String(runKey))) {
    warnings.push({ code: 'SELECTION_LEDGER_READ', message: `The selection run's ledger .tmp-concurrent-${s.key}.json was read beside this run's own${sources.some((l) => String(l.key) === String(runKey)) ? '' : ' (none was found)'}: the worktrees it records are matched and held. To resume that selection run itself, run /work --issues "<its members>" with the same flags.` });
  }
  // #3350: drop ledger entries whose worktree is gone and whose member is
  // not active, before matching; a kept worktree's entry always stays.
  const prunedSources = sources.map((s) => ({ key: s.key, ...pruneRunLedger(s.ledger, { worktrees: found.worktrees, active: numbers }) }));
  const dropped = [];
  for (const p of prunedSources.filter((x) => x.dropped.length && String(x.key) === String(runKey))) {
    try {
      (options.writeResumeLedger || writeResumeLedgerToDisk)(p.key, p.ledger);
    } catch (_e) { /* the in-memory prune still applies to this run */ }
    dropped.push(...p.dropped);
  }
  if (dropped.length) {
    warnings.push({ code: 'RUN_LEDGER_PRUNED', dropped, message: `Pruned ${dropped.length} run-ledger ${dropped.length === 1 ? 'entry' : 'entries'} with no worktree and no active member: ${dropped.map((n) => `#${n}`).join(', ')}.` });
  }
  const pruned = { ledger: unionLedgers(prunedSources.map((p) => ({ key: p.key, ledger: p.ledger }))) };
  // #3714: a worktree that holds nothing — its branch on the tracker, its
  // tree clean — is reclaimable, recorded or not: reported apart from the
  // unmatched and kept ones, never held, and offered for teardown first.
  const states = await (options.readWorktreeStates || readWorktreeStatesFromGit)(found.worktrees);
  const { reclaimable } = classifyReclaim({ worktrees: found.worktrees, ledger: pruned.ledger, states });
  const reclaimPaths = new Set(reclaimable.map((w) => normalizeWorktreePath(w.worktreePath)));
  for (const w of reclaimable) {
    warnings.push({ code: 'RECLAIMABLE_WORKTREE', message: `Worktree ${w.worktreePath} (${w.branch}${w.issue ? `, #${w.issue}` : ', not in the run ledger'}) holds nothing: its branch is on the tracker and its tree is clean. It is offered for teardown before any spawn.` });
  }
  const worktreeMatch = matchKeptWorktrees({ worktrees: found.worktrees.filter((w) => !reclaimPaths.has(normalizeWorktreePath(w.worktreePath))), ledger: pruned.ledger, members: numbers.filter((n) => !merged.includes(n)) });
  for (const k of worktreeMatch.kept) {
    warnings.push({ code: 'KEPT_WORKTREE', message: `#${k.issue} has a worktree kept from an earlier run at ${k.worktreePath} (${k.branch}); it is held, not re-spawned, since it may hold fixes. Check it, then merge it with \`node .claude/scripts/shared/lib/merge-back-gate.js merge-back --tracker <tracker branch> --member ${k.issue}:${k.branch}:${k.worktreePath}\`, or tear it down with worktree-teardown.js, and re-run.` });
  }
  for (const u of worktreeMatch.unmatched) {
    warnings.push({ code: 'UNMATCHED_WORKTREE', message: `Worktree ${u.worktreePath} (${u.branch}) is not in ${worktreeMatch.ledgerFound ? 'the run ledger' : 'any run ledger — none was found'}; it may hold a member's work from an earlier run. Inspect it before tearing it down.` });
  }
  const concurrencyPlan = buildPlan({
    resume: { merged, kept: worktreeMatch.kept },
    members: active,
    processingOrder,
    maxAgents: options.maxAgents,
    source: options.maxAgents !== undefined ? (options.maxAgentsSource || 'flag') : 'default',
    // #4535: the other live sessions the count was sized against, for the run report.
    otherSessions: options.maxAgentsOtherSessions,
    sizing: options.maxAgentsSizing,
    dependencies: dependencyGraph
  });
  // #3568: report where member worktrees start and which settings layer
  // registers the hook; #4527: always the tracker tip, since a run without
  // the hook is refused before any plan is built.
  concurrencyPlan.worktreeBase = {
    registered: true,
    layer: (hook && typeof hook.layer === 'string') ? hook.layer : null,
    base: 'tracker tip'
  };
  // #4094: before the first spawn, name each suite whose root-launched runs
  // (the post-merge pass, Step 4f) would collect live member worktrees.
  if ((concurrencyPlan.layers || []).flat().length + (concurrencyPlan.tail || []).length > 0) {
    const resolved = resolveProjectSuites(options);
    if (resolved.error) {
      warnings.push({ code: 'WORKTREE_EXCLUDE_UNCHECKED', message: `The project's suites could not be resolved (${resolved.error}), so no suite was checked for a worktreeExclude before the first spawn.` });
    }
    warnings.push(...worktreeExcludeWarnings(resolved.suites));
  }
  const concurrentRun = buildConcurrentRun(concurrencyPlan, active, {
    ...(options.writeBrief ? { writeBrief: options.writeBrief } : {}),
    ...(options.readRunState ? { readRunState: options.readRunState } : {}),
    ...(options.briefContext ? { briefContext: options.briefContext } : {}),
    ...(options.tddChecklist !== undefined ? { tddChecklist: options.tddChecklist } : {}),
    warnings,
    tracker: runKey,
    noReview: !!options.noReview,
    unreviewed: !!options.unreviewed,
    deferStart,
    selection
  });
  concurrencyPlan.reclaimable = reclaimable;
  // The offer comes before every other step, so no member is spawned first;
  // a selection run puts its review gate ahead of it, still before any spawn.
  const offer = reclaimOfferStep(reclaimable);
  if (offer) concurrentRun.steps.unshift(offer);
  return { concurrencyPlan, concurrentRun };
}

/**
 * The run key of a selection run (#3681): the branch tracker's number plus a
 * suffix, so a selection's ledger and run-state files can never be the
 * tracker-rooted run's (`.tmp-concurrent-<tracker>.json`) on the same branch,
 * and a resumed selection run on that branch finds its own ledger again.
 * @param {number} tracker
 * @returns {string}
 */
function selectionRunKey(tracker) {
  return `${tracker}-selection`;
}

/**
 * A selection's concurrent plan (#3681; every selection since #4527, with or
 * without --concurrent). Two or more workable members — ok, not redirected —
 * are planned exactly as an epic's sub-issues are, merging back onto the
 * current branch's tracker. Redirected and failed members (TREE_IN_BATCH
 * among them) are left out and listed in `excluded`. Fewer than two workable
 * members → no plan: each keeps its own one-request implementation, and
 * nothing is warned (#4526). The tracker and the
 * WorktreeCreate hook were checked by runBatch before any work (#4527), so no
 * plan is ever skipped for want of them. A `**Depends on:**` cycle among
 * members fails the selection.
 * A planned selection runs the rolling schedule, as on an epic or branch
 * tracker (#3846, #4528): its start waits for the selection review gate, so
 * the gate's exclusions reach the first `next-steps` call as `--excluded N`.
 *
 * @param {object[]} results - runSingleIssueWithShared results, in selection order
 * @param {number|null} tracker
 * @param {object} options
 * @param {object[]} warnings - pushed onto
 * @param {object|null} [hook] - the resolved WorktreeCreate hook, reported in worktreeBase
 * @returns {Promise<{concurrencyPlan?: object, concurrentRun?: object, error?: object}>}
 */
async function planSelection(results, tracker, options, warnings, hook = null) {
  const workable = results.filter((r) => r.ok && !(r.context && r.context.redirect));
  if (workable.length < 2) return {};
  const excluded = results.filter((r) => !workable.includes(r)).map((r) => (r.ok
    ? { number: r.issueNum, reason: 'redirect', detail: r.context.redirect }
    : { number: r.issueNum, reason: (r.errors[0] && r.errors[0].code) || 'FAILED', detail: (r.errors[0] && r.errors[0].message) || '' }));
  const active = workable.map((r) => ({
    number: r.issueNum,
    title: r.context.issue.title,
    body: r.context.issue.body,
    labels: r.context.issue.labels
  }));
  // The selection order is the declared order; **Depends on:** moves a
  // member after what it depends on, exactly as for a tree (#3128). A
  // dependency outside the selection is a non-member entry: unreadable to
  // this run, never treated as satisfied, so the member falls to the tail.
  const declaredOrder = active.map((a) => a.number);
  const dependencies = orderByDependencies(active, [], declaredOrder);
  if (!dependencies.ok) {
    return { error: { code: 'DEPENDENCY_CYCLE', message: dependencies.graph.message, cycle: dependencies.graph.cycle } };
  }
  for (const message of dependencies.graph.warnings) warnings.push({ code: 'DEPENDS_ON_INVALID', message });
  const dependencyGraph = { edges: dependencies.graph.edges, blockedBy: dependencies.graph.blockedBy, invalid: dependencies.graph.invalid };
  const planned = await planConcurrentRun({
    active, processingOrder: dependencies.order, dependencyGraph,
    runKey: selectionRunKey(tracker), options, warnings, deferStart: true, selection: dependencies.order, hook
  });
  planned.concurrencyPlan.excluded = excluded;
  planned.concurrencyPlan.tracker = tracker;
  // The selection review gate runs over the whole selection before any member
  // agent spawns (#2750, #3681): first in the run, so a member it excludes is
  // passed to rolling-start as --excluded before a worktree exists for it. Its other outcomes end the
  // run (#3846): resolve-now and stop STOP — nothing has started, so nothing is
  // kept.
  const run = planned.concurrentRun;
  const excludeNote = !run.stateFile
    ? ' The run state could not be written, so an excluded member cannot be recorded: re-run the preamble without it.'
    : ' Record each member it excludes and pass it to the rolling-start step as `--excluded <N>`; nothing has started yet.';
  run.steps.unshift({
    kind: 'selection-review-gate', step: '2b-ii', owner: 'parent', scope: 'run',
    members: [...dependencies.order],
    instruction: `Before any member is spawned, run Step 2b-ii's selection review gate (branch-review-gate.js) over every member: ${dependencies.order.map((n) => `#${n}`).join(', ')}. Review the unreviewed first, then raise one question for those with unresolved findings.${excludeNote}`,
  });
  return planned;
}

/**
 * Build autoTask for epic issues
 * @param {Array<{ number: number, title: string }>} activeSubIssues
 * @param {number[]} processingOrder
 * @returns {{ source: string, items: Array<{ number: number, title: string }> }}
 */
function buildEpicAutoTask(activeSubIssues, processingOrder) {
  const ordered = processingOrder
    .map(num => activeSubIssues.find(s => s.number === num))
    .filter(Boolean);
  return {
    source: 'sub_issues',
    items: ordered
  };
}

// ─── Status Transitions ───

/**
 * Normalize a board status string for comparison.
 * Board values arrive in mixed spellings ('In progress' from `gh pmu view`,
 * 'in_progress' from CLI flags), so compare on a punctuation-free lowercase form.
 * @param {string|null|undefined} status
 * @returns {string} normalized status, or '' when absent
 */
function normalizeStatus(status) {
  if (!status || typeof status !== 'string') return '';
  return status.toLowerCase().replace(/[^a-z]/g, '');
}

/**
 * Ensure an issue is in in_progress status.
 *
 * `moved` reports whether this call caused a STATE CHANGE — not whether the
 * command exited 0 (#2483). Before that fix `moved` was unconditionally true on
 * success, so an issue already in_progress (every branch tracker, which
 * `gh pmu branch start` creates in that state) produced a no-op that the
 * envelope reported as a successful transition. That false signal is why
 * /work's missing sub-issue transitions went unnoticed.
 *
 * `priorStatus` is supplied by the caller from data already fetched by
 * gatherAllData (`--json=...,status`), so determining this costs no extra
 * round trip. The move is still issued when already in_progress — this
 * ensures the target state rather than skipping — we simply stop claiming
 * to have changed something that did not change.
 *
 * @param {number} issueNum
 * @param {string} [priorStatus] Board status before this call
 * @returns {Promise<{ moved: boolean, alreadyInProgress: boolean, error?: { code: string, message: string } }>}
 */
async function moveToInProgress(issueNum, priorStatus) {
  const alreadyInProgress = normalizeStatus(priorStatus) === 'inprogress';
  try {
    await execFileAsync('gh', ['pmu', 'move', String(issueNum), '--status', 'in_progress'], EXEC_OPTS);
    return { moved: !alreadyInProgress, alreadyInProgress };
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    return {
      moved: false,
      alreadyInProgress,
      error: { code: 'MOVE_FAILED', message: `Failed to move #${issueNum} to in_progress: ${msg}` }
    };
  }
}

/**
 * Parse PRD tracker reference from issue body
 * @param {string|null|undefined} body
 * @returns {number|null} PRD tracker issue number or null
 */
function parsePrdTracker(body) {
  if (!body) return null;
  const match = body.match(/\*\*PRD Tracker:\*\*\s*#(\d+)/);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Move PRD tracker to in_progress if in backlog or ready
 * @param {number} trackerNum
 * @returns {Promise<{ moved: boolean, warning?: { code: string, message: string } }>}
 */
async function movePrdTracker(trackerNum) {
  // Check current status
  const statusResult = await execJSON(
    'gh', ['pmu', 'view', String(trackerNum), '--json=status'],
    'PRD_TRACKER_ERROR',
    `Failed to check PRD tracker #${trackerNum}`
  );
  if (statusResult.error) {
    return { moved: false, warning: statusResult.error };
  }

  const status = (statusResult.data.status || '').toLowerCase();
  const moveStatuses = ['backlog', 'ready'];

  if (!moveStatuses.includes(status)) {
    // Already in_progress, in_review, or done — skip silently
    return { moved: false };
  }

  try {
    await execFileAsync('gh', ['pmu', 'move', String(trackerNum), '--status', 'in_progress'], EXEC_OPTS);
    return { moved: true };
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    return {
      moved: false,
      warning: { code: 'PRD_TRACKER_MOVE_FAILED', message: `Failed to move PRD tracker #${trackerNum}: ${msg}` }
    };
  }
}

// ─── Branch Tracker ───

/**
 * Resolve the branch tracker for the current branch
 * @returns {Promise<number|null>} Tracker issue number or null
 */
async function resolveTracker() {
  const output = await execSafe('gh pmu branch current');
  if (!output) return null;
  const match = output.match(/Tracker:\s*#(\d+)/);
  return match ? parseInt(match[1], 10) : null;
}

// ─── Framework Config ───

/**
 * Read framework-config.json
 * @returns {{ framework: string|null, frameworkPath: string|null }}
 */
function readFrameworkConfig() {
  try {
    // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
    if (!fs.existsSync('framework-config.json')) {
      return { framework: null, frameworkPath: null };
    }
    const raw = fs.readFileSync('framework-config.json', 'utf-8');
    const config = JSON.parse(raw);
    return {
      framework: config.processFramework || null,
      frameworkPath: config.frameworkPath || null
    };
  } catch (e) {
    // #3266: a corrupt config left frameworkPath null with no word, so Step 2
    // loaded nothing and nobody was told why. Same nulls, now with a warning.
    return {
      framework: null,
      frameworkPath: null,
      warning: {
        code: 'FRAMEWORK_CONFIG_UNREADABLE',
        message: `framework-config.json could not be parsed (${e && e.message ? e.message : e}); framework and frameworkPath are unset for this run.`
      }
    };
  }
}

// ─── Assignment Support (--assign flag) ───

/**
 * Get the current git branch name
 * @returns {Promise<string|null>} Branch name or null on failure
 */
async function getCurrentBranch() {
  const output = await execSafe('git branch --show-current');
  return output ? output.trim() : null;
}

/**
 * Check whether an issue can be assigned to the target branch.
 * Returns assignable: true if the issue is unassigned or already on the target branch.
 * Returns assignable: false with error if assigned to a different branch or blocked by workstream.
 * @param {number} issueNum
 * @param {string} targetBranch - Branch to assign to
 * @param {object|null} [workstreams] - Parsed .workstreams.json (optional)
 * @returns {Promise<{ assignable: boolean, alreadyAssigned?: boolean, error?: { code: string, message: string } }>}
 */
/**
 * Parsed `.workstreams.json` for the WORKSTREAM_CONFLICT check. Shared by the
 * single and batch paths (#3260): the batch path called checkAssignability
 * without it, so the check never ran. An absent file is `{ workstreams: null }`
 * with no warning; a file that cannot be read or parsed is
 * `{ workstreams: null, warning }`, so the skipped check is reported, never
 * silent (#4379).
 * @returns {{ workstreams: object|null, warning?: { code: string, message: string } }}
 */
function loadWorkstreams() {
  const wsPath = path.join(process.cwd(), '.workstreams.json');
  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail and is warned (#4366 triage)
  if (!fs.existsSync(wsPath)) return { workstreams: null };
  try {
    return { workstreams: JSON.parse(fs.readFileSync(wsPath, 'utf-8')) };
  } catch (err) {
    return {
      workstreams: null,
      warning: {
        code: 'WORKSTREAMS_UNREADABLE',
        message: `Could not read .workstreams.json (${err && err.message ? err.message : String(err)}); the WORKSTREAM_CONFLICT check was skipped, so --assign did not check the issue against the branch /plan-workstreams allocated it to.`
      }
    };
  }
}

async function checkAssignability(issueNum, targetBranch, workstreams) {
  // Check current branch assignment
  const branchResult = await gatherBranchData(issueNum);
  if (branchResult.error && branchResult.error.code === 'NO_BRANCH') {
    // Unassigned — check workstream conflicts before allowing
    if (workstreams && workstreams.streams) {
      for (const stream of workstreams.streams) {
        if (stream.status !== 'active') continue;
        if ((stream.epics || []).includes(issueNum) && stream.branch !== targetBranch) {
          return {
            assignable: false,
            error: {
              code: 'WORKSTREAM_CONFLICT',
              message: `Issue #${issueNum} is allocated to branch "${stream.branch}" by /plan-workstreams. Use /assign-branch directly to override.`
            }
          };
        }
      }
    }
    return { assignable: true };
  }
  if (branchResult.error) {
    return { assignable: false, error: branchResult.error };
  }

  // Issue has a branch — check if it matches
  if (branchResult.branch.branch === targetBranch) {
    return { assignable: true, alreadyAssigned: true };
  }

  return {
    assignable: false,
    error: {
      code: 'ALREADY_ASSIGNED',
      message: `Issue #${issueNum} is already assigned to branch "${branchResult.branch.branch}". Cannot reassign with --assign.`
    }
  };
}

/**
 * Perform assignment of an issue to the current branch via assign-branch.js.
 * The branch checkAssignability validated is passed as --branch (#3160): left
 * implicit, assign-branch.js resolved its own, and with 2+ trackers printed
 * help and exited 0 — read here as success. A rejected branch now exits 1, and
 * its stderr (naming the open branches) is the ASSIGN_FAILED message.
 * @param {number} issueNum
 * @param {string} [branch] - The checked-out branch; omitted only by legacy callers
 * @returns {Promise<{ assigned: boolean, error?: { code: string, message: string } }>}
 */
/**
 * The LINK_OUTCOME line assign-branch.js prints under --link-json (#3405).
 * @param {string} stdout
 * @returns {object|null} null when no parseable line is present
 */
function parseLinkOutcome(stdout) {
  const line = String(stdout || '').split(/\r?\n/).reverse().find(l => l.startsWith('LINK_OUTCOME '));
  if (!line) return null;
  try { return JSON.parse(line.slice('LINK_OUTCOME '.length)); } catch (_e) { return null; }
}

/**
 * A TRACKER_LINK_FAILED warning when the Branch field was set but the issue is
 * not a tracker sub-issue (#3405) — `/work <tracker>` enumerates sub-issues,
 * so without this the issue silently drops out of tracker runs. `assigned`
 * stays true: the Branch field assignment itself succeeded.
 * @param {number} issueNum
 * @param {object|null} outcome - parseLinkOutcome() result
 * @returns {{code: string, message: string}|null}
 */
function trackerLinkWarning(issueNum, outcome) {
  if (!outcome) return null;
  const num = Number(issueNum);
  const tracker = outcome.tracker ? `#${outcome.tracker}` : 'the branch tracker';
  let reason = null;
  if ((outcome.limit || []).map(Number).includes(num)) {
    reason = `the tracker is at GitHub's ${outcome.limitSize || 100} sub-issue limit`;
  } else if ((outcome.failed || []).map(Number).includes(num)) {
    reason = (outcome.reasons && outcome.reasons[num]) || 'no reason reported';
  }
  if (!reason) return null;
  return {
    code: 'TRACKER_LINK_FAILED',
    message: `#${num} was assigned to the branch but not linked to tracker ${tracker} as a sub-issue: ${reason}. ` +
      `/work ${tracker.replace(/^the branch tracker$/, '<tracker>')} will not process it.`,
  };
}

async function performAssignment(issueNum, branch) {
  const scriptPath = path.join(__dirname, 'assign-branch.js');
  const args = [scriptPath, `#${issueNum}`];
  if (branch) args.push('--branch', branch);
  args.push('--link-json');
  try {
    const { stdout } = await execFileAsync('node', args, EXEC_OPTS);
    const warning = trackerLinkWarning(issueNum, parseLinkOutcome(stdout));
    return warning ? { assigned: true, warning } : { assigned: true };
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    return {
      assigned: false,
      error: { code: 'ASSIGN_FAILED', message: `Failed to assign #${issueNum} to current branch: ${msg}` }
    };
  }
}

// ─── Envelope Builders ───

/**
 * Build a success envelope
 * @param {object} context
 * @param {object} gates
 * @param {object} autoTask
 * @param {Array} warnings
 * @returns {object}
 */
function buildSuccessEnvelope(context, gates, autoTask, warnings) {
  return {
    ok: true,
    version: SCHEMA_VERSION,
    context: context || {},
    gates: gates || {},
    autoTask: autoTask || {},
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
    autoTask: {},
    errors,
    warnings: [],
    roundTrips: 0
  };
}

/**
 * The line a run prints after Step 1, before any issue is worked (#4654): the
 * same `Agents:` line its closing reports print, composed by agentCountLine
 * from the concurrent plan the run state is written from, or taken from the
 * implementation a run with no plan reports at Step 6. null when the run
 * works nothing (redirect, nothing to work, refused).
 *
 * @param {object} envelope - a single-issue or batch preamble envelope
 * @returns {string|null}
 */
function openingLineOf(envelope) {
  if (!envelope.ok) return null;
  const contexts = envelope.results ? envelope.results.filter((r) => r.ok).map((r) => r.context) : [envelope.context];
  const plan = envelope.concurrencyPlan || (envelope.context && envelope.context.concurrencyPlan);
  if (plan) return agentCountLine({ maxAgents: plan.maxAgents, source: plan.source, otherSessions: plan.otherSessions, sizing: plan.sizing });
  const implementations = contexts.map((c) => c.implementation).filter(Boolean);
  // With no Agent tool no agent runs, so the run says that and names no count.
  const inline = implementations.find((i) => i.path === 'inline');
  if (inline) return inline.notice;
  const spawning = implementations.find((i) => i.requests && i.requests.length > 0);
  return (spawning && spawning.agentCount) || null;
}

/** Put openingLineOf's line on the envelope as `announce`; mutates and returns it. */
function withOpeningLine(envelope) {
  const line = openingLineOf(envelope);
  if (line) envelope.announce = line;
  return envelope;
}

// ─── Single Issue Flow ───

/**
 * Run the preamble for a single issue.
 * Uses consolidated API calls and parallelized I/O for performance.
 * @param {number} issueNum
 * @param {object} [options] - Optional flags
 * @param {boolean} [options.assign] - If true, assign issue to current branch before proceeding
 * @returns {Promise<object>} JSON envelope
 */
async function runSingleIssue(issueNum, options) {
  const warnings = [];
  // Parse-time warnings (#4526 REMOVED_FLAG) travel with the envelope, so a
  // flag that had no effect is reported where the run reads its context.
  if (options && Array.isArray(options.parseWarnings)) warnings.push(...options.parseWarnings);
  let roundTrips = 0;
  const assignRequested = options && options.assign;
  let assignGate = false;

  // 1. Assignment flow (if --assign requested)
  if (assignRequested) {
    // Need issue data first to check if it exists, then check assignability
    roundTrips++;
    const issueCheck = await gatherIssueOnly(issueNum);
    if (issueCheck.error) {
      return buildErrorEnvelope([issueCheck.error]);
    }

    // Branch trackers are not assignable (#2403) — reject before any mutation.
    if (isBranchTracker(issueCheck.issue)) {
      return buildErrorEnvelope([{
        code: 'BRANCH_TRACKER_NOT_ASSIGNABLE',
        message: `Issue #${issueNum} is a branch tracker and cannot be assigned. Target the sub-issues on the branch instead.`
      }]);
    }

    roundTrips++;
    const currentBranch = await getCurrentBranch();
    if (!currentBranch) {
      return buildErrorEnvelope([{ code: 'NO_CURRENT_BRANCH', message: 'Could not determine current git branch.' }]);
    }

    const ws = loadWorkstreams();
    if (ws.warning) warnings.push(ws.warning);
    const assignCheck = await checkAssignability(issueNum, currentBranch, ws.workstreams);
    if (!assignCheck.assignable) {
      return buildErrorEnvelope([assignCheck.error]);
    }

    if (!assignCheck.alreadyAssigned) {
      // #4527: a run refused for a missing WorktreeCreate hook or no open
      // tracker changes nothing, so both are checked before the assignment
      // mutates the issue — as runBatch checks before any member is touched.
      roundTrips++;
      const preHook = resolveRunWorktreeHook(options);
      const preErrors = runPrerequisiteErrors({ tracker: await resolveTracker(), hook: preHook, noAgent: !!(options && options.noAgent) });
      if (preErrors.length > 0) {
        const envelope = buildErrorEnvelope(preErrors);
        envelope.warnings = [...warnings, ...((preHook && Array.isArray(preHook.warnings)) ? preHook.warnings : [])];
        return envelope;
      }
      roundTrips++;
      const assignResult = await performAssignment(issueNum, currentBranch);
      if (!assignResult.assigned) {
        return buildErrorEnvelope([assignResult.error]);
      }
      if (assignResult.warning) warnings.push(assignResult.warning);
      assignGate = true;
    }
  }

  // #3273: once --assign has moved the issue, every later error envelope says
  // so — buildErrorEnvelope alone reported gates:{} and hid the mutation.
  // The warnings the assignment raised (#4379) travel with it.
  const failAfterAssign = (errors) => {
    const envelope = buildErrorEnvelope(errors);
    if (assignGate) {
      envelope.gates = { assigned: true };
      envelope.warnings = warnings;
    }
    return envelope;
  };

  // 2. Parallel: gather all data (single consolidated call) + resolve tracker
  //    These are independent — tracker resolution only needs the current branch.
  const [dataResult, tracker] = await Promise.all([
    gatherAllData(issueNum),
    resolveTracker()
  ]);
  roundTrips++; // gatherAllData = 1 consolidated call
  roundTrips++; // resolveTracker

  if (dataResult.error) {
    return failAfterAssign([dataResult.error]);
  }

  // 3. Detect type + read framework config (both sync, no I/O)
  const type = detectIssueType(dataResult.issue);
  const frameworkConfig = readFrameworkConfig();
  if (frameworkConfig.warning) warnings.push(frameworkConfig.warning);

  // 4. Type-specific data gathering.
  //
  // This runs BEFORE the status transition below (#2622). The ordering
  // derivation every tree run reports (#4529) consumes sub-issue bodies, and no
  // run STOPs between sub-issues where a human would otherwise catch a wrong
  // order — so the proposal has to exist before the run starts mutating
  // state, not after.
  //
  // Two consequences of the reorder, both deliberate:
  //   - a failure to load sub-issues returns SUB_ISSUE_LOAD_FAILED before the
  //     tracker is moved to in_progress, rather than leaving it moved with
  //     nothing derived (true since #3265; it was a warning before);
  //   - `moveToInProgress` still reads `dataResult.branch.status` captured in
  //     step 2, so the reorder cannot stale the prior-status comparison that
  //     makes `movedToInProgress` report a real transition (#2483).
  let autoTask;
  const context = {
    issue: dataResult.issue,
    branch: dataResult.branch,
    type,
    tracker,
    framework: frameworkConfig.framework,
    frameworkPath: frameworkConfig.frameworkPath,
    // #4493: Steps 2 and 2a act on these rather than resolving them.
    ...resolveStepResources(frameworkConfig),
    ...(options && options.wait ? { wait: true } : {}),
    ...(options && options.noReview ? { noReview: true } : {}),
    ...(options && options.unreviewed ? { unreviewed: true } : {})
  };

  // 4a. Redirect types return BEFORE any work is loaded or any status moved
  //     (#2784). An approval issue's gates are not acceptance criteria — they
  //     are a checklist `/review-test-plan` Step 5a computes and confirms — so
  //     loading them as `autoTask` items is what produced six unmarked
  //     unchecked ACs at Step 4b.
  //
  //     Placement is the contract. This sits above the type-specific loading
  //     and above step 5's `moveToInProgress`, so a redirected issue is left
  //     exactly as found: the command that owns the work owns the transition,
  //     the same reason `/review-issue`'s redirect happens before its own
  //     side effects.
  const redirect = detectRedirect(dataResult.issue);
  if (redirect) {
    context.redirect = redirect.command;
    context.redirectLabel = redirect.label;
    const envelope = buildSuccessEnvelope(
      context,
      { assigned: assignGate, movedToInProgress: false, alreadyInProgress: false, prdTrackerMoved: false },
      { items: [] },
      warnings
    );
    envelope.roundTrips = roundTrips;
    return envelope;
  }

  // 4b. #3265: an issue already In review or Done is finished work. Moving it
  //     back to in_progress silently reopened it; now /work refuses, naming
  //     the status, unless --reopen asks for exactly that.
  const priorStatus = dataResult.branch && dataResult.branch.status;
  const priorNorm = normalizeStatus(priorStatus);
  const finished = priorNorm === 'inreview' || priorNorm === 'done';
  if (finished && !(options && options.reopen)) {
    return failAfterAssign([finishedWorkError(issueNum, priorStatus, priorNorm)]);
  }

  // 4c. #4527: every run works its issues in framework worktrees merged back
  //     onto the branch's tracker, so a missing WorktreeCreate hook or no open
  //     tracker stops the run here — before any sub-issue load, plan or status
  //     move. Injectable so tests read no disk.
  const hook = resolveRunWorktreeHook(options);
  if (hook && Array.isArray(hook.warnings)) warnings.push(...hook.warnings);
  const noAgent = !!(options && options.noAgent);
  const prerequisites = runPrerequisiteErrors({ tracker, hook, noAgent });
  if (prerequisites.length > 0) {
    const envelope = failAfterAssign(prerequisites);
    envelope.warnings = warnings;
    return envelope;
  }

  // The tree's active members, held for the #3259 start-move decision below.
  let treeActive = [];
  let treeSkipped = [];
  if (type === 'epic' || type === 'branch') {
    // Epic/Branch flow: load sub-issues, check statuses (parallelized), determine order
    roundTrips++;
    const subResult = await loadSubIssues(issueNum);
    if (subResult.error) {
      return failAfterAssign([subResult.error]);
    }
    context.subIssues = subResult.subIssues;

    const subNums = subResult.subIssues.map(s => s.number);

    // Branch tracker with no sub-issues: provide guidance
    if (type === 'branch' && subNums.length === 0) {
      warnings.push({
        code: 'NO_SUB_ISSUES',
        message: 'Branch tracker has no sub-issues. Use /assign-branch #N to assign issues to this branch.'
      });
    }

    // Parallelized but still counted; CLOSED children cost no call (#2970).
    roundTrips += subResult.subIssues.filter(s => s.state !== 'CLOSED').length;
    const statusResult = await checkSubIssueStatuses(subResult.subIssues);
    context.skipped = statusResult.skipped;
    treeActive = statusResult.active;
    treeSkipped = statusResult.skipped;
    // #3265: a child whose status could not be read is reported, never worked;
    // the run goes on with the rest.
    if (statusResult.unreadable.length > 0) {
      const named = statusResult.unreadable.map((u) => `#${u.number} (${u.reason})`).join('; ');
      warnings.push({
        code: 'SUB_ISSUE_STATUS_UNREADABLE',
        message: `Board status could not be read for ${named}; ${statusResult.unreadable.length === 1 ? 'it is' : 'they are'} not worked by this run. Re-run once gh pmu view succeeds.`
      });
      context.unreadable = statusResult.unreadable.map((u) => u.number);
      // The processing loop skips what context.skipped names. Dependency
      // ordering still reads statusResult.skipped, so an unreadable member is
      // never mistaken for a satisfied dependency.
      context.skipped = [
        ...context.skipped,
        ...statusResult.unreadable.map((u) => ({ number: u.number, status: null, reason: 'status-unreadable' }))
      ];
    }

    // Surface the bodies fetched above on context.subIssues (#2622, AC1).
    // context.subIssues stays the FULL list — active plus skipped — because two
    // callers count it; only the active entries gain body/labels, which is
    // exactly the set the ordering pass consumes.
    const enrichedByNumber = new Map(statusResult.active.map(s => [s.number, s]));
    context.subIssues = subResult.subIssues.map(s => enrichedByNumber.get(s.number) || s);

    // #4529: Step 1b's epic complexity assessment runs on every epic, flag or
    // not, over every sub-issue title, as epic-complexity.js's CLI does — no
    // second `gh pmu sub list` call. A functional epic sets strictTDD.
    if (type === 'epic') context.complexity = classifyEpic(subResult.subIssues);

    // Epics and branch trackers both read **Processing Order:** from their own body,
    // falling back to ascending numeric order when the section is absent (#2544).
    const orderDetail = parseProcessingOrderDetail(dataResult.issue.body, subNums);
    const declaredOrder = orderDetail.order;
    // #3270: an entry the parser set aside is reported, never replaced silently.
    for (const message of orderDetail.warnings) warnings.push({ code: 'PROCESSING_ORDER_PARTIAL', message });

    // #3128: the order actually worked is a topological sort of the
    // **Depends on:** graph, the declared order breaking ties. A cycle has no
    // valid order, so it halts HERE — above the plan, above the status move —
    // and nothing has been created or moved when the run stops.
    const dependencies = orderByDependencies(statusResult.active, statusResult.skipped, declaredOrder);
    if (!dependencies.ok) {
      return failAfterAssign([{
        code: 'DEPENDENCY_CYCLE',
        message: dependencies.graph.message,
        cycle: dependencies.graph.cycle
      }]);
    }
    const processingOrder = dependencies.order;
    context.processingOrder = processingOrder;
    // #3270: what a run — or a resume after compaction — works next, in the
    // dependency order. context.subIssues keeps `gh pmu sub list` order, so
    // resuming from it could start a child before its **Depends on:** sibling.
    const skippedSet = new Set((context.skipped || []).map((s) => s.number));
    context.resumeOrder = processingOrder.filter((n) => !skippedSet.has(n));

    // #3270: a halt after an in_review move leaves an `unswept` marker on the
    // tracker; a resumed run must sweep those members' changes too. Every
    // run leaves and reads it (#4536).
    roundTrips++;
    const trackerComments = await execJSON(
      'gh', ['issue', 'view', String(issueNum), '--json=comments'],
      'TRACKER_COMMENTS_FAILED',
      `Failed to read comments on #${issueNum}`
    );
    if (trackerComments.error) {
      warnings.push({ code: 'UNSWEPT_UNKNOWN', message: `${trackerComments.error.message}; an earlier halt's not-swept members cannot be recovered this run.` });
    } else {
      const unswept = parseLatestUnswept(trackerComments.data && trackerComments.data.comments);
      if (unswept.length > 0) context.unswept = unswept;
    }
    context.declaredOrder = declaredOrder;
    context.dependencyGraph = {
      edges: dependencies.graph.edges,
      blockedBy: dependencies.graph.blockedBy,
      invalid: dependencies.graph.invalid
    };
    for (const message of dependencies.graph.warnings) {
      warnings.push({ code: 'DEPENDS_ON_INVALID', message });
    }

    // A dependency on a skipped qa-required member cannot be met by this run
    // (#3128, Corner Case 1): the QA issue is a gate on the parent, never
    // worked in the loop. It is reported and the run goes on; a concurrency
    // plan sends the dependent to the tail.
    const blockedBy = Object.entries(dependencies.graph.blockedBy);
    if (blockedBy.length > 0) {
      warnings.push({
        code: 'DEPENDS_ON_QA_REQUIRED',
        message: 'Depends on a skipped qa-required member this run never works: '
          + blockedBy.map(([n, qa]) => `#${n} → ${qa.map(q => `#${q}`).join(', ')}`).join('; ')
          + '. Close the QA issue (/qa #N) or remove the dependency.'
      });
    }

    autoTask = buildEpicAutoTask(statusResult.active, processingOrder);

    // Derive a proposed order from sub-issue CONTENT (#2622, AC6). Every epic
    // and branch tracker run derives it, flag or not (#4529): no run STOPs
    // between sub-issues any more, so the up-front report is the one place a
    // human sees the order before the members start.
    //
    // `proposedOrder` sits ALONGSIDE `processingOrder`, never replacing it. The
    // caller reports the difference and persists only on acceptance; silently
    // swapping the order here would be exactly the unattended reorder this
    // issue rules out, and the derivation's measured miss rate is why.
    {
      const derived = deriveProposedOrder(statusResult.active, processingOrder);
      // #3128: the heuristic only breaks ties the graph leaves open. Re-sorting
      // its ranking topologically means a proposal can never place a member
      // before what it declares it depends on — the wrong order this report
      // once offered when a scope heuristic misread "created in #N".
      const constrained = orderByDependencies(statusResult.active, statusResult.skipped, derived.order);
      const proposed = constrained.ok ? constrained.order : derived.order;
      const current = processingOrder.filter(n => proposed.includes(n));
      context.proposedOrder = proposed;
      context.orderDiffers = proposed.length !== current.length || proposed.some((n, i) => n !== current[i]);
      context.orderRationale = derived.rationale;
      if (derived.warning) warnings.push(derived.warning);
    }

    // Concurrency plan (#3126). #4527: every tree with two or more active
    // members runs through it, --concurrent or not, and — like the ordering
    // derivation — it is computed BEFORE the status move below, so a plan the
    // rule may still reject never follows a transition. Members are the
    // ACTIVE set: skipped sub-issues are not worked, so they are not grouped.
    // --no-agent (#4527): no worktrees and no agents, so no plan — the
    // members are worked inline, one at a time, in context.resumeOrder.
    if (statusResult.active.length >= 2 && !noAgent) {
      const planned = await planConcurrentRun({
        active: statusResult.active,
        processingOrder,
        dependencyGraph: context.dependencyGraph,
        runKey: issueNum,
        options: options || {},
        warnings,
        hook
      });
      context.concurrencyPlan = planned.concurrencyPlan;
      context.concurrentRun = planned.concurrentRun;
    }
    // #4529: every remaining member finished or qa-required — nothing to
    // work. No worktree, no spawn: the roster says why each was skipped, an
    // epic's own criteria are still evaluated, and the run STOPs. Only a tree
    // with sub-issues, every one of them read: an unreadable member was never
    // shown finished, and a tree with none has no roster — the existing
    // SUB_ISSUE_STATUS_UNREADABLE / NO_SUB_ISSUES handling decides those.
    if (statusResult.active.length === 0 && subResult.subIssues.length > 0 && statusResult.unreadable.length === 0) {
      context.nothingToWork = buildNothingToWork({
        type, issue: issueNum, subIssues: subResult.subIssues, skipped: context.skipped, body: dataResult.issue.body,
      });
    }
    // #3882: without a concurrent plan — a one-member tree — the member is
    // implemented by one spawned idpf-implementer.
    if (!context.concurrencyPlan && !context.nothingToWork) {
      context.implementation = planImplementation(options, { type, issue: issueNum, issues: statusResult.active, order: context.resumeOrder, warnings });
    }

    // Branch tracker with all sub-issues complete: suggest next step. An
    // unreadable member was never shown complete.
    if (type === 'branch' && subNums.length > 0 && statusResult.active.length === 0 && statusResult.unreadable.length === 0) {
      warnings.push({
        code: 'ALL_SUB_ISSUES_COMPLETE',
        message: 'All sub-issues are complete. Consider running /merge-branch or /prepare-release.'
      });
    }
  } else {
    // Standard flow: parse acceptance criteria
    autoTask = parseAcceptanceCriteria(dataResult.issue.body);
    // #2614: report which empty case this is, before Step 3 begins.
    const acWarning = buildAcSectionWarning(autoTask, issueNum);
    if (acWarning) warnings.push(acWarning);
    // #3882: a single issue is implemented by a spawned idpf-implementer.
    context.implementation = planImplementation(options, { issue: issueNum, issues: [dataResult.issue], warnings });
  }

  // 5a. #3259: when the review gate will stop, nothing moves. Accepting the
  //     gate's offer then leaves the issue, its PRD tracker and the tree's
  //     root exactly as found; a decline is moved by the Step 3 Pre-Work
  //     Status Gate, which also moves `moveDeferred.prdTracker` when set.
  const prdTrackerNum = parsePrdTracker(dataResult.issue.body);
  // #3632: comments are read for a `pending` issue (readGateComments) — for the
  // issue and, where the tree gate runs, each active member.
  // #4529: the tree gate classifies every epic and branch tracker, flag or not.
  const classifiesHere = !(options && options.unreviewed)
    && (type === 'standard' || type === 'epic' || type === 'branch');
  // Each read returns its warning rather than pushing it, so warnings join in
  // member order whatever order the concurrent reads finish in (#3666).
  const withGateComments = async (iss) => {
    if (!classifiesHere) return { iss, warning: null };
    const gateRead = await readGateComments(iss);
    if (gateRead.read) roundTrips++;
    return gateRead;
  };
  const gateReads = [await withGateComments({ number: issueNum, ...dataResult.issue })];
  if (type !== 'standard') gateReads.push(...await Promise.all(treeActive.map(withGateComments)));
  for (const read of gateReads) if (read.warning) warnings.push(read.warning);
  const gateIssue = gateReads[0].iss;
  const gateActive = type === 'standard' ? treeActive : gateReads.slice(1).map((read) => read.iss);
  const startMove = decideStartMove({
    type, issue: gateIssue, active: gateActive, skipped: treeSkipped,
    unreviewed: !!(options && options.unreviewed)
  });
  // Every restore attempt is one `gh issue edit` — a restore made or one that
  // failed — and is a round trip like any other (#3666).
  roundTrips += (startMove.restored || []).length + (startMove.restoreWarnings || []).length;
  for (const message of startMove.restoreWarnings || []) warnings.push({ code: 'RESTORE_FAILED', message });
  const restoredGate = startMove.restored && startMove.restored.length ? { restored: startMove.restored } : {};
  if (startMove.defer) {
    const envelope = buildSuccessEnvelope(context, {
      assigned: assignGate,
      movedToInProgress: false,
      // priorNorm is step 4b's, from the one priorStatus (#3605).
      alreadyInProgress: priorNorm === 'inprogress',
      prdTrackerMoved: false,
      moveDeferred: {
        ...(startMove.state ? { state: startMove.state } : {}),
        action: startMove.action,
        reason: startMove.reason,
        prdTracker: prdTrackerNum || null
      },
      ...restoredGate
    }, autoTask, warnings);
    envelope.roundTrips = roundTrips;
    return withOpeningLine(envelope);
  }

  // 5. Ensure in_progress. Prior status comes from gatherAllData in step 2 — no
  //    extra round trip — so movedToInProgress reports a real transition (#2483).
  //    Runs AFTER the ordering derivation above; see the note on step 4.
  roundTrips++;
  const moveResult = await moveToInProgress(issueNum, dataResult.branch && dataResult.branch.status);
  const gates = {
    assigned: assignGate,
    movedToInProgress: moveResult.moved,
    alreadyInProgress: moveResult.alreadyInProgress,
    prdTrackerMoved: false,
    // #3265: --reopen names the status it reopened, so the move is reported.
    ...(finished && moveResult.moved ? { reopenedFrom: priorStatus } : {}),
    ...restoredGate
  };
  if (moveResult.error) {
    return failAfterAssign([moveResult.error]);
  }

  // 6. PRD tracker auto-move
  if (prdTrackerNum) {
    roundTrips++;
    const prdResult = await movePrdTracker(prdTrackerNum);
    gates.prdTrackerMoved = prdResult.moved;
    if (prdResult.warning) {
      warnings.push(prdResult.warning);
    }
  }

  const envelope = buildSuccessEnvelope(context, gates, autoTask, warnings);
  envelope.roundTrips = roundTrips;
  return withOpeningLine(envelope);
}

// ─── Status Query ───

// resolveStatusIssues moved to lib/status-selection.js (#3811) so
// /review-issue --status resolves through the same function; imported at the
// top and re-exported, so /work --status is unchanged.

// ─── Batch Flow ───

/**
 * Run preamble for a single issue using pre-resolved shared config
 * @param {number} issueNum
 * @param {{ tracker: number|null, framework: string|null, frameworkPath: string|null }} shared
 * @param {object} [options] - Optional flags (e.g., { assign: true })
 * @returns {Promise<object>} Per-issue result envelope
 */
/**
 * The #3265 refusal for finished work, shared by the single and batch paths
 * (#3292) so the two cannot word or code it differently.
 */
function finishedWorkError(issueNum, priorStatus, priorNorm) {
  return {
    code: priorNorm === 'done' ? 'ALREADY_DONE' : 'ALREADY_IN_REVIEW',
    message: `Issue #${issueNum} is already ${priorStatus}; /work made no status move. Re-run with --reopen to move it back to in_progress and work it again.`
  };
}

async function runSingleIssueWithShared(issueNum, shared, options) {
  const warnings = [];
  let roundTrips = 0;
  const assignRequested = options && options.assign;
  let assignGate = false;

  roundTrips++;
  const issueResult = await gatherIssueOnly(issueNum);
  if (issueResult.error) {
    return { ok: false, issueNum, errors: [issueResult.error], warnings: [], roundTrips };
  }

  // #3260: an epic or branch tracker is not expanded inside a batch — its
  // sub-issue loading, ordering and tree gate belong to the single-issue path.
  // Refused with a named error before any mutation, never worked as a story.
  const memberType = detectIssueType(issueResult.issue);
  if (memberType === 'epic' || (memberType === 'branch' && !assignRequested)) {
    return {
      ok: false,
      issueNum,
      errors: [{
        code: 'TREE_IN_BATCH',
        message: `Issue #${issueNum} is ${memberType === 'epic' ? 'an epic' : 'a branch tracker'}; a batch does not expand it. Run it on its own: /work #${issueNum}`
      }],
      warnings: [],
      roundTrips
    };
  }

  // --assign: check assignability and perform assignment
  if (assignRequested) {
    // Branch trackers are not assignable (#2403) — reject before any mutation.
    if (isBranchTracker(issueResult.issue)) {
      return {
        ok: false,
        issueNum,
        errors: [{
          code: 'BRANCH_TRACKER_NOT_ASSIGNABLE',
          message: `Issue #${issueNum} is a branch tracker and cannot be assigned. Target the sub-issues on the branch instead.`
        }],
        warnings: [],
        roundTrips
      };
    }

    roundTrips++;
    const currentBranch = await getCurrentBranch();
    if (!currentBranch) {
      return { ok: false, issueNum, errors: [{ code: 'NO_CURRENT_BRANCH', message: 'Could not determine current git branch.' }], warnings: [], roundTrips };
    }

    const ws = loadWorkstreams();
    if (ws.warning) warnings.push(ws.warning);
    const assignCheck = await checkAssignability(issueNum, currentBranch, ws.workstreams);
    if (!assignCheck.assignable) {
      return { ok: false, issueNum, errors: [assignCheck.error], warnings: [], roundTrips };
    }

    if (!assignCheck.alreadyAssigned) {
      roundTrips++;
      const assignResult = await performAssignment(issueNum, currentBranch);
      if (!assignResult.assigned) {
        return { ok: false, issueNum, errors: [assignResult.error], warnings: [], roundTrips };
      }
      if (assignResult.warning) warnings.push(assignResult.warning);
      assignGate = true;
    }
  }

  roundTrips++;
  const branchResult = await gatherBranchData(issueNum);
  if (branchResult.error) {
    // #3273: an assignment that already happened is reported, not hidden.
    // #4379: so are the warnings the assignment raised.
    return { ok: false, issueNum, errors: [branchResult.error], warnings: assignGate ? warnings : [], roundTrips, ...(assignGate ? { gates: { assigned: true } } : {}) };
  }

  const type = detectIssueType(issueResult.issue);
  const context = {
    issue: issueResult.issue,
    branch: branchResult.branch,
    type,
    tracker: shared.tracker,
    framework: shared.framework,
    frameworkPath: shared.frameworkPath,
    ...(shared.stepResources || {}),
    ...(options && options.wait ? { wait: true } : {}),
    ...(options && options.noReview ? { noReview: true } : {}),
    ...(options && options.unreviewed ? { unreviewed: true } : {})
  };
  const gates = { assigned: assignGate, movedToInProgress: false, alreadyInProgress: false, prdTrackerMoved: false };

  // #3260: the same redirect the single-issue path applies (#2784), at the
  // same point — after the branch check, before any AC is loaded. A test-plan
  // or qa-required member's checkboxes are not this run's work. The batch is
  // not handed off mid-run: the caller works the other members and reports
  // this one with its command at the end.
  const redirect = detectRedirect(issueResult.issue);
  if (redirect) {
    context.redirect = redirect.command;
    context.redirectLabel = redirect.label;
    return { ok: true, issueNum, context, gates, autoTask: { items: [] }, errors: [], warnings, roundTrips };
  }

  // #3292: the #3265 finished-work guard, at the same point as the single
  // path (after the redirect). Without it a batch member In review or Done
  // came back ok and Step 3's status gate moved it back to in_progress.
  const priorStatus = branchResult.branch && branchResult.branch.status;
  const priorNorm = normalizeStatus(priorStatus);
  if (priorNorm === 'inreview' || priorNorm === 'done') {
    if (!(options && options.reopen)) {
      return {
        ok: false,
        issueNum,
        errors: [finishedWorkError(issueNum, priorStatus, priorNorm)],
        // #4379: the warnings the assignment raised travel with it.
        warnings: assignGate ? warnings : [],
        roundTrips,
        ...(assignGate ? { gates: { assigned: true } } : {})
      };
    }
    gates.reopenedFrom = priorStatus;
  }

  const autoTask = parseAcceptanceCriteria(issueResult.issue.body);
  // #2614: same reporting on the batch path — a vacuous pass is no more visible
  // in a batch than alone, and a batch offers less opportunity to notice it.
  const acWarning = buildAcSectionWarning(autoTask, issueNum);
  if (acWarning) warnings.push(acWarning);
  // #3882: each selection member is implemented by a spawned idpf-implementer.
  context.implementation = planImplementation(options, { issue: issueNum, issues: [issueResult.issue], warnings });

  return {
    ok: true,
    issueNum,
    context,
    gates,
    autoTask,
    errors: [],
    warnings,
    roundTrips
  };
}

/**
 * The remedy a refused added issue names (#4532): the `add` flag that waives a
 * /work refusal, or the command that clears a review state or a redirect.
 */
const ADMISSION_REMEDIES = {
  NO_BRANCH: (n) => `add #${n} to work --assign`,
  ALREADY_IN_REVIEW: (n) => `add #${n} to work --reopen`,
  ALREADY_DONE: (n) => `add #${n} to work --reopen`,
};
// #4568: the stale-reviewed offer stays. Admission refuses the issue before the
// run takes it, so rule 08 Step 4h (which re-reviews a member of the run
// before in_review) never meets it; the user re-reviews, then adds it again.
const REVIEW_STATE_REMEDIES = {
  'findings-pending': (n) => `/resolve-review #${n}`,
  'never-reviewed': (n) => `/review-issue #${n}`,
  'stale-reviewed': (n) => `/review-issue #${n} --force`,
};

/**
 * The gates an issue added to the /work run in progress passes before the run
 * admits it (#4532, `add #N to work`): the gates a starting member passes, so
 * an added issue is refused exactly as `/work` would refuse it.
 *
 * - existence, closed, a tree (TREE_IN_BATCH), branch assignment, --assign
 *   (assignability, then the assignment) and the pre-work status gate's
 *   finished-work refusal (or --reopen) — the batch member path,
 *   runSingleIssueWithShared, run with no Agent tool so it writes no brief;
 * - a test-plan or qa-required issue is refused with its redirect;
 * - the Review-State Gate: the matrix's `batch` action for its state; anything
 *   but `proceed` refuses it (the run continues without it), unless the run's
 *   --unreviewed waives that state. No status moves here: the member's
 *   pre-work-status-gate step moves it when it starts.
 *
 * @param {number} issueNum
 * @param {{assign?: boolean, reopen?: boolean, unreviewed?: boolean, execFn?: Function}} [options]
 * A restore made while classifying is `restored` (#3666); a failed one, and an
 * unreadable action matrix (the gate then fails open), are `warnings`.
 *
 * @returns {Promise<{ok: true, issue: object, gates: object, reviewState: object, restored?: object[], warnings: object[]}
 *   | {ok: false, issue: number, refusal: {code: string, message: string, remedy?: string, state?: string}, gates: object, warnings: object[]}>}
 */
async function admissionGates(issueNum, options = {}) {
  const { assign = false, reopen = false, unreviewed = false, execFn } = options || {};
  const shared = { tracker: null, framework: null, frameworkPath: null, stepResources: null };
  const r = await runSingleIssueWithShared(issueNum, shared, { assign, reopen, noAgent: true });
  const gates = {
    assigned: !!(r.gates && r.gates.assigned),
    ...(r.gates && r.gates.reopenedFrom ? { reopenedFrom: r.gates.reopenedFrom } : {}),
  };
  const warnings = [...(r.warnings || [])];
  const refuse = (refusal) => ({ ok: false, issue: issueNum, refusal, gates, warnings });
  if (!r.ok) {
    const e = r.errors[0] || { code: 'FAILED', message: `Issue #${issueNum} could not be read.` };
    const remedy = ADMISSION_REMEDIES[e.code];
    return refuse({ code: e.code, message: e.message, ...(remedy ? { remedy: remedy(issueNum) } : {}) });
  }
  if (r.context.redirect) {
    return refuse({
      code: 'REDIRECT',
      message: `Issue #${issueNum} is ${r.context.redirectLabel}: it is worked by ${r.context.redirect} #${issueNum}, never as a run member.`,
      remedy: `${r.context.redirect} #${issueNum}`,
    });
  }
  // #4596: without its comments a swapped stale review reads as findings-pending.
  const gateRead = await readGateComments(r.context.issue);
  if (gateRead.warning) warnings.push(gateRead.warning);
  const issue = gateRead.iss;
  // As decideStartMove (#3666): a pending → reviewed restore made while
  // classifying is reported as restored, and a failed one as a warning.
  const { verdict, relabel } = reviewState.classifyAndRelabel(issue, execFn);
  const restored = relabel && relabel.swapped ? [{ number: issue.number, removed: relabel.removed, added: relabel.added }] : [];
  if (relabel && relabel.warning) warnings.push(relabel.warning);
  // Called through module.exports so a test can make the matrix unreadable.
  const matrix = module.exports.loadGateActions();
  if (!matrix) {
    warnings.push({ code: 'GATE_ACTIONS_UNREADABLE', message: `.claude/metadata/review-state-gate-actions.json could not be read, so the Review-State Gate failed open for #${issueNum}: it was admitted in its ${verdict.state} state without the gate's action.` });
  }
  const entry = matrix && matrix.actions && matrix.actions[verdict.state] && matrix.actions[verdict.state].batch;
  const action = entry ? entry.action : 'proceed';
  const waivable = !!(matrix && matrix.waiver && (matrix.waiver.waives || []).includes(verdict.state));
  const waived = action !== 'proceed' && unreviewed && waivable;
  if (action !== 'proceed' && !waived) {
    const remedy = REVIEW_STATE_REMEDIES[verdict.state];
    return refuse({
      code: 'REVIEW_STATE',
      state: verdict.state,
      message: `Issue #${issueNum} is ${verdict.state}: the Review-State Gate leaves it out of the run${remedy ? `; run ${remedy(issueNum)}, then add it again` : ''}.`,
      ...(remedy ? { remedy: remedy(issueNum) } : {}),
    });
  }
  return {
    ok: true,
    issue: { number: issue.number, title: issue.title, body: issue.body || '', labels: issue.labels || [] },
    gates,
    reviewState: { state: verdict.state, action, waived },
    ...(restored.length ? { restored } : {}),
    warnings,
  };
}

/**
 * The nothing-to-work result of an epic or branch tracker run (#4529): every
 * remaining member is finished or qa-required, so the run creates no
 * worktree and spawns no agent. The roster names each member and why it was
 * skipped — a qa-required one with its `/qa #N` pointer — an epic's own
 * acceptance criteria are carried for Step 4 to evaluate, and `next` says what
 * follows before the run STOPs.
 *
 * @param {{type: string, issue: number, subIssues: object[], skipped: object[], body: string}} input
 * @returns {{roster: object[], report: string, next: string, epicCriteria?: object[]}}
 */
function buildNothingToWork({ type, issue, subIssues = [], skipped = [], body = '' }) {
  const skipOf = new Map((skipped || []).map((s) => [s.number, s]));
  const STATUS_REASON = { inreview: 'in-review', done: 'done' };
  const roster = (subIssues || []).map((s) => {
    const skip = skipOf.get(s.number) || {};
    const status = skip.status || null;
    const reason = skip.reason || STATUS_REASON[normalizeStatus(status)] || 'not-active';
    return { number: s.number, title: s.title, status, reason, ...(reason === 'qa-required' ? { next: `/qa #${s.number}` } : {}) };
  });
  const line = (m) => `  #${m.number} ${m.title} — ${m.reason}${m.next ? ` → run ${m.next}` : ''}`;
  const report = [`Nothing to work on #${issue}: every remaining sub-issue is finished or qa-required.`, ...roster.map(line)].join('\n');
  if (type === 'epic') {
    return {
      roster, report,
      epicCriteria: parseAcceptanceCriteria(body).items,
      next: `Evaluate epic #${issue}'s own acceptance criteria (Step 4), move it to in_review when they pass, then STOP — no worktree, no spawn.`,
    };
  }
  return { roster, report, next: 'Report the roster and STOP — no worktree, no spawn. Next: /merge-branch or /prepare-release.' };
}

/**
 * How /work implements its worked issues when no concurrent plan owns the run
 * (#3882, #4527): one spawned idpf-implementer per worked issue — a standard
 * issue, or a one-member tree or selection. The preamble cannot see the
 * session's tools, so a session with no Agent tool passes --no-agent
 * (options.noAgent) and gets the inline decision with its notice instead.
 *
 * The spawn path writes each brief to .tmp-brief-<N>.md, as --concurrent does
 * (#3280); a failed write warns BRIEF_WRITE_FAILED and puts that brief inline.
 *
 * @param {object} [options] - noAgent, and the injectable writeBrief / briefContext.
 * @param {{type?: string, issue?: number, issues?: object[], order?: number[], warnings?: object[]}} [target]
 * @returns {{path: string, reason: string, notice: string|null, requests?: object[], specialistNotice?: string|null}}
 */
function planImplementation(options = {}, { type = 'standard', issue, issues = [], order = [], warnings = [] } = {}) {
  const opts = options || {};
  const decision = decideImplementationPath({ agentAvailable: !opts.noAgent });
  if (decision.path !== 'spawn') return decision;
  const members = {};
  for (const s of issues) {
    const body = (s && s.body) || '';
    members[s.number] = {
      title: s.title,
      acceptanceCriteria: extractAcceptanceCriteria(body).items.map(i => i.text),
      ...extractBriefSections(body),
      declaredScope: declaredScopeOf(body, (p) => fs.existsSync(p))
    };
  }
  // A batch shares one resolution across its members (opts.implementationShared).
  const shared = opts.implementationShared || {};
  if (!shared.briefContext) shared.briefContext = opts.briefContext || module.exports.resolveRunBriefContext();
  if (shared.tddChecklist === undefined) shared.tddChecklist = loadTddChecklist();
  // The verification mode is the parent's, resolved once and carried in the
  // brief, so the implementer applies the same RED/GREEN evidence rule.
  if (!shared.verificationMode) {
    shared.verificationMode = opts.verificationMode
      || require('./lib/framework-config.js').resolveVerificationModeDetail(process.cwd()).mode;
  }
  const { briefContext, tddChecklist, verificationMode } = shared;
  const writeBrief = opts.writeBrief || ((p, text) => fs.writeFileSync(p, text));
  // #4542: no run state on this path, so the envelope carries the run's agent
  // count for Step 6's report, and each merge-back command passes it on.
  const agents = { maxAgents: opts.maxAgents, source: opts.maxAgentsSource || 'flag', otherSessions: Number.isInteger(opts.maxAgentsOtherSessions) ? opts.maxAgentsOtherSessions : null, ...(opts.maxAgentsSizing ? { sizing: opts.maxAgentsSizing } : {}) };
  const agentCount = agentCountLine(agents);
  const built = buildImplementerRequests({ type, issue, order, members, tddChecklist, root: process.cwd(), briefContext, verificationMode, agents: agentCount ? agents : null });
  const requests = built.map((b) => {
    let request = b.request;
    if (b.brief) {
      try {
        writeBrief(b.brief.path, b.brief.text);
      } catch (err) {
        warnings.push({ code: 'BRIEF_WRITE_FAILED', message: `Could not write ${b.brief.path} (${err && err.message ? err.message : String(err)}); #${b.issue}'s brief is inline in its spawn request instead.` });
        request = { ...request, prompt: b.brief.text };
        delete request.briefPath;
      }
    }
    return { issue: b.issue, request, onReturn: b.onReturn };
  });
  return { ...decision, requests, verificationMode, specialistNotice: briefContext.notice, ...(agentCount ? { agents, agentCount } : {}) };
}

/**
 * The parse-time warnings (#4526 REMOVED_FLAG) an options object carries.
 * @param {object} [options]
 * @returns {object[]}
 */
function parseWarningsOf(options) {
  return (options && Array.isArray(options.parseWarnings)) ? options.parseWarnings : [];
}

/**
 * Carry the parse-time warnings onto an envelope that does not already hold
 * them — an error envelope included — so a removed flag's notice is never
 * silent, whichever path built the envelope (#4526). Mutates and returns it.
 * @param {object} envelope
 * @param {object} [options]
 * @returns {object}
 */
function withParseWarnings(envelope, options) {
  const notices = parseWarningsOf(options);
  if (!envelope || notices.length === 0) return envelope;
  const held = Array.isArray(envelope.warnings) ? envelope.warnings : [];
  const key = (w) => `${w.code}\u0000${w.message}`;
  const seen = new Set(held.map(key));
  envelope.warnings = [...notices.filter((w) => !seen.has(key(w))), ...held];
  return envelope;
}

/**
 * Run preamble for multiple issues with shared config resolution
 * @param {number[]} issueNums
 * @param {object} [options] - Optional flags (e.g., { assign: true })
 * @returns {Promise<object>} Batch envelope with results array
 */
async function runBatch(issueNums, options) {
  // Resolve shared config once
  const tracker = issueNums.length > 0 ? await resolveTracker() : null;
  // #4527: the hook and the tracker are checked once, before any member is
  // touched — an --assign included — so a refused selection changes nothing.
  const hook = issueNums.length > 0 ? resolveRunWorktreeHook(options) : null;
  const hookWarnings = (hook && Array.isArray(hook.warnings)) ? hook.warnings : [];
  if (issueNums.length > 0) {
    const prerequisites = runPrerequisiteErrors({ tracker, hook, noAgent: !!(options && options.noAgent) });
    if (prerequisites.length > 0) {
      const envelope = buildErrorEnvelope(prerequisites);
      envelope.warnings = [...parseWarningsOf(options), ...hookWarnings];
      envelope.roundTrips = 1;
      return envelope;
    }
  }
  const frameworkConfig = readFrameworkConfig();
  const shared = {
    tracker,
    framework: frameworkConfig.framework,
    frameworkPath: frameworkConfig.frameworkPath,
    stepResources: null
  };
  // One TDD-checklist read serves Step 2a's context and the members' briefs.
  const tddChecklist = loadTddChecklist();
  shared.stepResources = resolveStepResources({ ...frameworkConfig, checklist: tddChecklist });

  // Process issues sequentially (order matters for side effects)
  const results = [];
  // #3882: the members' implementer briefs share one specialist and TDD resolution.
  const memberOptions = { ...(options || {}), implementationShared: { tddChecklist } };
  for (const num of issueNums) {
    results.push(await runSingleIssueWithShared(num, shared, memberOptions));
  }

  // #4526: the removed-flag notices are reported once, on the batch envelope.
  const warnings = [...parseWarningsOf(options), ...hookWarnings];
  if (frameworkConfig.warning) warnings.push(frameworkConfig.warning);   // #3266

  // A batch in which every member failed is a failed batch (#3260); one that
  // has any member to work is ok, with per-member errors in results[].
  const allFailed = results.length > 0 && results.every((r) => !r.ok);
  // #3681, #4527: every selection plans its workable members — two or more
  // run through the concurrent plan, --concurrent or not.
  // --no-agent: members are worked inline one at a time, so no plan forms.
  const selection = (!allFailed && !(options && options.noAgent))
    ? await planSelection(results, tracker, { ...(options || {}), tddChecklist }, warnings, hook)
    : {};
  // #3882 review: a planned selection's spawns belong to its concurrent run,
  // as on an epic or branch tracker, so no member keeps a non-concurrent
  // implementer request a parent could also follow. planSelection already
  // rewrote each member's .tmp-brief-<N>.md for its own spawn step.
  if (selection.concurrencyPlan) {
    for (const r of results) {
      if (r && r.context) delete r.context.implementation;
    }
  }
  const errors = allFailed
    ? [{ code: 'ALL_MEMBERS_FAILED', message: `Every member of the selection failed: ${results.map((r) => `#${r.issueNum}`).join(', ')}.` }]
    : selection.error ? [selection.error] : [];
  return withOpeningLine({
    ok: errors.length === 0,
    version: SCHEMA_VERSION,
    results,
    errors,
    warnings,
    ...(selection.concurrencyPlan ? { concurrencyPlan: selection.concurrencyPlan, concurrentRun: selection.concurrentRun } : {}),
    roundTrips: results.reduce((sum, r) => sum + (r.roundTrips || 0), 0) + (issueNums.length > 0 ? 1 : 0)
  });
}

/**
 * The board's statuses, as `.gh-pmu.json` `fields.status.values` configures
 * them (alias to board name, in file order) — the same source
 * review-preamble.js `configuredStatuses` validates `--status` against
 * (#3811), so the two commands accept the same names. Replaced by tests (#4526).
 * @returns {Array<{alias: string, name: string}>|null} null when unreadable
 */
function readBoardStatusesFromDisk() {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.gh-pmu.json'), 'utf-8'));
  } catch (_e) {
    return null;
  }
  const values = config && config.fields && config.fields.status && config.fields.status.values;
  if (!values || typeof values !== 'object') return null;
  return Object.entries(values).map(([alias, name]) => ({ alias, name: String(name) }));
}

/**
 * Match a `--status` name against the board's statuses by alias or board
 * name, any case (#4526).
 * @param {string} status
 * @param {Array<{alias: string, name: string}>|null} statuses
 * @returns {{alias: string, name: string} | {error: {code: string, message: string}}}
 */
function boardStatusMatch(status, statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0) {
    return { error: { code: 'STATUS_CONFIG_UNREADABLE', message: `Cannot check --status "${status}": .gh-pmu.json is missing, unreadable or has no fields.status.values, so the board's statuses are unknown. Nothing was queried or moved.` } };
  }
  const wanted = String(status).trim().toLowerCase();
  const match = statuses.find((s) => s.alias.toLowerCase() === wanted || s.name.toLowerCase() === wanted);
  if (match) return match;
  const named = statuses.map((s) => `${s.alias} ("${s.name}")`).join(', ');
  return { error: { code: 'STATUS_NOT_ON_BOARD', message: `The board has no status "${status}"; nothing was queried or moved. The board's statuses: ${named}.` } };
}

/**
 * `--status <status>`: the issues in that status, run as a selection —
 * `--concurrent` included (#3681). Extracted from main() so a test can reach
 * the path the CLI takes. A failed status query is an error envelope.
 * @param {string} status
 * @param {object} [options]
 * @returns {Promise<object>} batch envelope, or an error envelope
 */
async function runStatus(status, options) {
  // #4526: the name is checked against the board's statuses before anything
  // is queried, assigned or moved; a miss stops the run and lists them.
  const readBoard = (options && typeof options.readBoardStatuses === 'function')
    ? options.readBoardStatuses
    : module.exports.readBoardStatusesFromDisk;
  const board = boardStatusMatch(status, readBoard());
  if (board.error) return buildErrorEnvelope([board.error]);
  const statusResult = await resolveStatusIssues(board.alias);
  if (statusResult.error) return buildErrorEnvelope([statusResult.error]);
  return runBatch(statusResult.issues, options);
}

// ─── Main Entry Point ───

/**
 * The --schema envelope reference.
 *
 * Extracted from main() in #2614. The autoTask description had gone stale —
 * it still described the pre-#2600 shape and omitted sectionFound — for the
 * same structural reason #2624 found in the options mapping: it lived inline
 * in main(), where no test could address it. A description nothing can assert
 * against drifts from the envelope silently, which is the exact failure this
 * issue is about, one level up.
 *
 * @returns {Object<string, {name: string, type: string, description: string}>}
 */
function buildSchema() {
  return {
    context: {
      name: 'context',
      type: 'object',
      description: 'Issue data (number, title, labels, body, state), branch/status data, frameworkCore and tddChecklist (#4493: Steps 2 and 2a — each { path } when usable, or { path: null, warning } with the line to relay; a null tddChecklist means the inline TDD cycle), unreviewed (true only under --unreviewed, #3537: the Review-State Gate is waived for this run; absent otherwise), implementation (#3882, #4527: how Step 3 implements when no concurrent plan owns the run — { path: "spawn", reason: "default", notice, requests, verificationMode, specialistNotice, agents, agentCount }; agents is the run\'s { maxAgents, source, otherSessions } (plus sizing on a probe count, #4634) and agentCount its Agents line, which Step 6\'s report prints and each onReturn merge-back command passes on as --max-agents/--agent-source/--other-sessions/--agent-sizing, so its halt report prints it too (#4542); requests holds one { issue, request, onReturn } for the one worked issue — a typed single issue, a one-member epic or branch tracker, or each member of a selection with fewer than two workable members — each request an idpf-implementer worktree spawn naming its brief at .tmp-brief-<N>.md (inline when the write failed, warned BRIEF_WRITE_FAILED) and carrying no model; nothing opts a run out of spawning; absent when a concurrent plan owns the run; only a session with no Agent tool implements inline: it passes --no-agent, which gives { path: "inline", reason: "no-agent-tool", notice } with no requests, builds no concurrent plan (every member worked one at a time) and waives the WorktreeCreate hook check). Every run first needs the WorktreeCreate hook and an open tracker for the branch (#4527): without either the preamble returns ok: false before any work — WORKTREE_HOOK_MISSING (register the hook; not checked under --no-agent) and/or NO_TRACKER (/create-branch or /switch-branch; checked under --no-agent too), type ("branch"/"epic"/"standard"), tracker number, framework config, sub-issues, skipped, and processing order. On every epic (#4529, Step 1b), flag or not: complexity { classification ("functional"|"restyle"), strictTDD, signals } — epic-complexity.js classifyEpic over every sub-issue title; a functional epic sets strictTDD. On every epic or branch tracker (#2622, Step 2c; flag or not since #4529): proposedOrder (the content-derived order, re-sorted topologically), orderDiffers (whether it differs from the order in effect) and orderRationale, beside processingOrder, never replacing it. On an epic or branch tracker with sub-issues, every status read, whose remaining sub-issues are all finished or qa-required (#4529): nothingToWork { roster ([{ number, title, status, reason ("done"|"in-review"|"qa-required"|"closed"), next? ("/qa #N" for qa-required) }]), report, next, epicCriteria (the epic\'s own criteria, for Step 4) } — no concurrencyPlan and no implementation: the run creates no worktree, spawns no agent and STOPs. On an epic or branch tracker (#3128): processingOrder is a topological sort of the **Depends on:** graph with declaredOrder (the **Processing Order:** section, else ascending) breaking ties, and dependencyGraph { edges, blockedBy, invalid } carries the graph; a cycle fails the preamble with DEPENDENCY_CYCLE before any status move; a dependency on a skipped qa-required member only warns (DEPENDS_ON_QA_REQUIRED) and the run goes on. in_review/done members satisfy their dependents. On an epic or branch tracker with two or more active members, --concurrent or not (#3126, #4527): concurrencyPlan { maxAgents (the run\'s agent count, sized once when the run starts — #4525), source ("flag"|"probe"|"default"), otherSessions (the other live sessions the count was sized against — since #4634 those with a run record — null when not counted — #4535; sizing, on a probe count, is the arithmetic the Agents line shows; the run state carries it with the count and source, as agentSource, and the end-of-run summary, the next-steps halt report and the merge-back halt report — its step passes them — name all three, #4542), layers (number[][], the uncapped schedule layers), dependsOn ({ N: number[] }: each member\'s in-plan dependencies, an overlapping or protected-path-contesting member ranked earlier included — #4528, no fixed groups), deferred, tail ([{ number, cause, reason }]: the run-last tail, run one at a time through an agent after every other member), members, worktreeBase { registered, layer, base } } — worktreeBase (#3568): layer names the first settings layer registering the hook (project, project-local, user) or null, and base is always "tracker tip" — a run with no settings layer (.claude/settings.json, .claude/settings.local.json, ~/.claude/settings.json) registering the WorktreeCreate hook worktree-create-hook.js is refused before any plan (#4527); an unreadable or malformed layer warns WORKTREE_HOOK_SETTINGS_UNREADABLE and counts as absent (#3224) — and concurrentRun { steps, total, templates, tasks, specialistNotice } (#3129; specialistNotice, #3501, is the one specialist notice of the run for the parent to report — a string when no specialist was loaded, else null) — the parent\'s step sequence from concurrent-orchestration.js, a worktree spawn request on each member\'s spawn step whose prompt names the member brief written to .tmp-brief-<N>.md at the root (request.briefPath; the brief is inline only when a write failed, warned BRIEF_WRITE_FAILED — #3280), and one task per member naming its layer or the tail. A step carries either instruction text or, for the per-member gate steps (gate-tier1, gate-tier2, gate-tier3, gate-outcome), a template id and params: its instruction is templates[template] with each {{key}} replaced by params[key] (instructionOf in concurrent-orchestration.js, #3280). concurrentRun.schedule is always "rolling" (#3274; every multi-issue run since #4528 — a member starts when an agent slot frees and every member it depends on has merged back, every member through an agent, a lone runnable one included, and the tail members one at a time after every other member, each with a tail-start step reporting its cause): steps are only what runs first, start names the members started, and stateFile (.tmp-rolling-<tracker>.json) holds the run state — after each member\'s merge-back, and after each batch\'s reports, run `node .claude/scripts/shared/lib/concurrent-orchestration.js next-steps --state <stateFile> [--merged N ...] [--passed N ...]` and execute the steps it prints, until done is true; a member the Review-State Gate stops, or whose worktree cannot be created, is reported with next-steps --stopped N / --not-started N[=<path>] and halts the run. --no-review turns every Tier 3 reviewer spawn into a review-skip step under --concurrent, and skips the sequential /work review otherwise (#3457); it applies in every mode and sets context.noReview. A resumed run (#3264): concurrencyPlan.finishOnly names members whose Refs #N commits reached the tracker through a merge — each gets a resume-finish step and its remaining steps, never a spawn; concurrencyPlan.held names members with a worktree kept from an earlier run (matched through the run ledger, concurrentRun.ledgerFile = .tmp-concurrent-<tracker>.json, which the record-spawn command in each spawn step onSpawned writes; a tracker-rooted run also reads the selection run\'s .tmp-concurrent-<tracker>-selection.json, with or without its own, warned SELECTION_LEDGER_READ — #4100) and heldBehind what depends on them — warned KEPT_WORKTREE with the merge-back command; a wt/* worktree no ledger names is warned UNMATCHED_WORKTREE. A .tmp-wt-* worktree on a wt/* branch that holds nothing — its branch an ancestor of the tracker HEAD, its tree clean, untracked files included — is reclaimable whether the ledger records it or not (#3714): warned RECLAIMABLE_WORKTREE instead of UNMATCHED_WORKTREE or KEPT_WORKTREE, never held, listed in concurrencyPlan.reclaimable ([{ branch, worktreePath, issue, recorded }]), and offered by a reclaim-offer step ahead of every spawn whose accept command is merge-back-gate.js reclaim (decline runs nothing). On a selection (--issues, several #N, or --status — #3681; --concurrent or not since #4527) with two or more workable members the batch envelope carries concurrencyPlan and concurrentRun at its top level, built the same way over the workable members (ok, not redirected) in selection order with **Depends on:** edges among them; concurrencyPlan adds tracker (the current branch\'s tracker, the merge-back target) and excluded ([{ number, reason, detail }]: reason "redirect" with the command, or the member\'s error code such as TREE_IN_BATCH). Its concurrentRun.steps open with one selection-review-gate step (step "2b-ii", members in plan order) before any spawn; nothing starts before the gate: the only other step is rolling-start, which runs next-steps with --excluded N for a member the gate excludes (#3846). Its state files are keyed <tracker>-selection (.tmp-concurrent-<tracker>-selection.json and .tmp-rolling-<tracker>-selection.json), never a tracker-rooted run\'s; the run state records selection (its members, #4100), so every halt report resumes it with /work --issues "<members>" and each gate step passes --selection. Fewer than two workable members → no plan: each member keeps its own one-request implementation, with no warning (#4526); a selection with no open tracker or no WorktreeCreate hook is refused before any member is read (NO_TRACKER, WORKTREE_HOOK_MISSING — #4527); a **Depends on:** cycle among members fails the batch with DEPENDENCY_CYCLE; it runs the rolling schedule as on an epic or branch tracker (#3846, #4528).'
    },
    gates: {
      name: 'gates',
      type: 'object',
      description: 'Boolean gate results: assigned, movedToInProgress, alreadyInProgress, prdTrackerMoved. movedToInProgress reports a real state change — it is false when the issue was already in_progress (see alreadyInProgress), not merely when the move command failed. reopenedFrom (--reopen, #3265) names the In review/Done status the issue was moved back from. moveDeferred { state?, action, reason, prdTracker } (#3259) is present when the Review-State Gate will review or stop, so nothing was moved: state is the review state that deferred it (absent for a tree gate), action is the gate action that deferred it ("review", "stop" or "halt"; always "stop" for a tree gate), reason is the one line to report, and prdTracker is the PRD tracker number the Pre-Work Status Gate moves too, or null. restored [{ number, removed, added }] (#3666) is present when an issue an earlier stale-review swap left on pending, whose body matches its Ready review again, was restored from pending to reviewed; a failed restore is a RESTORE_FAILED warning instead. A stale-reviewed issue keeps its reviewed label: no label write is made for it (#4030).'
    },
    autoTask: {
      name: 'autoTask',
      type: 'object',
      description: 'Auto-generated task list. Standard: { source: "acceptance_criteria", items: [{ text, checked }], sectionFound }. sectionFound distinguishes "no acceptance-criteria section" (false) from "a section that parsed to nothing" (true); an empty items list alone cannot. Epic/Branch: { source: "sub_issues", items: [{ number, title }] }.'
    },
    announce: {
      name: 'announce',
      type: 'string',
      description: 'The line the run prints after Step 1, before any issue is worked (#4654), verbatim — on the envelope\'s top level, single-issue and batch alike: the same Agents: line (count, source, other sessions counted) the closing reports print for this run, or under --no-agent the inline notice, which names no count. Absent when the run works nothing: a refused run, a redirect or a tree with nothing to work.'
    },
    warnings: {
      name: 'warnings',
      type: 'array',
      description: 'Non-blocking warnings (e.g., NO_SUB_ISSUES, ALL_SUB_ISSUES_COMPLETE, DEPENDS_ON_INVALID, DEPENDS_ON_QA_REQUIRED). Each has code and message. REMOVED_FLAG (#4526) also carries flag: one per removed run-shape flag passed (--concurrent, --nonstop, --inline), whose message says it is no longer needed; the flag is dropped and the run continues as if it were absent. The agent count (#4525) adds AGENTS_CLAMPED (a typed --agents outside 1-8, held to the nearer limit), AGENTS_INVALID (a non-integer or missing --agents value; the count is sized from the machine), AGENT_COUNT_PROBE_FAILED (CPU and memory unreadable; the default of 3), AGENT_COUNT_REGISTRY_UNAVAILABLE (the session registry unreadable; sized on CPU and memory alone) RUN_RECORD_UNWRITTEN (#4634: this run\'s record, .claude/.work-run-<pid>.json, could not be written, so other sessions will not count it) and RUN_RECORD_NOT_REMOVED (a run that ended at the preamble could not remove it).'
    }
  };
}

/**
 * Map parsed CLI args onto the options object runSingleIssue/runBatch consume.
 *
 * Extracted in #2624. main() previously mapped the modifier flags inline, and
 * mapped only two of the three: --nonstop was parsed at every parseArgs return
 * site and gated the #2622 ordering derivation in runSingleIssue, but nothing
 * carried it between them. Both endpoints had tests; the wire between them was
 * unreachable from any test, so the derivation was inert from the CLI while the
 * suite stayed green.
 *
 * A function rather than a third inline `if`: the defect was that the mapping
 * lived somewhere no test could address, and another unguarded line reproduces
 * that exposure for the next flag added.
 *
 * Absent flags are omitted, not set false — same convention parseArgs uses.
 * Callers gate on truthiness either way, but an envelope reporting wait:false
 * describes a decision nobody made.
 *
 * @param {{assign?: boolean, wait?: boolean, reopen?: boolean,
 *   noReview?: boolean, unreviewed?: boolean, noAgent?: boolean, maxAgents?: number,
 *   maxAgentsSource?: string, maxAgentsOtherSessions?: number|null,
 *   parseWarnings?: Array<{code: string, message: string}>}} parsed parseArgs output
 * @returns {{assign?: boolean, wait?: boolean, reopen?: boolean,
 *   noReview?: boolean, unreviewed?: boolean, noAgent?: boolean, maxAgents?: number,
 *   maxAgentsSource?: string, maxAgentsOtherSessions?: number|null,
 *   parseWarnings?: Array<{code: string, message: string}>}}
 *   maxAgentsSource defaults to 'flag' and maxAgentsOtherSessions to null
 *   whenever maxAgents is set; parseWarnings
 *   is carried only when non-empty
 */
function buildOptions(parsed) {
  const options = {};
  if (!parsed) return options;
  if (parsed.assign) options.assign = true;
  if (parsed.wait) options.wait = true;
  // #4526: --nonstop, --concurrent and --inline are removed; parseArgs never
  // sets them, and their notices ride in parseWarnings.
  if (parsed.reopen) options.reopen = true;   // #3265
  if (parsed.noReview) options.noReview = true;   // #3269
  if (parsed.unreviewed) options.unreviewed = true;   // #3537
  if (parsed.noAgent) options.noAgent = true;   // #4527
  if (parsed.maxAgents !== undefined) {
    options.maxAgents = parsed.maxAgents;
    options.maxAgentsSource = parsed.maxAgentsSource || 'flag';
    // #4535: null when the sessions were not counted.
    options.maxAgentsOtherSessions = Number.isInteger(parsed.maxAgentsOtherSessions) ? parsed.maxAgentsOtherSessions : null;
    // #4634: the arithmetic of a sized count, for the Agents line.
    if (parsed.maxAgentsSizing) options.maxAgentsSizing = parsed.maxAgentsSizing;
  }
  if (Array.isArray(parsed.parseWarnings) && parsed.parseWarnings.length > 0) {
    options.parseWarnings = parsed.parseWarnings;
  }
  return options;
}

/**
 * Size the run's agent count, once, when the run starts (#4525) — on every
 * run, a typed `--agents` or not. concurrency-plan.js resolveAgentCount
 * decides: a typed whole number is used as typed (clamped to 1–8 with a
 * warning); otherwise the machine probe (machine-probe.js, #4523) and the
 * live-session count (peers-check.js countLiveSessions, #4524) size it — less
 * the `maxAgents` each other running `/work` recorded (#4634) — and a failed
 * probe gives the default of 3. Its warnings join the parse warnings,
 * after any REMOVED_FLAG notice, so every one is relayed. Nothing re-reads
 * the probe later in the run: the count rides in the options to buildPlan,
 * and from there in the run state the next-steps commands read.
 *
 * @param {object} parsed parseArgs output (its `agentsArg` is consumed)
 * @param {{probe?: object|Function, sessions?: object|Function, readRecord?: Function}} [readers]
 *   injectable; default to the two shared helpers, read through their
 *   modules at call time, and to each listed session's run record on disk
 * @returns {object} parsed without agentsArg, with maxAgents, maxAgentsSource
 *   ('flag'|'probe'|'default'), maxAgentsOtherSessions (the other live
 *   sessions a probe count subtracted, null when not counted — #4535),
 *   maxAgentsSizing (a probe count's arithmetic, #4634) and parseWarnings
 */
function resolveRunAgents(parsed, readers = {}) {
  const { agentsArg, ...rest } = parsed || {};
  const resolved = resolveAgentCount({
    flag: agentsArg,
    probe: readers.probe || (() => require('./lib/machine-probe.js').probeMachine()),
    sessions: readers.sessions || (() => require('./peers-check.js').countLiveSessions()),
    readRecord: readers.readRecord,
  });
  const parseWarnings = [...(Array.isArray(rest.parseWarnings) ? rest.parseWarnings : []), ...resolved.warnings];
  const out = { ...rest, maxAgents: resolved.count, maxAgentsSource: resolved.source, maxAgentsOtherSessions: resolved.otherSessions };
  if (resolved.sizing) out.maxAgentsSizing = resolved.sizing;
  if (parseWarnings.length > 0) out.parseWarnings = parseWarnings;
  else delete out.parseWarnings;
  return out;
}

/**
 * Did the run end at the preamble (#4634)? A refused run, and one with nothing
 * to work — every issue redirected, failed or finished — never reaches a
 * Step 6 STOP of its own, so its record goes here.
 */
function endsAtPreamble(envelope) {
  if (!envelope || !envelope.ok) return true;
  if (envelope.concurrencyPlan) return false;
  const contexts = envelope.results ? envelope.results.filter((r) => r.ok).map((r) => r.context) : [envelope.context];
  return contexts.every((c) => !c || !!c.redirect || !!c.nothingToWork);
}

/**
 * Run a preamble under this session's run record (#4634): written now that the
 * agent count is resolved, so other sessions subtract it, and removed at once
 * when the run ends here. A run that goes on removes it at its Step 6 STOP or
 * halt (`merge-back-gate.js clear-run` and the gate halts).
 *
 * @param {{maxAgents: number}} options
 * @param {() => Promise<object>} run - resolves to the preamble envelope
 * @param {{cwd?: string, env?: object}} [io]
 */
async function runWithRunRecord(options, run, { cwd = process.cwd(), env = process.env } = {}) {
  const record = writeWorkRunRecord({ cwd, env, maxAgents: options.maxAgents });
  const notRemoved = (removal) => `The run record ${removal.path} could not be removed (${removal.reason}); other sessions count its agents until this session's next /work run or exit.`;
  let result;
  try {
    result = await run();
  } catch (err) {
    // No envelope to carry the warning, so it goes to stderr ahead of the error.
    const removal = removeWorkRunRecord({ cwd, env });
    if (removal.reason) process.stderr.write(`RUN_RECORD_NOT_REMOVED: ${notRemoved(removal)}\n`);
    throw err;
  }
  const warn = (code, message) => { result.warnings = [...(result.warnings || []), { code, message }]; };
  if (endsAtPreamble(result)) {
    const removal = removeWorkRunRecord({ cwd, env });
    if (result && removal.reason) warn('RUN_RECORD_NOT_REMOVED', notRemoved(removal));
  } else if (!record.written) {
    warn('RUN_RECORD_UNWRITTEN', `The run record could not be written (${record.reason}); other sessions will not count this run's agents.`);
  }
  return result;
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
    process.stdout.write(JSON.stringify(helpEnvelope('work'), null, 2) + '\n');
    process.exit(0);
    return;
  }

  if (parsed.mode === 'schema') {
    const schema = buildSchema();
    process.stdout.write(JSON.stringify(schema, null, 2) + '\n');
    process.exit(0);
    return;
  }

  // #4525: the agent count is sized here, once per run.
  const options = buildOptions(resolveRunAgents(parsed));

  if (parsed.mode === 'single') {
    const result = withParseWarnings(await runWithRunRecord(options, () => runSingleIssue(parsed.issues[0], options)), options);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok ? 0 : 1);
    return;
  }

  if (parsed.mode === 'batch') {
    const result = withParseWarnings(await runWithRunRecord(options, () => runBatch(parsed.issues, options)), options);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok ? 0 : 1);
    return;
  }

  if (parsed.mode === 'status') {
    const result = withParseWarnings(await runWithRunRecord(options, () => runStatus(parsed.status, options)), options);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok ? 0 : 1);
    return;
  }
}

module.exports = {
  classifyError,
  parseArgs,
  gatherAllData,
  gatherIssueOnly,
  gatherBranchData,
  detectIssueType,
  detectRedirect,
  isBranchTracker,
  parseAcceptanceCriteria,
  normalizeStatus,
  moveToInProgress,
  parsePrdTracker,
  movePrdTracker,
  resolveTracker,
  readFrameworkConfig,
  resolveStepResources,
  getCurrentBranch,
  checkAssignability,
  performAssignment,
  buildSuccessEnvelope,
  buildErrorEnvelope,
  runSingleIssue,
  loadSubIssues,
  checkSubIssueStatuses,
  buildSchema,
  buildAcSectionWarning,
  buildOptions,
  resolveRunAgents,
  withParseWarnings,
  runWithRunRecord,
  buildConcurrentRun,
  planImplementation,
  buildNothingToWork,
  readWorktreeStatesFromGit,
  resolveRunBriefContext,
  decideStartMove,
  parseProcessingOrder,
  parseProcessingOrderDetail,
  buildUnsweptMarker,
  parseLatestUnswept,
  buildSweepVerdictMarker,
  parseLatestSweepVerdict,
  deriveProposedOrder,
  buildProcessingOrderSection,
  applyProcessingOrder,
  buildEpicAutoTask,
  resolveStatusIssues,
  runBatch,
  admissionGates,
  loadGateActions,
  runStatus,
  readBoardStatusesFromDisk,
  selectionRunKey,
  readResumeWorktreesFromDisk,
  resolveWorktreeHookFromDisk,
  resolveRunWorktreeHook,
  runPrerequisiteErrors,
  noTrackerRefusal,
  execSafe,
  main
};

// ─── Module Guard ───
// After the exports (#3680): buildConcurrentRun calls through module.exports,
// which must be assigned before main() can reach it.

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
