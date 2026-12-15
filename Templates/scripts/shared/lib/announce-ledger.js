// Rubrical Works (c) 2026
/**
 * @framework-script 0.131.0
 *
 * Sender-side record of peer announcements, and the opener/closer
 * reconciliation over it (#2790).
 *
 * WHY THIS EXISTS. Symptom 1 of #2790 was a `work-completed` for sub-issue
 * #1165 with no matching `work-started`, among twelve sub-issues of one
 * `--nonstop` run. Nothing could say which side had failed: #2674 establishes
 * that dispatch is not delivery, so "the sender never composed an opener",
 * "the sender composed one and the send failed" and "the receiver held,
 * declined or expired it" are three different facts that reach an observer as
 * the same silence. The receiving side cannot separate them and never will —
 * the registry exposes no permission, mode or approval field.
 *
 * What CAN be separated is the first two from the third, and only the sender
 * is positioned to do it. This file is that record. It answers exactly one
 * question — did this working directory compose an opener for #N, and what
 * became of the send — and deliberately answers nothing about delivery, which
 * stays unknowable by design.
 *
 * WHY A FILE RATHER THAN THE ISSUE BODY. The record has to survive the run
 * that wrote it without mutating anything a human reads. An issue-body marker
 * would put advisory bookkeeping into the permanent record of what shipped,
 * and would need a `gh` round trip per event inside a sequence whose whole
 * contract is that it never blocks. A gitignored `.tmp-*` file costs an append.
 *
 * SCOPE, and it is the same shape as `/idpf-measure`'s tap. The file is
 * project-scoped with no per-session form, so every session in the working
 * directory appends to it. Reconciliation therefore names the session pids it
 * saw rather than pretending it isolated one — see `reconcile`.
 *
 * RECORD-ONLY ENTRIES (#2871). The review events are recorded too, so a
 * review announcement composed but never sent is as attributable as a /work
 * one — but they are never reconciled. They carry `recordOnly: true`, a
 * default read leaves them out, and `reconcile` ignores them even when handed
 * them, so the /work pairing audit reads exactly what it read before.
 *
 * Runtime dependency contract: Node built-ins only.
 */

const fs = require('fs');
const path = require('path');
const { runGitContended } = require('./merge-driver-config.js');

// Outside the working tree (#3455): a file change display picked the in-tree
// ledger up and printed raw rows into the transcript. Relative to the git
// COMMON dir, which every worktree of the project shares — a linked
// worktree's own `.git` is per-worktree, and would split the ledger.
const GIT_LEDGER_PATH = 'idpf/announce-ledger.jsonl';
// The working-tree path: the fallback where there is no git repository, and
// read as legacy in one (#3455). Outside the .tmp- namespace (#3063): the
// startup scratch sweep collects every .tmp-* file after 24h.
const LEDGER_FILENAME = '.claude/.announce-ledger.jsonl';
// The pre-#3063 name, still read. Never folded into the current file: an
// update is an appended row (#3346).
const LEGACY_LEDGER_FILENAME = '.tmp-announce-ledger.jsonl';

/**
 * The events this ledger tracks, and only these.
 *
 * Deliberately NOT `Object.values(EVENTS)` from `peer-announce.js`. The
 * pairing contract this file exists to check is the /work one — every opener
 * has exactly one closer, per sub-issue (#2699). The review and CI events have
 * their own pairing rules (`review-findings` is non-terminal, `armed` stopped
 * being terminal in #2716), so folding them in would give one reconciliation
 * three incompatible notions of "paired".
 */
const OPENER = 'work-started';
const CLOSER = 'work-completed';
const TRACKED_EVENTS = Object.freeze([OPENER, CLOSER]);

/**
 * Branch-operation notices (#2960): `/merge-branch`, `/prepare-beta`,
 * `/prepare-release` and `/destroy-branch` announce before their first
 * irreversible step. Record-only and non-pairing, like the review events: a
 * closer would have to fire on every abort path — a failed `gh pr merge`, a
 * declined `/destroy-branch` confirmation — and #2790 is the recorded case of a
 * closer skipped on exactly such a path.
 *
 * The one difference: a branch operation may run with no tracker issue, so an
 * entry may be keyed by `branch` instead. The /work events never may.
 */
const BRANCH_OPERATION_EVENTS = Object.freeze([
  'branch-merge-starting',
  'beta-starting',
  'release-starting',
  'branch-destroy-starting',
]);

/**
 * The /done push group (#2972). Record-only for the reason the review events
 * are: what they need is the record — composed, dispatch outcome, receipt —
 * not a pairing verdict. Their own "every opener has one closer" property is
 * `/done`'s single `groups.push` gate, which a ledger audit would restate
 * with a second, weaker definition.
 */
const PUSH_EVENTS = Object.freeze([
  'push-started',
  'ci-terminal',
  'ci-resolved',
  'push-rejected',
]);

/**
 * /work gate bookkeeping (#3271), record-only like the review events. A
 * `work-invocation` marks where one /work run on a root began for a session; a
 * `gate-decision` records a per-sub-issue Review-State or Pre-Work Status
 * decision. A `fix-attempt` records one automatic fix `/work --nonstop` made
 * instead of halting (#4035), so the attempt limit is counted by this store,
 * not by the session, and survives compaction. None is announced and none
 * enters the pairing.
 */
const GATE_EVENTS = Object.freeze(['work-invocation', 'gate-decision', 'fix-attempt', 'fix-attempt-commit']);

/**
 * Events recorded for attribution but never reconciled (#2871).
 *
 * `Construction/Design-Decisions/2026-09-06-announcement-integrity-seams.md`
 * declined one ledger reconciling every event, for the reason given above
 * TRACKED_EVENTS, and that decision stands: these are NOT added to it. What the
 * review events needed was the record — whether an announcement was composed
 * and what became of its send — not a pairing verdict with a meaning of
 * "paired" that does not fit them.
 */
const RECORD_ONLY_EVENTS = Object.freeze([
  'review-started',
  'review-passed',
  'review-findings',
  'review-resolved',
  ...BRANCH_OPERATION_EVENTS,
  ...PUSH_EVENTS,
  ...GATE_EVENTS,
]);

const DISPATCH_STATES = Object.freeze(['pending', 'sent', 'failed', 'skipped']);

/**
 * The RECEIPT axis (#2922), separate from dispatch and never folded into it.
 *
 * `dispatch: 'sent'` means the SendMessage call succeeded; it says nothing
 * about whether the receiver read the message (#2674). A receipt reply from a
 * live /overwatch is the one case where that becomes observable, and only
 * for that hop. `sent` + `unconfirmed` and `sent` + `received` are different
 * facts, so collapsing them would throw away the distinction this axis exists
 * to record.
 */
const RECEIPT_STATES = Object.freeze(['unconfirmed', 'received']);

/** Dispatch states that mean "this announcement did not go out". */
const NOT_DISPATCHED = Object.freeze(['pending', 'failed']);

/**
 * Dispatch states `record()` may write at composition time (#2990). `pending`
 * is a composition that is dispatchable and not yet closed out; `skipped` is
 * one that resolved `shouldSend: false` and so has nothing to close out. `sent`
 * and `failed` describe a send that has not happened when composing, so they
 * are refused here and reach an entry only through `updateDispatch`.
 */
const COMPOSITION_STATES = Object.freeze(['pending', 'skipped']);

/**
 * Where the ledger is written: under the git common dir, or in the working
 * tree when `cwd` is in no git repository. Resolved per call — never cached,
 * so a directory that becomes a repository is not held to the fallback. A
 * spawn error (a missing `cwd`, no git) is the no-repository case.
 *
 * Any other rev-parse failure still falls back — a transient one should not
 * lose the row — but says so (#3475): it recreates the in-tree file #3455
 * moved away from, so `warning` names the path and the git error, and
 * announce.js relays it. `git` is a test seam for the runner.
 * @returns {{path: string, warning: string|null}}
 */
function resolveLedgerPath(cwd = process.cwd(), { git } = {}) {
  const common = runGitContended(['rev-parse', '--git-common-dir'], cwd, undefined, git);
  if (common && !common.error && common.status === 0 && common.stdout) {
    // Relative to `cwd` from a main checkout, absolute from a linked worktree.
    return { path: path.join(path.resolve(cwd, common.stdout), GIT_LEDGER_PATH), warning: null };
  }
  const fallback = workingTreeLedgerPath(cwd);
  // No repository is decided from the filesystem, not git's stderr, whose
  // wording is localized; only ENOENT (no git, missing cwd) is a spawn error
  // meaning the same — a timeout (ETIMEDOUT) is a transient failure.
  const spawnMissing = common && common.error && common.error.code === 'ENOENT';
  if (spawnMissing || !insideGitCheckout(cwd)) return { path: fallback, warning: null };
  const reason = common && common.error ? common.error.message : String((common && common.stderr) || '').trim().split(/\r?\n/)[0];
  const detail = reason || `exit ${common && common.status}`;
  return { path: fallback, warning: `Ledger written to the working-tree fallback ${fallback}: git rev-parse --git-common-dir failed (${detail}).` };
}

/** Whether `cwd` or an ancestor holds a `.git` entry — a directory or a worktree's file. */
function insideGitCheckout(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function ledgerPath(cwd = process.cwd(), opts) {
  return resolveLedgerPath(cwd, opts).path;
}

/** The pre-#3455 location, and the no-repository fallback. */
function workingTreeLedgerPath(cwd = process.cwd()) {
  return path.join(cwd, LEDGER_FILENAME);
}

function legacyLedgerPath(cwd = process.cwd()) {
  return path.join(cwd, LEGACY_LEDGER_FILENAME);
}

/**
 * Create `.claude/` under the working directory when it is missing — and only
 * that one level, so a working directory that does not exist still fails the
 * write rather than being created by it.
 */
function ensureLedgerDir(file) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
}

/**
 * Status-update rows (#3346). A dispatch or receipt outcome is APPENDED as one
 * of these, `ref` naming the entry it updates, and readLedger() folds it onto
 * that entry — last update wins per id. They are never entries themselves and
 * never counted malformed.
 *
 * Why append rather than rewrite: the ledger is shared by every session in the
 * working directory, and a read-modify-write of the whole file dropped any row
 * another session appended between the read and the write, tore the file for a
 * concurrent reader, and deleted every malformed line it could not parse. An
 * append touches no existing line. (The pre-#3063 legacy file is still read but
 * no longer folded into the new one: that fold was itself a whole-file write.)
 */
const DISPATCH_UPDATE = 'dispatch-update';
const RECEIPT_UPDATE = 'receipt-update';
/** A receipt for an entry with no recorded monitor: its sender is unverified (#3911). */
const NO_RECORDED_MONITOR = 'no-recorded-monitor';
const UPDATE_EVENTS = Object.freeze([DISPATCH_UPDATE, RECEIPT_UPDATE]);

/**
 * The writers' lock (#3830). The startup purge replaces the ledger with a
 * rename; an append that lands between its last size check and that rename
 * goes into the file the rename discards — and on POSIX a writer that opened
 * the path before the rename writes into the unlinked old file. Every writer
 * therefore holds `<ledger>.lock`, created exclusively (`wx`), for its whole
 * write: an append for one line, the purge from its read to its rename.
 *
 * Bounded, never a hang: a lock older than LOCK_WAIT_MS is abandoned (its
 * holder crashed) and is removed; a writer that still cannot take it by then
 * appends anyway — the ledger is advisory and a row is never dropped for want
 * of a lock. A waiter's budget is counted per holder, not from its own start
 * (#3860): whenever the lock passes to a new holder — the lock file's inode or
 * mtime changes — the waiter restarts its LOCK_WAIT_MS deadline. The purge
 * refuses to rename once it has held the lock for PURGE_HOLD_MS, half that
 * budget, so every waiter's deadline lies at least LOCK_WAIT_MS after the
 * purge took the lock, and no waiter reaches it while a purge that took the
 * lock less than PURGE_HOLD_MS ago is still before its rename. A waiter can
 * therefore wait longer than LOCK_WAIT_MS in total, but never longer than one
 * budget per holder it observes.
 *
 * Taking over an abandoned lock is itself serialized: a waiter that sees the
 * lock stale must first create `<ledger>.lock.takeover` (also `wx`), then
 * re-checks the lock's age and removes it only if it is still stale. Two
 * waiters that both saw the same abandoned lock cannot both remove it — the
 * second would otherwise delete the fresh lock the first just created. A
 * takeover file older than LOCK_WAIT_MS is itself abandoned and removed.
 *
 * Release is owned (#3860, #3884): the lock file carries a token (pid plus a
 * random id) written at acquisition, and a holder removes the lock only if it
 * still holds that token. The release is one more user of the takeover file:
 * it takes `<ledger>.lock.takeover` before reading the token and keeps it
 * until after the removal. Only a takeover holder or the lock's owner removes
 * the lock, so while the release holds the takeover file the lock cannot
 * change hands between the check and the removal. A holder that outlived
 * LOCK_WAIT_MS — its lock taken over as stale and re-created by another
 * writer, before its release took the takeover file — sees the new holder's
 * token and leaves that lock alone.
 *
 * Two residual cases. A release that stalls past LOCK_WAIT_MS while holding
 * the takeover file can have it removed as abandoned, and a takeover can then
 * land in its check-to-removal gap — the same exposure the takeover protocol
 * itself accepts for a stalled takeover holder. A release that cannot take the
 * takeover file within LOCK_WAIT_MS removes nothing: its lock is left to age
 * out and be taken over as stale.
 */
const LOCK_WAIT_MS = 5000;
const PURGE_HOLD_MS = LOCK_WAIT_MS / 2;
const LOCK_SUFFIX = '.lock';
const TAKEOVER_SUFFIX = '.takeover';
// The lock this process holds. Writes are synchronous, so the only re-entry is
// a purge test seam appending in-process; it must not wait on itself.
let heldLock = null;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isStale(p) {
  return Date.now() - fs.statSync(p).mtimeMs > LOCK_WAIT_MS;
}

/** Which lock file is at `p` — its inode and mtime — or `null` when there is none. */
function lockIdentity(p) {
  try {
    const st = fs.statSync(p);
    return `${st.ino}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * Remove `lock` if it is still abandoned, holding the takeover file so no
 * other waiter can remove it — or a fresh lock in its place — at the same time.
 */
function takeOverStaleLock(lock) {
  const takeover = `${lock}${TAKEOVER_SUFFIX}`;
  try {
    fs.closeSync(fs.openSync(takeover, 'wx'));
  } catch {
    try { if (isStale(takeover)) fs.unlinkSync(takeover); } catch { /* gone or busy: retry later */ }
    return;
  }
  try {
    if (isStale(lock)) fs.unlinkSync(lock);
  } catch {
    // Released meanwhile: nothing to take over.
  } finally {
    try { fs.unlinkSync(takeover); } catch { /* already gone */ }
  }
}

/**
 * Take the writers' lock for `file`; `null` when it could not be taken in time.
 * `waitMs` and `onStale` (called when a stale lock is seen, before the
 * takeover) are test seams.
 */
function acquireLock(file, { waitMs = LOCK_WAIT_MS, onStale } = {}) {
  const lock = `${file}${LOCK_SUFFIX}`;
  if (heldLock === lock) return { lock, reentrant: true, at: Date.now() };
  let deadline = Date.now() + waitMs;
  let holder = null;
  // A new holder restarts the budget (#3860).
  const observeHolder = () => {
    const seen = lockIdentity(lock);
    if (seen === null) return;
    if (holder !== null && seen !== holder) deadline = Date.now() + waitMs;
    holder = seen;
  };
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      const token = `${process.pid}-${newId()}`;
      try {
        fs.writeSync(fd, token);
      } catch (writeErr) {
        fs.closeSync(fd);
        try { fs.unlinkSync(lock); } catch { /* best effort */ }
        throw writeErr;
      }
      fs.closeSync(fd);
      heldLock = lock;
      return { lock, token, reentrant: false, at: Date.now() };
    } catch (err) {
      // EPERM: Windows reports a lock file pending deletion this way.
      if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM')) return null;
    }
    observeHolder();
    let stale = false;
    try {
      stale = isStale(lock);
    } catch {
      // Released between the open and the stat: try again.
    }
    if (stale) {
      if (typeof onStale === 'function') onStale();
      takeOverStaleLock(lock);
    }
    // Observed again immediately before the deadline check, so a handover
    // during the takeover is never missed.
    observeHolder();
    if (Date.now() >= deadline) return null;
    sleepSync(10);
  }
}

/**
 * Take `<lock>.takeover` for a release, waiting out a takeover in progress and
 * removing an abandoned one; `false` when it could not be taken in time.
 */
function holdTakeoverForRelease(takeover) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(takeover, 'wx'));
      return true;
    } catch (err) {
      // EPERM: Windows reports a file pending deletion this way.
      if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM')) return false;
    }
    try { if (isStale(takeover)) fs.unlinkSync(takeover); } catch { /* gone or busy: retry */ }
    if (Date.now() >= deadline) return false;
    sleepSync(10);
  }
}

/**
 * Remove the lock only while it still holds this holder's token (#3860, #3884):
 * a holder whose lock was taken over as stale must not delete the lock the
 * next writer created in its place. The check and the removal run while this
 * holder holds `<lock>.takeover`, so no takeover can land between them.
 * `beforeRemove` (between the check and the removal) is a test seam.
 */
function releaseLock(handle, { beforeRemove } = {}) {
  if (!handle || handle.reentrant) return;
  heldLock = null;
  const takeover = `${handle.lock}${TAKEOVER_SUFFIX}`;
  // Not taken in time: leave the lock to age out rather than remove it unguarded.
  if (!holdTakeoverForRelease(takeover)) return;
  try {
    if (fs.readFileSync(handle.lock, 'utf8') === handle.token) {
      if (typeof beforeRemove === 'function') beforeRemove();
      fs.unlinkSync(handle.lock);
    }
  } catch {
    // Already gone: nothing to release.
  } finally {
    try { fs.unlinkSync(takeover); } catch { /* already gone */ }
  }
}

/** Append text to the ledger under the writers' lock; `options` carries the lock seams. */
function appendLocked(file, text, options = {}) {
  ensureLedgerDir(file);
  const lock = acquireLock(file, { waitMs: options._lockWaitMs, onStale: options._onStaleLock });
  try {
    fs.appendFileSync(file, text, 'utf8');
  } finally {
    releaseLock(lock, { beforeRemove: options._beforeReleaseRemove });
  }
}

/** Append one update row; `beforeWrite` is a test seam for the interleaving case. */
function appendUpdate(row, options = {}) {
  if (typeof options._beforeWrite === 'function') options._beforeWrite();
  // resolveLedgerPath, not ledgerPath: a working-tree fallback after a git
  // failure is reported on the update paths too, as record() reports it (#3485).
  const { path: file, warning } = resolveLedgerPath(options.cwd || process.cwd(), { git: options._git });
  appendLocked(file, `${JSON.stringify({ id: newId(), ts: new Date().toISOString(), ...row })}\n`, options);
  return { warning };
}

/** Apply one update row to the entry it references. */
function foldUpdate(entry, update) {
  if (update.event === DISPATCH_UPDATE) {
    entry.dispatch = update.dispatch;
    if (Object.prototype.hasOwnProperty.call(update, 'detail')) entry.detail = update.detail;
  } else if (update.event === RECEIPT_UPDATE) {
    entry.receipt = 'received';
    entry.receiptFrom = update.receiptFrom;
    entry.receiptAt = update.receiptAt;
    // #3911: a receipt for an entry with no recorded monitor carries a flag;
    // a later verified receipt clears it.
    if (typeof update.receiptFlag === 'string') entry.receiptFlag = update.receiptFlag;
    else delete entry.receiptFlag;
  }
}

/**
 * The monitor an announcement was routed to, as recorded on its entry (#3911),
 * or null. Both halves are required: the pid alone cannot be compared with a
 * `--from` name, and a name alone could be any session's.
 */
function recordedMonitor(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const pid = entry.monitorPid;
  const name = typeof entry.monitorName === 'string' ? entry.monitorName.trim() : '';
  if (!Number.isInteger(pid) || pid <= 0 || name === '') return null;
  return { pid, name };
}

function newId() {
  // Enough entropy to be unique within one working directory's run, and short
  // enough to paste into a report. No crypto import for a bookkeeping key.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeIssues(issues) {
  if (!Array.isArray(issues)) return [];
  return issues
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * The owning session's pid, or `null` when the caller could not identify one
 * (#2896).
 *
 * No `process.pid` fallback. Inside announce.js that is a child process that
 * lives for one announcement, so every entry got a unique value and
 * `reconcile`'s multi-session caveat fired after any two announcements — true
 * of no single-session run, and identical in output to the real case. And no
 * `Number(...)` coercion guard: `Number(null)` is `0`, so an explicit `null`
 * used to be recorded as a pid. `reconcile` already filters to finite values,
 * so a `null` entry cannot manufacture a second session.
 */
function normalizeSessionPid(value) {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Append one composed announcement.
 *
 * Records `dispatch: 'pending'` — composed is not dispatched, and the two must
 * not collapse. An entry that never reaches `sent` is precisely AC3's failure
 * mode, so the initial state has to be the pessimistic one; starting at 'sent'
 * would make a swallowed dispatch failure indistinguishable from a success.
 *
 * Never throws. This is called from inside the Step 3 gate sequence and the
 * Step 6 STOP sequence, neither of which an advisory record may abort.
 */
function record(entry, options = {}) {
  try {
    const event = entry && entry.event;
    const recordOnly = RECORD_ONLY_EVENTS.includes(event);
    if (!TRACKED_EVENTS.includes(event) && !recordOnly) {
      return {
        ok: false,
        error: `Untracked event ${JSON.stringify(event)} — the ledger records ${TRACKED_EVENTS.join(' and ')}, `
          + `and ${RECORD_ONLY_EVENTS.join(', ')} as record-only.`,
      };
    }
    const dispatch = entry.dispatch === undefined ? 'pending' : entry.dispatch;
    if (!COMPOSITION_STATES.includes(dispatch)) {
      return {
        ok: false,
        error: `Initial dispatch ${JSON.stringify(dispatch)} cannot be recorded at composition time — `
          + `expected one of ${COMPOSITION_STATES.join(', ')}; close a send out with updateDispatch.`,
      };
    }
    const issues = normalizeIssues(entry.issues);
    const branch = BRANCH_OPERATION_EVENTS.includes(event) && typeof entry.branch === 'string' && entry.branch.trim()
      ? entry.branch.trim()
      : null;
    if (issues.length === 0 && !branch) {
      return {
        ok: false,
        error: BRANCH_OPERATION_EVENTS.includes(event)
          ? 'No usable issue number or branch on the entry.'
          : 'No usable issue number on the entry.',
      };
    }

    const row = {
      id: newId(),
      ts: new Date().toISOString(),
      event,
      issues,
      sessionPid: normalizeSessionPid(options.sessionPid),
      // `pending` unless the caller composed a shouldSend:false announcement,
      // which is `skipped` from birth with its reason in `detail` (#2990).
      dispatch,
      // Composed is neither dispatched nor received; both axes start pessimistic.
      receipt: 'unconfirmed',
      detail: typeof entry.detail === 'string' && entry.detail ? entry.detail : null,
    };
    if (recordOnly) row.recordOnly = true;
    if (branch) row.branch = branch;
    // #3911: the monitor a targeted announcement was routed to. A receipt
    // reply is recorded by the SENDER, which has no other way to know the
    // monitor's name; absent under broadcast routing.
    const monitor = recordedMonitor(entry);
    if (monitor) {
      row.monitorPid = monitor.pid;
      row.monitorName = monitor.name;
    }
    // #3271: the gate bookkeeping fields, only on the events that carry them.
    if (GATE_EVENTS.includes(event)) {
      if (Number.isInteger(entry.root)) row.root = entry.root;
      if (typeof entry.gate === 'string') row.gate = entry.gate;
      if (typeof entry.decision === 'string') row.decision = entry.decision;
      if (typeof entry.failure === 'string') row.failure = entry.failure;
      if (typeof entry.commit === 'string') row.commit = entry.commit;
      if (typeof entry.attempt === 'string') row.attempt = entry.attempt;
    }

    const { path: file, warning } = resolveLedgerPath(options.cwd || process.cwd(), { git: options._git });
    appendLocked(file, `${JSON.stringify(row)}\n`, options);
    return warning ? { ok: true, id: row.id, entry: row, ledgerWarning: warning } : { ok: true, id: row.id, entry: row };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'ledger write failed' };
  }
}

/**
 * Read the ledger.
 *
 * `exists: false` and an empty ledger are different facts and stay separate:
 * a project that never armed the channel and one whose entries were cleared
 * both read as zero entries, and only the first has never recorded anything.
 *
 * A malformed line is COUNTED and skipped. The file is appended to by every
 * session in the working directory, so a torn write is a live possibility and
 * must not discard the well-formed lines around it.
 *
 * Record-only entries are left out unless `includeRecordOnly` is set (#2871),
 * and are never counted malformed: they are well-formed rows this reader was
 * simply not asked for. The default is what every pre-#2871 caller receives.
 *
 * `ledgerWarning` is present only when the path fell back to the working tree
 * on a transient rev-parse failure — resolveLedgerPath's warning (#3946).
 */
function readLedger(options = {}) {
  const cwd = options.cwd || process.cwd();
  // The same resolution record() and appendUpdate() write through, `_git`
  // included, so an update checks the file it appends to (#3946).
  const { path: file, warning } = resolveLedgerPath(cwd, { git: options._git });
  // `path` names the file rows are written to; legacy files are read beside it.
  const includeRecordOnly = options.includeRecordOnly === true;
  const reported = warning ? { ledgerWarning: warning } : {};
  const empty = { entries: [], malformed: 0, exists: false, path: file, ...reported };
  let raw = '';
  try {
    // Legacy rows first, oldest location first: they were written before any
    // row under the current path. The working-tree file is legacy only when
    // the ledger has moved under the git common dir (#3455); with no
    // repository it IS the ledger, and is read once.
    const sources = [legacyLedgerPath(cwd), workingTreeLedgerPath(cwd), file];
    const present = [...new Set(sources)].filter((p) => fs.existsSync(p));
    if (present.length === 0) return empty;
    raw = present.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
  } catch (err) {
    return { ...empty, error: err && err.message ? err.message : 'ledger read failed' };
  }

  const rows = [];
  const updates = [];
  let malformed = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      const isRow = parsed && typeof parsed === 'object';
      if (isRow && TRACKED_EVENTS.includes(parsed.event)) rows.push(parsed);
      else if (isRow && RECORD_ONLY_EVENTS.includes(parsed.event)) rows.push(parsed);
      else if (isRow && UPDATE_EVENTS.includes(parsed.event) && typeof parsed.ref === 'string') updates.push(parsed);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  // Fold every update onto its entry, in file order, BEFORE filtering, so a
  // record-only entry's updates apply whether or not it is returned (#3346).
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const u of updates) {
    const target = byId.get(u.ref);
    if (target) foldUpdate(target, u);
  }
  const entries = includeRecordOnly ? rows : rows.filter((r) => TRACKED_EVENTS.includes(r.event));
  return { entries, malformed, exists: true, path: file, ...reported };
}

/**
 * Close out a recorded announcement with what actually happened to the send.
 *
 * Appends a `dispatch-update` row that readLedger() folds onto the entry
 * (#3346), so the question the audit asks — "what became of this opener" — is
 * still a lookup on the folded entry, and no other session's row is touched.
 * It used to rewrite the whole file, which lost concurrently appended rows.
 *
 * Reads record-only entries too (#2871), so a review entry is closable here.
 *
 * An unknown id is REFUSED, never applied to the most recent entry. Guessing
 * would attribute a failure to whichever announcement happened to be last,
 * which is the misattribution this whole issue is about.
 */
function updateDispatch(id, outcome = {}, options = {}) {
  const result = outcome.result;
  if (!DISPATCH_STATES.includes(result)) {
    return { ok: false, error: `Unknown dispatch result ${JSON.stringify(result)} — expected one of ${DISPATCH_STATES.join(', ')}.` };
  }
  const { entries, exists } = readLedger({ ...options, includeRecordOnly: true });
  if (!exists) return { ok: false, error: 'No ledger to update.' };
  if (!entries.some((e) => e.id === id)) return { ok: false, error: `No ledger entry with id ${JSON.stringify(id)}.` };

  const row = { event: DISPATCH_UPDATE, ref: id, dispatch: result };
  if (outcome.detail !== undefined) row.detail = outcome.detail;
  try {
    const { warning } = appendUpdate(row, options);
    return warning ? { ok: true, id, ledgerWarning: warning } : { ok: true, id };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'ledger write failed' };
  }
}

/**
 * Record that a receipt reply arrived for one announcement (#2922).
 *
 * Touches the receipt axis only — a reply says the monitor read the message,
 * not that the send succeeded differently than recorded. An unknown id is
 * REFUSED and names itself, for the same reason updateDispatch refuses one:
 * applying it to the most recent entry would attribute a receipt to whichever
 * announcement happened to be last.
 *
 * The sender is the monitor recorded on the entry at composition time (#3911),
 * never a name the caller supplies from memory: the caller is the announcing
 * session, so its own identity names the sender, not the monitor.
 *   - recorded monitor, no `from`       -> receiptFrom is the recorded monitor
 *   - recorded monitor, matching `from` -> recorded
 *   - recorded monitor, other `from`    -> REFUSED (FROM_MISMATCH), both named
 *   - no recorded monitor (broadcast)   -> recorded with receiptFlag
 *     'no-recorded-monitor': the sender is unverified, and says so
 */
function updateReceipt(id, details = {}, options = {}) {
  const { entries, exists } = readLedger({ ...options, includeRecordOnly: true });
  if (!exists) return { ok: false, error: 'No ledger to update.' };
  const entry = entries.find((e) => e.id === id);
  if (!entry) return { ok: false, error: `No ledger entry with id ${JSON.stringify(id)}.` };

  const from = typeof details.from === 'string' && details.from.trim() !== '' ? details.from.trim() : null;
  const monitor = recordedMonitor(entry);
  if (monitor && from && from !== monitor.name) {
    return {
      ok: false,
      code: 'FROM_MISMATCH',
      from,
      monitorName: monitor.name,
      error: `--from ${JSON.stringify(from)} does not match the monitor this announcement was routed to `
        + `(${JSON.stringify(monitor.name)}, pid ${monitor.pid}) — receipt refused; omit --from to record it from the routed monitor.`,
    };
  }
  const receiptFrom = monitor ? monitor.name : from;
  const flag = monitor ? null : NO_RECORDED_MONITOR;

  try {
    const row = { event: RECEIPT_UPDATE, ref: id, receiptFrom, receiptAt: new Date().toISOString() };
    if (flag) row.receiptFlag = flag;
    const { warning } = appendUpdate(row, options);
    const out = { ok: true, id, receiptFrom, flag };
    if (warning) out.ledgerWarning = warning;
    return out;
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'ledger write failed' };
  }
}

/**
 * Mark the start of one /work invocation on `root` for this session (#3271).
 * Gate decisions recorded after it belong to this invocation.
 */
function recordInvocation({ root }, options = {}) {
  return record({ event: 'work-invocation', issues: [root], root, dispatch: 'skipped' }, options);
}

/** The decisions each recorded gate accepts — rule 08 Step 3 (#3294 F26). */
const GATE_DECISIONS = Object.freeze({
  'review-state': Object.freeze(['proceed', 'declined', 'stop', 'halt']),
  'pre-work-status': Object.freeze(['moved', 'already']),
});

/** Record one per-sub-issue gate decision for the current invocation (#3271). */
function recordGateDecision({ issue, gate, decision, root }, options = {}) {
  return record({ event: 'gate-decision', issues: [issue], root, gate, decision, dispatch: 'skipped' }, options);
}

/**
 * This invocation's recorded decision for `gate` on `issue`, or null (#3271).
 * "This invocation" is everything this session recorded for `root` after its
 * latest `work-invocation` — so a decision survives compaction (the run does
 * not record a new start), and a fresh /work run asks again. A session with no
 * invocation of its own for `root` reads the root's latest one (#4188), so a
 * run resumed after a restart reuses the decisions it already recorded.
 */
function findGateDecision({ entries, issue, gate, root, sessionPid }) {
  // A null pid is every session's pid: matching on it would let concurrent
  // sessions reuse each other's decisions (#3294 F25), so nothing is reused.
  if (sessionPid == null) return null;
  const hits = invocationWindow({ entries, root, sessionPid })
    .filter((e) => e.event === 'gate-decision' && e.gate === gate && Array.isArray(e.issues) && e.issues.includes(issue));
  return hits.length ? hits[hits.length - 1] : null;
}

/**
 * This invocation's fix attempts (#4035), oldest first: for one `failure` on
 * one `issue`, or every attempt when both are omitted (the nonstop summary).
 *
 * Unlike findGateDecision, a null `sessionPid` does not return nothing: it
 * counts every session's attempts. A reused decision would skip a gate; an
 * over-count only halts sooner, which is the bounded direction.
 */
function findFixAttempts({ entries, issue = null, root, failure = null, sessionPid = null }) {
  const window = invocationWindow({ entries, root, sessionPid });
  // A `fix-attempt-commit` row attaches the commit to an attempt `--begin`
  // recorded before the commit existed (#4035 review).
  const attached = new Map(window.filter((e) => e.event === 'fix-attempt-commit' && e.attempt).map((e) => [e.attempt, e.commit]));
  return window
    .filter((e) => e.event === 'fix-attempt'
      && (issue == null || (Array.isArray(e.issues) && e.issues.includes(issue)))
      && (failure == null || e.failure === failure))
    .map((e) => ({ id: e.id, issue: e.issues[0], failure: e.failure, commit: e.commit || attached.get(e.id) || null, detail: e.detail || null, ts: e.ts }));
}

/**
 * The verdict for one failure's attempts so far: `proceed` while another
 * attempt is allowed, `halt` once `count` reaches `limit` (#4035). A halt
 * carries the report text listing every attempt, so the halt report names
 * each one rather than a count.
 */
function fixAttemptVerdict({ attempts, limit, issue, failure, warning = null }) {
  const count = attempts.length;
  if (count < limit) return { count, limit, verdict: 'proceed', attempts };
  const lines = [`Halted: #${issue} — ${failure} still failing after ${count} of ${limit} fix attempts (nonstopFixes.attempts)`];
  attempts.forEach((a, i) => lines.push(`  Attempt ${i + 1}: ${a.commit || '(no commit)'}${a.detail ? ` — ${a.detail}` : ''}`));
  if (warning) lines.push(`  Limit: ${warning}`);
  return { count, limit, verdict: 'halt', attempts, report: lines.join('\n') };
}

/**
 * The nonstop summary's fix list (#4035): every automatic fix — member,
 * failure, commit. Printed even when empty, so a run that fixed nothing says
 * so and a run that fixed something never reads as clean.
 */
function formatFixSummary(attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  if (!list.length) return 'Automatic fixes: none';
  return [`Automatic fixes (${list.length}):`,
    ...list.map((a) => `  - #${a.issue} ${a.failure} — ${a.commit || '(no commit)'}${a.detail ? ` — ${a.detail}` : ''}`)].join('\n');
}

/** Record one automatic fix attempt for the current invocation (#4035). */
function recordFixAttempt({ issue, failure, commit, detail, root }, options = {}) {
  return record({ event: 'fix-attempt', issues: [issue], root, failure, commit, detail, dispatch: 'skipped' }, options);
}

/**
 * The entries recorded for `root` after its latest `work-invocation` — one
 * /work run's window (#3271). A known `sessionPid` narrows it to that
 * session; null leaves every session's entries in (#3294 F7). No invocation
 * recorded → an empty window.
 *
 * A known pid with no `work-invocation` of its own for `root` is a run
 * resumed in a restarted Claude Code session (#4188): its invocation and
 * earlier decisions carry the previous session's pid. That session falls back
 * to the root's latest invocation window across every pid. A session with an
 * invocation of its own keeps its own window, so concurrent sessions stay apart.
 */
function invocationWindow({ entries, root, sessionPid = null }) {
  const forRoot = (Array.isArray(entries) ? entries : []).filter((e) => e && e.root === root);
  const window = (list) => {
    let start = -1;
    list.forEach((e, i) => { if (e.event === 'work-invocation') start = i; });
    return start === -1 ? [] : list.slice(start + 1);
  };
  if (sessionPid == null) return window(forRoot);
  const mine = forRoot.filter((e) => e.sessionPid === sessionPid);
  return mine.some((e) => e.event === 'work-invocation') ? window(mine) : window(forRoot);
}

/**
 * Reconcile openers against closers for a known set of issues.
 *
 * FOUR outcomes, and collapsing any two of them is what makes an audit useless:
 *
 *   paired         both events recorded — the expected state
 *   missingOpener  a closer with no opener. THE OBSERVED DEFECT (#1165)
 *   missingCloser  an opener with no closer. The run halted, or was still
 *                  going — reported, but a different problem
 *   unrecorded     neither event recorded. NOT a defect: the channel may be
 *                  off, or the run may predate this ledger. Calling it a
 *                  dropped opener would make the audit cry wolf on every
 *                  project that never enabled messaging
 *
 * `undispatched` is the orthogonal axis and answers AC3 after the fact: an
 * entry composed but left `pending`, or explicitly `failed`, went nowhere.
 * That is a sender-side fact the sender can state, unlike delivery.
 *
 * Tracked events only, whatever it is handed (#2871): a record-only review
 * entry left `pending` would otherwise surface as an undispatched /work
 * announcement, and the audit would change without its caller changing.
 *
 * Never throws — the caller is `nonstop-audit.js`, whose other two audits must
 * still render if this one cannot.
 */
function reconcile({ entries, issues, workEnabled = false } = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && TRACKED_EVENTS.includes(e.event));
  const wanted = normalizeIssues(issues);

  const paired = [];
  const missingOpener = [];
  const missingCloser = [];
  const unrecorded = [];
  const undispatched = [];
  const skipped = [];

  for (const issue of wanted) {
    const mine = list.filter((e) => Array.isArray(e.issues) && e.issues.includes(issue));
    const openers = mine.filter((e) => e.event === OPENER);
    const closers = mine.filter((e) => e.event === CLOSER);

    for (const e of mine) {
      if (NOT_DISPATCHED.includes(e.dispatch)) {
        undispatched.push({ issue, event: e.event, dispatch: e.dispatch, detail: e.detail || null, id: e.id });
      } else if (e.dispatch === 'skipped') {
        // Never a warning — nothing was meant to be sent (#2990). Counted so a
        // run whose every composition was skipped says so rather than falling
        // silent, which would read the same as a ledger never written.
        skipped.push({ issue, event: e.event, detail: e.detail || null, id: e.id });
      }
    }

    if (openers.length === 0 && closers.length === 0) unrecorded.push(issue);
    else if (openers.length === 0) missingOpener.push(issue);
    else if (closers.length === 0) missingCloser.push(issue);
    else paired.push(issue);
  }

  const sessionPids = [...new Set(list.map((e) => e.sessionPid).filter((p) => Number.isFinite(p)))];
  const caveats = [];
  if (sessionPids.length > 1) {
    caveats.push(
      `Ledger entries come from more than one session (${sessionPids.join(', ')}); the ledger is project-scoped `
      + 'with no per-session form, so these results are not isolated to one run.'
    );
  }

  const problems = [];
  if (missingOpener.length > 0) {
    problems.push(`no work-started recorded for ${missingOpener.map((n) => `#${n}`).join(', ')} despite a work-completed`);
  }
  if (missingCloser.length > 0) {
    problems.push(`no work-completed recorded for ${missingCloser.map((n) => `#${n}`).join(', ')}`);
  }
  if (undispatched.length > 0) {
    problems.push(`${undispatched.length} announcement(s) composed but not dispatched`);
  }
  // #3271: with groups.work on, every processed child composes both events —
  // a `skipped` record when no peer listens. Neither recorded is the
  // doubly-missing case, which read like groups.work:false and passed.
  const unrecordedIsFinding = workEnabled === true && unrecorded.length > 0;
  if (unrecordedIsFinding) {
    problems.push(`no work-started or work-completed recorded for ${unrecorded.map((n) => `#${n}`).join(', ')} although groups.work is on`);
  }

  const ok = missingOpener.length === 0 && missingCloser.length === 0 && undispatched.length === 0 && !unrecordedIsFinding;

  return {
    ok,
    paired,
    missingOpener,
    missingCloser,
    unrecorded,
    undispatched,
    skipped,
    sessionPids,
    caveats,
    message: ok
      ? `Announcement pairing OK (${paired.length} paired, ${unrecorded.length} unrecorded, ${skipped.length} skipped — nothing to send).`
      : `Announcement pairing: ${problems.join('; ')}. ${skipped.length} skipped — nothing to send. Advisory only — does not block.`,
  };
}

// PURGE-START — the one whole-file rewrite of the ledger (#3798). Every record
// and update path above stays append-only (#3346); this runs once, at session
// start, and is fenced so a test can hold the rest of the file to that.

/**
 * Rows older than this are purged at session start (#3798). The ledger only
 * ever grew — 632 KB and 3,128 rows over 17 active days when measured — and
 * readLedger() parses the whole file on every dispatch update, receipt and gate
 * lookup. Seven days covers any /work run, review cycle or overwatch window a
 * reader still reconciles; the accepted cost is that a --nonstop run paused
 * longer loses its earliest rows, which Step 6a reports as `unrecorded`
 * (advisory, blocks nothing).
 */
const PURGE_MAX_AGE_DAYS = 7;
const PURGE_MAX_AGE_MS = PURGE_MAX_AGE_DAYS * 86400000;

/** Attempts to catch a concurrent append before giving up and leaving the file alone. */
const PURGE_ATTEMPTS = 5;

/**
 * Which complete lines of `text` to keep. A row is stale when its `ts` is more
 * than PURGE_MAX_AGE_DAYS old. An update row (`dispatch-update`,
 * `receipt-update`) follows the entry its `ref` names when that entry is in
 * the file — kept while it is kept, removed with it — and its own `ts`
 * otherwise. A line with no parseable `ts`, or that does not parse at all, is
 * kept, as readLedger() keeps malformed lines (#3346).
 */
function selectKept(text, now) {
  const lines = text.split('\n').filter((l) => l.trim());
  const parsed = lines.map((line) => {
    try {
      const row = JSON.parse(line);
      return row && typeof row === 'object' ? row : null;
    } catch {
      return null;
    }
  });
  const stale = (row) => {
    const ts = row ? Date.parse(row.ts) : NaN;
    return Number.isFinite(ts) && now - ts > PURGE_MAX_AGE_MS;
  };
  const entryStale = new Map();
  for (const row of parsed) {
    if (row && typeof row.id === 'string' && !UPDATE_EVENTS.includes(row.event)) entryStale.set(row.id, stale(row));
  }
  const kept = [];
  lines.forEach((line, i) => {
    const row = parsed[i];
    const isUpdate = row && UPDATE_EVENTS.includes(row.event) && entryStale.has(row.ref);
    const drop = isUpdate ? entryStale.get(row.ref) : stale(row);
    if (!drop) kept.push(line);
  });
  return { kept, purged: lines.length - kept.length };
}

/**
 * Remove rows older than PURGE_MAX_AGE_DAYS from the ledger ledgerPath()
 * resolves to (#3798). Legacy files are left alone. Never throws.
 *
 * The rewrite. Only the complete lines present at the first read are judged;
 * anything another session appends while the purge runs — detected as the file
 * growing past what was read — is carried over verbatim behind the kept rows,
 * and a late row is never itself purged by this run. The kept text is written
 * to a sibling file that is renamed over the ledger, so a reader sees the old
 * file or the new one, never a torn one; the sibling exists only for the
 * rename and is removed on any failure, so the ledger stays one file. The
 * size is re-checked before the rename and the carry-over repeated if it
 * moved; after PURGE_ATTEMPTS the purge gives up and leaves the file as it was.
 *
 * What makes it lossless is the writers' lock (#3830), held from before the
 * read until after the rename: record() and appendUpdate() take the same lock
 * for each append, so no other session can append between the size check and
 * the rename. The carry-over remains for the one writer the lock does not stop
 * — an appender that waited out LOCK_WAIT_MS — and the purge never renames
 * after holding the lock for PURGE_HOLD_MS while a waiter's budget restarts
 * when the purge takes the lock, so that writer only ever appends to a file
 * this purge then leaves alone. A lock it cannot take in time means
 * another writer is busy: the purge is skipped and the file left unchanged.
 *
 * `_duringPurge` (after the read, before the replace) and `_beforeReplace`
 * (after the last size check, immediately before the rename) are test seams,
 * as are `_lockWaitMs` and `_purgeHoldMs`, which shorten the two budgets.
 *
 * @returns {{ok: true, purged: number, path: string}|{ok: false, error: string, path: string|null}}
 */
function purgeStale(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  let file = null;
  let tmp = null;
  let lock = null;
  try {
    file = ledgerPath(options.cwd || process.cwd(), { git: options._git });
    // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
    if (!fs.existsSync(file)) return { ok: true, purged: 0, path: file };
    lock = acquireLock(file, { waitMs: options._lockWaitMs });
    if (!lock) throw new Error('the ledger lock is held by another writer; left unchanged');
    const original = fs.readFileSync(file);
    // Judge only complete lines: a torn trailing write belongs to the carry-over.
    const cut = original.lastIndexOf(0x0a) + 1;
    const { kept, purged } = selectKept(original.subarray(0, cut).toString('utf8'), now);
    if (purged === 0) return { ok: true, purged: 0, path: file };
    if (typeof options._duringPurge === 'function') options._duringPurge();

    tmp = `${file}.purge-${process.pid}-${newId()}`;
    const head = kept.length ? `${kept.join('\n')}\n` : '';
    fs.writeFileSync(tmp, head, 'utf8');
    let copied = cut;
    for (let attempt = 0; attempt < PURGE_ATTEMPTS; attempt++) {
      const current = fs.readFileSync(file);
      if (current.length > copied) {
        fs.appendFileSync(tmp, current.subarray(copied));
        copied = current.length;
      }
      if (fs.statSync(file).size !== copied) continue;
      if (typeof options._beforeReplace === 'function') options._beforeReplace();
      const holdMs = Number.isFinite(options._purgeHoldMs) ? options._purgeHoldMs : PURGE_HOLD_MS;
      if (Date.now() - lock.at > holdMs) throw new Error('the purge held the ledger lock too long; left unchanged');
      fs.renameSync(tmp, file);
      tmp = null;
      return { ok: true, purged, path: file };
    }
    throw new Error('the ledger kept growing during the purge; left unchanged');
  } catch (err) {
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch { /* best effort: nothing else to report */ }
    }
    return { ok: false, error: err && err.message ? err.message : 'ledger purge failed', path: file };
  } finally {
    releaseLock(lock, { beforeRemove: options._beforeReleaseRemove });
  }
}
// PURGE-END

module.exports = {
  PURGE_MAX_AGE_DAYS,
  purgeStale,
  GIT_LEDGER_PATH,
  LEDGER_FILENAME,
  LEGACY_LEDGER_FILENAME,
  TRACKED_EVENTS,
  RECORD_ONLY_EVENTS,
  BRANCH_OPERATION_EVENTS,
  PUSH_EVENTS,
  UPDATE_EVENTS,
  DISPATCH_STATES,
  OPENER,
  CLOSER,
  ledgerPath,
  resolveLedgerPath,
  workingTreeLedgerPath,
  normalizeSessionPid,
  record,
  readLedger,
  updateDispatch,
  updateReceipt,
  recordedMonitor,
  NO_RECORDED_MONITOR,
  RECEIPT_STATES,
  reconcile,
  GATE_EVENTS,
  recordInvocation,
  recordGateDecision,
  findGateDecision,
  invocationWindow,
  GATE_DECISIONS,
  findFixAttempts,
  fixAttemptVerdict,
  recordFixAttempt,
  formatFixSummary,
  cli,
};

/**
 * CLI for the /work gate bookkeeping (#3271). The session pid is CLAUDE_PID,
 * the source announce.js uses, so entries match across one session.
 *   invocation --root R                       mark the start of a /work run
 *   gate --issue N --gate G --root R --decision D   record a decision
 *   gate --issue N --gate G --root R          look one up: {"decision": ...|null}
 *   fix-attempt --issue N --root R --failure F [--limit L]
 *                                             attempts so far + proceed|halt (#4035)
 *   fix-attempt ... --commit SHA [--detail T] record one, then the same verdict
 *   fix-attempt --root R --list               every attempt this invocation
 */
function cli(argv, env = process.env, cwd = process.cwd(), seams = {}) {
  const [cmd, ...rest] = argv;
  const opt = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) continue;
    // #4035: --list and --begin are the switches; every other flag takes a value.
    if (rest[i] === '--list' || rest[i] === '--begin') { opt[rest[i].slice(2)] = true; continue; }
    // A missing value must not swallow the next flag (#3294 F26).
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return { ok: false, error: `${rest[i]} requires a value` };
    opt[rest[i].slice(2)] = value;
    i++;
  }
  const options = { cwd, sessionPid: normalizeSessionPid(env.CLAUDE_PID), ...(seams._lockWaitMs !== undefined ? { _lockWaitMs: seams._lockWaitMs } : {}) };
  const root = Number(opt.root);
  if (!Number.isInteger(root) || root <= 0) return { ok: false, error: '--root <issue> is required' };
  if (cmd === 'invocation') return recordInvocation({ root }, options);
  if (cmd === 'gate') {
    const issue = Number(opt.issue);
    if (!Number.isInteger(issue) || !opt.gate) return { ok: false, error: '--issue <N> and --gate <name> are required' };
    const allowed = GATE_DECISIONS[opt.gate];
    if (!allowed) return { ok: false, error: `unknown gate ${JSON.stringify(opt.gate)}; expected one of ${Object.keys(GATE_DECISIONS).join(', ')}` };
    if (opt.decision !== undefined && !allowed.includes(opt.decision)) {
      return { ok: false, error: `--decision for ${opt.gate} must be one of ${allowed.join(', ')}` };
    }
    if (opt.decision) return recordGateDecision({ issue, gate: opt.gate, decision: opt.decision, root }, options);
    const found = findGateDecision({ entries: readLedger({ cwd, includeRecordOnly: true }).entries, issue, gate: opt.gate, root, sessionPid: options.sessionPid });
    return { ok: true, decision: found ? found.decision : null };
  }
  if (cmd === 'fix-attempt') {
    // #4035 review: a filesystem or lock error comes back as the envelope the
    // session reads, never a stack trace; the lock is released by its finally.
    try {
      return fixAttemptCli(opt, root, options, cwd, seams);
    } catch (err) {
      return { ok: false, error: `fix-attempt failed: ${err && err.message ? err.message : String(err)}` };
    }
  }
  return { ok: false, error: `unknown command ${JSON.stringify(cmd)}; expected invocation, gate or fix-attempt` };
}

/**
 * The shape of a fix attempt's commit (#4046): one pattern for --attach and
 * the one-step --commit path, so the two sites cannot drift apart.
 */
const FIX_COMMIT_PATTERN = /^[0-9a-fA-F]{4,40}$/;

/** The fix-attempt subcommand (#4035): look up, record, or list. */
function fixAttemptCli(opt, root, options, cwd, seams = {}) {
  const entries = () => readLedger({ cwd, includeRecordOnly: true }).entries;
  if (opt.list) {
    const attempts = findFixAttempts({ entries: entries(), root, sessionPid: options.sessionPid });
    return { ok: true, attempts, summary: formatFixSummary(attempts) };
  }
  // #4035 review: attempts are counted inside this session's invocation
  // window; with no work-invocation for the root every count would be zero
  // and the limit would never bind, so nothing is looked up or recorded.
  // Any session's invocation counts (#4188): a session with none of its own
  // reads the root's latest one, as a run resumed after a restart does.
  const hasInvocation = (readLedger({ cwd, includeRecordOnly: true }).entries || [])
    .some((e) => e && e.event === 'work-invocation' && e.root === root);
  if (!hasInvocation) {
    return { ok: false, error: `no work-invocation is recorded for root #${root}; run \`announce-ledger.js invocation --root ${root}\` (rule 08 Step 1) first — without it the attempt limit cannot be counted` };
  }
  // #4035 review: the commit of an attempt --begin already counted.
  if (opt.attach !== undefined) {
    if (!FIX_COMMIT_PATTERN.test(String(opt.commit || ''))) return { ok: false, error: '--attach <id> needs --commit <a 4-40 character hex sha>' };
    const known = findFixAttempts({ entries: entries(), root, sessionPid: options.sessionPid }).find((a) => a.id === opt.attach);
    if (!known) return { ok: false, error: `no fix attempt ${JSON.stringify(opt.attach)} recorded in this invocation` };
    const rec = record({ event: 'fix-attempt-commit', issues: [known.issue], root, attempt: opt.attach, commit: opt.commit, dispatch: 'skipped' }, options);
    return rec.ok ? { ok: true, id: rec.id, attempt: opt.attach, issue: known.issue, failure: known.failure, commit: opt.commit } : rec;
  }
  const issue = Number(opt.issue);
  if (!Number.isInteger(issue) || issue <= 0 || !opt.failure) return { ok: false, error: '--issue <N> and --failure <key> are required' };
  // Where the limit came from travels with every result (#4035 review): an
  // invalid nonstopFixes.attempts resolves to the default with a warning, and
  // that warning reaches the session and the halt report, never dropped.
  let lim;
  if (opt.limit !== undefined) {
    const limit = Number(opt.limit);
    if (!Number.isInteger(limit) || limit < 1) return { ok: false, error: `--limit must be a positive integer; got ${JSON.stringify(opt.limit)}` };
    lim = { limit, limitSource: 'flag' };
  } else {
    const r = require('./framework-config.js').resolveNonstopFixes(cwd);
    lim = { limit: r.attempts, limitSource: r.source };
    if (r.warning) lim.warning = r.warning;
    if (r.ignored !== undefined) lim.ignored = r.ignored;
  }
  const { limit } = lim;
  const find = () => findFixAttempts({ entries: entries(), issue, root, failure: opt.failure, sessionPid: options.sessionPid });
  const verdict = () => ({ ...fixAttemptVerdict({ attempts: find(), limit, issue, failure: opt.failure, warning: lim.warning }), ...lim });
  // A lookup: neither --begin (count now, commit later) nor --commit (one step).
  if (opt.commit === undefined && !opt.begin) return { ok: true, ...verdict() };
  // #4046: the one-step path checks the sha as --attach does, before the
  // lock, so an arbitrary string never reaches the fix list as a commit.
  if (!opt.begin && !FIX_COMMIT_PATTERN.test(String(opt.commit))) {
    return { ok: false, ...lim, error: `--commit needs a 4-40 character hex sha; got ${JSON.stringify(opt.commit)} — no fix attempt recorded for #${issue} ${opt.failure}` };
  }
  // The check and the append happen under the writers' lock (reentrant, so
  // record()'s own append re-enters it): two writers on one owner and failure
  // cannot both pass the check and exceed the limit (#4035 review).
  const file = resolveLedgerPath(cwd, { git: options._git }).path;
  ensureLedgerDir(file);
  const lock = acquireLock(file, { waitMs: options._lockWaitMs, onStale: options._onStaleLock });
  // A writer that cannot take the lock records nothing: proceeding unlocked
  // would let two writers both pass the check (#4035 review).
  if (!lock) return { ok: false, ...lim, error: `the ledger writers' lock was not acquired within its wait; no fix attempt recorded for #${issue} ${opt.failure} — retry` };
  try {
    if (typeof seams._insideLock === 'function') seams._insideLock(lock.lock);
    const before = verdict();
    // Recording past the limit is refused: the session asks first, and a halt
    // verdict means no further attempt was allowed.
    if (before.verdict === 'halt') return { ok: false, ...before, error: `the attempt limit (${limit}) is already reached for #${issue} ${opt.failure}; halt` };
    const rec = recordFixAttempt({ issue, failure: opt.failure, commit: opt.begin ? undefined : opt.commit, detail: opt.detail, root }, options);
    if (!rec.ok) return rec;
    // Recorded is not halted (#4035 review): the fix has not been tried yet.
    // The lookup after the re-run decides; this reports what is left.
    const attempts = find();
    return { ok: true, id: rec.id, verdict: 'recorded', count: attempts.length, remaining: Math.max(0, limit - attempts.length), attempts, ...lim };
  } finally {
    releaseLock(lock, { beforeRemove: options._beforeReleaseRemove });
  }
}

/**
 * The command-line entry (#4035 review): one JSON envelope whatever happens,
 * and exit 1 on a failure or a `halt` verdict — the code attribute-sweep and
 * review-outcome give a halt, so every halt in the --nonstop fix loop reads alike.
 *
 * @returns {{result: object, code: 0|1}}
 */
function main(argv, env = process.env, cwd = process.cwd(), seams = {}) {
  let result;
  try {
    result = cli(argv, env, cwd, seams);
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  return { result, code: result.ok && result.verdict !== 'halt' ? 0 : 1 };
}
module.exports.main = main;

if (require.main === module) {
  const { result, code } = main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(code);
}
