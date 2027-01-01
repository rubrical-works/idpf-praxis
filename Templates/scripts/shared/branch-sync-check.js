#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description Check branch sync status with upstream. Detects behind, ahead,
 *   diverged, and no-upstream states, and reports the post-fetch upstream tip.
 *   `--assess` adds what /sync-branch may offer: whether the upstream already
 *   holds all local work, a trial merge, and the planned move (#4758).
 *   On diverged, derives the analysis a person needs to pick a recovery path
 *   (fork point, each side's commits with issue refs and board status, the
 *   paths both sides touched, dirty paths the remote also changes, last pull)
 *   from read-only git (#3014). Non-blocking; used during session startup,
 *   /work Step 1c, /done Step 2 and /sync-branch.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Spawns bounded via lib/exec.js (#2469) — aliased to the original names
// so call sites are unchanged. execFileTimed is the shell-free form: anything
// derived from a ref name or read back from git config goes through it (#3042).
const { execTimed: execSync, execFileTimed } = require('./lib/exec.js');
const { planMoveToUpstream } = require('./lib/rebase-guard.js');

// gh.js ships only with enableGitHubWorkflow and this script may ship without it,
// so the implementer guard (#4090, #4109) is loaded at call time and skipped
// where gh.js is absent.
function guardGhArgs(args, opts) {
  let guard;
  try { guard = require('./lib/gh.js').guardGhArgs; } catch (err) { if (err && err.code === 'MODULE_NOT_FOUND') return; throw err; }
  guard(args, opts);
}

const EXEC_OPTS = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] };

/**
 * Upper bound on the upstream fetch (#2518).
 *
 * This script runs as a subprocess spawned by startup-hook.js, so it cannot
 * reach that file's private safeExec wrapper — there is no ambient timeout to
 * inherit. The only fallback would be the hook's 60s SIGKILL ladder, which is
 * the wrong outcome twice over: it stalls startup for a full minute, and it
 * marks the whole check as timed-out, discarding the cached-ref answer that
 * was available from the start. 10s keeps a slow network well inside the
 * ladder's first 15s warning stage.
 */
const FETCH_TIMEOUT_MS = 10000;

/**
 * Fetch the current branch's upstream ref so `behind` is measured against the
 * remote rather than the last-fetched ref (#2518).
 *
 * Best-effort by design: any failure — offline, auth rejected, timeout, no
 * configured upstream — returns false and leaves the caller to measure against
 * the cached ref. A failed fetch degrades accuracy, never availability.
 *
 * Shell-free by necessity (#3042): git accepts `$`, `(`, `)`, `;`, `&`,
 * `|` and backticks in a ref name, and the remote and merge ref come back
 * from config unsanitized. This runs unattended at every session start, so
 * each value is passed to git as one argv element and no shell ever sees it.
 *
 * @param {string} branch - Current branch name
 * @returns {boolean} true if the fetch ran successfully
 */
function fetchUpstream(branch) {
  if (!branch) return false;

  try {
    // Read remote and merge ref from config rather than splitting the upstream
    // name: branch names contain slashes, so 'origin/idpf/0.94.0' cannot be
    // decomposed into remote and ref by string manipulation.
    const remote = execFileTimed('git', ['config', `branch.${branch}.remote`], EXEC_OPTS).trim();
    const mergeRef = execFileTimed('git', ['config', `branch.${branch}.merge`], EXEC_OPTS).trim();
    if (!remote || !mergeRef) return false;

    // Scoped to the one ref. A bare `git fetch` pulls every branch on the remote.
    execFileTimed('git', ['fetch', '--quiet', remote, mergeRef], {
      ...EXEC_OPTS,
      timeout: FETCH_TIMEOUT_MS,
      // A credential prompt would block until the timeout fires; refusing the
      // prompt turns that into an immediate, catchable failure.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse the output of `git rev-list --left-right --count HEAD...@{upstream}`.
 * @param {string|null} output - Tab-separated "ahead\tbehind" string
 * @returns {{ status: string, ahead: number, behind: number } | null}
 */
function parseSyncStatus(output) {
  if (!output) return null;

  const trimmed = String(output).trim();
  const match = trimmed.match(/^\s*(\d+)\s+(\d+)\s*$/);
  if (!match) return null;

  const ahead = parseInt(match[1], 10);
  const behind = parseInt(match[2], 10);

  let status;
  if (ahead === 0 && behind === 0) {
    status = 'up-to-date';
  } else if (ahead > 0 && behind > 0) {
    status = 'diverged';
  } else if (behind > 0) {
    status = 'behind';
  } else {
    status = 'ahead';
  }

  return { status, ahead, behind };
}

/** The byte each letter escape in a C-quoted path stands for. */
const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/**
 * A path as git prints it outside `-z`, decoded (#4758). A name with non-ASCII
 * or control characters is quoted, its bytes escaped in octal
 * (`core.quotePath`). `status` also quotes a name holding a space, where
 * `diff --name-only` does not, so the two only compare once both are decoded.
 */
function unquotePath(value) {
  const quoted = /^"(.*)"$/.exec(value);
  if (!quoted) return value;
  const bytes = [];
  for (const [, octal, escape, plain] of quoted[1].matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (octal) bytes.push(parseInt(octal, 8));
    else if (escape) bytes.push(C_ESCAPES[escape] ?? escape.charCodeAt(0));
    else bytes.push(...Buffer.from(plain));
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Extract file paths from `git status --porcelain` output.
 *
 * Each line is `XY path`, or `XY orig -> dest` for a rename. Paths containing
 * special characters are C-quoted by git.
 *
 * @param {string} output - Raw porcelain output
 * @returns {string[]} Modified paths (rename destinations, not origins)
 */
function parsePorcelainPaths(output) {
  if (!output) return [];

  return String(output)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const rest = line.slice(3); // strip the two status columns and separator
      const arrow = rest.indexOf(' -> ');
      // A rename conflicts on where it lands, not where it came from.
      const target = arrow === -1 ? rest : rest.slice(arrow + 4);
      return unquotePath(target);
    })
    .filter(Boolean);
}

/**
 * Find modified paths that also change in the incoming diff (#2518).
 *
 * Dirtiness alone does not block a fast-forward — only dirty paths that the
 * incoming commits also touch do. Keying the offer on dirtiness instead of on
 * this intersection would refuse a safe update whenever any unrelated file is
 * modified, which is the common case.
 *
 * `range` names the incoming side. For `behind` the two-dot `HEAD..@{upstream}`
 * is exactly the incoming commits. For `diverged` (#3014) it is not: a two-tree
 * diff from a diverged tip also contains the local side's own edits as reverse
 * diffs, so every dirty file the local commits touched would read as
 * conflicting. The three-dot `HEAD...@{upstream}` is the remote side alone.
 *
 * @param {string} [range] - The incoming diff range
 * @returns {string[]} Paths that are both locally modified and changing upstream
 */
function detectConflictingPaths(range = 'HEAD..@{upstream}') {
  try {
    // No optional locks: a status must not rewrite the index to refresh it (#4758).
    const dirty = parsePorcelainPaths(execSync('git status --porcelain',
      { ...EXEC_OPTS, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }));
    if (dirty.length === 0) return [];

    // nosemgrep: child-process-exec-interpolated -- range is one of the two literal ranges its callers pass
    const incoming = new Set(splitLines(execSync(`git diff --name-only ${range}`, EXEC_OPTS)).map(unquotePath));

    const conflicting = dirty.filter((p) => incoming.has(p));
    // `git status` reports a new folder as one entry, ending in a slash.
    if (!dirty.some((p) => p.endsWith('/'))) return conflicting;
    return [...new Set([...conflicting, ...untrackedIncoming(range)])];
  } catch {
    // An unknown intersection must not fail the check. Reporting no conflicts
    // is the safe direction: the offer proceeds, and a ff-only pull that would
    // clobber something aborts on its own with git's own error.
    return [];
  }
}

/** Paths per `git ls-files` call. */
const LOOKUP_BATCH = 200;

/**
 * The incoming paths that are untracked files here, the ones inside an untracked
 * folder included (#4758). Asked about the incoming paths alone, so a large
 * untracked folder costs nothing, and in batches, so an upstream adding
 * thousands of files stays within a command line. NUL-terminated throughout: a
 * quoted name would match nothing. A failed lookup returns none rather than
 * losing the tracked conflicts.
 */
function untrackedIncoming(range) {
  try {
    const incoming = nulList(execFileTimed('git', ['diff', '--name-only', '-z', range], EXEC_OPTS));
    const found = [];
    for (let i = 0; i < incoming.length; i += LOOKUP_BATCH) {
      const paths = incoming.slice(i, i + LOOKUP_BATCH).map((p) => `:(top,literal)${p}`);
      found.push(...nulList(execFileTimed('git',
        ['ls-files', '-z', '--others', '--exclude-standard', '--full-name', '--', ...paths], EXEC_OPTS)));
    }
    return found;
  } catch {
    return [];
  }
}

/** Non-empty, trimmed lines of a command's output. */
function splitLines(output) {
  return String(output || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

// ======================================
//  Divergence analysis (#3014)
// ======================================
//
// Everything below is read-only git. The hook renders these fields; it never
// re-derives them, and nothing in this section chooses a strategy — picking
// rebase over merge is /done Step 2's and /sync-branch's decision, taken when
// the user is looking at the change (#2518, #2668).

/**
 * Upper bound on board-status lookups per run (#3014).
 *
 * Each distinct referenced issue costs one `gh pmu view` spawn at session
 * start. A long divergence could otherwise walk the startup block into its
 * timeout ladder; five covers the common shape (one or two issues per side)
 * and the envelope says when the cap was hit, so the omission is visible.
 */
const MAX_ISSUE_LOOKUPS = 5;

/** Field separator in the `git log --format` records parsed below. */
const US = '\x1f';

/**
 * Every distinct `#N` in a commit subject, in order of first appearance.
 *
 * Deliberately not restricted to `Refs #N`: `Related to`, `Part of`, `Fixes`
 * and bare `#N` all name an issue the commit belongs to, and the consumer
 * wants to know which issues a side is about, not which keyword was used.
 *
 * @param {string} subject
 * @returns {number[]}
 */
function extractIssueRefs(subject) {
  const seen = new Set();
  for (const m of String(subject || '').matchAll(/#(\d+)\b/g)) {
    seen.add(parseInt(m[1], 10));
  }
  return [...seen];
}

/**
 * Parse `git log --format=%H%x1f%s%x1f%aI` output into commit records.
 *
 * @param {string} output
 * @returns {{ sha: string, subject: string, authorDate: string, issues: number[] }[]}
 */
function parseCommitLog(output) {
  return splitLines(output).map((line) => {
    const [sha = '', subject = '', authorDate = ''] = line.split(US);
    return { sha, subject, authorDate, issues: extractIssueRefs(subject) };
  }).filter((c) => c.sha);
}

/**
 * The most recent pull recorded in the reflog, or null.
 *
 * Input is `git reflog show HEAD --format=%gs%x1f%cI`: the reflog subject
 * (`pull --ff-only: Fast-forward`, `commit: …`, `rebase (finish): …`) and the
 * entry's date. A pull's subject begins with `pull`; the first such entry is
 * the latest, since the reflog is newest-first.
 *
 * @param {string} output
 * @returns {{ subject: string, date: string } | null}
 */
function parseLastPull(output) {
  for (const line of splitLines(output)) {
    const [subject = '', date = ''] = line.split(US);
    if (/^pull\b/.test(subject)) return { subject, date };
  }
  return null;
}

/**
 * Board status for each distinct issue the local commits reference, capped.
 *
 * `gh` may be absent, unauthenticated or offline at session start; a failed
 * lookup yields `status: null` for that issue and the analysis continues —
 * the number is still useful on its own. Lookups are read-only.
 *
 * @param {number[]} numbers - distinct issue numbers, in order
 * @returns {{ statuses: { number: number, status: string|null }[], truncated: boolean }}
 */
function lookupIssueStatuses(numbers) {
  const wanted = numbers.slice(0, MAX_ISSUE_LOOKUPS);
  const statuses = wanted.map((number) => {
    try {
      guardGhArgs(['pmu', 'view', String(number), '--json=status', '--jq=.status'], { spawnFns: [execSync], source: 'branch-sync-check.js' });
      // nosemgrep: child-process-exec-interpolated -- number is an integer from extractIssueRefs (#(\d+))
      const raw = execSync(`gh pmu view ${number} --json=status --jq=.status`, EXEC_OPTS).trim();
      const status = raw.replace(/^"(.*)"$/, '$1');
      return { number, status: status || null };
    } catch {
      return { number, status: null };
    }
  });
  return { statuses, truncated: numbers.length > wanted.length };
}

/** Inert analysis fields, carried on every status so the envelope shape is stable. */
function emptyAnalysis() {
  return {
    forkPoint: null,
    localCommits: [],
    remoteCommits: [],
    overlappingPaths: [],
    lastPull: null,
    issueStatuses: [],
    issueStatusesTruncated: false,
  };
}

/**
 * Derive the divergence analysis from read-only git (#3014).
 *
 * Each step degrades independently: a failing `merge-base` leaves `forkPoint`
 * null while the commit lists still populate. The status is the load-bearing
 * answer and is never at risk here; the analysis is evidence beside it.
 *
 * @returns {ReturnType<typeof emptyAnalysis>}
 */
function analyzeDivergence() {
  const out = emptyAnalysis();

  try {
    const sha = execSync('git merge-base HEAD @{upstream}', EXEC_OPTS).trim();
    if (sha) {
      // nosemgrep: child-process-exec-interpolated -- sha is git merge-base output
      const subject = execSync(`git log -1 --format=%s ${sha}`, EXEC_OPTS).trim();
      out.forkPoint = { sha, subject };
    }
  } catch { /* forkPoint stays null */ }

  const FORMAT = '--format=%H%x1f%s%x1f%aI';
  try {
    // nosemgrep: child-process-exec-interpolated -- FORMAT is a literal
    out.localCommits = parseCommitLog(execSync(`git log @{upstream}..HEAD ${FORMAT}`, EXEC_OPTS));
  } catch { /* stays [] */ }
  try {
    // nosemgrep: child-process-exec-interpolated -- FORMAT is a literal
    out.remoteCommits = parseCommitLog(execSync(`git log HEAD..@{upstream} ${FORMAT}`, EXEC_OPTS));
  } catch { /* stays [] */ }

  try {
    const localSide = splitLines(execSync('git diff --name-only @{upstream}...HEAD', EXEC_OPTS));
    const remoteSide = new Set(splitLines(execSync('git diff --name-only HEAD...@{upstream}', EXEC_OPTS)));
    out.overlappingPaths = localSide.filter((p) => remoteSide.has(p));
  } catch { /* stays [] */ }

  try {
    out.lastPull = parseLastPull(execSync('git reflog show HEAD --format=%gs%x1f%cI', EXEC_OPTS));
  } catch { /* stays null */ }

  const numbers = [];
  for (const c of out.localCommits) {
    for (const n of c.issues) if (!numbers.includes(n)) numbers.push(n);
  }
  const { statuses, truncated } = lookupIssueStatuses(numbers);
  out.issueStatuses = statuses;
  out.issueStatusesTruncated = truncated;

  return out;
}

/**
 * Resolve the upstream tip after the fetch (#2635).
 *
 * /done Step 2 pins this before rebasing and pushing, and /work Step 1c
 * reports it. Resolved via `@{upstream}` rather than a hand-built
 * `remote/branch` name for the same reason fetchUpstream reads git config:
 * branch names contain slashes. Best-effort — the status is the load-bearing
 * answer, so a failure here yields null, never a thrown error.
 *
 * @returns {string|null} Full SHA of the upstream ref, or null
 */
function resolveUpstreamSha() {
  try {
    const sha = execSync('git rev-parse @{upstream}', EXEC_OPTS).trim();
    return sha || null;
  } catch {
    return null;
  }
}

// ======================================
//  Resolution assessment (#4758)
// ======================================
//
// Run by /sync-branch (`--assess`), not at session start. Everything here is
// read-only for the working tree, the index and refs. It answers one question:
// does this checkout hold anything the upstream does not already have?

/** Ceiling for one git listing: a whole tree of a large repository. */
const ASSESS_MAX_BUFFER = 64 * 1024 * 1024;

/** A path that does not exist on one side, and one whose content cannot be read. */
const ABSENT = 'absent';
const UNREADABLE = 'unreadable';

/** git, shell-free, at the repository root. */
function gitRead(top, args, opts = {}) {
  return String(execFileTimed('git', ['-C', top, ...args],
    { ...EXEC_OPTS, maxBuffer: ASSESS_MAX_BUFFER, ...opts }) || '');
}

/** The entries of a NUL-terminated listing. */
function nulList(output) {
  return String(output || '').split('\0').filter(Boolean);
}

/**
 * Every file of a commit's tree as `path -> "mode oid"`. A fetched tree is
 * outside input and the paths are read from disk, so one that climbs out of the
 * repository fails the assessment. Both separators are split on: to git a
 * backslash is part of a name, to Windows it starts a new segment.
 */
function treeEntries(top, rev) {
  const entries = new Map();
  for (const record of nulList(gitRead(top, ['ls-tree', '-r', '-z', '--full-tree', rev]))) {
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    const file = record.slice(tab + 1);
    if (file.split(/[/\\]/).includes('..')) throw new Error(`unsafe path in the tree of ${rev}: ${file}`);
    entries.set(file, `${mode} ${oid}`);
  }
  return entries;
}

const entryOf = (entries, p) => entries.get(p) || ABSENT;

/** `--raw -z --no-renames` output as records. */
function parseRawDiff(output) {
  const tokens = String(output || '').split('\0');
  const records = [];
  for (let i = 0; i < tokens.length - 1; i++) {
    const head = tokens[i].replace(/^\n+/, '');
    if (!head.startsWith(':')) continue;
    const [, newMode, , newOid, status] = head.slice(1).split(' ');
    records.push({ newMode, newOid, status, path: tokens[++i] });
  }
  return records;
}

/** The "mode oid" a raw-diff record leaves at its path. */
const recordEntry = (record) => (record.status === 'D' ? ABSENT : `${record.newMode} ${record.newOid}`);

/**
 * A raw diff from a plumbing command. `diff-index`, not
 * `diff`: porcelain `diff` rewrites the index to refresh its stat cache, and
 * the analysis leaves the index as it found it.
 */
const rawDiff = (top, command, ...args) => parseRawDiff(gitRead(top, [command, '-r', '-z', '--raw', '--no-renames', '--no-abbrev', ...args]));

const stagedChanges = (top) => rawDiff(top, 'diff-index', '--cached', '--ita-invisible-in-index', 'HEAD');

/**
 * The tracked paths `git status` finds changed. It refreshes the stat cache in
 * memory and, with optional locks off, writes nothing back.
 */
function changedPaths(top) {
  const output = gitRead(top, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no'],
    { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return new Set(nulList(output).map((entry) => entry.slice(3)));
}

/**
 * The records whose file really differs from the old side, each with the entry
 * the disk holds. Plumbing also lists files whose timestamp alone moved, so
 * only paths in `changed` are read.
 */
function changedOnDisk(top, records, changed, oldEntry) {
  return records
    .filter((r) => changed.has(r.path))
    .map((r) => ({ ...r, entry: r.status === 'D' ? ABSENT : worktreeEntry(top, r.path, r.newMode) }))
    .filter((r) => r.status === 'D' || r.entry !== oldEntry(r));
}

/**
 * Every version each path has held on the upstream's own line (first parent)
 * since the fork point.
 */
function upstreamVersions(top, forkSha, upstreamSha) {
  const versions = new Map();
  if (!forkSha) return versions;
  const output = gitRead(top, ['log', '--first-parent', '-m', '--raw', '--no-renames', '--no-abbrev', '-z',
    '--format=', `${forkSha}..${upstreamSha}`]);
  for (const record of parseRawDiff(output)) {
    if (!versions.has(record.path)) versions.set(record.path, new Set());
    versions.get(record.path).add(recordEntry(record));
  }
  return versions;
}

/** The "mode oid" the file on disk would be stored as, filters applied. */
function worktreeEntry(top, p, mode) {
  // A name that is not UTF-8 decodes to U+FFFD and no longer finds its file,
  // which would read as deleted — and so, perhaps, as what the upstream holds.
  if (p.includes('\uFFFD')) return UNREADABLE;
  const full = path.join(top, p);
  try {
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      return `120000 ${gitRead(top, ['hash-object', '--stdin'], { input: fs.readlinkSync(full) }).trim()}`;
    }
    if (!stat.isFile()) return UNREADABLE;
    const oid = gitRead(top, ['hash-object', `--path=${p}`, '--', full]).trim();
    return `${mode || (stat.mode & 0o111 ? '100755' : '100644')} ${oid}`;
  } catch (err) {
    return err.code === 'ENOENT' ? ABSENT : UNREADABLE;
  }
}

/**
 * How one version of a path stands against the upstream:
 *   identical  what the upstream tip holds
 *   earlier    what the upstream held at some point since the fork, or the
 *              fork's own version where the local commits leave it unchanged
 *   differs    anything else
 */
function classifyEntry(p, entry, ctx) {
  if (entry === entryOf(ctx.upstream, p)) return 'identical';
  if (!ctx.forkSha) return 'differs';
  const fork = entryOf(ctx.fork, p);
  // Going back to the fork's version is a revert unless HEAD never left it.
  if (entry === fork) return entryOf(ctx.head, p) === fork ? 'earlier' : 'differs';
  return ctx.versions.get(p)?.has(entry) ? 'earlier' : 'differs';
}

const STATE_RANK = { identical: 0, earlier: 1, differs: 2 };
const worseState = (a, b) => (STATE_RANK[a] >= STATE_RANK[b] ? a : b);

/** Staged and unstaged changes to tracked files, each path classified once. */
function assessTracked(top, ctx) {
  const files = new Map();
  const add = (p, entry) => {
    const state = classifyEntry(p, entry, ctx);
    const known = files.get(p);
    files.set(p, {
      path: p,
      state: known ? worseState(known.state, state) : state,
      tracked: true,
      upstreamChanges: entryOf(ctx.head, p) !== entryOf(ctx.upstream, p),
    });
  };
  for (const r of stagedChanges(top)) {
    ctx.staged.set(r.path, recordEntry(r));
    add(r.path, recordEntry(r));
  }
  for (const r of changedOnDisk(top, rawDiff(top, 'diff-index', 'HEAD'), changedPaths(top), (d) => entryOf(ctx.head, d.path))) {
    ctx.disk.set(r.path, r.entry);
    add(r.path, r.entry);
  }
  return [...files.values()];
}

/**
 * The untracked parent that stands where the upstream needs a directory, '' when
 * a tracked one does (the tracked changes cover it), or null when nothing does.
 */
function blockingParent(top, p, indexPaths) {
  const parts = p.split('/');
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join('/');
    let stat;
    try { stat = fs.lstatSync(path.join(top, prefix)); } catch { return null; }
    if (!stat.isDirectory()) return indexPaths.has(prefix) ? '' : prefix;
  }
  return null;
}

/** The paths among `paths` that git ignores. */
function ignoredAmong(top, paths) {
  if (paths.length === 0) return new Set();
  try {
    return new Set(nulList(gitRead(top, ['check-ignore', '-z', '--stdin'], { input: paths.join('\0') })));
  } catch (err) {
    if (err.status === 1) return new Set(); // nothing ignored
    throw err;
  }
}

/**
 * Files on disk, untracked or ignored, where the upstream adds a path. Read from
 * the two trees, not from `git status`, so a new folder is not reported as one
 * entry and an ignored file — which git overwrites without asking — is not missed.
 */
function assessUntracked(top, ctx, indexPaths) {
  const found = new Map();
  for (const p of ctx.upstream.keys()) {
    if (ctx.head.has(p) || indexPaths.has(p)) continue;
    const parent = blockingParent(top, p, indexPaths);
    if (parent === '') continue;
    if (parent !== null) {
      found.set(parent, 'differs');
      continue;
    }
    let stat;
    try { stat = fs.lstatSync(path.join(top, p)); } catch { continue; }
    if (stat.isDirectory()) {
      if (nulList(gitRead(top, ['ls-files', '-o', '-z', '--', `:(literal)${p}`])).length > 0) found.set(p, 'differs');
      continue;
    }
    const entry = worktreeEntry(top, p);
    ctx.untracked.set(p, entry);
    found.set(p, classifyEntry(p, entry, ctx));
  }
  const ignored = ignoredAmong(top, [...found.keys()]);
  return [...found].map(([p, state]) => ({
    path: p, state, tracked: false, upstreamChanges: true, ...(ignored.has(p) ? { ignored: true } : {}),
  }));
}

/**
 * Every file the local commits changed, each classified by what HEAD holds now
 * — a file of a commit that turns out unique included.
 */
function assessCommitted(top, ctx, upstreamSha) {
  const paths = new Set(parseRawDiff(gitRead(top, ['log', '--raw', '--no-renames', '--no-abbrev', '-z',
    '--format=', `${upstreamSha}..HEAD`])).map((r) => r.path));
  // A merge commit lists no files of its own; the net change since the fork does.
  if (ctx.forkSha) for (const r of rawDiff(top, 'diff-tree', ctx.forkSha, 'HEAD')) paths.add(r.path);
  return [...paths].sort((a, b) => a.localeCompare(b))
    .map((p) => ({ path: p, state: classifyEntry(p, entryOf(ctx.head, p), ctx) }));
}

/**
 * The local commits, each superseded or unique. The rule (#4758):
 *
 *   A commit is superseded when it is not a merge, it changes at least one
 *   file, and every file it changes ends — in HEAD — identical to the upstream
 *   or at an earlier upstream version. Everything else is unique: a merge can
 *   carry a resolution of its own, and a commit with no file has nothing that
 *   could show the upstream holds it.
 *
 * HEAD's version is what counts, not the commit's own: an intermediate version
 * the branch itself replaced is not work the branch still holds.
 */
function classifyCommits(top, ctx, upstreamSha) {
  const log = gitRead(top, ['log', '--format=%H%x1f%P%x1f%s', `${upstreamSha}..HEAD`]);
  return splitLines(log).map((line) => {
    const [sha, parents, ...subject] = line.split(US);
    const commit = { sha, subject: subject.join(US), verdict: 'unique', reason: null, files: [], uniqueFiles: [] };
    if (parents.split(' ').length > 1) return { ...commit, reason: 'merge commit' };

    const changed = parseRawDiff(gitRead(top, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--root', '--no-commit-id', sha]));
    const files = changed.map((r) => ({ path: r.path, state: classifyEntry(r.path, entryOf(ctx.head, r.path), ctx) }));
    if (files.length === 0) return { ...commit, reason: 'changes no file' };

    const uniqueFiles = files.filter((f) => f.state === 'differs').map((f) => f.path);
    return uniqueFiles.length > 0
      ? { ...commit, files, uniqueFiles, reason: 'holds content the upstream does not have' }
      : { ...commit, files, verdict: 'superseded' };
  });
}

/**
 * The paths a trial merge of the upstream into HEAD would conflict in, `[]`
 * when it is clean, or null when it could not be run (git older than 2.38,
 * unrelated histories). `merge-tree --write-tree` writes loose objects only:
 * no working file, index entry or ref.
 *
 * It is one three-way merge of the two tips, while a rebase replays commit by
 * commit, so a rebase can still conflict where this is clean; the rebase guard
 * aborts in that case.
 */
function predictConflicts(top, upstreamSha) {
  try {
    gitRead(top, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', upstreamSha]);
    return [];
  } catch (err) {
    if (err.status !== 1) return null;
    // The first record is the tree the trial merge wrote.
    return [...new Set(nulList(err.stdout).slice(1))];
  }
}

/**
 * Tracked files whose changes git hides from every diff and status —
 * assume-unchanged and skip-worktree — but that differ on disk from the index.
 */
function assessHidden(top, ctx) {
  const hidden = [];
  for (const record of nulList(gitRead(top, ['ls-files', '-v', '-s', '-z']))) {
    const tab = record.indexOf('\t');
    const [tag, mode, oid] = record.slice(0, tab).split(' ');
    if (tag !== 'S' && tag === tag.toUpperCase()) continue;
    const p = record.slice(tab + 1);
    const entry = worktreeEntry(top, p, mode);
    if (entry === ABSENT || entry === `${mode} ${oid}`) continue;
    hidden.push({
      path: p, state: 'differs', tracked: true, hidden: true,
      upstreamChanges: entryOf(ctx.head, p) !== entryOf(ctx.upstream, p),
    });
  }
  return hidden;
}

const OPERATIONS = [
  ['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase or patch apply'], ['MERGE_HEAD', 'a merge'],
  ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert'],
];

/** The git operation the checkout is in the middle of, or null. */
function operationInProgress(top) {
  const gitDir = path.resolve(top, gitRead(top, ['rev-parse', '--git-dir']).trim());
  const found = OPERATIONS.find(([state]) => fs.existsSync(path.join(gitDir, state)));
  if (found) return found[1];
  return gitRead(top, ['ls-files', '-u', '-z']) ? 'a conflict resolution' : null;
}

/** The paths of the files a predicate keeps. */
const pathsWhere = (files, keep) => files.filter(keep).map((f) => f.path);

/**
 * A change the move would lose or could not save: content the upstream never
 * had, or an ignored file that only forcing git could put in the backup.
 */
const holdsUniqueContent = (f) => f.state === 'differs' || Boolean(f.ignored && f.state !== 'identical');

/**
 * Whether a rebase may be offered, and whether to recommend it.
 *
 * @returns {{ offered: boolean, recommended: boolean, reasons: string[] }}
 */
function assessRebase({ uncommittedFiles, predictedConflicts }) {
  const tracked = pathsWhere(uncommittedFiles, (f) => f.tracked && !(f.hidden && !f.upstreamChanges));
  if (tracked.length > 0) {
    return { offered: false, recommended: false, reasons: [`Rebase not offered: uncommitted tracked changes (${tracked.join(', ')}). Commit them first.`] };
  }
  // git overwrites an ignored file without asking, so it never gets the chance to refuse.
  const ignored = pathsWhere(uncommittedFiles, (f) => f.ignored && f.state !== 'identical');
  if (ignored.length > 0) {
    return { offered: false, recommended: false, reasons: [`Rebase not offered: it would overwrite the ignored ${ignored.join(', ')}.`] };
  }

  const reasons = [];
  const untracked = pathsWhere(uncommittedFiles, (f) => !f.tracked && !f.ignored);
  if (untracked.length > 0) reasons.push(`Rebase not recommended: git will not overwrite untracked ${untracked.join(', ')}.`);
  if (predictedConflicts === null) {
    reasons.push('Rebase not recommended: the trial merge could not run, so conflicts cannot be predicted.');
  } else if (predictedConflicts.length > 0) {
    reasons.push(`Rebase not recommended: a trial merge predicts conflicts in ${predictedConflicts.join(', ')}.`);
  }
  return { offered: true, recommended: reasons.length === 0, reasons };
}

/**
 * The one verdict /sync-branch acts on: what it may offer, which of those it
 * recommends, and why anything is withheld.
 *
 * @returns {{ recommended: 'move'|'rebase'|'fast-forward'|'leave', offered: string[], reasons: string[] }}
 */
function recommend(status, facts) {
  const { uncommittedFiles, uniqueCommits, uniqueFiles, operationInProgress: operation } = facts;
  if (operation) {
    return { recommended: 'leave', offered: [], reasons: [`Nothing offered: ${operation} is in progress. Finish or abort it first.`] };
  }

  // git overwrites an identical ignored file with the same bytes; anything else
  // the upstream also changes stands in the way of an integration.
  const obstructed = uncommittedFiles.some((f) => f.upstreamChanges && !(f.ignored && f.state === 'identical'));
  if (status === 'behind' && !obstructed) {
    return { recommended: 'fast-forward', offered: ['fast-forward'], reasons: [] };
  }

  const unique = [];
  if (uniqueCommits.length > 0) unique.push(`unique commit(s) ${uniqueCommits.map((c) => c.sha.slice(0, 7)).join(', ')}`);
  if (uniqueFiles.length > 0) unique.push(`unique file(s) ${uniqueFiles.join(', ')}`);
  if (unique.length === 0) return { recommended: 'move', offered: ['move'], reasons: [] };
  const reasons = [`Move not offered: ${unique.join('; ')}.`];

  if (status === 'behind') {
    const blocking = pathsWhere(uncommittedFiles, (f) => f.upstreamChanges);
    return { recommended: 'leave', offered: [], reasons: [...reasons, `Fast-forward not offered: the upstream also changes ${blocking.join(', ')}.`] };
  }

  const rebase = assessRebase(facts);
  return {
    recommended: rebase.recommended ? 'rebase' : 'leave',
    offered: rebase.offered ? ['rebase'] : [],
    reasons: [...reasons, ...rebase.reasons],
  };
}

/**
 * The trees the saving commits must produce, built from what was judged and
 * nothing read since: HEAD with the judged index applied, then with the judged
 * disk versions applied on top. A scratch index holds them, so the real one is
 * not written.
 *
 * @param {Map<string, string>} staged - judged index entries
 * @param {Map<string, string>} onDisk - judged entries of the files to be added
 */
function judgedTrees(top, headSha, staged, onDisk) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-branch-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') };
  const apply = (entries) => {
    const info = [...entries].map(([p, entry]) => {
      // Mode 0 removes the path.
      const [mode, oid] = entry === ABSENT ? ['0', '0'.repeat(headSha.length)] : entry.split(' ');
      return `${mode} ${oid}\t${p}\0`;
    }).join('');
    gitRead(top, ['update-index', '-z', '--index-info'], { env, input: info });
    // --missing-ok: a disk version has a blob id and, until it is added, no blob.
    return gitRead(top, ['write-tree', '--missing-ok'], { env }).trim();
  };
  try {
    gitRead(top, ['read-tree', headSha], { env });
    return { staged: apply(staged), edits: apply(onDisk) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The move for a checkout whose every change the upstream already holds. */
function planMove(top, branch, upstreamSha, ctx, uncommittedFiles) {
  const headSha = gitRead(top, ['rev-parse', 'HEAD']).trim();
  // An ignored file reaching here is identical to the upstream's: nothing to save.
  const untrackedPaths = pathsWhere(uncommittedFiles, (f) => !f.tracked && !f.ignored);
  const inIndex = (p) => ctx.staged.get(p) ?? entryOf(ctx.head, p);
  const tracked = [...new Set([...ctx.staged.keys(), ...ctx.disk.keys()])];
  const trackedPaths = tracked.filter((p) => (ctx.disk.get(p) ?? entryOf(ctx.head, p)) !== inIndex(p));
  const hasStaged = ctx.staged.size > 0;
  const toAdd = new Map([
    ...trackedPaths.map((p) => [p, ctx.disk.get(p) ?? entryOf(ctx.head, p)]),
    ...untrackedPaths.map((p) => [p, ctx.untracked.get(p)]),
  ]);
  const trees = judgedTrees(top, headSha, ctx.staged, toAdd);
  const { pathspec, ...move } = planMoveToUpstream({
    branch, headSha, upstreamSha, hasStaged, trackedPaths, untrackedPaths,
    stagedTree: trees.staged, editsTree: trees.edits,
    pathspecDir: path.join(path.resolve(top, gitRead(top, ['rev-parse', '--git-dir']).trim()), 'sync-branch'),
  });
  // The one file the assessment writes: a list under the git directory, no
  // part of the working tree, index or refs.
  if (pathspec) {
    fs.mkdirSync(path.dirname(pathspec.file), { recursive: true });
    fs.writeFileSync(pathspec.file, pathspec.content);
  }
  return move;
}

/**
 * Assess a behind or diverged branch against the pinned upstream commit.
 *
 * @param {'behind'|'diverged'} status
 * @param {string} upstreamSha
 * @returns {object} `data.resolution`
 */
function assessResolution(status, upstreamSha, branch) {
  const top = String(execFileTimed('git', ['rev-parse', '--show-toplevel'], EXEC_OPTS)).trim();
  let forkSha = null;
  try { forkSha = gitRead(top, ['merge-base', 'HEAD', upstreamSha]).trim() || null; } catch { /* unrelated histories */ }
  const ctx = {
    forkSha,
    head: treeEntries(top, 'HEAD'),
    upstream: treeEntries(top, upstreamSha),
    fork: forkSha ? treeEntries(top, forkSha) : new Map(),
    versions: upstreamVersions(top, forkSha, upstreamSha),
    // What was judged, by path: the index, the tracked files on disk, the untracked ones.
    staged: new Map(),
    disk: new Map(),
    untracked: new Map(),
  };
  const indexPaths = new Set(nulList(gitRead(top, ['ls-files', '-z'])));
  const tracked = assessTracked(top, ctx);
  const listed = new Set(tracked.map((f) => f.path));
  const uncommittedFiles = [
    ...tracked,
    ...assessHidden(top, ctx).filter((f) => !listed.has(f.path)),
    ...assessUntracked(top, ctx, indexPaths),
  ].sort((a, b) => a.path.localeCompare(b.path));
  const commits = classifyCommits(top, ctx, upstreamSha);
  const committedFiles = assessCommitted(top, ctx, upstreamSha);
  const facts = {
    commits,
    committedFiles,
    uncommittedFiles,
    uniqueCommits: commits.filter((c) => c.verdict === 'unique').map(({ sha, subject, reason }) => ({ sha, subject, reason })),
    uniqueFiles: [...new Set([
      ...pathsWhere(committedFiles, (f) => f.state === 'differs'),
      ...pathsWhere(uncommittedFiles, holdsUniqueContent),
    ])].sort((a, b) => a.localeCompare(b)),
    operationInProgress: operationInProgress(top),
    predictedConflicts: status === 'diverged' ? predictConflicts(top, upstreamSha) : null,
  };
  const verdict = recommend(status, facts);
  return { ...facts, ...verdict, move: verdict.recommended === 'move' ? planMove(top, branch, upstreamSha, ctx, uncommittedFiles) : null };
}

/**
 * assessResolution(), degrading to a verdict that offers nothing: a resolution
 * that could not be established is never one to act on.
 */
function assessOrLeave(status, upstreamSha, branch) {
  try {
    return assessResolution(status, upstreamSha, branch);
  } catch (err) {
    const error = String(err.stderr || '').trim() || err.message;
    return { recommended: 'leave', offered: [], reasons: [`The assessment failed: ${error}`], move: null, error };
  }
}

/**
 * Detect the sync status of the current branch with its upstream.
 * @param {{ assess?: boolean }} [options] - `assess` adds `resolution` on a
 *   behind or diverged branch (#4758); the session-start callers leave it off
 * @returns {{ branch: string, status: string, ahead: number, behind: number,
 *   fetched: boolean, conflictingPaths: string[], upstreamSha: string|null,
 *   forkPoint: {sha: string, subject: string}|null,
 *   localCommits: object[], remoteCommits: object[], overlappingPaths: string[],
 *   lastPull: {subject: string, date: string}|null,
 *   issueStatuses: {number: number, status: string|null}[],
 *   issueStatusesTruncated: boolean } | null}
 */
function detectBranchSync({ assess = false } = {}) {
  let branch;
  try {
    branch = execSync('git branch --show-current', EXEC_OPTS).trim();
  } catch {
    return null;
  }

  const fetched = fetchUpstream(branch);
  const base = { branch, fetched, conflictingPaths: [], upstreamSha: null, resolution: null, ...emptyAnalysis() };
  const noUpstream = { ...base, status: 'no-upstream', ahead: 0, behind: 0 };

  let parsed;
  try {
    parsed = parseSyncStatus(
      execSync('git rev-list --left-right --count HEAD...@{upstream}', EXEC_OPTS)
    );
  } catch {
    // #3273: a configured upstream that no longer resolves — typically the
    // branch was deleted on the remote — is not "no upstream". Reporting it as
    // configuration hid the deletion from every consumer.
    let configured = '';
    try {
      // Shell-free, as fetchUpstream (#3042): the branch name reaches git as one argv element.
      configured = String(execFileTimed('git', ['config', `branch.${branch}.merge`], EXEC_OPTS) || '').trim();
    } catch { /* not configured */ }
    return configured ? { ...base, status: 'upstream-gone', ahead: 0, behind: 0 } : noUpstream;
  }
  if (!parsed) return noUpstream;

  // The intersection costs two more spawns, so it is computed only where a
  // consumer acts on it: `behind` (the ff-only offer) and, since #3014,
  // `diverged` (the dirty-tree wrinkle a rebase trips over). The ranges differ
  // — see detectConflictingPaths. Every other state keeps the empty array, so
  // the envelope shape stays stable for consumers.
  let conflictingPaths = [];
  let analysis = {};
  if (parsed.status === 'behind') {
    conflictingPaths = detectConflictingPaths();
  } else if (parsed.status === 'diverged') {
    conflictingPaths = detectConflictingPaths('HEAD...@{upstream}');
    analysis = analyzeDivergence();
  }

  const upstreamSha = resolveUpstreamSha();
  const resolution = assess && (parsed.status === 'behind' || parsed.status === 'diverged')
    ? assessOrLeave(parsed.status, upstreamSha, branch)
    : null;

  return { ...base, ...parsed, conflictingPaths, upstreamSha, resolution, ...analysis };
}

// ======================================
//  Main Entry Point
// ======================================

/**
 * The /work Step 1c action for a sync result (#4493), so the rule acts on a
 * verdict rather than branching on the status itself:
 *   offer-ff        `behind`, no conflicting paths — offer the fast-forward
 *   ask-stale-base  `behind`, conflicting paths — no pull offer; ask whether to
 *                   continue on the stale base or STOP
 *   stop            `diverged` — report ahead/behind and STOP
 *   continue        every other status, `upstream-gone` included (#3273) — it
 *                   is reported, never read as `no-upstream`
 *   warn-continue   the status could not be determined (`success: false`)
 * @param {{status: string, conflictingPaths?: string[]}|null} result
 * @returns {'offer-ff'|'ask-stale-base'|'stop'|'continue'|'warn-continue'}
 */
function workAction(result) {
  if (!result) return 'warn-continue';
  if (result.status === 'behind') return (result.conflictingPaths || []).length > 0 ? 'ask-stale-base' : 'offer-ff';
  if (result.status === 'diverged') return 'stop';
  return 'continue';
}

/**
 * The CLI envelope for a detectBranchSync() result (null when undetermined).
 * @returns {{success: boolean, message: string, data: object}}
 */
function buildEnvelope(result) {
  if (!result) {
    return { success: false, message: 'Could not determine branch sync status.', data: { skipped: true, workAction: workAction(null) } };
  }
  const skipped = result.status === 'up-to-date' || result.status === 'no-upstream'
    ? { skipped: result.status === 'no-upstream' }
    : {};
  return { success: true, message: buildMessage(result), data: { ...result, ...skipped, workAction: workAction(result) } };
}

if (require.main === module) {
  console.log(JSON.stringify(buildEnvelope(detectBranchSync({ assess: process.argv.includes('--assess') }))));
}

/**
 * Build the human-readable envelope message for a sync result.
 *
 * A failed upstream fetch means the counts came from a cached
 * remote-tracking ref, so an unqualified "is up to date with upstream"
 * asserts a parity nothing confirmed — and that is the one status where
 * the consumers otherwise emit nothing at all, making a stale all-clear
 * indistinguishable from a verified one (#2687).
 *
 * `no-upstream` is left alone: fetchUpstream() returns false whenever no
 * remote or mergeRef is configured, so that status always carries
 * fetched:false and a caveat would report configuration as failure.
 *
 * @param {{ branch: string, status: string, fetched?: boolean }} result
 * @returns {string}
 */
function buildMessage(result) {
  if (result.status === 'no-upstream') {
    return `Branch '${result.branch}' has no upstream tracking branch.`;
  }
  if (result.status === 'up-to-date') {
    return result.fetched === false
      ? `Branch '${result.branch}' matches its cached remote-tracking ref, but the upstream fetch failed — parity is unverified and the branch may be behind.`
      : `Branch '${result.branch}' is up to date with upstream.`;
  }
  return `Branch '${result.branch}' is ${result.status} upstream.`;
}

module.exports = {
  parseSyncStatus,
  buildMessage,
  workAction,
  buildEnvelope,
  parsePorcelainPaths,
  fetchUpstream,
  detectConflictingPaths,
  resolveUpstreamSha,
  detectBranchSync,
  analyzeDivergence,
  parseCommitLog,
  extractIssueRefs,
  parseLastPull,
  lookupIssueStatuses,
  FETCH_TIMEOUT_MS,
  MAX_ISSUE_LOOKUPS
};
