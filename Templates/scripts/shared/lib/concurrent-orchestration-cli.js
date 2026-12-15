// Rubrical Works (c) 2026
/**
 * @framework-script 0.131.0
 * concurrent-orchestration-cli.js — the CLI runners of `/work --concurrent`
 * (#4434, split out of concurrent-orchestration.js).
 *
 * concurrent-orchestration.js stays the entry point every step names
 * (`node .claude/scripts/shared/lib/concurrent-orchestration.js <subcommand>`):
 * its require.main dispatch calls main() here, and it re-exports each run*Cli.
 * The subcommands: next-steps (the default), replan, record-spawn,
 * record-regenerated, resume-brief, scope-request, layer-check, decide-path and
 * attribute-sweep. Each runner returns {code, envelope}; these, with the brief
 * reads, are the module pair's only disk access — the schedules (buildRun,
 * nextSteps) stay pure in concurrent-orchestration.js.
 *
 * Bad input returns exit 1 from every runner but layer-check, whose usage
 * error is exit 2; the in-review-check template names any non-zero
 * layer-check exit as a refusal of the in_review move.
 */

// concurrent-orchestration.js requires this module only at call time, after
// its module.exports is complete, so this load-time require is never circular.
const {
  MEMBER_TEMPLATES, buildRun, nextSteps, recordSpawn, recordRegenerated, sameOwner,
  normScopePath, scopePathRefusal, withExpandedScope, withResume, routeScopeRequest, shQuote,
  layerCheck, decideImplementationPath, attributeSweepFailures,
} = require('./concurrent-orchestration.js');
const { isIssueNumber } = require('./input-validation.js');

// Every CLI-named file is read and written through a descriptor proven inside
// the root after it is opened (#4468): safeRealPath alone was check-then-act,
// so an entry swapped for an outside link before the I/O was followed. Looked
// up on each call, so a test can wrap the helpers.
const readContained = (root, p) => require('./input-validation.js').readFileContained(root, p);
const writeContained = (root, p, data) => require('./input-validation.js').writeFileContained(root, p, data);

/**
 * `attribute-sweep --input F` (#4035): F is {failing, members} as
 * attributeSweepFailures takes it. Exit 1 on a halt verdict or bad input.
 */
function runAttributeSweepCli(argv) {
  const valueOf = (flag) => { const at = argv.indexOf(flag); return at === -1 ? undefined : argv[at + 1]; };
  const file = valueOf('--input');
  if (!file) return { code: 1, envelope: { ok: false, error: 'attribute-sweep needs --input <file> holding {failing, members}' } };
  const root = require('path').resolve(valueOf('--root') || process.cwd());
  // A CLI-named path is contained in the root before any read (#4035 review),
  // as merge-back-gate.js group-tier1 contains its own.
  let resolved;
  try {
    resolved = require('./input-validation.js').safeRealPath(root, file);
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `--input ${e.message}; write it as a .tmp- file in the root` } };
  }
  let input;
  try {
    input = JSON.parse(readContained(root, resolved));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `cannot read ${file}: ${e.message}` } };
  }
  // Absolute test paths are made repository-relative against the root.
  const r = attributeSweepFailures({ ...input, root });
  return { code: r.verdict === 'halt' ? 1 : 0, envelope: { ok: true, ...r } };
}

/**
 * Contain a CLI-named --ledger or --state path in the root (--root, default the
 * cwd) before any read or write (#4450), as --input, --brief and --file are
 * (#4035). Returns {path, root} or {refusal}; a path the process could write
 * outside the project is never touched.
 */
function containFlagPath(flag, value, rootOpt) {
  const root = require('path').resolve(rootOpt || process.cwd());
  try {
    return { path: require('./input-validation.js').safeRealPath(root, value), root };
  } catch (e) {
    return { refusal: { code: 1, envelope: { ok: false, error: `${flag} ${e.message}; write it as a .tmp- file in the root` } } };
  }
}

/** `record-spawn --ledger F --issue N --branch B --worktree P [--root R]` (#3264). */
function runRecordSpawnCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--ledger', '--issue', '--branch', '--worktree', '--root'].includes(a)) opts[a] = argv[++i];
    else if (a !== 'record-spawn') return { code: 1, envelope: { ok: false, error: `unexpected argument: ${a}` } };
  }
  const missing = ['--ledger', '--issue', '--branch', '--worktree'].filter((k) => !opts[k]);
  if (missing.length) return { code: 1, envelope: { ok: false, error: `missing ${missing.join(', ')}` } };
  // A non-numeric or zero --issue would write a phantom entry no resume can
  // match (#3623); refused like --merged/--passed/--stopped (#3595).
  const issue = parseIssueFlag(opts['--issue']);
  if (issue === null) return { code: 1, envelope: { ok: false, error: issueFlagError('--issue', opts['--issue']) } };
  const contained = containFlagPath('--ledger', opts['--ledger'], opts['--root']);
  if (contained.refusal) return contained.refusal;
  const ledgerFile = contained.path;
  // Read directly, ENOENT meaning first use (#3446, CodeQL js/file-system-race):
  // an existence check first could miss a ledger and replace it with an empty one.
  let ledger = { members: [] };
  try { ledger = JSON.parse(readContained(contained.root, ledgerFile)); } catch (e) {
    if (e.code !== 'ENOENT') {
      return { code: 1, envelope: { ok: false, error: `cannot read run ledger ${opts['--ledger']}: ${e.message}` } };
    }
  }
  const next = recordSpawn(ledger, { issue, branch: opts['--branch'], worktreePath: opts['--worktree'] });
  writeContained(contained.root, ledgerFile, JSON.stringify(next, null, 2));
  return { code: 0, envelope: { ok: true, ledger: opts['--ledger'], members: next.members } };
}

// `--not-started N[=<half-made worktree path>]` (#3269). N must be a positive
// integer; anything else returns null so the CLI refuses it (#3576) — an empty
// value once became Number('') = 0, a phantom issue 0 in the run state.
// One rule (#3694): input-validation.js isIssueNumber (#3675) tests the text —
// no leading zero, sign, space, exponent or radix prefix.
function parseNotStarted(v) {
  const [num, ...rest] = String(v === undefined || v === null ? '' : v).split('=');
  if (!isIssueNumber(num)) return null;
  return { issue: Number(num), path: rest.length ? rest.join('=') : null, error: null };
}
// --merged, --passed and --stopped carry a bare issue number (#3595): the same
// rule as --not-started, refused rather than stored as 0 or dropped as NaN.
function parseIssueFlag(v) {
  return isIssueNumber(v) ? Number(v) : null;
}
const issueFlagError = (flag, v) => `${flag} needs a positive issue number; got ${JSON.stringify(v === undefined ? '' : v)}`;
const notStartedError = (v) => `--not-started needs N[=<path>] with N a positive issue number; got ${JSON.stringify(v === undefined ? '' : v)}`;
const addNums = (list, more) => [...(list || []), ...more.filter((n) => Number.isInteger(n) && !(list || []).includes(n))];
const addNotStarted = (list, more) => [...(list || []), ...more.filter((f) => isIssueNumber(f.issue) && !(list || []).some((x) => x.issue === f.issue))];

/**
 * `next-steps` CLI (#3274) — the parent's handle on nextSteps between events.
 *   node .claude/scripts/shared/lib/concurrent-orchestration.js next-steps --state F
 *     [--merged N ...] [--passed N ...] [--stopped N ...] [--not-started N[=<path>] ...] [--excluded N ...]
 *     [--touched N=<path> ...]   (#3998, a merged member's Tier 1 scope.touched)
 *   ... next-steps --state F --show-batch <id> | --show-start <N>   (#3349, read-only replay)
 * Reads the run state the preamble wrote, adds the merges, passes, gate stops
 * and failed worktree creations (#3269) the parent records, prints {ok, start, batch, steps, done, templates} and
 * writes the new state back. nextSteps and buildRun themselves stay pure.
 */
function runNextStepsCli(argv) {
  const opts = { merged: [], passed: [], stopped: [], notStarted: [], excluded: [], touched: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') opts.state = argv[++i];
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--touched') {
      // #3998: a merged member's touched path, from its Tier 1 scope.touched,
      // so the batch's minimize-source steps follow what it actually changed.
      const v = argv[++i];
      const f = parseNotStarted(v);
      if (!f || !f.path) return { code: 1, envelope: { ok: false, error: `--touched needs <N>=<path> with a positive issue number; got ${JSON.stringify(v === undefined ? '' : v)}` } };
      opts.touched.push(f);
    } else if (a === '--merged' || a === '--passed' || a === '--stopped' || a === '--excluded') {
      const v = argv[++i];
      const n = parseIssueFlag(v);
      if (n === null) return { code: 1, envelope: { ok: false, error: issueFlagError(a, v) } };
      opts[a.slice(2)].push(n);
    } else if (a === '--not-started') {
      const v = argv[++i];
      const f = parseNotStarted(v);
      if (!f) return { code: 1, envelope: { ok: false, error: notStartedError(v) } };
      opts.notStarted.push(f);
    } else if (a === '--show-batch') opts.showBatch = Number(argv[++i]);
    else if (a === '--show-start') opts.showStart = Number(argv[++i]);
    else if (a !== 'next-steps') return { code: 1, envelope: { ok: false, error: `unexpected argument: ${a}` } };
  }
  if (!opts.state) return { code: 1, envelope: { ok: false, error: '--state <file> is required' } };
  const stateAt = containFlagPath('--state', opts.state, opts.root);
  if (stateAt.refusal) return stateAt.refusal;
  const stateFile = stateAt.path;
  let state;
  try {
    state = JSON.parse(readContained(stateAt.root, stateFile));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `cannot read run state ${opts.state}: ${e.message}` } };
  }
  // #3349: replay a set already handed out, verbatim. Read-only — the state
  // file is never written, so a replay cannot advance the run.
  if (opts.showBatch !== undefined || opts.showStart !== undefined) {
    const key = opts.showBatch !== undefined ? `batch:${opts.showBatch}` : `start:${opts.showStart}`;
    const label = opts.showBatch !== undefined ? `batch ${opts.showBatch}` : `the start of #${opts.showStart}`;
    const set = (state.issued || {})[key];
    if (!set) return { code: 1, envelope: { ok: false, error: `the run state has not issued ${label}` } };
    return {
      code: 0,
      envelope: { ok: true, replay: true, start: set.start || [], batch: set.batch || null, steps: set.steps, done: false, templates: { ...MEMBER_TEMPLATES } },
    };
  }
  const recorded = {
    merged: addNums(state.merged, opts.merged), passed: addNums(state.passed, opts.passed),
    stopped: addNums(state.stopped, opts.stopped), notStarted: addNotStarted(state.notStarted, opts.notStarted),
    excluded: addNums(state.excluded, opts.excluded),
  };
  if (opts.touched.length || state.touched) {
    const touched = { ...(state.touched || {}) };
    for (const { issue, path: p } of opts.touched) {
      touched[issue] = [...(touched[issue] || [])];
      if (!touched[issue].includes(p)) touched[issue].push(p);
    }
    recorded.touched = touched;
  }
  const r = nextSteps({ ...state, ...recorded });
  // #4272: nextSteps' passed already holds every recorded one, plus each
  // resume-finish member it finished this call — the recorded list alone
  // would drop those, so a held or finish-only member never reached passed.
  writeContained(stateAt.root, stateFile, JSON.stringify({ ...r.state, ...recorded, passed: addNums(recorded.passed, r.state.passed || []) }, null, 2));
  return { code: 0, envelope: { ok: true, start: r.start, batch: r.batch, steps: r.steps, done: r.done, templates: { ...MEMBER_TEMPLATES } } };
}

/**
 * `replan --state F [--stopped N]... [--not-started N[=<path>]]... [--excluded N]...`
 * (#3269): the default-mode counterpart of next-steps. The preamble writes
 * the run's inputs to F; each run-time decision is recorded there and buildRun
 * runs again. A member the Review-State Gate stopped, or whose worktree could
 * not be created, halts the run (#3846); a member the selection review gate
 * excluded before any spawn is dropped and the run carries on.
 */
function runReplanCli(argv) {
  const opts = { stopped: [], notStarted: [], excluded: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') opts.state = argv[++i];
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--stopped' || a === '--excluded') {
      const v = argv[++i];
      const n = parseIssueFlag(v);
      if (n === null) return { code: 1, envelope: { ok: false, error: issueFlagError(a, v) } };
      opts[a.slice(2)].push(n);
    } else if (a === '--not-started') {
      const v = argv[++i];
      const f = parseNotStarted(v);
      if (!f) return { code: 1, envelope: { ok: false, error: notStartedError(v) } };
      opts.notStarted.push(f);
    } else if (a !== 'replan') return { code: 1, envelope: { ok: false, error: `unexpected argument: ${a}` } };
  }
  if (!opts.state) return { code: 1, envelope: { ok: false, error: '--state <file> is required' } };
  const stateAt = containFlagPath('--state', opts.state, opts.root);
  if (stateAt.refusal) return stateAt.refusal;
  const stateFile = stateAt.path;
  let state;
  try {
    state = JSON.parse(readContained(stateAt.root, stateFile));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `cannot read run state ${opts.state}: ${e.message}` } };
  }
  const next = {
    ...state,
    reviewStopped: addNums(state.reviewStopped, opts.stopped),
    notStarted: addNotStarted(state.notStarted, opts.notStarted),
    excluded: addNums(state.excluded, opts.excluded),
  };
  writeContained(stateAt.root, stateFile, JSON.stringify(next, null, 2));
  const { steps, total, templates } = buildRun({ ...next, stateFile: opts.state });
  return { code: 0, envelope: { ok: true, steps, total, templates } };
}

/**
 * `record-regenerated --state F (--group G | --batch B) [--sha SHA] [--path P]...`
 * (#3286): record the regenerated-output commit in the run state, so the
 * post-merge pass's `group-tier1 --state F` treats it as --own. `--sha`
 * defaults to HEAD — the step runs it right after making the commit.
 */
function runRecordRegeneratedCli(argv, seams = {}) {
  const opts = { paths: [] };
  // #3694: refused like every other CLI here (#3595, #3623) — Number('') is 0,
  // and a bad --group once fell through to --batch.
  const refuse = (error) => ({ code: 1, envelope: { ok: false, error } });
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') opts.state = argv[++i];
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--group' || a === '--batch') {
      const v = argv[++i];
      if (!isIssueNumber(v)) return refuse(`${a} needs a positive integer; got ${JSON.stringify(v === undefined ? '' : v)}`);
      opts[a.slice(2)] = Number(v);
    } else if (a === '--sha') {
      const v = argv[++i];
      if (!/^[0-9a-f]{7,40}$/.test(v || '')) return refuse(`--sha needs a 7-40 character lowercase hex commit sha; got ${JSON.stringify(v === undefined ? '' : v)}`);
      opts.sha = v;
    } else if (a === '--path') {
      const v = argv[++i];
      if (v === undefined || v === '') return refuse('--path needs a value');
      opts.paths.push(v);
    } else if (a === '--none') opts.none = true;
    else if (a !== 'record-regenerated') return refuse(`unexpected argument: ${a}`);
  }
  // #4117: --none records a batch that rewrote nothing — there is no commit to name.
  if (opts.none && (opts.paths.length || opts.sha)) return refuse('--none records that nothing was rewritten; it takes no --path or --sha');
  if (!opts.state) return { code: 1, envelope: { ok: false, error: '--state <file> is required' } };
  const stateAt = containFlagPath('--state', opts.state, opts.root);
  if (stateAt.refusal) return stateAt.refusal;
  const stateFile = stateAt.path;
  const where = Number.isInteger(opts.group) ? { group: opts.group } : Number.isInteger(opts.batch) ? { batch: opts.batch } : null;
  if (!where) return { code: 1, envelope: { ok: false, error: '--group <G> or --batch <B> is required' } };
  let state;
  try {
    state = JSON.parse(readContained(stateAt.root, stateFile));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `cannot read run state ${opts.state}: ${e.message}` } };
  }
  if (opts.none) {
    const next = recordRegenerated(state, { none: true, ...where });
    writeContained(stateAt.root, stateFile, JSON.stringify(next, null, 2));
    return { code: 0, envelope: { ok: true, state: opts.state, recorded: { none: true, ...where } } };
  }
  let sha = opts.sha;
  if (!sha) {
    const git = seams.git || ((args) => require('child_process').execFileSync('git', args, { encoding: 'utf8', timeout: 60_000 }));
    try { sha = String(git(['rev-parse', 'HEAD'])).trim(); } catch (e) {
      return { code: 1, envelope: { ok: false, error: `cannot resolve HEAD: ${e.message}` } };
    }
  }
  const next = recordRegenerated(state, { sha, paths: opts.paths, ...where });
  writeContained(stateAt.root, stateFile, JSON.stringify(next, null, 2));
  return { code: 0, envelope: { ok: true, state: opts.state, recorded: next.regeneratedCommits.find((e) => e.sha === sha && sameOwner(e, where)) } };
}

/**
 * `resume-brief --brief <file> --covered "<AC text>" ... [--commit "<sha> <subject>" ...] [--root <dir>]`
 * (#3882): before re-spawning an implementer that failed or was interrupted,
 * the parent rewrites its brief with the ACs already covered by Refs #N
 * commits on the branch, so the new implementer starts at the first uncovered
 * one. The ACs are read from the brief's own Acceptance criteria section; a
 * --covered text that is not one of them is refused, as is an unexpected argument
 * or a --brief path outside the root (default the cwd). `seams.cwd` is
 * injectable; the brief is read and written through a verified descriptor
 * (#4468), so there is no fs seam.
 */
function runResumeBriefCli(argv, seams = {}) {
  const opts = { covered: [], commits: [], expanded: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--brief') opts.brief = argv[++i];
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--covered') opts.covered.push(argv[++i]);
    else if (a === '--expanded') opts.expanded.push(normScopePath(argv[++i]));
    else if (a === '--commit') {
      const v = String(argv[++i] || '');
      const sp = v.indexOf(' ');
      opts.commits.push(sp === -1 ? { sha: v, subject: '' } : { sha: v.slice(0, sp), subject: v.slice(sp + 1) });
    } else {
      // As runReplanCli: a mistyped flag is refused, never dropped.
      return { code: 1, envelope: { ok: false, error: `unexpected argument: ${a}` } };
    }
  }
  if (!opts.brief) return { code: 1, envelope: { ok: false, error: 'resume-brief needs --brief <file>' } };
  // A CLI-named path is contained in the root before any read or write, as
  // runAttributeSweepCli contains its --input (#4035 review).
  const root = require('path').resolve(opts.root || seams.cwd || process.cwd());
  let resolved;
  try {
    resolved = require('./input-validation.js').safeRealPath(root, opts.brief);
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `--brief ${e.message}` } };
  }
  const text = readContained(root, resolved);
  // The AC lines come from checkbox-scan.js, the one owner of the AC heading (#2616).
  const acs = require('./checkbox-scan.js').extractAcceptanceCriteria(text).items.filter((i) => !i.checked).map((i) => i.text);
  const unknown = opts.covered.filter((c) => !acs.includes(c));
  if (unknown.length > 0) return { code: 1, envelope: { ok: false, error: `not an acceptance criterion of this brief: ${unknown.map((u) => JSON.stringify(u)).join(', ')}` } };
  // #4137: a path a scope-request granted joins the brief's Declared scope.
  // #4145: a backtick path is refused too — the Granted line cannot carry it.
  const refused = opts.expanded.filter(scopePathRefusal);
  if (refused.length > 0) return { code: 1, envelope: { ok: false, error: `--expanded refused: ${refused.map((p) => `${JSON.stringify(p)} (${scopePathRefusal(p)})`).join(', ')}` } };
  writeContained(root, resolved, withExpandedScope(withResume(text, { coveredAcs: opts.covered, commits: opts.commits }, acs), opts.expanded));
  return { code: 0, envelope: { ok: true, brief: opts.brief, covered: opts.covered, expanded: opts.expanded, next: acs.find((ac) => !opts.covered.includes(ac)) || null } };
}

/**
 * `scope-request --issue N --file <the member result> [--root R]` (#4137):
 * the member-result step's routing of an early return, run before Tier 1 —
 * a scopeRequest result carries no commits, which Tier 1 fails. The
 * non-protected paths are written into the fix record's `expandedScope`
 * (merge-back-gate.js recordScopeRecovery), which Tier 1 and the Tier 3 prompt
 * read as declared; the protected ones are returned for the user. An
 * unreadable protected list records nothing: unknown means strict.
 */
function runScopeRequestCli(argv, seams = {}) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--issue' || a === '--file' || a === '--root') opts[a.slice(2)] = argv[++i];
    else return { code: 1, envelope: { ok: false, error: `unexpected argument: ${a}` } };
  }
  if (!opts.issue || !/^[1-9]\d*$/.test(String(opts.issue))) return { code: 1, envelope: { ok: false, error: 'scope-request needs --issue <N>' } };
  if (!opts.file) return { code: 1, envelope: { ok: false, error: 'scope-request needs --file <member result>' } };
  const issue = Number(opts.issue);
  const pathx = require('path');
  const root = pathx.resolve(opts.root || seams.cwd || process.cwd());
  let result;
  try {
    const resolved = require('./input-validation.js').safeRealPath(root, opts.file);
    result = JSON.parse(readContained(root, resolved));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `--file ${e.message}` } };
  }
  if (!result || result.issue !== issue) return { code: 1, envelope: { ok: false, error: `--file is not #${issue}'s result (issue: ${result && result.issue})` } };
  if (!Array.isArray(result.scopeRequest) || result.scopeRequest.length === 0) {
    return { code: 0, envelope: { ok: true, issue, requested: false, next: 'No scopeRequest: continue to Tier 1 as usual.' } };
  }
  let protectedPatterns;
  try {
    protectedPatterns = require('../scope-drift-check.js').loadProtectedPaths(pathx.join(root, '.claude', 'metadata', 'scope-drift-protected-paths.json'));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: e.message } };
  }
  const routed = routeScopeRequest({ result, protectedPatterns });
  const { recordScopeRecovery, fixRecordFile } = require('./merge-back-gate.js');
  const expandedScope = routed.expanded.length ? recordScopeRecovery({ root, issue, paths: routed.expanded }) : [];
  const list = (es) => es.map((e) => `${e.path} (${e.reason})`).join('; ');
  // #4146: an approved protected path reaches the re-spawned brief the same
  // way a non-protected one does — as an --expanded flag — or the member's
  // Declared scope still omits it and it requests the path again. Its
  // declaration of record is the user's issue body edit, never expandedScope.
  // A path that is not one plain shell word (a space, a quote) is quoted, so
  // the command runs as written with each path as one argument.
  const word = (p) => (/^[A-Za-z0-9_./@%+=:,-]+$/.test(p) ? p : shQuote(p));
  const protectedPaths = routed.protected.map((e) => word(e.path));
  const flags = [...routed.expanded.map(word), ...protectedPaths].map((p) => ` --expanded ${p}`).join('');
  const protectedNote = protectedPaths.length
    ? `pass --expanded ${protectedPaths.join(', ')} only if the user approved it and added it to Files to modify:, and drop the flag of each one declined; `
    : '';
  return {
    code: 0,
    envelope: {
      ok: true, issue, ...routed, expandedScope,
      ...(routed.expanded.length ? { fixRecord: fixRecordFile(issue) } : {}),
      ...(routed.protected.length ? { askUser: `#${issue} needs always-protected ${list(routed.protected)}: only the user can add it to the issue body's Files to modify:, and that edit makes the issue's review stale (run review-state.js --issue ${issue}; name /review-issue #${issue} --force). Ask before re-spawning; an approved path is passed to the re-spawn's resume-brief as --expanded (see next), a declined one is not.` } : {}),
      ...(routed.invalid.length ? { refused: `Not recorded: ${routed.invalid.map((e) => `${e.path} (${e.refusal}; ${e.reason})`).join('; ')}.` } : {}),
      next: `Hold #${issue}'s Tier 1. Once every protected path is decided, re-spawn the member with concurrent-orchestration.js resume-brief --brief <its brief>${flags} (${protectedNote}--covered for each AC its commits already cover): --expanded adds each granted path to the brief's Declared scope, and the fix record's expandedScope is read as declared by Tier 1 and Tier 3.`,
    },
  };
}

/**
 * `layer-check --issue N --work-root R [--root P]` (#4410): exit 1 refuses the
 * in_review move; exit 2 is a usage error (#4434), which the in-review-check
 * template also names as a refusal.
 */
function runLayerCheckCli(argv = [], seams = {}) {
  const opt = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
  const issue = opt('--issue');
  const workRoot = opt('--work-root');
  if (!isIssueNumber(issue) || !isIssueNumber(workRoot)) {
    return { code: 2, envelope: { ok: false, error: 'usage: concurrent-orchestration.js layer-check --issue <member> --work-root <the issue /work was given> [--root <project root>]' } };
  }
  const root = require('path').resolve(opt('--root') || process.cwd());
  const out = layerCheck({ root, issue: Number(issue), workRoot: Number(workRoot), sessionPid: seams.sessionPid });
  return { code: out.ok ? 0 : 1, envelope: out };
}

/**
 * `decide-path [--inline] [--no-agent]` (#3882): the spawn-or-inline decision
 * as a command the parent can run. The preamble cannot see the session's
 * tools, so a session with no Agent tool runs `decide-path --no-agent` and
 * reports the envelope's `notice` once for the run. A mistyped flag is
 * refused, never dropped.
 */
function runDecidePathCli(argv = []) {
  let inline = false;
  let agentAvailable = true;
  for (const a of argv) {
    if (a === '--inline') inline = true;
    else if (a === '--no-agent') agentAvailable = false;
    else return { code: 1, envelope: { ok: false, error: `unexpected argument: ${a}` } };
  }
  return { code: 0, envelope: { ok: true, ...decideImplementationPath({ inline, agentAvailable }) } };
}

/**
 * Route argv to its runner. One JSON envelope even when a runner throws (a
 * failed state or ledger write) — the parent parses stdout, never a stack
 * trace (#3623).
 * @param {string[]} argv - the arguments after the script
 * @returns {{code: number, envelope: object}}
 */
function dispatch(argv) {
  let result;
  try {
    result = argv[0] === 'replan' ? runReplanCli(argv)
      : argv[0] === 'resume-brief' ? runResumeBriefCli(argv.slice(1))
      : argv[0] === 'scope-request' ? runScopeRequestCli(argv.slice(1))
      : argv[0] === 'decide-path' ? runDecidePathCli(argv.slice(1))
      : argv[0] === 'layer-check' ? runLayerCheckCli(argv.slice(1))
      : argv[0] === 'record-spawn' ? runRecordSpawnCli(argv)
        : argv[0] === 'record-regenerated' ? runRecordRegeneratedCli(argv)
          : argv[0] === 'attribute-sweep' ? runAttributeSweepCli(argv)
            : runNextStepsCli(argv);
  } catch (e) {
    result = { code: 1, envelope: { ok: false, error: e.message } };
  }
  return result;
}

/** Print dispatch()'s envelope and set the exit code: the entry point's whole job. */
function main(argv) {
  const result = dispatch(argv);
  process.stdout.write(JSON.stringify(result.envelope, null, 2) + '\n');
  process.exitCode = result.code;
}

module.exports = {
  runNextStepsCli,
  runReplanCli,
  runRecordSpawnCli,
  runRecordRegeneratedCli,
  runResumeBriefCli,
  runScopeRequestCli,
  runLayerCheckCli,
  runDecidePathCli,
  runAttributeSweepCli,
  dispatch,
  main,
};
