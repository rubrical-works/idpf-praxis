// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 *
 * Boundary-anchored issue-reference matching and name-status parsing (#2467).
 *
 * Five scripts previously matched issue references by substring, so a low
 * issue number cross-matched every longer number containing it as a prefix
 * (#24 matched #245, #2453, ...). In a repo with 2400+ issues that corrupted
 * two BLOCKING gates -- /work Step 4c scope-drift and the /done confirmation
 * gate -- plus three reports. `readLatestCommitMessage` shared the flaw, so a
 * `Scope-Override:` could be honored from an unrelated issue's commit.
 *
 * Separately, name-status parsing matched only `^([AMD])\t`, so rename and
 * copy lines (`R100\told\tnew`) were never recorded as touched. `git mv` of an
 * always-protected path (framework-config.json, .claude/metadata/**, ...)
 * passed the scope-drift gate entirely.
 *
 * Centralized here so the five call sites cannot drift apart -- five
 * separately-corrected regexes would.
 *
 * Runtime dependency contract: Node built-ins and colocated helpers only.
 * Deployed helpers run from the framework root, whose node_modules contains
 * only the packages declared in framework-manifest.json runtimeNpmDependencies.
 */

const { execFileSync } = require('child_process');
const { unquoteGitPath } = require('./git-path.js');

/**
 * Git `--grep` uses POSIX BASIC regular expressions by default, where the
 * grouping and alternation metacharacters are backslash-escaped: `\(`, `\|`,
 * `\)`. `[^0-9]` is a bracket expression and needs no escaping. Anchoring with
 * `\([^0-9]\|$\)` means "followed by a non-digit, or end of line", which is
 * what stops #24 from matching #245.
 *
 * Note this is a TRAILING boundary only. A leading boundary is unnecessary
 * because the literal `#` already terminates any preceding digit run.
 *
 * `keywords` (#2753) emits an alternation over several keywords, each carrying
 * its own trailing boundary. Anchoring only the final alternative would let
 * `Refs #245` match `Refs #2453` and reintroduce #2467 through the new option,
 * so the boundary is attached per alternative rather than once at the end.
 *
 * It exists because two consumers need a Refs/Fixes/Closes set and the
 * single-`keyword` signature could not express one: the alternatives were
 * three grep calls, or an inline alternation at the call site. An inline one
 * already existed in `/done` Step 1b, built independently of this helper —
 * exactly the drift this module was centralized to prevent.
 *
 * @param {number|string} issueNumber Issue number (digits only)
 * @param {{ keyword?: string|null, keywords?: string[] }} [options]
 *   `keyword` defaults to 'Refs'; pass null for a bare `#N` match
 *   (done-verify.js's confirmation gate greps without a keyword).
 *   `keywords` takes precedence when it is a non-empty array; anything else
 *   falls back to the `keyword` form, so existing callers are untouched.
 * @returns {string} git basic-regex pattern
 * @throws {TypeError} if issueNumber is not a positive integer, or if any
 *   keyword in `keywords` is not a non-empty string
 */
function issueRefGrepPattern(issueNumber, options = {}) {
  assertIssueNumber(issueNumber);

  const { keywords } = options;
  if (Array.isArray(keywords) && keywords.length > 0) {
    for (const kw of keywords) {
      if (typeof kw !== 'string' || kw.length === 0) {
        throw new TypeError(
          `Invalid keyword in keywords array: ${JSON.stringify(kw)}. Each keyword must be a non-empty string.`
        );
      }
    }
    return keywords
      .map(kw => `${kw} #${issueNumber}\\([^0-9]\\|$\\)`)
      .join('\\|');
  }

  const keyword = options.keyword === undefined ? 'Refs' : options.keyword;
  const prefix = keyword ? `${keyword} ` : '';
  return `${prefix}#${issueNumber}\\([^0-9]\\|$\\)`;
}

/**
 * Test whether free text references an issue with a numeric boundary.
 *
 * Used where the text is already in hand rather than being filtered by git
 * (reset-issue-preamble.js scans Construction/Test-Plans/ file contents).
 *
 * @param {string|null|undefined} text
 * @param {number|string} issueNumber
 * @returns {boolean}
 */
function bodyMentionsIssue(text, issueNumber) {
  if (!text || typeof text !== 'string') return false;
  assertIssueNumber(issueNumber);
  // JS regex here (not git BRE) -- this runs in-process, not through git.
  return new RegExp(`#${issueNumber}(?![0-9])`).test(text);
}

/**
 * Parse one `git log --name-status` / `git diff --name-status` line.
 *
 * Handles rename (`R`) and copy (`C`) lines, which carry a similarity score
 * and TWO tab-separated paths: `R100\told\tnew`. Both paths are returned --
 * the old path leaving the declared scope and the new path entering it are
 * both scope-relevant, and recording only one is what let `git mv` of a
 * protected file pass the gate.
 *
 * Paths are returned unquoted (#3382): git C-quotes a name holding a quote,
 * a backslash or — under core.quotePath — a non-ASCII byte, and every caller
 * compares the path against a declared or protected one.
 *
 * @param {string} line
 * @returns {{ status: string, paths: string[] }|null} null for blank lines,
 *   commit headers, and unrecognized statuses
 */
function parseNameStatusLine(line) {
  if (!line || typeof line !== 'string') return null;

  const m = line.match(/^([AMDTRC])(\d*)\t(.+)$/);
  if (!m) return null;

  const status = m[1];
  const rest = m[3];

  if (status === 'R' || status === 'C') {
    const parts = rest.split('\t');
    // A rename/copy line without both paths is malformed; treat as unparseable
    // rather than silently recording a half-move.
    if (parts.length < 2) return null;
    const paths = parts.slice(0, 2).map(p => p.trim()).filter(Boolean);
    if (paths.length < 2) return null;
    return { status, paths: paths.map(unquoteGitPath) };
  }

  const single = rest.split('\t')[0].trim();
  if (!single) return null;
  return { status, paths: [unquoteGitPath(single)] };
}

/**
 * Collect every path touched in raw name-status output, rename/copy aware.
 *
 * @param {string} raw
 * @returns {string[]} de-duplicated paths, insertion-ordered
 */
function collectTouchedPaths(raw) {
  const seen = new Set();
  if (!raw || typeof raw !== 'string') return [];
  for (const line of raw.split('\n')) {
    const parsed = parseNameStatusLine(line);
    if (!parsed) continue;
    for (const p of parsed.paths) seen.add(p);
  }
  return [...seen];
}

/**
 * The in-process twin of `issueRefGrepPattern()` (#4028).
 *
 * Same options, same keyword validation, same per-alternative trailing
 * boundary — so a caller that already holds commit messages can bucket them
 * itself instead of spawning one `git log --grep` per issue. Equivalence with
 * the BRE: git greps a message line by line, `\([^0-9]\|$\)` is "a non-digit
 * or end of line", and `(?![0-9])` is the same condition; the pattern holds
 * no newline, so applying it to a whole message cannot match across lines.
 * Case-sensitive, like git's default `--grep`.
 *
 * @param {number|string} issueNumber
 * @param {{ keyword?: string|null, keywords?: string[] }} [options]
 * @returns {RegExp}
 */
function issueRefRegExp(issueNumber, options = {}) {
  // Validates the number and the keywords exactly as the git form does.
  issueRefGrepPattern(issueNumber, options);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const { keywords } = options;
  if (Array.isArray(keywords) && keywords.length > 0) {
    return new RegExp(keywords.map(kw => `${esc(kw)} #${issueNumber}(?![0-9])`).join('|'));
  }
  const keyword = options.keyword === undefined ? 'Refs' : options.keyword;
  const prefix = keyword ? `${esc(keyword)} ` : '';
  return new RegExp(`${prefix}#${issueNumber}(?![0-9])`);
}

/** The keywords that constitute attribution in /done Step 1b. */
const ATTRIBUTION_KEYWORDS = ['Refs', 'Fixes', 'Closes'];

/**
 * Output ceiling for the one-pass history read (#4028). Node's default
 * `maxBuffer` is 1 MB; this repository's full `--all --name-only` history was
 * 5,090,164 bytes over 6,524 commits on 2026-11-28, so the default would kill
 * the spawn. 256 MB leaves two orders of magnitude of headroom.
 */
const ATTRIBUTION_MAX_BUFFER = 256 * 1024 * 1024;

/** A whole-history read is seconds, not milliseconds (#2469 bound). */
const ATTRIBUTION_TIMEOUT_MS = 120000;

function defaultRunGit(args, cwd) {
  return execFileSync('git', args, {
    cwd: cwd || process.cwd(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: ATTRIBUTION_MAX_BUFFER,
    timeout: ATTRIBUTION_TIMEOUT_MS,
  });
}

/**
 * /done Step 1b's attribution for a whole issue set, from ONE `git log` (#4028).
 *
 * Replaces, per issue, `git log --all --grep=<issueRefGrepPattern(N,
 * {keywords:[Refs,Fixes,Closes]})> --no-merges` followed by one
 * `git show --name-only` per selected commit — 154 spawns for a 39-issue
 * `/done --all`. The selection is the same: `--all`, `--no-merges`, keyworded
 * and boundary-anchored through `issueRefRegExp()`, so `#245` never selects a
 * `#2453` commit. This is ATTRIBUTION; `done-verify.js`'s keyword-less
 * confirmation selection (#2753) is a different question and is not this.
 *
 * NEVER THROWS: a git failure is `{ ok: false, error, issues: {} }`.
 *
 * @param {{ issues: Array<number|string>, cwd?: string, runGit?: Function,
 *   keywords?: string[] }} opts
 * @returns {{ ok: boolean, error?: string, commitsScanned?: number,
 *   issues: Object<string, { shas: string[], files: string[] }> }}
 *   `shas` latest first (git log order); `files` the sorted, de-duplicated
 *   union of the paths those commits touched, unquoted (#3382).
 */
function attributeCommitsToIssues(opts = {}) {
  const runGit = typeof opts.runGit === 'function' ? opts.runGit : defaultRunGit;
  const keywords = Array.isArray(opts.keywords) && opts.keywords.length > 0 ? opts.keywords : ATTRIBUTION_KEYWORDS;
  const fail = (e) => ({ ok: false, error: String((e && e.message) || e).split('\n')[0], issues: {} });

  // Input is validated inside the NEVER-THROWS contract too: a non-array
  // `issues` or a non-numeric member is an ok:false result, decided before
  // any git spawn, never a TypeError escaping to the caller.
  const given = opts.issues === undefined || opts.issues === null ? [] : opts.issues;
  if (!Array.isArray(given)) return fail(new TypeError(`issues must be an array, got ${typeof given}`));
  let issues;
  let matchers;
  try {
    issues = [...new Set(given.map(String))];
    matchers = issues.map(n => [n, issueRefRegExp(n, { keywords })]);
  } catch (e) {
    return fail(e);
  }

  let raw;
  try {
    raw = runGit(['log', '--all', '--no-merges', '--format=%x1e%H%x1f%B%x1f', '--name-only'], opts.cwd);
  } catch (e) {
    return fail(e);
  }

  const buckets = new Map(issues.map(n => [n, { shas: [], files: new Set() }]));
  let commitsScanned = 0;
  for (const record of String(raw || '').split('\x1e')) {
    if (!record.trim()) continue;
    const [sha, message = '', fileBlock = ''] = record.split('\x1f');
    commitsScanned += 1;
    const hits = matchers.filter(([, re]) => re.test(message));
    if (hits.length === 0) continue;
    const files = fileBlock.split(/\r?\n/).map(f => f.trim()).filter(Boolean).map(unquoteGitPath);
    for (const [n] of hits) {
      const b = buckets.get(n);
      b.shas.push(sha.trim());
      for (const f of files) b.files.add(f);
    }
  }

  const result = {};
  for (const [n, b] of buckets) result[n] = { shas: b.shas, files: [...b.files].sort() };
  return { ok: true, commitsScanned, issues: result };
}

function assertIssueNumber(issueNumber) {
  const s = String(issueNumber);
  if (!/^[0-9]+$/.test(s)) {
    throw new TypeError(`Invalid issue number: ${JSON.stringify(issueNumber)} (expected digits only)`);
  }
}

/**
 * CLI (#4028): `node issue-ref-match.js attribution --issues N,N,...` writes
 * one `attributeCommitsToIssues()` JSON document. Exit 1 only for bad
 * arguments; a git failure is the `ok: false` document with exit 0, because
 * /done Step 1b is non-blocking.
 */
function main(argv, deps = {}) {
  const out = deps.out || process.stdout;
  const at = argv.indexOf('--issues');
  const issues = at >= 0
    ? String(argv[at + 1] || '').split(',').map(s => s.trim()).filter(s => /^[0-9]+$/.test(s) && Number(s) > 0)
    : [];
  if (argv[0] !== 'attribution' || issues.length === 0) {
    out.write(`${JSON.stringify({ ok: false, error: 'usage: issue-ref-match.js attribution --issues <N,N,...>' })}\n`);
    return 1;
  }
  out.write(`${JSON.stringify(attributeCommitsToIssues({ issues, cwd: deps.cwd, runGit: deps.runGit }), null, 2)}\n`);
  return 0;
}

// ─── Issue arguments (#4217) ───

/** This repository: `.gh-pmu.json` `repositories[0]` under `root`, else null. */
function readLocalRepo(root) {
  try {
    const cfg = JSON.parse(require('fs').readFileSync(require('path').join(root, '.gh-pmu.json'), 'utf8'));
    return Array.isArray(cfg.repositories) && typeof cfg.repositories[0] === 'string' ? cfg.repositories[0] : null;
  } catch (_) {
    return null;
  }
}

/** A positive integer written exactly as digits ('12abc', '12.5' and '042' are not). */
function exactNumber(digits) {
  const n = parseInt(digits, 10);
  return n > 0 && String(n) === digits ? n : null;
}

const QUALIFIED_REF = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)#(\d+)$/;

/** A github.com issue or pull URL as the [, owner, repo, number] match shape, else null. */
function matchIssueUrl(text) {
  if (!/^https?:\/\//.test(text)) return null;
  let url;
  try { url = new URL(text); } catch (_) { return null; }
  if (url.hostname !== 'github.com') return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 4 || !['issues', 'pull'].includes(parts[2]) || !/^\d+$/.test(parts[3])) return null;
  const whole = `${parts[0]}/${parts[1]}#${parts[3]}`;
  return QUALIFIED_REF.exec(whole);
}

/**
 * Classify one issue argument of the review and resolve preambles.
 *   `42`, `#42`                          → { issue: 42 }
 *   `owner/repo#5`, a github.com issue or pull URL:
 *     naming this repository (case-insensitive) → { issue: 5 }
 *     naming any other                          → { companion: { repo, number, ref } }
 *   anything else                        → null (an invalid argument)
 * A qualified reference when this repository is unknown is a companion: it is
 * never guessed to be local, since a wrong guess reviews the wrong issue.
 * @param {string} arg
 * @param {{localRepo?: string|null, root?: string}} [opts] — localRepo wins; else read from root (default cwd)
 */
function parseIssueArgument(arg, opts = {}) {
  const text = String(arg);
  const bare = /^#?(\d+)$/.exec(text);
  if (bare) {
    const n = exactNumber(bare[1]);
    return n ? { issue: n } : null;
  }
  const m = QUALIFIED_REF.exec(text) || matchIssueUrl(text);
  if (!m) return null;
  const number = exactNumber(m[3]);
  if (!number) return null;
  const repo = `${m[1]}/${m[2]}`;
  const localRepo = Object.prototype.hasOwnProperty.call(opts, 'localRepo') ? opts.localRepo : readLocalRepo(opts.root || process.cwd());
  if (localRepo && localRepo.toLowerCase() === repo.toLowerCase()) return { issue: number };
  return { companion: { repo, number, ref: text } };
}

/** The COMPANION_ISSUE error both preambles return for a companion reference. */
function companionIssueError(companion, command) {
  return {
    code: 'COMPANION_ISSUE',
    repository: companion.repo,
    message: `${companion.ref} belongs to ${companion.repo}, not to this repository's project board. ` +
      `${command} reviews only this board's issues: run it from a checkout of ${companion.repo}.`,
  };
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  issueRefGrepPattern,
  issueRefRegExp,
  bodyMentionsIssue,
  parseNameStatusLine,
  collectTouchedPaths,
  attributeCommitsToIssues,
  ATTRIBUTION_KEYWORDS,
  ATTRIBUTION_MAX_BUFFER,
  parseIssueArgument,
  companionIssueError,
  main
};
