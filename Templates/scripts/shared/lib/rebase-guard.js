#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description The one rebase / fast-forward sequence /done Step 2, /work Step 1c
 *   and /sync-branch share (#3014). `rebaseOntoUpstream()` rebases onto @{u} and
 *   on conflict captures the unmerged paths, aborts and reports them;
 *   `fastForwardFromUpstream()` runs `git pull --ff-only` and reports git's
 *   refusal verbatim with no fallback. `planMoveToUpstream()` returns, without
 *   running them, the commands that move a superseded branch to the upstream.
 *   Every command it can issue or plan is built from a frozen list checked
 *   against the shared prohibitions: never --force, never stash, never merge,
 *   never checkout --. CLI: `--rebase` | `--ff-only`.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * WHY ONE HELPER. #2635 wrote the rebase guard inline in /done Step 2.3 and the
 * fast-forward offer inline in /work Step 1c; /sync-branch (#3014) needed both.
 * A sequence stated in three specs is three copies for one to drift, and the
 * prohibitions beside it (never force, never stash, never merge) are the kind
 * of sentence a later edit softens in one place and not the others. Here the
 * sequence is code, the prohibitions are a frozen list the commands are
 * checked against, and the specs reference the helper rather than restating it.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It never asks: the consent gates — one
 * `AskUserQuestion` per operation — live in the command specs, which is where
 * the user is. It never pushes: `/done` Step 2.4 owns the push. It never
 * stashes, discards or reverts a dirty tree: a dirty tracked file the incoming
 * commits also change is reported by branch-sync-check.js as `conflictingPaths`
 * and the user decides what happens to it before either operation runs. The
 * planned move (#4758) is the one path over such a file, and it commits the
 * file to a backup ref first.
 *
 * Node built-ins only — deployed helpers may not require undeclared externals
 * (Reference/Deployment-Awareness.md § Runtime Dependency Contract).
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { execTimed } = require('./exec.js');

const EXEC_OPTS = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] };

/**
 * Every command this module can issue. Frozen, and checked against FORBIDDEN
 * by `tests/scripts/shared/lib/rebase-guard.test.js`, so adding a forced,
 * stashed or merged form fails CI at the definition rather than at a review.
 */
const COMMANDS = Object.freeze({
  gitDir: 'git rev-parse --git-dir',
  trackedChanges: 'git status --porcelain --untracked-files=no --ignore-submodules=all',
  rebase: 'git rebase @{u}',
  unmergedPaths: 'git diff --name-only --diff-filter=U',
  abort: 'git rebase --abort',
  fastForward: 'git pull --ff-only',
});

/**
 * The verbs of the move to the upstream (#4758), without their operands. This
 * module plans that move and never runs it: the session runs the planned
 * commands itself, so the user's permission rules see each one, and a rule that
 * denies one stops the sequence rather than being routed around by a script.
 *
 * No command names the files it stages: one command holds the whole chain, and a
 * list of them would outgrow a command line. Every tracked change is staged
 * with `add -u`; the untracked paths are read from a file the caller writes.
 *
 * `reset --keep` is git's refusing form: it will not overwrite a local change.
 * The plan commits every uncommitted edit first, so there is nothing for it to
 * refuse unless the checkout changed after the analysis.
 */
const MOVE_COMMANDS = Object.freeze({
  verifyHead: 'test "$(git symbolic-ref -q HEAD) $(git rev-parse HEAD)" =',
  saveRef: 'git update-ref',
  commitStaged: "git commit -q -m 'chore: save staged edits before /sync-branch moves the branch'",
  verifyTree: 'test "$(git rev-parse \'HEAD^{tree}\')" =',
  addTracked: 'git add -u -- :/',
  addUntracked: 'git add --pathspec-file-nul',
  commitUnstaged: "git commit -q -m 'chore: save uncommitted edits before /sync-branch moves the branch'",
  move: 'git reset --keep',
});

/**
 * The forms the three specs forbid, as substrings of a git command line.
 *
 * `--force` covers `--force-with-lease` and `-f` is not matched on purpose:
 * no command here takes `-f`, and matching a bare `-f` would also match
 * `--diff-filter`. `reset --hard` and `pull --rebase` are added because they
 * destroy or rewrite in the same way and a future caller could reach for them.
 */
const FORBIDDEN = Object.freeze(['--force', 'stash', 'merge', 'checkout --', 'reset --hard', 'pull --rebase']);

/** FORBIDDEN as one regex, for tests that scan recorded command lines. */
const FORBIDDEN_PATTERN = new RegExp(FORBIDDEN.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');

/**
 * Refuse a git command line carrying a forbidden form.
 * @param {string} cmd
 * @throws {Error} when the command matches FORBIDDEN
 */
function assertSafeCommand(cmd) {
  const hit = FORBIDDEN.find((f) => String(cmd).includes(f));
  if (hit) throw new Error(`forbidden git form "${hit}" in: ${cmd}`);
}

/** git's own words for a failed spawn, for verbatim reporting. */
function gitMessage(err) {
  const stderr = err && err.stderr ? String(err.stderr).trim() : '';
  const stdout = err && err.stdout ? String(err.stdout).trim() : '';
  return stderr || stdout || (err && err.message) || String(err);
}

function run(execFn, cmd) {
  assertSafeCommand(cmd);
  return execFn(cmd, EXEC_OPTS);
}

/**
 * Whether git holds a stopped or unfinished rebase, or null when that cannot be
 * told. Read from the state directories: the exit status of a failed rebase
 * does not say whether it ever started.
 */
function rebaseInProgress(execFn, existsFn) {
  try {
    const gitDir = String(run(execFn, COMMANDS.gitDir) || '').trim();
    return ['rebase-merge', 'rebase-apply'].some((state) => existsFn(path.resolve(gitDir, state)));
  } catch {
    return null;
  }
}

/** A rebase that never started: nothing to abort, nothing changed. */
const refused = (error) => ({ ok: false, action: 'refused', conflictingPaths: [], error, abortError: null });

/**
 * Rebase the local commits onto the upstream; on conflict, abort and report.
 *
 * Rebase, not merge (#2635): the branch's per-AC `Refs #N` commits are what
 * scope-drift-check.js, log-changed-files.js and nonstop-audit.js key off, and
 * a merge commit adds an unattributed commit to that set.
 *
 * Uncommitted tracked changes refuse it before git runs (#4758): git would
 * refuse too, unless `rebase.autoStash` had it set the changes aside, which
 * the prohibitions above rule out.
 *
 * A rebase git refuses to start — or one already in progress, which is the
 * user's — is reported with git's message and never aborted. A rebase that
 * started and stopped is ALWAYS aborted, even when capturing the paths failed:
 * the contract is that the tree is left as the caller found it, with the
 * conflicting paths named when they could be read. A failing abort is reported
 * beside the conflict, never thrown — the caller STOPs either way and needs
 * both facts.
 *
 * @param {{ execFn?: Function, existsFn?: Function }} [deps]
 * @returns {{ ok: boolean, action: 'rebased'|'refused'|'aborted'|'abort-failed',
 *   conflictingPaths: string[], error: string|null, abortError: string|null }}
 */
function rebaseOntoUpstream({ execFn = execTimed, existsFn = fs.existsSync } = {}) {
  const inProgressBefore = rebaseInProgress(execFn, existsFn) === true;
  if (!inProgressBefore) {
    let changed;
    try {
      changed = String(run(execFn, COMMANDS.trackedChanges) || '').split('\n').filter(Boolean);
    } catch (err) {
      return refused(gitMessage(err));
    }
    if (changed.length > 0) {
      const names = changed.map((line) => line.slice(3)).join(', ');
      return refused(`Not rebasing over uncommitted tracked changes: ${names}. Commit them first.`);
    }
  }

  try {
    run(execFn, COMMANDS.rebase);
    return { ok: true, action: 'rebased', conflictingPaths: [], error: null, abortError: null };
  } catch (err) {
    const error = gitMessage(err);
    if (inProgressBefore || rebaseInProgress(execFn, existsFn) === false) return refused(error);

    let conflictingPaths = [];
    try {
      conflictingPaths = String(run(execFn, COMMANDS.unmergedPaths) || '')
        .split('\n').map((p) => p.trim()).filter(Boolean);
    } catch { /* paths unknown; the abort below still runs */ }
    try {
      run(execFn, COMMANDS.abort);
      return { ok: false, action: 'aborted', conflictingPaths, error, abortError: null };
    } catch (abortErr) {
      return { ok: false, action: 'abort-failed', conflictingPaths, error, abortError: gitMessage(abortErr) };
    }
  }
}

/**
 * Fast-forward from the upstream, or report why git refused.
 *
 * One command, no fallback: a refused fast-forward is git saying the branch
 * has local commits (diverged) or the tree would be overwritten, and both are
 * decisions for the user — the same rule the startup offer and /work Step 1c
 * state as "no retry, no non-fast-forward merge fallback".
 *
 * @param {{ execFn?: Function }} [deps]
 * @returns {{ ok: boolean, action: 'fast-forwarded'|'none', error: string|null }}
 */
function fastForwardFromUpstream({ execFn = execTimed } = {}) {
  try {
    run(execFn, COMMANDS.fastForward);
    return { ok: true, action: 'fast-forwarded', error: null };
  } catch (err) {
    return { ok: false, action: 'none', error: gitMessage(err) };
  }
}

// ======================================
//  Move to the upstream (#4758)
// ======================================

/** One shell word, whatever it holds. */
const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

/** A planned command: the verb is checked, the operands are data. */
function planned(verb, ...operands) {
  assertSafeCommand(verb);
  return [verb, ...operands].join(' ');
}

/**
 * The commands that move a branch holding nothing unique onto the upstream
 * commit, after saving what it holds. `command` chains them so the shell stops
 * at the first that fails.
 *
 *   1. verify the branch and HEAD are still what was analyzed
 *   2. point `<base>/commits` at HEAD (the ref must not exist yet)
 *   3. commit the staged edits, then the unstaged and untracked ones, and point
 *      `<base>/edits` at the result. With both kinds, `<base>/staged` is
 *      pointed at the staged commit first, so a step failing between the two
 *      commits leaves the staged version under a ref (#4794)
 *   4. verify each saving commit holds exactly the judged tree, so anything
 *      staged or edited since the analysis stops the sequence
 *   5. `git reset --keep` onto the pinned upstream commit
 *
 * @param {{ branch: string, headSha: string, upstreamSha: string, hasStaged: boolean,
 *   trackedPaths: string[], untrackedPaths: string[], stagedTree: string,
 *   editsTree: string, pathspecDir: string, now?: Date }} input - paths are
 *   root-relative; `trackedPaths` have unstaged changes; the trees are what the
 *   staged commit and the last saving commit must hold; `pathspecDir` is where
 *   the list of untracked paths is to be written
 * @returns {{ upstreamSha: string, backupRefs: { commits: string, edits: string|null, staged: string|null },
 *   commands: string[], command: string, recovery: string[],
 *   pathspec: { file: string, content: string }|null }} the caller writes
 *   `pathspec` before the command is run
 */
function planMoveToUpstream({
  branch, headSha, upstreamSha, hasStaged, trackedPaths, untrackedPaths, stagedTree, editsTree, pathspecDir, now = new Date(),
}) {
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, '');
  const base = `refs/backup/sync-branch/${branch}/${stamp}-${headSha.slice(0, 7)}`;
  const hasUnstaged = trackedPaths.length > 0 || untrackedPaths.length > 0;
  const hasEdits = hasStaged || hasUnstaged;
  const backupRefs = {
    commits: `${base}/commits`,
    edits: hasEdits ? `${base}/edits` : null,
    staged: hasStaged && hasUnstaged ? `${base}/staged` : null,
  };
  // Named by its content, so analyzing the same checkout again adds no file.
  let pathspec = null;
  if (untrackedPaths.length > 0) {
    const content = untrackedPaths.map((p) => `:(top,literal)${p}\0`).join('');
    const digest = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
    pathspec = { file: path.join(pathspecDir, `${digest}.paths`), content };
  }

  const commands = [
    planned(MOVE_COMMANDS.verifyHead, quote(`refs/heads/${branch} ${headSha}`)),
    planned(MOVE_COMMANDS.saveRef, quote(backupRefs.commits), headSha, "''"),
  ];
  if (hasStaged) commands.push(planned(MOVE_COMMANDS.commitStaged));
  // With nothing else to commit, the edits ref and its check cover these two.
  if (backupRefs.staged) {
    commands.push(planned(MOVE_COMMANDS.saveRef, quote(backupRefs.staged), 'HEAD', "''"));
    commands.push(planned(MOVE_COMMANDS.verifyTree, stagedTree));
  }
  if (trackedPaths.length > 0) commands.push(planned(MOVE_COMMANDS.addTracked));
  if (pathspec) commands.push(planned(MOVE_COMMANDS.addUntracked, `--pathspec-from-file=${quote(pathspec.file)}`));
  if (hasUnstaged) commands.push(planned(MOVE_COMMANDS.commitUnstaged));
  if (hasEdits) {
    // Saved before it is checked, so what was committed is under a ref either way.
    commands.push(planned(MOVE_COMMANDS.saveRef, quote(backupRefs.edits), 'HEAD', "''"));
    commands.push(planned(MOVE_COMMANDS.verifyTree, editsTree));
  }
  commands.push(planned(MOVE_COMMANDS.move, upstreamSha));

  // Each command is a line of its own, its ref quoted like the planned ones: a
  // branch name may hold anything a shell reads, backticks included.
  const run = (...words) => `  git ${words.join(' ')}`;
  const recovery = [
    'These commands are for a POSIX shell (Git Bash on Windows), not PowerShell or cmd.',
    `The local commits are saved at ${backupRefs.commits}. If that ref was not created, nothing was changed.`,
    'A sequence that stopped with no message failed a check: the branch, HEAD or the uncommitted content changed after the analysis.',
    'If a later step failed, this puts the branch back and keeps every file as it is:',
    // A mixed reset would drop from the index a staged version that differs from
    // the working file, so it is printed only where nothing was staged (#4794).
    run(hasStaged ? 'reset --soft' : 'reset', quote(backupRefs.commits)),
  ];
  if (backupRefs.staged) {
    recovery.push(
      `If ${backupRefs.staged} was created, then this as well puts the staged version back in the index:`,
      run('reset -q', quote(backupRefs.staged), '-- :/'),
    );
  }
  if (hasEdits) {
    recovery.push(
      `The uncommitted edits are still in the working tree until the move. Once ${backupRefs.edits} is created, they are the commits ${backupRefs.commits}..${backupRefs.edits}.`,
      'To undo a completed move:',
      run('reset --keep', quote(backupRefs.edits)),
      run('reset', quote(backupRefs.commits)),
    );
  } else {
    recovery.push('To undo a completed move:', run('reset --keep', quote(backupRefs.commits)));
  }
  return { upstreamSha, backupRefs, commands, command: commands.join(' && '), recovery, pathspec };
}

// ======================================
//  CLI
// ======================================

/** The CLI's one-line account of a rebase result. */
function rebaseMessage({ ok, action, conflictingPaths, error }) {
  if (ok) return 'Rebased onto the upstream.';
  if (action === 'refused') return `Rebase refused; nothing changed. ${error}`;
  if (action === 'abort-failed') return 'The rebase stopped and could not be aborted; it is still in progress.';
  return `Rebase aborted; ${conflictingPaths.length} conflicting path(s). Tree left as found.`;
}

const USAGE = 'Usage: node .claude/scripts/shared/lib/rebase-guard.js --rebase | --ff-only\n' +
  '  --rebase   git rebase @{u} on a tree with no tracked changes; on conflict capture unmerged\n' +
  '             paths, abort, report (exit 1)\n' +
  '  --ff-only  git pull --ff-only; on refusal report git verbatim (exit 1)\n' +
  'Never forces, stashes, merges or checks out. Consent is the caller\'s.';

function main(argv, deps = {}) {
  const mode = argv[0];
  let result;
  if (mode === '--rebase') result = rebaseOntoUpstream(deps);
  else if (mode === '--ff-only') result = fastForwardFromUpstream(deps);
  else {
    process.stderr.write(USAGE + '\n');
    return 2;
  }
  const message = mode === '--rebase'
    ? rebaseMessage(result)
    : (result.ok ? 'Fast-forwarded from the upstream.' : 'Fast-forward refused; nothing changed.');
  process.stdout.write(JSON.stringify({ ok: result.ok, message, data: result }) + '\n');
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = {
  COMMANDS,
  MOVE_COMMANDS,
  planMoveToUpstream,
  FORBIDDEN,
  FORBIDDEN_PATTERN,
  assertSafeCommand,
  rebaseOntoUpstream,
  fastForwardFromUpstream,
  main,
};
