#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Post-run audit for /work: rule 08 Step 6a, run at the end of every epic and
 *   branch tracker run, flag or not (#4529). Performs these audits:
 *   (1) Commit density — warning if commit count < (AC count / 3) across sub-issues
 *   (2) AC checkbox — blocking if any sub-issue has unchecked - [ ] boxes in its body
 *   (4) Announcement pairing — warning if a sub-issue has a work-completed with no
 *       work-started recorded, or an announcement composed but never dispatched (#2790)
 *   (5) Doc judgment — warning if an open sub-issue's body has no `**Doc judgment:**`
 *       line, the record /work Step 3b writes (#3176)
 * Audit (3) test coverage is intentionally NOT handled here — that remains skill-delegated
 * to tdd-refactor-coverage-audit per the spec (#2318 AC7). The gap in the numbering is
 * deliberate: (3) is an established reference in the Step 6a spec, so the new audit takes
 * the next number rather than renumbering it.
 *
 * Usage: node nonstop-audit.js --issue <N> [--processed <N,...>] [--finish-only <N,...>] [--carried <N,...>]
 *   (USAGE below; --help prints it). The file keeps its name, which every caller invokes.
 *
 * Output (JSON envelope on stdout):
 *   { ok, issueNumber, audits: { commitDensity:       { status, commitCount, acCount, threshold, message },
 *                                acCheckbox:          { status, unchecked: [{ subIssue, uncheckedCount }], message },
 *                                announcementPairing: { status, missingOpener, missingCloser, unrecorded,
 *                                                       undispatched, skipped, caveats, message },
 *                                docJudgment:         { status, missing: [N], message },
 *                                gateDecisions:       { status, missing: [N],
 *                                                       acceptedEarlier: [{ issue, invocation, source, sessionPid }],
 *                                                       message } },
 *     (acceptedEarlier `source`: earlier-invocation | current-window-other-session | own-run)
 *     warnings: [string], blocks: [string] }
 *
 * Only (2) can populate `blocks`. (1), (4) and (5) are advisory — (4) audits a channel that
 * gates nothing, and an audit stricter than the thing it audits is a gate by the back door.
 *
 * Exit codes: 0 = ok or warnings only; 1 = blocking audit failed; 2 = bad args; 3 = query failed
 */

const { execSync } = require('child_process');
const { issueRefGrepPattern } = require('./lib/issue-ref-match.js');
const { computeFenceMask, scanCheckboxes } = require('./lib/checkbox-scan.js');
const { readLedger, reconcile: reconcileLedger, invocationWindow, normalizeSessionPid } = require('./lib/announce-ledger.js');
const { isIssueNumber } = require('./lib/input-validation.js');

/** The CLI usage (#4529): the post-run audit every epic and branch tracker run ends with. */
const USAGE = [
  'nonstop-audit.js — the post-run audit (rule 08 Step 6a) at the end of every epic and branch tracker run.',
  '',
  'Usage: node nonstop-audit.js --issue <N> [--processed <N,...>] [--finish-only <N,...>] [--carried <N,...>]',
  '  --issue        the epic or branch tracker the run was given',
  '  --processed    the sub-issues this run processed (omitted: every child)',
  '  --finish-only  a resumed run\'s finish-only members',
  '  --carried      members a rebuilt run state carried from before the rebuild',
  '',
  'Prints a JSON envelope { ok, issueNumber, audits, warnings, blocks }.',
  'Exit codes: 0 ok or warnings only; 1 a blocking audit failed; 2 bad args; 3 query failed.',
  'Bad args: an unknown argument, a flag with no value, or a list entry that is not an issue number.',
].join('\n');

/**
 * The issue numbers of a comma-separated list, `#` optional, or null when any
 * entry is not one (#4599). Never a shorter list: audit() reads the list as the
 * whole scope, so a dropped entry is a sub-issue no audit looks at.
 */
function parseIssueList(raw) {
  const entries = String(raw).split(',').map((s) => s.trim().replace(/^#/, ''));
  return entries.every(isIssueNumber) ? entries.map(Number) : null;
}

/**
 * The list flags and the key each fills:
 *   --processed   the sub-issues this run processed; omitted → every child (#3271)
 *   --finish-only a resumed run's finish-only members, concurrencyPlan.finishOnly (#4104)
 *   --carried     the members a rebuilt rolling state carried from before the rebuild (#4272)
 */
const LIST_FLAGS = { '--processed': 'processed', '--finish-only': 'finishOnly', '--carried': 'carried' };

function parseArgs(argv) {
  const out = { issue: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const isList = Object.prototype.hasOwnProperty.call(LIST_FLAGS, arg);
    // #4599: a skipped argument narrows or empties the audited set, and an
    // empty set passes every audit — so nothing is skipped over.
    if (arg !== '--issue' && !isList) return { error: `Unknown argument: ${arg}` };
    const value = argv[++i];
    if (!value || value.startsWith('--')) return { error: `${arg} requires a value.` };
    if (!isList) {
      // Not parseInt: it reads `12abc` as 12 and lets -5 past the guard below.
      out.issue = isIssueNumber(value) ? Number(value) : null;
      continue;
    }
    const list = parseIssueList(value);
    if (list === null) return { error: `${arg} takes a comma-separated list of issue numbers; got "${value}".` };
    out[LIST_FLAGS[arg]] = list;
  }
  if (!out.issue) {
    return { error: 'Missing or invalid --issue <number> argument.' };
  }
  return out;
}

function listSubIssues(parentIssue, execFn = execSync) {
  const raw = execFn(`gh pmu sub list ${parentIssue} --json`, { encoding: 'utf8' });
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) return parsed;
  // #2361 — gh pmu sub list --json returns { issue, children: [...] }. Prior
  // code read parsed.items and silently dropped every sub-issue. Accept
  // children first; keep items as a backward-compat fallback.
  return parsed.children || parsed.items || [];
}

function fetchIssue(issueNumber, execFn = execSync) {
  const raw = execFn(`gh pmu view ${issueNumber} --json=body`, { encoding: 'utf8' });
  return JSON.parse(raw);
}

function countCommitsForIssue(issueNumber, execFn = execSync) {
  // Boundary-anchored (#2467): an unbounded grep inflated per-sub-issue commit
  // counts with unrelated issues' commits, masking genuine low-commit-density
  // warnings — the audit reported healthy numbers it had not earned.
  const raw = execFn(`git log --grep="${issueRefGrepPattern(issueNumber)}" --pretty=format:"x"`, { encoding: 'utf8' });
  if (!raw) return 0;
  return raw.split('\n').filter(Boolean).length;
}

// Phase tokens permitted in the "→ GATE: <phase>" annotation (#2508).
//
// Mirrors `phaseFeasibility.gatePhases` in
// `.claude/metadata/ac-feasibility-prompts.json`. Pinned here rather than read
// at runtime: this helper is symlinked into user projects and resolves from its
// real path, so a relative read of `.claude/metadata/` is not dependable there.
// `tests/scripts/shared/nonstop-audit.test.js` asserts the two lists match, so
// drift fails CI rather than silently narrowing the exemption.
//
// Every token added here widens the Step 4b force-move exemption. Keep it short.
const GATE_PHASES = ['review', 'release'];

const GATE_ANNOTATION = new RegExp(`→\\s*GATE:\\s*(?:${GATE_PHASES.join('|')})\\b`, 'i');

// An unchecked box that is open *by design* rather than unfinished. Two
// annotations qualify, and the shared discipline is narrowness: each matches a
// specific, structured marker, so no unfinished AC can be relabeled past the
// gate by rewording it.
//
//   → QA: #N          (#2477 / #2472) — closure deferred to a QA sub-issue
//   → GATE: <phase>   (#2508)         — condition resolves after in_review
//
// Adding a third requires the same treatment: a structured marker with a closed
// token set, not a free-text convention.
function isIntentionallyOpenGate(line) {
  return /→\s*QA:\s*#\d+/.test(line) || GATE_ANNOTATION.test(line);
}

// #2600: both counts read through the shared fence-aware scanner. This audit
// returns status "fail" and BLOCKS the epic in_review move, so a fenced
// checkbox did not merely miscount here — it halted an epic on a quotation.
// The gate annotation lives in the criterion text, so testing box.text is
// equivalent to testing the whole line.
function countUncheckedAcs(body) {
  if (!body) return 0;
  return scanCheckboxes(body)
    .filter((box) => !box.checked && !isIntentionallyOpenGate(box.text))
    .length;
}

function countTotalAcs(body) {
  if (!body) return 0;
  return scanCheckboxes(body).length;
}

function auditCommitDensity(totalCommits, totalAcs) {
  const threshold = Math.ceil(totalAcs / 3);
  if (totalAcs === 0) {
    return {
      status: 'skip', commitCount: totalCommits, acCount: 0, threshold: 0,
      message: 'No ACs found across sub-issues — commit density audit skipped.'
    };
  }
  const pass = totalCommits >= threshold;
  return {
    status: pass ? 'pass' : 'warn',
    commitCount: totalCommits,
    acCount: totalAcs,
    threshold,
    message: pass
      ? `Commit density OK (${totalCommits} commits for ${totalAcs} ACs, threshold ${threshold}).`
      : `Low commit density: ${totalCommits} commits for ${totalAcs} ACs (threshold ${threshold}). Warning only — does not block.`
  };
}

function auditAcCheckbox(subIssuesWithBodies) {
  const unchecked = [];
  for (const { number, body } of subIssuesWithBodies) {
    const n = countUncheckedAcs(body);
    if (n > 0) unchecked.push({ subIssue: number, uncheckedCount: n });
  }
  if (unchecked.length === 0) {
    return { status: 'pass', unchecked: [], message: 'All sub-issue ACs are checked.' };
  }
  return {
    status: 'fail',
    unchecked,
    message: `Unchecked ACs found in ${unchecked.length} sub-issue(s) — require Step 4 completion before moving the epic.`
  };
}

// #2361 AC2 — per-sub-issue commit-density audit. Each sub-issue is audited
// against its own AC count; aggregate totals are retained for backward
// compatibility with older callers.
function auditCommitDensityPerSubIssue(details, countFn) {
  const perSubIssue = [];
  for (const d of details) {
    const acs = countTotalAcs(d.body);
    if (acs === 0) continue;
    const commits = countFn(d.number);
    const threshold = Math.ceil(acs / 3);
    perSubIssue.push({
      subIssue: d.number,
      commits,
      acs,
      threshold,
      status: commits >= threshold ? 'pass' : 'warn'
    });
  }
  return perSubIssue;
}

/**
 * Audit (3) — announcement pairing (#2790).
 *
 * WHAT IT ANSWERS, and what it deliberately does not. Symptom 1 of #2790 was a
 * `work-completed` for sub-issue #1165 with no matching `work-started`, among
 * twelve sub-issues of one `--nonstop` run. Nothing reported it on either side.
 * #2674 makes the receiving side structurally unable to say which of three
 * things happened — never composed, composed and the send failed, or delivered
 * and dropped — because all three arrive as the same silence.
 *
 * The SENDER can separate the first two, and this audit is where that surfaces.
 * It reads the local ledger, not the network, and claims nothing about
 * delivery.
 *
 * ADVISORY, never blocking. The channel it audits gates nothing by design; an
 * audit that halted an epic over a missing announcement would make an advisory
 * channel a gate — the property every other line in this subsystem protects.
 * So it joins `commitDensity` in `warnings`, never `blocks`.
 *
 * `skip` is a first-class outcome, not a degraded `pass`. A project with
 * messaging disabled records nothing, and reporting twelve dropped openers
 * there would get the whole audit ignored — which costs more than the gap it
 * reports. No ledger file at all means the question was never asked.
 */
function isReviewStateDecision(e) {
  return !!e && e.event === 'gate-decision' && e.gate === 'review-state' && Array.isArray(e.issues);
}

/**
 * The `work-invocation` that opens this run's window, mirroring
 * `invocationWindow`: this session's latest when its pid is known and has one,
 * else the root's latest (#4188). Null when the root has none.
 */
function currentInvocation(forRoot, sessionPid) {
  const isInv = (e) => e.event === 'work-invocation';
  const mine = sessionPid == null ? [] : forRoot.filter((e) => isInv(e) && e.sessionPid === sessionPid);
  const pool = mine.length ? mine : forRoot.filter(isInv);
  return pool.length ? pool[pool.length - 1] : null;
}

/**
 * The latest Review-State Gate decision for `issue` under `root`, in any
 * window and any session (#4104). The ledger interleaves concurrent sessions,
 * so a decision is credited to the latest invocation before it **in its own
 * session** (its `sessionPid`), falling back to the root's latest before it
 * when its session has none or the pid is unrecorded. A decision positioned
 * after this run's invocation is not an earlier invocation's: it is another
 * session's decision inside this run's window (session narrowing dropped it),
 * and is named `current-window-other-session`. A decision with no invocation
 * before it belongs to no window: null.
 */
function findEarlierDecision(entries, root, issue, sessionPid) {
  const forRoot = (Array.isArray(entries) ? entries : []).filter((e) => e && e.root === root);
  const current = currentInvocation(forRoot, sessionPid);
  const currentAt = current ? forRoot.indexOf(current) : -1;
  let found = null;
  forRoot.forEach((e, i) => {
    if (!isReviewStateDecision(e) || !e.issues.includes(issue)) return;
    const before = forRoot.slice(0, i).filter((x) => x.event === 'work-invocation');
    const own = e.sessionPid == null ? [] : before.filter((x) => x.sessionPid === e.sessionPid);
    const opened = (own.length ? own : before).pop();
    if (!opened) return;
    found = {
      invocation: opened,
      source: currentAt !== -1 && i > currentAt ? 'current-window-other-session' : 'earlier-invocation',
      sessionPid: e.sessionPid == null ? null : e.sessionPid,
    };
  });
  return found;
}

/**
 * Audit (6) — per-sub-issue gate decisions (#3271). Step 3 records each
 * Review-State Gate decision in the ledger (record-only `gate-decision`);
 * Step 5 overwrites status, so without the record a skipped gate left no
 * trace. Names each processed sub-issue with no recorded decision. WARNING
 * only, like (1), (4) and (5).
 *
 * Only this run's decisions count (#3294 F7): the ledger is never cleared, so
 * a decision from an earlier — say, halted — run would otherwise pass a
 * sub-issue whose gate did not fire this time. The window is the one
 * `findGateDecision` reads: after the latest `work-invocation` for `root`,
 * narrowed to this session when its pid is known and has an invocation of its
 * own — a run finished in a restarted session reads the root's latest
 * invocation instead (#4188).
 *
 * A finish-only member of a resumed `--concurrent` run (#4104,
 * `concurrencyPlan.finishOnly`) gets Steps 4–5 only — its gate fired in the
 * invocation that worked it, now outside the window. For those members alone
 * every invocation for `root` is searched and the latest decision found counts; each one passed
 * that way is listed in `acceptedEarlier` with the invocation of its own session,
 * its `source` and the deciding session's pid (`findEarlierDecision`).
 *
 * A member carried across a rebuild of the rolling state (#4272, the run
 * state's `carried`) was processed before the rebuild, by an invocation the
 * rebuild's own `work-invocation` closed, so it is searched the same way and
 * named apart from the finish-only members.
 *
 * A sub-issue worked alone with `/work N` (#4558) recorded its decision under
 * its own number as root, which no search under `root` finds. Any sub-issue
 * still undecided falls back to the latest decision under its own root,
 * credited to the invocation before it the same way, listed in `acceptedEarlier`
 * with source `own-run` and named apart in the message. The ledger is never
 * cleared, so this accepts that run's decision whenever it was recorded: the
 * pass is named, never silent, so a stale one can be seen.
 */
function auditGateDecisions(subIssueNumbers, entries, { root, sessionPid = null, finishOnly = [], carried = [] } = {}) {
  const decided = new Set();
  for (const e of invocationWindow({ entries, root, sessionPid })) {
    if (isReviewStateDecision(e)) {
      for (const n of e.issues) decided.add(n);
    }
  }
  const finishing = new Set(Array.isArray(finishOnly) ? finishOnly : []);
  const carriedSet = new Set(Array.isArray(carried) ? carried : []);
  const acceptedEarlier = [];
  const missing = [];
  const fromRebuild = new Set();
  for (const n of subIssueNumbers) {
    if (decided.has(n)) continue;
    const earlier = finishing.has(n) || carriedSet.has(n) ? findEarlierDecision(entries, root, n, sessionPid) : null;
    // #4558: a story worked alone with `/work N` recorded its decision under its own root.
    const ownRun = !earlier && n !== root ? findEarlierDecision(entries, n, n, sessionPid) : null;
    const found = earlier || (ownRun && { ...ownRun, source: 'own-run' });
    if (found) {
      acceptedEarlier.push({ issue: n, invocation: found.invocation.ts || null, source: found.source, sessionPid: found.sessionPid });
      if (earlier && !finishing.has(n)) fromRebuild.add(n);
    } else missing.push(n);
  }
  const verdict = missing.length
    ? `No Review-State Gate decision recorded for ${missing.map((n) => `#${n}`).join(', ')} — the per-sub-issue gate may not have run. Warning only — does not block.`
    : 'Every processed sub-issue has a recorded Review-State Gate decision.';
  // #4104, #4558: a pass outside the window is named for where its decision came from, never silent.
  const at = (a) => a.invocation || 'an unrecorded time';
  const describe = (a) => {
    if (a.source === 'current-window-other-session') {
      return `#${a.issue} on a decision recorded in this run's window by another session (pid ${a.sessionPid == null ? 'unrecorded' : a.sessionPid})`;
    }
    if (a.source === 'own-run') return `#${a.issue} on the decision recorded by its own /work ${a.issue} invocation of ${at(a)}`;
    return `#${a.issue} on the decision recorded by the invocation of ${at(a)}`;
  };
  const named = (label, list) => (list.length ? ` ${label}, accepted on a decision outside this session's window: ${list.map(describe).join('; ')}.` : '');
  const ownRuns = acceptedEarlier.filter((a) => a.source === 'own-run');
  const fromRoot = acceptedEarlier.filter((a) => a.source !== 'own-run');
  const accepted = named('Finish-only', fromRoot.filter((a) => !fromRebuild.has(a.issue)))
    + named('Carried across a rebuild of the run state', fromRoot.filter((a) => fromRebuild.has(a.issue)))
    + named('Decided in its own /work run', ownRuns);
  return {
    status: missing.length ? 'warn' : 'pass',
    missing,
    acceptedEarlier,
    message: verdict + accepted,
  };
}

function auditAnnouncementPairing(subIssueNumbers, ledgerFn, reconcileFn, workEnabled = false) {
  if (typeof ledgerFn !== 'function') {
    return { status: 'skip', message: 'Announcement pairing not audited — no ledger reader supplied.' };
  }

  let read;
  try {
    read = ledgerFn();
  } catch (err) {
    // The other two audits must still render. A ledger that cannot be read is
    // this audit failing, not the epic failing.
    return {
      status: 'skip',
      message: `Announcement pairing not audited — the ledger could not be read (${err && err.message ? err.message : 'unknown'}).`,
    };
  }

  if (!read || read.exists === false) {
    return {
      status: 'skip',
      message: 'Announcement pairing not audited — no announcement ledger in this working directory '
        + '(peer messaging may be disabled, or this run predates the ledger).',
    };
  }

  const result = reconcileFn({ entries: read.entries, issues: subIssueNumbers, workEnabled });
  return {
    status: result.ok ? 'pass' : 'warn',
    missingOpener: result.missingOpener,
    missingCloser: result.missingCloser,
    unrecorded: result.unrecorded,
    undispatched: result.undispatched,
    // #2990: shouldSend:false compositions, recorded `skipped` at composition
    // time. Never a warning; reported so an all-skipped run reads clean.
    skipped: result.skipped || [],
    caveats: result.caveats,
    message: result.message,
  };
}

// A `**Doc judgment:**` line outside a code fence — the record /work Step 3b
// writes, `none — <reason>` or a doc path (#3176). Fenced lines are quotation.
const DOC_JUDGMENT_LINE = /^\s*\*\*Doc judgment:\*\*\s*\S/;

function hasDocJudgment(body) {
  const lines = String(body || '').split('\n');
  const fenced = computeFenceMask(lines);
  return lines.some((line, i) => !fenced[i] && DOC_JUDGMENT_LINE.test(line));
}

/**
 * Audit (5) — doc judgment (#3176).
 *
 * Step 3b leaves no evidence when its answer is "no doc", so a skipped
 * judgment read the same as a negative one. It now writes a
 * `**Doc judgment:**` line into the sub-issue body; this names each processed
 * sub-issue without one. WARNING only, like (1) and (4): it audits a record,
 * and the record's absence does not make the work wrong.
 *
 * A CLOSED sub-issue was finished by an earlier run, before the line existed,
 * and backfilling it is out of scope, so only open sub-issues are audited.
 * An entry with no `state` is treated as processed.
 */
function auditDocJudgment(details) {
  const missing = details
    .filter((d) => String(d.state || '').toUpperCase() !== 'CLOSED')
    .filter((d) => !hasDocJudgment(d.body))
    .map((d) => d.number);
  return {
    status: missing.length ? 'warn' : 'pass',
    missing,
    message: missing.length
      ? `No **Doc judgment:** line on ${missing.map((n) => `#${n}`).join(', ')} — Step 3b recorded no judgment. Warning only — does not block.`
      : 'Every processed sub-issue records a Doc judgment.',
  };
}

function audit({ issueNumber, listFn, fetchFn, countFn, ledgerFn, reconcileFn, processed, workEnabled = false, sessionPid = null, finishOnly = [], carried = [] }) {
  // #3271: audit what this run processed. Every child included closed ones and
  // skipped qa-required members the run never touched, so audits (2) and (5)
  // flagged work nobody was asked to do. Omitted → every child, as before.
  const scope = Array.isArray(processed) ? new Set(processed) : null;
  const subIssues = listFn(issueNumber).filter((s) => !scope || scope.has(s.number || s.num));
  if (!subIssues.length) {
    return {
      ok: true,
      issueNumber,
      audits: {
        commitDensity: { status: 'skip', message: 'No sub-issues — audit skipped.' },
        acCheckbox: { status: 'skip', unchecked: [], message: 'No sub-issues — audit skipped.' }
      },
      warnings: [],
      blocks: []
    };
  }

  const details = subIssues.map(s => {
    const num = s.number || s.num;
    const full = fetchFn(num);
    return { number: num, body: full.body || '', state: s.state };
  });

  const totalAcs = details.reduce((sum, d) => sum + countTotalAcs(d.body), 0);
  const totalCommits = details.reduce((sum, d) => sum + countFn(d.number), 0);

  const aggregate = auditCommitDensity(totalCommits, totalAcs);
  const perSubIssue = auditCommitDensityPerSubIssue(details, countFn);
  const anyWarn = perSubIssue.some(r => r.status === 'warn');
  const commitDensity = {
    ...aggregate,
    perSubIssue,
    status: aggregate.status === 'skip' ? 'skip' : (anyWarn ? 'warn' : 'pass')
  };

  const acCheckbox = auditAcCheckbox(details);
  // Read once, shared by (4) and (6); a throwing reader is (4)'s skip, as before.
  let ledgerRead = null;
  const cachedLedgerFn = typeof ledgerFn === 'function'
    ? () => (ledgerRead = ledgerRead || ledgerFn())
    : undefined;
  const announcementPairing = auditAnnouncementPairing(
    details.map((d) => d.number),
    cachedLedgerFn,
    reconcileFn || reconcileLedger,
    workEnabled
  );
  const docJudgment = auditDocJudgment(details);
  // Only a caller that names its processed set records gate decisions (#3271);
  // an older caller's ledger holds none, so (6) is skipped rather than warning on all.
  // Two skip causes, two messages (#3294 F27): a caller that passed no
  // --processed is not a working directory with no ledger.
  let gateDecisions;
  if (!scope) {
    gateDecisions = { status: 'skip', missing: [], acceptedEarlier: [], message: 'Gate decisions not audited — --processed was not passed, so the gate decisions of this run cannot be told from earlier ones.' };
  } else if (!ledgerRead || ledgerRead.exists === false) {
    gateDecisions = { status: 'skip', missing: [], acceptedEarlier: [], message: 'Gate decisions not audited — no ledger in this working directory.' };
  } else {
    gateDecisions = auditGateDecisions(details.map((d) => d.number), ledgerRead.entries, { root: issueNumber, sessionPid, finishOnly, carried });
  }

  const warnings = [];
  const blocks = [];
  for (const r of perSubIssue) {
    if (r.status === 'warn') {
      warnings.push(`#${r.subIssue}: Low commit density (${r.commits} commits for ${r.acs} ACs, threshold ${r.threshold}). Warning only — does not block.`);
    }
  }
  if (announcementPairing.status === 'warn') {
    warnings.push(announcementPairing.message);
    for (const c of announcementPairing.caveats || []) warnings.push(c);
  }
  if (docJudgment.status === 'warn') warnings.push(docJudgment.message);
  if (gateDecisions.status === 'warn') warnings.push(gateDecisions.message);
  if (acCheckbox.status === 'fail') blocks.push(acCheckbox.message);

  return {
    ok: blocks.length === 0,
    issueNumber,
    audits: { commitDensity, acCheckbox, announcementPairing, docJudgment, gateDecisions },
    warnings,
    blocks
  };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE + '\n');
    process.exit(0);
  }
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(args.error + '\n');
    process.exit(2);
  }
  try {
    // groups.work decides whether a processed child with no events is a
    // finding (#3271): off means nothing was meant to be recorded.
    let workEnabled = true;
    try {
      const { readCrossSessionConfig } = require('./lib/cross-session-config.js');
      const resolved = readCrossSessionConfig(process.cwd());
      workEnabled = !!(resolved && resolved.groups && resolved.groups.work);
    } catch (_e) { /* unreadable config: keep the strict default */ }
    const result = audit({
      issueNumber: args.issue,
      listFn: (n) => listSubIssues(n),
      fetchFn: (n) => fetchIssue(n),
      countFn: (n) => countCommitsForIssue(n),
      ledgerFn: () => readLedger({ cwd: process.cwd(), includeRecordOnly: true }),
      processed: args.processed,
      finishOnly: args.finishOnly,
      carried: args.carried,
      workEnabled,
      sessionPid: normalizeSessionPid(process.env.CLAUDE_PID)
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok ? 0 : 1);
  } catch (e) {
    process.stderr.write(e.message + '\n');
    process.exit(3);
  }
}

if (require.main === module) main();

module.exports = {
  GATE_PHASES,
  USAGE,
  parseArgs,
  countUncheckedAcs,
  countTotalAcs,
  auditCommitDensity,
  auditCommitDensityPerSubIssue,
  auditAcCheckbox,
  auditAnnouncementPairing,
  auditDocJudgment,
  auditGateDecisions,
  hasDocJudgment,
  audit,
  fetchIssue,
  listSubIssues
};
