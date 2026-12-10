#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * @description commit-artifacts.js — commit the `Proposal/` and `PRD/` documents a command
 * wrote, before the command's closing report (#4311).
 *
 * Usage:
 *   node .claude/scripts/shared/commit-artifacts.js --issue <N> --paths <p>… --message "<m>"
 *   node .claude/scripts/shared/commit-artifacts.js --no-issue --paths <p>… --message "<m>"
 *
 * - Stages the named paths only (`git add -A -- <path>`, never `git add .`),
 *   then commits with `git commit -- <paths>`, so a path a peer session staged
 *   stays out of this commit and stays staged.
 * - Name both sides of a `git mv`: the old path carries the deletion.
 * - A named path that neither exists nor is tracked is skipped and listed in
 *   `missing`; when nothing named has changed the result is `noop`.
 * - The subject is `Refs #N — <message>` unless the message already carries
 *   `Refs #N`. `--no-issue` (Extract Mode, which has no issue) uses the message
 *   alone. A message carrying a closing keyword (Fixes/Closes/Resolves and
 *   their forms) is refused: a document commit never closes an issue.
 * - A path at or outside the project root (the working directory) is refused.
 * - A named path is literal (`--literal-pathspecs`): a glob or pathspec magic
 *   names a file of that name, and is `missing` when there is none.
 * - Every git call is time-bounded; a timeout is reported as `failed`.
 * - A failed commit is reported, never rolled back: the written document stays
 *   on disk as the command left it.
 *
 * Prints one JSON object: { status, sha, message, paths, missing, error }.
 * status: committed | noop (exit 0); refused | failed (exit 1); usage error exit 2.
 * `committed` with a null `sha` and an `error`: the commit landed, its id could not be read.
 *
 * Node built-ins and git only, so every install can run it.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const READ_TIMEOUT_MS = 30000;
const COMMIT_TIMEOUT_MS = 300000;

// A GitHub closing keyword followed by `#N`, `owner/repo#N` or an issue URL.
const CLOSING_RE = /\b(?:closes|closed|close|fixes|fixed|fix|resolves|resolved|resolve):?\s+(?:[\w./-]*#\d+|https?:\/\/\S+\/(?:issues|pull)\/\d+)/i;

/** The first closing-keyword reference in `message`, or null. */
function closingKeyword(message) {
  const m = CLOSING_RE.exec(String(message || ''));
  return m ? m[0] : null;
}

/** The commit message: `Refs #N — <message>` unless it already refs #N. */
function buildMessage({ issue, message }) {
  if (issue === null || issue === undefined) return message;
  if (new RegExp(`\\bRefs #${issue}\\b`).test(message)) return message;
  return `Refs #${issue} — ${message}`;
}

/** Parse CLI arguments; throws on a usage error. */
function parseArgs(argv) {
  const out = { issue: null, paths: [], message: null, noIssue: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--issue') {
      const v = argv[++i];
      if (!/^\d+$/.test(String(v))) throw new Error(`--issue needs a number, got: ${v}`);
      out.issue = Number(v);
    } else if (a === '--no-issue') {
      out.noIssue = true;
    } else if (a === '--message') {
      out.message = argv[++i];
    } else if (a === '--paths') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out.paths.push(argv[++i]);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (out.issue === null && !out.noIssue) throw new Error('--issue <N> is required (or --no-issue when no issue exists)');
  if (out.issue !== null && out.noIssue) throw new Error('--issue and --no-issue are exclusive');
  if (out.paths.length === 0) throw new Error('--paths needs at least one path');
  if (!out.message) throw new Error('--message is required');
  return out;
}

function errorText(err) {
  const parts = [err.stderr, err.stdout].map((s) => (s ? String(s).trim() : '')).filter(Boolean);
  return parts.length ? parts.join('\n') : err.message;
}

/**
 * Stage and commit the named paths. Never throws for a git failure: returns
 * { status, sha, message, paths, missing, error }.
 */
function commitArtifacts({ issue = null, paths, message, cwd = process.cwd(), exec = execFileSync }) {
  // A commit runs the project's hooks, so it gets the longer bound.
  // --literal-pathspecs: a named path is a file or directory, never a glob or
  // pathspec magic — '*' or ':/' would pass the containment check below and
  // reach the whole tree.
  const git = (args, timeoutMs = READ_TIMEOUT_MS) =>
    exec('git', ['--literal-pathspecs', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
  const full = buildMessage({ issue, message });
  const result = { status: null, sha: null, message: full, paths: [], missing: [], error: null };

  const keyword = closingKeyword(full);
  if (keyword) {
    result.status = 'refused';
    result.error = `closing keyword "${keyword}" refused: a document commit uses Refs #N, never Fixes/Closes/Resolves`;
    return result;
  }

  const outside = paths.filter((p) => {
    const rel = path.relative(path.resolve(cwd), path.resolve(cwd, p));
    // The root itself is refused too: naming it would commit the whole tree.
    return rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  });
  if (outside.length) {
    result.status = 'refused';
    result.error = `path at or outside the project root refused: ${outside.join(', ')}`;
    return result;
  }

  // A path on disk or in the index is staged; one only in HEAD (the old side
  // of a `git mv`, already staged as a deletion) is committed but not added,
  // since `git add` refuses a pathspec that matches nothing.
  // `ls-files` exits 0 with empty output for a path git does not know, and so
  // does `ls-tree` once HEAD exists, so a throw from either is git failing (a
  // timeout, not a repository) and is reported as `failed`, never read as
  // "not tracked". A repository with no commit yet has no HEAD to look in:
  // `rev-parse --verify -q` says so with exit 1, and nothing is tracked there.
  const probe = (args) => git(args).trim() !== '';
  let headKnown = null;
  const hasHead = () => {
    if (headKnown === null) {
      try {
        git(['rev-parse', '--verify', '-q', 'HEAD']);
        headKnown = true;
      } catch (err) {
        if (err.status !== 1) throw err;
        headKnown = false;
      }
    }
    return headKnown;
  };
  const stage = [];
  try {
    for (const p of paths) {
      if (fs.existsSync(path.resolve(cwd, p)) || probe(['ls-files', '--', p])) {
        stage.push(p);
        result.paths.push(p);
      } else if (hasHead() && probe(['ls-tree', '-r', '--name-only', 'HEAD', '--', p])) {
        result.paths.push(p);
      } else {
        result.missing.push(p);
      }
    }
  } catch (err) {
    result.status = 'failed';
    result.error = errorText(err);
    result.paths = [];
    result.missing = [];
    return result;
  }
  if (result.paths.length === 0) {
    result.status = 'noop';
    return result;
  }

  try {
    if (stage.length) git(['add', '-A', '--', ...stage]);
  } catch (err) {
    result.status = 'failed';
    result.error = errorText(err);
    return result;
  }

  try {
    git(['diff', '--cached', '--quiet', '--', ...result.paths]);
    result.status = 'noop';
    return result;
  } catch (err) {
    if (err.status !== 1) {
      result.status = 'failed';
      result.error = errorText(err);
      return result;
    }
  }

  try {
    git(['commit', '-q', '-m', full, '--', ...result.paths], COMMIT_TIMEOUT_MS);
  } catch (err) {
    result.status = 'failed';
    result.error = errorText(err);
    return result;
  }
  // The commit exists from here on: failing to read its id is not a failed
  // commit, so the status stays `committed` with a null sha and the reason.
  result.status = 'committed';
  try {
    result.sha = git(['rev-parse', 'HEAD']).trim();
  } catch (err) {
    result.error = `committed, but the new commit's id could not be read: ${errorText(err)}`;
  }
  return result;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`commit-artifacts: ${err.message}\n`);
    return 2;
  }
  const r = commitArtifacts({ issue: args.issue, paths: args.paths, message: args.message });
  process.stdout.write(JSON.stringify(r, null, 1) + '\n');
  return r.status === 'committed' || r.status === 'noop' ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { commitArtifacts, parseArgs, closingKeyword, buildMessage, main };
