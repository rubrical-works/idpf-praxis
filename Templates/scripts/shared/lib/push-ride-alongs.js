#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 *
 * Which other issues' commits a `/done` push would carry (#3640).
 *
 * `/done` Step 2.4 is a bare `git push`: closing one issue publishes every
 * unpushed commit on the branch — other issues still In review, a peer
 * session's work, commits with no `Refs #N` at all. This helper groups
 * `@{u}..HEAD` by issue so `/done` can show the ride-alongs and ask before the
 * first Done move, while stopping still leaves every issue as it was.
 *
 * ANCHORING IS INHERITED. Candidates are proposed by a loose scan and each is
 * CONFIRMED through `issueRefRegExp()`, the in-process twin of
 * `issueRefGrepPattern()`: the shared boundary rule that stops `#245`
 * matching `#2453` (#2467, #2753) — the same propose/confirm split as
 * `announcement-issues.js`, never a third matcher. The confirm step buckets
 * the one range read in code (#4028); it used to spawn one
 * `git log <range> --grep` per candidate.
 *
 * NEVER THROWS. No upstream is a reported outcome (`upstream: false`); a git
 * failure is `ok: false` with `error`. Either way `hasRideAlongs` is false, so
 * a caller that only reads that field falls back to today's behavior.
 *
 * Node built-ins and relative `shared/lib` requires only (runtime dependency
 * contract, `04-deployment-awareness.md`).
 *
 * The result also carries `sweep` (#3775): the last `/work --nonstop`
 * end-of-run sweep verdict recorded on the branch tracker, with `warn` set when
 * it failed for an issue in the set (`--no-board` skips it: no gh call).
 *
 * `set` (#4295) is the issue set `/done` hands to `done-preamble.js --check`:
 * the push is all or nothing, so the gate covers every issue it publishes.
 *
 * CLI: node push-ride-alongs.js --issues 3640,3641 [--no-board]
 */

'use strict';

const { execFileSync } = require('child_process');
// #4090: a mutating gh inside an idpf-implementer run is refused before it spawns.
const { guardGhArgs } = require('./gh.js');
const { issueRefRegExp } = require('./issue-ref-match.js');

const KEYWORDS = ['Refs', 'Fixes', 'Closes'];
const TIMEOUT_MS = 10000;
const RANGE = '@{u}..HEAD';

function defaultRunGit(args, cwd) {
  return execFileSync('git', args, {
    cwd: cwd || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: TIMEOUT_MS,
  });
}

function defaultRunGh(args) {
  guardGhArgs(args, { spawnFns: [execFileSync], source: 'push-ride-alongs.js' });
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 });
}

const toIssues = (list) => [...new Set((list || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];

/**
 * Group the unpushed commits by `Refs`/`Fixes`/`Closes #N`.
 *
 * @param {{ issues: number[], cwd?: string, runGit?: Function }} opts
 * @returns {{ ok: boolean, upstream: boolean, reason?: string, error?: string,
 *   named: Array<{issue, count, shas}>, others: Array<{issue, count, shas}>,
 *   unreferenced: Array<{sha, short, subject}>, set: number[], hasRideAlongs: boolean }}
 *   Commits are oldest first. A commit naming several issues is in each group.
 *   `set` (#4295) is every issue the push publishes — the named issues in
 *   argument order, then each other issue with a commit in the range — the
 *   set `/done` gates as one. An unreferenced commit belongs to no member.
 */
function groupUnpushedCommits(opts = {}) {
  const runGit = typeof opts.runGit === 'function' ? opts.runGit : defaultRunGit;
  const issues = toIssues(opts.issues);
  // #4295: with no range to read, the set is the named issues alone.
  const empty = { named: [], others: [], unreferenced: [], set: issues, hasRideAlongs: false };

  // A git fault (not a repository, git missing, timeout) is not "no upstream".
  try {
    runGit(['rev-parse', '--git-dir'], opts.cwd);
  } catch (e) {
    return { ok: false, upstream: false, error: String((e && e.message) || e).split('\n')[0], ...empty };
  }
  // The range the push publishes. With no upstream it is the merge-base with
  // the default branch — the range pre-push-tests.js resolvePushRange tests,
  // from the same refs (#4295 review) — so every issue whose commits that
  // push carries is in the set; with no merge-base either, the named issues.
  let range = RANGE;
  let upstream = true;
  let reason;
  try {
    runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], opts.cwd);
  } catch {
    const { DEFAULT_BRANCH_REFS } = require('./pre-push-tests.js');
    let base = null;
    for (const ref of DEFAULT_BRANCH_REFS) {
      try {
        base = String(runGit(['merge-base', 'HEAD', ref], opts.cwd)).trim() || null;
      } catch {
        base = null;
      }
      if (base) break;
    }
    if (!base) return { ok: true, upstream: false, reason: 'no-upstream', ...empty };
    range = `${base}..HEAD`;
    upstream = false;
    reason = 'merge-base';
  }

  let commits;
  const candidates = new Set(issues);
  const confirmed = new Map();
  try {
    const raw = runGit(['log', range, '--reverse', '--no-merges', '--format=%H%x1f%s%x1f%B%x1e'], opts.cwd);
    commits = String(raw).split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
      const [sha, subject, body] = r.split('\x1f');
      return { sha: sha.trim(), subject, body: body || '' };
    });
    // PROPOSE: the scan decides nothing. Same case and spacing as the
    // confirm pattern, so a proposal the confirm step cannot match is never
    // made (`refs #200` is unreferenced, not a misgrouped ride-along).
    const scan = /\b(?:Refs|Fixes|Closes) #(\d+)/g;
    for (const c of commits) {
      let m;
      while ((m = scan.exec(c.body)) !== null) candidates.add(Number(m[1]));
    }
    // CONFIRM through the shared, boundary-anchored rule, against the
    // messages already read: no per-candidate git spawn (#4028).
    // One failed confirmation must not discard the rest (#4028 review), as
    // in announcement-issues.js: a candidate the shared rule cannot
    // validate — an oversized digit run whose String() is '1e+21' — is
    // skipped, so it confirms no commit and never invents a group.
    for (const n of candidates) {
      let re;
      try {
        re = issueRefRegExp(String(n), { keywords: KEYWORDS });
      } catch {
        continue;
      }
      confirmed.set(n, new Set(commits.filter((c) => re.test(c.body)).map((c) => c.sha)));
    }
  } catch (e) {
    return { ok: false, upstream, ...(reason ? { reason } : {}), error: String((e && e.message) || e).split('\n')[0], ...empty };
  }

  const groupFor = (n) => {
    const hit = confirmed.get(n) || new Set();
    const shas = commits.filter((c) => hit.has(c.sha)).map((c) => c.sha);
    return { issue: n, count: shas.length, shas };
  };
  const named = issues.map(groupFor);
  const others = [...candidates].filter((n) => !issues.includes(n)).sort((a, b) => a - b)
    .map(groupFor).filter((g) => g.count > 0);
  const referenced = new Set([...confirmed.values()].flatMap((s) => [...s]));
  const unreferenced = commits.filter((c) => !referenced.has(c.sha))
    .map((c) => ({ sha: c.sha, short: c.sha.slice(0, 7), subject: c.subject }));

  // #4295: the set /done gates as one — every issue the push publishes.
  const set = [...issues, ...others.map((g) => g.issue)];
  return { ok: true, upstream, ...(reason ? { reason } : {}), named, others, unreferenced, set, hasRideAlongs: others.length > 0 || unreferenced.length > 0 };
}

/**
 * Add each other issue's title and board status, for the report. No subset
 * is offered for completion (#4295): every member of the set is gated, and
 * one that is not In review fails the gate for the whole push.
 *
 * @param {object} grouped `groupUnpushedCommits()` result
 * @param {{ runGh?: Function }} [deps]
 */
function describeRideAlongs(grouped, deps = {}) {
  const runGh = typeof deps.runGh === 'function' ? deps.runGh : defaultRunGh;
  const warnings = [];
  const others = (grouped.others || []).map((g) => {
    let title = null;
    let status = null;
    try {
      const v = JSON.parse(runGh(['pmu', 'view', String(g.issue), '--json=title,status']));
      title = v.title || null;
      status = v.status || null;
    } catch (e) {
      warnings.push(`#${g.issue}: title and status unreadable — ${String((e && e.message) || e).split('\n')[0]}`);
    }
    return { ...g, title, status };
  });
  return { ...grouped, others, warnings };
}

/**
 * The last `/work --nonstop` end-of-run sweep verdict for this issue set
 * (#3775): `/work` records it on the branch tracker as a sweep-verdict marker
 * comment (`work-preamble.js` buildSweepVerdictMarker), and the newest marker
 * wins, so a later passing sweep clears a failure. `warn` is true only for a
 * failed verdict covering at least one issue in the set.
 *
 * NEVER THROWS: no tracker or unreadable comments is `checked: false` with a
 * `reason` — reported, never read as a pass, and never a warning.
 *
 * @param {{ issues: number[], runGh?: Function, resolveTracker?: Function }} opts
 */
function readSweepVerdict(opts = {}) {
  const issues = toIssues(opts.issues);
  const runGh = typeof opts.runGh === 'function' ? opts.runGh : defaultRunGh;
  const resolveTracker = typeof opts.resolveTracker === 'function'
    ? opts.resolveTracker
    : () => require('./active-label.js').getTrackerForBranch();
  const quiet = { warn: false, message: null, failing: [] };
  let tracker = null;
  try {
    tracker = resolveTracker();
  } catch {
    tracker = null;
  }
  if (!tracker) return { checked: false, reason: 'no-tracker', ...quiet };
  let comments;
  try {
    comments = JSON.parse(runGh(['issue', 'view', String(tracker), '--json', 'comments'])).comments;
    // A response with no comments array is unreadable, never "nothing recorded".
    if (!Array.isArray(comments)) throw new Error('response carries no comments array');
  } catch (e) {
    return { checked: false, reason: 'comments-unreadable', tracker, error: String((e && e.message) || e).split('\n')[0], ...quiet };
  }
  const { parseLatestSweepVerdict } = require('../work-preamble.js');
  const v = parseLatestSweepVerdict(comments);
  if (!v) return { checked: true, tracker, verdict: null, ...quiet };
  const covered = v.issues.filter((n) => issues.includes(n));
  const warn = v.verdict === 'failed' && covered.length > 0;
  return {
    // #4316: the tested tree and suite commands, for pre-push-tests.js --sweep-verdict.
    checked: true, tracker, verdict: v.verdict, issues: v.issues, covered, failing: v.failing, tree: v.tree, suites: v.suites, warn,
    message: warn
      ? `The last /work verification sweep for ${covered.map((n) => `#${n}`).join(', ')} failed — failing tests: ${v.failing.join(', ')}. Pushing now publishes that failure to CI.`
      : null,
  };
}

/** Board status "In review", in any of the spellings done-preamble.js accepts. */
function isInReview(status) {
  return typeof status === 'string' && status.replace(/_/g, ' ').toLowerCase() === 'in review';
}

/**
 * CLI. `--issues` is required: without it every unpushed commit would read as
 * a ride-along. Returns the exit code; writes one JSON document to `out`.
 */
function main(argv, deps = {}) {
  const out = deps.out || process.stdout;
  const at = argv.indexOf('--issues');
  const issues = at >= 0 ? toIssues(String(argv[at + 1] || '').split(',')) : [];
  if (issues.length === 0) {
    out.write(`${JSON.stringify({ ok: false, error: '--issues <N,N,...> is required' })}\n`);
    return 1;
  }
  const grouped = groupUnpushedCommits({ issues, cwd: deps.cwd, runGit: deps.runGit });
  const noBoard = argv.includes('--no-board');
  const result = noBoard || !grouped.hasRideAlongs ? grouped : describeRideAlongs(grouped, deps);
  // #3775: the last end-of-run sweep verdict, so /done can name failing tests before it pushes.
  const sweep = noBoard
    ? { checked: false, reason: 'no-board', warn: false, message: null, failing: [] }
    : readSweepVerdict({ issues, runGh: deps.runGh, resolveTracker: deps.resolveTracker });
  out.write(`${JSON.stringify({ ...result, sweep }, null, 2)}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { KEYWORDS, groupUnpushedCommits, describeRideAlongs, readSweepVerdict, isInReview, main };
