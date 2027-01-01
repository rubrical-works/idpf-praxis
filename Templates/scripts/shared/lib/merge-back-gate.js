// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * merge-back-gate.js — The Merge-Back Review Gate for concurrent `/work`
 * (#3130, PRD Concurrent-Work Story 1.13)
 *
 * No member's worktree branch reaches the shared tracker branch unchecked.
 * Three tiers, in order:
 *   Tier 1 — mechanical, unconditional, over `<tracker-tip>..wt/<name>`:
 *     every commit carries `Refs #N` for this member; the worktree has
 *     nothing uncommitted; the declared scope holds (scope-drift-check.js);
 *     no derived command output is touched (#3998 — Step 4d is the parent's);
 *     no hub-linked path is touched in a Praxis Hub Manager project (#4088);
 *     the changed files are logged (log-changed-files.js); the AC checklist
 *     is read (checkbox-scan.js); and the member's path-scoped suites re-run
 *     with `cwd` at the worktree, by the parent.
 *   Tier 2 — the parent's own read, unconditional: the branch diff file by
 *     file against the member's ACs. Rule 08's Sub-Agent Review Gate; the
 *     direct-work exemption never applies, because a member is always an
 *     Agent.
 *   Tier 3 — independent review, on by default: a read-only reviewer Agent
 *     in the parent's cwd running the `diff-review` skill over the range,
 *     handed the issue, its ACs and the charter — never the implementer's
 *     summary — returning one findings document with exactly one verdict.
 *     `--no-review` skips it, and an absent skill degrades to Tiers 1–2;
 *     both are reported, never silent.
 *
 * What the parent does with the result — merge, the one fix cycle, a halt —
 * is #3141's, decided by `decideOutcome`. There is one admission rule:
 * `mayMerge` is true exactly when `decideOutcome(...).action` is `merge` for
 * the same inputs (#3935), and both are false for any Tier 1 failure, so
 * unattributed work can never merge.
 *
 * git and the suite runner are injected into every function; only the
 * command-line entry point at the bottom (#3158) spawns — real git, and each
 * declared suite command verbatim. One disk read remains outside the CLI:
 * evaluateMember and planSequentialReview call projectContext(root), which
 * reads framework-config.json and resolves the specialist, unless the caller
 * injects a resolved `briefContext` ({domains, frameworkPath}) (#3575).
 *
 * The same Tier 3 review also gates sequential `/work` (#3457): Step 4g
 * plans it over the issue's own `Refs #N` commits since the branch base and
 * settles it with no worktree and no merge.
 *
 * Subcommands — what the gate steps name; `--help` or no subcommand prints
 * the usage with each one's options:
 *   Concurrent `/work`, per member:
 *     tier1, tier3-plan, outcome, merge-back
 *   Concurrent `/work`, per group or batch:
 *     group-tier1, batch-range
 *   Concurrent `/work`, the run-level Step 4f:
 *     worktree-attribution — a failed sweep command's live-worktree failures (#4094)
 *   Sequential `/work` (Step 4g):
 *     review-plan, review-outcome
 *   Either:
 *     tree-snapshot — the tree before the reviewer spawns
 *     record-post-review-fix — a `--nonstop` fix after review (#4035)
 *     record-layer — what a verification layer raised, for the review comment (#4406)
 *     hash — a file's sha256, for `--classifications-sha` (#4340)
 *   Cleanup:
 *     clear-member, clear-run, reclaim
 */

const path = require('path');
const scopeDrift = require('../scope-drift-check.js');
const logChangedFiles = require('../log-changed-files.js');
const { extractAcceptanceCriteria } = require('./checkbox-scan.js');
const { scopedInvocations, selectorInvocations, collectSelections, classifyRunResult, sweepInvocations } = require('./test-runner.js');
// A path as git wrote it, unquoted (#3377); shared since #3382.
const { unquoteGitPath } = require('./git-path.js');
// The one suite-cwd containment rule (#4374), shared with pre-push-tests.js.
const { containedCwd } = require('./runner-probe.js');

const refPattern = (issue) => new RegExp(`\\bRefs #${issue}(?!\\d)`);

/** Paths named by `git status --porcelain` (rename → new path), unquoted (#3377). */
function parsePorcelain(raw) {
  return String(raw || '')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(porcelainPath);
}

/** Commits in the range as `{sha, message}`, from a `%H%x1f%B%x1e` log. */
function parseCommits(raw) {
  return String(raw || '')
    .split('\x1e')
    .map((record) => record.replace(/^\s+/, ''))
    .filter(Boolean)
    .map((record) => {
      const sep = record.indexOf('\x1f');
      return { sha: record.slice(0, sep), message: record.slice(sep + 1).trim() };
    });
}

/**
 * A suite scopedInvocations() could not run — a placeholder expansion error
 * (`notRun`) or an invalid concurrency declaration (`invalid`) — is in
 * neither `runs` nor `deferred`, so a tier reading only those passed over it
 * (#3169). Read from the structured lists only, never the warning text,
 * whose wording is not a contract (#3175). One `suites` failure naming each
 * such suite, or null.
 * @param {{notRun?: Array<{suiteId: string, reason: string}>, invalid?: Array<{suiteId: string}>}} scoped
 * @returns {{check: string, message: string}|null}
 */
function notRunFailure(scoped) {
  const named = [];
  // #3880: a suite reached only by a selector that fell back, matching none of
  // the touched files, is what Tier 1 never reached before it ran selectors —
  // advisory (notRunAdvisory), never a failure. The Step 4f sweep runs it.
  for (const n of scoped.notRun || []) if (!n.selectorFallback) named.push(`${n.suiteId} (${n.reason})`);
  for (const i of scoped.invalid || []) named.push(`${i.suiteId} (invalid concurrency declaration)`);
  if (named.length === 0) return null;
  return { check: 'suites', message: `Suite(s) not run: ${named.join(', ')}.` };
}

/** The selector-fallback suites notRunFailure leaves out, named for the report (#3880). */
function notRunAdvisory(scoped) {
  return (scoped.notRun || []).filter((n) => n.selectorFallback).map((n) => ({ suiteId: n.suiteId, reason: n.reason }));
}

/**
 * Where a member's branch left the tracker (#3263): the merge base of the
 * tracker's current HEAD and the branch. The worktree hook branches from
 * HEAD at spawn, so a commit another session made between the recorded
 * group tip and the spawn is shared history here, never the member's. Falls
 * back to the recorded tip when git cannot answer.
 *
 * @param {{git: Function, trackerTip: string, branch: string}} input
 * @returns {string}
 */
function memberBase({ git, trackerTip, branch }) {
  try {
    const out = git(['merge-base', 'HEAD', branch]);
    const sha = String(out && out.stdout !== undefined ? out.stdout : out || '').trim();
    return /^[0-9a-f]{7,40}$/.test(sha) ? sha : trackerTip;
  } catch (_e) {
    return trackerTip;
  }
}

/**
 * The tree hash of a commit-ish (#3774), or null when git cannot answer.
 * @param {Function} git
 * @param {string} rev
 * @returns {string|null}
 */
function treeOf(git, rev) {
  try {
    const out = git(['rev-parse', `${rev}^{tree}`]);
    const sha = String(out && out.stdout !== undefined ? out.stdout : out || '').trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  } catch (_e) {
    return null;
  }
}

/**
 * Whether the post-merge pass may reuse the members' Tier 1 suite results
 * (#3774). Only when the tree it would test is the tree Tier 1 tested: the
 * merge-back was clean, the reconcile, deferred-skills and
 * regenerateAfterSkills steps rewrote nothing, and the batch head's tree
 * equals every member's tested tree. Hashes of the members' own files are not
 * enough — their tests read modules other merges may have changed.
 *
 * @param {{reuse?: {cleanMerge?: boolean, tier1?: Object<number, object>, untrusted?: Array<{issue: number, reason: string}>},
 *   regenerated: string[], members: Array<{issue: number}>, head: string, git: Function}} input
 * @returns {{reused: boolean, reason: string, message: string, tree?: string|null, sources?: Array<{issue: number, tier1: object}>}}
 */
function decideSuiteReuse({ reuse, regenerated = [], members = [], head, git }) {
  const no = (reason, message) => ({ reused: false, reason, message: `Suites re-run on the tracker: ${message}.` });
  if (!reuse) return no('not-requested', 'no member Tier 1 results were given');
  if (reuse.cleanMerge !== true) return no('merge-not-clean', 'the merge-back was not reported clean (--clean-merge absent)');
  if (regenerated.length > 0) return no('regenerated', `regeneration rewrote ${regenerated.join(', ')}`);
  const untrusted = reuse.untrusted || [];
  if (untrusted.length > 0) return no('tier-1-document-untrusted', untrusted.map((u) => `#${u.issue}'s Tier 1 document ${u.reason}`).join('; '));
  const sources = members.map((m) => ({ issue: m.issue, tier1: (reuse.tier1 || {})[m.issue] }));
  const missing = sources.filter((s) => !s.tier1 || !s.tier1.testedTree).map((s) => `#${s.issue}`);
  if (missing.length > 0) return no('no-tested-tree', `no tested tree recorded for ${missing.join(', ')}`);
  const tree = treeOf(git, head);
  if (!tree) return no('tree-unreadable', `git could not read the tree of ${head}`);
  const differ = sources.filter((s) => s.tier1.testedTree !== tree);
  if (differ.length > 0) {
    return { ...no('tree-differs', `the batch head's tree ${tree} differs from the tree Tier 1 tested (${differ.map((s) => `#${s.issue}: ${s.tier1.testedTree}`).join(', ')})`), tree };
  }
  return {
    reused: true,
    reason: 'tree-matches',
    tree,
    sources,
    message: `Suite results reused from ${sources.map((s) => `#${s.issue}`).join(', ')}'s Tier 1: the batch head's tree ${tree} is the tree Tier 1 tested (clean merge, nothing regenerated).`,
  };
}

/**
 * The Tier 1 runs one post-merge run may stand on (#3774): every suite in
 * the run passed in a member's Tier 1 over a file set covering the run's, and
 * none of them is one Tier 1 deferred. Null when any suite is not covered —
 * that run executes.
 */
function reusableRun(run, sources) {
  const suiteIds = run.suiteIds || [run.suiteId];
  const issues = new Set();
  for (const id of suiteIds) {
    const covered = new Set();
    for (const s of sources) {
      if ((s.tier1.deferredSuites || []).some((d) => d.suiteId === id)) return null;
      for (const r of s.tier1.suiteRuns || []) {
        // #4158: a run Tier 1 reused from the implementer's record was not
        // run by the gate, so the post-merge pass never stands on it.
        if (!r.ok || r.reused || !(r.suiteIds || []).includes(id)) continue;
        (r.files || []).forEach((f) => covered.add(f));
        issues.add(s.issue);
      }
    }
    if (!(run.files || []).every((f) => covered.has(f)) || covered.size === 0) return null;
  }
  return [...issues];
}

/**
 * What a deferred suite's Tier 1 entry says (#3730): it was not run before
 * merge, why, and where it runs instead.
 *
 * @param {string} suiteId
 * @param {'exclusive'|'cannot-narrow'|'selected-none'} reason
 * @returns {string}
 */
function deferredNote(suiteId, reason) {
  const why = {
    exclusive: 'it is exclusive, so it never runs inside a worktree',
    'selected-none': "its selector chose no test over the member's files, though the suite's globs match them",
  }[reason] || "its command cannot be narrowed to the member's files (declare scoped.mode: path with a {files} command to run it here)";
  return `${suiteId} was not run before merge: ${why}; it runs once on the tracker after merge-back.`;
}

/**
 * The selected-none suites whose own globs match the member's files (#3889),
 * as cannot-narrow deferrals. Before #3880 such a suite ran on those files;
 * left in `selectedNone` alone it was neither run, deferred nor failed, so
 * Tier 1 passed as though it had been checked. `reason` stays
 * `cannot-narrow` — the class the tracker's deferred-suites run consumes,
 * running the suite over the matched files without a selector — and `cause`
 * names why. A suite matching none of the files was never reached before
 * #3880 and stays in `selectedNone` only.
 */
function selectedNoneDeferrals({ suites, changedFiles, selectedNone = [], exists }) {
  const ids = new Set(selectedNone.map((s) => s.suiteId));
  // #4034: a suite whose every matched file was deleted is not reached here
  // either — deferred, the tracker would run it over the same missing paths.
  const matched = scopedInvocations({ suites: suites.filter((s) => ids.has(s.id)), changedFiles, inWorktree: true, exists });
  const reached = new Set([
    ...matched.runs.flatMap((r) => r.suiteIds || [r.suiteId]),
    ...(matched.notRun || []).map((n) => n.suiteId),
  ]);
  return selectedNone.filter((s) => reached.has(s.suiteId)).map((s) => ({
    suiteId: s.suiteId, concurrency: 'parallel', reason: 'cannot-narrow', cause: 'selected-none', note: deferredNote(s.suiteId, 'selected-none'),
  }));
}

/**
 * The selector results Tier 1 hands to scopedInvocations (#3880), or
 * undefined when no selector runner is wired — which leaves the runs exactly
 * as before. Tier 1 is a gate, so it runs the sweep tier (`sweepSelect`),
 * never the per-AC `scopedSelect`: a test the full tier selects — a contract
 * test reading a member's changed source — then runs before the merge rather
 * than first at the tracker's Step 4f sweep.
 *
 * @param {{suites: object[], changedFiles: string[], root: string,
 *   runSelector?: (run: {suiteId: string, command: string, cwd: string|null}, opts: {root: string}) =>
 *     {exitCode: number|null, stdout: string, spawnError?: string}}} input
 * @returns {object|undefined} selector results keyed by suite id
 */
function selectorSelections({ suites, changedFiles, root, runSelector, platform = process.platform }) {
  if (typeof runSelector !== 'function') return undefined;
  // #4271: a selector over the command-line budget is split into parts, and
  // collectSelections merges their answers into one result per suite.
  const { runs } = selectorInvocations({ suites, changedFiles, platform });
  return collectSelections(runs, (run) => runSelector(run, { root })).selections;
}

// #4014: the repo-state staleness test, and the check it makes.
const STALENESS_TEST = 'tests/scripts/framework/minimize-staleness.test.js';

/**
 * The default staleness seam: getStaleMirrors over the member's worktree —
 * its sources, outputs, records and targets — or null where the minimize
 * chain is absent (a user project, or a worktree without it). The helper is
 * this checkout's own, required lazily: minimize-helper.js is dev-only and
 * never ships, and the parent process never loads a member's code.
 */
const OWN_MINIMIZE_HELPER = path.join(__dirname, '..', '..', 'framework', 'minimize-helper.js');
function defaultStaleMirrors({ root }) {
  if (!scopeDrift.hasMinimizeChain(root) || !require('fs').existsSync(OWN_MINIMIZE_HELPER)) return null;
  const helper = require(OWN_MINIMIZE_HELPER);
  const dir = path.join(root, '.claude', 'scripts', 'framework');
  return helper.getStaleMirrors({
    root,
    recordsPath: path.join(dir, 'minimize-records.json'),
    targetsPath: path.join(dir, 'minimize-targets.json'),
  });
}

/**
 * The selector results that selected `test`, parsed, keyed by suite id.
 *
 * @param {object} selections - selector results keyed by suite id
 * @param {string} test - a test file path
 * @returns {Object<string, {mode: 'selected', tests: string[]}>}
 */
function selectionsHolding(selections, test) {
  const parsed = {};
  for (const [suiteId, result] of Object.entries(selections)) {
    try {
      const out = result && result.exitCode === 0 ? JSON.parse(String(result.stdout || '')) : null;
      if (out && out.mode === 'selected' && Array.isArray(out.tests) && out.tests.includes(test)) parsed[suiteId] = out;
    } catch { /* an unparseable selection is resolveSelection's to report */ }
  }
  return parsed;
}

/**
 * `selections` with `test` taken out of each suite in `parsed`. A suite left
 * with no test selects none, saying `why` (by default, that Tier 1 made the
 * check itself; `ref` is the issue that moved it).
 */
function selectionsWithout(selections, parsed, test, ref, why = 'Tier 1 made its check itself') {
  const next = { ...selections };
  for (const [suiteId, out] of Object.entries(parsed)) {
    const tests = out.tests.filter((t) => t !== test);
    const replaced = tests.length > 0
      ? { ...out, tests }
      : { mode: 'none', reason: `only ${test} was selected, and ${why} (${ref})` };
    next[suiteId] = { ...selections[suiteId], stdout: JSON.stringify(replaced) };
  }
  return next;
}

/**
 * Minimize-staleness for a member's own minimized sources (#4014, generalizing
 * #4000 beyond CommandsSrc/). A member hand-carrying a minimized source cannot
 * restamp minimize-records.json — `record` refuses in an agent worktree
 * (#3999) — so the repo-state staleness test fails whenever a selector picks
 * it. When it is selected and a stale entry is the member's own (its source or
 * output touched), the test is taken out of the selection and Tier 1 makes the
 * check itself: the member's entries are deferred to the post-merge pass,
 * where the parent stamps the record; every other stale entry still fails.
 * With no own entry stale the selection is left alone, so the test's verdict
 * stands as before.
 *
 * @returns {{selections: object|undefined, deferred: object[]|null, failure: object|null}}
 */
function deferOwnStaleness({ selections, touched, root, staleMirrors }) {
  const none = { selections, deferred: null, failure: null };
  if (!selections) return none;
  const parsed = selectionsHolding(selections, STALENESS_TEST);
  if (Object.keys(parsed).length === 0) return none;

  const report = staleMirrors({ root });
  if (!report || !Array.isArray(report.stale)) return none;
  const own = new Set(touched.map((p) => String(p).replace(/\\/g, '/')));
  const isOwn = (s) => own.has(s.source) || (s.outputPath && own.has(s.outputPath));
  const deferred = report.stale.filter(isOwn);
  if (deferred.length === 0) return none;

  const next = selectionsWithout(selections, parsed, STALENESS_TEST, '#4014');
  // The removed file's repo-state checks that getStaleMirrors answers are made
  // here: drift, the record history cap and no output-unverified entry (#4023).
  // Its targetsAvailable assertion needs no check of its own — unavailable
  // targets report no stale entry, so the selection is left alone above and
  // the test runs. Its other tests (hashFile, synthetic fixtures, checkable
  // entries) run at the post-merge pass, where the tracker range selects the
  // file again and Tier 1's runs, not covering it, are never reused for it
  // (reusableRun).
  const others = report.stale.filter((s) => !isOwn(s));
  const overCap = Array.isArray(report.overCap) ? report.overCap : [];
  const unverified = Array.isArray(report.outputUnverified) ? report.outputUnverified : [];
  const problems = [
    ...(others.length ? [`tracked source(s) the member did not touch drifted from minimize-records.json: ${others.map((s) => `${s.source} [${s.diagnosis}]`).join(', ')}`] : []),
    ...(overCap.length ? [`record history over the cap: ${overCap.map((o) => `${o.source} (${o.length} > ${o.cap})`).join(', ')}`] : []),
    ...(unverified.length ? [`output-unverified record(s), a placeholder whose output was never compared: ${unverified.join(', ')}`] : []),
  ];
  const failure = problems.length === 0 ? null : { check: 'minimize-staleness', message: `Minimize-staleness in the worktree: ${problems.join('; ')}.` };
  return {
    selections: next,
    deferred: deferred.map((s) => ({ source: s.source, outputPath: s.outputPath || null, diagnosis: s.diagnosis })),
    deferredTests: Object.keys(parsed).map((suiteId) => ({ suiteId, test: STALENESS_TEST })),
    failure,
  };
}

/**
 * A `CommandsSrc/**.md` source, whose outputs rule 08 Step 4d regenerates
 * after merge-back. Nested paths count, as minimize-byproducts.js resolves a
 * `.claude/commands/` output for them; derivedOutputSources and planTier3
 * share this one predicate (#4233).
 */
function isCommandSource(source) {
  return source.startsWith('CommandsSrc/') && source.endsWith('.md');
}

/**
 * Why a member's non-command minimized sources wait for the parent (#3999):
 * the restamp instruction Tier 1's staleness deferral and Tier 3's plan
 * (#4233) both give.
 */
function restampReason(sources) {
  return `the member's source(s) ${sources.join(', ')} are stamped by the parent with \`node .claude/scripts/framework/minimize-helper.js record\` on the tracker, as \`record\` refuses in a worktree (#3999)`;
}

/**
 * The deferredSuites entries for a staleness test Tier 1 took out of a
 * member's selection (#4000), one per suite. A member's own CommandsSrc/
 * source is stale on purpose: the parent regenerates its Stage 1/2 outputs at
 * rule 08 Step 4d after merge-back, and the member may not touch them. Any
 * other own source waits for the parent's `record` stamp.
 *
 * @param {{deferred: Array<{source: string}>, deferredTests: Array<{suiteId: string, test: string}>}} staleness
 * @returns {Array<{suiteId: string, concurrency: string, reason: 'minimize-staleness', test: string, sources: string[], note: string}>}
 */
function stalenessDeferrals({ deferred, deferredTests }) {
  const sources = deferred.map((d) => d.source);
  const commands = sources.filter(isCommandSource);
  const others = sources.filter((s) => !commands.includes(s));
  const why = [
    ...(commands.length ? [`the member's command source(s) ${commands.join(', ')} are regenerated by the parent at rule 08 Step 4d after merge-back, and a member never touches their outputs`] : []),
    ...(others.length ? [restampReason(others)] : []),
  ].join('; ');
  return deferredTests.map(({ suiteId, test }) => ({
    suiteId, concurrency: 'parallel', reason: 'minimize-staleness', test, sources,
    note: `${test} (${suiteId}) was not run before merge: ${why}. It runs at the post-merge pass, where any staleness left is a real failure.`,
  }));
}

// #4319: the repo-state test comparing each command source's Step headings
// with its Stage 1 and Stage 2 copies, and the check it makes.
const COMMAND_VALIDATION_TEST = 'tests/scripts/framework/validate-minimized-commands.test.js';
const OWN_COMMAND_VALIDATOR = path.join(__dirname, '..', '..', 'framework', 'validate-minimized-commands.js');
const STEP_HEADING_MISMATCH = /^(.+?): Step headings\b/;

/**
 * The default command-validation seam (#4319): the Step-heading mismatches
 * validate-minimized-commands.js finds over the member's worktree — the
 * verdict the repo-state test in COMMAND_VALIDATION_TEST asserts is empty —
 * each with the command it names. Null where the check cannot be made: the
 * minimize chain is absent (a user project), or the worktree holds no command
 * outputs. The validator is this checkout's own, required lazily: it is
 * dev-only and never ships, and the parent never loads a member's code.
 *
 * @param {{root: string}} input - the member's worktree
 * @returns {Array<{command: string, text: string}>|null}
 */
function defaultCommandMismatches({ root }) {
  const fs = require('fs');
  const sourceDir = path.join(root, '.claude', 'commands');
  const mirrorDir = path.join(root, '.min-mirror', 'Templates', 'commands');
  if (!scopeDrift.hasMinimizeChain(root) || !fs.existsSync(OWN_COMMAND_VALIDATOR)) return null;
  if (!fs.existsSync(sourceDir) || !fs.existsSync(mirrorDir)) return null;
  const { mediumFailures } = require(OWN_COMMAND_VALIDATOR).validateMinimizedCommands({
    sourceDir, mirrorDir, commandsSrcDir: path.join(root, 'CommandsSrc'), stage2Scope: [],
  });
  return mediumFailures
    .map((text) => ({ text, named: STEP_HEADING_MISMATCH.exec(text) }))
    .filter((m) => m.named)
    .map((m) => ({ command: m.named[1], text: m.text }));
}

/**
 * validate-minimized-commands for a member's own command sources (#4319), as
 * deferOwnStaleness does for the staleness test. A member that adds or removes
 * a Step heading in a `CommandsSrc/` source mismatches its Stage 1 copy on
 * purpose: the parent regenerates the outputs at rule 08 Step 4d after
 * merge-back, and the member may not touch them, so no fix cycle could clear
 * the failure. When the test is selected and a mismatch is on a source the
 * member touched, the test is taken out of the selection and Tier 1 makes the
 * check itself: the member's commands are deferred to the post-merge pass,
 * and a mismatch on any other command still fails. With no own mismatch the
 * selection is left alone, so the test's verdict stands as before.
 *
 * @returns {{selections: object|undefined, deferred: object[]|null, deferredTests?: object[], failure: object|null}}
 */
function deferOwnCommandValidation({ selections, touched, root, commandMismatches }) {
  const none = { selections, deferred: null, failure: null };
  if (!selections) return none;
  const parsed = selectionsHolding(selections, COMMAND_VALIDATION_TEST);
  if (Object.keys(parsed).length === 0) return none;

  const mismatches = commandMismatches({ root });
  if (!Array.isArray(mismatches)) return none;
  const own = new Set(touched.map((p) => String(p).replace(/\\/g, '/')));
  // The validator reads the top level of CommandsSrc/ only, so a command's
  // name is its source's basename.
  const sourceOf = (m) => `CommandsSrc/${m.command}.md`;
  const deferred = mismatches.filter((m) => own.has(sourceOf(m)));
  if (deferred.length === 0) return none;

  // The removed file's other tests (the validator's fixtures, the Stage 2
  // scope loader) run at the post-merge pass, where the tracker range selects
  // the file again and Tier 1's runs are never reused for a deferred suite
  // (reusableRun).
  const others = mismatches.filter((m) => !own.has(sourceOf(m)));
  const failure = others.length === 0 ? null : {
    check: 'minimized-commands',
    message: `Step-heading mismatch in command(s) the member did not edit: ${others.map((m) => m.text).join('; ')}.`,
  };
  return {
    selections: selectionsWithout(selections, parsed, COMMAND_VALIDATION_TEST, '#4319'),
    deferred: deferred.map((m) => ({ source: sourceOf(m), command: m.command, mismatch: m.text })),
    deferredTests: Object.keys(parsed).map((suiteId) => ({ suiteId, test: COMMAND_VALIDATION_TEST })),
    failure,
  };
}

/**
 * The deferredSuites entries for a command-validation test Tier 1 took out of
 * a member's selection (#4319), one per suite.
 *
 * @param {{deferred: Array<{source: string}>, deferredTests: Array<{suiteId: string, test: string}>}} validation
 * @returns {Array<{suiteId: string, concurrency: string, reason: 'minimized-commands', test: string, sources: string[], note: string}>}
 */
function commandValidationDeferrals({ deferred, deferredTests }) {
  const sources = [...new Set(deferred.map((d) => d.source))];
  return deferredTests.map(({ suiteId, test }) => ({
    suiteId, concurrency: 'parallel', reason: 'minimized-commands', test, sources,
    note: `${test} (${suiteId}) was not run before merge: the member's command source(s) ${sources.join(', ')} no longer match their Stage 1 copies in Step headings, which the parent regenerates at rule 08 Step 4d after merge-back, and a member never touches those outputs. It runs at the post-merge pass, where any mismatch left is a real failure.`,
  }));
}

// #4563: the repo-state tests comparing the /work shell's `- Steps` line with
// rule 08's step headings. The first also reads the shell's Stage 1 and Stage
// 2 copies; the second (stepParity) reads the shell beside it.
const STEP_PARITY_TESTS = ['tests/reference/work-shell-step-parity.test.js', 'tests/scripts/framework/command-instruction-set.test.js'];
// #4577: of each parity file, the tests Tier 1 defers: the step-list
// comparisons, whose verdict Tier 1 makes itself (stepParityFailure) or reads
// the Stage 1 / Stage 2 copies only the parent regenerates. Every other test
// in the file runs before the merge, selected by a plain substring of its full
// name (describe titles and test title, space-joined). A name carries no shell
// metacharacter, as it reaches a `--testNamePattern "…"` command line.
const STEP_PARITY_DEFERRED_NAMES = {
  'tests/reference/work-shell-step-parity.test.js': ['the shell lists exactly the rule', 'output carries the same step list'],
  'tests/scripts/framework/command-instruction-set.test.js': ['/work in this repository agrees on all three sides'],
};
const STEP_PARITY_SOURCE = 'CommandsSrc/work.md';
const STEP_PARITY_OUTPUTS = [['Stage 1', '.claude/commands/work.md'], ['Stage 2', '.min-mirror/Templates/commands/work.md']];
const OWN_INSTRUCTION_SET = path.join(__dirname, '..', '..', 'framework', 'command-instruction-set.js');

/** The ids on a shell's `## Execution Logic` `- Steps …` line, or null. */
function stepListOf(text) {
  const start = text.search(/^## Execution Logic\s*$/m);
  if (start === -1) return null;
  const rest = text.slice(start + 1);
  const end = rest.search(/^## /m);
  const line = (end === -1 ? rest : rest.slice(0, end)).split('\n').find((l) => /^- Steps /.test(l));
  return line ? line.replace(/^- Steps /, '').split(',').map((s) => s.trim()).filter(Boolean) : null;
}

/**
 * The default step-list seam (#4563), over the member's worktree: each
 * Stage 1 / Stage 2 copy of the /work shell whose step list differs from the
 * source's (`staleOutputs`); the source's disagreement with rule 08's step
 * headings (`shellVsRule`, the verdict both parity tests assert); and the
 * rule-vs-task-definitions gaps the member added (`ruleVsEntries`), as
 * command-instruction-set.js stepParity reports them. Null where the check
 * cannot be made: no minimize chain (a user project), no helper, or no source,
 * step list or output to compare. The helper is this checkout's own, required
 * lazily: it is dev-only and never ships, and the parent never loads a
 * member's code.
 *
 * @param {{root: string, readBaseFile?: (rel: string) => string|null}} input - the
 *   member's worktree, and a reader of a file at the member's merge base, whose
 *   own task-definition gaps are the baseline (null for a path not there)
 * @returns {{staleOutputs: Array<{output: string, text: string}>, shellVsRule: string|null, ruleVsEntries: string|null}|null}
 */
function defaultStepListDrift({ root, readBaseFile }) {
  const fs = require('fs');
  if (!scopeDrift.hasMinimizeChain(root) || !fs.existsSync(OWN_INSTRUCTION_SET)) return null;
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    }
  };
  const sourceText = read(STEP_PARITY_SOURCE);
  const shell = sourceText === null ? null : stepListOf(sourceText);
  if (!shell) return null;
  const staleOutputs = [];
  for (const [stage, output] of STEP_PARITY_OUTPUTS) {
    const text = read(output);
    if (text === null) return null;
    const steps = stepListOf(text) || [];
    if (steps.join(',') !== shell.join(',')) {
      staleOutputs.push({ output, text: `${output} (${stage}) lists Steps ${steps.join(', ') || '(none)'}; ${STEP_PARITY_SOURCE} lists ${shell.join(', ')}` });
    }
  }
  const helper = require(OWN_INSTRUCTION_SET);
  let parity;
  try {
    parity = helper.stepParity('work', { root });
  } catch (e) {
    return { staleOutputs, shellVsRule: `${STEP_PARITY_SOURCE}'s step list cannot be compared with rule 08: ${e.message}`, ruleVsEntries: null };
  }
  if (!parity.applicable) {
    return { staleOutputs, shellVsRule: `${STEP_PARITY_SOURCE}'s step list cannot be compared with rule 08: ${parity.error || 'the command does not resolve as hybrid'}`, ruleVsEntries: null };
  }
  const d = parity.disagreements.find((x) => x.kind === 'shell-vs-rule');
  const shellVsRule = d ? `${STEP_PARITY_SOURCE} lists Steps ${d.shell.join(', ')}; rule 08 headings are ${d.rule.join(', ')}` : null;
  // The baseline is stepParity over the member's instruction-set files as
  // they were at its merge base, written to a scratch directory: never the
  // main checkout, which concurrent merges move past that base.
  const baseline = () => {
    if (typeof readBaseFile !== 'function') throw new Error('no merge base to read');
    const set = helper.resolveInstructionSet('work', { root });
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mbg-step-base-'));
    try {
      for (const rel of ['framework-manifest.json', ...(set.ok && Array.isArray(set.files) ? set.files : [STEP_PARITY_SOURCE])]) {
        const full = path.resolve(dir, rel);
        if (!full.startsWith(dir + path.sep)) continue;
        const text = readBaseFile(rel);
        if (text === null || text === undefined) continue;
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
      }
      return helper.stepParity('work', { root: dir });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  return { staleOutputs, shellVsRule, ruleVsEntries: entryGaps(parity, baseline) };
}

/**
 * The rule-vs-task-definitions gaps a member added (#4563): per
 * task-definitions file, the rule 08 step headings with no task entry and the
 * task entries with no heading, less those the member's merge base already
 * has. The deferred command-instruction-set.test.js asserts this comparison
 * against the tracker's own gaps (the Phase 1 step and the Step 3 umbrella heading),
 * so a gap the member added is the failure it would report. The baseline is
 * read only when the member has a gap; one that cannot be read is reported,
 * never taken as no gap.
 *
 * @param {object} parity - stepParity over the member's worktree
 * @param {() => object} baseline - stepParity over the member's merge base
 * @returns {string|null}
 */
function entryGaps(parity, baseline) {
  const gaps = parity.disagreements.filter((x) => x.kind === 'rule-vs-entries');
  if (gaps.length === 0) return null;
  let base;
  try {
    base = baseline();
  } catch (e) {
    return `rule 08's task-definition gaps cannot be compared with the task definitions at the member's merge base: ${e.message}`;
  }
  if (!base || !base.applicable) {
    return `rule 08's task-definition gaps cannot be compared with the task definitions at the member's merge base: ${(base && base.error) || '/work does not resolve as hybrid there'}`;
  }
  const texts = [];
  for (const g of gaps) {
    const b = base.disagreements.find((x) => x.kind === 'rule-vs-entries' && x.file === g.file) || { headingsWithoutEntry: [], entriesWithoutHeading: [] };
    const headings = g.headingsWithoutEntry.filter((id) => !b.headingsWithoutEntry.includes(id));
    const entries = g.entriesWithoutHeading.filter((id) => !b.entriesWithoutHeading.includes(id));
    if (headings.length) texts.push(`${g.file}: rule 08 step heading(s) without a task entry: ${headings.join(', ')}`);
    if (entries.length) texts.push(`${g.file}: task entr(ies) without a rule 08 step heading: ${entries.join(', ')}`);
  }
  return texts.length ? texts.join('; ') : null;
}

/**
 * The runs that keep a held file's other tests in Tier 1 (#4577): one per
 * held file and suite, over the file alone, whose command is the suite's own
 * scoped Jest command with a `--testNamePattern` that skips only the deferred
 * tests (`deferredNames`, keyed by file). The pattern is a negative lookahead on
 * the full test name, so it needs a Jest command: a suite whose scoped command
 * is another harness's, or has no `{files}`, makes no such run and the whole
 * file stays deferred, as before #4577. Never selects a test no run covers.
 *
 * @param {{suites: object[], held: Array<{test: string, parsed: object}>,
 *   deferredNames: Object<string, string[]>}} input
 * @returns {{runs: object[], names: Map<string, string[]>}} the runs, and the
 *   deferred test names per `suiteId\0test` that have one
 */
function narrowedTestRuns({ suites, held, deferredNames }) {
  const runs = [];
  const names = new Map();
  for (const { test, parsed } of held) {
    const skipped = deferredNames[test];
    for (const suiteId of Object.keys(parsed)) {
      const suite = suites.find((s) => s.id === suiteId);
      const scoped = (suite && suite.scoped) || {};
      const template = scoped.mode === 'path' ? scoped.command : null;
      if (!skipped || typeof template !== 'string' || !template.includes('{files}') || !/\bjest\b/.test(template)) continue;
      const pattern = `^(?!.*(${skipped.join('|')}))`;
      const cwd = typeof suite.cwd === 'string' ? suite.cwd.trim() : '';
      runs.push({
        suiteId, mode: 'path', narrowed: true, files: [test], kind: suite.kind,
        command: template.replace('{files}', () => `${test} --testNamePattern "${pattern}"`),
        cwd: cwd === '' || cwd === '.' || cwd === './' ? null : cwd,
      });
      names.set(`${suiteId}\0${test}`, skipped);
    }
  }
  return { runs, names };
}

/**
 * The /work step-parity tests for a member's own step-list change (#4563), as
 * deferOwnCommandValidation does for the Step-heading test. A member that
 * adds a step to `CommandsSrc/work.md`'s `- Steps` line leaves its Stage 1
 * and Stage 2 copies behind on purpose: the parent regenerates them at rule 08
 * Step 4d after merge-back, and the member may not touch them, so no fix
 * cycle could clear the failure. When a parity test is selected, the member
 * touched the source and a copy is behind it, the parity files are taken out
 * of the selection and Tier 1 makes their repo-state step comparisons itself:
 * the source against rule 08's headings, and those headings against the task
 * definitions (entryGaps). Their other tests stay in Tier 1 as a run of their
 * own (narrowedTestRuns, #4577): only the tests in STEP_PARITY_DEFERRED_NAMES
 * wait for the post-merge pass.
 * With no copy behind the selection is left alone, so the tests' verdict
 * stands as before.
 *
 * @returns {{selections: object|undefined, deferred: object[]|null, deferredTests?: Array<{suiteId: string, test: string, names: string[]|null}>, narrowedRuns?: object[], failure: object|null}}
 */
function deferOwnStepParity({ selections, touched, root, readBaseFile, stepListDrift, suites = [] }) {
  const none = { selections, deferred: null, failure: null };
  if (!selections) return none;
  const held = STEP_PARITY_TESTS.map((test) => ({ test, parsed: selectionsHolding(selections, test) }))
    .filter((h) => Object.keys(h.parsed).length > 0);
  if (held.length === 0) return none;
  if (!touched.some((p) => String(p).replace(/\\/g, '/') === STEP_PARITY_SOURCE)) return none;

  const drift = stepListDrift({ root, readBaseFile });
  if (!drift || !Array.isArray(drift.staleOutputs) || drift.staleOutputs.length === 0) return none;

  // The deferred tests run at the post-merge pass, where the tracker range
  // selects the files again and Tier 1's runs are never reused for a deferred
  // suite (reusableRun).
  let next = selections;
  for (const { test } of held) next = selectionsWithout(next, selectionsHolding(next, test), test, '#4563');
  const { runs, names } = narrowedTestRuns({ suites, held, deferredNames: STEP_PARITY_DEFERRED_NAMES });
  return {
    selections: next,
    deferred: drift.staleOutputs.map((s) => ({ source: STEP_PARITY_SOURCE, output: s.output, mismatch: s.text })),
    deferredTests: held.flatMap(({ test, parsed }) => Object.keys(parsed).map((suiteId) => ({ suiteId, test, names: names.get(`${suiteId}\0${test}`) || null }))),
    narrowedRuns: runs,
    failure: stepParityFailure(drift),
  };
}

/** Tier 1's own step-parity verdict (#4563): the shell against rule 08, and rule 08 against its task definitions. */
function stepParityFailure({ shellVsRule, ruleVsEntries }) {
  const problems = [
    ...(shellVsRule ? [`the /work step list disagrees with rule 08: ${shellVsRule}`] : []),
    ...(ruleVsEntries ? [`rule 08's step headings and its task definitions disagree: ${ruleVsEntries}`] : []),
  ];
  return problems.length ? { check: 'step-parity', message: `Step parity in the worktree: ${problems.join('; ')}.` } : null;
}

/**
 * The deferredSuites entries for a step-parity test Tier 1 took out of a
 * member's selection (#4563), one per suite and test. A file whose other tests
 * Tier 1 still ran (#4577) names only the deferred ones, in `names`.
 *
 * @param {{deferred: Array<{source: string}>, deferredTests: Array<{suiteId: string, test: string, names?: string[]|null}>}} parity
 * @returns {Array<{suiteId: string, concurrency: string, reason: 'minimized-commands', test: string, names?: string[], sources: string[], note: string}>}
 */
function stepParityDeferrals({ deferred, deferredTests }) {
  const sources = [...new Set(deferred.map((d) => d.source))];
  const outputs = deferred.map((d) => d.output).join(', ');
  return deferredTests.map(({ suiteId, test, names }) => ({
    suiteId, concurrency: 'parallel', reason: 'minimized-commands', test, ...(names ? { names } : {}), sources,
    note: `${names ? `${test} (${suiteId}): only its tests matching ${names.map((n) => `"${n}"`).join(', ')} were` : `${test} (${suiteId}) was`} not run before merge: the member's command source ${sources.join(', ')} changed the /work step list, and its copies ${outputs}, which the parent regenerates at rule 08 Step 4d after merge-back and a member never touches, do not list it yet. Tier 1 compared the source's step list with rule 08's step headings, and those headings with the task definitions, itself.${names ? ' Its other tests ran here.' : ''} ${names ? 'They run' : 'It runs'} at the post-merge pass, where any mismatch left is a real failure.`,
  }));
}

// The test requiring a command's post-compaction `TaskList` line in its
// copies, deferred for a new command (#4759) and an edited one (#4761).
const RESUME_PARITY_TEST = 'tests/commands/post-compaction-tasklist-parity.test.js';
const RESUME_PARITY_NAMES = ['every source post-compaction TaskList call survives into Stage 1'];

/** Whether a post-compaction line names `TaskList`, as the resume-parity test reads it. */
function resumesWithTaskList(text) {
  return text.split(/\r?\n/).some((l) => /post-compaction/i.test(l) && l.includes('TaskList'));
}

// #4759: the tests comparing the command set with its generated copies, which
// a new command does not have yet. Of each file, only the tests named here are
// deferred, by a plain substring of the full name, as STEP_PARITY_DEFERRED_NAMES
// does; `needs` says whether a new command makes them need the missing copies
// (none: any new command does, by its missing Stage 1 copy). The command-help,
// review-extensions and manifest tests read the Stage 2 set, which a command
// Stage 2 excludes never joins; the doc-parity tests compare pages with that
// set; the extension registry is built from the Stage 1 copies of the
// extensible commands. The resume-parity test requires the Stage 1 copy of a
// top-level source whose post-compaction line names TaskList (#4760).
const NEW_COMMAND_DEFERRED = [
  { test: 'tests/commands/command-help-argument.test.js', names: ['the Stage 2 set is the deployed command set'], needs: (c) => c.stage2 },
  { test: 'tests/commands/review-extensions.test.js', names: ['deployed total is', 'the Stage 2 split agrees with the manifest'], needs: (c) => c.stage2 },
  { test: 'tests/commands/validate-manifest.test.js', names: ['this repository reconciles cleanly'], needs: (c) => c.stage2 },
  { test: 'tests/framework/commandssrc-migration.test.js', names: ['file sets match between', 'every CommandsSrc/ file has a matching'] },
  { test: 'tests/installers/docs-commands-parity.test.js', names: ['every doc has a deployed command behind it', 'the two sets are identical', 'removing the probe restores parity'], needs: (c) => c.stage2 && c.documented },
  { test: 'tests/commands/extensions-registry.test.js', names: ['all extensible commands from manifest are in registry', 'registry command count matches the extensible entries'], needs: (c) => c.extensible },
  { test: RESUME_PARITY_TEST, names: RESUME_PARITY_NAMES, needs: (c) => c.resumesTaskList },
];

/**
 * The command outputs Stage 2 is configured to skip: minimize-config.json
 * `excludedCommands`, as minimize-helper.js reads it. None where the config
 * cannot be read.
 */
function stage2ExcludedCommands(root) {
  try {
    const config = JSON.parse(require('fs').readFileSync(path.join(root, '.claude', 'scripts', 'framework', 'minimize-config.json'), 'utf8'));
    return Array.isArray(config && config.excludedCommands) ? config.excludedCommands : [];
  } catch (_e) {
    return [];
  }
}

/**
 * The member's new commands with no Stage 1 copy (#4759): each touched
 * `CommandsSrc/**.md` that is in the worktree, has no `.claude/commands/`
 * copy there and is absent at the member's merge base. None where commands are
 * not minimized, or where the merge-base reader is missing or throws. A path
 * with a `..` segment is never read. `stage2` is false for a command Stage 2
 * skips: listed in `excludedCommands`, or marked `<!-- FRAMEWORK-ONLY -->`
 * as a whole file in the head minimize-helper.js scans. `resumesTaskList` is
 * true for a top-level source with a post-compaction line naming `TaskList`,
 * as the resume-parity test reads it.
 *
 * @param {{root: string, touched: string[], readBaseFile?: (rel: string) => string|null}} input
 * @returns {Array<{source: string, output: string, stage2: boolean, documented: boolean, extensible: boolean, resumesTaskList: boolean}>}
 */
function newCommandsWithoutOutputs({ root, touched, readBaseFile }) {
  const fs = require('fs');
  if (typeof readBaseFile !== 'function' || !scopeDrift.hasCommandMinimizeChain(root)) return [];
  const excluded = stage2ExcludedCommands(root);
  return touched.map((p) => String(p).replace(/\\/g, '/')).filter((p) => isCommandSource(p) && !p.split('/').includes('..')).flatMap((source) => {
    const rel = source.slice('CommandsSrc/'.length);
    const output = `.claude/commands/${rel}`;
    const file = path.join(root, source);
    if (!fs.existsSync(file) || fs.existsSync(path.join(root, output))) return [];
    try {
      const atBase = readBaseFile(source);
      if (atBase !== null && atBase !== undefined) return [];
    } catch (_e) {
      return [];
    }
    const text = fs.readFileSync(file, 'utf8');
    // `<[!]--`, not `<!--`: Semgrep reads the latter here as an HTML comment,
    // and its strict scan fails on the parse error (#4762).
    return [{
      source, output,
      stage2: !excluded.includes(output) && !/<[!]--\s*FRAMEWORK-ONLY\s*-->/.test(text.slice(0, 4000)),
      documented: fs.existsSync(path.join(root, 'Docs', 'Commands', rel)),
      extensible: /^<!-- EXTENSIBLE -->/m.test(text),
      resumesTaskList: !rel.includes('/') && resumesWithTaskList(text),
    }];
  });
}

/**
 * `selections` without the lint suites'. Only test runs need a command's
 * generated copies: a lint suite's selection of the same file is left alone,
 * so a member's edit to it is still linted before merge.
 */
function testRunSelections(selections, suites) {
  const linters = new Set(suites.filter((s) => s.role === 'lint').map((s) => s.id));
  return Object.fromEntries(Object.entries(selections).filter(([id]) => !linters.has(id)));
}

/**
 * Takes each held file out of the test suites' selections and plans the run of
 * its other tests (narrowedTestRuns): only the tests in its `names` wait.
 *
 * @param {{selections: object, suites: object[], ref: string, why: string,
 *   held: Array<{test: string, names: string[], parsed: object}>}} input - `ref`
 *   and `why` are what selectionsWithout says of a suite left with no test
 * @returns {{selections: object, deferredTests: Array<{suiteId: string, test: string, names: string[]|null}>, narrowedRuns: object[]}}
 */
function postponeNamedTests({ selections, suites, held, ref, why }) {
  let next = selections;
  for (const { test } of held) next = selectionsWithout(next, selectionsHolding(testRunSelections(next, suites), test), test, ref, why);
  const { runs, names } = narrowedTestRuns({ suites, held, deferredNames: Object.fromEntries(held.map((h) => [h.test, h.names])) });
  return {
    selections: next,
    deferredTests: held.flatMap(({ test, parsed }) => Object.keys(parsed).map((suiteId) => ({ suiteId, test, names: names.get(`${suiteId}\0${test}`) || null }))),
    narrowedRuns: runs,
  };
}

/**
 * The deferredSuites entries for tests postponeNamedTests took out, one per
 * suite and file, each note giving `because` as the reason.
 *
 * @returns {Array<{suiteId: string, concurrency: string, reason: 'minimized-commands', test: string, names?: string[], sources: string[], note: string}>}
 */
function namedTestDeferrals({ deferredTests, sources, because }) {
  return deferredTests.map(({ suiteId, test, names }) => ({
    suiteId, concurrency: 'parallel', reason: 'minimized-commands', test, ...(names ? { names } : {}), sources,
    note: `${names ? `${test} (${suiteId}): only its tests matching ${names.map((n) => `"${n}"`).join(', ')} were` : `${test} (${suiteId}) was`} not run before merge: ${because}.${names ? ' Its other tests ran here. They run' : ' It runs'} at the post-merge pass, where a failure is a real failure.`,
  }));
}

/**
 * The command-set tests for a member's new command (#4759). Its Stage 1 and
 * Stage 2 copies are the parent's to generate at rule 08 Step 4d after
 * merge-back, so no fix cycle could make these tests pass before it. When one
 * of their files is selected and the member adds such a command, the named
 * tests wait for the post-merge pass and the file's other tests stay in Tier 1
 * as a run of their own (narrowedTestRuns). Tier 1 makes no check in their
 * place: the post-merge pass runs the whole files over the generated copies.
 *
 * @returns {{selections: object|undefined, deferred: object[]|null, deferredTests?: Array<{suiteId: string, test: string, names: string[]|null}>, narrowedRuns?: object[], failure: null}}
 */
function deferOwnNewCommand({ selections, touched, root, readBaseFile, suites = [] }) {
  const none = { selections, deferred: null, failure: null };
  if (!selections) return none;
  const testRuns = testRunSelections(selections, suites);
  const selected = NEW_COMMAND_DEFERRED.map((d) => ({ ...d, parsed: selectionsHolding(testRuns, d.test) }))
    .filter((d) => Object.keys(d.parsed).length > 0);
  if (selected.length === 0) return none;
  const added = newCommandsWithoutOutputs({ root, touched, readBaseFile });
  const held = selected.filter((d) => added.some(d.needs || (() => true)));
  if (held.length === 0) return none;

  return {
    ...postponeNamedTests({ selections, suites, held, ref: '#4759', why: 'its new-command tests wait for the post-merge pass' }),
    deferred: added.map(({ source, output }) => ({ source, output })),
    failure: null,
  };
}

/**
 * The deferredSuites entries for a command-set test Tier 1 postponed for a new
 * command (#4759), one per suite and file.
 *
 * @param {{deferred: Array<{source: string}>, deferredTests: Array<{suiteId: string, test: string, names?: string[]|null}>}} added
 * @returns {Array<{suiteId: string, concurrency: string, reason: 'minimized-commands', test: string, names?: string[], sources: string[], note: string}>}
 */
function newCommandDeferrals({ deferred, deferredTests }) {
  const sources = deferred.map((d) => d.source);
  return namedTestDeferrals({
    deferredTests, sources,
    because: `the member adds the command source(s) ${sources.join(', ')}, whose generated copies the parent writes at rule 08 Step 4d after merge-back, and a member never touches them`,
  });
}

/** runTier1's `newCommands.note`. */
function newCommandNote({ deferred, deferredTests }) {
  return `The command-set tests needing the outputs of the member's new command source(s) ${deferred.map((d) => d.source).join(', ')} are deferred to the post-merge pass: the parent generates ${deferred.map((d) => d.output).join(', ')}, and any Stage 2 copy, at rule 08 Step 4d after merge-back. Postponed in: ${[...new Set(deferredTests.map((d) => d.test))].join(', ')}.`;
}

/**
 * The copies that lost a `TaskList` resume line the member added to an existing
 * top-level command (#4761): each touched `CommandsSrc/*.md` whose
 * post-compaction line names `TaskList`, while the source at the member's merge
 * base had no such line, with its Stage 1 copy (missing counts) or a shipped
 * Stage 2 copy naming none. A source that is absent or unreadable at the merge
 * base is not reported: a new one is newCommandsWithoutOutputs', and a loss
 * that may predate the member is left to fail.
 *
 * @param {{root: string, touched: string[], readBaseFile?: (rel: string) => string|null}} input
 * @returns {Array<{source: string, output: string}>}
 */
function editedCommandsLosingResume({ root, touched, readBaseFile }) {
  const fs = require('fs');
  if (typeof readBaseFile !== 'function' || !scopeDrift.hasCommandMinimizeChain(root)) return [];
  return touched.map((p) => String(p).replace(/\\/g, '/')).filter((p) => /^CommandsSrc\/[^/]+\.md$/.test(p)).flatMap((source) => {
    const file = path.join(root, source);
    if (!fs.existsSync(file) || !resumesWithTaskList(fs.readFileSync(file, 'utf8'))) return [];
    try {
      const atBase = readBaseFile(source);
      if (typeof atBase !== 'string' || resumesWithTaskList(atBase)) return [];
    } catch (_e) {
      return [];
    }
    const name = source.slice('CommandsSrc/'.length);
    return [
      { output: `.claude/commands/${name}`, required: true },
      { output: `.min-mirror/Templates/commands/${name}`, required: false },
    ].filter(({ output, required }) => {
      try {
        return !resumesWithTaskList(fs.readFileSync(path.join(root, output), 'utf8'));
      } catch (e) {
        // A path that leads to no file is an absent copy. Any other error
        // leaves it unknown whether the copy names TaskList, so it is thrown
        // and Tier 1 fails rather than guessing (#4762).
        if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) throw e;
        return required;
      }
    }).map(({ output }) => ({ source, output }));
  });
}

/**
 * The resume-parity test for a member that adds a post-compaction `TaskList`
 * line to an existing command (#4761), as deferOwnNewCommand does for a new
 * one: the copies are the parent's to regenerate at rule 08 Step 4d, so only
 * the source-to-copy test waits for the post-merge pass, and the file's other
 * tests stay in Tier 1.
 *
 * @returns {{selections: object|undefined, deferred: object[]|null, deferredTests?: Array<{suiteId: string, test: string, names: string[]|null}>, narrowedRuns?: object[], failure: {check: string, message: string}|null}}
 *   `failure` when a source or copy could not be read; nothing is deferred then.
 */
function deferOwnEditedCommand({ selections, touched, root, readBaseFile, suites = [] }) {
  const none = { selections, deferred: null, failure: null };
  if (!selections) return none;
  const parsed = selectionsHolding(testRunSelections(selections, suites), RESUME_PARITY_TEST);
  if (Object.keys(parsed).length === 0) return none;
  let lost;
  try {
    lost = editedCommandsLosingResume({ root, touched, readBaseFile });
  } catch (e) {
    // Reported as a Tier 1 failure: `test-runner.js tier1` catches no throw (#4762).
    return { ...none, failure: { check: 'edited-commands', message: `The resume-line check of the edited command(s) could not read a file: ${e.message}` } };
  }
  if (lost.length === 0) return none;

  const held = [{ test: RESUME_PARITY_TEST, names: RESUME_PARITY_NAMES, parsed }];
  return {
    ...postponeNamedTests({ selections, suites, held, ref: '#4761', why: 'its source-to-copy test waits for the post-merge pass' }),
    deferred: lost,
    failure: null,
  };
}

/**
 * The deferredSuites entries for the resume-parity test Tier 1 postponed for an
 * edited command (#4761), one per suite.
 *
 * @param {{deferred: Array<{source: string}>, deferredTests: Array<{suiteId: string, test: string, names?: string[]|null}>}} edited
 * @returns {Array<{suiteId: string, concurrency: string, reason: 'minimized-commands', test: string, names?: string[], sources: string[], note: string}>}
 */
function editedCommandDeferrals({ deferred, deferredTests }) {
  const sources = [...new Set(deferred.map((d) => d.source))];
  return namedTestDeferrals({
    deferredTests, sources,
    because: `the member edits the command source(s) ${sources.join(', ')}, adding a post-compaction \`TaskList\` line that the generated copies do not carry yet; the parent regenerates them at rule 08 Step 4d after merge-back, and a member never touches them`,
  });
}

/** runTier1's `editedCommands.note`. */
function editedCommandNote({ deferred, deferredTests }) {
  return `The resume-parity test is deferred to the post-merge pass: the member edits the command source(s) ${[...new Set(deferred.map((d) => d.source))].join(', ')}, adding a post-compaction \`TaskList\` line that ${deferred.map((d) => d.output).join(', ')} do not carry yet, and the parent regenerates them at rule 08 Step 4d after merge-back. Postponed in: ${[...new Set(deferredTests.map((d) => d.test))].join(', ')}.`;
}

/** runTier1's `minimizeStaleness.note`. */
function stalenessNote({ deferred }) {
  return `Minimize-staleness for the member's own source(s) ${deferred.map((d) => d.source).join(', ')} is deferred to the post-merge pass: \`record\` refuses in a worktree (#3999), so the parent runs \`node .claude/scripts/framework/minimize-helper.js record\` on the tracker and commits the stamp. ${STALENESS_TEST} was taken out of the member's selection and did not run here: Tier 1 checked only its repo-state drift, history-cap and output-unverified verdicts itself, failing any not the member's own; the whole file runs at the post-merge pass.`;
}

/** runTier1's `minimizedCommands.note`. */
function commandValidationNote({ deferred }) {
  return `Step-heading validation for the member's own command source(s) ${[...new Set(deferred.map((d) => d.source))].join(', ')} is deferred to the post-merge pass: the parent regenerates their outputs at rule 08 Step 4d after merge-back, and a member never touches them. ${COMMAND_VALIDATION_TEST} was taken out of the member's selection and did not run here: Tier 1 made its repo-state Step-heading check itself, failing a mismatch on any command the member did not edit; the whole file runs at the post-merge pass.`;
}

/** runTier1's `stepParity.note`. */
function stepParityNote({ deferred, deferredTests }) {
  return `The /work step-list parity for the member's own ${STEP_PARITY_SOURCE} is deferred to the post-merge pass: its copies ${deferred.map((d) => d.output).join(', ')} are regenerated by the parent at rule 08 Step 4d after merge-back, and a member never touches them. ${deferredTests.map((d) => (d.names ? `${d.test} (only its tests matching ${d.names.map((n) => `"${n}"`).join(', ')})` : `${d.test} (whole file)`)).filter((t, i, all) => all.indexOf(t) === i).join(' and ')} did not run here: Tier 1 compared the source's step list with rule 08's step headings, and those headings with the task definitions against the gaps at the member's merge base, itself, and ran the other tests of a file it could narrow; they run at the post-merge pass.`;
}

/**
 * Tier 1's deferrals, in the order they apply, each over what the ones before
 * it left. `field` names the deferral's block in runTier1's result and its
 * failure message in `test-runner.js tier1`'s report. Both read this list
 * through applyTier1Deferrals, so a new deferral is added here alone (#4585).
 */
const TIER1_DEFERRALS = [
  { field: 'minimizeStaleness', apply: deferOwnStaleness, entries: stalenessDeferrals, note: stalenessNote },
  // #4319: the command-validation test.
  { field: 'minimizedCommands', apply: deferOwnCommandValidation, entries: commandValidationDeferrals, note: commandValidationNote },
  // #4563: the /work step-parity tests.
  { field: 'stepParity', apply: deferOwnStepParity, entries: stepParityDeferrals, note: stepParityNote },
  // #4759: the command-set tests a new command cannot pass before its copies exist.
  { field: 'newCommands', apply: deferOwnNewCommand, entries: newCommandDeferrals, note: newCommandNote },
  // #4761: the resume-parity test, for a resume line added to an existing command.
  { field: 'editedCommands', apply: deferOwnEditedCommand, entries: editedCommandDeferrals, note: editedCommandNote },
];

/**
 * Tier 1's deferral chain (TIER1_DEFERRALS), for runTier1 and test-runner.js
 * `tier1Report` alike.
 *
 * @param {{selections: object|undefined, touched: string[], root: string,
 *   suites?: object[], readBaseFile?: Function, staleMirrors?: Function,
 *   commandMismatches?: Function, stepListDrift?: Function}} input - `root` is
 *   the tree under test; the last three are the injectable probes
 * @returns {{selections: object|undefined, deferredSuites: object[],
 *   failures: Array<{check: string, message: string}>,
 *   failureMessages: Object<string, string>, narrowedRuns: object[],
 *   reports: Object<string, {deferred: object[], deferredTests: object[], note: string}>}}
 *   the selections left to run, each deferral's deferredSuites entries (with
 *   its note) and result block, and the checks it failed
 */
function applyTier1Deferrals({
  selections, touched, root, suites = [], readBaseFile,
  staleMirrors = defaultStaleMirrors,
  commandMismatches = defaultCommandMismatches,
  stepListDrift = defaultStepListDrift,
}) {
  const out = { selections, deferredSuites: [], failures: [], failureMessages: {}, narrowedRuns: [], reports: {} };
  const input = { touched, root, suites, readBaseFile, staleMirrors, commandMismatches, stepListDrift };
  for (const { field, apply, entries, note } of TIER1_DEFERRALS) {
    const result = apply({ ...input, selections: out.selections });
    out.selections = result.selections;
    if (result.failure) {
      out.failures.push(result.failure);
      out.failureMessages[field] = result.failure.message;
    }
    if (result.deferred) {
      out.deferredSuites.push(...entries(result));
      out.reports[field] = { deferred: result.deferred, deferredTests: result.deferredTests, note: note(result) };
    }
    if (result.narrowedRuns) out.narrowedRuns.push(...result.narrowedRuns);
  }
  return out;
}

/** A Tier 1 suite run's record, carrying the selection report when the run has one (#3880). */
function suiteRunRecord(run, fields) {
  return { ...fields, ...(run.selection ? { selection: run.selection.report } : {}) };
}

/**
 * A suite run's working directory under `base` (#4374). A suite `cwd` is
 * config-declared and reaches a spawn, so it is contained with runner-probe.js
 * containedCwd, the rule pre-push-tests.js applies: one that resolves outside
 * `base` is `{ cwd: null, refused }`, the refusal naming the escape, and the
 * caller records a failed run and spawns nothing. The run spawns at the
 * directory containedCwd validated — its path relative to `base`, joined back
 * with `join` to keep each caller's path form (Tier 1 joins POSIX-style onto
 * the worktree path) — so an absolute in-root cwd is that directory, never
 * nested under `base` (#4374 review).
 */
function suiteRunCwd(base, runCwd, join = path.join) {
  if (!runCwd || runCwd === '.') return { cwd: base, refused: null };
  const resolved = containedCwd(base, runCwd);
  if (resolved === null) {
    return { cwd: null, refused: `suite cwd ${JSON.stringify(runCwd)} resolves outside ${base}` };
  }
  const rel = path.relative(path.resolve(base), resolved).split(path.sep).join('/');
  return { cwd: rel ? join(base, rel) : base, refused: null };
}

/**
 * The bounds on a failed run's excerpt (#4095): a large suite's output never
 * bloats the Tier 1 document or the report that quotes it.
 */
const EXCERPT_MAX_LINES = 20;
const EXCERPT_MAX_CHARS = 2000;
const EXCERPT_MAX_LINE_CHARS = 200;
// The failing-test lines of the runners the gate captures, matched against
// recorded piped output (#4095 review): Jest's per-file `FAIL <path>`;
// node --test's spec reporter — its default when stdout is piped, as the gate
// pipes it — `test at <path>:<line>:<col>` and `✖ <name> (<n>ms)`; and its
// TAP reporter's `not ok N - <name>`. The spec reporter's `✖ failing tests:`
// heading is not a test.
const FAILING_TEST_LINE = /^(?:FAIL\s+\S|test at \S|✖ (?!failing tests:)\S|not ok \d+\b)/;
// node --test's spec reporter repeats each failing test under this heading.
const SPEC_FAILING_HEADING = /^✖ failing tests:\s*$/;
const SPEC_DURATION = / \([\d.]+ms\)$/;
const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;

/** A run's output as non-blank lines, ANSI escapes stripped: `stdout` and `stderr`, or the combined `output`. */
function outputLines(result = {}) {
  const text = result.stdout !== undefined || result.stderr !== undefined
    ? `${result.stdout || ''}\n${result.stderr || ''}`
    : String(result.output || '');
  return text.replace(ANSI_ESCAPE, '').split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
}

// #4094: the runners whose piped output the attribution reads, each checked
// against recorded output (#4095's fixtures): Jest's per-file `FAIL <path>`
// counted by its `Test Suites: N failed` summary, and node --test's spec
// reporter — `test at <path>:<line>:<col>` under `✖ failing tests:`, counted
// by `ℹ fail N`. Any other runner's output is never attributed.
const JEST_FAILED_FILES = /^Test Suites:\s+(\d+) failed\b/;
const JEST_FAIL_LINE = /^FAIL\s+\S/;
const NODE_SPEC_FAIL = /^ℹ fail (\d+)$/;
const NODE_SPEC_CANCELLED = /^ℹ cancelled (\d+)$/;
const NODE_SPEC_LOCATION = /^test at \S/;
// A cause a runner reports beside its failing tests that names no test file:
// a coverage threshold miss (Jest, node --test) or an obsolete snapshot (Jest --ci).
const UNLOCATED_CAUSE = /coverage threshold|does not meet (?:the )?(?:global )?threshold|\bobsolete\b/i;
// A `.tmp-wt-*` directory as a path segment, either separator.
const WORKTREE_SEGMENT = /(?:^|[\s\\/'"(])(\.tmp-wt-[^\s\\/'"():]+)[\\/]/;

/** The `.tmp-wt-*` directories live under `root` now (#4094); [] when it cannot be read. */
function liveWorktreeDirs(root, fs = require('fs')) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('.tmp-wt-'))
      .map((e) => e.name)
      .sort();
  } catch (_e) {
    return [];
  }
}

/**
 * The failures a recognized runner's summary counts, and the located lines
 * that name them (#4094). Exactly one summary, Jest's or node --test spec's,
 * must be present; otherwise null.
 *
 * @param {string[]} lines - trimmed output lines
 * @returns {{count: number, located: string[]}|null}
 */
function countedFailures(lines) {
  const jest = lines.map((l) => l.match(JEST_FAILED_FILES)).filter(Boolean);
  const node = lines.map((l) => l.match(NODE_SPEC_FAIL)).filter(Boolean);
  if (jest.length + node.length !== 1) return null;
  if (jest.length) return { count: Number(jest[0][1]), located: [...new Set(lines.filter((l) => JEST_FAIL_LINE.test(l)))] };
  // A cancelled test (a file's timeout, a crashed worker) names no failing test.
  if (lines.some((l) => { const m = l.match(NODE_SPEC_CANCELLED); return m && Number(m[1]) > 0; })) return null;
  const heading = lines.findIndex((l) => SPEC_FAILING_HEADING.test(l));
  if (heading < 0) return null;
  return { count: Number(node[0][1]), located: lines.slice(heading + 1).filter((l) => NODE_SPEC_LOCATION.test(l)) };
}

/**
 * Whether a failed root-launched run failed only in live member worktrees
 * (#4094). Under the rolling schedule the parent runs the project's suites at
 * the tracker root while a sibling's `.tmp-wt-*` worktree is live, and a
 * runner that does not exclude it collects that worktree's tests.
 *
 * The run is attributed only when its failures are wholly accounted for: a
 * test-failure exit (1); one recognized runner summary (countedFailures) whose
 * failure count equals its located failing-test lines, every one under a
 * directory in `live`; and no cause that names no test file (UNLOCATED_CAUSE).
 * The failures are then grouped per worktree, each named for the member
 * `members` (the run ledger's `{issue, worktreePath}`) records there, else
 * `issue: null`. Anything else — another exit, an unrecognized runner, a
 * count the lines do not reach, a line outside every live worktree — is null:
 * the failure is the tracker's.
 *
 * @param {object} result - runSuite's result: exitCode, and stdout/stderr or output
 * @param {{live?: string[], members?: Array<{issue: number, worktreePath: string}>}} input
 * @returns {Array<{worktree: string, issue: number|null, tests: string[]}>|null}
 */
function worktreeAttribution(result = {}, { live = [], members = [] } = {}) {
  if (!live.length || result.exitCode !== 1) return null;
  const lines = outputLines(result).map((l) => l.trim());
  if (lines.some((l) => UNLOCATED_CAUSE.test(l))) return null;
  const counted = countedFailures(lines);
  if (!counted || counted.count === 0 || counted.located.length !== counted.count) return null;
  const byDir = new Map();
  for (const line of counted.located) {
    const seg = line.match(WORKTREE_SEGMENT);
    if (!seg || !live.includes(seg[1])) return null;
    if (!byDir.has(seg[1])) byDir.set(seg[1], []);
    byDir.get(seg[1]).push(line);
  }
  const memberOf = (dir) => {
    const hit = members.find((x) => x && typeof x.worktreePath === 'string' && path.basename(x.worktreePath.replace(/\\/g, '/')) === dir);
    return hit && Number.isInteger(hit.issue) ? hit.issue : null;
  };
  return [...byDir].map(([worktree, tests]) => ({ worktree, issue: memberOf(worktree), tests }));
}

/**
 * The run ledger's members (#4094), `{issue, worktreePath}` each, for
 * worktreeAttribution(). A missing ledger is no members; an unreadable one, or
 * a path escaping the root, is reported as `error`, and no member is named.
 */
function ledgerWorktreeMembers(root, ledgerPath) {
  let resolved;
  try {
    resolved = require('./input-validation.js').safePath(root, ledgerPath);
  } catch (_e) {
    return { members: [], error: `run ledger ${ledgerPath} escapes the project root, so it was not read` };
  }
  try {
    const ledger = JSON.parse(require('fs').readFileSync(resolved, 'utf8'));
    const members = ledger && Array.isArray(ledger.members) ? ledger.members : [];
    return { members: members.filter((m) => m && Number.isInteger(m.issue) && typeof m.worktreePath === 'string'), error: null };
  } catch (e) {
    if (e.code === 'ENOENT') return { members: [], error: null };
    return { members: [], error: `cannot read run ledger ${ledgerPath}: ${e.message}` };
  }
}

/** The report lines for worktree-located failures (#4094): each member's, never the tracker's. */
function worktreeFailureLines(worktreeFailures = []) {
  if (!worktreeFailures.length) return [];
  return [
    'Suite failure(s) located under a live member worktree — that member\'s, not the tracker\'s; its own gate runs its tests in its worktree (#4094):',
    ...worktreeFailures.map((w) => `  - ${w.issue === null ? 'a worktree no run ledger names' : `#${w.issue}`} (${w.worktree}): ${w.suiteIds && w.suiteIds.length ? w.suiteIds.join('+') : 'the sweep'} — ${w.tests.join('; ')}`),
  ];
}

/**
 * `trimmed` without the `FAIL` lines of nested Jest runs (#4213): a test that
 * spawns Jest with inherited stderr (test-on-change.test.js's failing
 * fixture) puts the child's `FAIL <path>` and its own `Test Suites:` summary
 * in the parent's output. Every `Test Suites:` summary but the last is a
 * nested run's, and it claims the `FAIL` lines since the previous summary
 * only when there are no more of them than its own `N failed` count. When
 * there are more, a parent `FAIL` line shares the window (printed before
 * the nested block, or interleaved into it by a parallel worker) and nothing
 * in the output tells the two apart, so none is dropped: the excerpt may name
 * the fixture beside the real failure, never instead of it. With one summary,
 * or none (another runner), `trimmed` is returned unchanged.
 */
function withoutNestedJestFails(trimmed) {
  const summaries = trimmed.reduce((acc, l, i) => (/^Test Suites:/.test(l) ? [...acc, i] : acc), []);
  if (summaries.length < 2) return trimmed;
  const dropped = new Set();
  let from = 0;
  for (const at of summaries.slice(0, -1)) {
    const failed = Number((trimmed[at].match(JEST_FAILED_FILES) || [])[1] || 0);
    const fails = [];
    for (let i = from; i < at; i++) if (JEST_FAIL_LINE.test(trimmed[i])) fails.push(i);
    if (fails.length <= failed) fails.forEach((i) => dropped.add(i));
    from = at + 1;
  }
  return trimmed.map((l, i) => (dropped.has(i) ? '' : l));
}

/**
 * A bounded excerpt of a failed run's output (#4095): the failing test lines
 * the runner reported, de-duplicated, else the tail of its output. At most
 * EXCERPT_MAX_LINES lines of EXCERPT_MAX_LINE_CHARS each and EXCERPT_MAX_CHARS
 * in all; '' when the run left no output. `result` is runSuite's — `stdout`
 * and `stderr`, or the combined `output` tail.
 *
 * A cut excerpt says how much it left out (#4403), on a marker line outside
 * both caps: `… (+N more failing tests not shown)` after failing tests, or
 * `… (N earlier output lines not shown)` before a tail, which keeps the last
 * lines of the output under both caps.
 */
function failureExcerpt(result = {}) {
  const lines = outputLines(result);
  // Under the spec reporter's heading each failing test is named once, with
  // its location: when the heading is present, its spec lines are read from
  // there alone, and other runners' lines from anywhere.
  const trimmed = withoutNestedJestFails(lines.map((l) => l.trim()));
  const heading = trimmed.findIndex((l) => SPEC_FAILING_HEADING.test(l));
  const isSpec = (l) => /^(?:✖ |test at )/.test(l);
  const failing = [...new Set(trimmed
    .filter((l, i) => FAILING_TEST_LINE.test(l) && (heading < 0 || i > heading || !isSpec(l)))
    .map((l) => l.replace(SPEC_DURATION, '')))];
  const clip = (l) => (l.length > EXCERPT_MAX_LINE_CHARS ? `${l.slice(0, EXCERPT_MAX_LINE_CHARS - 1)}…` : l);
  // Failing tests read from the top; an output tail from the bottom, so the
  // caps drop the tail's earliest lines, never its last.
  const tail = failing.length === 0;
  const source = tail ? lines : failing;
  const kept = [];
  let size = 0;
  for (let i = 0; i < source.length && kept.length < EXCERPT_MAX_LINES; i += 1) {
    const l = clip(source[tail ? source.length - 1 - i : i]);
    if (size + l.length + (kept.length ? 1 : 0) > EXCERPT_MAX_CHARS) break;
    size += l.length + (kept.length ? 1 : 0);
    kept.push(l);
  }
  const cut = source.length - kept.length;
  if (tail) {
    kept.reverse();
    if (cut > 0) kept.unshift(`… (${cut} earlier output lines not shown)`);
  } else if (cut > 0) {
    kept.push(`… (+${cut} more failing tests not shown)`);
  }
  return kept.join('\n');
}

/**
 * What a run's record says about its result (#4095): the classifyRunResult()
 * verdict, and for a failed run the bounded excerpt of why.
 */
function runResultFields(result, command) {
  const { verdict } = classifyRunResult({
    phase: 'full', exitCode: result.exitCode, spawnError: result.spawnError || undefined, command,
    output: result.output !== undefined ? result.output : `${result.stdout || ''}${result.stderr || ''}`,
  });
  if (result.exitCode === 0) return { verdict };
  const excerpt = failureExcerpt(result);
  return { verdict, ...(excerpt ? { excerpt } : {}) };
}

/** A failed run's verdict and excerpt as the suites failure message renders them (#4095). */
function excerptSuffix(r) {
  if (!r.verdict) return '';
  return ` — ${r.verdict}${r.excerpt ? `: ${r.excerpt.split('\n').join('; ')}` : ''}`;
}

/**
 * The member worktree's refusal log (#4090), read through gh.js: the refusals
 * are returned and the implementer mark is cleared, so the gate's own suite
 * runs, a re-run and later parent scripts in the worktree are not treated as
 * the implementer's. The log itself stays until the merge comment naming the
 * refusals posts (#4110, defaultClearRefusals), so a Tier 1 re-run before
 * then still reports them. Never throws: an unreadable log, or no gh.js,
 * reads as no refusals.
 */
function defaultReadRefusals(worktreePath) {
  try {
    return require('./gh.js').consumeImplementerRun(worktreePath);
  } catch (_) {
    return [];
  }
}

/**
 * Clear the member worktree's refusal log once the merge comment reporting it
 * has posted (#4110), so a later Tier 1 run never reports it twice. Returns
 * whether no log remains. Never throws: no worktree has nothing to clear; no
 * gh.js, or a log that cannot be removed, returns false.
 */
function defaultClearRefusals(worktreePath) {
  if (!worktreePath) return true;
  try {
    return require('./gh.js').clearGhRefusals(worktreePath);
  } catch (_) {
    return false;
  }
}

/**
 * The derived command outputs a member's range wrote, judged commit by commit
 * (#4008) and de-duplicated in first-seen order.
 */
function memberDerivedOutputs(git, range) {
  const raw = git(['log', '--name-status', '--pretty=format:%x1e%s%x1f', range]);
  const seen = new Set();
  for (const c of scopeDrift.parseCommitLog(raw)) {
    for (const p of scopeDrift.derivedOutputPaths(c.touched)) seen.add(p);
  }
  return [...seen];
}

/** Spawn errors that say the machine, not the command, failed (#4117); ENOENT — a missing runner — is not one. */
const ENV_SPAWN_ERRORS = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'ENOSPC']);
/** Signals and exit codes of a crashed runtime (#4117): abort, OOM kill, segfault, and their Windows NTSTATUS forms. */
const CRASH_SIGNALS = new Set(['SIGKILL', 'SIGSEGV', 'SIGABRT', 'SIGBUS']);
const CRASH_EXIT_CODES = new Set([134, 137, 139, 3221225477, 3221225725, 3221226505]);
const EXHAUSTION_PATTERN = /JavaScript heap out of memory|Allocation failed|Cannot allocate memory|\b(?:ENOMEM|EMFILE|ENFILE|EAGAIN|ENOSPC)\b/;
/**
 * A runner's own report of failing tests: the run reached the code. Three
 * formats, each with a non-zero count — Jest's `Tests: N failed` summary,
 * node --test's TAP `# fail N`, and node --test's default spec reporter
 * `ℹ fail N` (#4128, NODE_SPEC_FAIL, shared with countedFailures). All three
 * match the recorded runner output in merge-back-gate-tier1.test.js
 * (RECORDED_JEST, RECORDED_NODE_TAP, RECORDED_NODE_SPEC). Read over
 * outputLines, so ANSI color and the CLI's output tail never hide the line.
 */
const JEST_TESTS_FAILED = /^Tests:\s+\d+ failed/;
const TAP_FAIL = /^# fail (\d+)$/;
function reportsFailingTests(result) {
  return outputLines(result).some((l) => {
    if (JEST_TESTS_FAILED.test(l)) return true;
    const m = l.match(TAP_FAIL) || l.match(NODE_SPEC_FAIL);
    return Boolean(m) && Number(m[1]) > 0;
  });
}

/**
 * Whether a failed suite run failed for an environmental reason (#4117): a
 * spawn error, a runtime crash, or resource exhaustion — not a finding in the
 * member's code. Returns the reason, or null for an ordinary failure (and for
 * a missing runner, which retrying cannot fix). `result` is runSuite's:
 * `{exitCode, signal?, spawnError?, output?}`.
 */
function classifyEnvironmentalFailure(result = {}) {
  if (!result || result.exitCode === 0) return null;
  if (result.spawnError && ENV_SPAWN_ERRORS.has(result.spawnError)) return `spawn error ${result.spawnError}`;
  const output = String(result.output || '');
  const m = output.match(EXHAUSTION_PATTERN);
  const crash = result.signal && CRASH_SIGNALS.has(result.signal) ? result.signal
    : CRASH_EXIT_CODES.has(result.exitCode) ? `exit ${result.exitCode}` : null;
  // A crashed runtime is environmental; its exhaustion message, when it left one, is the more useful reason.
  if (crash) return m ? `resource exhaustion (${m[0]})` : `runtime crash (${crash})`;
  // A run that reports failing tests failed on the code, whatever its output
  // quotes — a test about EMFILE handling names EMFILE (#4117 review). The
  // whole stdout and stderr are read when present (outputLines): the spec
  // reporter's `ℹ fail N` precedes its failing-test detail, so a long detail
  // pushes it out of cliRunSuite's `output` tail (#4128 review).
  if (reportsFailingTests(result)) return null;
  return m ? `resource exhaustion (${m[0]})` : null;
}

/** The pause before an environmental retry (#4117): the condition — memory, handles — clears as sibling runs finish. */
const ENV_SETTLE_MS = 5000;
function settleEnvironment() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ENV_SETTLE_MS);
}

/**
 * The implementer's tier1 run record for a tree (#4158), written by
 * test-runner.js tier1 at the parent's project root: the parsed record, null
 * when none exists, or a throw when one exists and cannot be read.
 */
function defaultReadRunRecord(root, tree) {
  const fs = require('fs');
  const file = path.join(root, require('./test-runner.js').tier1RecordFile(tree));
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  const rec = JSON.parse(text);
  // A file that parses to null exists but is malformed (#4161): null is the
  // reader's "no record" answer, so it must not be returned for one that exists.
  if (rec === null) throw new Error('the record file holds the JSON literal null');
  return rec;
}

/**
 * Whether the member's Tier 1 may reuse the implementer's tier1 run (#4158)
 * instead of running the suites again. Only when the worktree is clean, the
 * record was made over the member branch's tree, every recorded run passed,
 * and its runs are exactly the ones this Tier 1 would run — the same suite ids
 * and commands, and so the same files. Anything else re-runs, and says why.
 * The other Tier 1 checks are not decided here: they always run.
 *
 * @param {{readRunRecord: Function, tree: string|null, planned: Array<{suiteIds?: string[], suiteId?: string, command: string}>, uncommitted: string[]}} input
 * @returns {{reused: boolean, reason: string, message: string, tree: string|null, suites?: string[]}}
 */
function decideMemberSuiteReuse({ readRunRecord, tree, planned = [], uncommitted = [] }) {
  const no = (reason, message) => ({ reused: false, reason, tree, message: `Suites re-run in the worktree: ${message}.` });
  if (uncommitted.length > 0) return no('uncommitted', 'the worktree has uncommitted changes, so no recorded run covers what is there');
  if (!tree) return no('tree-unreadable', "git could not read the member branch's tree");
  let rec;
  try {
    rec = readRunRecord(tree);
  } catch (e) {
    return no('malformed', `the implementer's run record for tree ${tree} could not be read (${String(e && e.message ? e.message : e).split('\n')[0]})`);
  }
  if (rec === null || rec === undefined) return no('no-record', `no implementer run record exists for tree ${tree}`);
  const runOk = (r) => r && Array.isArray(r.suiteIds) && r.suiteIds.every((id) => typeof id === 'string') && typeof r.command === 'string' && (r.exitCode === null || Number.isInteger(r.exitCode));
  if (typeof rec !== 'object' || rec.version !== 1 || typeof rec.tree !== 'string' || !Array.isArray(rec.runs) || !rec.runs.every(runOk)) {
    return no('malformed', `the implementer's run record for tree ${tree} is not a version-1 record of runs`);
  }
  if (rec.tree !== tree) return no('tree-differs', `the record names tree ${rec.tree}, the member branch's tree is ${tree}`);
  const failed = rec.runs.filter((r) => r.exitCode !== 0);
  if (failed.length > 0) return no('run-failed', `the recorded run of ${failed.map((r) => r.suiteIds.join('+')).join(', ')} did not pass`);
  const key = (r) => JSON.stringify([r.suiteIds || [r.suiteId], r.command]);
  const want = planned.map(key).sort();
  const have = rec.runs.map(key).sort();
  if (want.length !== have.length || want.some((k, i) => k !== have[i])) {
    return no('commands-differ', `the recorded runs (${rec.runs.map((r) => r.command).join('; ') || 'none'}) are not the ones this Tier 1 runs (${planned.map((r) => r.command).join('; ') || 'none'})`);
  }
  const suites = [...new Set(planned.flatMap((r) => r.suiteIds || [r.suiteId]))];
  return {
    // The record sits in the writable root and carries no signature: trusted,
    // never verified (#4158 review). Said so at the point of use; the
    // post-merge pass re-runs every reused suite (reusableRun skips them).
    reused: true, reason: 'tree-matches', tree, suites, trusted: 'record', verified: false,
    message: `Suites reused from the implementer's tier1 run: the member branch's tree ${tree} is the tree it tested, with the same runs (${suites.join(', ') || 'none'}), every one passing. The record is trusted, not verified — the post-merge pass re-runs these suites on the tracker.`,
  };
}

/**
 * Tier 1 — mechanical checks over one member's branch.
 *
 * @param {{issue: number, body: string, trackerTip: string, branch: string,
 *   worktreePath: string, git: (args: string[], opts?: {cwd?: string}) => string,
 *   suites?: object[], runSuite?: (run: {command: string, cwd: string, suiteIds: string[], files: string[], mode: string}) => {exitCode: number},
 *   runSelector?: Function, protectedPaths?: Array<{pattern: string}>, registrarExemption?: object}} input
 *   `suites` is `resolveSuites().suites`; `protectedPaths` defaults to the
 *   drift gate's own metadata. `runSelector` runs a suite's selector in the
 *   worktree (#3880, selectorSelections); absent, no selector runs. `root`
 *   is the main checkout, where the hub-linked layout is read (#4088).
 * @returns {{tier: 1, ok: boolean, failures: Array<{check: string, message: string}>,
 *   hubLinked: Array<{path: string, linkedDir: string}>,
 *   commits: Array<{sha: string, attributed: boolean}>, uncommitted: string[],
 *   scope: object, filesChanged: string, acceptanceCriteria: object, suiteRuns: object[],
 *   deferredSuites: Array<{suiteId: string, concurrency: string, reason: 'exclusive'|'cannot-narrow'|'minimize-staleness'|'minimized-commands', cause?: 'selected-none', test?: string, names?: string[], sources?: string[], note: string}>}}
 */
function runTier1({
  issue, body, trackerTip, branch, worktreePath, git,
  suites = [], runSuite, runSelector, protectedPaths, registrarExemption,
  staleMirrors, commandMismatches, stepListDrift,
  scopeExpansion = [],
  readRefusals = defaultReadRefusals,
  root = process.cwd(),
  // After `root`: the command chain is detected there, not in process.cwd().
  derivedOutputCheck = scopeDrift.hasCommandMinimizeChain(root),
  settle = settleEnvironment,
  readRunRecord = (tree) => defaultReadRunRecord(root, tree),
}) {
  const mergeBase = memberBase({ git, trackerTip, branch });
  const range = `${mergeBase}..${branch}`;
  const failures = [];
  // #4090: GitHub mutations the implementer guard refused in this member's
  // run, read before any suite runs here: the mark is cleared, so the gate's
  // own runs are neither refused nor counted. Reported in the merge comment,
  // never a failure: the guard held. The log stays until that comment posts
  // (#4110), so a re-run after a halt or a resume still reports them.
  const ghRefusals = readRefusals(worktreePath);

  const ref = refPattern(issue);
  const commits = parseCommits(git(['log', '--format=%H%x1f%B%x1e', range]))
    .map((c) => ({ sha: c.sha, attributed: ref.test(c.message) }));
  const unattributed = commits.filter((c) => !c.attributed).map((c) => c.sha);
  if (commits.length === 0) {
    failures.push({ check: 'attribution', message: `No commits in ${range} — nothing attributable to #${issue} to merge.` });
  } else if (unattributed.length > 0) {
    failures.push({ check: 'attribution', message: `Commit(s) without Refs #${issue}: ${unattributed.join(', ')}.` });
  }

  const uncommitted = parsePorcelain(git(['status', '--porcelain'], { cwd: worktreePath })).filter((p) => !isHostWritten(p));
  if (uncommitted.length > 0) {
    failures.push({ check: 'uncommitted', message: `Uncommitted work in ${worktreePath}: ${uncommitted.join(', ')}.` });
  }

  const nameStatus = git(['log', '--name-status', '--pretty=format:', range]);
  const scope = scopeDrift.run({
    issue,
    body,
    gitLog: nameStatus,
    protectedPaths: protectedPaths || scopeDrift.loadProtectedPaths(),
    registrarExemption: registrarExemption === undefined ? scopeDrift.loadRegistrarExemption() : registrarExemption,
  });
  if (!scope.ok) {
    failures.push({ check: 'scope-drift', message: `Scope-drift halt: ${scope.violations.map((v) => v.path || v.file || JSON.stringify(v)).join(', ')}.` });
  }
  // #4021: a path the fix cycle was sent into (the fix record's
  // expandedScope) is accepted for that cycle: it leaves the advisory
  // out-of-scope list for `scope.expanded`. Only outside-declared-scope
  // violations move — an always-protected path is never expanded into.
  const expansion = new Set((Array.isArray(scopeExpansion) ? scopeExpansion : []).map((p) => String(p).replace(/\\/g, '/')));
  const isExpanded = (v) => v.reason === 'outside-declared-scope' && expansion.has(String(v.path || v.file || '').replace(/\\/g, '/'));
  const expandedPaths = [...new Set(scope.violations.filter(isExpanded).map((v) => String(v.path || v.file).replace(/\\/g, '/')))];
  const scopeViolations = scope.violations.filter((v) => !isExpanded(v));

  // #4088: in a Praxis Hub Manager project a hub-linked path is a link into
  // the hub every project on the machine shares. The worktree may hold it as
  // a plain directory, so the commit succeeds there and the merge then writes
  // through the main checkout's link. The copied agent definitions are in the
  // set too (#4633). Refused here, before any merge; the
  // layout and the set are read in the main checkout (`root`), from
  // deployment data (worktree-links.js hubLinkedPaths). Self-hosted: empty.
  // `literal` (#4256): these are files the commits touched, never globs, so a
  // file name holding `[` or `{` is compared as the path it is.
  const worktreeLinks = require('./worktree-links.js');
  const hubLinked = worktreeLinks.hubLinkedPaths({ root, paths: scope.touched, literal: true }).hits;
  if (hubLinked.length > 0) {
    failures.push({
      check: 'hub-linked-path',
      message: `Hub-linked path(s) changed by the member: ${hubLinked.map((h) => `${h.path} (under ${h.linkedDir})`).join(', ')}. ${worktreeLinks.refusalReason({ root, hits: hubLinked })} Nothing is merged: revert them on the branch and file the change upstream (a companion filing, /bug --target or /enhancement --target).`,
    });
  }

  // #3998: a member never writes a derived command output. Stage 1, Stage 2
  // and the minimize record come from rule 08 Step 4d in the parent; a hand
  // edit stamped with `minimize-helper.js record` reads as fresh, so the
  // regeneration never runs. The declared scope does not license these paths
  // — it names them so the parent's regeneration commit passes.
  // Only where commands are minimized — a user project's .claude/commands are
  // hand-written, and so are those of a project that minimizes only skills
  // (#4327) (derivedOutputCheck, default hasCommandMinimizeChain(root)).
  // Per commit (#4008), as Step 4c's derivedOutputViolations reads them: over
  // the whole range, a CommandsSrc/ edit in one commit made a sanctioned
  // non-command hand carry's minimize-records.json write in another read as
  // derived. No Step 4d exception here — a member never regenerates.
  const derivedOutputs = derivedOutputCheck ? memberDerivedOutputs(git, range) : [];
  if (derivedOutputs.length > 0) {
    failures.push({
      check: 'derived-outputs',
      message: `Derived command output(s) changed by the member: ${derivedOutputs.join(', ')}. These are regenerated by the parent at rule 08 Step 4d (\`/fw-minimize-files CommandsSrc/<file>.md\` or \`carry-frontmatter\`), never edited or \`record\`-stamped by an implementer — revert them on the branch and change only the source.`,
    });
  }

  const filesChanged = logChangedFiles.run(issue, () => nameStatus);

  const acs = extractAcceptanceCriteria(body || '').items;
  const acceptanceCriteria = {
    total: acs.length,
    unchecked: acs.filter((i) => !i.checked).length,
    items: acs.map((i) => i.text),
  };

  // In a worktree only parallel suites run; exclusive ones are deferred to the
  // parent's run on the tracker (rule 08). The runner gets the member's files
  // with the command (#3158): narrowing is the runner's, in the project's own
  // terms — this module still composes no command.
  // A run that narrowed nothing is the whole suite, which may read root state
  // a worktree lacks (gitignored node_modules, imported skills) and fail
  // whatever the member changed (#3159). It is deferred to the parent's
  // deferred-suites run on the tracker, never dropped.
  // Each deferred entry says in words that it never ran before the merge
  // (#3730): `reason` alone read as a classification, and a suite that
  // declares no narrowed command — a linter, until this repo declared one —
  // left no tier checking it before merge-back. A suite opts in by declaring
  // `scoped.mode: path` with a `{files}` command.
  // #3880: the selector reaches tests the member's files do not match.
  const suiteRuns = [];
  // The baseline for the step-parity deferral's task-definition gaps (#4563)
  // is the member's merge base (a file there, or null), never the main
  // checkout concurrent merges move.
  const readBaseFile = (rel) => {
    try {
      const out = git(['show', `${mergeBase}:${rel}`]);
      return String(out && out.stdout !== undefined ? out.stdout : out);
    } catch (_e) {
      return null;
    }
  };
  const deferrals = applyTier1Deferrals({
    selections: selectorSelections({ suites, changedFiles: scope.touched, root: worktreePath, runSelector }),
    touched: scope.touched, root: worktreePath, suites, readBaseFile, staleMirrors, commandMismatches, stepListDrift,
  });
  failures.push(...deferrals.failures);
  const { selections } = deferrals;
  // #4034: a path the member deleted stays in scope.touched, but handed to a
  // {files} command it fails the run on the path itself (eslint exits 2).
  const deleted = deletedInLog(nameStatus);
  const exists = (f) => !deleted.has(f);
  const scoped = scopedInvocations({ suites, changedFiles: scope.touched, inWorktree: true, selections, selectionTier: 'sweep', exists });
  // #4577: the tests of a deferred file that stay in Tier 1, a run of their own each.
  scoped.runs.push(...deferrals.narrowedRuns);
  const deferredSuites = (scoped.deferred || []).map((d) => ({ ...d, reason: 'exclusive', note: deferredNote(d.suiteId, 'exclusive') }));
  for (const run of scoped.runs.filter((r) => !r.narrowed)) {
    for (const suiteId of run.suiteIds || [run.suiteId]) {
      deferredSuites.push({ suiteId, concurrency: 'parallel', reason: 'cannot-narrow', note: deferredNote(suiteId, 'cannot-narrow') });
    }
  }
  // #3889: a selector that chose nothing over files the suite matches is not a check.
  deferredSuites.push(...selectedNoneDeferrals({ suites, changedFiles: scope.touched, selectedNone: scoped.selectedNone, exists }));
  // #4000: a test a deferral took out of the selection is a deferred check, so
  // it is named where every other deferral is — and a suite listed here is
  // never reused at the post-merge pass (reusableRun), which runs it after the
  // regeneration. Its reason is its own: the tracker's deferred-suites run
  // consumes cannot-narrow only, and the post-merge sweep selects these tests.
  deferredSuites.push(...deferrals.deferredSuites);
  // #4158: the implementer already ran these suites over this tree.
  const testedTree = treeOf(git, branch);
  const suiteReuse = decideMemberSuiteReuse({ readRunRecord, tree: testedTree, planned: scoped.runs.filter((r) => r.narrowed), uncommitted });
  for (const run of scoped.runs.filter((r) => r.narrowed)) {
    const { cwd, refused } = suiteRunCwd(worktreePath, run.cwd, path.posix.join);
    const suiteIds = run.suiteIds || [run.suiteId];
    const files = [...(run.files || [])];
    if (refused) {
      // #4374: refused, never run — and a refused suite is not a pass.
      suiteRuns.push(suiteRunRecord(run, { suiteIds, command: run.command, cwd, files, exitCode: null, ok: false, verdict: refused }));
      continue;
    }
    if (suiteReuse.reused) {
      suiteRuns.push(suiteRunRecord(run, { suiteIds, command: run.command, cwd, files, exitCode: 0, ok: true, reused: { from: 'implementer', tree: testedTree } }));
      continue;
    }
    const invoke = () => (runSuite ? runSuite({ command: run.command, cwd, suiteIds, files, mode: run.mode }) : { exitCode: null });
    let result = invoke();
    // #4117: an environmental failure — a spawn error, a runtime crash,
    // resource exhaustion — is retried once, after the condition settles.
    const reason = result.exitCode !== 0 ? classifyEnvironmentalFailure(result) : null;
    let environmental = null;
    if (reason) {
      settle();
      result = invoke();
      const again = result.exitCode !== 0 ? classifyEnvironmentalFailure(result) : null;
      environmental = { reason, retried: true, ...(again ? { persisted: again } : {}) };
    }
    const ok = result.exitCode === 0;
    suiteRuns.push(suiteRunRecord(run, { suiteIds, command: run.command, cwd, files, exitCode: result.exitCode, ok, ...runResultFields(result, run.command), ...(environmental ? { environmental } : {}) }));
  }
  const failed = suiteRuns.filter((r) => !r.ok);
  if (failed.length > 0) {
    // The command is named (#3730), so the fix cycle's implementer can re-run
    // exactly what failed in its own worktree. #4117: a failure that was
    // environmental on both runs is marked so — not a finding in the code.
    const envOnly = failed.every((r) => r.environmental && r.environmental.persisted);
    failures.push({
      check: 'suites',
      message: `Suite run(s) failed in the worktree: ${failed.map((r) => `${r.suiteIds.join('+')} (exit ${r.exitCode}: ${r.command}${r.environmental && r.environmental.persisted ? `; environmental, retried once: ${r.environmental.persisted}` : ''})${excerptSuffix(r)}`).join(', ')}.`,
      ...(envOnly ? { environmental: true } : {}),
    });
  }
  const notRun = notRunFailure(scoped);
  if (notRun) failures.push(notRun);

  return {
    tier: 1,
    ok: failures.length === 0,
    failures,
    range,
    // #3774: the tree these suites ran over — the branch tip's, the worktree
    // being clean or this Tier 1 failing. The post-merge pass reuses the
    // results only when the batch head's tree is this one.
    testedTree,
    suiteReuse,
    commits,
    uncommitted,
    scope: { ok: scope.ok, mode: scope.mode, violations: scopeViolations, expanded: expandedPaths, declaredScope: scope.declaredScope, touched: scope.touched },
    derivedOutputs,
    hubLinked,
    filesChanged,
    acceptanceCriteria,
    suiteRuns,
    deferredSuites,
    suitesAdvisory: notRunAdvisory(scoped),
    ghRefusals,
    ...(scoped.selectedNone ? { selectedNone: scoped.selectedNone } : {}),
    // minimizeStaleness, minimizedCommands, stepParity, newCommands: one per deferral made.
    ...deferrals.reports,
  };
}

/**
 * Tier 2 — the parent's own read. Not mechanical, so this returns what the
 * read must cover; the parent performs it.
 *
 * @param {{issue: number, files: string[], acceptanceCriteria: string[]}} input
 */
function buildTier2({ issue, files = [], acceptanceCriteria = [] }) {
  return {
    tier: 2,
    required: true,
    directWorkExemption: false,
    files: [...files],
    acceptanceCriteria: [...acceptanceCriteria],
    instruction: `Read the branch diff for #${issue} file by file and map each change to an acceptance criterion; `
      + 'flag any change no AC asks for. This is rule 08\'s Sub-Agent Review Gate — file content must be read and verified, '
      + 'and the direct-work exemption never applies: a concurrent member is always an Agent.',
  };
}

const SKILL_DIR = path.join('.claude', 'skills', 'diff-review');

/** The project's resolved domain ids and absolute frameworkPath for the Tier 3 prompt (#3501), read at plan time. */
function projectContext(root = process.cwd()) {
  const ctx = require('./specialist-resolver.js').resolveBriefContext({ root });
  return { domains: ctx.domains, frameworkPath: ctx.frameworkPath };
}

/** An injected `briefContext`'s domains and frameworkPath, else projectContext(root)'s disk read (#3575). */
function briefOf(briefContext, root) {
  return briefContext ? { domains: briefContext.domains || [], frameworkPath: briefContext.frameworkPath } : projectContext(root);
}

/** Whether the `diff-review` skill is installed under `root`. */
function diffReviewSkillPresent(root = process.cwd()) {
  const fs = require('fs');
  return fs.existsSync(path.join(root, SKILL_DIR, 'SKILL.md'))
    && fs.existsSync(path.join(root, SKILL_DIR, 'output-schema.json'));
}

/** The minimize record only the parent can stamp: `record` refuses in a worktree (#3999). */
const MINIMIZE_RECORDS = '.claude/scripts/framework/minimize-records.json';

/** Whether a finding's file is the minimize record (#4233). */
const isMinimizeRecord = (file) => typeof file === 'string' && file.replace(/\\/g, '/').replace(/^\.\//, '') === MINIMIZE_RECORDS;

/** What the parent does with a finding only its restamp can clear (#4233). */
const RESTAMP_NOTE = `Only the parent can clear these: run \`node .claude/scripts/framework/minimize-helper.js record\` on the tracker after merge-back, as \`record\` refuses in a worktree (#3999). They were not sent to a fix cycle.`;

/**
 * Whether a review's minimize-record findings are the parent's restamp
 * (#4243): only when the review carries the plan's `restamp` note — a
 * member-touched minimized source whose record the reviewer was told not to
 * expect. Without it the member edited the record itself, and a finding on
 * that edit is the member's to fix.
 */
const recordIsParents = (tier3) => !!(tier3 && tier3.restamp);

/**
 * The diff-review verdict rule (review-criteria.json `verdict`, #4244), in one
 * place for the gate: any fail-status finding is a fail; otherwise any
 * warn-status finding, or a non-empty `budget.countedNotRead`, is a warn;
 * otherwise a pass. An absent budget, or a countedNotRead that is not a list,
 * counts no unread file.
 */
function deriveReviewVerdict(findings, budget) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.some((f) => f && f.status === 'fail')) return 'fail';
  const unread = !!budget && Array.isArray(budget.countedNotRead) && budget.countedNotRead.length > 0;
  return list.some((f) => f && f.status === 'warn') || unread ? 'warn' : 'pass';
}

/**
 * A `fail` review with its minimize-record findings taken out (#4233): the
 * warn path's split (correctnessDisposition) made on the fail path too. The
 * record findings go to `restamp`; the verdict is re-derived from the rest by
 * the reviewer's own rule (deriveReviewVerdict, #4244) — fail while a
 * fail-status finding remains, else warn for a warn finding or a file counted
 * but not read, else pass — and the reviewer's own is kept as
 * `reviewerVerdict`. Any other review, or one with no `restamp` note (#4243),
 * is unchanged.
 */
function splitRecordFailFindings(tier3) {
  if (!tier3 || tier3.skipped || tier3.ok === false || tier3.verdict !== 'fail' || !Array.isArray(tier3.findings) || !recordIsParents(tier3)) return { tier3, restamp: [] };
  const records = tier3.findings.filter((f) => f && f.status !== 'pass' && isMinimizeRecord(f.file));
  if (!records.length) return { tier3, restamp: [] };
  const rest = tier3.findings.filter((f) => !records.includes(f));
  const verdict = deriveReviewVerdict(rest, tier3.budget);
  return { tier3: { ...tier3, findings: rest, verdict, reviewerVerdict: tier3.verdict }, restamp: records.map((finding) => ({ finding, note: RESTAMP_NOTE })) };
}

/**
 * A `fail` the reviewer itself rated `low` on a correctness criterion (#4790):
 * no fix cycle takes it and it is never filed, as for a low `warn`. A process
 * finding is not one, and neither is anything while the criterion classes are
 * unreadable, when a process finding cannot be told apart.
 */
const isLowCorrectnessFail = (f, classes) => !!(f && f.status === 'fail' && f.impact === 'low'
  && classes && classes.ok !== false && !classes.process.has(f.criterion));

/**
 * A `fail` review whose every fail-status finding is a low correctness one
 * (#4790), as the `warn` its disposition is: the findings keep their status,
 * and the reviewer's verdict is kept as `reviewerVerdict`. Any other review is
 * unchanged.
 */
function demoteLowFailVerdict(tier3, classes, root) {
  if (!tier3 || tier3.skipped || tier3.ok === false || tier3.verdict !== 'fail') return tier3;
  const fails = (tier3.findings || []).filter((f) => f && f.status === 'fail');
  if (!fails.length || fails.some((f) => f.impact !== 'low')) return tier3;
  const cls = classes || loadCriterionClasses(root);
  if (!fails.every((f) => isLowCorrectnessFail(f, cls))) return tier3;
  return { ...tier3, verdict: 'warn', reviewerVerdict: tier3.reviewerVerdict || tier3.verdict };
}

/**
 * The member's derived-output sources and their outputs (#4117): each
 * `CommandsSrc/*.md` file and each rule source (a source whose byproducts
 * include a `.claude/rules/` file) among `files`, with the outputs
 * minimize-byproducts.js resolves for it — Stage 1/2 command outputs, the
 * minimize records, the generated rule. The parent produces all of them at
 * rule 08 Step 4d after merge-back, never the member. Empty when none.
 *
 * Any other minimized source counts too (#4233): one whose byproducts are its
 * `.min-mirror/` copy and the minimize record (a `Reference/*.md` file outside
 * the rule chain) is named with the record alone. `record` refuses in a
 * worktree (#3999), so only the parent stamps it after merge-back, while the
 * mirror is the member's sanctioned hand carry. Left out, the reviewer
 * reported the stale record as a finding no fix cycle could clear.
 *
 * Derived-map artifacts are left out (#4136): resolveByproducts also names
 * each generator in `.claude/scripts/framework/derived-outputs.json` and its
 * outputs (`build-issue-review-steps.js`, `issue-review-steps.json`), which
 * Step 4d never regenerates — the member owns them, so they are never
 * described as parent-produced.
 */
function derivedOutputSources({ files = [], root = process.cwd() } = {}) {
  const { resolveByproducts, readDerivedMap } = require('./minimize-byproducts.js');
  const derivedMapPaths = new Set(readDerivedMap(root)
    .flatMap((g) => [g.generator, ...g.outputs])
    .map((p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '')));
  const sources = [];
  const outputs = [];
  for (const file of [...new Set(files.map((f) => String(f).replace(/\\/g, '/')))]) {
    const outs = resolveByproducts([file], { root }).filter((p) => !derivedMapPaths.has(p));
    const isCommand = isCommandSource(file);
    const isRule = outs.some((p) => p.startsWith('.claude/rules/'));
    const records = outs.filter((p) => p === MINIMIZE_RECORDS);
    if (!isCommand && !isRule && records.length === 0) continue;
    sources.push(file);
    // Outside the dev repo the minimize sidecars are absent; Stage 1 still names the source's output.
    const named = isCommand || isRule
      ? (outs.length ? outs : (isCommand ? [`.claude/commands/${file.slice('CommandsSrc/'.length)}`] : []))
      : records;
    for (const p of named) if (!outputs.includes(p)) outputs.push(p);
  }
  return { sources, outputs };
}

/**
 * The Tier 3 plan's restamp note (#4233), or null: the non-command sources
 * among `sources` (derivedOutputSources), whose record only the parent stamps.
 */
function restampOf(sources) {
  const restampSources = sources.filter((s) => !isCommandSource(s));
  return restampSources.length
    ? { sources: restampSources, note: `Tier 3 told the reviewer the minimize record is not this change's to stamp: ${restampReason(restampSources)}. Run it after merge-back, before the post-merge pass.` }
    : null;
}

/**
 * The restamp note for a review the CLI read from the reviewer's document
 * (#4243): derived again from the files the plan derived it from, so the
 * record split excuses exactly what the plan excused. `files` is the plan's
 * input — the member's touched paths, else its declared ones.
 */
function withPlanRestamp(tier3, { files = [], root = process.cwd() } = {}) {
  if (!tier3 || tier3.skipped) return tier3;
  const restamp = restampOf(derivedOutputSources({ files, root }).sources);
  return restamp ? { ...tier3, restamp } : tier3;
}

const DECISIONS_DIR = 'Construction/Design-Decisions';

/**
 * The design decision records under `root`, `Swept/` included, that name one
 * of `files` by its repository path (#4790), root-relative and sorted. A path
 * counts only whole: not as the tail of a longer path or the head of a longer
 * name. No record directory names none; any other read failure throws.
 */
function decisionRecordsNaming({ files = [], root = process.cwd() } = {}) {
  const fs = require('fs');
  const named = [...new Set(files.map((f) => unquoteGitPath(String(f)).replace(/\\/g, '/')).filter(Boolean))]
    .map((f) => new RegExp(`(?<![\\w./-])(?:\\./)?${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-]|\\.\\w)`));
  if (!named.length) return [];
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, DECISIONS_DIR), { recursive: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return entries.map((e) => `${DECISIONS_DIR}/${String(e).replace(/\\/g, '/')}`)
    .filter((record) => record.endsWith('.md'))
    .filter((record) => {
      const text = fs.readFileSync(path.join(root, record), 'utf8');
      return named.some((n) => n.test(text));
    })
    .sort();
}

/**
 * Tier 3 — the reviewer request, or the reported skip.
 *
 * Deliberately has no summary parameter: the implementer's account is never
 * an input, so the read stays independent (diff-review § Input Contract).
 *
 * @param {{issue: number, acceptanceCriteria?: string[], filesToModify?: string[],
 *   range: string, commits?: string[], charterPath?: string, noReview?: boolean,
 *   workReview?: string, skillPresent?: boolean, domains?: string[], frameworkPath?: string, gateLogs?: string[]}} input
 *   `gateLogs` (#4792) are the review logs of this issue that the commits left
 *   after Tier 3 touch: the prompt names them as the gate's own, so the reviewer raises no
 *   scope finding for one inside the range.
 *   `workReview` is the resolved mode (`always` | `off`, #4340): `off` is a
 *   reported skip ahead of every other check.
 *   `commits` are the issue's own commit SHAs inside `range`, oldest first
 *   (#3457): when given, the prompt confines the review to them, since a
 *   sequential range can hold other issues' commits; omitted or empty, the
 *   whole range is under review.
 *   `domains` and `frameworkPath` are the project's resolved domain ids and
 *   absolute framework path, named in the prompt (#3501).
 *   `expandedScope` is the member's fix record's expansion (#4021): the paths a
 *   fix cycle was sent into outside `filesToModify`. The prompt names them as
 *   allowed for this review (#4083) — the reviewer sees only the prompt, so an
 *   unnamed expansion reads as an undeclared file and fails scope-declared.
 *   `touched` (string[]) is the files the member's range changed and `root`
 *   (string) the project whose minimize sidecars resolve their outputs
 *   (#4117): a `CommandsSrc/` file, a rule source or another minimized source
 *   (#4233) among them — or, with no
 *   `touched`, among `filesToModify` — adds a line saying its derived outputs
 *   are produced by the parent after merge-back, so their absence raises no
 *   hunk-maps-to-ac or cross-site-inconsistency finding.
 *   `changedFiles` (string[]) is the files whose design decision records the
 *   prompt lists (#4790, decisionRecordsNaming() under `root`): default
 *   `touched`, else `filesToModify`.
 *   `tier3Covered` ({reviewedBase, reviewedHead, verdict, branchBase}) is
 *   Step 4g's partial review after a Tier 3 review (#4548): the prompt names
 *   the range Tier 3 covered and its verdict, and has the reviewer judge each
 *   acceptance criterion against every Refs #N commit since `branchBase`, so
 *   an AC met only by a Tier 3-covered commit is not reported missing.
 */
function planTier3({ issue, acceptanceCriteria = [], filesToModify = [], expandedScope = [], touched, range, commits = [], charterPath = 'CHARTER.md', noReview = false, workReview = 'always', skillPresent, domains = [], frameworkPath, root = process.cwd(), tier3Covered = null, gateLogs = [], changedFiles }) {
  // #4340: workReview governs the --concurrent Tier 3 as it governs Step 4g's
  // review-plan — one setting, every mode, the skip reported.
  if (workReview === 'off') {
    return { tier: 3, skipped: true, reason: 'work-review-off', message: `Tier 3 skipped for #${issue}: framework-config.json workReview is off. Tiers 1–2 still ran.` };
  }
  if (noReview) {
    return { tier: 3, skipped: true, reason: 'no-review', message: `Tier 3 skipped for #${issue}: --no-review was passed. Tiers 1–2 still ran.` };
  }
  const present = skillPresent === undefined ? diffReviewSkillPresent() : skillPresent;
  if (!present) {
    return { tier: 3, skipped: true, reason: 'skill-absent', message: `Tier 3 skipped for #${issue}: the diff-review skill is not installed, so the gate ran Tiers 1–2 only.` };
  }

  // The reviewer writes its own output file (#3204): with the parent as the
  // only conduit, a transcription that drifted from the reviewer's words passed
  // every check. The Agent tool has no parameter restricting writes to one
  // path, so `writes` states the contract and `outcome`'s tree check against
  // the pre-spawn snapshot enforces it.
  const outputPath = `.tmp-gate-${issue}-tier3.json`;
  const treeBeforePath = `.tmp-gate-${issue}-tree-before.txt`;
  // #4117: the files the member changed, or — none given — the declared ones.
  const changed = Array.isArray(touched) && touched.length ? touched : filesToModify;
  const derived = derivedOutputSources({ files: changed, root });
  const records = decisionRecordsNaming({ files: Array.isArray(changedFiles) && changedFiles.length ? changedFiles : changed, root });
  const prompt = [
    `You are a code reviewer. Review ONLY the commit range ${range}.`,
    // Sequential /work (#3457): other issues' commits can sit inside the range.
    ...(commits.length ? [`Within it, review ONLY #${issue}'s own commits: ${commits.join(', ')} (git show -W <sha>, the skill's per-commit function-context read); changes from any other commit are not under review.`] : []),
    // #4548: Step 4g's partial range after a Tier 3 review — the ACs are
    // judged against the branch, since Tier 3-covered commits meet some.
    ...(tier3Covered ? [
      `The commits in ${tier3Covered.reviewedBase}..${tier3Covered.reviewedHead} were reviewed at Tier 3 by the Merge-Back Review Gate in this /work invocation (verdict ${tier3Covered.verdict || 'unknown'}).`,
      `Judge each acceptance criterion against the branch: report an acceptance criterion missing only when no Refs #${issue} commit on the branch (git log --grep='${require('./issue-ref-match.js').issueRefGrepPattern(issue)}' ${tier3Covered.branchBase}..HEAD) addresses it. An acceptance criterion a Tier 3-covered commit meets is met: do not report it missing. Review hunk quality only in the commits listed above.`,
    ] : []),
    '',
    'Inputs:',
    `- Issue: #${issue}. Acceptance criteria:`,
    ...(acceptanceCriteria.length ? acceptanceCriteria.map((ac) => `  - [ ] ${ac}`) : ['  (none declared)']),
    `  Files to modify: ${filesToModify.length ? filesToModify.join(', ') : '(none declared)'}`,
    ...(expandedScope.length ? [`  Expanded by the fix cycle (#4021): ${expandedScope.join(', ')} — declared for this review`] : []),
    ...(gateLogs.length ? [`  Review log (#4792): ${gateLogs.join(', ')} — the review gate writes this file, outside Files to modify by design: raise no scope-declared or hunk-maps-to-ac finding for it.`] : []),
    ...(derived.sources.length ? [
      `  Derived outputs (#4117): this change edits ${derived.sources.join(', ')}. Their derived outputs${derived.outputs.length ? ` (${derived.outputs.join(', ')})` : ''} — Stage 1/2 command outputs, minimize records, generated rules — are produced by the parent after merge-back (rule 08 Step 4d), never by this change. Their absence from the range, or an output not yet matching its source, is expected: raise no hunk-maps-to-ac or cross-site-inconsistency finding for it.`,
    ] : []),
    `- Charter: ${charterPath}`,
    `- Domain ids: ${domains.length ? domains.join(', ') : 'none'}`,
    ...(frameworkPath ? [`- frameworkPath: ${frameworkPath}`] : []),
    `- Design decision records that name a changed file: ${records.length ? records.join(', ') : 'none'}`,
    '',
    "Not inputs: you have not been given the implementer's summary, and you must not",
    'ask for it or infer one from commit messages. Judge the diff against the',
    ...(records.length ? [
      'acceptance criteria and the charter only, with one exception: the design decision records listed above.',
      'Read every one before judging. A behavior a record deliberately chose is not a defect: report it',
      'as pass under the criterion that would have raised it, with evidence citing the record.',
      'A record added or edited within the reviewed range excuses nothing in that range.',
    ] : ['acceptance criteria and the charter only.']),
    '',
    'Procedure: follow .claude/skills/diff-review/SKILL.md — read',
    '.claude/skills/diff-review/review-criteria.json from disk, count first (git diff --numstat',
    'with three dots, git log with two), read within the budget, evaluate every criterion,',
    'and derive the verdict from the verdict rule.',
    '',
    `Output: Write your final JSON document to ${outputPath} in the current directory —`,
    'ONE JSON document valid against .claude/skills/diff-review/output-schema.json, and',
    `nothing else — then reply with only that path. ${outputPath} is the one file you may`,
    'write. Do not create, edit or delete any other file: the gate compares the working tree',
    'with a snapshot taken before you started and fails this review on any other change.',
  ].join('\n');

  // #4233: the parent is told to restamp, as Tier 1's staleness deferral does —
  // the reviewer was told the record is not this change's to stamp.
  const restamp = restampOf(derived.sources);

  return {
    tier: 3,
    skipped: false,
    outputPath,
    treeBeforePath,
    ...(restamp ? { restamp } : {}),
    // A typed request carries the parent's fallback step (#3500).
    // idpf-diff-reviewer since #3507's comparison passed (Construction/Design-
    // Decisions/2026-11-01-diff-reviewer-comparison.md); Step 4g and Tier 3 share it.
    // The project's framework-config.json agents override, when set (#4553).
    request: require('./agent-override.js').withAgentOverride(require('./subagent-fallback.js').withFallback({ description: `Review #${issue} ${require('./agent-override.js').spawnLabel('idpf-diff-reviewer', root)}`, subagent_type: 'idpf-diff-reviewer', writes: [outputPath], prompt }), root),
  };
}

/** The path a `git status --porcelain` line names — the destination of a rename, unquoted. */
function porcelainPath(line) {
  const rest = line.slice(3);
  const arrow = rest.indexOf(' -> ');
  return unquoteGitPath(arrow === -1 ? rest : rest.slice(arrow + 4));
}

/**
 * A CLI-given path in the form porcelainPath reports (#3625): relative to
 * `root`, forward slashes — so `./x` and an absolute path name the same file.
 */
function rootRelative(root, p) {
  return path.relative(root, path.resolve(root, p)).split(path.sep).join('/');
}

/**
 * Paths the host writes on its own (#3263): Claude Code rewrites
 * `.claude/settings.local.json` — git-tracked in some projects — when a
 * permission is granted with "always allow". A change there during a run is
 * neither a member's nor a reviewer's, and restoring it would revert the
 * user's grant, so it is reported apart and never halts or fails a tier.
 */
const HOST_WRITTEN_PATHS = Object.freeze(['.claude/settings.local.json']);
// #4634: a session's /work run record comes and goes while other runs check the
// tree, so it is treated as host-written too.
const WORK_RUN_RECORD = /^\.claude\/\.work-run-\d+\.json(\.tmp)?$/;
const isHostWritten = (p) => {
  const file = String(p).replace(/\\/g, '/');
  return HOST_WRITTEN_PATHS.includes(file) || WORK_RUN_RECORD.test(file);
};

/**
 * The uncommitted tracker paths a concurrent run would inherit (#3277): every
 * `git status --porcelain` path but the host-written ones. The preamble
 * reports them as TRACKER_TREE_DIRTY before any worktree is spawned.
 */
function dirtyTrackerPaths(raw) {
  return parsePorcelain(raw).filter((p) => !isHostWritten(p));
}

/** A top-level `.tmp-gate-*` entry — the gate's own files, any member's. */
const GATE_FILE = /^\.tmp-gate-[^/]+$/;

/**
 * A concurrent run's scratch files (#3360): the gate documents, member
 * briefs, the rolling state and the run ledger. `clearScratch` removes only
 * these, as `--clear` removes only GATE_FILE entries.
 */
const SCRATCH_FILE = /^\.tmp-(?:gate|brief|rolling|concurrent)-[^/\\]+$/;

/**
 * A member's scratch files (#3360, #3558, #3907, #4340): its three gate files,
 * its brief, the result file the implementer writes at the root, its fix
 * record, its classifications file, its layer record (#4432,
 * layerRecordFile) and its Tier 3 reviewed-head record (#4539,
 * tier3ReviewedFile). tier1 stays first — `--tier1-only` and `--keep-tier1`
 * slice on that position.
 */
const memberScratch = (n) => [`.tmp-gate-${n}-tier1.json`, `.tmp-gate-${n}-tier3.json`, `.tmp-gate-${n}-tree-before.txt`, `.tmp-brief-${n}.md`, `.tmp-gate-${n}-member.json`, `.tmp-gate-${n}-fix-record.json`, `.tmp-gate-${n}-classifications.json`, layerRecordFile(n), tier3ReviewedFile(n)];

/**
 * What merge-back's reclaim (#4432) and the `reclaim` subcommand (#4505)
 * clear for a merged member: its
 * memberScratch() less the layer record, which the member's Step 4 re-read
 * (`record-layer --post-comment`) and its in_review `layer-check` still read
 * after the merge, less the Tier 3 reviewed-head record, which Step 4g's
 * review-plan reads after the merge (#4539) — clear-member removes both once
 * the member is In review — and less the tier1 file when `holdTier1`.
 */
const mergeBackScratch = (n, { holdTier1 = false } = {}) => memberScratch(n).slice(holdTier1 ? 1 : 0).filter((f) => f !== layerRecordFile(n) && f !== tier3ReviewedFile(n));

/**
 * Remove a run's scratch files (#3360) — the one remover, so no step names a
 * shell `rm` on a variable path. Every path must resolve to a file directly in
 * `root` whose name is a SCRATCH_FILE or a tier1 run record (#4173,
 * test-runner.js TIER1_RECORD_FILE); one that does not refuses the whole
 * call, and nothing is removed. A path already gone is reported absent.
 *
 * No existence check precedes a stat or an unlink (#4382): a concurrent run
 * can remove a file between any two calls, so each call is tried and ENOENT
 * read as gone. Any other error propagates.
 *
 * @param {{root: string, files: string[], fs?: object}} input
 * @returns {{ok: boolean, removed: string[], absent: string[], refused: string[]}}
 *   removed/absent name each file relative to `root`; refused, as given.
 */
function clearScratch({ root, files = [], fs = require('fs') } = {}) {
  const base = path.resolve(root);
  const resolved = files.map((f) => ({ given: f, abs: path.resolve(base, f) }));
  const refused = resolved.filter(({ abs }) => {
    const rel = path.relative(base, abs);
    if (rel !== path.basename(abs) || !(SCRATCH_FILE.test(rel) || isRunRecord(rel))) return true;
    // A missing path is not a directory: it passes, and the loop reports it absent.
    return !ignoreEnoent(() => fs.statSync(abs).isFile(), true);
  }).map((r) => r.given);
  if (refused.length) return { ok: false, removed: [], absent: [], refused };
  const removed = [];
  const absent = [];
  for (const { abs } of resolved) {
    const name = path.basename(abs);
    if (ignoreEnoent(() => { fs.unlinkSync(abs); return true; }, false)) removed.push(name);
    else absent.push(name);
  }
  return { ok: true, removed, absent, refused: [] };
}

/**
 * Run `fn`; an ENOENT it raises returns `onMissing` instead (#4382). Any other
 * error propagates.
 */
function ignoreEnoent(fn, onMissing) {
  try {
    return fn();
  } catch (e) {
    if (e && e.code === 'ENOENT') return onMissing;
    throw e;
  }
}

/**
 * The tree-snapshot status call, shared by `tree-snapshot` and `outcome`. The
 * untracked-files mode is explicit (#3221): inherited, a project's
 * status.showUntrackedFiles=no hides every new file from both snapshots.
 */
const TREE_STATUS_ARGS = ['status', '--porcelain', '--ignored', '--untracked-files=normal'];

const sha256 = (text) => require('crypto').createHash('sha256').update(String(text)).digest('hex');

/**
 * Could run path `runPath` name a file inside the directory `dir` (`a/b/`)?
 * A literal path under it does; so does a glob that matches a file there, or
 * one whose literal prefix (up to the first wildcard) lies under or above it —
 * `src/**` and `src/*\/x.js` both reach into a new `src/new/` (#3293). Over-
 * inclusive on purpose: a missed directory lets a stray write pass Tier 3.
 * A declared directory written without a trailing slash (`src/new`, `src`)
 * counts as the directory itself or an ancestor of it (#3601).
 */
function dirMayHoldRunPath(dir, runPath) {
  if (runPath.startsWith(dir)) return true;
  if (dir.startsWith(`${runPath.replace(/\/+$/, '')}/`)) return true;
  const wild = runPath.search(/[*?[{]/);
  if (wild === -1) return false;
  if (scopeDrift.matchesAny(`${dir}x`, [runPath])) return true;
  const prefix = runPath.slice(0, runPath.lastIndexOf('/', wild) + 1);
  return dir.startsWith(prefix);
}

/**
 * Whether a reviewer kept to its write contract (#3204): compare
 * `git status --porcelain --ignored` after the review with the snapshot taken
 * before the spawn. A line present after and not before is a change; any
 * whose path is not a top-level `.tmp-gate-*` file is outside the contract.
 * `--ignored` is what lets a write to a gitignored path show at all.
 *
 * The exemption is per member, not every `.tmp-gate-*` path (#3220). This
 * member may add only its own review file and its own snapshot. Reviewers in
 * one group run at once and share the root, so each running-group sibling's
 * own Tier 1, review and snapshot files — the parent writes the first and
 * last during the window — are expected too. Any other gate file, another
 * group's included, is outside the contract. Known blind spots, stated rather
 * than hidden: a write inside an already-listed untracked or ignored
 * directory, or to a file whose status line does not change, leaves no new
 * line — `outcome --tree-before-sha` covers the snapshot itself; a
 * sibling-shaped write is indistinguishable without per-spawn write
 * restriction, and `parseReview`'s issue check catches one at the sibling's
 * own outcome.
 *
 * @param {{before: string, after: string, issue?: number, outputPath?: string, siblings?: number[], runPaths?: string[]}} input
 *   `runPaths` (#3263): the running members' declared scope. Given, only a
 *   change inside it is outside the contract; any other change is listed as
 *   `external` (another session's) and does not fail. Host-written paths
 *   (HOST_WRITTEN_PATHS) are listed as `hostWritten` either way.
 *   `runWorktrees` (#3729): the root-relative worktree directories the run
 *   ledger names. Under the rolling schedule the parent spawns the next
 *   member, or tears a merged one down, while a sibling's reviewer runs; such
 *   a directory appearing or disappearing is the run's own, so it is listed
 *   under `runWorktrees` and never fails. A directory no ledger names — any
 *   other `.tmp-wt-*` included — is judged as before.
 *   `runRecords` (#4173): a running sibling's implementer ends with
 *   `test-runner.js tier1`, which writes its run record (#4158) at this root
 *   while this reviewer may be running. A new top-level file matching
 *   test-runner.js TIER1_RECORD_FILE (`.tmp-tier1-run-<40–64 hex>.json`) is
 *   listed under `runRecords` and never fails, in strict and scoped mode
 *   alike. Not narrowed to the siblings' trees: the record is written before
 *   the parent can know the tree it names. A look-alike — another prefix, a
 *   non-hex tree, a nested path — is judged as before.
 *
 * So the root may receive, during a review: this member's own review file
 * and snapshot, each running sibling's gate files, ledgered run worktrees,
 * host-written paths, and sibling implementers' tier1 run records.
 * @returns {{ok: boolean, outsideContract: string[], hostWritten?: string[], external?: string[], runWorktrees?: {appeared: string[], removed: string[]}, runRecords?: string[]}}
 */
function checkReviewerTree({ before = '', after = '', issue, outputPath = `.tmp-gate-${issue}-tier3.json`, siblings = [], runPaths, runWorktrees, ownClassifications, gateWrites = { vouched: [], altered: [] }, root = process.cwd() } = {}) {
  const lines = (s) => String(s).split(/\r?\n/).filter((l) => l.trim() !== '');
  const prior = new Set(lines(before));
  const allowed = new Set([outputPath, `.tmp-gate-${issue}-tree-before.txt`]);
  // #4340: the member's own classifications file — the parent writes it after
  // the reviewer returns and before this check runs — only when the caller
  // vouches for it (its sha256 matches --classifications-sha), so a reviewer
  // that wrote the same path itself still fails the contract.
  if (ownClassifications) allowed.add(ownClassifications);
  // #3559: member.json too — a sibling still running writes its result file at
  // the root during this member's Tier 3 window.
  // #4340: a sibling's classifications file, which the parent writes before
  // its outcome, and the below-threshold review log that outcome writes.
  // #4406: a sibling's layer record, written by its member-result and outcome steps.
  for (const m of siblings) for (const f of ['tier1.json', 'tier3.json', 'tree-before.txt', 'member.json', 'fix-record.json', 'classifications.json', 'layers.json']) allowed.add(`.tmp-gate-${m}-${f}`);
  const siblingIds = siblings.map((m) => String(m).replace(/\D/g, '')).filter(Boolean);
  const siblingLog = new RegExp(`^Construction/Code-Reviews/\\d{4}-\\d{2}-\\d{2}-work-review-(?:${siblingIds.join('|') || '(?!)'})\\.md$`);
  for (const l of lines(after)) { const q = porcelainPath(l); if (siblingLog.test(q)) allowed.add(q); }
  // #4729: what an earlier run of this review wrote (gateWritesTrust()). A new
  // directory is listed as `dir/`: allowed only when every file in it is.
  for (const p of gateWrites.vouched) allowed.add(p);
  for (const l of lines(after)) {
    const q = porcelainPath(l);
    if (q.endsWith('/') && gateWrites.vouched.some((p) => p.startsWith(q)) && holdsOnly(root, q, allowed)) allowed.add(q);
  }
  // #3729: only a directory line (`dir/`) can be a ledgered worktree.
  const ledgered = new Set((runWorktrees || []).map(normalizeDir));
  const isRunWorktree = (p) => p.endsWith('/') && ledgered.has(normalizeDir(p));
  const posterior = new Set(lines(after));
  const added = [...new Set(lines(after).filter((l) => !prior.has(l)).map(porcelainPath))];
  const appeared = added.filter(isRunWorktree).sort();
  const removed = [...new Set(lines(before).filter((l) => !posterior.has(l)).map(porcelainPath).filter(isRunWorktree))].sort();
  // #4173: a sibling implementer's tier1 run record (#4158), top-level only.
  const runRecords = added.filter((p) => !allowed.has(p) && isRunRecord(p)).sort();
  const changed = added.filter((p) => !allowed.has(p) && !isRunWorktree(p) && !isRunRecord(p)).sort();
  // #3263: a path the host itself writes (a permission grant) is not the
  // reviewer's. With the run's paths given, a change outside them is another
  // session's — reported as external; only a change inside them fails, which
  // is where a stray reviewer write would do harm. No run paths: strict.
  const hostWritten = changed.filter(isHostWritten);
  const rest = changed.filter((p) => !isHostWritten(p));
  const scoped = Array.isArray(runPaths);
  // A new untracked or ignored directory is listed as `dir/`; it is inside
  // the run when any run path could name a file in it (#3293).
  const inRun = (p) => (p.endsWith('/') ? runPaths.some((r) => dirMayHoldRunPath(p, String(r))) : scopeDrift.matchesAny(p, runPaths));
  // A gate file changed since the gate wrote it fails in either mode.
  const altered = new Set(gateWrites.altered);
  const outsideContract = [...new Set([...(scoped ? rest.filter(inRun) : rest), ...altered])].sort();
  const external = scoped ? rest.filter((p) => !inRun(p) && !altered.has(p)) : [];
  return {
    ok: outsideContract.length === 0, outsideContract,
    ...(hostWritten.length ? { hostWritten } : {}), ...(external.length ? { external } : {}),
    ...(appeared.length || removed.length ? { runWorktrees: { appeared, removed } } : {}),
    ...(runRecords.length ? { runRecords } : {}),
  };
}

/** Whether every file under `dir` (root-relative, `a/b/`) is one of `allowed`; an unreadable one is not. */
function holdsOnly(root, dir, allowed) {
  try {
    return require('fs').readdirSync(path.join(root, dir), { withFileTypes: true })
      .every((e) => (e.isDirectory() ? holdsOnly(root, `${dir}${e.name}/`, allowed) : e.isFile() && allowed.has(`${dir}${e.name}`)));
  } catch (_e) {
    return false;
  }
}

/**
 * The sha256 of a regular file under `root`, else null. Opened without
 * following a symlink or blocking on a FIFO, and checked on the open
 * descriptor, so what is checked is what is read (#4762).
 */
function fileSha(root, file) {
  const fs = require('fs');
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let fd;
  try {
    const abs = path.join(root, file);
    // Where there is no O_NOFOLLOW (Windows), a symlink is refused by lstat.
    if (!O_NOFOLLOW && fs.lstatSync(abs).isSymbolicLink()) return null;
    fd = fs.openSync(abs, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    return fs.fstatSync(fd).isFile() ? sha256(fs.readFileSync(fd, 'utf8')) : null;
  } catch (_e) {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_e) { /* already closed */ } }
  }
}

/**
 * The `--gate-wrote <path>=<sha256>` entries (#4729): the files an earlier run
 * of this review wrote, as its halt named them, vouched for as
 * `--classifications-sha` vouches for that file, since the reviewer shares the
 * root. Only this member's fix record and review logs can be named; any other
 * path is ignored, so the tree check judges it as usual.
 *
 *   content as named      → `vouched`: its new status line passes
 *   changed or removed    → `altered`: fails the check, a scoped one too
 *
 * Detected: a write to a named file after the gate took its hash. Not detected:
 * a write between the gate's own write and that hash, and, as for any path, a
 * write to a file the snapshot already listed when no entry names it. Without
 * the option the gate's new files fail a strict check like any other.
 */
function gateWritesTrust(root, issue, entries = []) {
  const vouched = [];
  const altered = [];
  for (const entry of entries) {
    const at = entry.lastIndexOf('=');
    const file = entry.slice(0, at);
    if (at < 1 || (file !== fixRecordFile(issue) && !isReviewLogOf(issue, file))) continue;
    (fileSha(root, file) === entry.slice(at + 1).toLowerCase() ? vouched : altered).push(file);
  }
  return { vouched, altered };
}

/**
 * A halt, or a failed post, leaves the review to be run again: its result then
 * names what the gate wrote, and the option that vouches for it (#4729).
 */
function withGateWrote(result, root, wrote) {
  const e = result.envelope;
  if (!e || (e.action !== 'halt' && !e.postError)) return result;
  const gateWrote = [...wrote].sort().map((file) => ({ file, sha256: fileSha(root, file) })).filter((w) => w.sha256);
  if (!gateWrote.length) return result;
  const line = `  The gate wrote these; re-running this review, add: ${gateWrote.map((w) => `--gate-wrote ${w.file}=${w.sha256}`).join(' ')}`;
  return { ...result, envelope: { ...e, gateWrote, report: [e.report, line].filter(Boolean).join('\n') } };
}

/** A top-level tier1 run record (#4158, #4173) — test-runner.js TIER1_RECORD_FILE, read at call time (the two modules require each other). */
const isRunRecord = (p) => require('./test-runner.js').TIER1_RECORD_FILE.test(String(p));

/** A directory path in comparable form (#3729), as concurrency-plan.js normalizeWorktreePath compares worktrees. */
const normalizeDir = (p) => require('./concurrency-plan.js').normalizeWorktreePath(p);

/**
 * The worktree directories the run ledger (`.tmp-concurrent-<tracker>.json`,
 * written by `record-spawn`) names, root-relative (#3729). An absent ledger
 * names none; an unreadable one names none and says why, so the tree check
 * stays strict rather than guessing. A path outside `root` is dropped: it
 * can never be a line in the root's status.
 *
 * @returns {{worktrees: string[], error: string|null}}
 */
function readLedgerWorktrees(root, ledgerPath) {
  let ledger;
  try {
    ledger = JSON.parse(require('fs').readFileSync(path.resolve(root, ledgerPath), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { worktrees: [], error: null };
    return { worktrees: [], error: `cannot read run ledger ${ledgerPath}: ${e.message}` };
  }
  const members = ledger && Array.isArray(ledger.members) ? ledger.members : [];
  const worktrees = members.map((m) => (m && typeof m.worktreePath === 'string' ? rootRelative(root, m.worktreePath.replace(/\\/g, '/')) : null))
    .filter((p) => p && !p.startsWith('..') && !path.isAbsolute(p));
  return { worktrees, error: null };
}

/**
 * The backticked paths a member brief's `### Declared scope` section lists
 * (#4096) — the `- \`path\`` lines `buildMemberBrief` writes, byproducts and
 * granted paths included. No section, or one naming no path: null.
 *
 * @param {string} text - the brief
 * @returns {string[]|null}
 */
function briefDeclaredScope(text) {
  const src = String(text || '');
  const start = src.search(/^### Declared scope\r?$/m);
  if (start === -1) return null;
  const after = src.slice(start + 1).search(/^### /m);
  const section = src.slice(start, after === -1 ? src.length : start + 1 + after);
  const paths = section.split(/\r?\n/).map((l) => (l.match(/^- `([^`]+)`\s*$/) || [])[1]).filter(Boolean);
  return paths.length ? paths : null;
}

/**
 * A running member's declared scope for the Tier 3 tree check (#3263, #4096)
 * and the fix cycle's peer set (#4021, #4176) — one read serves both:
 * its Tier 1 document's `scope.declaredScope`; with none yet — its implementer
 * is still running — its brief (`.tmp-brief-<N>.md` at the root), else its
 * issue body's `Files to modify:`. A brief or body naming no path, or one that
 * cannot be read, leaves the scope unknown (null), and an unknown scope keeps
 * the check strict.
 *
 * @param {{root: string, issue: number, scopeOf: function(object): (string[]|undefined), readBody: function(): string}} input
 * @returns {string[]|null}
 */
function runningMemberScope({ root, issue, scopeOf, readBody }) {
  const fs = require('fs');
  try {
    const d = scopeOf(JSON.parse(fs.readFileSync(path.resolve(root, `.tmp-gate-${issue}-tier1.json`), 'utf8')));
    if (Array.isArray(d)) return d;
  } catch (_e) { /* no Tier 1 document yet: the brief or the body */ }
  try {
    const fromBrief = briefDeclaredScope(fs.readFileSync(path.resolve(root, `.tmp-brief-${issue}.md`), 'utf8'));
    if (fromBrief) return fromBrief;
  } catch (_e) { /* no brief: the body */ }
  try {
    const fromBody = scopeDrift.parseDeclaredScope(readBody()).paths;
    return fromBody.length ? fromBody : null;
  } catch (_e) {
    return null;
  }
}

/**
 * Tier 3 from the reviewer's own file (#3204). Checked in order: the snapshot
 * still matches the sha256 tree-snapshot reported (`tier-3-snapshot-changed`,
 * #3220), the file exists (`tier-3-missing`), it was not already listed in the
 * snapshot (`tier-3-stale-output`), the tree shows no write outside the contract
 * (`tier-3-wrote-outside-contract`, naming the paths), then the document
 * itself through `parseReview`. Each failure fails Tier 3 the way an
 * unreadable review does.
 */
function evaluateTier3({ issue, outputPath = `.tmp-gate-${issue}-tier3.json`, exists, text, treeBefore, treeBeforeIntact = true, treeAfter, siblings = [], runPaths, runWorktrees, schema, root, ownClassifications, gateWrites } = {}) {
  const fail = (error, message, extra = {}) => ({ tier: 3, skipped: false, ok: false, verdict: null, findings: [], error, errors: [message], ...extra });
  // The snapshot is the trust anchor for every check below (#3220): changed
  // after it was taken, it proves nothing, so nothing else is read.
  if (!treeBeforeIntact) {
    return fail('tier-3-snapshot-changed', `.tmp-gate-${issue}-tree-before.txt no longer matches the sha256 tree-snapshot reported, so the write-contract check has no baseline.`);
  }
  if (!exists) {
    return fail('tier-3-missing', `The reviewer wrote no ${outputPath}, so there is no review to decide from.`);
  }
  // A file the pre-spawn snapshot already lists predates this reviewer — a
  // fix-cycle or resumed re-run would otherwise decide from the previous
  // cycle's review (code review H2). `tree-snapshot --clear` removes it first.
  const priorLines = String(treeBefore || '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (priorLines.some((l) => porcelainPath(l) === outputPath)) {
    return fail('tier-3-stale-output', `${outputPath} already existed before the reviewer started, so it may be an earlier cycle's review. Clear it with tree-snapshot --clear before the spawn.`);
  }
  const tree = checkReviewerTree({ before: treeBefore, after: treeAfter, issue, outputPath, siblings, runPaths, runWorktrees, ownClassifications, gateWrites, root });
  if (!tree.ok) {
    return fail('tier-3-wrote-outside-contract',
      `The working tree changed outside the reviewer's contract during the review: ${tree.outsideContract.join(', ')}. `
      + 'Reviewers in a group share the root, so this fails Tier 3 for every member whose review window overlapped.',
      { outsideContract: tree.outsideContract, ...(tree.runWorktrees ? { runWorktrees: tree.runWorktrees } : {}), ...(tree.runRecords ? { runRecords: tree.runRecords } : {}) });
  }
  const review = parseReview(text, { issue, schema, root });
  // Reported, never failed (#3263, #3729, #4173).
  return {
    ...review, ...(tree.external ? { external: tree.external } : {}), ...(tree.hostWritten ? { hostWritten: tree.hostWritten } : {}),
    ...(tree.runWorktrees ? { runWorktrees: tree.runWorktrees } : {}),
    ...(tree.runRecords ? { runRecords: tree.runRecords } : {}),
  };
}

/**
 * The review text with `key` lifted off every finding that carries it with a
 * value `lifts` accepts, and `values`, by finding index, those of them that
 * `keeps` accepts, for parseReview to put back after validation. Text that is
 * not one JSON object with a findings array is returned unchanged, for the
 * validator to judge.
 */
function liftFindingField(text, key, { lifts = () => true, keeps = () => true } = {}) {
  const values = new Map();
  let doc;
  try { doc = JSON.parse(String(text)); } catch (_e) { return { text, values }; }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.findings)) return { text, values };
  let changed = false;
  const findings = doc.findings.map((f, i) => {
    if (!f || typeof f !== 'object' || f[key] === undefined || !lifts(f[key])) return f;
    const rest = { ...f };
    delete rest[key];
    if (keeps(f[key])) values.set(i, f[key]);
    changed = true;
    return rest;
  });
  return { text: changed ? JSON.stringify({ ...doc, findings }) : text, values };
}

/**
 * The `impact` values a reviewer may give a finding (#4021), as the diff-review
 * output schema lists them. One list: what is lifted past the schema, what
 * decides the floor and what the review log shows must not differ (#4720).
 */
const REVIEWER_IMPACTS = Object.freeze(['low', 'normal', 'high']);

/**
 * The per-finding fields the gate reads itself, lifted off before schema
 * validation whatever the installed diff-review output schema says of them.
 *
 * `title` (#4371): a string is lifted; the upstream schema caps it at
 * FINDING_TITLE_MAX, so a lifted review reads the same under both. One within
 * the cap is put back; a longer one is dropped, never clipped, and
 * findingTitle() names the finding by its construction.
 *
 * `impact` (#4021): a REVIEWER_IMPACTS value is lifted and put back.
 *
 * `sites` (#4716): any value is lifted and put back as written. What an entry
 * is worth is reportedSite()'s to judge, never a reason to re-review.
 *
 * Any other `title` or `impact` value is left in place, for the validator to judge.
 */
const LIFTED_FIELDS = {
  title: { lifts: (v) => typeof v === 'string', keeps: (v) => v.length <= FINDING_TITLE_MAX },
  impact: { lifts: (v) => REVIEWER_IMPACTS.includes(v) },
  sites: {},
};

/**
 * Parse and validate the reviewer's final message. Anything that is not one
 * schema-valid document for this issue is reported with `verdict: null` —
 * and `mayMerge` treats that as not passing.
 *
 * @param {string} text
 * @param {{issue: number, schema?: object, root?: string}} opts
 *   `schema` defaults to the installed skill's `output-schema.json`.
 */
function parseReview(text, { issue, schema, root = process.cwd() } = {}) {
  const fail = (errors) => ({ tier: 3, skipped: false, ok: false, verdict: null, findings: [], errors });
  // One validator for every framework role's return (#3499): an empty reply,
  // prose, or a schema-invalid document is this reviewer's error.
  // The fields LIFTED_FIELDS names are lifted off before validation and put
  // back after: a schema with no such field would otherwise fail the document.
  let body = text;
  const lifted = Object.entries(LIFTED_FIELDS).map(([key, rule]) => {
    const out = liftFindingField(body, key, rule);
    body = out.text;
    return [key, out.values];
  });
  const checked = require('./subagent-result.js').validateResult({ role: 'idpf-diff-reviewer', text: body, schema, root });
  // #4371: a document that fails the schema is the review file's problem,
  // never the code's — tagged, so the outcome re-reviews it.
  if (!checked.ok) return { ...fail(checked.errors), error: 'tier-3-schema-invalid' };
  const doc = checked.result;
  if (doc.issue !== issue) {
    return fail([`Review is of #${doc.issue}, not #${issue}.`]);
  }
  const findings = (doc.findings || []).map((f, i) => ({
    ...f,
    ...Object.fromEntries(lifted.filter(([, values]) => values.has(i)).map(([key, values]) => [key, values.get(i)])),
  }));
  return { tier: 3, skipped: false, ok: true, verdict: doc.verdict, findings, budget: doc.budget, errors: [] };
}

// ─── Outcomes (#3141) ───

const EMOJI = { pass: '✅', warn: '⚠️', fail: '❌' };
const at = (f) => `${f.file || '(no file)'}${f.line === null || f.line === undefined ? '' : `:${f.line}`}`;

/** Whether the gate's tiers, taken together, admit the member. */
function gatePassed(tier1, tier3) {
  if (!tier1 || !tier1.ok) return false;
  if (!tier3 || tier3.skipped) return true;
  return tier3.verdict === 'pass' || tier3.verdict === 'warn';
}

/** The findings and Tier 1 failures as `file:line — evidence` lines. */
function findingLines(tier1, tier3) {
  const lines = [];
  for (const f of (tier1 && tier1.failures) || []) lines.push(`- ❌ tier-1/${f.check} — ${f.message}`);
  // A Tier 3 that produced no usable review says why (#3204), or the message
  // the implementer gets — or the halt — names no reason at all.
  if (tier3 && !tier3.skipped && tier3.ok === false) {
    for (const e of tier3.errors || []) lines.push(`- ❌ tier-3/${tier3.error || 'unreadable'} — ${e}`);
  }
  for (const f of (tier3 && tier3.findings) || []) lines.push(`- ${EMOJI[f.status] || f.status} ${f.criterion} ${at(f)} — ${f.evidence}`);
  return lines;
}

/** The orchestrator's added-mid-run roster lines (#4537), required lazily as unsweptLines is. */
const addedLinesOf = (added, addedNotStarted) => require('./concurrent-orchestration.js').addedLines(added, addedNotStarted);
/** The orchestrator's unswept line (#3223), required lazily: that module requires this one's CLI. */
const unsweptLines = (unswept) => (unswept && unswept.length ? [require('./concurrent-orchestration.js').unsweptLine(unswept)] : []);
/** #4100: the resume of the run that halted — --issues over a selection's members, else /work <root>; no removed run-shape flag (#4540). */
const resumeOf = (epic, selection, added, restored) => require('./concurrent-orchestration.js').resumeCommand({ epic, selection, added, restored });
/** `--selection N,N` → the selection's members, in order (#4100); absent → []. */
const selectionOf = (opts) => String(opts['--selection'] || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
const unsweptOf = (opts) => (opts['--unswept'] || []).map(Number).filter(Number.isInteger);

/**
 * Tier 3 errors that describe the reviewer process rather than the member's
 * code (#3222): `evaluateTier3`'s pre-parse failures, and (#4371, reversing
 * #3222's exclusion) a review file that fails schema validation — nothing in
 * the code is wrong, so a fix cycle cannot clear it.
 */
const REVIEWER_PROCESS_ERRORS = new Set(['tier-3-snapshot-changed', 'tier-3-missing', 'tier-3-stale-output', 'tier-3-wrote-outside-contract', 'tier-3-schema-invalid']);
const isReviewerProcessFailure = (tier3) => !!(tier3 && !tier3.skipped && REVIEWER_PROCESS_ERRORS.has(tier3.error));
/**
 * What failed, for a reviewer-process failure's re-review message and halt
 * report (#4371): a schema-invalid file is named as a review-file problem,
 * any other error as the reviewer's. `times` is '' or ' twice'.
 */
const reviewerFailureLead = (issue, tier3, times = '') => (tier3.error === 'tier-3-schema-invalid'
  ? `the review file for #${issue} (.tmp-gate-${issue}-tier3.json) failed schema validation${times} (${tier3.error}) — a review-file problem, not a finding in #${issue}'s code`
  : `the reviewer for #${issue} failed${times} (${tier3.error}) — a reviewer-process failure, not a finding in #${issue}'s code`);

// ─── Correctness criteria (#3907) ───
//
// Which diff-review criteria are correctness — a warn on one is a defect
// report, fixed before merge — is data, never a list here. A criterion the
// file does not list is treated as correctness and named unclassified.

const CRITERION_CLASSES_FILE = path.join('.claude', 'metadata', 'review-criterion-classes.json');
const CRITERION_CLASSES_SCHEMA = path.join('.claude', 'metadata', 'review-criterion-classes-schema.json');

/**
 * The project's criterion classes, schema-validated. NEVER THROWS: a missing,
 * unparseable or invalid file returns `ok: false` with the error and empty
 * sets, so every non-pass finding is unclassified — fix-first, reported.
 *
 * @returns {{ok: boolean, error?: string, correctness: Set<string>, process: Set<string>, codeReviewCategories: Map<string, string[]>, filedOverSites: Set<string>}}
 */
function loadCriterionClasses(root = process.cwd()) {
  const fs = require('fs');
  const empty = (error) => ({ ok: false, error, correctness: new Set(), process: new Set(), codeReviewCategories: new Map(), phrases: new Map(), filedOverSites: new Set() });
  let data;
  let schema;
  try {
    data = JSON.parse(fs.readFileSync(path.join(root, CRITERION_CLASSES_FILE), 'utf8'));
    schema = JSON.parse(fs.readFileSync(path.join(root, CRITERION_CLASSES_SCHEMA), 'utf8'));
  } catch (e) {
    return empty(`${CRITERION_CLASSES_FILE.replace(/\\/g, '/')} unreadable: ${String(e.message).split('\n')[0]}`);
  }
  try {
    const Ajv = require('ajv/dist/2020');
    const { $schema: _dialect, ...body } = schema;
    const validate = new Ajv({ allErrors: true, strict: false }).compile(body);
    if (!validate(data)) {
      return empty(`${CRITERION_CLASSES_FILE.replace(/\\/g, '/')} fails its schema: ${(validate.errors || []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`);
    }
  } catch (e) {
    return empty(`${CRITERION_CLASSES_FILE.replace(/\\/g, '/')} could not be validated: ${String(e.message).split('\n')[0]}`);
  }
  // #4021: the impact floor, schema-validated above. Absent, nothing is low
  // impact by rule.
  const impact = data.impact
    ? { proseExtensions: [...data.impact.proseExtensions], lineComments: data.impact.lineComments.map((c) => ({ ...c })), blockComments: data.impact.blockComments.map((c) => ({ ...c })) }
    : NO_IMPACT_RULE;
  const out = { ok: true, correctness: new Set(), process: new Set(), codeReviewCategories: new Map(), phrases: new Map(), filedOverSites: new Set(), impact };
  for (const c of data.criteria) {
    if (out.correctness.has(c.id) || out.process.has(c.id)) return empty(`${CRITERION_CLASSES_FILE.replace(/\\/g, '/')} lists ${c.id} twice`);
    out[c.class].add(c.id);
    out.codeReviewCategories.set(c.id, Array.isArray(c.codeReviewCategories) ? [...c.codeReviewCategories] : []);
    if (typeof c.phrase === 'string' && c.phrase.trim()) out.phrases.set(c.id, c.phrase.trim());
    if (c.filedOverSites === true) out.filedOverSites.add(c.id);
  }
  return out;
}

/**
 * Split a review's NON-PASS findings by class. A criterion in neither set is
 * correctness and its id is listed in `unclassified`, once.
 */
function classifyFindings(findings = [], classes = { correctness: new Set(), process: new Set() }) {
  const out = { correctness: [], process: [], unclassified: [] };
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || f.status === 'pass') continue;
    if (classes.process.has(f.criterion)) {
      out.process.push(f);
      continue;
    }
    out.correctness.push(f);
    if (!classes.correctness.has(f.criterion) && !out.unclassified.includes(f.criterion)) out.unclassified.push(f.criterion);
  }
  return out;
}

/**
 * Why a correctness finding is filed instead of fixed. `outsideAcs` (#4157) is
 * the reviewer's own `outsideScope: true` — outside the acceptance criteria —
 * and is filed at once; the other two are the #3907 fallback.
 */
const FILE_REASONS = {
  outsideScope: 'fixing it needs a change outside the declared scope',
  stillFlagged: 'the re-review still flags it after the fix cycle',
  outsideAcs: 'outside the acceptance criteria (reviewer)',
};

/**
 * Whether `file` lies in the declared scope: an exact or glob match
 * (scope-drift-check.js `matchesAny`), or under a declared directory. A
 * finding with no file, or an issue declaring nothing, is in scope — the fix
 * cycle is never skipped for want of a declaration.
 */
function inDeclaredScope(file, scope = []) {
  if (!file || !Array.isArray(scope) || scope.length === 0) return true;
  const f = String(file).replace(/\\/g, '/');
  if (scopeDrift.matchesAny(f, scope)) return true;
  return scope.some((p) => {
    const d = String(p).replace(/\\/g, '/');
    return d.endsWith('/') && f.startsWith(d);
  });
}

const NO_IMPACT_RULE = Object.freeze({ proseExtensions: [], lineComments: [], blockComments: [] });

/**
 * A reader of a file's lines under `root`; null when the file cannot be read,
 * or when its path is absolute or leaves `root` — the path comes from the
 * Tier 3 document, which is untrusted. An unreadable file is never low impact.
 */
function fileLinesReader(root) {
  const fs = require('fs');
  const base = path.resolve(root);
  const cache = new Map();
  return (file) => {
    if (!file || path.isAbsolute(String(file)) || /^[a-zA-Z]:/.test(String(file))) return null;
    const abs = path.resolve(base, String(file));
    const rel = path.relative(base, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!cache.has(abs)) {
      let lines = null;
      try { lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/); } catch (_e) { lines = null; }
      cache.set(abs, lines);
    }
    return cache.get(abs);
  };
}

/**
 * Whether line `n` (1-based) of `lines` is wholly comment text in the syntax
 * the rule declares for extension `ext` (#4021): it begins with a line-comment
 * prefix (not its notPrefix), or holds nothing but block-comment text and
 * whitespace — it lies inside a block, or opens or closes one, with no code
 * beside it (#4025: `/* c *\/ f();` and `end *\/ g();` are code).
 * Block state is tracked from the top of the file by a scanner that, for the
 * `/*` syntax, skips '…', "…" and `…` string literals (a template literal may
 * span lines) and stops a line at a line-comment prefix, so a delimiter inside
 * a string (`'**\/*.js'`, `${DIR}/*.md`) or after `//` opens nothing. The
 * multi-line string forms of Java, Kotlin, Swift, C#, C++ and Rust carry over
 * too (`multiLineStringOpener`, #4055), so a `/*` inside a text block,
 * verbatim or raw string never hides the code after it, and a Rust lifetime
 * opens no quote. In a
 * JS-family file (`REGEX_EXTENSIONS`) a regex literal is skipped too, so a
 * backtick or quote inside one opens no string whose carried state would
 * invert the rest of the file; a `/` reads as a regex only where an operand is
 * expected (after an operator, an opening bracket, a keyword such as
 * `return`, or at the start of the file) and the line closes it.
 */
function isCommentLine(lines, n, ext, rule) {
  if (!Array.isArray(lines) || !Number.isInteger(n) || n < 1 || n > lines.length) return false;
  const text = lines[n - 1].trim();
  const lineComments = rule.lineComments.filter((x) => x.extensions.includes(ext));
  for (const c of lineComments) {
    if (text.startsWith(c.prefix) && !(c.notPrefix && text.startsWith(c.notPrefix))) return true;
  }
  for (const b of rule.blockComments.filter((x) => x.extensions.includes(ext))) {
    const quotes = b.open === '/*' ? ['\'', '"', '`'] : [];
    const regex = b.open === '/*' && REGEX_EXTENSIONS.includes(ext);
    const state = { inside: false, quote: null, multi: null, prev: '' };
    const multi = b.open === '/*' ? ext : '';
    for (let i = 0; i < n - 1; i += 1) scanCommentLine(lines[i], state, b, quotes, lineComments, regex, multi);
    const own = scanCommentLine(lines[n - 1], state, b, quotes, lineComments, regex, multi);
    if (own.comment && !own.code) return true;
  }
  return false;
}

/** Extensions whose `/` may open a regex literal (#4025). */
const REGEX_EXTENSIONS = Object.freeze(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx']);
/** Code characters after which a `/` starts an operand, so a regex literal. */
const REGEX_PRECEDERS = '(,=:[!&|?{};+-*%<>~^';
const REGEX_KEYWORD_BEFORE = /(?:^|[^\w$])(?:return|typeof|case|in|of|void|delete|throw|yield|await|new|else|do|instanceof)\s*$/;

/**
 * The index just past a regex literal whose opening `/` is `s[i]`, flags
 * included, or -1 when the line holds no closing `/` (then it is a division).
 */
function regexLiteralEnd(s, i) {
  let inClass = false;
  for (let j = i + 1; j < s.length; j += 1) {
    const ch = s[j];
    if (ch === '\\') { j += 1; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '/') {
      let k = j + 1;
      while (k < s.length && /[a-z]/i.test(s[k])) k += 1;
      return k;
    }
  }
  return -1;
}

/** A Rust char literal ('a', '\n', '\u{1F600}', '"'); a ' not matching it is a lifetime. */
const RUST_CHAR_LITERAL = /^'(?:\\(?:u\{[0-9a-fA-F]{1,6}\}|x[0-9a-fA-F]{2}|.)|[^\\'])'/;

/**
 * The multi-line string literal that opens at `s[i]` in a file of extension
 * `ext` (#4055), or null: a Java, Kotlin, Swift or C# `"""` text block, a
 * Swift `#"…"#` extended delimiter, a C# `@"…"` verbatim string (`$@`, `@$`
 * too), a C# raw string of three or more quotes, a C++ `R"d(…)d"` raw string
 * (`.cpp`, `.hpp`, `.h`), and a Rust `r#"…"#` raw string (`br`, `cr` too) or plain `"…"`,
 * which may span lines.
 * Returns the opener's length, the closing delimiter and its escape form:
 * `backslash`, `doubled` (C# verbatim, where `""` is a quote) or `none`.
 */
function multiLineStringOpener(s, i, ext) {
  const wordBefore = i > 0 && /[\w$]/.test(s[i - 1]);
  if (ext === '.cs' && s.startsWith('"""', i)) {
    // A C# 11 raw string closes only at a run of as many quotes as opened it.
    const run = /^"+/.exec(s.slice(i))[0];
    return { length: run.length, close: run, escape: 'none' };
  }
  if (['.java', '.kt', '.swift'].includes(ext) && s.startsWith('"""', i)) {
    return { length: 3, close: '"""', escape: ext === '.kt' ? 'none' : 'backslash' };
  }
  if (ext === '.swift' && s[i] === '#' && !wordBefore) {
    const m = /^(#+)("""|")/.exec(s.slice(i));
    if (m) return { length: m[0].length, close: m[2] + m[1], escape: 'none' };
  }
  if (ext === '.cs' && !wordBefore) {
    const m = /^(?:@\$?|\$@)"/.exec(s.slice(i));
    if (m) return { length: m[0].length, close: '"', escape: 'doubled' };
  }
  if (['.cpp', '.hpp', '.h'].includes(ext) && !wordBefore) {
    // A C++11 raw string R"delim( … )delim", with any encoding prefix.
    const m = /^(?:u8|u|U|L)?R"([^()\\\s"]{0,16})\(/.exec(s.slice(i));
    if (m) return { length: m[0].length, close: `)${m[1]}"`, escape: 'none' };
  }
  if (ext === '.rs') {
    if (s[i] === '"') return { length: 1, close: '"', escape: 'backslash' };
    if (!wordBefore) {
      // `br` byte and `cr` C-string (Rust 1.77) raw forms too (#4086).
      const m = /^[bc]?r(#*)"/.exec(s.slice(i));
      if (m) return { length: m[0].length, close: `"${m[1]}`, escape: 'none' };
    }
  }
  return null;
}

/**
 * Scan one line for block-comment syntax `b`, carrying `state` (`inside` a
 * block; `quote`, an open string literal; `multi`, an open multi-line string;
 * `prev`, the last code character) across lines. With `regex`, a regex
 * literal is skipped whole; `ext` names the language whose multi-line string
 * forms are recognized (#4055). Returns whether the line carried any code
 * (non-whitespace outside a comment) and any comment. A '…' or "…" literal
 * ends at the line's end; a `…` literal and a multi-line string carry over.
 */
function scanCommentLine(line, state, b, quotes, lineComments, regex, ext = '') {
  const s = String(line);
  let code = false;
  let comment = state.inside;
  if (state.quote && state.quote !== '`') state.quote = null;
  if (state.quote || state.multi) code = true;
  let i = 0;
  while (i < s.length) {
    if (state.inside) {
      const at = s.indexOf(b.close, i);
      if (at === -1) return { code, comment: true };
      state.inside = false;
      i = at + b.close.length;
      continue;
    }
    if (state.multi) {
      const { close, escape } = state.multi;
      if (escape === 'backslash' && s[i] === '\\') { i += 2; continue; }
      if (escape === 'doubled' && s.startsWith('""', i)) { i += 2; continue; }
      if (s.startsWith(close, i)) { state.multi = null; state.prev = '"'; i += close.length; continue; }
      i += 1;
      continue;
    }
    if (state.quote) {
      const ch = s[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === state.quote) { state.quote = null; state.prev = ch; }
      i += 1;
      continue;
    }
    if (s.startsWith(b.open, i)) { state.inside = true; comment = true; i += b.open.length; continue; }
    const lc = lineComments.find((c) => s.startsWith(c.prefix, i) && !(c.notPrefix && s.startsWith(c.notPrefix, i)));
    if (lc) return { code, comment: true };
    const ch = s[i];
    const ml = ext ? multiLineStringOpener(s, i, ext) : null;
    if (ml) { state.multi = { close: ml.close, escape: ml.escape }; code = true; i += ml.length; continue; }
    if (ext === '.rs' && ch === '\'') {
      // A Rust char literal is skipped whole; any other ' is a lifetime, plain code.
      const lit = RUST_CHAR_LITERAL.exec(s.slice(i));
      code = true; state.prev = '\''; i += lit ? lit[0].length : 1;
      continue;
    }
    if (quotes.includes(ch)) { state.quote = ch; code = true; i += 1; continue; }
    if (regex && ch === '/' && (state.prev === '' || REGEX_PRECEDERS.includes(state.prev) || REGEX_KEYWORD_BEFORE.test(s.slice(0, i)))) {
      const end = regexLiteralEnd(s, i);
      if (end !== -1) { code = true; state.prev = 'a'; i = end; continue; }
    }
    if (!/\s/.test(ch)) { code = true; state.prev = ch; }
    i += 1;
  }
  if (state.quote && state.quote !== '`') state.quote = null;
  return { code, comment };
}

/**
 * A finding's impact (#4021): the reviewer's own `impact` field when the Tier 3
 * document carries one — `high` is never `low`, whatever its file or line
 * (#4720) — otherwise the parent-side rule of
 * review-criterion-classes.json `impact` — a prose file, or a cited line that
 * is wholly comment text in its file's own syntax and whose comment block does
 * not immediately precede the code it documents (#4265, `documentsCode`), is
 * `low`; everything else `normal`. `fileLines(file)` returns the file's lines,
 * or null.
 */
function findingImpact(finding, { rule, fileLines } = {}) {
  if (finding && REVIEWER_IMPACTS.includes(finding.impact)) return { impact: finding.impact, source: 'reviewer' };
  const r = rule || NO_IMPACT_RULE;
  const file = finding && finding.file ? String(finding.file).replace(/\\/g, '/') : '';
  const ext = path.posix.extname(file).toLowerCase();
  if (file && r.proseExtensions.includes(ext)) return { impact: 'low', source: 'rule', why: 'prose file' };
  const lines = file && typeof fileLines === 'function' ? fileLines(file) : null;
  if (isCommentLine(lines, finding.line, ext, r) && !documentsCode(lines, finding.line, ext, r)) return { impact: 'low', source: 'rule', why: 'comment or documentation line' };
  return { impact: 'normal', source: 'rule' };
}

/**
 * A line that only closes a block: brackets and separators (`}`, `});`, `]`,
 * `),`), a shell or Ruby keyword closer (`fi`, `done`, `esac`, `end`), or a
 * markup closing tag (`</div>`). A comment before one documents nothing.
 * Tested after `stripTrailingComment`, so a closer may carry a trailing
 * comment in its file's own syntax (#4275).
 */
const CLOSING_ONLY = /^(?:[)\]}]+|fi|done|esac|end|<\/[\w:.-]+>)[;,]?$/;

/**
 * `text` without a trailing comment in `ext`'s own syntax (#4275), trimmed:
 * a line comment (`} // end if`, `fi  # end`, honoring its notPrefix) or a
 * same-line block comment (`});  /* done *\/`, `</div> <!-- x -->`) with
 * nothing but another comment after it. A block comment followed by code, or
 * a comment syntax the extension does not use (`} # x` in `.js`), is left in
 * place, so the line is not read as only a closer. Used for the closer test
 * alone: a code line with a trailing comment stays code.
 */
function stripTrailingComment(text, ext, rule) {
  const lineComments = rule.lineComments.filter((x) => x.extensions.includes(ext));
  const blocks = rule.blockComments.filter((x) => x.extensions.includes(ext));
  // `s` with its comment tail, found at or after `from`, removed.
  const strip = (s, from) => {
    for (let i = from; i < s.length; i += 1) {
      if (lineComments.some((c) => s.startsWith(c.prefix, i) && !(c.notPrefix && s.startsWith(c.notPrefix, i)))) return s.slice(0, i).trim();
      const b = blocks.find((x) => s.startsWith(x.open, i));
      if (!b) continue;
      const end = s.indexOf(b.close, i + b.open.length);
      const rest = end === -1 ? '' : s.slice(end + b.close.length).trim();
      return rest === '' || strip(rest, 0) === '' ? s.slice(0, i).trim() : s;
    }
    return s;
  };
  return strip(String(text).trim(), 1);
}

/**
 * Whether the comment block holding line `n` immediately precedes the code it
 * documents (#4265): the first line after the block's last comment line is
 * code — not blank, not the end of the file, not only a block closer. A
 * reviewer often cites the JSDoc above a faulty function, so that comment is
 * read as the function it describes; a free-standing comment (a blank line or
 * a closing bracket after it) keeps the #4021 low-impact floor.
 */
function documentsCode(lines, n, ext, rule) {
  let next = n + 1;
  while (next <= lines.length && isCommentLine(lines, next, ext, rule)) next += 1;
  if (next > lines.length) return false;
  const text = lines[next - 1].trim();
  return text !== '' && !CLOSING_ONLY.test(stripTrailingComment(text, ext, rule));
}

/**
 * The always-protected paths, or null when they cannot be read — an unknown
 * list expands nothing, so every out-of-scope finding files as before.
 */
function protectedPathsOf(protectedPaths, root) {
  if (protectedPaths === null) return null;
  if (Array.isArray(protectedPaths)) return protectedPaths;
  try {
    return scopeDrift.loadProtectedPaths(path.join(root, '.claude', 'metadata', 'scope-drift-protected-paths.json'));
  } catch (_e) {
    return null;
  }
}

/**
 * The review fix-cycle limit (#4117, #4340): the top-level `reviewCycles`,
 * passed in by the CLI in every mode (resolved default 2); a library caller
 * that passes none gets 1. A value outside 1–5 is 1 — never an unbounded
 * loop, never zero cycles.
 */
const cycleLimit = (n) => (Number.isInteger(n) && n >= 1 && n <= 5 ? n : 1);

/** The halt reports' count of spent cycles (#4117): "one fix cycle" or "N fix cycles". */
const cyclesSpent = (n) => (n <= 1 ? 'one fix cycle' : `${n} fix cycles`);

/** What the fix message says one more fail does (#4117). */
const nextFailNote = (cycle, limit, last) => (cycle < limit ? 'a further fail buys the next fix cycle' : last);

/**
 * What a Tier 3 `warn` asks for once its findings are classified (#3907) and
 * weighed (#4021). Null for anything but a readable warn. Otherwise:
 *   admit — no normal-impact correctness finding: as before, with any
 *           low-impact one listed in `notFiled`, never filed;
 *   fix   — a normal correctness finding the cycle can reach, no cycle spent:
 *           in the declared scope, or in its own file outside it (#4021) —
 *           named in `expandedScope` — unless that file is always-protected
 *           or another running member declares it (those are in `toFile`, filed by this review, #4729);
 *   file  — the fallback: a finding the cycle cannot reach is filed
 *           `outsideScope`, one it reached but did not clear `stillFlagged`.
 * A normal finding the reviewer marks `outsideScope: true` — outside the
 * issue's acceptance criteria (#4157) — is set aside first: filed `outsideAcs`,
 * never fixed, and it never spends a cycle. The flag is a disposition hint
 * only; it changes no severity and no verdict.
 * A normal finding on `minimize-records.json` (#4233), under any criterion,
 * is listed in `restamp`: only the parent's `record` stamp after merge-back
 * can clear it (#3999), so it is never fixed and never filed — when the
 * review carries the plan's `restamp` note (#4243); without one it is
 * dispositioned like any other finding.
 * Low-impact findings never trigger the cycle and are never filed. "Normal"
 * above is every finding that is not low, a reviewer's `high` included
 * (#4720). The order is fixed — no prompt chooses between fix and file.
 *
 * `protectedPaths` (`[{pattern}]`; null when unreadable — nothing expands),
 * `peerScopes` (the paths the other running members declare; null when any
 * member's declaration could not be read — nothing expands) and `fileLines`
 * (file → its lines, or null) are injected; absent, the protected list comes from `root` (the gate's, never a member's worktree, which the member could edit) and lines from `linesRoot` (the reviewed tree).
 */
function correctnessDisposition({ tier3, classes, fixCycles = 0, reviewCycles = 1, declaredScope = [], protectedPaths, peerScopes = [], fileLines, root = process.cwd(), linesRoot } = {}) {
  if (!tier3 || tier3.skipped || tier3.ok === false || tier3.verdict !== 'warn') return null;
  const cls = classifyFindings(tier3.findings, classes);
  const base = { correctness: cls.correctness, process: cls.process, unclassified: cls.unclassified };
  const readLines = fileLines || fileLinesReader(linesRoot || root);
  const weighed = cls.correctness.map((finding) => ({ finding, ...findingImpact(finding, { rule: classes && classes.impact, fileLines: readLines }) }));
  const notFiled = weighed.filter((w) => w.impact === 'low').map(({ finding, source, why }) => ({ finding, source, ...(why ? { why } : {}) }));
  // #4233: a normal finding on the minimize record only the parent's restamp
  // after merge-back can clear — never fixed, never filed, under any criterion.
  // #4243: only when the review carries the plan's restamp note.
  const isParentsRecord = (f) => recordIsParents(tier3) && isMinimizeRecord(f.file);
  const restamp = weighed.filter((w) => w.impact !== 'low' && isParentsRecord(w.finding)).map(({ finding }) => ({ finding, note: RESTAMP_NOTE }));
  const allNormal = weighed.filter((w) => w.impact !== 'low' && !isParentsRecord(w.finding)).map((w) => w.finding);
  // #4157: outside the ACs (the reviewer's flag) is filed, never fixed.
  const outsideAcs = allNormal.filter((f) => f.outsideScope === true).map((finding) => ({ finding, reason: FILE_REASONS.outsideAcs }));
  const normal = allNormal.filter((f) => f.outsideScope !== true);
  if (!allNormal.length) return { action: 'admit', ...base, toFix: [], toFile: [], notFiled, restamp, expandedScope: [] };

  const prot = protectedPathsOf(protectedPaths, root);
  // Unknown means strict: an unreadable protected list or peer set expands nothing.
  const peers = peerScopes === null ? null : (Array.isArray(peerScopes) ? peerScopes : []);
  const expandable = (f) => {
    if (!f.file || !prot || !peers) return false;
    const file = String(f.file).replace(/\\/g, '/');
    if (scopeDrift.matchesAny(file, prot.map((p) => (p && typeof p === 'object' ? p.pattern : p)))) return false;
    return !(peers.length && inDeclaredScope(file, peers));
  };
  const inside = normal.filter((f) => inDeclaredScope(f.file, declaredScope));
  const expanded = normal.filter((f) => !inDeclaredScope(f.file, declaredScope) && expandable(f));
  const unreachable = normal.filter((f) => !inDeclaredScope(f.file, declaredScope) && !expandable(f));
  const reachable = [...inside, ...expanded];
  const expandedScope = [...new Set(expanded.map((f) => String(f.file).replace(/\\/g, '/')))];
  const outsideScope = [...outsideAcs, ...unreachable.map((finding) => ({ finding, reason: FILE_REASONS.outsideScope }))];
  if (fixCycles < cycleLimit(reviewCycles) && reachable.length) {
    return { action: 'fix', ...base, toFix: reachable, expanded, expandedScope, toFile: outsideScope, notFiled, restamp };
  }
  return {
    action: 'file', ...base, toFix: [], expanded: [], expandedScope: [], notFiled, restamp,
    toFile: [...outsideScope, ...reachable.map((finding) => ({ finding, reason: FILE_REASONS.stillFlagged }))],
  };
}

/**
 * The findings a review that does not admit files or logs at once (#4729):
 * those no fix cycle takes — outside the acceptance criteria, outside the
 * scope the cycle can reach, or low impact, flagged `outsideScope` or not
 * (#4731) — as `{ toFile, notFiled }`. Read from the warn findings and the low
 * correctness fails (#4790) whatever the verdict: any other `fail` finding is
 * always fixed, so it is never one of them. `options` are
 * correctnessDisposition()'s.
 */
function heldAtReview({ tier3, classes, root = process.cwd(), ...options } = {}) {
  const none = { toFile: [], notFiled: [] };
  if (!tier3 || tier3.skipped || tier3.ok === false) return none;
  const cls = classes || loadCriterionClasses(root);
  const candidates = (tier3.findings || []).filter((f) => f && (f.status === 'warn' || isLowCorrectnessFail(f, cls)));
  if (!candidates.length) return none;
  const disp = correctnessDisposition({ ...options, root, classes: cls, tier3: { ...tier3, verdict: 'warn', findings: candidates }, fixCycles: 0 });
  return { toFile: disp.toFile, notFiled: disp.notFiled };
}

/** A decision that does not admit, carrying its held findings (#4729), if any. */
const withHeld = (decision, held) => (held.toFile.length || held.notFiled.length ? { ...decision, held } : decision);

/** The fix message's split for a review with no correctness disposition: held findings are named apart (#4729). */
const heldLines = (tier1, tier3, held) => {
  // A low-impact one (`notFiled`) is logged, so it is not the cycle's either.
  const apart = new Set([...held.toFile, ...held.notFiled].map((t) => t.finding));
  if (!apart.size) return { fix: findingLines(tier1, tier3), filed: [] };
  return dispositionLines(tier1, { toFix: (tier3.findings || []).filter((f) => !apart.has(f)), toFile: held.toFile });
};

/** The comment's `### Left to the parent's restamp` section, or none (#4233). */
const restampLines = (restamp = []) => (restamp.length
  ? ['', "### Left to the parent's restamp", RESTAMP_NOTE, ...restamp.map((r) => `- ${mdAt(r.finding)} — ${String(r.finding.evidence || '').replace(/\n/g, ' ')}`)]
  : []);

/** The comment's `### Not filed (low impact)` section, or none (#4021). */
const lowImpactLines = (notFiled = []) => (notFiled.length
  ? ['', '### Not filed (low impact)', ...notFiled.map((n) => `- ${mdAt(n.finding)} — ${String(n.finding.evidence || '').replace(/\n/g, ' ')} (${n.source === 'reviewer' ? 'reviewer: low impact' : n.why || 'low impact'})`)]
  : []);

/**
 * A correctness fix cycle's message lines (#4159), from the disposition's
 * split rather than every finding: `fix` holds the Tier 1 failures and the
 * `toFix` findings, for the fix instruction; `filed` names each `toFile`
 * finding with its reason under a line saying it is filed or logged, not fixed, so the
 * implementer never spends the cycle on an outside-the-ACs finding.
 */
function dispositionLines(tier1, disp) {
  const fix = findingLines(tier1, { findings: disp.toFix || [] });
  const filed = (disp.toFile || []).map(({ finding: f, reason }) => `- ${EMOJI[f.status] || f.status} ${f.criterion} ${at(f)} — ${f.evidence} — filed, not fixed: ${reason}`);
  return { fix, filed: filed.length ? ['Filed or logged, not fixed — leave these unchanged in this cycle:', ...filed] : [] };
}

/** The fix message's lines naming each path the cycle may expand into (#4021). */
const expansionLines = (paths = []) => (paths.length
  ? [`Scope expanded for this fix cycle only (#4021): ${paths.map((p) => `\`${p}\``).join(', ')} — outside the declared scope, but the file a correctness finding names. Change it only to fix that finding.`]
  : []);

/** The run report's line naming unclassified criteria, or none. */
const unclassifiedLines = (ids = []) => (ids.length ? [`Unclassified criteria, treated as correctness (fix-first): ${ids.join(', ')} — classify them in ${CRITERION_CLASSES_FILE.replace(/\\/g, '/')}.`] : []);

/**
 * The structured comment the parent posts on the sub-issue when a member
 * merges (#3141): every tier's result and every finding, so the review is
 * on the record where the issue is.
 */
function formatFindingsComment({ issue, tier1, tier3, fixCycles = 0, notFiled = [], restamp = [] } = {}) {
  const verdict = !tier3 || tier3.skipped ? (tier1 && tier1.ok ? 'pass' : 'fail') : (tier3.verdict || 'fail');
  const lines = [`## Merge-Back Review — #${issue}`, '', `Verdict: **${verdict}**${fixCycles > 0 ? ` (after ${fixCycles} fix cycle${fixCycles === 1 ? '' : 's'})` : ''}`];
  lines.push(`Tier 1: **${tier1 && tier1.ok ? 'pass' : 'fail'}**`);
  // #4158: a reuse is named, never a silent skip.
  if (tier1 && tier1.suiteReuse && tier1.suiteReuse.reused) lines.push(tier1.suiteReuse.message);
  if (!tier3 || tier3.skipped) {
    lines.push(`Tier 3 skipped${tier3 && tier3.reason ? ` (${tier3.reason})` : ''}${tier3 && tier3.message ? `: ${tier3.message}` : ''}`);
  } else {
    lines.push(`Tier 3: **${tier3.verdict}**${tier3.ok === false ? ' (document invalid)' : ''}`);
  }
  const findings = findingLines(tier1, tier3);
  if (findings.length) lines.push('', '### Findings', ...findings);
  lines.push(...lowImpactLines(notFiled), ...restampLines(restamp));
  // #4021: paths the fix cycle followed a correctness finding into.
  const expanded = (tier1 && tier1.scope && tier1.scope.expanded) || [];
  if (expanded.length) lines.push('', '### Scope expanded by the fix cycle', ...expanded.map((p) => `- \`${p}\``));
  // Advisory per issue (#2520), but recorded (#3272): nothing else says a member strayed.
  const outside = ((tier1 && tier1.scope && tier1.scope.violations) || []).filter((v) => v.reason === 'outside-declared-scope');
  if (outside.length) lines.push('', '### Outside declared scope (advisory)', ...outside.map((v) => `- \`${v.path || v.file}\``));
  // #4090: each GitHub mutation the implementer guard refused, by command.
  const refused = (tier1 && tier1.ghRefusals) || [];
  if (refused.length) {
    lines.push('', '### GitHub mutations refused in the implementer run (#4090)',
      ...refused.map((r) => `- \`${r.command}\`${r.source ? ` (${r.source})` : ''}`),
      '', 'Each was refused before it reached GitHub. A refusal from a script, not the hook, can mean a committed test runs it unmocked — check before the sweep runs it unguarded.');
  }
  return lines.join('\n');
}

/**
 * The one admission rule (#3935), shared by `decideOutcome` and `mayMerge` so
 * the two can never disagree: the tiers must pass (`gatePassed`), and a warn's
 * correctness disposition (#3907) must not be `fix` — `admit` and the filing
 * fallback `file` both merge. `cycles` is the fix-cycle count after the
 * compaction adjustment. A fail review's minimize-record findings are split
 * off first (#4233, `recordSplit`), and a fail left with only low correctness
 * fails is judged as a warn (#4790), so both callers judge the same review.
 */
function admission({ tier1, tier3: reviewed, cycles = 0, reviewCycles = 1, classes, root = process.cwd(), protectedPaths, peerScopes = [], fileLines, lineRoot } = {}) {
  const split = splitRecordFailFindings(reviewed);
  const recordSplit = { ...split, tier3: demoteLowFailVerdict(split.tier3, classes, root) };
  const tier3 = recordSplit.tier3;
  // #3907: a warn is classified before it is admitted — a correctness finding
  // gets the fix cycle, or the filing fallback once that cycle is spent.
  // #4021: weighed by impact, and reachable in its own file outside the scope.
  const disp = tier1 && tier1.ok && tier3 && tier3.verdict === 'warn'
    ? correctnessDisposition({
      tier3, classes: classes || loadCriterionClasses(root), fixCycles: cycles, reviewCycles, declaredScope: (tier1.scope && tier1.scope.declaredScope) || [],
      protectedPaths, peerScopes, fileLines, root, linesRoot: lineRoot || root,
    })
    : null;
  return { admitted: gatePassed(tier1, tier3) && !(disp && disp.action === 'fix'), disp, recordSplit };
}

/** The correctness fields every outcome carries (#3907, #4021). */
const correctnessFieldsOf = (disp) => (disp
  ? { correctness: disp.correctness, unclassified: disp.unclassified, toFile: disp.toFile, notFiled: disp.notFiled || [], restamp: disp.restamp || [], expanded: disp.expanded || [], expandedScope: disp.expandedScope || [] }
  : { correctness: [], unclassified: [], toFile: [], notFiled: [], restamp: [], expanded: [], expandedScope: [] });

/** The correctness fields with the fail path's record findings (#4233) ahead of the warn path's. */
const withRecordSplit = (fields, recordSplit) => ({ ...fields, restamp: [...recordSplit.restamp, ...fields.restamp] });

/**
 * What the parent does with a member's gate result (#3141):
 *   pass/warn → `merge`, with the comment to post;
 *   fail, no cycle used → `send-findings` to the SAME implementer, its
 *     worktree intact, every tier to re-run once;
 *   fail, cycle used → `halt`: files and lines, worktree kept, never merged.
 * A resume after compaction counts the re-run as the one cycle.
 *
 * A reviewer-PROCESS failure with a passing Tier 1 (#3222) is not a finding
 * in the member's code, so it never reaches the implementer: the first is
 * `re-review` (the parent re-snapshots and re-spawns the reviewer in the same
 * slot; the fix-cycle count is left as it was), the second (`reviewRetries`
 * 1) is a `halt` attributed to the reviewer.
 *
 * `unswept` (#3223): members a --nonstop run already moved to in_review with
 * no sweep yet; every halt here names them, as merge-back's does (#3202).
 *
 * `peerScopes` (#4021): the paths the other running members of the group
 * declare — the fix cycle never expands into one. `fileLines` reads a cited
 * line for the impact rule; absent, it reads the member's worktree.
 */
function decideOutcome({ member = {}, tier1, tier3, fixCycles = 0, reviewCycles = 1, reviewRetries = 0, resumedFromCompaction = false, epic, selection = [], added = [], addedNotStarted = [], restored = [], unswept = [], classes, root = process.cwd(), protectedPaths, peerScopes = [], fileLines, recordedScope = [] } = {}) {
  const cycles = resumedFromCompaction ? Math.max(fixCycles, 1) : fixCycles;
  const limit = cycleLimit(reviewCycles);
  const issue = member.issue;
  const lineRoot = member.worktreePath ? path.resolve(root, member.worktreePath) : root;
  const { admitted, disp, recordSplit } = admission({ tier1, tier3, cycles, reviewCycles: limit, classes, root, protectedPaths, peerScopes, fileLines, lineRoot });
  // #4233: the rest of the outcome reads the review without its record findings.
  tier3 = recordSplit.tier3;
  const correctnessFields = withRecordSplit(correctnessFieldsOf(disp), recordSplit);
  if (admitted) {
    return { action: 'merge', issue, fixCycles: cycles, ...correctnessFields, comment: { issue, body: formatFindingsComment({ issue, tier1, tier3, fixCycles: cycles, notFiled: correctnessFields.notFiled, restamp: correctnessFields.restamp }) } };
  }
  const findings = findingLines(tier1, tier3);
  // #4729: what no fix cycle takes is filed or logged by this review.
  const held = heldAtReview({ tier3, classes, root, declaredScope: (tier1 && tier1.scope && tier1.scope.declaredScope) || [], protectedPaths, peerScopes, fileLines, linesRoot: lineRoot });
  // #4117: a Tier 1 that failed only for an environmental reason, already
  // retried once inside runTier1, is not a finding in the member's code: it
  // halts on the environment and never spends — or reaches — the fix cycle.
  const t1Failures = (tier1 && tier1.failures) || [];
  if (tier1 && !tier1.ok && t1Failures.length && t1Failures.every((f) => f.environmental) && !(tier3 && tier3.verdict === 'fail')) {
    const report = [
      `Halted: Tier 1 for #${issue} failed for an environmental reason on its run and its one retry — not a finding in #${issue}'s code; the fix cycle was not spent on it.`,
      ...findings.map((l) => `  ${l}`),
      `  Worktree kept: ${member.worktreePath}${member.branch ? ` (${member.branch})` : ''} — never merged.`,
      ...unsweptLines(unswept),
      ...addedLinesOf(added, addedNotStarted),
      `  Resume: once the condition clears (memory, file handles, a crashed runtime), re-run tier1 and outcome for #${issue} with the same --fix-cycles, or ${resumeOf(epic, selection, added, restored)}.`,
    ].join('\n');
    return withHeld({ action: 'halt', issue, attributedTo: 'environment', fixCycles: cycles, worktreeKept: member.worktreePath, findings, report }, held);
  }
  if (tier1 && tier1.ok && isReviewerProcessFailure(tier3)) {
    if (reviewRetries === 0) {
      // The stray paths travel as data (#3226), so the parent can report and
      // clear them before re-snapshotting — never absorb them into the baseline.
      const stray = tier3.error === 'tier-3-wrote-outside-contract' && Array.isArray(tier3.outsideContract) ? { outsideContract: [...tier3.outsideContract] } : {};
      const message = `Re-review: ${reviewerFailureLead(issue, tier3)}; re-spawn the reviewer once with the same request (its prompt and description, and its model and effort when present), the fix cycle unspent.`;
      return { action: 're-review', issue, fixCycles: cycles, reviewRetry: 1, error: tier3.error, findings, message, ...stray };
    }
    const schemaInvalid = tier3.error === 'tier-3-schema-invalid';
    const report = [
      schemaInvalid
        ? `Halted: ${reviewerFailureLead(issue, tier3, ' twice')}; the implementer's fix cycle was not spent on it.`
        : `Halted: the Tier 3 reviewer for #${issue} failed twice (${tier3.error}) — a reviewer-process failure, not a finding in #${issue}'s code; the implementer's fix cycle was not spent on it.`,
      ...findings.map((l) => `  ${l}`),
      `  Worktree kept: ${member.worktreePath}${member.branch ? ` (${member.branch})` : ''} — never merged.`,
      ...unsweptLines(unswept),
      ...addedLinesOf(added, addedNotStarted),
      schemaInvalid
        ? `  Resume: check the schema errors above in the review file, then ${resumeOf(epic, selection, added, restored)}.`
        : `  Resume: check what wrote outside the reviewer's contract (or why no review was written), then ${resumeOf(epic, selection, added, restored)}.`,
    ].join('\n');
    return { action: 'halt', issue, attributedTo: 'reviewer', worktreeKept: member.worktreePath, findings, report };
  }
  // #4117: a scope-declared fail the member's own fix needed is bookkeeping,
  // not a code defect — re-reviewed with the paths declared, no cycle spent.
  const recovered = scopeRecoveryPaths({ tier1, tier3, protectedPaths, peerScopes, recordedScope, classes, root });
  if (recovered.length) {
    return withHeld({ action: 're-review', issue, fixCycles: cycles, scopeRecovery: true, expandedScope: recovered, findings }, held);
  }
  if (cycles < limit) {
    // #4159: a correctness warn lists what the cycle fixes; filed findings are named apart.
    const split = disp && disp.action === 'fix' ? dispositionLines(tier1, disp) : heldLines(tier1, tier3, held);
    const message = [
      `Merge-Back Review findings for #${issue} — fix cycle ${cycles + 1} of ${limit}`,
      ...split.fix,
      ...(disp && disp.toFix.length ? [`The verdict is warn, but ${disp.toFix.length} finding${disp.toFix.length === 1 ? ' is' : 's are'} on a correctness criterion: fix ${disp.toFix.length === 1 ? 'it' : 'them'} before merge (#3907).`] : []),
      ...expansionLines(correctnessFields.expandedScope),
      ...unclassifiedLines(correctnessFields.unclassified),
      `Fix these in your worktree (${member.worktreePath}) and commit each fix as \`Refs #${issue} — <what>\`. Do not push, do not merge, do not move the issue. Reply when done; every tier re-runs once, and ${nextFailNote(cycles + 1, limit, 'a second fail halts the run')}.`,
      ...split.filed,
    ].join('\n');
    return withHeld({ action: 'send-findings', issue, to: member.agent, worktreePath: member.worktreePath, fixCycle: cycles + 1, rerunAllTiers: true, findings, ...correctnessFields, message }, held);
  }
  const report = [
    `Halted: Merge-Back Review Gate failed for #${issue} after ${cyclesSpent(cycles)}${resumedFromCompaction ? ' (resumed after compaction — the resumed re-run was the cycle)' : ''}.`,
    '  Findings (file:line):',
    ...findings.map((l) => `  ${l}`),
    `  Worktree kept: ${member.worktreePath}${member.branch ? ` (${member.branch})` : ''} — never merged.`,
    ...unsweptLines(unswept),
    ...addedLinesOf(added, addedNotStarted),
    `  Resume: fix in the kept worktree, then ${resumeOf(epic, selection, added, restored)}.`,
  ].join('\n');
  return withHeld({ action: 'halt', issue, worktreeKept: member.worktreePath, findings, report }, held);
}

/**
 * The paths a `scope-declared` fail can be recovered for (#4117), or `[]`.
 *
 * Recoverable only when Tier 1 passed, the review's verdict is `fail`, every
 * `fail`-status finding (a low correctness one aside, #4790) is on
 * `scope-declared`, and each one names a file
 * that (a) the member's own commits changed (`tier1.scope.touched`), (b) is
 * not always-protected, (c) no other running member declares, and (d) was
 * not already carried to a re-review (`recordedScope`, the fix record's
 * expandedScope) — so a reviewer that flags the same path again is a real
 * fail, never a loop. An unreadable protected list or peer set (null)
 * recovers nothing: unknown means strict, as for #4021's expansion. Pure.
 */
function scopeRecoveryPaths({ tier1, tier3, protectedPaths, peerScopes = [], recordedScope = [], classes, root = process.cwd() } = {}) {
  if (!tier1 || !tier1.ok || !tier3 || tier3.skipped || tier3.ok === false || tier3.verdict !== 'fail') return [];
  const cls = classes || loadCriterionClasses(root);
  const failing = (tier3.findings || []).filter((f) => f && f.status === 'fail' && !isLowCorrectnessFail(f, cls));
  if (!failing.length || failing.some((f) => f.criterion !== 'scope-declared' || !f.file)) return [];
  const prot = protectedPathsOf(protectedPaths, root);
  if (!prot || peerScopes === null) return [];
  const norm = (p) => String(p).replace(/\\/g, '/');
  const touched = new Set(((tier1.scope && tier1.scope.touched) || []).map(norm));
  const carried = new Set((Array.isArray(recordedScope) ? recordedScope : []).map(norm));
  const patterns = prot.map((p) => (p && typeof p === 'object' ? p.pattern : p));
  const peers = Array.isArray(peerScopes) ? peerScopes : [];
  const files = [...new Set(failing.map((f) => norm(f.file)))];
  const ok = files.every((file) => touched.has(file) && !carried.has(file)
    && !scopeDrift.matchesAny(file, patterns) && !(peers.length && inDeclaredScope(file, peers)));
  return ok ? files : [];
}

/**
 * Carry a recovered scope-declared path to the re-review (#4117): union it
 * into the fix record's `expandedScope`, which the Tier 3 prompt (planTier3,
 * #4083) and Tier 1's re-run (#4021) both read. The issue body is never
 * edited — that would make the issue's review stale.
 */
function recordScopeRecovery({ root = process.cwd(), issue, paths = [], head = 'HEAD' } = {}) {
  const fs = require('fs');
  const prior = readFixRecord(root, issue) || { issue, reviewedHead: null, head, findings: [] };
  const expandedScope = [...new Set([...(Array.isArray(prior.expandedScope) ? prior.expandedScope : []), ...paths])];
  fs.writeFileSync(path.join(root, fixRecordFile(issue)), JSON.stringify({ ...prior, expandedScope }, null, 2) + '\n');
  return expandedScope;
}

/**
 * Whether `sha` has a parent (#3625): a root commit has none, so `sha~1` does
 * not resolve. A git failure keeps the parent assumed — the range as before.
 */
function hasParent(git, sha) {
  try {
    return String(git(['rev-list', '--parents', '-n', '1', sha]) || '').trim().split(/\s+/).length > 1;
  } catch (_e) {
    return true;
  }
}

/**
 * What commit `sha` did to issue N's own review log (#4792): `logs`, the log
 * paths it added or changed, and `only`, whether it did nothing else. A commit
 * git cannot list, a merge commit (no paths listed) and a deleted log are
 * never `only`, so each is reviewed. `files` is every path it changed (#4790).
 */
function reviewLogChanges(git, sha, issue) {
  let raw;
  try {
    raw = String(git(['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', '--root', sha]) || '');
  } catch (_e) {
    return { logs: [], only: false, files: [] };
  }
  const entries = raw.split(/\r?\n/).filter(Boolean).map((l) => l.split('\t'));
  const logs = entries.filter(([status, file]) => (status === 'A' || status === 'M') && isReviewLogOf(issue, file)).map(([, file]) => file);
  return { logs, only: logs.length > 0 && logs.length === entries.length, files: entries.map(([, file]) => file) };
}

/**
 * Sequential /work's independent review (#3457) — Tier 3 without a worktree.
 * The range is the issue's own `Refs #N` commits since `base` (the branch's
 * merge-base), oldest first; other issues' commits can fall inside it, so the
 * commits are named to the reviewer too. Skips are reported, never passes:
 * `--no-review`, `workReview` off, no commits to review, and an absent
 * diff-review skill. `workReview` is the resolved mode (`always` | `off`);
 * the same in every /work mode (#4340). A commit that only adds or changes
 * the issue's own review log is not reviewed (#4792): the gate wrote the file
 * and has it committed, and it is in no issue's Files to modify.
 *
 * @param {{issue: number, body: string, base: string, git: Function,
 *   workReview?: string, noReview?: boolean,
 *   skillPresent?: boolean, charterPath?: string, root?: string,
 *   briefContext?: {domains: string[], frameworkPath: string}}} input
 *   `root` (string) is the project whose framework-config.json supplies the
 *   prompt's domains and frameworkPath when no `briefContext` is injected.
 */
function planSequentialReview({ issue, body = '', base, git, workReview = 'always', noReview = false, skillPresent, charterPath = 'CHARTER.md', root = process.cwd(), briefContext, tier3Reviewed = null } = {}) {
  const skip = (reason, message) => ({ tier: 3, skipped: true, reason, message });
  if (noReview) return skip('no-review', `Review skipped for #${issue}: --no-review was passed.`);
  if (workReview === 'off') return skip('work-review-off', `Review skipped for #${issue}: framework-config.json workReview is off.`);
  const { issueRefGrepPattern } = require('./issue-ref-match.js');
  const refsSince = (from) => String(git(['log', '--reverse', `--grep=${issueRefGrepPattern(issue)}`, '--format=%H', `${from}..HEAD`]) || '')
    .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const all = refsSince(base);
  if (!all.length) return skip('no-commits', `Review skipped for #${issue}: no Refs #${issue} commits since ${base}, so there is nothing to review.`);
  // #4539: the Merge-Back Review Gate's Tier 3 already reviewed the Refs #N
  // commits in its recorded range (memberBase..member tip) in this /work
  // invocation. Every other Refs #N commit is left to review: one added after
  // it (a Step 4c/4f fix after merge-back), and one already on the branch
  // before the worktree was cut, which is an ancestor of the tip but outside
  // Tier 3's range.
  const record = tier3Reviewed && tier3Reviewed.reviewedHead && tier3Reviewed.reviewedBase ? tier3Reviewed : null;
  const covered = new Set(record ? String(git(['log', '--reverse', `--grep=${issueRefGrepPattern(issue)}`, '--format=%H', `${record.reviewedBase}..${record.reviewedHead}`]) || '')
    .split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []);
  // #4792: nor is one that only adds or changes the gate's own review log.
  const uncovered = all.filter((c) => !covered.has(c)).map((sha) => ({ sha, ...reviewLogChanges(git, sha, issue) }));
  const commits = uncovered.filter((c) => !c.only).map((c) => c.sha);
  const gateLogs = [...new Set(uncovered.flatMap((c) => c.logs))];
  const logOnly = commits.length < uncovered.length ? `only adds the review gate's own work-review log (${gateLogs.join(', ')})` : null;
  let tier3Covered = null;
  if (record) {
    const head = String(record.reviewedHead).slice(0, 12);
    const base0 = String(record.reviewedBase).slice(0, 12);
    if (!commits.length) {
      return skip('tier3-reviewed', `Review skipped for #${issue}: the Merge-Back Review Gate's Tier 3 reviewed its Refs #${issue} commits in ${base0}..${head} in this /work invocation (verdict ${record.verdict || 'unknown'}), and every Refs #${issue} commit since ${base} is in that range${logOnly ? ` or ${logOnly}` : ''}, so Step 4g does not review them again.`);
    }
    tier3Covered = { reviewedBase: record.reviewedBase, reviewedHead: record.reviewedHead, verdict: record.verdict || null, note: `The commits in ${base0}..${head} were reviewed at Tier 3 (verdict ${record.verdict || 'unknown'}); Step 4g reviews only the ${commits.length} Refs #${issue} commit${commits.length === 1 ? '' : 's'} outside that range.` };
  }
  if (!commits.length) return skip('no-commits', `Review skipped for #${issue}: every Refs #${issue} commit since ${base} ${logOnly}, so there is nothing to review.`);
  const filesToModify = scopeDrift.parseDeclaredScope(body).paths;
  const range = `${hasParent(git, commits[0]) ? `${commits[0]}~1` : base}..${commits[commits.length - 1]}`;
  const tier3 = planTier3({
    issue, acceptanceCriteria: extractAcceptanceCriteria(body).items.map((i) => i.text), filesToModify,
    // #4083: a sequential re-review after a scope-expanding fix cycle names the expansion too.
    expandedScope: recordedExpandedScope(root, issue),
    range, commits, charterPath, skillPresent, ...briefOf(briefContext, root), root, gateLogs,
    // #4790: the records are matched against what the commits changed.
    changedFiles: uncovered.filter((c) => !c.only).flatMap((c) => c.files),
    // #4548: the reviewer judges the ACs against the branch, not the partial range.
    tier3Covered: tier3Covered ? { ...tier3Covered, branchBase: base } : null,
  });
  if (tier3.skipped) return skip(tier3.reason, `Review skipped for #${issue}: the diff-review skill is not installed.`);
  return { ...tier3, range, commits, runPaths: filesToModify, ...(tier3Covered ? { tier3Covered } : {}) };
}

/** The Tier 3 reviewed-head record of issue N (#4539), written by `outcome` when it admits a reviewed merge. */
const tier3ReviewedFile = (n) => `.tmp-gate-${n}-tier3-reviewed.json`;

/**
 * Record the range a Tier 3 review that ran covered (#4539) — the member
 * branch tip and the base tier3-plan reviewed from (memberBase(), the merge
 * base of HEAD and the branch, which outcome still sees before merge-back) —
 * once `outcome` admits the merge, for Step 4g's review-plan in the same /work
 * invocation. Returns `{ file, reviewedHead, reviewedBase }`, or `{ warning }`
 * when either cannot be resolved or written — no record, so Step 4g reviews
 * in full.
 */
function writeTier3Reviewed({ root, issue, git, branch, verdict, invocation = null, workRoot = null }) {
  try {
    const reviewedHead = String(git(['rev-parse', branch]) || '').trim();
    // The same SHA form review-plan reads back (BASE_SHA_PATTERN), so a
    // written record is never one readTier3Reviewed must ignore.
    if (!BASE_SHA_PATTERN.test(reviewedHead)) throw new Error(`git rev-parse ${branch} returned no commit SHA`);
    const reviewedBase = memberBase({ git, trackerTip: null, branch });
    if (typeof reviewedBase !== 'string' || !BASE_SHA_PATTERN.test(reviewedBase)) throw new Error(`git merge-base HEAD ${branch} returned no commit SHA`);
    const record = { issue, reviewedHead, reviewedBase, verdict, invocation: invocation ? invocation.id : null, ...(Number.isInteger(workRoot) ? { workRoot } : {}) };
    require('fs').writeFileSync(path.join(root, tier3ReviewedFile(issue)), JSON.stringify(record, null, 2) + '\n');
    return { file: tier3ReviewedFile(issue), reviewedHead, reviewedBase };
  } catch (e) {
    return { warning: `${tier3ReviewedFile(issue)} was not written (${String((e && e.message) || e).trim()}); Step 4g will review #${issue}'s commits in full` };
  }
}

/**
 * The Tier 3 reviewed-head record review-plan may rely on (#4539): `null`
 * when there is none (an inline run, a skipped Tier 3), `{ record }` when it
 * is this invocation's and its head is an ancestor of HEAD, else
 * `{ ignored }` naming why — any doubt reviews every commit.
 */
function readTier3Reviewed({ root, issue, invocation = null, git }) {
  const file = tier3ReviewedFile(issue);
  let text;
  try {
    text = require('fs').readFileSync(path.join(root, file), 'utf8');
  } catch (_e) {
    return null;
  }
  const ignored = (why) => ({ file, ignored: `${file} ${why}, so Step 4g reviews every Refs #${issue} commit` });
  let record;
  try {
    record = JSON.parse(text);
  } catch (_e) {
    return ignored('is unreadable');
  }
  if (!record || typeof record.reviewedHead !== 'string' || !BASE_SHA_PATTERN.test(record.reviewedHead)) return ignored('names no reviewed head');
  if (typeof record.reviewedBase !== 'string' || !BASE_SHA_PATTERN.test(record.reviewedBase)) return ignored('names no Tier 3 range base');
  if (!record.invocation || !invocation) return ignored('carries no /work invocation this run can match');
  if (record.invocation !== invocation.id) return ignored(`is from another /work invocation (${record.invocation}; this one is ${invocation.id})`);
  try {
    git(['merge-base', '--is-ancestor', record.reviewedHead, 'HEAD']);
  } catch (_e) {
    return ignored(`names ${record.reviewedHead.slice(0, 12)}, not an ancestor of HEAD`);
  }
  return { file, record };
}

/** The review's comment on the issue (#3457): verdict and every finding. */
function formatReviewComment({ issue, tier3, fixCycles = 0, notFiled = [], restamp = [] }) {
  const lines = [`## Work Review — #${issue}`, '', `Verdict: **${tier3.verdict}**${fixCycles > 0 ? ` (after ${fixCycles} fix cycle${fixCycles === 1 ? '' : 's'})` : ''}`];
  const findings = findingLines(null, tier3);
  if (findings.length) lines.push('', '### Findings', ...findings);
  lines.push(...lowImpactLines(notFiled), ...restampLines(restamp));
  return lines.join('\n');
}

const POST_REVIEW_FIX_HEADING = '### Post-review fixes (--nonstop)';
const POST_REVIEW_FIX_TABLE = ['| Commit | Failure | Fix | Re-review |', '|---|---|---|---|'];

/**
 * Record one post-review fix in a `## Work Review` comment body (#4035): a
 * --nonstop sweep fix committed after the member's review passed. The section
 * is added once; each commit gets one row, updated in place when recorded
 * again (its re-review result arrives after the fix). Pure.
 *
 * @param {string} body
 * @param {{commit: string, failure: string, detail?: string|null, rereview?: string|null}} fix
 * @returns {string}
 */
function appendPostReviewFix(body, { commit, failure, detail = null, rereview = null }) {
  const cell = (v) => String(v).replace(/\|/g, '/').replace(/\r?\n/g, ' ');
  const row = `| ${cell(commit)} | ${cell(failure)} | ${detail ? cell(detail) : '—'} | ${rereview ? cell(rereview) : 'pending'} |`;
  // A body edited in the web UI comes back CRLF; a trailing \r would hide the heading.
  const lines = String(body || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n');
  const at = lines.indexOf(POST_REVIEW_FIX_HEADING);
  if (at === -1) return [...lines, '', POST_REVIEW_FIX_HEADING, '', ...POST_REVIEW_FIX_TABLE, row].join('\n');
  const existing = lines.findIndex((l, i) => i > at && l.startsWith(`| ${cell(commit)} |`));
  if (existing !== -1) {
    lines[existing] = row;
    return lines.join('\n');
  }
  let end = at + 1;
  while (end < lines.length && (lines[end] === '' || lines[end].startsWith('|'))) end++;
  while (end > at + 1 && lines[end - 1] === '') end--;
  lines.splice(end, 0, row);
  return lines.join('\n');
}

/**
 * A review-outcome decision over --nonstop post-review fix commits (#4035):
 * marked `postReviewFix`, its comment headed as that review, and a halt
 * reported as the second review-gate fail it is.
 */
function asPostReviewFixDecision(decision, issue) {
  const out = { ...decision, postReviewFix: true };
  if (out.comment && typeof out.comment.body === 'string') {
    out.comment = { ...out.comment, body: out.comment.body.replace(`## Work Review — #${issue}`, `## Work Review — #${issue} (post-review fix)`) };
  }
  if (out.action === 'halt') {
    out.report = `Post-review fix for #${issue} failed its re-review: a second review-gate fail halts the --nonstop run.${out.report ? `\n${out.report}` : ''}`;
  }
  return out;
}

/**
 * The newest `## Work Review — #N` comment among `comments` ({body, url}, as
 * `gh issue view --json comments` returns them), with its numeric id from the
 * url; null when the issue has none (#4035).
 */
function latestWorkReviewComment(comments, issue) {
  // The member's own review, never a post-review-fix re-review comment: the
  // record and its later --rereview update must land on the same comment.
  const heading = new RegExp(`^## Work Review — #${issue}(?!\\d)(?! \\(post-review fix\\))`);
  const hits = (Array.isArray(comments) ? comments : []).filter((c) => c && heading.test(String(c.body || '')));
  if (!hits.length) return null;
  const c = hits[hits.length - 1];
  const m = String(c.url || '').match(/#issuecomment-(\d+)/);
  return { id: m ? Number(m[1]) : null, url: c.url || null, body: String(c.body) };
}

/**
 * What sequential /work does with the review (#3457), on the gate's terms:
 * pass/warn → `proceed`, with the findings comment to post; a first fail →
 * `fix` (one fix cycle, then a re-review); a second fail → `halt` before
 * in_review. A reviewer-process failure re-reviews once without spending the
 * fix cycle, then halts on the reviewer (#3222). A skip proceeds, reported.
 */
function decideReviewOutcome({ issue, tier3, fixCycles = 0, reviewCycles = 1, reviewRetries = 0, classes, declaredScope = [], root = process.cwd(), protectedPaths, peerScopes = [], fileLines } = {}) {
  if (!tier3 || tier3.skipped) {
    return { action: 'proceed', issue, skipped: true, reason: tier3 && tier3.reason, comment: null, report: (tier3 && tier3.message) || `Review skipped for #${issue}.` };
  }
  const limit = cycleLimit(reviewCycles);
  // #4233: a record finding never reaches a fix cycle on a fail verdict either.
  const recordSplit = splitRecordFailFindings(tier3);
  // #4790: a fail on low correctness findings alone takes the warn path.
  tier3 = demoteLowFailVerdict(recordSplit.tier3, classes, root);
  // #3907: a correctness warn is fixed first, and filed only when the fix
  // cycle cannot reach it or did not clear it. #4021: the same disposition as
  // the Merge-Back Review Gate — scope expansion and the impact floor.
  const disp = tier3.verdict === 'warn'
    ? correctnessDisposition({ tier3, classes: classes || loadCriterionClasses(root), fixCycles, reviewCycles: limit, declaredScope, protectedPaths, peerScopes, fileLines, root })
    : null;
  const correctnessFields = withRecordSplit(correctnessFieldsOf(disp), recordSplit);
  if (tier3.verdict === 'pass' || (tier3.verdict === 'warn' && disp && disp.action !== 'fix')) {
    return { action: 'proceed', issue, verdict: tier3.verdict, fixCycles, ...correctnessFields, comment: { issue, body: formatReviewComment({ issue, tier3, fixCycles, notFiled: correctnessFields.notFiled, restamp: correctnessFields.restamp }) } };
  }
  // #4729: what no fix cycle takes is filed or logged by this review.
  const held = heldAtReview({ tier3, classes, root, declaredScope, protectedPaths, peerScopes, fileLines });
  if (disp && disp.action === 'fix') {
    // #4159: only the toFix findings sit under the fix instruction; filed ones are named apart.
    const split = dispositionLines(null, disp);
    const message = [
      `Work Review findings for #${issue} — fix cycle ${fixCycles + 1} of ${limit}`,
      ...split.fix,
      `The verdict is warn, but ${disp.toFix.length} finding${disp.toFix.length === 1 ? ' is' : 's are'} on a correctness criterion: fix ${disp.toFix.length === 1 ? 'it' : 'them'} before in_review (#3907).`,
      ...expansionLines(disp.expandedScope),
      ...unclassifiedLines(disp.unclassified),
      `Fix each in a \`Refs #${issue} — <what>\` commit, re-run the sweep, then re-review; a correctness finding the re-review still flags is filed as a bug, and a fail halts before in_review.`,
      ...split.filed,
    ].join('\n');
    return withHeld({ action: 'fix', issue, fixCycle: fixCycles + 1, rereview: true, findings: findingLines(null, tier3), ...correctnessFields, message }, held);
  }
  const findings = findingLines(null, tier3);
  if (isReviewerProcessFailure(tier3)) {
    if (reviewRetries === 0) {
      const message = `Re-review: ${reviewerFailureLead(issue, tier3)}; re-spawn the reviewer once with the same request (its prompt and description, and its model and effort when present), the fix cycle unspent.`;
      return { action: 're-review', issue, fixCycles, reviewRetry: 1, error: tier3.error, findings, message };
    }
    return {
      action: 'halt', issue, attributedTo: 'reviewer', findings,
      report: [`Halted before in_review: ${reviewerFailureLead(issue, tier3, ' twice')}; the fix cycle was not spent on it.`, ...findings.map((l) => `  ${l}`)].join('\n'),
    };
  }
  if (fixCycles < limit) {
    const split = heldLines(null, tier3, held);
    const message = [`Work Review findings for #${issue} — fix cycle ${fixCycles + 1} of ${limit}`, ...split.fix, `Fix each in a \`Refs #${issue} — <what>\` commit, re-run the sweep, then re-review; ${nextFailNote(fixCycles + 1, limit, 'a second fail halts before in_review')}.`, ...split.filed].join('\n');
    return withHeld({ action: 'fix', issue, fixCycle: fixCycles + 1, rereview: true, findings, restamp: correctnessFields.restamp, message }, held);
  }
  return withHeld({
    action: 'halt', issue, findings,
    report: [`Halted before in_review: the review of #${issue} failed again after ${cyclesSpent(fixCycles)}.`, '  Findings (file:line):', ...findings.map((l) => `  ${l}`), `  Resume: fix, commit Refs #${issue}, then /work ${issue}.`].join('\n'),
  }, held);
}

// ─── Correctness fix cycle: record and filing fallback (#3907) ───
//
// The fix action writes a fix record — each correctness finding and the head
// it was found at. When the gate later admits, the record becomes a
// `### Correctness fix cycle` section of the comment posted on the issue: per
// finding, its fixing commits and the re-review's result. A finding the cycle
// could not reach or did not clear is filed through file-issue.js first, and
// its number goes in the same section; a filing that fails is never admitted.

/** The fix record of issue N, a top-level gate file of the member. */
const fixRecordFile = (n) => `.tmp-gate-${n}-fix-record.json`;

const sameFinding = (a, b) => !!(a && b && a.criterion === b.criterion && String(a.file || '') === String(b.file || ''));
/** Whether two findings carry the same reviewer `outsideScope` flag (#4160). */
const sameOutsideScope = (a, b) => (a.outsideScope === true) === (b.outsideScope === true);
/** Whether two findings say the same thing, whitespace aside (#4722). */
const sameEvidence = (a, b) => String(a.evidence || '').replace(/\s+/g, ' ').trim() === String(b.evidence || '').replace(/\s+/g, ' ').trim();
/**
 * Pair each earlier finding with at most one later finding on the same
 * criterion and file, so two findings of one criterion in one file are never
 * conflated. A pair with the same evidence ranks first, so a repeat in the same
 * words is never lost to a nearer or same-flag finding (#4722); then flag-aware
 * (#4160): a pair whose reviewer `outsideScope` flags differ ranks after every
 * same-flag pair; then the nearest line, since a fix moves lines.
 * Returns a Map from the earlier finding to its later match (absent: no match).
 */
function pairFindings(earlier = [], later = []) {
  const lineOf = (f) => (Number.isInteger(f && f.line) ? f.line : null);
  const candidates = [];
  earlier.forEach((e, i) => later.forEach((l, j) => {
    if (!sameFinding(e, l)) return;
    const a = lineOf(e);
    const b = lineOf(l);
    const textMismatch = sameEvidence(e, l) ? 0 : 1;
    const flagMismatch = sameOutsideScope(e, l) ? 0 : 1;
    candidates.push({ i, j, textMismatch, flagMismatch, d: a === null || b === null ? Number.MAX_SAFE_INTEGER : Math.abs(a - b) });
  }));
  candidates.sort((x, y) => x.textMismatch - y.textMismatch || x.flagMismatch - y.flagMismatch || x.d - y.d || x.i - y.i || x.j - y.j);
  const usedE = new Set();
  const usedL = new Set();
  const out = new Map();
  for (const c of candidates) {
    if (usedE.has(c.i) || usedL.has(c.j)) continue;
    usedE.add(c.i);
    usedL.add(c.j);
    out.set(earlier[c.i], later[c.j]);
  }
  return out;
}

/** Lines between two findings of one file; further than any where either has no line or they differ. */
const lineApart = (a, b) => (normFile(a.file) === normFile(b.file) && Number.isInteger(a.line) && Number.isInteger(b.line) ? Math.abs(a.line - b.line) : Number.MAX_SAFE_INTEGER);

/**
 * pairFindings() of a fix cycle's findings (`earlier`) with a later review's,
 * once the records have taken theirs (#4729). `repeatsOf(f)` names the records
 * f repeats. A record takes f — no cycle finding is then paired with it — only
 * where it fits f better than each of them, one finding per record. Doubt goes
 * to the cycle finding: one still flagged is never listed as fixed.
 */
function pairBesideRecords(earlier, later, repeatsOf) {
  const fitsBetter = (r, p, f) => {
    // `p` restates `r`: one finding under both.
    if ((p.restates || []).includes(r.id) || isRecordOf(r, p)) return false;
    if (sameEvidence(p, f) !== sameEvidence(r, f)) return sameEvidence(r, f);
    if ((lineApart(p, f) === 0) !== (lineApart(r, f) === 0)) return lineApart(r, f) === 0;
    return !sameOutsideScope(p, f) || lineApart(r, f) < lineApart(p, f);
  };
  const claims = later.flatMap((f) => repeatsOf(f)
    .filter((r) => earlier.every((p) => !sameFinding(p, f) || fitsBetter(r, p, f)))
    .map((r) => ({ r, f })));
  claims.sort((x, y) => lineApart(x.r, x.f) - lineApart(y.r, y.f));
  const used = new Set();
  const taken = new Set();
  for (const { r, f } of claims) {
    if (used.has(r) || taken.has(f)) continue;
    used.add(r);
    taken.add(f);
  }
  return pairFindings(earlier, later.filter((f) => !taken.has(f)));
}

// ─── Findings already filed or logged (#4729) ───
//
// A finding has no ID, so the fix record keeps each filed or logged one's
// criterion, file, line, evidence and where it went, under an `id` and the
// stamp of the review that raised it. A re-run of that review files and logs
// nothing twice. A later review's finding is a repeat only on a checked word:
// the same file, criterion and wording, or the parent session's `repeatOf`.
// Line distance proves nothing: everything else is filed or logged, naming any
// record near it. A missed repeat costs a duplicate, a false one a bug.

/** The stamp of one review: a re-run reads the same review file, a later review another. */
const reviewStamp = (tier3) => sha256(JSON.stringify([(tier3 && tier3.range) || null,
  ((tier3 && tier3.findings) || []).map((f) => [f.criterion, f.file || null, f.line === undefined ? null : f.line, f.status, f.evidence])])).slice(0, 16);

/** Whether `record` records this very finding (#4722: the evidence tells two at one line apart). */
const isRecordOf = (record, f) => record.criterion === f.criterion && String(record.file || '') === String(f.file || '')
  && record.line === lineOrNull(f.line) && sameEvidence(record, f);

/** A record's name in the fix record, which a classification's `repeatOf` gives. */
const recordId = (review, f) => `rec-${sha256(JSON.stringify([review || null, f.criterion, f.file || null, lineOrNull(f.line), f.evidence || ''])).slice(0, 8)}`;

const findingKey = (f) => JSON.stringify([f.criterion, f.file || null, lineOrNull(f.line), f.evidence || '']);

/** Whether `f` says what `record` says, of its file and criterion: a repeat wherever it now sits. */
const inSameWords = (record, f) => record.criterion === f.criterion && normFile(record.file) === normFile(f.file) && sameEvidence(record, f);

/** Whether `f` lies within GROUP_LINE_WINDOW lines of `record` in its file: named with it, never a repeat for that. */
const isNear = (record, f) => !!normFile(f.file) && normFile(record.file) === normFile(f.file)
  && Number.isInteger(record.line) && Number.isInteger(f.line) && Math.abs(record.line - f.line) <= GROUP_LINE_WINDOW;

/** Whether a classification entry gives a `repeatOf`; whether it quotes `evidence` (a blank one quotes none). */
const claimsRepeat = (c) => !!c && typeof c === 'object' && c.repeatOf !== undefined && c.repeatOf !== null;
const quotesEvidence = (c) => c.evidence !== undefined && c.evidence !== null && String(c.evidence).trim() !== '';

/** The records a `repeatOf` names: by `id`, or a filed one by its issue number. */
function recordsNamed(records, value) {
  const number = /^#?\d+$/.test(String(value)) ? Number(String(value).replace('#', '')) : null;
  return records.filter((r) => (number === null ? r.id === value : r.number === number));
}

/**
 * The classifications' `repeatOf` entries (#4729) against `findings`, this
 * review's, and `earlier`, the records of earlier reviews: `named` maps a
 * findingKey to the records it repeats, `refused` says why each other entry
 * was not honored. An entry applies to one finding, the one at its criterion,
 * file and line — picked by its `evidence` where it gives one, and it must
 * where two sit there. Anything uncertain is refused: the finding is then
 * filed or logged like any other.
 */
function repeatsByClassification(classifications, findings, earlier) {
  const claims = new Map();
  const refused = [];
  for (const c of Array.isArray(classifications) ? classifications : []) {
    if (!claimsRepeat(c)) continue;
    const refuse = (why) => refused.push(`repeatOf ${JSON.stringify(c.repeatOf)} for ${findingAt(c)} not honored: ${why}`);
    const here = findings.filter((f) => f.criterion === c.criterion && normFile(f.file) === normFile(c.file) && lineOrNull(f.line) === lineOrNull(c.line));
    const meant = quotesEvidence(c) ? here.filter((f) => sameEvidence(f, c)) : here;
    const records = ['string', 'number'].includes(typeof c.repeatOf) ? recordsNamed(earlier, c.repeatOf) : [];
    if (!here.length) refuse('it matches no finding of this review');
    else if (!meant.length) refuse('its `evidence` is that of no finding there');
    else if (meant.length > 1) refuse('it matches more than one finding; give the `evidence` of the one it means');
    else if (!records.length) refuse('it names no record of an earlier review');
    else {
      const key = findingKey(meant[0]);
      claims.set(key, [...(claims.get(key) || []), { records, refuse }]);
    }
  }
  const named = new Map();
  for (const [key, list] of claims) {
    // Two entries naming different records for one finding settle nothing.
    if (new Set(list.map((x) => JSON.stringify(x.records.map(recordRef)))).size > 1) list.forEach((x) => x.refuse('the entries for that finding name different records'));
    else named.set(key, list[0].records);
  }
  return { named, refused };
}

const numberText = (n) => (Number.isInteger(n) ? `#${n}` : '(number not reported — check the board)');
/** Where a record went, as a finding naming it says it: the issue, or the log file. */
const recordRef = (r) => ({ criterion: r.criterion, file: r.file, line: r.line, ...(r.log ? { log: r.log } : { number: r.number }) });
const refText = (r) => `${r.log ? `the log entry in \`${r.log}\`` : numberText(r.number)} (${findingAt(r)})`;

/** The comment's section naming each repeat beside what it repeats, or none (#4729). */
const repeatLines = (repeats = []) => (repeats.length
  ? ['', '### Repeats of findings already filed or logged',
    'None was filed or logged again: each has the file, criterion and words of the recorded finding, or the parent session\'s classification names it.',
    ...repeats.map((r) => `- ${mdAt(r)} — ${String(r.evidence || '').replace(/\n/g, ' ')} — repeat of ${r.of.map(refText).join(', ')}`)]
  : []);

const findingAt = (f) => `${f.criterion} ${at(f)}`;
const mdAt = (f) => `${f.criterion} \`${f.file || '(no file)'}\`${f.line === null || f.line === undefined ? '' : `:${f.line}`}`;

/**
 * `Refs #N` commits between the head a finding was found at and `head` that
 * touch its file — the fixing commits. `head` is HEAD on the sequential path
 * and the member branch on the concurrent one. A git failure is no commits.
 */
function fixingCommits({ git, issue, from, head = 'HEAD', file }) {
  if (!from || !file) return [];
  const { issueRefGrepPattern } = require('./issue-ref-match.js');
  try {
    return String(git(['log', '--format=%H', `--grep=${issueRefGrepPattern(issue)}`, `${from}..${head}`, '--', file]) || '')
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch (_e) {
    return [];
  }
}

/**
 * The marker a fallback-filed bug carries in its body, read by
 * issue-duplicates.js so `/code-review --diff` reports the finding as
 * `already filed #N` instead of filing it again.
 */
function formatFindingMarker({ issue, finding, categories = [] }) {
  const line = Number.isInteger(finding.line) ? finding.line : null;
  const lineEnd = Number.isInteger(finding.lineEnd) ? finding.lineEnd : line;
  const payload = { from: issue, file: finding.file || null, criterion: finding.criterion, lines: line === null ? null : [line, lineEnd], categories };
  return `<!-- review-finding: ${JSON.stringify(payload)} -->`;
}

/** The longest title buildFindingBug() gives a filed finding, before file-issue.js adds its `[Bug]: ` prefix (#4039). */
const FINDING_TITLE_MAX = 120;
/** The lead of a title whose criterion has neither a phrase nor a name: never the bare id (#4039). */
const FINDING_TITLE_GENERIC = 'Unresolved review finding';

/**
 * Each diff-review criterion's human-readable `name`, from the imported
 * skill's review-criteria.json. NEVER THROWS: unreadable is an empty map.
 */
function loadCriterionNames(root = process.cwd()) {
  const fs = require('fs');
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'skills', 'diff-review', 'review-criteria.json'), 'utf8'));
    const out = new Map();
    for (const c of (Array.isArray(data.criteria) ? data.criteria : [])) {
      if (c && typeof c.id === 'string' && typeof c.name === 'string' && c.name.trim()) out.set(c.id, c.name.trim());
    }
    return out;
  } catch (_e) {
    return new Map();
  }
}

/** `text` cut to at most `max` characters at a word boundary, marked `…` when cut. */
function clipAtWord(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  if (max < 2) return '';
  const room = s.slice(0, max - 1);
  const space = room.lastIndexOf(' ');
  const cut = (space > 0 ? room.slice(0, space) : '').replace(/[\s,;:—-]+$/, '');
  return cut ? `${cut}…` : '';
}

/**
 * A filed finding's title, in plain language (#4039): the criterion's phrase
 * (else its review-criteria.json name, else a generic lead — never the bare
 * id), the file basename and line, then the evidence's first sentence or
 * clause cut at a word boundary, all within FINDING_TITLE_MAX.
 * A reviewer-written `finding.title` (#4324), whitespace collapsed, is used
 * instead when it is non-empty and within FINDING_TITLE_MAX; one over the
 * limit falls back to the construction, never clipped.
 */
function findingTitle({ finding, phrase = null, name = null }) {
  const own = typeof finding.title === 'string' ? finding.title.replace(/\s+/g, ' ').trim() : '';
  if (own && own.length <= FINDING_TITLE_MAX) return own;
  const lead = String(phrase || name || FINDING_TITLE_GENERIC).trim();
  const head = lead.charAt(0).toUpperCase() + lead.slice(1);
  const base = finding.file ? String(finding.file).replace(/\\/g, '/').split('/').filter(Boolean).pop() : null;
  const loc = base ? `${base}${Number.isInteger(finding.line) ? `:${finding.line}` : ''}` : null;
  let title = clipAtWord(loc ? `${head}: ${loc}` : head, FINDING_TITLE_MAX);
  const first = String(finding.evidence || '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?;])\s+/)[0].replace(/[.;]$/, '');
  const room = FINDING_TITLE_MAX - title.length - 3;
  const ev = first && room > 10 ? clipAtWord(first, room) : '';
  if (ev) title = `${title} — ${ev}`;
  return title;
}

// ─── Every site of a cross-site finding (#4705) ───
//
// A finding carries one file and line. Its other sites are the reviewer's
// `sites` (#4716) or, for a finding with no such field, those read from the
// free-text evidence. Which criteria are filed over every site is data:
// `filedOverSites` in review-criterion-classes.json.

/** The `:line` or `:start-end` of a reference. */
const LINE_NUMBER = /:(\d+)[-–]?(\d*)/g;

/** A line number ending a text: what follows it is a column, not a reference. */
const ENDS_IN_LINE_NUMBER = /:\d+[-–]?\d*$/;

/** The path token ending a text, and any quotes or `**` closing after it; an apostrophe between letters is part of the path. */
const PATH_TOKEN = /(?<![\p{L}\p{M}\p{N}_$@+.\-/\\()[\]])((?:[\p{L}\p{M}\p{N}_$@+.\-/\\()[\]]|(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}]))+)((?:`|"|'|\*\*)*)$/u;

/** A markdown link's text, before the parentheses holding its path. */
const LINK_TEXT = /^\[?[^[\]()]*\](?=\()/;

/** `token` from after its last bracket or parenthesis left open: that one is the sentence's, a closed pair a route segment's. */
function afterUnclosed(token) {
  const open = [];
  for (let i = 0; i < token.length; i++) {
    if (token[i] === '(' || token[i] === '[') open.push(i);
    else if (token[i] === ')' || token[i] === ']') open.pop();
  }
  return open.length ? token.slice(open[open.length - 1] + 1) : token;
}

/** Whether the parenthesis opening `text` is the one its last character closes. */
function isWrappedInParentheses(text) {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return false;
  }
  return true;
}

/** `name` without the parentheses around the whole of it. */
function withoutParentheses(name) {
  let inner = name;
  while (isWrappedInParentheses(inner)) inner = inner.slice(1, -1);
  return inner;
}

/** `token` without the sentence's brackets: a markdown link's text, one left open, a closing one it never opened, parentheses around the whole. */
function unwrapped(token) {
  const count = (text, re) => (text.match(re) || []).length;
  let name = afterUnclosed(token).replace(LINK_TEXT, '');
  while (/[)\]]$/.test(name) && count(name, /[)\]]/g) > count(name, /[([]/g)) name = name.slice(0, -1);
  return withoutParentheses(name);
}

/** The text inside the double quotes, backticks or `**` that `text` ends with — the innermost, parentheses around them aside — or null. */
function closedSpan(text) {
  let rest = text;
  let span = null;
  for (;;) {
    const bare = rest.replace(/\)+$/, '');
    const mark = /(\*\*|"|`)$/.exec(bare)?.[1];
    if (!mark) return span;
    const end = bare.length - mark.length;
    const open = bare.lastIndexOf(mark, end - mark.length);
    const inner = open < 0 ? '' : bare.slice(open + mark.length, end);
    if (!inner || inner !== inner.trim()) return span;
    span = rest = inner;
  }
}

/**
 * The path text of a reference whose line number stands inside the delimiters
 * closing in `after`, or null. It is one word: text holding a space there is a
 * phrase or a command (`see a.js:2`), not a delimited path.
 */
function enclosingSpan(before, after) {
  const mark = /^(\*\*|"|`)/.exec(after.replace(/^:\d+/, '').replace(/^\)+/, ''))?.[1];
  const open = mark ? before.lastIndexOf(mark) : -1;
  if (open < 0) return null;
  const inner = before.slice(open + mark.length);
  return inner && !/\s/.test(inner) ? inner : null;
}

/**
 * The `path` text of a delimited reference, spaces included, `before` its colon
 * and `after` its line number, and whether the span is a `phrase` whatever is on
 * disk: one holding another reference, a time or a URL. Null when undelimited.
 */
function delimitedPath(before, after) {
  const span = closedSpan(before) ?? enclosingSpan(before, after);
  if (span === null) return null;
  return { path: withoutParentheses(span.replace(LINK_TEXT, '')), phrase: /:\d|:\/\//.test(span) };
}

/** A path with forward slashes and no leading ./ */
const repoPath = (f) => normFile(f).replace(/^(?:\.\/)+/, '');

/** Files commonly kept with no extension: each, delimited, is a site even where the root does not hold it yet, as on a member branch. */
const EXTENSIONLESS_FILE = /^(?:Dockerfile|Containerfile|Makefile|Jenkinsfile|Procfile|Rakefile|Gemfile|Vagrantfile|Brewfile|Justfile|Caddyfile|CODEOWNERS|LICENSE|NOTICE|README)$/;

/** A last label that makes a bare dotted name, unless a dotfile, a host (`api.github.com:443`); none is a common source file extension. */
const HOST_SUFFIX = /\.(?:com|net|org|io|ai|co|gov|edu|local|localhost|internal|lan|cloud|uk|de|fr|eu|us|jp|cn|nl)$/i;

/** Whether `file`, a name read from a finding's evidence, is a file inside `root`; a path leaving it is never looked at. */
function isFileUnder(root, file) {
  const base = path.resolve(root);
  const abs = path.resolve(base, file);
  if (!abs.startsWith(base + path.sep)) return false;
  try {
    return require('fs').statSync(abs).isFile();
  } catch (_e) {
    return false;
  }
}

/**
 * Whether the path of a delimited reference, which the root need not hold, names
 * a file. With a directory, its last name holds a letter. A bare name is a file
 * the root holds, a known extensionless one, a dotfile, or has an extension that
 * does not make it a host.
 */
function isSitePath(file, root) {
  if (file.includes('/')) return /\/[^/]*\p{L}[^/]*$/u.test(file);
  return EXTENSIONLESS_FILE.test(file) || (/\.[A-Za-z]\w*$/.test(file) && (file.startsWith('.') || !HOST_SUFFIX.test(file))) || isFileUnder(root, file);
}

// A path may hold a space or another character PATH_TOKEN does not, so a token
// can be the tail of a name. A delimited path is read whole, unless only a path
// it ends with is on disk; an undelimited one is listed only as a file the root
// holds, never guessed from its words (#4711).

/**
 * Where a path may begin: at a word, or just after the bracket or markup that
 * opens one inside a word (`](docs/My Guide.md`) — but not after a quote or
 * apostrophe a letter runs into, which is part of a name.
 */
const PATH_START = /(?<=^|[ \t([<`*]|(?<![\p{L}\p{M}\p{N}_])["'])[^ \t]/gu;

/** How far before a reference, in characters, the start of its path is looked for. */
const PATH_REACH = 1024;

/** A character that carries a name on, so a token right after it is that name's tail. */
const GLUED = /(?:[}~%#&]|[\p{L}\p{M}\p{N}_]["'’])$/u;

/** A drive letter, which a path beginning with a separator has lost. */
const DRIVE = /(?<![\p{L}\p{N}])[A-Za-z]:$/u;

/**
 * Whether a directory precedes the word after `text`: of the words before it,
 * back to one that ends a name or a clause (an extension, a line number,
 * punctuation) or is a URL, one holds a separator (`docs/My `, `docs/old My `).
 * A whole word in parentheses ends nothing: a name may hold one (`My (v2)`).
 */
function followsDirectory(text) {
  // The lookbehind keeps a long run of openers that does not end the text from backtracking.
  const words = text.replace(/(?<![([<`*"'])[([<`*"']+$/, '').replace(/(?<=[ \t])\([^()]*\)(?=[ \t])/g, '').split(/[ \t]+/);
  if (words.pop() !== '') return false;
  while (words.length) {
    const word = words.pop();
    if (word.includes('://') || /\.[A-Za-z]\w*$|:\d[\d\-–]*$|[,;:.!?)\]}>"'’`*]$/.test(word)) return false;
    if (/[/\\]/.test(word)) return true;
  }
  return false;
}

/**
 * The token of an undelimited reference ending `prefix` as `name`, and the
 * `paths` it may stand for, longest first: that token begun at each earlier
 * place a path may begin, then the token itself unless what precedes it shows it
 * to be the tail of a name. The tail of an absent spaced path that is itself a
 * file is listed: nothing tells `My Guide.md` from prose naming `Guide.md`. Of
 * them, `short` may be a shortened path: not one a directory precedes. (Nor
 * can `My store.js` be told from `and store.js`.) Null when there is no token.
 */
function undelimitedReference(text) {
  // A markdown link's `(<target>)` is read as `(target)`, its closing bracket no part of the path.
  const prefix = text.replace(/\]\(<([^<>]+)>\)$/, ']($1)');
  const match = PATH_TOKEN.exec(prefix);
  if (!match) return null;
  const [, token, closer] = match;
  const name = unwrapped(token);
  if (!name || name.startsWith('//')) return null;
  const start = token.lastIndexOf(name);
  const before = prefix.slice(0, match.index + start);
  // As written, too: a closing bracket taken for the sentence's may be the name's own (`Guide (v2)`).
  const written = token.slice(start);
  const paths = [];
  const short = new Set();
  const add = (from, ...names) => {
    const inDirectory = followsDirectory(before.slice(Math.max(0, from - PATH_REACH), from));
    for (const each of names) {
      const file = repoPath(`${before.slice(from)}${each}`);
      paths.push(file);
      if (!inDirectory) short.add(file);
    }
  };
  for (const { index } of before.matchAll(PATH_START)) {
    if (before.length - index <= PATH_REACH) add(index, ...new Set([written, name]));
  }
  // A quote or ** closing after a name a space precedes opened further back, around the whole path.
  const cut = GLUED.test(before) || (closer && /[ \t]$/.test(before)) || (/^[/\\]/.test(name) && DRIVE.test(before));
  if (!cut) add(before.length, name);
  return { name: repoPath(name), paths, short };
}

/**
 * A delimited path as `name`, and the `paths` it may stand for: itself, then,
 * where it holds a space, the paths it ends with — one that is a file, or a
 * shortened one written in full, makes the words before it a phrase
 * (`` `see lib/a.js`:3 ``). Those are `short` as in an undelimited reference.
 */
function delimitedReference(span) {
  const name = repoPath(span);
  const ending = /\s/.test(name) ? undelimitedReference(span) : null;
  return { name, paths: [name, ...(ending?.paths || [])], short: new Set([name, ...(ending?.short || [])]) };
}

/**
 * The reference whose line number stands between `before` and `after`, as its
 * `name`, the `paths` it may stand for, those of them that may be `short`ened
 * ones, and whether it `isDelimited` — one path, listed though the root lacks it.
 * Null when nothing there is one.
 */
function referenceAt(before, after) {
  const delimited = delimitedPath(before, after);
  const isDelimited = delimited !== null && !delimited.phrase;
  let written;
  if (delimited === null) written = undelimitedReference(before);
  // A phrase is read as undelimited: it is listed as the file it ends with, never whole.
  else written = delimited.phrase ? undelimitedReference(delimited.path) : delimitedReference(delimited.path);
  return written && { ...written, isDelimited };
}

/**
 * Every `path:line` reference in a finding's evidence, as `{ file, lines }`, the
 * file as repoPath() writes it; `unlisted` counts those naming no file under the
 * root that are none of the sites listed, `anchor` among them. A shortened path
 * (`store.js`) that ends exactly one path the finding names in full is that
 * path, unless the root holds a file by the short name itself.
 */
function evidenceReferences(evidence, root, anchorFile, anchor) {
  const found = [];
  for (const line of String(evidence || '').split('\n')) {
    for (const { 0: number, 1: start, 2: end, index } of line.matchAll(LINE_NUMBER)) {
      const prefix = line.slice(0, index);
      if (ENDS_IN_LINE_NUMBER.test(prefix)) continue;
      const reference = referenceAt(prefix, line.slice(index + number.length));
      const lines = `${start}${end && end !== start ? `-${end}` : ''}`;
      if (reference) found.push({ ...reference, lines });
    }
  }
  // The anchor's file is the finding's own word, not a guess: held even where the root lacks it, as on a member branch.
  const held = (file) => file === anchorFile || isFileUnder(root, file);
  // Every name written, listed or not: one absent from the root still makes a short name ambiguous.
  const named = [anchorFile, ...found.map(({ name, paths, isDelimited }) => paths.find(held) || (!isDelimited && paths[paths.length - 1]) || name)];
  const inFull = (file) => {
    const longer = [...new Set(named.filter((n) => n.endsWith(`/${file}`)))];
    return longer.length === 1 && !held(file) ? longer[0] : file;
  };
  /** The paths `reference` may stand for, each that may be a shortened one written in full. */
  const resolved = ({ paths, short }) => paths.map((p) => (short.has(p) ? inFull(p) : p));
  const refs = [];
  const absent = [];
  for (const reference of found) {
    const { name, isDelimited, lines } = reference;
    let file = resolved(reference).find(held);
    // A delimited path with nothing of it on disk is listed as written.
    if (!file && isDelimited && !name.startsWith('//') && isSitePath(name, root)) file = inFull(name);
    if (file) refs.push({ file, lines });
    // Only a name that reads as a file was one: not a time, or a host and port.
    else if (!isDelimited && isSitePath(name, root)) absent.push(reference);
  }
  const listed = new Set([anchor, ...refs.map((r) => `${r.file}:${r.lines}`)]);
  const unlisted = absent.filter((reference) => !resolved(reference).some((p) => listed.has(`${p}:${reference.lines}`))).length;
  return { refs, unlisted };
}

/**
 * A `sites` entry (#4716) as `file:line`, or null when it is not one: the file a
 * relative path, holding nothing that would break out of the code span it is
 * written in, and the line a positive whole number. The entry is the
 * reviewer's, so nothing about its shape is assumed. The file is only ever
 * written into the issue, never opened.
 */
function reportedSite(entry) {
  const { file, line } = entry || {};
  if (typeof file !== 'string' || !Number.isSafeInteger(line) || line < 1) return null;
  // Checked as it will be written: a leading `./` dropped can uncover a root or a drive.
  const name = repoPath(file.trim());
  // win32 counts a leading separator too, so it covers POSIX and UNC; a drive letter alone is drive-relative.
  if (!name || path.win32.isAbsolute(name) || /^[A-Za-z]:/.test(name) || /[`\p{Cc}\u2028\u2029]/u.test(name)) return null;
  return `${name}:${line}`;
}

/**
 * A finding's `sites` as `file:line` texts, and what the filed note says of
 * them: that none was valid, where none was, and how many entries are not
 * listed. A value that is no array holds no entry.
 */
function reportedSites(sites) {
  const entries = Array.isArray(sites) ? sites : [];
  const listed = entries.map(reportedSite).filter(Boolean);
  const invalid = entries.length - listed.length;
  let note = `sites reported by the reviewer${listed.length ? '' : '; no valid site was reported'}`;
  if (invalid) {
    const [noun, verb] = invalid === 1 ? ['entry', 'is'] : ['entries', 'are'];
    note += `; ${invalid} \`sites\` ${noun} ${verb} invalid and ${verb} not listed`;
  }
  return { listed, note };
}

/** The `path:line` sites a finding's evidence names, and what the filed note says of them. */
function evidenceSites(evidence, root, anchorFile, anchor) {
  const { refs, unlisted } = evidenceReferences(evidence, root, anchorFile, anchor);
  const listed = refs.map((r) => `${r.file}:${r.lines}`);
  let more = listed.some((s) => s !== anchor) ? '' : '; the evidence named no other site';
  if (unlisted) {
    const [noun, verb] = unlisted === 1 ? ['reference', 'is'] : ['references', 'are'];
    more = `; ${unlisted} ${noun} in the evidence named no file under the root and ${verb} not listed`;
  }
  return { listed, note: `sites read from the evidence${more}` };
}

/**
 * The scope and acceptance criterion of a filedOverSites finding, over its
 * anchor and its other sites: the reviewer's `sites` (#4716), else every one its
 * evidence names. Their note says which of the two the sites came from and what
 * was left out: invalid `sites` entries, or evidence references naming no file
 * under the root.
 */
function siteClauses(finding, root) {
  const anchorFile = repoPath(finding.file);
  const anchor = at({ file: anchorFile, line: finding.line });
  const { listed, note: said } = finding.sites !== undefined
    ? reportedSites(finding.sites)
    : evidenceSites(finding.evidence, root, anchorFile, anchor);
  const sites = [...new Set([anchor, ...listed])].map((s) => `\`${s}\``).join(', ');
  const note = ` (${said})`;
  return {
    inScope: `The ${finding.criterion} finding at ${sites}${note}`,
    acceptanceCriteria: [`The \`${finding.criterion}\` finding is fixed at every site it names — ${sites} — with a test that fails without the fix${note}`],
  };
}

/**
 * The file-issue.js entry for one finding the fix cycle did not resolve.
 * `phrase` and `name` lead its title; either left undefined is read from
 * `root` (#4039), as is `overSites` — whether the scope and acceptance criterion
 * cover every site of the finding (#4705, siteClauses). A reviewer-written
 * `finding.title` replaces that title (#4324); the body keeps the criterion id,
 * file:line and evidence either way.
 *
 * `branch` is the member branch the finding's code is on (#4729), named in the
 * description when given.
 *
 * `priority` is the filing decision's (#4340, decideFiling): the rubric class
 * priority, or the file threshold for a raised or unclassified finding. It is
 * never defaulted here — an entry without one is refused by file-issue.js,
 * never filed at a guessed level. `severity` is the class's, when it has one.
 */
function buildFindingBug({ issue, finding, reason, categories = [], phrase, name, overSites, priority, severity = 'medium', root = process.cwd(), branch = null }) {
  const where = at(finding);
  const evidence = finding.evidence || '(no evidence recorded)';
  const lead = phrase === undefined ? (loadCriterionClasses(root).phrases.get(finding.criterion) || null) : phrase;
  const named = name === undefined ? (loadCriterionNames(root).get(finding.criterion) || null) : name;
  const everySite = overSites === undefined ? loadCriterionClasses(root).filedOverSites.has(finding.criterion) : overSites;
  return {
    type: 'bug',
    title: findingTitle({ finding, phrase: lead, name: named }),
    priority,
    status: 'backlog',
    fields: {
      description: [
        `The independent review of #${issue} flagged a correctness finding (\`${finding.criterion}\`) at \`${where}\` that was not fixed before merge: ${reason}.`,
        '',
        `**Evidence:** ${evidence}`,
        '',
        ...(branch ? [`**Code:** on member branch \`${branch}\`, not merged when this was filed (#4729).`, ''] : []),
        formatFindingMarker({ issue, finding, categories }),
      ].join('\n'),
      stepsToReproduce: `Read \`${where}\` against the evidence: ${evidence}`,
      expectedBehavior: `The \`${finding.criterion}\` criterion passes for \`${finding.file || '(no file)'}\`.`,
      actualBehavior: evidence,
      inScope: `The ${finding.criterion} finding at ${where}`,
      outOfScope: `Other findings of the #${issue} review`,
      acceptanceCriteria: [`The \`${finding.criterion}\` finding at \`${where}\` is fixed, with a test that fails without the fix`],
      ...(everySite ? siteClauses(finding, root) : {}),
    },
    source: { file: finding.file || null, lines: Number.isInteger(finding.line) ? String(finding.line) : '', severity, category: finding.criterion },
  };
}

// ─── One issue per group of nearby findings (#4705) ───
//
// One defect reported under two criteria, at nearby lines of one function, is
// one issue: the findings one outcome call files are grouped by file and line.

/** Findings of one file this many lines apart or closer are filed as one issue: the distance #4101 suggests for its lookup. A finding this near an earlier record names it (#4729). */
const GROUP_LINE_WINDOW = 15;

/**
 * `items` (each `{ finding }`) grouped by file and line: an item joins a group
 * when it is within GROUP_LINE_WINDOW lines of any finding already in it, so a
 * chain of near findings is one group. A finding with no file or no line is
 * near nothing and is its own group. Members keep the order of `items`, and
 * groups that of their first member.
 */
function groupByProximity(items) {
  const fileOf = (t) => repoPath(t.finding.file);
  const placed = [];
  const groups = [];
  items.forEach((t, i) => {
    if (fileOf(t) && Number.isInteger(t.finding.line)) placed.push({ i, file: fileOf(t), line: t.finding.line });
    else groups.push([i]);
  });
  // Sorted by file and line, the nearest earlier finding is the previous one.
  placed.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  placed.forEach((p, k) => {
    const prev = placed[k - 1];
    if (prev && prev.file === p.file && p.line - prev.line <= GROUP_LINE_WINDOW) groups[groups.length - 1].push(p.i);
    else groups.push([p.i]);
  });
  return groups.map((g) => g.sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]).map((g) => g.map((i) => items[i]));
}

/** The member of a group whose priority is highest on the board's `scale`; the first of equals. */
function leadOf(group, scale) {
  const ps = require('./priority-scale.js');
  return group.reduce((best, t) => (ps.isAtOrAbove(best.priority, t.priority, scale) ? best : t));
}

/**
 * The one file-issue.js entry of a group, from each member's own
 * buildFindingBug() entry: the title, priority and source are the lead's, and
 * every member's description (with its marker), steps, behaviors, scope and
 * acceptance criteria follow one another.
 */
function mergeFindingBugs(entries, lead) {
  if (entries.length === 1) return lead;
  const each = (key, joiner) => [...new Set(entries.map((e) => e.fields[key]))].join(joiner);
  return {
    ...lead,
    fields: {
      ...lead.fields,
      description: each('description', '\n\n'),
      stepsToReproduce: each('stepsToReproduce', '\n'),
      expectedBehavior: each('expectedBehavior', '\n'),
      actualBehavior: each('actualBehavior', '\n'),
      inScope: each('inScope', '; '),
      acceptanceCriteria: entries.flatMap((e) => e.fields.acceptanceCriteria),
    },
  };
}

// ─── The filing decision: rubric class against the file threshold (#4340) ───
//
// A normal-impact correctness finding outside the acceptance criteria (#4157)
// or still flagged after the fix cycles (#3907) used to be filed at one fixed
// priority, every time — and each filed bug's own review could file more. The
// parent session now classifies each against the shared priority rubric
// (`priority-scale.js`, #4342 — the one rubric reader) and passes the
// classifications in; this decides, deterministically, which are filed (at
// their class priority) and which are logged. No priority level is named
// here: the scale is the board's and the threshold the rubric's
// `settings.fileAtOrAbove`.

/**
 * The code-review category whose criteria get no below-threshold class: the
 * derived-signal check raises it. Which criteria carry it is data —
 * review-criterion-classes.json `codeReviewCategories` (today
 * security-obvious and path-containment) — never a list here (#3907).
 */
const SECURITY_CATEGORY = 'security';

/** The criteria review-criterion-classes.json files under SECURITY_CATEGORY. */
const securityCriteriaOf = (classes) => new Set([...((classes && classes.codeReviewCategories) || new Map())]
  .filter(([, cats]) => Array.isArray(cats) && cats.includes(SECURITY_CATEGORY)).map(([id]) => id));

/** The rubric class whose claim — nothing reaches a user project — the manifest can contradict. */
const DEV_ONLY_CLASS = 'dev-only';

/**
 * The rubric the filing decision reads, through priority-scale.js: the board's
 * scale, the file threshold and the classes by id. NEVER THROWS: an unreadable
 * board or rubric is `ok: false` with the reason, and the caller halts rather
 * than guess a level.
 *
 * @param {{root?: string, rubricPath?: string}} [opts]
 * @returns {{ok: true, scale: string[], threshold: string, classes: Map<string, object>} | {ok: false, error: string}}
 */
function readFilingRubric({ root = process.cwd(), rubricPath } = {}) {
  const ps = require('./priority-scale.js');
  try {
    const scale = ps.readPriorityScale(root);
    const rubric = rubricPath ? ps.loadRubric(rubricPath) : ps.loadRubric();
    const settings = ps.validateRubric(rubric, scale);
    return { ok: true, scale, threshold: settings.fileAtOrAbove, classes: new Map((rubric.classes || []).map((c) => [c.id, c])) };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e).split('\n')[0] };
  }
}

/**
 * Whether `file` is deployed per `framework-manifest.json` under `root`: the
 * Deployment Impact classifier review-repair.js applies to a declared scope,
 * applied to the one path. No manifest, or a path it cannot place, is not
 * deployed by the manifest's word. A classifier that throws answers
 * `true`: the check then raises the finding and files it, the fail-safe
 * direction, rather than let a broken check log it.
 */
function deployedPerManifest(file, root = process.cwd()) {
  if (!file) return false;
  const rel = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  try {
    const { deriveDeploymentImpact } = require('./review-repair.js');
    return deriveDeploymentImpact(`**Files to modify:**\n- \`${rel}\`\n`, { root }).classification === 'deployed';
  } catch (_e) {
    return true;
  }
}

const normFile = (f) => (f ? String(f).replace(/\\/g, '/') : '');
const lineOrNull = (n) => (Number.isInteger(n) ? n : null);

/**
 * The parent session's classification for `finding`, matched on criterion,
 * file and line — and `evidence`, where the entry gives it — as `{ entry }`,
 * `{ malformed: detail }` or `{}` (none). A
 * classifications value that is not an array is malformed for every finding.
 */
function classificationOf(finding, classifications) {
  if (classifications === undefined || classifications === null) return {};
  if (!Array.isArray(classifications)) return { malformed: (classifications && classifications.why) || 'the classifications are not a list' };
  const hits = classifications.filter((c) => c && typeof c === 'object' && c.criterion === finding.criterion
    && normFile(c.file) === normFile(finding.file) && lineOrNull(c.line) === lineOrNull(finding.line));
  // #4729: one quoting another finding's `evidence` classes not this one.
  const hit = hits.find((c) => quotesEvidence(c) && sameEvidence(c, finding)) || hits.find((c) => !quotesEvidence(c));
  if (!hit) return {};
  if (typeof hit.class !== 'string' || !hit.class.trim()) return { malformed: 'no class id' };
  if (typeof hit.signal !== 'string' || !hit.signal.trim()) return { malformed: `class ${hit.class} carries no matched signal` };
  return { entry: { class: hit.class.trim(), signal: hit.signal.trim() } };
}

/**
 * Split the findings a review would file into filed and logged (#4340):
 *
 *   class at or above the threshold            → filed at the class priority
 *   below, derived-signal check passes         → logged
 *   below, check fails (`dev-only` on a file the manifest deploys; any
 *     below-threshold class on a security criterion) → filed at the threshold
 *   missing, unknown or malformed class        → filed at the threshold
 *   #4021 low-impact floor (`notFiled`)        → logged, never raised
 *
 * Each filed entry carries `priority` and `filingReason`; each logged entry
 * `why`. Both carry the class id, its priority and the matched signal when
 * there is one, and the reviewer's `impact` beside it as a cross-check.
 * `rubric` is readFilingRubric()'s; `isDeployed(file)` the manifest check;
 * `securityCriteria` the criteria securityCriteriaOf() reads from the classes.
 *
 * @returns {{file: object[], log: object[]}}
 */
function decideFiling({ toFile = [], notFiled = [], classifications, rubric, isDeployed = () => false, securityCriteria = new Set() } = {}) {
  const ps = require('./priority-scale.js');
  const { scale, threshold, classes } = rubric;
  const file = [];
  const log = [];
  for (const t of toFile) {
    const f = t.finding;
    const impact = REVIEWER_IMPACTS.includes(f.impact) ? f.impact : null;
    const base = { ...t, impact };
    const atThreshold = (why, extra = {}) => file.push({ ...base, ...extra, priority: threshold, filingReason: why });
    const c = classificationOf(f, classifications);
    if (c.malformed) { atThreshold(`filed at the file threshold ${threshold}: malformed classification (${c.malformed})`); continue; }
    if (!c.entry) { atThreshold(`filed at the file threshold ${threshold}: no rubric class was given`); continue; }
    const cls = classes.get(c.entry.class);
    if (!cls) { atThreshold(`filed at the file threshold ${threshold}: "${c.entry.class}" is not a rubric class`, { classId: c.entry.class, signal: c.entry.signal }); continue; }
    const named = { classId: cls.id, classPriority: cls.priority, severity: cls.severity, signal: c.entry.signal };
    if (ps.isAtOrAbove(cls.priority, threshold, scale)) {
      file.push({ ...base, ...named, priority: cls.priority, filingReason: `rubric class ${cls.id} (${cls.priority}) is at or above the file threshold ${threshold}` });
      continue;
    }
    if (securityCriteria.has(f.criterion)) {
      atThreshold(`raised to the file threshold ${threshold}: ${f.criterion} is a security criterion, so its below-threshold class ${cls.id} (${cls.priority}) is not trusted (derived-signal check)`, named);
      continue;
    }
    if (cls.id === DEV_ONLY_CLASS && isDeployed(f.file)) {
      atThreshold(`raised to the file threshold ${threshold}: class ${DEV_ONLY_CLASS}, but ${normFile(f.file)} is deployed per framework-manifest.json (derived-signal check)`, named);
      continue;
    }
    log.push({ ...base, ...named, why: `class ${cls.id} (${cls.priority}) is below the file threshold ${threshold}; the derived-signal check passed` });
  }
  for (const n of notFiled) {
    const f = n.finding;
    const c = classificationOf(f, classifications);
    const cls = c.entry ? classes.get(c.entry.class) : null;
    log.push({
      finding: f, reason: 'low impact (#4021)', impact: n.source === 'reviewer' ? 'low' : null,
      ...(cls ? { classId: cls.id, classPriority: cls.priority, signal: c.entry.signal } : {}),
      why: `#4021 low-impact floor (${n.source === 'reviewer' ? 'reviewer: low impact' : n.why || 'low impact'}); never raised`,
    });
  }
  return { file, log };
}

/** The below-threshold log of one reviewed issue (#4340), relative to the project root. */
const reviewLogPath = (issue, today) => `Construction/Code-Reviews/${today}-work-review-${issue}.md`;

/** Whether `file` (root-relative, forward slashes) is issue N's log, as reviewLogPath() names it for any day. */
const isReviewLogOf = (issue, file) => new RegExp(`^Construction/Code-Reviews/\\d{4}-\\d{2}-\\d{2}-work-review-${issue}\\.md$`).test(file);

// #4362: scope-drift-check's escapeTableCell escapes `\` before `|`, so a value ending in `\` cannot split the row.
const cellOf = (v) => scopeDrift.escapeTableCell(v === null || v === undefined || v === '' ? '—' : v);

/** A log row's identity: its criterion, location and evidence cells. */
const logRowKey = (row) => row.split(' | ').slice(0, 3).join(' | ');

/**
 * The log file's text: one row per logged finding — criterion, file:line,
 * evidence, class, class priority, signal, reason. `priorText` is the file as
 * an earlier review of the same issue that day left it (a post-review-fix
 * re-review, a re-run after a failed post): its rows are kept, merged with
 * this review's — a row for the same finding replaced, never duplicated.
 */
function formatReviewLog({ issue, today, threshold, entries = [], priorText = '', branch = null }) {
  // As the filed issue does (#4729): the code is on a branch not yet merged.
  const unmerged = branch ? `; on member branch \`${branch}\`, not merged when logged` : '';
  const rows = entries.map((e) => `| ${cellOf(e.finding.criterion)} | ${cellOf(`${e.finding.file || '(no file)'}${Number.isInteger(e.finding.line) ? `:${e.finding.line}` : ''}`)} | ${cellOf(e.finding.evidence)} | ${cellOf(e.classId)} | ${cellOf(e.classPriority)} | ${cellOf(e.signal)} | ${cellOf(e.impact)} | ${cellOf(`${e.why}; ${e.reason}${unmerged}`)} |`);
  const keys = new Set(rows.map(logRowKey));
  const kept = String(priorText || '').split(/\r?\n/)
    .filter((l) => l.startsWith('| ') && !l.startsWith('| Criterion |') && !keys.has(logRowKey(l)));
  return [
    `# Work Review log — #${issue} (${today})`,
    '',
    `Findings of #${issue}'s review that were logged, not filed (#4340): their rubric class is below the priority rubric's file threshold${threshold ? ` (\`fileAtOrAbove\`: ${threshold})` : ''} and the derived-signal check passed, or they sit under the #4021 low-impact floor. Classified by the parent session against \`.claude/metadata/priority-rubric.json\`; the reviewer's impact is shown beside each.`,
    '',
    '| Criterion | Location | Evidence | Class | Class priority | Matched signal | Reviewer impact | Reason |',
    '|---|---|---|---|---|---|---|---|',
    ...kept,
    ...rows,
    '',
  ].join('\n');
}

/** The comment's `### Logged, not filed` section, or none (#4340). */
const loggedLines = (logged = [], logPath = null) => (logged.length
  ? ['', '### Logged, not filed (below the file threshold)', ...(logPath ? [`Written to \`${logPath}\`.`] : []), ...logged.map((l) => `- ${mdAt(l.finding)} — ${String(l.finding.evidence || '').replace(/\n/g, ' ')} (${l.classId ? `class ${l.classId}, ${l.classPriority}` : 'unclassified'}${l.signal ? `, signal "${l.signal}"` : ''}; ${l.why})`)]
  : []);

/** The `### Correctness fix cycle` section: one row per finding. */
function formatFixCycleRecord(rows = [], unclassified = []) {
  if (!rows.length && !unclassified.length) return '';
  const lines = ['### Correctness fix cycle', ''];
  if (rows.length) {
    lines.push('| Finding | Fixing commit | Re-review |', '|---|---|---|');
    for (const r of rows) {
      const commits = r.commits && r.commits.length ? r.commits.map((c) => `\`${c.slice(0, 8)}\``).join(', ') : '—';
      lines.push(`| ${mdAt(r.finding)} — ${scopeDrift.escapeTableCell(r.finding.evidence || '')} | ${commits} | ${r.result} |`);
    }
  }
  lines.push(...unclassifiedLines(unclassified).map((l) => `\n${l}`));
  return lines.join('\n');
}

function readFixRecord(root, issue) {
  try {
    return JSON.parse(require('fs').readFileSync(path.join(root, fixRecordFile(issue)), 'utf8'));
  } catch (_e) {
    return null;
  }
}

/**
 * The member's fix record `expandedScope` (#4021), `[]` without one. Tier 1
 * (runTier1 `scopeExpansion`) and the Tier 3 prompt (planTier3, #4083) read
 * the same list, so the re-review cannot disagree with Tier 1 on scope.
 */
function recordedExpandedScope(root, issue) {
  const record = readFixRecord(root, issue);
  return (record && Array.isArray(record.expandedScope)) ? record.expandedScope : [];
}

// ─── Spent fix cycles, derived from the fix record (#4223) ───
//
// review-outcome took the cycles already spent from the caller's
// --fix-cycles alone, so a re-run that omitted it restarted at cycle 1 and
// could exceed the limit. Every review-outcome fix decision now stamps the
// record with its `fixCycle` and the /work invocation it belongs to; a
// re-run in the same invocation counts that cycle as spent. The concurrent
// `outcome` subcommand does the same for its send-findings decisions (#4250);
// both sites read the count through cliSpentFixCycles() (runCli's context spentFixCycles, #4383).

/** The marker currentWorkInvocation() places after each work-invocation row. */
const INVOCATION_START_MARK = 'work-invocation-start-mark';

/**
 * The current /work invocation for run root `workRoot` (#4223), as `{ id }`
 * of its `work-invocation` ledger row, or null when none is recorded. The
 * definition is announce-ledger.js invocationWindow's — the one
 * findGateDecision and findFixAttempts use — keyed on the run root, this
 * session's own invocation first, else the root's latest across sessions
 * (#4188). invocationWindow returns the rows after the starting row, never
 * the row itself, so each work-invocation row is followed here by a marker
 * carrying its id, root and pid: the window's first row is the start's marker.
 */
function currentWorkInvocation({ root, workRoot, sessionPid = null } = {}) {
  const { readLedger, invocationWindow } = require('./announce-ledger.js');
  const entries = [];
  for (const e of readLedger({ cwd: root, includeRecordOnly: true }).entries) {
    entries.push(e);
    if (e && e.event === 'work-invocation') entries.push({ event: INVOCATION_START_MARK, invocation: e.id, root: e.root, sessionPid: e.sessionPid });
  }
  const first = invocationWindow({ entries, root: workRoot, sessionPid })[0];
  return first && first.event === INVOCATION_START_MARK ? { id: first.invocation } : null;
}

/**
 * Whether the `work-invocation` row `later` was recorded after the row
 * `earlier` in the announce ledger (#4250). False when either id is not in
 * the ledger: an order that cannot be read is never asserted.
 */
function invocationRecordedAfter({ root, later, earlier } = {}) {
  const { readLedger } = require('./announce-ledger.js');
  const ids = readLedger({ cwd: root, includeRecordOnly: true }).entries.filter((e) => e && e.event === 'work-invocation').map((e) => e.id);
  const a = ids.indexOf(earlier);
  const b = ids.indexOf(later);
  return a !== -1 && b !== -1 && b > a;
}

/**
 * The fix cycles the fix record shows spent (#4223): its `fixCycle`, counted
 * after any fix decision whether or not a fix commit followed. A record whose
 * `fixCycle` was stamped in an earlier /work invocation is not counted and is
 * returned as `stale`, for the envelope to name. With no current invocation,
 * or a record stamped without one, the record is counted — the bounded
 * direction. A record with no `fixCycle` (scope recovery, a filing halt)
 * spent nothing.
 */
function recordedFixCycles({ root, issue, invocation = null } = {}) {
  const record = readFixRecord(root, issue);
  if (!record || !Number.isInteger(record.fixCycle) || record.fixCycle < 1) return { recorded: 0, stale: null };
  if (invocation && record.invocation && record.invocation !== invocation.id) {
    return {
      recorded: 0,
      stale: {
        file: fixRecordFile(issue), invocation: record.invocation, currentInvocation: invocation.id, fixCycle: record.fixCycle,
        report: `${fixRecordFile(issue)} was left by an earlier /work invocation (${record.invocation}, fix cycle ${record.fixCycle}); its cycles are not counted in this one (${invocation.id}).`,
      },
    };
  }
  return { recorded: record.fixCycle, stale: null };
}

/**
 * The cycles review-outcome and outcome count as spent (#4223, #4250): the larger of
 * `--fix-cycles` (`given`, null when omitted) and the record's count, with a
 * `disagreement` line when both are known and differ.
 */
function reconcileFixCycles({ given = null, recorded = 0 } = {}) {
  const used = Math.max(given === null ? 0 : given, recorded);
  const out = { given, recorded, used };
  if (given !== null && given !== recorded) {
    out.disagreement = `--fix-cycles ${given} disagrees with the fix record's ${recorded} spent fix cycle${recorded === 1 ? '' : 's'}; using ${used}, the larger.`;
  }
  return out;
}

/**
 * Stamp a fix decision — review-outcome's `fix` (#4223) or outcome's
 * `send-findings` (#4250) — onto the fix record: its `fixCycle` and the
 * invocation id. A fail verdict's fix writes no record of its own
 * (settleCorrectness writes one only for correctness and held findings), so one is
 * created, its `head` the ref the caller reviews (the member branch for
 * outcome); an existing record keeps its other fields (`filed`,
 * `expandedScope`) and takes the stamp. `workRoot` is the run root the
 * invocation was resolved under (#4250): a later run given no root reads the
 * record in that root's invocation, the one this writer used.
 */
function stampFixDecision({ root, issue, fixCycle, invocation = null, head = 'HEAD', workRoot = null }) {
  const prior = readFixRecord(root, issue) || { issue, reviewedHead: null, head, findings: [] };
  const record = { ...prior, fixCycle, invocation: invocation ? invocation.id : null, ...(Number.isInteger(workRoot) ? { workRoot } : {}) };
  require('fs').writeFileSync(path.join(root, fixRecordFile(issue)), JSON.stringify(record, null, 2) + '\n');
}

/**
 * Remove the fix record once the comment carrying its `### Correctness fix
 * cycle` table has been posted (#3913). Absent already is not an error.
 */
function clearFixRecord(root, issue) {
  try { require('fs').unlinkSync(path.join(root, fixRecordFile(issue))); } catch (_e) { /* already gone */ }
}

// ─── Per-layer verification record (#4406) ───
//
// Each spawned run records what each verification layer raised: the
// implementer self-check, the Sub-Agent Review Gate re-read (the Merge-Back
// Review Gate's Tier 2 read under --concurrent), the Step 4 re-read and the
// diff review (Step 4g, or Tier 3). The layers are staged in a top-level gate
// file and rendered into the review comment the issue keeps — the record that
// survives the run.

/**
 * The staged layer record of issue N (#4406). Its lifetime (#4432): staged
 * at the self-check, marked posted with the review comment, and kept through
 * merge-back's reclaim (mergeBackScratch) for the Step 4 re-read and the
 * in_review layer-check that still read it; clear-member, run once the issue
 * is In review, and reclaim remove it (memberScratch), as a skipped review
 * drops it (clearLayerRecord).
 */
const layerRecordFile = (n) => `.tmp-gate-${n}-layers.json`;
/** The layers in the order the comment lists them, with their labels. */
const VERIFICATION_LAYERS = [
  ['self-check', 'Implementer self-check'],
  ['sub-agent-review', 'Sub-Agent Review Gate re-read'],
  ['step-4-reread', 'Step 4 re-read'],
  ['diff-review', 'Diff review (Step 4g / Tier 3)'],
];
/** The layers record-layer takes; the diff review is recorded by review-outcome and outcome. */
const RECORDABLE_LAYERS = ['self-check', 'sub-agent-review', 'step-4-reread'];
const LAYER_SECTION_HEADING = '### Verification layers';

/** A plain object: not null, not an array. */
const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A layer entry as addLayerFindings writes it: `{ findings: string[] }` (#4432). */
const isLayerEntry = (entry) => isPlainObject(entry) && Array.isArray(entry.findings) && entry.findings.every((t) => typeof t === 'string');

/**
 * The staged record, with `unreadable` true when a file is there but is not
 * a record (unparsable, no `layers` object, or a layer entry that is not
 * `{ findings: string[] }` — #4432: the file sits in the reviewer-writable
 * root, so its shape is checked before any reader trusts it); `record` is
 * null then and when there is no file.
 */
function loadLayerRecord(root, issue) {
  let text;
  try {
    text = require('fs').readFileSync(path.join(root, layerRecordFile(issue)), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { record: null, unreadable: false };
    throw e;
  }
  try {
    const record = JSON.parse(text);
    if (isPlainObject(record) && isPlainObject(record.layers) && Object.values(record.layers).every(isLayerEntry)) return { record, unreadable: false };
  } catch (_e) { /* not JSON: reported as unreadable below */ }
  return { record: null, unreadable: true };
}

/** The staged record, or null when there is none or it is not a record. */
const readLayerRecord = (root, issue) => loadLayerRecord(root, issue).record;

function writeLayerRecord(root, issue, record) {
  require('fs').writeFileSync(path.join(root, layerRecordFile(issue)), JSON.stringify(record, null, 2) + '\n');
}

/**
 * Remove the staged record: `{ removed: true }` when a file was removed,
 * `{ removed: false }` when there was none (ENOENT), and `{ removed: false,
 * warning }` naming the file and code for any other unlink failure (#4408),
 * which leaves the record on disk for a later run to carry.
 */
function clearLayerRecord(root, issue) {
  try {
    require('fs').unlinkSync(path.join(root, layerRecordFile(issue)));
    return { removed: true };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { removed: false };
    return { removed: false, warning: `${layerRecordFile(issue)} could not be removed (${(e && e.code) || (e && e.message) || 'unknown error'}); it stays staged, and a later review of #${issue} can carry its layers` };
  }
}

/**
 * Whether a staged record belongs to the run of `invocation` (`{ id }` or
 * null) — the one predicate addLayerFindings, recordReviewLayer and
 * unrecordedLayer read (#4432): stamps equal, or neither side has one. An
 * unstamped leftover is never the run's when the run has an invocation, and a
 * stamped record is never a run's that has none.
 */
const sameLayerRun = (record, invocation) => (record.invocation || null) === (invocation ? invocation.id : null);

/** The decision with a failed drop's warning added, unchanged otherwise. */
const withDropWarning = (decision, cleared) => (cleared.warning ? { ...decision, layerRecordWarning: cleared.warning } : decision);

/**
 * Add `findings` (strings; [] records that the layer ran and raised none) to
 * a layer of the staged record. A self-check — the first layer every spawned
 * run records, at onReturn — opens a new run's record unless the staged one
 * is unposted and was opened in the same /work invocation (`invocation`,
 * `{ id }` or null): a --concurrent member's self-check recorded again after
 * a send-findings cycle keeps the run's earlier layers, while a record a
 * halted or abandoned run left — posted, from another invocation, or with no
 * invocation to compare — never carries into the next run's comment.
 *
 * Any other layer joins the staged record only when it is this run's
 * (sameLayerRun, #4432) — posted or not, so a --concurrent member's Step 4
 * re-read after its merge comment still edits that comment. Its callers keep
 * another run's record from reaching here — record-layer refuses it and
 * recordReviewLayer drops or skips it — so the fresh record opened for this
 * run (`replacedOtherRun`) is a backstop: the layer is never appended to an
 * earlier run's posted record.
 */
function addLayerFindings(root, issue, layer, findings, invocation = null) {
  const loaded = loadLayerRecord(root, issue);
  let record = loaded.record;
  const sameRun = !!record && !record.posted && !!invocation && sameLayerRun(record, invocation);
  const replacedOtherRun = !!record && layer !== 'self-check' && !sameLayerRun(record, invocation);
  if (!record || (layer === 'self-check' && !sameRun) || replacedOtherRun) record = { issue, layers: {}, ...(invocation ? { invocation: invocation.id } : {}) };
  const prior = (record.layers[layer] && record.layers[layer].findings) || [];
  // A re-run over the same review (a failed post, re-posted) adds nothing twice.
  record.layers[layer] = { findings: [...prior, ...findings.filter((t) => !prior.includes(t))] };
  writeLayerRecord(root, issue, record);
  return { record, replacedUnreadable: loaded.unreadable, replacedOtherRun };
}

/** The self-check layer's findings: each selfCheck entry that is not pass, as `<criterion> — <status>`. */
const selfCheckFindings = (selfCheck) => selfCheck.filter((c) => c && c.status !== 'pass').map((c) => `${c.criterion} — ${c.status}`);

/**
 * Stage the implementer self-check layer from a validated result's
 * `selfCheck` (#4410): `subagent-result.js validate` calls this for an
 * idpf-implementer result, so the layer is recorded wherever the result is
 * validated — the sequential onReturn and the --concurrent member-result step
 * — never by a separate step the parent can skip. The invocation stamp is the
 * run root's (`workRoot`, the issue itself by default), as record-layer's.
 */
function stageSelfCheckLayer({ root, issue, selfCheck, workRoot = issue, sessionPid } = {}) {
  const pid = sessionPid !== undefined ? sessionPid : require('./announce-ledger.js').normalizeSessionPid(process.env.CLAUDE_PID);
  const invocation = currentWorkInvocation({ root, workRoot, sessionPid: pid });
  const findings = selfCheckFindings(selfCheck || []);
  const { replacedUnreadable } = addLayerFindings(root, issue, 'self-check', findings, invocation);
  return {
    file: layerRecordFile(issue), layer: 'self-check', recorded: findings, invocation: invocation ? invocation.id : null,
    ...(replacedUnreadable ? { warning: `${layerRecordFile(issue)} was not a layer record and was replaced; any layers it held are not in this run's record` } : {}),
  };
}

/** A review's non-pass findings, as the diff-review layer records them: `review <cycle>: <finding>`. */
function reviewLayerFindings(tier3, cycle) {
  return ((tier3 && tier3.findings) || []).filter((f) => f.status !== 'pass')
    .map((f) => `review ${cycle}: ${EMOJI[f.status] || f.status} ${f.criterion} ${at(f)} — ${f.evidence}`);
}

/** The comment section naming every finding against the layer that raised it. */
function formatLayerSection(record) {
  const lines = [LAYER_SECTION_HEADING];
  for (const [id, label] of VERIFICATION_LAYERS) {
    const entry = record && record.layers && record.layers[id];
    if (!entry) { lines.push(`- **${label}:** not recorded`); continue; }
    const n = entry.findings.length;
    lines.push(`- **${label}:** ${n ? `${n} finding${n === 1 ? '' : 's'}` : 'none raised'}`, ...entry.findings.map((t) => `  - ${String(t).replace(/\r?\n/g, ' ')}`));
  }
  return lines.join('\n');
}

/** `body` with its layer section replaced by `section`, or `section` appended. */
function withLayerSection(body, section) {
  const lines = String(body || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n');
  const at0 = lines.indexOf(LAYER_SECTION_HEADING);
  if (at0 === -1) return [...lines, '', section].join('\n');
  let end = at0 + 1;
  while (end < lines.length && !lines[end].startsWith('### ')) end++;
  const tail = lines.slice(end);
  return [...lines.slice(0, at0), ...section.split('\n'), ...(tail.length ? ['', ...tail] : [])].join('\n');
}

/**
 * A review step's layer record (#4406): the diff-review findings of this
 * review added on a fix or an admitting decision, and the comment to post
 * carrying the section — once per run. Only a spawned run has a record: its onReturn stages
 * the self-check before any review, so a review with nothing staged — an
 * inline run — records nothing and its comment carries no section, which
 * keeps a spawned-run count from reading an inline run. A skipped review
 * carries no record — the staged file is dropped, so the run is left out of
 * the F2 count. Returns the decision, its comment body extended when it has one.
 */
function recordReviewLayer({ root, issue, tier3, decision, cycle, invocation = null }) {
  if (!tier3 || tier3.skipped) return withDropWarning(decision, clearLayerRecord(root, issue));
  if (isReviewerProcessFailure(tier3)) return decision;
  const staged = loadLayerRecord(root, issue);
  if (!staged.record && !staged.unreadable) return decision;
  // A posted record is on the issue already: a later review of the run (a
  // --post-review-fix pass) adds no second section, so the run counts once.
  if (staged.record && staged.record.posted) return decision;
  // An unposted record of another run — stamped in another /work invocation,
  // or unstamped when this review has one — is a halted or abandoned run's,
  // never this one's (sameLayerRun, #4432). It is dropped, and this review
  // records nothing.
  if (staged.record && !sameLayerRun(staged.record, invocation)) {
    return withDropWarning(decision, clearLayerRecord(root, issue));
  }
  const { record, replacedUnreadable } = addLayerFindings(root, issue, 'diff-review', reviewLayerFindings(tier3, cycle), invocation);
  // An unreadable staged file is replaced, never silently: the layers it held are lost.
  // The review steps refuse one first (#4603); this covers one that goes bad after that check.
  const warned = replacedUnreadable ? { ...decision, layerRecordWarning: `${layerRecordFile(issue)} was not a layer record and was replaced; the layers it held are not in this run's record` } : decision;
  if (!warned.comment || typeof warned.comment.body !== 'string') return warned;
  return { ...warned, comment: { ...warned.comment, body: withLayerSection(warned.comment.body, formatLayerSection(record)) } };
}

/** The root a `work-invocation` ledger row was recorded for, or null when the id is unknown. */
function invocationRootOf(root, id) {
  if (!id) return null;
  const { readLedger } = require('./announce-ledger.js');
  const row = readLedger({ cwd: root, includeRecordOnly: true }).entries.find((e) => e && e.event === 'work-invocation' && e.id === id);
  return row && row.root !== undefined && row.root !== null ? row.root : null;
}

/**
 * The refusal for a staged, unposted record stamped in another /work
 * invocation than the one the caller resolved (#4448), or null. A later run of
 * the same root left it (a halted or abandoned run): nothing is refused, the
 * review drops it. A record stamped under a different root is either a
 * --concurrent member's, which the caller reached without --work-root (or
 * --epic) — the gate would pass silently on it — or one a halted run left,
 * now met by an inline run of the issue (#4590). The two cannot be told apart
 * here, so it refuses, naming both invocations and the remedy for each.
 */
function rootMismatchRefusal({ root, issue, layer, record, invocation }) {
  if (record.posted || !record.invocation) return null;
  const stampedRoot = invocationRootOf(root, record.invocation);
  if (stampedRoot === null) return null;
  const resolvedRoot = invocation ? invocationRootOf(root, invocation.id) : null;
  if (resolvedRoot !== null && String(resolvedRoot) === String(stampedRoot)) return null;
  const resolved = invocation ? `/work invocation ${invocation.id}${resolvedRoot !== null ? ` (root #${resolvedRoot})` : ''}` : 'no /work invocation';
  return {
    error: 'layer-record-other-invocation', issue, layer, stamped: record.invocation, resolved: invocation ? invocation.id : null,
    report: `Refused: ${layerRecordFile(issue)} is stamped /work invocation ${record.invocation} (root #${stampedRoot}), but this step resolved ${resolved}, so #${issue}'s ${layer} check cannot tell whether the layer was recorded. If #${issue} is a member of the run /work #${stampedRoot} started, re-run it with --work-root ${stampedRoot} (outcome: --epic ${stampedRoot}) — the issue /work was given. If a halted run left the record and #${issue} is now being worked without that run, do not pass that root, which would count the halted run's layers as this one's: remove the record with clear-member --issue ${issue}. clear-member also removes #${issue}'s other gate files, the review output and tree snapshot included, so take a new tree snapshot and run the review again, then re-run this step.`,
  };
}

/** What a record file that is there but is not a record is called (#4591), in record-layer's failure and unrecordedLayer's refusal. */
const notALayerRecord = (issue) => `${layerRecordFile(issue)} is there but is not a layer record (truncated, invalid JSON or the wrong shape)`;

/**
 * How such a file is repaired (#4591), shared by the same two (#4603). `then` is
 * the step after the self-check; `passes` names what passes once re-recorded.
 */
const unreadableRecordRemedy = ({ issue, workRootArg, then, passes }) => `Re-record the self-check, which replaces it — record-layer --issue ${issue}${workRootArg} --layer self-check --member-result <file> — then ${then}. If that file is gone, give one --finding per selfCheck entry that was not pass, --none only when no entry was other than pass, never by default; if its entries are no longer known, give a --finding saying the self-check result was lost. The layers it held are lost. A comment already posted is not edited from the new record: ${passes} will then pass while that comment stays as it was, even where it reads "not recorded", so correct its ### Verification layers section by hand. For an issue with no spawned run, clear-member --issue ${issue} removes it`;

/**
 * A judgment layer the parent has not recorded (#4410), or null. The Sub-Agent
 * Review Gate re-read and the Step 4 re-read are the parent's own reads, so no
 * script can record them; a step that needs one refuses until the parent runs
 * record-layer — a `--finding` per mismatch, or `--none`, its explicit
 * statement that the read found nothing. Nothing is ever recorded for it.
 *
 * Only a spawned run's record is checked: none staged (an inline run, or a
 * skipped review that dropped it), or a record stamped in a later /work run of
 * the same root (`invocation`, `{ id }` or null), refuses nothing. A file that
 * is there but is not a record is not a missing one and is refused (#4603):
 * neither its run nor its layers can be read. An unposted record stamped under
 * another root's invocation — a
 * --concurrent member's reached without --work-root or --epic, or a halted
 * run's leftover (#4590) — is refused, naming both invocations (#4448). An
 * unknown `layer` throws.
 * A posted record refuses nothing either, unless `onIssue` asks what the
 * posted `### Verification layers` section shows (`posted.layers`, the
 * layers it was rendered with) — the --concurrent in_review check.
 *
 * @returns {null | {error: 'layer-not-recorded' | 'layer-record-other-invocation' | 'layer-record-unreadable', issue: number, layer: string, report: string}}
 */
function unrecordedLayer({ root, issue, layer, invocation = null, onIssue = false, postComment = false, workRootFlag = true }) {
  const known = VERIFICATION_LAYERS.find(([id]) => id === layer);
  if (!known) throw new Error(`unrecordedLayer: unknown layer "${layer}"; it takes one of ${VERIFICATION_LAYERS.map(([id]) => id).join(', ')}`);
  const label = known[1];
  const workRootArg = workRootFlag ? ' --work-root <root>' : '';
  const recordLayer = `node .claude/scripts/shared/lib/merge-back-gate.js record-layer --issue ${issue}${workRootArg} --layer`;
  const layerCommand = `${recordLayer} ${layer} (--finding "<file:line — what>" ... | --none)${postComment ? ' --post-comment' : ''}`;
  const { record, unreadable } = loadLayerRecord(root, issue);
  if (unreadable) {
    const remedy = unreadableRecordRemedy({ issue, workRootArg, then: `record the ${label} — ${layerCommand} — and re-run this step`, passes: onIssue ? 'layer-check' : 'this step and layer-check' });
    return {
      error: 'layer-record-unreadable', issue, layer, file: layerRecordFile(issue), command: `${recordLayer} self-check --member-result <file>`,
      report: `Refused: ${notALayerRecord(issue)}, so #${issue}'s ${label} check cannot tell whether the layer was recorded. ${remedy}; clear-member also removes #${issue}'s other gate files, the review output and tree snapshot included, so take a new tree snapshot and run the review again.`,
    };
  }
  if (!record) return null;
  // Refuse only a record this run staged (sameLayerRun, #4432).
  if (!sameLayerRun(record, invocation)) return rootMismatchRefusal({ root, issue, layer, record, invocation });
  if (record.posted && !onIssue) return null;
  const shown = record.posted && Array.isArray(record.posted.layers) ? record.posted.layers : Object.keys(record.layers);
  if (shown.includes(layer)) return null;
  const where = record.posted ? `in #${issue}'s posted ### Verification layers section (it reads "${label}: not recorded")` : `in ${layerRecordFile(issue)}`;
  return {
    error: 'layer-not-recorded', issue, layer, command: layerCommand,
    report: `Refused: #${issue}'s ${label} is not recorded ${where}. Record it — ${layerCommand}: one --finding per mismatch, --none only when the read found none, never by default — then re-run this step.`,
  };
}

/**
 * Mark the staged record posted, with the comment that carries it and the
 * layers its section shows (#4410: `layers`, read by the --concurrent
 * in_review check — a layer staged later shows only once its edit lands).
 */
function markLayerRecordPosted(root, issue, posted) {
  const { record, unreadable } = loadLayerRecord(root, issue);
  if (unreadable) throw new Error(notALayerRecord(issue));
  if (record) writeLayerRecord(root, issue, { ...record, posted: { id: posted.id, url: posted.url, layers: Object.keys(record.layers) } });
}

/** Whether a decision's comment carries the layer section (#4448): only that comment is the record's. */
const carriesLayerSection = (decision) => !!(decision && decision.comment && typeof decision.comment.body === 'string' && decision.comment.body.includes(LAYER_SECTION_HEADING));

/**
 * markLayerRecordPosted after a post that succeeded (#4448): the comment is on
 * the issue, so a bookkeeping failure (an unreadable or unwritable record) is
 * a warning beside `posted`, never a failed post a caller would retry.
 * Returns `{}` or `{ layerRecordWarning }`.
 */
function markPostedAfterPost(root, issue, posted, decision) {
  if (!carriesLayerSection(decision)) return {};
  try {
    markLayerRecordPosted(root, issue, posted);
    return {};
  } catch (e) {
    return { layerRecordWarning: `the comment was posted (${posted.url || `#${issue}`}), but ${layerRecordFile(issue)} could not be marked posted: ${String((e && (e.code || e.message)) || e).trim()}; a later record-layer --post-comment will not update that comment` };
  }
}

const defaultFileIssues = (entries, deps) => require('../file-issue.js').fileIssues(entries, deps);

/**
 * Carry a gate decision through the #3907 record and fallback.
 *
 * Every review files or logs what it will not fix (#4729): an admitting one
 * (`proceed`/`merge`) all of `toFile` and `notFiled`, any other its `held`
 * findings. A repeat of one the fix record shows filed or logged by an earlier
 * review — the same file, criterion and words, or named so by `repeatOf` — is
 * named beside it, never filed or logged again; any other finding near a record
 * is filed or logged, naming it. On a
 * fix action the other correctness findings are written to the record; on an
 * admitting one the record's table goes into the comment with
 * `correctnessReport` + `report`. A filing that failed returns a `halt`, since
 * an unfiled finding must never pass silently.
 *
 * #4340: before filing, the findings go through decideFiling() with the parent
 * session's `classifications` against the rubric (`rubric`, else
 * readFilingRubric() under `root` — `rubricPath` for a test). Only the
 * at-or-above and raised findings are filed, one issue per group of nearby
 * findings (#4705) at the highest priority decided in the group; the rest are
 * written to reviewLogPath(issue, `today`) under `root` — only when there is
 * one — and listed in the comment and the report. A rubric that cannot be read
 * halts the filing, as a failed filing does: no finding is filed at a guessed
 * level. `branch` is the member branch the findings' code is on, named in each
 * issue filed for it. `isDeployed(file)` is the manifest check (default
 * deployedPerManifest under `root`). `onWrite(path)` is told each file it
 * writes, root-relative.
 */
function settleCorrectness({ issue, decision, tier3, root = process.cwd(), git, head = 'HEAD', branch = null, fileIssues = defaultFileIssues, classes, classifications, rubric, rubricPath, today = new Date().toISOString().slice(0, 10), isDeployed, onWrite = () => {} } = {}) {
  if (decision.skipped) return decision;
  const fs = require('fs');
  const recordPath = path.join(root, fixRecordFile(issue));
  const fixing = decision.action === 'fix' || decision.action === 'send-findings';
  const admitting = decision.action === 'proceed' || decision.action === 'merge';
  const due = admitting ? { toFile: decision.toFile || [], notFiled: decision.notFiled || [] } : decision.held || { toFile: [], notFiled: [] };
  const correctness = fixing ? decision.correctness || [] : [];
  const prior = readFixRecord(root, issue);
  const listOf = (key) => (prior && Array.isArray(prior[key]) ? prior[key] : []);
  const records = [...listOf('filed'), ...listOf('logged')];
  const claiming = Array.isArray(classifications) && classifications.some(claimsRepeat);
  if (!admitting && !correctness.length && !due.toFile.length && !due.notFiled.length && !records.length && !claiming) return decision;

  const cls = classes || loadCriterionClasses(root);
  const stamp = reviewStamp(tier3);
  const earlier = records.filter((r) => r.review !== stamp);
  const recorded = (f) => records.some((r) => r.review === stamp && isRecordOf(r, f));
  const unique = (list) => [...new Map(list.map((x) => [findingKey(x), x])).values()];
  const raised = records.length || claiming ? unique([...classifyFindings((tier3 && tier3.findings) || [], cls).correctness, ...due.toFile.map((t) => t.finding)]) : [];
  const claimed = repeatsByClassification(classifications, raised, earlier);
  // The records `f` repeats; none where this very review recorded it.
  const repeatOf = (f) => {
    if (recorded(f)) return [];
    const same = earlier.filter((r) => inSameWords(r, f));
    return same.length ? same : claimed.named.get(findingKey(f)) || [];
  };
  const repeats = raised.map((f) => ({ criterion: f.criterion, file: f.file || null, line: lineOrNull(f.line), evidence: f.evidence || '', of: repeatOf(f).map(recordRef) }))
    .filter((r) => r.of.length);
  // A finding filed or logged near a record names it, in `key`'s own words.
  const withNear = (x, key) => {
    const near = earlier.filter((r) => isNear(r, x.finding)).map(recordRef);
    return near.length ? { ...x, near, [key]: `${x[key]}; near ${near.map(refText).join(', ')}` } : x;
  };

  const classOf = (x) => ({ ...(x.classId ? { classId: x.classId } : {}), ...(x.classPriority ? { classPriority: x.classPriority } : {}), ...(x.signal ? { signal: x.signal } : {}) });
  const asItem = (r) => ({ ...r, finding: { criterion: r.criterion, file: r.file, line: r.line, evidence: r.evidence } });

  // A re-run after a halt: what this review recorded is not filed or logged again.
  const unused = listOf('filed').filter((r) => r.review === stamp);
  const loggedAgain = listOf('logged').filter((r) => r.review === stamp).map(asItem);
  // Each entry is taken by the one due finding it records, as a filed number is.
  const unusedLogged = listOf('logged').filter((r) => r.review === stamp);
  const relogged = new Map(); // record -> this review's finding
  const takeLogged = (f) => {
    const i = unusedLogged.findIndex((r) => isRecordOf(r, f));
    if (i !== -1) relogged.set(unusedLogged.splice(i, 1)[0], f);
    return i !== -1;
  };
  const reused = [];
  const pending = due.toFile.filter((t) => {
    if (repeatOf(t.finding).length || takeLogged(t.finding)) return false;
    const i = unused.findIndex((r) => isRecordOf(r, t.finding));
    if (i === -1) return true;
    const [record] = unused.splice(i, 1);
    reused.push({ ...t, ...classOf(record), ...(record.near ? { near: record.near } : {}), ...(record.warning ? { warning: record.warning } : {}), reason: record.reason || t.reason, filingReason: record.filingReason, priority: record.priority, number: record.number, ok: true, record });
    return false;
  });
  const pendingLow = due.notFiled.filter((n) => !repeatOf(n.finding).length && !takeLogged(n.finding));

  // #4340: classified against the rubric's file threshold — filed, or logged.
  let filingRubric = null;
  let toFile = [];
  let logged = [];
  if (pending.length || pendingLow.length) {
    filingRubric = rubric || readFilingRubric({ root, rubricPath });
    if (!filingRubric.ok && pending.length) {
      const report = [
        ...(decision.report ? [decision.report] : []),
        `Halted: #${issue} has correctness finding${pending.length === 1 ? '' : 's'} to file or log, and the priority rubric could not be read (${filingRubric.error}) — no finding is filed at a guessed priority (#4340).`,
        ...pending.map((t) => `  - ${findingAt(t.finding)} — ${t.reason}`),
        '  Resume: fix the board\'s .gh-pmu.json fields.priority or the rubric, then re-run the outcome step.',
      ].join('\n');
      return { action: 'halt', issue, attributedTo: 'filing', findings: decision.findings || findingLines(null, tier3), filed: [], report };
    }
    const split = decideFiling({
      toFile: pending, notFiled: pendingLow, classifications,
      rubric: filingRubric.ok ? filingRubric : { scale: [], threshold: null, classes: new Map() },
      isDeployed: isDeployed || ((f) => deployedPerManifest(f, root)), securityCriteria: securityCriteriaOf(cls),
    });
    toFile = split.file.map((t) => withNear(t, 'filingReason'));
    logged = split.log.map((l) => withNear(pendingLow.some((n) => n.finding === l.finding) ? { ...l, lowImpact: true } : l, 'why'));
  }

  const recordOf = (x) => ({ id: recordId(stamp, x.finding), criterion: x.finding.criterion, file: x.finding.file || null, line: lineOrNull(x.finding.line), evidence: x.finding.evidence || '', ...(x.near ? { near: x.near } : {}) });
  const lists = { filed: listOf('filed'), logged: listOf('logged'), repeats: unique([...listOf('repeats'), ...repeats]) };
  // Writes `base` with every number, log entry and repeat so far.
  const persist = (base) => {
    const record = { ...base };
    for (const [key, list] of Object.entries(lists)) if (list.length) record[key] = list;
    fs.writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
    onWrite(fixRecordFile(issue));
  };
  const priorFindings = (prior && prior.findings) || [];
  const nonPass = ((tier3 && tier3.findings) || []).filter((x) => x.status !== 'pass');
  const priorBase = prior || { issue, reviewedHead: null, head, findings: [] };
  const filedEntry = (f) => ({ number: f.number, criterion: f.finding.criterion, file: f.finding.file, line: f.finding.line, reason: f.reason, priority: f.priority, filingReason: f.filingReason, ...classOf(f), ...(f.near ? { near: f.near } : {}), ...(f.warning ? { warning: f.warning } : {}) });
  const loggedEntry = (l) => ({ criterion: l.finding.criterion, file: l.finding.file, line: l.finding.line, reason: l.reason, why: l.why, ...classOf(l), ...(l.near ? { near: l.near } : {}), log: l.log || reviewLog }); // the file holding it; an earlier day's is not this one's

  let filed = [];
  if (toFile.length) {
    // #4705: one issue per group of nearby findings.
    const groups = groupByProximity(toFile);
    const leads = groups.map((g) => leadOf(g, filingRubric.scale));
    const names = loadCriterionNames(root);
    const phraseOf = (criterion) => (cls.phrases && cls.phrases.get(criterion)) || null;
    const categoriesOf = (criterion) => (cls.codeReviewCategories && cls.codeReviewCategories.get(criterion)) || [];
    const bugOf = (t) => buildFindingBug({
      issue, finding: t.finding, reason: `${t.reason}; ${t.filingReason}`, priority: t.priority, severity: t.severity || 'medium',
      categories: categoriesOf(t.finding.criterion), phrase: phraseOf(t.finding.criterion), name: names.get(t.finding.criterion) || null, root, branch,
      overSites: !!(cls.filedOverSites && cls.filedOverSites.has(t.finding.criterion)),
    });
    const entries = groups.map((g, k) => {
      const bugs = g.map(bugOf);
      return mergeFindingBugs(bugs, bugs[g.indexOf(leads[k])]);
    });
    let result;
    try {
      // Body files go to the OS temp dir, never the root a sibling reviewer
      // is watching (#3907; the parent-scratch rule of --concurrent). The
      // board whose scale checks each priority is the project's (#4340).
      // #4587: an entry built from a review finding has had neither judged
      // gate applied, so the call gives the override reason, never a
      // gatesApplied declaration.
      result = fileIssues(entries, { cwd: require('os').tmpdir(), projectDir: root, gatesSkipped: 'merge-back rubric filing: gates not judged' });
    } catch (e) {
      result = { ok: false, results: entries.map((_e, index) => ({ index, ok: false, number: null, error: String(e && e.message ? e.message : e).split('\n')[0] })) };
    }
    filed = toFile.map((t) => {
      const k = groups.findIndex((g) => g.includes(t));
      const r = (result.results || []).find((x) => x.index === k) || {};
      // A grouped finding carries its issue's priority, and says when that is not its own (#4705).
      const { priority } = leads[k];
      const raisedTo = priority === t.priority ? {} : { filingReason: `${t.filingReason}; one issue with the findings near it, at ${priority}` };
      // ok with no number is file-issue.js's "created, number not parsed":
      // the issue exists, so it is filed — re-filing would duplicate it.
      return { ...t, ...raisedTo, priority, ok: !!r.ok, number: Number.isInteger(r.number) ? r.number : null, error: r.ok ? null : (r.error || 'not filed'), warning: r.ok && !Number.isInteger(r.number) ? (r.warning || 'filed, but no issue number was reported') : null };
    });
    lists.filed = [...lists.filed, ...filed.filter((f) => f.ok).map((f) => ({ ...recordOf(f), number: f.number, priority: f.priority, reason: f.reason, filingReason: f.filingReason, ...classOf(f), ...(f.warning ? { warning: f.warning } : {}), review: stamp }))];
    // Recorded before anything else can throw — the review log write below —
    // so a re-run reuses these numbers instead of filing duplicates (#4340
    // review), a partial failure's included.
    if (filed.some((f) => f.ok)) persist(priorBase);
    const failed = filed.filter((f) => !f.ok);
    if (failed.length) {
      const done = [...reused, ...filed.filter((f) => f.ok)];
      const report = [
        ...(decision.report ? [decision.report] : []),
        `Halted: #${issue} has correctness finding${failed.length === 1 ? '' : 's'} that no fix cycle resolves, and filing ${failed.length === 1 ? 'it' : 'them'} through file-issue.js failed — an unfiled finding is never admitted (#3907).`,
        ...failed.map((f) => `  - ${findingAt(f.finding)} — ${f.reason}: ${f.error}`),
        ...done.map((f) => `  - filed ${numberText(f.number)}: ${findingAt(f.finding)} (kept in ${fixRecordFile(issue)}; not filed again)`),
        `  Resume: re-run the outcome step — it files only what is left — or fix ${failed.length === 1 ? 'it' : 'them'} first.`,
      ].join('\n');
      return { action: 'halt', issue, attributedTo: 'filing', findings: decision.findings || findingLines(null, tier3), filed: done.map((f) => ({ number: f.number, criterion: f.finding.criterion, file: f.finding.file, line: f.finding.line })), report };
    }
  }

  // #4340: the logged findings go to the review's log file — written only
  // when there is one, merged into what an earlier review of the issue that
  // day left there — and to the comment and the report below. A review that
  // does not admit writes it too; the parent commits it only once one admits,
  // or it would join the range under review.
  let reviewLog = null;
  if (logged.length) {
    reviewLog = reviewLogPath(issue, today);
    const logFile = path.join(root, reviewLog);
    let priorText = '';
    try { priorText = fs.readFileSync(logFile, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, formatReviewLog({ issue, today, threshold: filingRubric && filingRubric.ok ? filingRubric.threshold : null, entries: logged, priorText, branch }));
    onWrite(reviewLog);
    lists.logged = [...lists.logged, ...logged.map((l) => ({ ...recordOf(l), reason: l.reason, why: l.why, ...classOf(l), ...(l.impact ? { impact: l.impact } : {}), ...(l.lowImpact ? { lowImpact: true } : {}), log: reviewLog, review: stamp }))];
  }

  const current = [...reused, ...filed];
  const repeatReport = (r) => `Repeat, not filed again: ${findingAt(r)} — ${r.evidence} — of ${r.of.map(refText).join(', ')}`;
  const reportLinesOf = ({ filed: f, logged: l, repeats: again }) => [
    ...f.map((x) => `Correctness finding filed ${numberText(x.number)} at ${x.priority}: ${findingAt(x)} — ${x.reason}; ${x.filingReason}`),
    ...l.map((x) => `Correctness finding logged, not filed: ${findingAt(x)} — ${x.why} (${x.log})`),
    ...again.map(repeatReport),
    ...claimed.refused,
  ];

  if (!admitting) {
    if (correctness.length) {
      let reviewedHead = null;
      try { reviewedHead = String(git(['rev-parse', head]) || '').trim() || null; } catch (_e) { reviewedHead = null; }
      // #4729: the held findings are recorded above as filed or logged; the
      // record's findings are the rest, what the fix cycle is to resolve.
      const apart = new Set([...due.toFile, ...due.notFiled].map((t) => t.finding));
      // #4021: the paths this cycle may expand into; Tier 1's re-run reads them.
      // #4117: a path an earlier scope-declared recovery carried stays carried.
      const expandedScope = [...new Set([...listOf('expandedScope'), ...(Array.isArray(decision.expandedScope) ? decision.expandedScope : [])])];
      // Which restate a record: as the cycle finding each pairs with did, else
      // by what it repeats. A later review's pairing reads it.
      const restated = new Map([...pairBesideRecords(priorFindings, nonPass, repeatOf)].map(([p, f]) => [f, p.restates]));
      const marked = (f) => {
        // Unpaired, it restates a record no other finding here sits nearer to.
        const nearest = (r) => !nonPass.some((o) => lineApart(r, o) < lineApart(r, f) && repeatOf(o).includes(r));
        const ids = restated.has(f) ? restated.get(f) : repeatOf(f).filter(nearest).map((r) => r.id).filter(Boolean);
        return ids && ids.length ? { ...f, restates: ids } : f;
      };
      persist({ issue, reviewedHead, head, findings: correctness.filter((f) => !apart.has(f)).map(marked), ...(expandedScope.length ? { expandedScope } : {}) });
    } else if (logged.length || repeats.length) {
      persist(priorBase);
    }
    const out = correctness.length ? { ...decision, fixRecord: fixRecordFile(issue) } : decision;
    if (!reviewLog && loggedAgain.length) reviewLog = loggedAgain[loggedAgain.length - 1].log;
    const now = { filed: current.map(filedEntry), logged: [...loggedAgain, ...logged].map(loggedEntry), repeats };
    if (!now.filed.length && !now.logged.length && !now.repeats.length && !claimed.refused.length) return out;
    return { ...out, correctnessReport: { ...now, reviewLog }, report: [decision.report, ...reportLinesOf(now)].filter(Boolean).join('\n') };
  }

  // The admitting comment names the whole run's: what earlier reviews filed
  // and logged, then this one's.
  const reusedRecords = new Set(reused.map((f) => f.record));
  const earlierFiled = listOf('filed').filter((r) => !reusedRecords.has(r)).map(asItem);
  const earlierLogged = listOf('logged').filter((r) => !relogged.has(r)).map(asItem);
  // This review's own, whichever run recorded each, in the order the decision
  // names them: a re-run's table and lists are then the first run's.
  const dueOrder = new Map([...due.toFile, ...due.notFiled].map((t, i) => [t.finding, i]));
  const inDueOrder = (list) => [...list].sort((a, b) => dueOrder.get(a.finding) - dueOrder.get(b.finding));
  const ownFiled = inDueOrder(current);
  const ownLogged = inDueOrder([...[...relogged].map(([r, finding]) => ({ ...r, finding })), ...logged]);
  const allLogged = [...earlierLogged, ...ownLogged];
  const belowThreshold = allLogged.filter((l) => !l.lowImpact);
  const filedResult = (fl) => `filed ${numberText(fl.number)}${fl.reason ? ` (${fl.reason})` : ''}${fl.priority ? ` at ${fl.priority}` : ''}${fl.filingReason ? ` — ${fl.filingReason}` : ''}`;
  const loggedResult = (lg) => `logged (${lg.reason}) — ${lg.why}`;

  // Each earlier finding pairs with at most one re-review finding (nearest
  // line), so two findings of one criterion in one file stay two rows. A
  // re-raise that is plainly a record's is not the still-flagged form of one
  // the fix cycle had (#4729).
  const paired = pairBesideRecords(priorFindings, nonPass, repeatOf);
  const rows = [];
  const fixed = [];
  const shown = new Set();
  for (const p of priorFindings) {
    // #4356: an outside-scope finding is never fixed by the cycle, so no
    // commit is credited to it and it is never listed as fixed.
    const outside = p.outsideScope === true;
    const commits = outside ? [] : fixingCommits({ git, issue, from: prior.reviewedHead, head, file: p.file });
    const now = paired.get(p);
    let fl = (now && ownFiled.find((x) => x.finding === now)) || null;
    // #4722: the issue filed for the re-review's wording does not hold this
    // row's evidence, so the row names none; that finding gets its own row.
    const reworded = !!fl && !sameEvidence(fl.finding, p);
    if (reworded) fl = null;
    // A low-impact one too: the row says what became of it.
    const lg = (!fl && now && ownLogged.find((x) => x.finding === now)) || null;
    if (fl || lg) shown.add(fl || lg);
    const again = now ? repeatOf(now) : [];
    let result = now ? 'still flagged' : (outside ? 'not fixed — outside scope, not repeated by the re-review' : 'resolved');
    if (reworded) result = 'still flagged in different words — see the re-review\'s own row';
    if (again.length) result = `still flagged${sameEvidence(now, p) ? '' : ' in different words'} → repeat of ${again.map(recordRef).map(refText).join(', ')}, not filed again`;
    else if (fl) result = `still flagged → ${filedResult(fl)}`;
    else if (lg) result = `still flagged → ${loggedResult(lg)}`;
    rows.push({ finding: p, commits, result });
    if (!now && !outside) fixed.push({ criterion: p.criterion, file: p.file, line: p.line, commits });
  }
  for (const fl of earlierFiled) rows.push({ finding: fl.finding, commits: [], result: `not fixed → ${filedResult(fl)}` });
  for (const lg of earlierLogged) rows.push({ finding: lg.finding, commits: [], result: `not fixed → ${loggedResult(lg)}` });
  for (const fl of ownFiled) if (!shown.has(fl)) rows.push({ finding: fl.finding, commits: [], result: filedResult(fl) });
  for (const lg of ownLogged) if (!lg.lowImpact && !shown.has(lg)) rows.push({ finding: lg.finding, commits: [], result: loggedResult(lg) });

  // The record outlives this call (#3913): it is removed by clearFixRecord()
  // only once the comment carrying its table is posted, so a failed post
  // re-runs with the filed numbers and the prior-findings rows intact.
  if (prior || current.length || logged.length) persist(priorBase);
  const unclassified = decision.unclassified || [];
  const section = formatFixCycleRecord(rows, unclassified);
  if (!reviewLog && allLogged.length) reviewLog = allLogged[allLogged.length - 1].log;
  const correctnessReport = {
    fixed,
    filed: [...earlierFiled, ...ownFiled].map(filedEntry),
    logged: allLogged.map(loggedEntry),
    repeats: lists.repeats,
    reviewLog,
    unclassified,
  };
  const reportLines = [
    ...fixed.map((f) => `Correctness finding fixed: ${findingAt(f)}${f.commits.length ? ` (${f.commits.map((c) => c.slice(0, 8)).join(', ')})` : ''}`),
    ...reportLinesOf(correctnessReport),
    ...unclassifiedLines(unclassified),
  ];
  const out = { ...decision, correctnessReport };
  if (reportLines.length) out.report = [decision.report, ...reportLines].filter(Boolean).join('\n');
  if (decision.comment) {
    const logPaths = [...new Set(allLogged.map((l) => l.log || reviewLog))].join('`, `');
    const lowOnly = reviewLog && !belowThreshold.length ? ['', `Low-impact findings logged to \`${logPaths}\` (#4340).`] : [];
    // The low-impact ones have no row or line above to name a near record in (#4729).
    const lowNear = allLogged.filter((l) => l.lowImpact && l.near);
    const lowNearLines = lowNear.length ? ['', '### Low impact, near an earlier filed or logged finding', ...lowNear.map((l) => `- ${mdAt(l.finding)} — ${String(l.finding.evidence || '').replace(/\n/g, ' ')} (${l.why})`)] : [];
    const extra = [...(section ? ['', section] : []), ...loggedLines(belowThreshold, logPaths), ...lowOnly, ...lowNearLines, ...repeatLines(lists.repeats)];
    if (extra.length) out.comment = { ...decision.comment, body: [decision.comment.body, ...extra].join('\n') };
  }
  return out;
}

/**
 * Resume after compaction mid fix cycle (#3141, Corner Case 5): the parent
 * re-reads the worktree branch and re-runs every tier once; that run is the
 * single fix cycle, whatever was or was not sent before the loss. Given
 * `git`, the range starts at memberBase() (#3293), as Tier 1's does since
 * #3263; without it, at the recorded tip.
 */
function resumeFixCycle({ member = {}, trackerTip = '<tracker-tip>', git } = {}) {
  const base = git ? memberBase({ git, trackerTip, branch: member.branch }) : trackerTip;
  const range = `${base}..${member.branch}`;
  return {
    fixCycles: 1,
    resumedFromCompaction: true,
    rerunAllTiers: true,
    range,
    instruction: `Re-read the worktree branch ${member.branch} at ${member.worktreePath} and re-run Tiers 1–3 once over ${range}; trust no verdict from before compaction. This re-run counts as the one fix cycle: a pass merges, a fail halts.`,
  };
}

/**
 * The paths the post-merge pass reviews (#3141, Corner Case 2): the union of
 * every member's diff and the paths the regeneration runner rewrote — a
 * regenerated file no member's diff named is reviewed too, and named as such.
 */
function postMergeSet({ memberDiffs = {}, regenerated = [] } = {}) {
  const inDiffs = new Set(Object.values(memberDiffs).flat());
  const paths = [...new Set([...inDiffs, ...regenerated])].sort();
  return { paths, regeneratedOutsideDiffs: regenerated.filter((p) => !inDiffs.has(p)).sort() };
}

/** Commits in the range as `{sha, parents, message}`, from a `%H%x1f%P%x1f%B%x1e` log. */
function parseCommitsWithParents(raw) {
  return String(raw || '')
    .split('\x1e')
    .map((record) => record.replace(/^\s+/, ''))
    .filter(Boolean)
    .map((record) => {
      const [sha, parents, ...rest] = record.split('\x1f');
      return { sha, parents: (parents || '').trim().split(/\s+/).filter(Boolean), message: rest.join('\x1f').trim() };
    });
}

/**
 * Paths two or more group members changed outside their declared scope
 * (#3272). Per issue, `outside-declared-scope` stays advisory (#2520); two
 * members sharing an undeclared path is a group fact that one member's
 * check cannot see, and it is what turns into a merge conflict or a silent
 * overwrite. Pure.
 *
 * @param {Array<{issue: number, body: string, changed: string[]}>} members
 * @returns {{ok: boolean, overlaps: Array<{path: string, members: number[]}>}}
 */
function undeclaredOverlap(members = []) {
  const byPath = new Map();
  for (const m of members) {
    const declared = scopeDrift.parseDeclaredScope(m.body || '').paths;
    for (const p of new Set(m.changed || [])) {
      if (scopeDrift.matchesAny(p, declared)) continue;
      if (!byPath.has(p)) byPath.set(p, []);
      byPath.get(p).push(m.issue);
    }
  }
  const overlaps = [...byPath]
    .filter(([, issues]) => issues.length > 1)
    .map(([p, issues]) => ({ path: p, members: issues }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { ok: overlaps.length === 0, overlaps };
}

/** The halt text for an undeclared overlap, naming every member involved. */
function overlapMessage(overlaps) {
  return `Group members changed the same file outside their declared scope: ${overlaps.map((o) => `${o.path} (${o.members.map((n) => `#${n}`).join(', ')})`).join('; ')}. Declare the path in one member's Files to modify, or run those members in separate groups.`;
}

/**
 * Tier 1 for the group's post-merge pass, on the tracker (#3158).
 *
 * The per-member Tier 1 cannot stand in for it over `<base>..<head>`: merge-
 * back merges with `--no-ff`, and those merge commits carry no `Refs #N`, so
 * every one would fail attribution. Here a merge commit is SKIPPED and listed
 * — mergeBack aborts any merge git cannot complete, so a merge it made carries
 * no authored content of its own — and every other commit must name a member
 * (or, for the regenerated-commit step's commit, the root issue — the epic,
 * or the branch tracker's own issue: `epic` carries either, #3272). Scope is
 * checked per member over that member's own commits; a root-only commit may
 * touch only the regenerated paths. Suites run at the root over the
 * union of touched files, parallel suites only: the group's exclusive suites
 * are the deferred-suites step's, already run before this pass.
 *
 * @param {{base: string, head?: string, members: Array<{issue: number, body: string}>,
 *   epic?: number, regenerated?: string[], cwd: string, git: Function,
 *   suites?: object[], runSuite?: Function, protectedPaths?: object[], registrarExemption?: object,
 *   prior?: number[], own?: string[], recorded?: Array<{sha: string, paths?: string[]}>,
 *   reuse?: {cleanMerge?: boolean, tier1?: Object<number, object>, untrusted?: Array<{issue: number, reason: string}>}}} input
 *   `reuse` (#3774): each member's Tier 1 result and whether its merge-back
 *   was clean. The suites Tier 1 ran are not re-run when decideSuiteReuse()
 *   finds the head's tree is the tree Tier 1 tested; `suiteReuse` reports the
 *   decision either way, naming the tree.
 *   `recorded` (#3286): the regenerated commits the run state holds. Each
 *   one on this range's first-parent line counts as `own`, and its paths join
 *   `regenerated`, so the regenerated-paths check runs without a typed --own.
 *   `prior` (#3274): run members merged in an EARLIER rolling batch. A batch's
 *   range starts at its members' earliest worktree tip, which can predate an
 *   earlier batch's merge; those members' commits are listed in
 *   `priorSkipped`, never attributed here and never failed — that batch's own
 *   pass already covered them.
 *   `liveWorktrees` / `worktreeMembers` (#4094): the `.tmp-wt-*` directories
 *   under `cwd` (read before the runs and after each when omitted) and the run
 *   ledger's members. A suite run whose failures worktreeAttribution() finds
 *   wholly accounted for by failing tests under live worktrees is those
 *   members' failure — listed in `worktreeFailures`, never a tracker failure;
 *   anything it cannot account for keeps the run the tracker's.
 */
function runGroupTier1({
  base, head = 'HEAD', members = [], epic, regenerated: givenRegenerated = [], cwd, git,
  suites = [], runSuite, runSelector, protectedPaths, registrarExemption, prior = [], own: givenOwn = [], recorded = [], reuse,
  liveWorktrees, worktreeMembers = [], deferSuites = false,
}) {
  const range = `${base}..${head}`;
  // #4094: the .tmp-wt-* worktrees live under the root while the suites run —
  // read before the runs and again after each, since a sibling's worktree can
  // be created mid-run; one torn down mid-run stays in the union.
  const liveBefore = Array.isArray(liveWorktrees) ? liveWorktrees : liveWorktreeDirs(cwd);
  const liveNow = () => (Array.isArray(liveWorktrees) ? liveWorktrees : [...new Set([...liveBefore, ...liveWorktreeDirs(cwd)])]);
  const failures = [];
  const issues = members.map((m) => m.issue);
  const owner = (message) => {
    const hit = issues.find((n) => refPattern(n).test(message));
    if (hit !== undefined) return hit;
    return epic !== undefined && refPattern(epic).test(message) ? epic : null;
  };

  // Classified by structure, never by message (#3263). The tracker's first-
  // parent line holds the merge-backs, the parent's own commits (--own, e.g.
  // the regenerated-commit) and anything another session committed there,
  // which is external: reported, never failed. A member's commits are its
  // merge-back's second-parent side; only those are attributed by message.
  const LOG = '--format=%H%x1f%P%x1f%B%x1e';
  const line = parseCommitsWithParents(git(['log', '--first-parent', LOG, range]));
  const mergeBacks = line.filter((c) => c.parents.length > 1);
  // #3286: the regenerated-commit step records its sha (and the paths it
  // committed) in the run state, so the commit is the parent's own whether or
  // not --own names it. Matched by sha against this range's first-parent line —
  // a recorded sha outside the range adds nothing — and never by message.
  const lineShas = new Set(line.filter((c) => c.parents.length <= 1).map((c) => c.sha));
  const recordedHere = (recorded || []).filter((r) => r && lineShas.has(r.sha));
  const own = [...givenOwn, ...recordedHere.map((r) => r.sha)];
  const regenerated = [...new Set([...givenRegenerated, ...recordedHere.flatMap((r) => r.paths || [])])];
  // #3284: an --own entry is `<sha>` (the parent's root-issue commit, e.g. the
  // regenerated-output commit) or `<sha>=<member>` (a commit Steps 4d/4e made
  // on the tracker FOR that member after its merge-back). The second is
  // credited to the member, so its scope-drift — the registrar exemption
  // included — reads it; credited to the root it was checked against the
  // regenerated paths only, and as a bare unnamed sha it was external.
  // #3293: each sha is resolved to its full form first — matched by string, an
  // abbreviated one never equaled a line sha and its commit read as external.
  // An entry that resolves to no commit on this range's first-parent line is
  // reported in `ownUnmatched`, never dropped silently.
  const resolveSha = (sha) => {
    try {
      const out = git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
      const full = String(out && out.stdout !== undefined ? out.stdout : out || '').trim();
      return /^[0-9a-f]{40}$/.test(full) ? full : sha;
    } catch (_e) {
      return sha;
    }
  };
  const ownMember = new Map();
  const ownUnmatched = [];
  const ownShas = own.map((entry) => {
    const [given, member] = String(entry).split('=');
    const sha = lineShas.has(given) ? given : resolveSha(given);
    if (!lineShas.has(sha)) ownUnmatched.push(String(entry));
    if (member !== undefined && /^\d+$/.test(member)) ownMember.set(sha, Number(member));
    return sha;
  });
  const ownSet = new Set(ownShas);
  const external = line.filter((c) => c.parents.length <= 1 && !ownSet.has(c.sha)).map((c) => c.sha);
  const memberSide = [];
  const mergesSkipped = mergeBacks.map((c) => c.sha);
  for (const m of mergeBacks) {
    for (const c of parseCommitsWithParents(git(['log', LOG, `${m.parents[0]}..${m.parents[1]}`]))) {
      if (c.parents.length > 1) { if (!mergesSkipped.includes(c.sha)) mergesSkipped.push(c.sha); continue; }
      if (!memberSide.some((x) => x.sha === c.sha)) memberSide.push(c);
    }
  }
  const priorOf = (message) => prior.find((n) => !issues.includes(n) && refPattern(n).test(message));
  const priorSkipped = memberSide.filter((c) => owner(c.message) === null && priorOf(c.message) !== undefined).map((c) => c.sha);
  const ownCommits = line.filter((c) => c.parents.length <= 1 && ownSet.has(c.sha)).map((c) => ({
    sha: c.sha,
    issue: ownMember.has(c.sha) ? ownMember.get(c.sha) : (epic === undefined ? 'root' : epic),
  }));
  const commits = [
    ...memberSide.filter((c) => !priorSkipped.includes(c.sha)).map((c) => ({ sha: c.sha, issue: owner(c.message) })),
    ...ownCommits,
  ];
  const unattributed = commits.filter((c) => c.issue === null).map((c) => c.sha);
  if (unattributed.length > 0) {
    failures.push({ check: 'attribution', message: `Commit(s) on the tracker naming no group member${epic !== undefined ? ` or root issue #${epic}` : ''}: ${unattributed.join(', ')}.` });
  }

  const dirty = parsePorcelain(git(['status', '--porcelain'], { cwd }));
  const hostWritten = dirty.filter(isHostWritten);
  const dirtyPaths = dirty.filter((p) => !isHostWritten(p));

  // core.quotePath=false (#3377): a non-ASCII name arrives as itself, not as a
  // C-quoted octal string scope-drift would compare against the declaration.
  const nameStatusOf = (shas) => shas.map((sha) => git(['-c', 'core.quotePath=false', 'show', '--name-status', '--pretty=format:', sha])).join('\n');
  const touched = new Set();
  const perMember = {};
  for (const m of members) {
    const shas = commits.filter((c) => c.issue === m.issue).map((c) => c.sha);
    const scope = scopeDrift.run({
      issue: m.issue,
      body: m.body,
      gitLog: nameStatusOf(shas),
      protectedPaths: protectedPaths || scopeDrift.loadProtectedPaths(),
      registrarExemption: registrarExemption === undefined ? scopeDrift.loadRegistrarExemption() : registrarExemption,
    });
    scope.touched.forEach((p) => touched.add(p));
    perMember[m.issue] = { ok: scope.ok, violations: scope.violations, touched: scope.touched };
    if (!scope.ok) {
      failures.push({ check: 'scope-drift', message: `Scope-drift halt for #${m.issue}: ${scope.violations.map((v) => v.path || v.file || JSON.stringify(v)).join(', ')}.` });
    }
  }
  // #3272: members that merged cleanly can still share an undeclared path.
  const overlap = undeclaredOverlap(members.map((m) => ({ issue: m.issue, body: m.body, changed: perMember[m.issue].touched })));
  if (!overlap.ok) failures.push({ check: 'undeclared-overlap', message: overlapMessage(overlap.overlaps), overlaps: overlap.overlaps });

  // The root issue's commits and the parent's own (--own) may touch only the
  // regenerated paths.
  const rootShas = commits.filter((c) => c.issue === 'root' || (epic !== undefined && !issues.includes(epic) && c.issue === epic)).map((c) => c.sha);
  if (rootShas.length) {
    const rootPaths = parseNameStatus(nameStatusOf(rootShas)).map((r) => r.path);
    rootPaths.forEach((p) => touched.add(p));
    const allowed = new Set(regenerated);
    const outside = [...new Set(rootPaths.filter((p) => !allowed.has(p)))];
    if (outside.length > 0) {
      failures.push({ check: 'regenerated', message: `Commit(s) naming only root issue #${epic === undefined ? '<root>' : epic} touch paths no regeneration step reported: ${outside.join(', ')}.` });
    }
  }

  // #3277: only an uncommitted path the group touched — members' diffs ∪
  // regenerated — fails; any other (a pre-existing bump, a peer's edit) is
  // named as advisory. A new untracked directory is listed as `dir/`, not its
  // files, so it is inside the set when a touched path lies under it (#3263).
  const groupSet = [...new Set([...touched, ...regenerated])];
  const inGroup = (p) => (p.endsWith('/') ? groupSet.some((t) => String(t).startsWith(p)) : groupSet.includes(p));
  const uncommitted = dirtyPaths.filter(inGroup);
  const uncommittedAdvisory = dirtyPaths.filter((p) => !inGroup(p));
  if (uncommitted.length > 0) {
    failures.push({ check: 'uncommitted', message: `Uncommitted work on the tracker in paths the group touched: ${uncommitted.join(', ')}.` });
  }

  const suiteRuns = [];
  const selections = selectorSelections({ suites, changedFiles: [...touched], root: cwd, runSelector });
  // #4034: the suites run in the tracker checkout, so a touched path absent
  // from it was deleted by the group and never reaches a {files} command.
  const exists = cwd ? (f) => require('fs').existsSync(path.resolve(cwd, f)) : undefined;
  // #4089: this pass runs at the tracker root, where a kept .tmp-wt-* worktree
  // sits — a whole-tree run carries its suite's declared worktreeExclude.
  const scoped = scopedInvocations({ suites, changedFiles: [...touched], inWorktree: true, selections, selectionTier: 'sweep', exists, excludeWorktrees: true });
  // #3774: a clean merge, nothing regenerated and the head's tree equal to the
  // tree Tier 1 tested — the suites Tier 1 ran would repeat its verdict, so
  // their results stand, named. A suite Tier 1 deferred always runs.
  const suiteReuse = decideSuiteReuse({ reuse, regenerated, members, head, git });
  const reusedIds = [];
  // #4315: a rolling batch defers its suite runs to the run-level Step 4f
  // sweep, except a suite whose own configuration this batch changed.
  const configChanged = deferSuites ? suiteConfigChanges({ suites, touched: [...touched], base, head, git }) : new Map();
  const deferredToSweep = [];
  const ranHere = [];
  for (const run of scoped.runs) {
    const suiteIds = run.suiteIds || [run.suiteId];
    const files = [...(run.files || [])];
    if (deferSuites) {
      const changed = suiteIds.filter((id) => configChanged.has(id));
      if (changed.length === 0) { deferredToSweep.push(...suiteIds); continue; }
      ranHere.push(...changed.map((suiteId) => ({ suiteId, reasons: configChanged.get(suiteId) })));
    }
    const { cwd: runCwd, refused } = suiteRunCwd(cwd, run.cwd);
    if (refused) {
      // #4374: refused, never run — and a refused suite is not a pass.
      suiteRuns.push(suiteRunRecord(run, { suiteIds, command: run.command, cwd: runCwd, files, exitCode: null, ok: false, verdict: refused }));
      continue;
    }
    const from = suiteReuse.reused ? reusableRun(run, suiteReuse.sources) : null;
    if (from) {
      reusedIds.push(...suiteIds);
      suiteRuns.push({ suiteIds, command: run.command, cwd: runCwd, files, exitCode: 0, ok: true, reused: { from, tree: suiteReuse.tree } });
      continue;
    }
    const result = runSuite ? runSuite({ command: run.command, cwd: runCwd, suiteIds, files, mode: run.mode }) : { exitCode: null };
    // #4094: a run that failed only in live member worktrees is theirs.
    const inWorktrees = result.exitCode === 0 ? null : worktreeAttribution(result, { live: liveNow(), members: worktreeMembers });
    suiteRuns.push(suiteRunRecord(run, { suiteIds, command: run.command, cwd: runCwd, files, exitCode: result.exitCode, ok: result.exitCode === 0, ...runResultFields(result, run.command), ...(inWorktrees ? { worktreeFailures: inWorktrees } : {}) }));
  }
  // #4315: a suite whose configuration changed but whose files the batch did
  // not touch has no run above — it runs over the whole tree, as Step 4f
  // would. An exclusive one stays with the run-end deferred-suites step.
  const leftToDeferredSuites = [];
  const notRunHere = [];
  if (deferSuites) {
    const covered = new Set(scoped.runs.flatMap((r) => r.suiteIds || [r.suiteId]));
    for (const [suiteId, reasons] of configChanged) {
      if (covered.has(suiteId)) continue;
      const suite = suites.find((s) => s.id === suiteId);
      if (!suite) continue;
      if (suite.concurrency === 'exclusive' || (scoped.deferred || []).some((d) => d.suiteId === suiteId)) {
        leftToDeferredSuites.push({ suiteId, reasons });
        continue;
      }
      const plan = sweepInvocations({ suites: [suite], changedFiles: [...touched], excludeWorktrees: true });
      if (plan.runs.length === 0) {
        // Named, never dropped: a manual-only suite, an empty selection, or
        // one this sweep scope leaves out has nothing to run here.
        const why = (plan.manualOnly || []).includes(suiteId) ? 'manual-only'
          : (plan.selectedNone || []).some((s) => s.suiteId === suiteId) ? 'selected none'
            : 'not swept';
        notRunHere.push({ suiteId, reasons, why });
        continue;
      }
      ranHere.push({ suiteId, reasons });
      for (const run of plan.runs) {
        const { cwd: runCwd, refused } = suiteRunCwd(cwd, run.cwd);
        if (refused) {
          // #4374: refused, never run — no phase of it spawns.
          const command = (run.phases || []).map((p) => p.command).join(' && ');
          suiteRuns.push(suiteRunRecord(run, { suiteIds: [suiteId], command, cwd: runCwd, files: [], exitCode: null, ok: false, verdict: refused }));
          continue;
        }
        // Every phase in order, as Step 4f runs them: a failed prepare runs
        // no tests and is the run's failure.
        for (const phase of run.phases || []) {
          const result = runSuite ? runSuite({ command: phase.command, cwd: runCwd, suiteIds: [suiteId], files: [], mode: phase.phase }) : { exitCode: null };
          const inWorktrees = result.exitCode === 0 ? null : worktreeAttribution(result, { live: liveNow(), members: worktreeMembers });
          suiteRuns.push(suiteRunRecord({ ...run, command: phase.command }, { suiteIds: [suiteId], command: phase.command, cwd: runCwd, files: [], phase: phase.phase, exitCode: result.exitCode, ok: result.exitCode === 0, ...runResultFields(result, phase.command), ...(inWorktrees ? { worktreeFailures: inWorktrees } : {}) }));
          if (result.exitCode !== 0) break;
        }
      }
    }
  }
  const worktreeFailures = suiteRuns.filter((r) => r.worktreeFailures).flatMap((r) => r.worktreeFailures.map((w) => ({ worktree: w.worktree, issue: w.issue, suiteIds: r.suiteIds, tests: w.tests })));
  const failed = suiteRuns.filter((r) => !r.ok && !r.worktreeFailures);
  if (failed.length > 0) {
    failures.push({ check: 'suites', message: `Suite run(s) failed on the tracker: ${failed.map((r) => `${r.suiteIds.join('+')} (exit ${r.exitCode})${excerptSuffix(r)}`).join(', ')}.` });
  }
  // #4315 resume review: a deferring pass owns only the suites whose
  // configuration changed; any other suite the scoped plan could not run is
  // deferred to Step 4f with the rest, never a failure of this batch.
  const notRunScope = deferSuites ? { ...scoped, notRun: (scoped.notRun || []).filter((n) => configChanged.has(n.suiteId)) } : scoped;
  if (deferSuites) for (const n of scoped.notRun || []) if (!configChanged.has(n.suiteId)) deferredToSweep.push(n.suiteId);
  const notRun = notRunFailure(notRunScope);
  if (notRun) failures.push(notRun);

  return {
    tier: 1,
    level: 'group',
    ok: failures.length === 0,
    failures,
    range,
    commits,
    mergesSkipped,
    priorSkipped,
    external,
    ...(ownUnmatched.length ? { ownUnmatched } : {}),
    ...(worktreeFailures.length ? { worktreeFailures } : {}),
    hostWritten,
    uncommitted,
    uncommittedAdvisory,
    perMember,
    touched: [...touched],
    suiteRuns,
    // #4315 review: a deferring pass has no suite result to reuse, and
    // claiming a re-run there would name runs that never happened.
    suiteReuse: deferSuites
      ? { reused: false, reason: 'deferred-to-step-4f', message: 'No suite result reused: the suites were deferred to Step 4f.', suites: [], rerun: suiteRuns.flatMap((r) => r.suiteIds) }
      : reuseReport(suiteReuse, reusedIds, suiteRuns),
    deferredSuites: scoped.deferred || [],
    suitesAdvisory: notRunAdvisory(scoped),
    ...(deferSuites ? { suitesDeferred: suitesDeferredReport(deferredToSweep, ranHere, leftToDeferredSuites, notRunHere) } : {}),
  };
}

/**
 * Split a command into words the way a shell groups them: whitespace
 * separates words, and a single- or double-quoted span joins its spaces to
 * the word around it. Quotes are kept for the caller to strip. A linear scan,
 * so no input can make it backtrack.
 */
function shellWords(command) {
  const words = [];
  let word = '';
  let quote = null;
  for (const ch of String(command)) {
    if (quote) {
      word += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      word += ch;
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (word) words.push(word);
      word = '';
    } else {
      word += ch;
    }
  }
  if (word) words.push(word);
  return words;
}

/**
 * The file paths a suite entry names in its commands (#4315): its runner
 * configuration, such as `jest.ci.config.js` in `npx jest -c jest.ci.config.js`.
 * A token is a path when it has an extension and no placeholder.
 */
function suiteNamedFiles(suite) {
  const commands = [suite.full, suite.prepare, suite.scoped && suite.scoped.command, suite.sweepSelect,
    suite.scopedSelect === 'paired' ? null : suite.scopedSelect];
  // A command runs in the suite's own cwd (test-runner.js suiteCwd), so a
  // file it names is resolved from there to a root-relative path; one that
  // resolves outside the root names nothing in the batch (#4315 review).
  const cwd = typeof suite.cwd === 'string' ? suite.cwd.replace(/\\/g, '/') : '.';
  const files = new Set();
  for (const command of commands.filter((c) => typeof c === 'string')) {
    // Quote-aware: a quoted word keeps its spaces (`-c "web app/x.js"`).
    for (const raw of shellWords(command)) {
      const token = raw.replace(/^-[^=\s"']*=/, '').replace(/["']/g, '').replace(/\\/g, '/');
      if (!token || token.includes('{') || token.startsWith('-')) continue;
      if (!/^[\w./ -]+\.[A-Za-z0-9]+$/.test(token) || /^\d/.test(token)) continue;
      const rel = path.posix.normalize(path.posix.join(cwd, token));
      if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) continue;
      files.add(rel);
    }
  }
  return [...files];
}

/**
 * The suites whose own configuration a batch changed (#4315), each with its
 * reasons: its `framework-config.json` `testing.suites[]` entry differs between
 * `base` and `head`, or a file its commands name was touched. Such a suite
 * still runs in a deferring post-merge pass; every other suite waits for the
 * run-level Step 4f sweep.
 *
 * @returns {Map<string, string[]>}
 */
function suiteConfigChanges({ suites = [], touched = [], base, head = 'HEAD', git }) {
  const touchedSet = new Set(touched);
  const entriesAt = (ref) => {
    try {
      const out = git(['show', `${ref}:framework-config.json`]);
      const json = JSON.parse(String(out && out.stdout !== undefined ? out.stdout : out || ''));
      return (json.testing && Array.isArray(json.testing.suites)) ? json.testing.suites : [];
    } catch (_e) {
      return [];
    }
  };
  const configTouched = touchedSet.has('framework-config.json');
  const before = configTouched ? entriesAt(base) : [];
  const after = configTouched ? entriesAt(head) : [];
  const changes = new Map();
  for (const suite of suites) {
    const reasons = [];
    if (configTouched) {
      const was = before.find((s) => s && s.id === suite.id);
      const now = after.find((s) => s && s.id === suite.id);
      if (JSON.stringify(was) !== JSON.stringify(now)) reasons.push('its testing.suites[] entry changed');
    }
    const named = suiteNamedFiles(suite).filter((f) => touchedSet.has(f));
    if (named.length) reasons.push(`runner configuration it names changed: ${named.join(', ')}`);
    if (reasons.length) changes.set(suite.id, reasons);
  }
  return changes;
}

/** The suitesDeferred entry a deferring post-merge pass reports (#4315). */
function suitesDeferredReport(deferred, ranHere, leftToDeferredSuites = [], notRunHere = []) {
  const suites = [...new Set(deferred)];
  const named = (list) => list.map((r) => `${r.suiteId} (${r.reasons.join('; ')})`).join(', ');
  const ran = ranHere.length ? ` Run here: ${named(ranHere)}.` : '';
  const left = leftToDeferredSuites.length ? ` Configuration changed, left to the run-end deferred-suites step: ${named(leftToDeferredSuites)}.` : '';
  const none = notRunHere.length ? ` Configuration changed, not run here: ${notRunHere.map((r) => `${r.suiteId} (${r.why})`).join(', ')}.` : '';
  return {
    to: 'Step 4f',
    suites,
    ranHere,
    leftToDeferredSuites,
    notRunHere,
    message: `Suites deferred to Step 4f: ${suites.length ? suites.join(', ') : 'none selected'} — the run-level sweep tests the merged tree after the last batch.${ran}${left}${none}`,
  };
}

/** The suiteReuse entry a group pass reports (#3774): the decision, the suites reused and those run. */
function reuseReport(decision, reusedIds, suiteRuns) {
  // `sources` carries whole Tier 1 documents; the report keeps only the decision.
  const rest = { ...decision };
  delete rest.sources;
  const rerun = suiteRuns.filter((r) => !r.reused).flatMap((r) => r.suiteIds);
  if (!decision.reused) return { ...rest, suites: [], rerun };
  // Reuse was allowed but no run qualified: say so, never a silent reuse claim.
  if (reusedIds.length === 0) {
    return { ...rest, reused: false, reason: 'no-matching-run', message: `Suites re-run on the tracker: the tree ${decision.tree} matches, but no member Tier 1 run covers these suites.`, suites: [], rerun };
  }
  const tail = rerun.length ? ` Run here: ${rerun.join(', ')}.` : '';
  return { ...rest, suites: reusedIds, rerun, message: `${decision.message} Reused: ${reusedIds.join(', ')}.${tail}` };
}

/**
 * A rolling batch's post-merge range (#3274): from the earliest worktree tip
 * among the batch's members to the batch's last commit. `bases` is every
 * member's tip in the order it was recorded at worktree creation — on one
 * tracker branch the first recorded is the ancestor of the rest. A member
 * with no recorded tip is refused, never guessed.
 *
 * @param {{members: number[], bases: Array<{issue: number, tip: string}>, head: string}} input
 * @returns {{ok: boolean, base: string|null, head: string|null, error: string|null}}
 */
function batchRange({ members = [], bases = [], head } = {}) {
  const missing = members.filter((n) => !bases.some((b) => b.issue === n && b.tip));
  if (missing.length > 0) {
    return { ok: false, base: null, head: null, error: `No recorded worktree tip for ${missing.map((n) => `#${n}`).join(', ')}.` };
  }
  if (!head) return { ok: false, base: null, head: null, error: 'No --head: name the batch\'s last commit.' };
  const first = bases.find((b) => members.includes(b.issue));
  return { ok: true, base: first.tip, head, error: null };
}

/**
 * The group's post-merge pass verdict: Tiers 1–2 over `postMergeSet` on the
 * tracker. A fail halts on the second-review-fail terms. `tier1` is
 * `runGroupTier1`'s result (#3158).
 */
function postMergeOutcome({ group, tier1, tier2, worktreesKept = [], epic, selection = [], added = [], addedNotStarted = [], restored = [], unswept = [] } = {}) {
  const ok = tier1 && tier1.ok && (!tier2 || tier2.ok !== false);
  // Another session's commits on the tracker are reported, never failed (#3263).
  const external = (tier1 && tier1.external) || [];
  // #3774: a reuse is named in the report, never a silent skip.
  const reuse = tier1 && tier1.suiteReuse && tier1.suiteReuse.reused ? { suiteReuse: tier1.suiteReuse.message } : {};
  // #4315: a deferral is named in the report, never a silent skip.
  if (tier1 && tier1.suitesDeferred) reuse.suitesDeferred = tier1.suitesDeferred.message;
  // #4094: a failure located under a live member worktree is that member's.
  const worktreeFailures = (tier1 && tier1.worktreeFailures) || [];
  const inWorktrees = worktreeFailureLines(worktreeFailures);
  const attributed = worktreeFailures.length ? { worktreeFailures, worktreeReport: inWorktrees.join('\n') } : {};
  if (ok) return { action: 'report-group', group, ...(external.length ? { external } : {}), ...reuse, ...attributed };
  const report = [
    `Halted: post-merge pass failed for group ${group} on the tracker.`,
    ...findingLines(tier1, null).map((l) => `  ${l}`),
    ...inWorktrees.map((l) => `  ${l}`),
    ...(tier2 && tier2.ok === false && tier2.reason ? [`  Tier 2: ${tier2.reason}`] : []),
    // This pass runs after teardown (#3264): only what teardown kept is still there.
    ...(worktreesKept.length
      ? ['  Worktrees kept for inspection:', ...worktreesKept.map((w) => `    - ${w.worktreePath}${w.branch ? ` (${w.branch})` : ''}`)]
      : ['  Worktrees: none kept — teardown removed the group\'s worktrees before this pass; the merged commits are on the tracker.']),
    ...unsweptLines(unswept),
    ...addedLinesOf(added, addedNotStarted),
    `  Resume: inspect the tracker, then ${resumeOf(epic, selection, added, restored)}.`,
  ].join('\n');
  return { action: 'halt', group, report, ...attributed };
}

/**
 * Run every tier for one member and decide (#3141). `review` is the injected
 * reviewer: it takes the Tier 3 request and returns the reviewer's final
 * message. Everything else is what runTier1 and planTier3 take. `briefContext`
 * ({domains, frameworkPath}), when given, replaces projectContext(root)'s
 * read of framework-config.json (#3575).
 *
 * The fix-cycle scope contract is the tier1 and outcome CLIs' (#4021, #4026):
 * the member's fix record's `expandedScope` reaches runTier1, and
 * `peerScopes` (the paths the other running members declare; null when any
 * is unknown — nothing expands) and `protectedPaths` reach decideOutcome.
 */
function evaluateMember({
  member = {}, body, trackerTip, git, suites = [], runSuite, runSelector, protectedPaths, registrarExemption,
  acceptanceCriteria, filesToModify = [], charterPath, noReview = false, skillPresent, review, schema,
  fixCycles = 0, resumedFromCompaction = false, epic, root = process.cwd(), briefContext, peerScopes = [],
  derivedOutputCheck = scopeDrift.hasCommandMinimizeChain(root),
} = {}) {
  // The minimize chain is detected in `root`, not process.cwd(): the two
  // differ whenever the caller names a root (#3998 review).
  const expandedScope = recordedExpandedScope(root, member.issue);
  const tier1 = runTier1({
    issue: member.issue, body, trackerTip, branch: member.branch, worktreePath: member.worktreePath,
    git, suites, runSuite, runSelector, protectedPaths, registrarExemption, derivedOutputCheck,
    scopeExpansion: expandedScope, root,
  });
  const acs = acceptanceCriteria || tier1.acceptanceCriteria.items;
  // #4083: the re-review reviewer sees the same expansion Tier 1 accepted.
  const plan = planTier3({ issue: member.issue, acceptanceCriteria: acs, filesToModify, expandedScope, range: tier1.range, charterPath, noReview, skillPresent, ...briefOf(briefContext, root), root, touched: (tier1.scope && tier1.scope.touched) || [] });
  let tier3 = plan;
  if (!plan.skipped) {
    let text;
    try {
      text = review(plan.request);
    } catch (e) {
      // A non-Error throw (a string, undefined) keeps its cause (#3604).
      text = `reviewer failed: ${e && e.message ? e.message : String(e)}`;
    }
    tier3 = parseReview(text, { issue: member.issue, schema, root });
    // #4233: the plan's restamp note survives the review, or this caller never sees it.
    if (plan.restamp) tier3 = { ...tier3, restamp: plan.restamp };
  }
  const tier2 = buildTier2({ issue: member.issue, files: tier1.scope.touched, acceptanceCriteria: acs });
  return { tier1, tier2, tier3, ...decideOutcome({ member, tier1, tier3, fixCycles, resumedFromCompaction, epic, root, protectedPaths, peerScopes, recordedScope: expandedScope }) };
}

// ─── Reviewed hashes in .code-review-manifest.json (#3131) ───

const MANIFEST_FILENAME = '.code-review-manifest.json';

/** `git diff --name-status` rows as `{status, path, oldPath}`; a rename carries both paths. */
function parseNameStatus(raw) {
  return String(raw || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [code, rawA, rawB] = line.split('\t');
      // Still C-quoted for a quote, backslash or control byte (#3377).
      const a = rawA === undefined ? rawA : unquoteGitPath(rawA);
      const b = rawB === undefined ? rawB : unquoteGitPath(rawB);
      const status = code[0];
      if ((status === 'R' || status === 'C') && b) return { status: 'R', path: b, oldPath: a };
      return { status, path: a, oldPath: null };
    });
}

/**
 * The paths a `git log --name-status` read leaves deleted at its tip (#4034):
 * git log lists newest first, so a path's first record is its last change —
 * `D`, or the old side of a rename. A path deleted and later re-added is
 * present; one added and later deleted is not. A copy's source (`C`, which
 * git log emits under diff.renames=copies) still exists, so a copy row says
 * nothing about it — parseNameStatus folds `C` into `R`, so the raw code is
 * read here.
 */
function deletedInLog(raw) {
  const latest = new Map();
  for (const line of String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [r] = parseNameStatus(line);
    const copied = line[0] === 'C';
    if (r.path && !latest.has(r.path)) latest.set(r.path, r.status === 'D' ? 'deleted' : 'present');
    if (r.oldPath && !copied && !latest.has(r.oldPath)) latest.set(r.oldPath, 'deleted');
  }
  return new Set([...latest].filter(([, state]) => state === 'deleted').map(([p]) => p));
}

/** The manifest's `sha256:` content hash of a file, as /code-review computes it. */
function hashFile(cwd, rel) {
  const crypto = require('crypto');
  const fs = require('fs');
  return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(path.join(cwd, rel))).digest('hex');
}

/** Why a Tier 3 result records nothing, or null when it records. */
function recordingBlocked(tier3) {
  if (!tier3 || tier3.skipped) return 'tier-3-skipped';
  if (tier3.ok === false || !tier3.verdict) return 'tier-3-unreadable';
  if (tier3.verdict === 'fail') return 'tier-3-failed';
  return null;
}

/** A diff-review finding in the manifest's finding shape. */
function toManifestFinding(f) {
  return {
    file: f.file,
    lineStart: f.line === null || f.line === undefined ? 0 : f.line,
    lineEnd: f.line === null || f.line === undefined ? 0 : f.line,
    category: f.criterion,
    domain: null,
    severity: f.status === 'fail' ? 'high' : 'low',
    description: f.evidence || '',
    recommendation: '',
  };
}

/**
 * The manifest after a member's Tier 3 verdict (#3131), pure over its input.
 *
 * pass → every file in the merged range is `approved` at its merge-time
 * hash, zero findings. warn → every such file is `flagged`, carrying the
 * reviewer's non-pass findings that name it (possibly none), so
 * `/code-review` re-queues it. A deleted file loses its entry; a renamed
 * file's entry moves to the new path, keeping `issueRefs` and `domains`, as a
 * modified file keeps its own. Everything else — other entries, `version`,
 * `lastRun`, `charter` — is untouched. fail, skipped or unreadable → the
 * same manifest back, unchanged, with the reason.
 */
function applyReviewedHashes(manifest, { cwd, tier3, changes = [], today } = {}) {
  const reason = recordingBlocked(tier3);
  const report = { written: false, reason, approved: [], flagged: [], removed: [], moved: [] };
  if (reason) return { manifest, ...report };

  const next = JSON.parse(JSON.stringify(manifest || {}));
  if (next.version === undefined) next.version = 1;
  if (next.lastRun === undefined) next.lastRun = today;
  if (!next.charter) next.charter = {};
  if (!next.files) next.files = {};

  const warnOnly = tier3.verdict === 'warn';
  const findingsFor = (rel) => (warnOnly ? (tier3.findings || []).filter((f) => f.file === rel && f.status !== 'pass').map(toManifestFinding) : []);

  for (const c of changes) {
    if (c.status === 'D') {
      if (next.files[c.path]) { delete next.files[c.path]; report.removed.push(c.path); }
      continue;
    }
    let prior = next.files[c.path];
    if (c.status === 'R' && c.oldPath) {
      prior = next.files[c.oldPath] || prior;
      delete next.files[c.oldPath];
      report.moved.push({ from: c.oldPath, to: c.path });
    }
    const findings = findingsFor(c.path);
    next.files[c.path] = {
      contentHash: hashFile(cwd, c.path),
      status: warnOnly ? 'flagged' : 'approved',
      reviewedAt: today,
      findingCount: findings.length,
      findings,
      issueRefs: prior && Array.isArray(prior.issueRefs) ? [...prior.issueRefs] : [],
      domains: prior && Array.isArray(prior.domains) ? [...prior.domains] : [],
    };
    (warnOnly ? report.flagged : report.approved).push(c.path);
  }
  return { manifest: next, ...report, written: true };
}

/**
 * Read, apply and write the project's manifest. Nothing is written when the
 * verdict records nothing, so a fail or a skip leaves the file byte-identical.
 */
function recordReviewedHashes({ cwd = process.cwd(), issue, tier3, changes = [], today = new Date().toISOString().slice(0, 10) } = {}) {
  const fs = require('fs');
  const file = path.join(cwd, MANIFEST_FILENAME);
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    manifest = { version: 1, lastRun: today, charter: {}, files: {} };
  }
  const result = applyReviewedHashes(manifest, { cwd, tier3, changes, today });
  if (result.written) fs.writeFileSync(file, JSON.stringify(result.manifest, null, 2) + '\n');
  return { issue, file, ...result };
}

/** Which recorded entries still match the file on disk — a changed file is `stale`. */
function verifyRecordedHashes({ cwd = process.cwd(), manifest, paths = [] } = {}) {
  const current = [];
  const stale = [];
  for (const rel of paths) {
    const entry = manifest && manifest.files && manifest.files[rel];
    let hash = null;
    try { hash = hashFile(cwd, rel); } catch { hash = null; }
    (entry && hash === entry.contentHash ? current : stale).push(rel);
  }
  return { current, stale };
}

/**
 * Whether the gate permits the merge. Any Tier 1 failure forbids it — so an
 * unattributed or uncommitted member never merges. A Tier 3 that ran must
 * have returned `pass` or `warn`; a `fail`, or a document nobody could read,
 * forbids it. A reported skip does not. A `warn` carrying a correctness
 * finding (#3907) forbids it while the fix cycle is still due (an in-scope
 * finding, `fixCycles` 0); after it, the filing fallback admits it.
 *
 * It takes `decideOutcome`'s inputs and applies the same `admission` rule, so
 * for the same inputs it is true exactly when `decideOutcome(...).action` is
 * `merge` (#3935) — the declared scope is read from `tier1.scope.declaredScope`.
 */
function mayMerge({ tier1, tier3, fixCycles = 0, reviewCycles = 1, resumedFromCompaction = false, classes, root = process.cwd(), protectedPaths, peerScopes = [], fileLines, worktreePath } = {}) {
  const cycles = resumedFromCompaction ? Math.max(fixCycles, 1) : fixCycles;
  const lineRoot = worktreePath ? path.resolve(root, worktreePath) : root;
  return admission({ tier1, tier3, cycles, reviewCycles: cycleLimit(reviewCycles), classes, root, protectedPaths, peerScopes, fileLines, lineRoot }).admitted;
}

// ─── Command-line entry point (#3158) ───
//
// The concurrent run's gate steps name these subcommands. Before them the
// tiers were library functions only, and a live run's parent wrote its own
// driver to call them. Every subcommand prints one JSON envelope on stdout;
// suite output goes to stderr so the envelope stays parseable.

const USAGE = [
  'Usage: node .claude/scripts/shared/lib/merge-back-gate.js <subcommand> [options]',
  '  tier1       --issue N --branch B --worktree P --tracker-tip SHA [--body-file F] [--out F]',
  '  tier3-plan  --issue N --tracker-tip SHA --branch B [--body-file F] [--no-review]',
  '  review-plan --issue N [--base SHA] [--work-root N] [--body-file F] [--no-review] [--nonstop: accepted, no effect since #4340] — sequential /work (#3457): the issue\'s Refs #N commits since the branch base, or the reported skip',
  '  review-outcome --issue N --tier3 F --tree-before F --tree-before-sha SHA [--body-file F] [--fix-cycles N: #4223 — the count in the fix record is read too; the larger is used and a disagreement reported] [--work-root N: #4223 — the issue, epic or tracker /work was given, whose invocation the fix record is counted in; default the root the record was stamped under (#4250), else --issue] [--review-retries N] [--nonstop: accepted, no effect since #4340 — the top-level reviewCycles sets the fix-cycle limit in every mode] [--classifications F --classifications-sha SHA: #4340 — the parent session rubric class and matched signal per finding; at or above the rubric file threshold is filed, below is logged to Construction/Code-Reviews/. The file is read, and passes the tree check, only when its sha256 matches --classifications-sha (from hash --file F)] [--gate-wrote F=SHA ...: #4729 — re-running a halted review, the files its halt named; this member\'s fix record and review logs pass the tree check while unchanged, and fail it once changed] [--post-comment] [--post-review-fix: #4035 — a review over --nonstop post-review fix commits; its fix cycle is spent, so a fail halts]',
  '  record-post-review-fix --issue N --commit SHA --failure F [--detail D] [--rereview R] — #4035: records a --nonstop post-review fix in the issue\'s ## Work Review comment (edited in place, or posted)',
  '  hash        --file F — #4340: the sha256 of one file inside the root, as review-outcome and outcome take it in --classifications-sha',
  '  record-layer --issue N [--work-root N] --layer self-check|sub-agent-review|step-4-reread (--member-result F | --finding T ... | --none) [--post-comment] — #4406: stages what a verification layer raised in .tmp-gate-<N>-layers.json; review-outcome and outcome add the diff review and render the record in the comment they post. --member-result (self-check only) records each selfCheck entry that is not pass. --post-comment, once that comment is posted, edits its record section in place',
  '  tree-snapshot --out F [--clear F ...] [--member N [--work-root N]: #4410 — a --concurrent gate member; refused while its staged layer record has no sub-agent-review entry]',
  '  outcome     --issue N --worktree P [--branch B] --tier1 F --tier1-sha SHA [--tier3 F --tree-before F --tree-before-sha SHA [--sibling N ...] [--ledger F: the run ledger; a worktree it names appearing or disappearing during the review is reported as runWorktrees, never failed] | --no-review] [--fix-cycles N: #4250 — the count in the fix record is read too; the larger is used and a disagreement reported] [--work-root N: #4250 — the issue, epic or tracker /work was given, whose invocation the fix record is counted in; default --epic, else the root the record was stamped under, else --issue] [--review-retries N] [--nonstop: accepted, no effect since #4340 — the top-level reviewCycles sets the fix-cycle limit in every mode] [--resumed] [--epic N] [--selection N,N: #4100 — the members of a selection run; a halt resumes with /work --issues] [--unswept N ...] [--classifications F --classifications-sha SHA: #4340, as review-outcome] [--gate-wrote F=SHA ...: #4729, as review-outcome] [--state F: #4545 — the run state; an action halt marks it ended: true, halted: true, as merge-back\'s halt does, and an unwritable one is a stateWarning, never a change to the halt] [--post-comment]',
  '  merge-back  --tracker T --member N:BRANCH[:WORKTREE] ... [--epic N] [--unswept N ...] [--selection N,N] [--body-file N=F ...] [--hold-tier1 N ...] [--run-issue N ...] [--max-agents N --agent-source flag|probe|default [--other-sessions N]] [--state F] [--agent-sizing W] — the agent options (#4542) carry the run\'s agent count, its source and the other sessions counted, so a halt report prints the Agents line; --state F names the run state, which supplies the count when no --max-agents is given (--max-agents wins over the count --state F records); a halt marks the --state run state ended: true, halted: true (#4543), as nextSteps marks its own halts, and an unwritable one is a stateWarning, never a change to the exit code; --run-issue names a run member an earlier merge-back merged, so its commits are not reported external (#4530); with two or more members, fails before merging when they share a path outside their declared scope; after a clean merge it reclaims each merged member (#3799: re-check, worktree-teardown.js, git branch -d, its scratch — tier1 kept for each --hold-tier1 N) and reports reclaimed and kept; a halt reclaims nothing',
  '  group-tier1 --base SHA [--head H] --member N ... [--body-file N=F ...] [--epic N: the root issue — the epic, or the own issue of a branch tracker] [--selection N,N] [--regenerated P ...] [--group G] [--unswept N ...] [--prior N ...] [--kept-worktree P ...] [--ledger F: #4094 — the run ledger; a suite failure located only under a live .tmp-wt-* worktree is attributed to the member it records there, never the tracker\'s] [--own SHA ...] [--state F: the run-state file, read contained in the root; its recorded regenerated commits count as --own, so an unreadable one (or one not a JSON object) is refused before Tier 1 (#3286), with a stateWarning; an outcome.action halt marks it ended: true, halted: true (#4545), an unwritable one a stateWarning, never a change to the halt] [--member-tier1-sha N=SHA ... [--member-tier1 N=F, default .tmp-gate-<N>-tier1.json] --clean-merge: #3774 — reuse each member\'s Tier 1 suite results when the merge was clean, nothing was regenerated and the head\'s tree is the tree Tier 1 tested] [--defer-suites: #4315 — a rolling batch defers its suite runs to the run-level Step 4f sweep, except a suite whose own configuration the batch changed]',
  '  batch-range --member N ... --base-of N=SHA ... --head H',
  '  worktree-attribution --output F --exit-code N [--ledger F] — #4094: whether a failed Step 4f sweep command\'s captured output is wholly accounted for by failing tests under live .tmp-wt-* worktrees (attributed: true, naming each member), by group-tier1\'s rule; otherwise the failure is the tracker\'s',
  '  clear-member --issue N [--ledger F] [--keep-tier1 | --tier1-only] — removes the member\'s gate files and brief; keeps all when the ledger\'s worktree for N still exists',
  '  reclaim     --reclaim [N:]wt/<branch>:<path> ... — #3714: re-checks each worktree is on the tracker and clean, removes a lock left by its own creation (reason initializing, #3853), tears it down through worktree-teardown.js, deletes its branch with git branch -d and clears a recorded member\'s scratch except its layer record and its Tier 3 reviewed-head record, which clear-member removes (#4505, #4539)',
  '  clear-run   --file F ... [--run-record] — removes the run\'s state and ledger; top-level .tmp-gate-/brief-/rolling-/concurrent- files only, and this session\'s /work run record (--run-record alone removes only that: any Step 6 STOP or halt)',
  '  Common: --root DIR (default: the current directory). Bodies not given by --body-file are read with gh pmu view N --body-stdout.',
].join('\n');

const REPEATABLE = new Set(['--member', '--member-tier1', '--member-tier1-sha', '--regenerated', '--body-file', '--unswept', '--clear', '--sibling', '--prior', '--base-of', '--kept-worktree', '--own', '--file', '--reclaim', '--hold-tier1', '--finding', '--run-issue', '--gate-wrote']);
/** A commit SHA as review-plan --base accepts it (#3468): 4-40 hex characters, nothing git could read as an option or a range. */
const BASE_SHA_PATTERN = /^[0-9a-fA-F]{4,40}$/;
const BOOLEAN = new Set(['--no-review', '--resumed', '--post-comment', '--keep-tier1', '--tier1-only', '--nonstop', '--clean-merge', '--post-review-fix', '--defer-suites', '--none', '--run-record']);

/** `<subcommand> --flag value ...` → `{sub, opts}`; repeatable flags collect arrays. */
function parseCliArgs(argv) {
  const [sub, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) return { sub, opts, error: `unexpected argument: ${a}` };
    if (BOOLEAN.has(a)) { opts[a] = true; continue; }
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) return { sub, opts, error: `${a} requires a value` };
    i++;
    if (REPEATABLE.has(a)) (opts[a] = opts[a] || []).push(v);
    else opts[a] = v;
  }
  return { sub, opts, error: null };
}

/** Bounds on the CLI's spawns (#2469): git and gh calls, and one declared suite run. */
const CLI_GIT_TIMEOUT_MS = 60_000;
const CLI_SUITE_TIMEOUT_MS = 30 * 60_000;

function cliGit(root) {
  const { execFileSync } = require('child_process');
  return (args, opts = {}) => execFileSync('git', args, { cwd: opts.cwd || root, encoding: 'utf8', maxBuffer: 1e8, timeout: CLI_GIT_TIMEOUT_MS });
}

/** Runs a declared suite command verbatim — the project's command, never one composed here. */
function cliRunSuite({ command, cwd }) {
  const { spawnSync } = require('child_process');
  // nosemgrep: detect-child-process -- runs the project's declared suite command verbatim, by design
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe'], timeout: CLI_SUITE_TIMEOUT_MS });
  process.stderr.write(`$ ${command}  (cwd ${cwd})\n${r.stdout || ''}${r.stderr || ''}`);
  // #4117: the signal, spawn error and output tail let Tier 1 tell an
  // environmental failure from a finding (classifyEnvironmentalFailure).
  // #4095: stdout and stderr whole, so a failed run's excerpt can find the
  // failing test files anywhere in the output; failureExcerpt bounds it.
  return {
    exitCode: r.error ? (r.error.code === 'ENOENT' ? 127 : null) : r.status,
    signal: r.signal || null,
    spawnError: r.error ? r.error.code || null : null,
    output: `${r.stdout || ''}${r.stderr || ''}`.slice(-8000),
    stdout: r.stdout || '',
    stderr: r.stderr || '',
  };
}

/**
 * Post a merge decision's comment on the issue (#3276). The body goes to gh on
 * stdin (`--body-file -`), never through a file: while any Tier 3 reviewer
 * runs, a root write outside the gate files fails that review.
 * @returns {{issue: number, id: number|null, url: string}}
 */
function postComment({ issue, body, root, ghExec }) {
  const url = String(ghExec(['issue', 'comment', String(issue), '--body-file', '-'], { cwd: root, input: body })).trim();
  const m = url.match(/#issuecomment-(\d+)/);
  return { issue, id: m ? Number(m[1]) : null, url };
}

function cliGhExec(args, { cwd, input }) {
  const { execFileSync } = require('child_process');
  require('./gh.js').guardGhArgs(args, { cwd, spawnFns: [execFileSync], source: 'merge-back-gate.js' });
  return execFileSync('gh', args, { cwd, input, encoding: 'utf8', timeout: CLI_GIT_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
}

function readBody(root, issue, bodyFiles = {}) {
  const fs = require('fs');
  if (bodyFiles[issue]) return fs.readFileSync(path.resolve(root, bodyFiles[issue]), 'utf8');
  const { execFileSync } = require('child_process');
  const viewArgs = ['pmu', 'view', String(issue), '--body-stdout'];
  require('./gh.js').guardGhArgs(viewArgs, { cwd: root, spawnFns: [execFileSync], source: 'merge-back-gate.js' });
  return execFileSync('gh', viewArgs, { cwd: root, encoding: 'utf8', timeout: CLI_GIT_TIMEOUT_MS });
}

/** `--body-file F` (one issue) or `--body-file N=F` (several) → `{N: F}`. */
function bodyFileMap(values = [], soleIssue) {
  const map = {};
  for (const v of values) {
    const eq = v.indexOf('=');
    if (eq > 0 && /^\d+$/.test(v.slice(0, eq))) map[Number(v.slice(0, eq))] = v.slice(eq + 1);
    else if (soleIssue !== undefined) map[soleIssue] = v;
  }
  return map;
}

function requireOpts(opts, names) {
  const missing = names.filter((n) => opts[n] === undefined);
  return missing.length ? `missing ${missing.join(', ')}` : null;
}

function readJsonFile(root, file) {
  return JSON.parse(require('fs').readFileSync(path.resolve(root, file), 'utf8'));
}

/**
 * The `--classifications F` list (#4340) and whether its file is vouched for:
 * a JSON array, or an object whose `classifications` is one, of
 * `{ criterion, file, line, class, signal }`, each with an optional `repeatOf`
 * and `evidence` (#4729, repeatsByClassification()). The file is read only when its
 * sha256 matches `--classifications-sha` — the hash the parent took of the
 * file it wrote (`hash --file F`) — because the reviewer shares the root and
 * could write the same path (#4340 review); `vouched` is then its
 * root-relative path, which the tree check allows. The path is contained in
 * the root first, as group-tier1 and worktree-attribution contain theirs.
 *
 *   not given, or no such file        → undefined: no class was given
 *   outside the root, no or a wrong hash,
 *     unreadable, not a list           → a non-list value naming why, so
 *                                        decideFiling files every finding at
 *                                        the threshold as malformed
 *
 * @returns {{classifications: *, vouched: string|null}}
 */
function classificationsTrust(root, opts) {
  const file = opts['--classifications'];
  if (file === undefined) return { classifications: undefined, vouched: null };
  const invalid = (why) => ({ classifications: { invalid: true, why }, vouched: null });
  let abs;
  try {
    abs = require('./input-validation.js').safePath(root, file);
  } catch (_e) {
    return invalid('the classifications path is outside the project');
  }
  const fs = require('fs');
  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  if (!fs.existsSync(abs)) return { classifications: undefined, vouched: null };
  const given = opts['--classifications-sha'];
  if (!given) return invalid('no --classifications-sha was given, so the file is not trusted');
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { return invalid(`the classifications file could not be read: ${String(e && e.message ? e.message : e).split('\n')[0]}`); }
  if (sha256(text) !== String(given).toLowerCase()) return invalid('the classifications file does not match --classifications-sha, so it is not trusted');
  const vouched = rootRelative(root, file);
  let doc;
  try { doc = JSON.parse(text); } catch (_e) { return { classifications: { invalid: true, why: 'the classifications file is not valid JSON' }, vouched }; }
  if (Array.isArray(doc)) return { classifications: doc, vouched };
  return doc && Array.isArray(doc.classifications) ? { classifications: doc.classifications, vouched } : { classifications: { invalid: true, why: 'the classifications are not a list' }, vouched };
}

/** The filing decision's test seams the CLI passes through (#4340): `today`, `rubricPath`, `isDeployed`. */
const filingSeams = (seams) => Object.fromEntries(['today', 'rubricPath', 'isDeployed'].filter((k) => seams[k] !== undefined).map((k) => [k, seams[k]]));

/**
 * Parse a merge-back `--member` value, N:BRANCH[:WORKTREE] (#3168). A git
 * branch name cannot contain ':', but a Windows absolute worktree path does
 * (E:/...), so split at most twice and rejoin the remainder as the path.
 * @param {string} spec
 * @returns {{issue: number, branch: string, worktreePath: string|null}}
 */
function parseMemberSpec(spec) {
  const [n, branch, ...rest] = String(spec).split(':');
  const worktreePath = rest.length ? rest.join(':') : '';
  // #3694: the text is tested, not the conversion — Number('') is 0 and
  // Number('1e2') is 100, so a malformed N reads as NaN and is refused.
  const { isIssueNumber } = require('./input-validation.js');
  return { issue: isIssueNumber(n) ? Number(n) : NaN, branch, worktreePath: worktreePath || null };
}

/**
 * Parse a `reclaim --reclaim` value, `[N:]wt/<branch>:<path>` (#3714): the
 * issue is present for a ledger-recorded worktree, absent for one a cancelled
 * run never recorded. The path may hold ':' (E:/...), so it is the remainder.
 * @param {string} spec
 * @returns {{issue: number|null, branch: string, worktreePath: string, error?: string}}
 */
function parseReclaimSpec(spec) {
  const parts = String(spec).split(':');
  let issue = null;
  if (parts.length > 1 && !parts[0].startsWith('wt/')) {
    if (!/^[1-9][0-9]*$/.test(parts[0])) return { error: `not an issue number: ${parts[0]}` };
    issue = Number(parts.shift());
  }
  const branch = parts.shift() || '';
  const worktreePath = parts.join(':');
  if (!branch.startsWith('wt/')) return { error: `not a framework member branch: ${branch || '(none)'}` };
  if (!worktreePath) return { error: `no worktree path for ${branch}` };
  return { issue, branch, worktreePath };
}

/** A thrown value's message, trimmed — git errors end in a newline. */
const errText = (e) => String(e && e.message ? e.message : e).trim();

/**
 * Reclaim worktrees the user accepted (#3714). Per worktree: resolve a
 * relative path against `root`; read the branch the worktree has checked
 * out and refuse a detached HEAD or one differing from the `--reclaim`
 * branch (#3716); re-check that branch is an ancestor of the tracker HEAD
 * (exit 1 — commits off the tracker; any other failure — unresolvable) and
 * its tree is clean (untracked files count), else `refused` and nothing
 * touched; remove a lock with reason `initializing`, left by a creation
 * killed at its bound (#3853: `unlocked: true`, set only then), and no other
 * lock; tear down through `teardown` (worktree-teardown.js); once
 * `removed`, delete the branch the teardown reports with `git branch -d`
 * (refuses an unmerged branch — reported, never forced) and, for a recorded
 * member, clear its kept gate files and brief, the tier1 run record for
 * its branch's tree (#4173; `runRecordKept` says why when the tree cannot be
 * read) and every other run record naming its branch (#4198). A throw while reclaiming one
 * worktree is that worktree's `error` result; the rest are still processed.
 *
 * @param {{root: string, worktrees: Array<{issue: number|null, branch: string, worktreePath: string}>,
 *   git: Function, teardown: Function}} input
 * @returns {Array<{issue: number|null, branch: string, worktreePath: string,
 *   status: 'removed'|'kept'|'halted'|'refused'|'error', reason: string|null,
 *   branchDeleted: boolean, branchError?: string, cleared: string[], runRecordKept?: string}>}
 */
function reclaimWorktrees({ root, worktrees = [], git, teardown }) {
  return worktrees.map(({ issue, branch, worktreePath: given, scratch }) => {
    // #3716: a relative path names a worktree under the tracker root, so it
    // is resolved there before any git call runs in it or the teardown sees it.
    const worktreePath = path.isAbsolute(given) ? given : path.resolve(root, given);
    const out = { issue, branch, worktreePath, status: null, reason: null, branchDeleted: false, cleared: [] };
    try {
      return reclaimOne({ root, out, git, teardown, scratch });
    } catch (e) {
      return { ...out, status: 'error', reason: `reclaiming ${worktreePath} threw: ${errText(e)}` };
    }
  });
}

/**
 * The lock reason `git worktree list --porcelain` reports for `worktreePath`
 * (#3853): the reason text, `''` for a lock with none, or null when the
 * worktree is not locked, not listed or the list cannot be read — the caller
 * then removes no lock and the teardown decides.
 * @param {{git: Function, worktreePath: string}} input
 * @returns {string|null}
 */
function creationLockOf({ git, worktreePath }) {
  // Real paths, so a form git does not print — an 8.3 short name (#3150), a
  // link — still finds its entry; a path that does not exist compares as given.
  const norm = (p) => {
    let real = path.resolve(p);
    try { real = require('fs').realpathSync.native(real); } catch (_) { /* compared as given */ }
    const n = real.replace(/\\/g, '/');
    return process.platform === 'win32' ? n.toLowerCase() : n;
  };
  let listed;
  try {
    listed = String(git(['worktree', 'list', '--porcelain']) || '');
  } catch (_) {
    return null;
  }
  for (const block of listed.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const head = lines.find((l) => l.startsWith('worktree '));
    if (!head || norm(head.slice('worktree '.length)) !== norm(worktreePath)) continue;
    const lock = lines.find((l) => l === 'locked' || l.startsWith('locked '));
    return lock === undefined ? null : lock.slice('locked'.length).trim();
  }
  return null;
}

/**
 * One worktree's reclaim, for `reclaimWorktrees()`; `out` is its result
 * skeleton. `scratch` narrows a recorded member's cleared files (#3799) —
 * default `mergeBackScratch()` (#4505): the `reclaim` subcommand reclaims a
 * spawned single-issue member before Step 4g, which still reads the layer
 * record and the Tier 3 reviewed-head record (#4539); clear-member removes
 * both, and a later run's self-check replaces the layer record.
 */
function reclaimOne({ root, out, git, teardown, scratch }) {
  const { issue, branch, worktreePath } = out;
  // #3716: the re-check guards the worktree, so it reads the branch the
  // worktree has checked out — a stale or hand-edited argument naming
  // another branch must not pass the ancestor check on the wrong branch.
  // `symbolic-ref -q` exits 1, silently, on a detached HEAD.
  let checkedOut;
  try {
    checkedOut = String(git(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: worktreePath }) || '').trim();
  } catch (e) {
    if (e && e.status === 1) return { ...out, status: 'refused', reason: `${worktreePath} has a detached HEAD, not ${branch} — kept` };
    return { ...out, status: 'refused', reason: `cannot read the branch of ${worktreePath}: ${errText(e)} — kept` };
  }
  if (checkedOut !== branch) {
    return { ...out, status: 'refused', reason: `${worktreePath} has ${checkedOut || '(no branch)'} checked out, not ${branch} as --reclaim names — kept` };
  }
  try {
    git(['merge-base', '--is-ancestor', checkedOut, 'HEAD']);
  } catch (e) {
    // Exit 1 is git's "not an ancestor"; anything else (128: a bad ref)
    // means the branch could not be resolved at all.
    if (e && e.status === 1) return { ...out, status: 'refused', reason: `${checkedOut} has commits not on the tracker — kept` };
    return { ...out, status: 'refused', reason: `cannot resolve ${checkedOut} against the tracker: ${errText(e)} — kept` };
  }
  let dirty;
  try {
    dirty = String(git(['status', '--porcelain', '--untracked-files=all'], { cwd: worktreePath }) || '').trim();
  } catch (e) {
    return { ...out, status: 'refused', reason: `cannot read the tree of ${worktreePath}: ${errText(e)} — kept` };
  }
  if (dirty) return { ...out, status: 'refused', reason: `${worktreePath} has uncommitted or untracked changes — kept` };
  // #3853: a creation killed at its bound leaves the worktree locked with
  // reason `initializing`, and git refuses to remove a locked worktree.
  // The re-check above has passed, so that lock — and no other — is removed.
  if (creationLockOf({ git, worktreePath }) === 'initializing') {
    try {
      git(['worktree', 'unlock', worktreePath]);
      out.unlocked = true;
    } catch (e) {
      return { ...out, status: 'refused', reason: `cannot remove the initializing lock on ${worktreePath}: ${errText(e)} — kept` };
    }
  }
  const t = teardown({ root, worktreePath });
  out.status = t && t.status ? t.status : 'kept';
  out.reason = t && t.reason ? t.reason : null;
  if (!t || !t.ok) return out;
  const memberBranch = t.branch || checkedOut;
  // #4173: the implementer's tier1 run record (#4158) is keyed by the tree it
  // ran over. The member's Tier 1 read it before this merge, and once the
  // worktree is gone nothing reads it again, so it goes with the scratch.
  // Read before the branch is deleted; an unreadable tree keeps the record
  // and says why. A record for an earlier tree — an implementer run before a
  // fix cycle moved the branch — names no branch tip, so this lookup misses
  // it; it names the branch instead (#4198), and runRecordsOfBranch below
  // finds it. Only a record naming no branch is left to the stale-scratch sweep.
  let runRecord = null;
  if (issue) {
    try {
      // As treeOf reads it, but the failure is kept to report.
      const raw = git(['rev-parse', `${memberBranch}^{tree}`]);
      const name = require('./test-runner.js').tier1RecordFile(String(raw && raw.stdout !== undefined ? raw.stdout : raw || '').trim());
      if (isRunRecord(name)) runRecord = name;
      else out.runRecordKept = `git returned no tree for ${memberBranch}`;
    } catch (e) {
      out.runRecordKept = `cannot read the tree of ${memberBranch}: ${errText(e)}`;
    }
  }
  // #3716: delete the branch the teardown found on the worktree it removed
  // (the branch read above when it reports none), never the argument's.
  try {
    git(['branch', '-d', memberBranch]);
    out.branchDeleted = true;
  } catch (e) {
    out.branchError = errText(e);
  }
  if (issue) {
    // #4198: also every record naming the member's branch — one per tree a
    // fix-cycle commit superseded names no branch tip, so the lookup above
    // cannot find it.
    const records = [...new Set([...(runRecord ? [runRecord] : []), ...runRecordsOfBranch(root, memberBranch)])];
    out.cleared = clearScratch({ root, files: [...(scratch || mergeBackScratch(issue)), ...records] }).removed;
  }
  return out;
}

/**
 * The top-level tier1 run records (#4158) at `root` whose `branch` (#4198) is
 * `branch`. A record that cannot be read or parsed, or names no branch (one
 * written before #4198, or on a detached HEAD), is not the member's and is
 * left for the stale-scratch sweep.
 * @param {string} root
 * @param {string} branch
 * @param {object} [fs]
 * @returns {string[]}
 */
function runRecordsOfBranch(root, branch, fs = require('fs')) {
  if (!branch) return [];
  let names;
  try {
    names = fs.readdirSync(root);
  } catch (_e) {
    return [];
  }
  return names.filter(isRunRecord).filter((name) => {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
      return !!rec && rec.branch === branch;
    } catch (_e) {
      return false;
    }
  }).sort();
}

/** One POSIX shell word (#3717's rule): single-quoted, an embedded ' as '\''. */
const shWord = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/**
 * Reclaim the members a clean merge-back merged (#3799) — the same routine as
 * the `reclaim` subcommand (#3714), so teardown is never left to commands a
 * session composes. Each merged member is re-checked (its checked-out branch,
 * an ancestor of the new tracker tip, a clean tree), torn down through
 * `teardown` (worktree-teardown.js — never `git worktree remove`), its wt/*
 * branch deleted with `git branch -d`, and its scratch cleared; `holdTier1`
 * names members whose tier1 file a later step still reads, so it stays.
 *
 * A member that fails a check, has no worktree path, or whose teardown keeps
 * or halts is `kept`: worktree, branch and scratch untouched, with its reason
 * and the worktree-teardown.js command that tears it down once resolved.
 *
 * @param {{root: string, members: Array<{issue: number, branch: string, worktreePath: string|null}>,
 *   merged: Array<{issue: number}>, git: Function, teardown: Function, holdTier1?: number[]}} input
 * @returns {{reclaimed: object[], kept: object[]}}
 */
function reclaimMerged({ root, members = [], merged = [], git, teardown, holdTier1 = [] }) {
  const mergedSet = new Set(merged.map((m) => m.issue));
  const hold = new Set(holdTier1);
  const reclaimed = [];
  const kept = [];
  const command = (worktreePath) => `node .claude/scripts/shared/lib/worktree-teardown.js --root ${shWord(root)} --worktree ${shWord(worktreePath)}`;
  for (const m of members.filter((x) => mergedSet.has(x.issue))) {
    if (!m.worktreePath) {
      kept.push({ issue: m.issue, branch: m.branch, worktreePath: null, reason: 'no worktree path given in --member — nothing was torn down', command: null });
      continue;
    }
    const [r] = reclaimWorktrees({
      root, git, teardown,
      worktrees: [{ issue: m.issue, branch: m.branch, worktreePath: m.worktreePath, scratch: mergeBackScratch(m.issue, { holdTier1: hold.has(m.issue) }) }],
    });
    if (r.status === 'removed') reclaimed.push(r);
    else kept.push({ issue: r.issue, branch: r.branch, worktreePath: r.worktreePath, status: r.status, reason: r.reason || `teardown reported ${r.status}`, command: command(r.worktreePath) });
  }
  return { reclaimed, kept };
}

/** The teardown seam, else worktree-teardown.js — the one remover (#3124, #3186). */
const teardownOf = (seams) => seams.teardown || ((input) => require('./worktree-teardown.js').teardownWorktree(input));

/**
 * The review fix-cycle limit a CLI decision runs under (#4117, #4340), with
 * its source: the top-level `reviewCycles` through framework-config.js
 * resolveReviewCycles() — the resolver the `/nonstop-config` command reports,
 * so the two cannot disagree. The same in every /work mode: `--nonstop` no
 * longer changes it (#4340), so review-outcome and outcome read it alike.
 */
function reviewCycleLimitOf(root) {
  return require('./framework-config.js').resolveReviewCycles(root);
}

/**
 * The files a member's range changed, for the Tier 3 prompt's derived-output
 * line (#4117); [] when git cannot say — the prompt then reads the declaration.
 */
function memberTouched(git, range) {
  try {
    return String(git(['diff', '--name-only', range]) || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch (_e) {
    return [];
  }
}

/**
 * The fix cycles review-outcome and outcome count as spent (#4223, #4250),
 * read one way at both sites — the run's /work invocation, the fix record's
 * count in it, and that count reconciled with --fix-cycles (null when
 * omitted). The invocation is the run root's (rule 08 Step 1): --work-root,
 * the issue, epic or tracker /work was given, else `givenRoot` (outcome's
 * --epic). --work-root is validated as --issue is (isIssueNumber): '1e2' or
 * '7 ' is refused, never read as #100 or #7 — a refusal comes back as
 * `{ error }`.
 *
 * Given no root at all, the reader uses the root the writer stamped on the
 * record (`workRoot`), so both resolve the same invocation: the issue's own
 * ledger row from an earlier /work never makes this run's record look stale.
 * The issue itself is the root only without a stamped one, or when a /work
 * on the issue started after the stamp — that later run's record is not this one.
 *
 * @param {{root: string, opts: object, seams: object}} ctx - runCli's context
 */
function cliSpentFixCycles({ root, opts, seams }, issue, givenRoot) {
  const { isIssueNumber } = require('./input-validation.js');
  if (opts['--work-root'] !== undefined && !isIssueNumber(opts['--work-root'])) return { error: '--work-root takes the issue number /work was given' };
  const sessionPid = seams.sessionPid !== undefined ? seams.sessionPid : require('./announce-ledger.js').normalizeSessionPid(process.env.CLAUDE_PID);
  let workRoot = issue;
  if (opts['--work-root'] !== undefined) workRoot = Number(opts['--work-root']);
  else if (givenRoot !== undefined) workRoot = givenRoot;
  else {
    const record = readFixRecord(root, issue);
    const stamped = record && Number.isInteger(record.workRoot) && record.workRoot >= 1 ? record.workRoot : null;
    if (stamped !== null && stamped !== issue) {
      const own = currentWorkInvocation({ root, workRoot: issue, sessionPid });
      const ownIsLater = !!own && !!record.invocation && invocationRecordedAfter({ root, later: own.id, earlier: record.invocation });
      if (!ownIsLater) workRoot = stamped;
    }
  }
  const invocation = currentWorkInvocation({ root, workRoot, sessionPid });
  const fromRecord = recordedFixCycles({ root, issue, invocation });
  const given = opts['--fix-cycles'] === undefined ? null : (cliNum(opts['--fix-cycles']) || 0);
  return { workRoot, invocation, fromRecord, fixCyclesSpent: reconcileFixCycles({ given, recorded: fromRecord.recorded }) };
}

/** A numeric option as runCli reads it: undefined stays undefined. */
const cliNum = (v) => (v === undefined ? undefined : Number(v));

/**
 * The one context every subcommand handler is given (#4383): the parsed
 * subcommand and options, the --root, the seams, and what runCli used to
 * build inline from them — the git, suite and selector runners, the body
 * reader, and the shared fail/num/isIssueNumber/spentFixCycles helpers.
 */
function cliContext(sub, opts, seams) {
  const root = path.resolve(opts['--root'] || process.cwd());
  const ctx = {
    sub, opts, seams, root,
    git: seams.git || cliGit(root),
    runSuite: seams.runSuite || cliRunSuite,
    // #3880: Tier 1 runs each suite's selector; the spawn is runner-probe.js's.
    runSelector: seams.runSelector || ((run, o) => require('./runner-probe.js').runSelectorCommand(run, o)),
    bodyOf: seams.readBody || ((n, files) => readBody(root, n, files)),
    num: cliNum,
    // #3668: a positive integer written as one — Number('') is 0 and Number('7 ')
    // is 7, so the text is tested, not the conversion. One rule, shared with
    // validateIssueNumber (#3675).
    isIssueNumber: require('./input-validation.js').isIssueNumber,
    fail: (message, code = 2) => ({ code, envelope: { ok: false, subcommand: sub || null, error: message, usage: USAGE } }),
  };
  ctx.spentFixCycles = (issue, givenRoot) => cliSpentFixCycles(ctx, issue, givenRoot);
  return ctx;
}

/** The `tier1` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliTier1(ctx) {
  const { sub, root, git, opts, fail, runSuite, runSelector, bodyOf, num } = ctx;
  const miss = requireOpts(opts, ['--issue', '--branch', '--worktree', '--tracker-tip']);
  if (miss) return fail(miss);
  const issue = num(opts['--issue']);
  const { resolveSuites } = require('./test-runner.js');
  // #4021: a fix cycle sent into a path outside the declared scope recorded
  // it in the member's fix record; the re-run accepts it for that cycle.
  const tier1 = runTier1({
    issue, body: bodyOf(issue, bodyFileMap(opts['--body-file'], issue)), trackerTip: opts['--tracker-tip'],
    branch: opts['--branch'], worktreePath: path.resolve(root, opts['--worktree']), git,
    suites: resolveSuites(root).suites, runSuite, runSelector,
    derivedOutputCheck: scopeDrift.hasCommandMinimizeChain(root),
    scopeExpansion: recordedExpandedScope(root, issue),
    root, // #4088: the hub-linked layout is the main checkout's
  });
  const tier2 = buildTier2({ issue, files: tier1.scope.touched, acceptanceCriteria: tier1.acceptanceCriteria.items });
  const doc = { ok: tier1.ok, subcommand: sub, tier1, tier2 };
  if (!opts['--out']) return { code: tier1.ok ? 0 : 1, envelope: doc };
  // --out writes the document itself and reports the sha256 of the bytes it
  // wrote (#3225), as tree-snapshot does: the file sits in the root reviewers
  // write to, so outcome --tier1-sha verifies it rather than trusting it.
  const text = JSON.stringify(doc, null, 2);
  require('fs').writeFileSync(path.resolve(root, opts['--out']), text);
  return { code: tier1.ok ? 0 : 1, envelope: { ...doc, out: { path: opts['--out'], sha256: sha256(text) } } };
}

/** The `tier3-plan` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliTier3Plan(ctx) {
  const { sub, root, git, opts, fail, bodyOf, num } = ctx;
  const miss = requireOpts(opts, ['--issue', '--tracker-tip', '--branch']);
  if (miss) return fail(miss);
  const issue = num(opts['--issue']);
  const body = bodyOf(issue, bodyFileMap(opts['--body-file'], issue));
  const filesToModify = scopeDrift.parseDeclaredScope(body).paths;
  // #4083: the fix record tier1 reads (#4021) also reaches the reviewer prompt.
  const range = `${memberBase({ git, trackerTip: opts['--tracker-tip'], branch: opts['--branch'] })}..${opts['--branch']}`;
  // #4340: workReview, resolved as review-plan resolves it.
  const workReview = require('./framework-config.js').resolveWorkReview(root);
  const tier3 = planTier3({
    issue, acceptanceCriteria: extractAcceptanceCriteria(body).items.map((i) => i.text), filesToModify,
    expandedScope: recordedExpandedScope(root, issue),
    range, noReview: !!opts['--no-review'], workReview: workReview.mode,
    skillPresent: diffReviewSkillPresent(root), ...projectContext(root), root, touched: memberTouched(git, range),
  });
  return { code: 0, envelope: { ok: true, subcommand: sub, workReview, tier3 } };
}

/** The `outcome` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliOutcome(ctx) {
  // #4545: a halt marks the --state run state ended, as merge-back's does
  // (#4543) — the parent prints the report and calls next-steps no more.
  const wrote = new Set();
  const result = withGateWrote(outcomeOf({ ...ctx, wrote }), ctx.root, wrote);
  if (!result.envelope || result.envelope.action !== 'halt') return result;
  return { ...result, envelope: { ...result.envelope, ...markRunStateHalted(ctx.root, ctx.opts) } };
}

/** The `outcome` decision itself; cliOutcome adds the run-state mark on a halt. */
function outcomeOf(ctx) {
  const { sub, root, git, opts, seams, fail, bodyOf, num, isIssueNumber, spentFixCycles, wrote } = ctx;
  const miss = requireOpts(opts, ['--issue', '--worktree', '--tier1']);
  if (miss) return fail(miss);
  if (!opts['--tier1-sha']) return fail('give --tier1-sha <the sha256 the tier1 --out envelope reported> with --tier1');
  // #4340: workReview off skips this Tier 3 as tier3-plan did — no reviewer
  // ran, so nothing is read from --tier3 even when one is given.
  const workReview = require('./framework-config.js').resolveWorkReview(root);
  const reviewOff = workReview.mode === 'off';
  if (!reviewOff && !opts['--tier3'] && !opts['--no-review']) return fail('give --tier3 <reviewer output file> or --no-review');
  if (!reviewOff && opts['--tier3'] && !opts['--tree-before']) return fail('give --tree-before <the tree-snapshot taken before the reviewer spawned> with --tier3');
  if (!reviewOff && opts['--tier3'] && !opts['--tree-before-sha']) return fail('give --tree-before-sha <the sha256 the tree-snapshot envelope reported> with --tier3');
  const classTrust = classificationsTrust(root, opts);
  const issue = num(opts['--issue']);
  const gateWrites = gateWritesTrust(root, issue, opts['--gate-wrote']);
  gateWrites.vouched.forEach((f) => wrote.add(f));
  // #4250: the cycles spent come from the fix record too, never --fix-cycles
  // alone — as review-outcome reads them (#4223). The invocation is the run
  // root's: --work-root, else the --epic root, else the issue. --epic keys
  // the invocation, so it takes --work-root's rule (isIssueNumber): '1e2'
  // is refused, never read as #100, and 'abc' never dropped for the issue.
  if (opts['--epic'] !== undefined && !isIssueNumber(opts['--epic'])) return fail('--epic takes the issue number of the run root');
  const spent = spentFixCycles(issue, opts['--epic'] === undefined ? undefined : Number(opts['--epic']));
  if (spent.error) return fail(spent.error);
  // #4410: a reviewed member's outcome waits for the parent's recorded Tier 2
  // read; a skipped Tier 3 drops the record, so it is never refused.
  if (!reviewOff && !opts['--no-review']) {
    const refusal = unrecordedLayer({ root, issue, layer: 'sub-agent-review', invocation: spent.invocation });
    if (refusal) return { code: 1, envelope: { ok: false, subcommand: sub, ...refusal } };
  }
  const t1text = require('fs').readFileSync(path.resolve(root, opts['--tier1']), 'utf8');
  if (sha256(t1text) !== String(opts['--tier1-sha']).toLowerCase()) {
    // The Tier 1 document sits in the reviewer-writable root (#3225): an edit
    // could turn a failing member into a merge, so a mismatch never merges.
    const report = [
      `Halted: ${opts['--tier1']} no longer matches the sha256 tier1 reported (tier-1-document-changed) — #${issue}'s Tier 1 result cannot be trusted, so it is never merged.`,
      `  Worktree kept: ${opts['--worktree']}${opts['--branch'] ? ` (${opts['--branch']})` : ''}.`,
      ...unsweptLines(unsweptOf(opts)),
      '  Resume: find what rewrote the file, re-run tier1 --out for the member, then outcome with the new sha.',
    ].join('\n');
    return { code: 1, envelope: { ok: false, subcommand: sub, action: 'halt', issue, error: 'tier-1-document-changed', file: opts['--tier1'], worktreeKept: opts['--worktree'], report } };
  }
  const t1doc = JSON.parse(t1text);
  const tier1 = t1doc.tier1 || t1doc;
  // #4021: the paths every other running member declares — the fix cycle
  // never expands into one (it would collide). #4096/#4176: each --sibling's
  // scope is read once, through runningMemberScope() — its Tier 1 document,
  // else (its implementer still running) its brief, else its issue body's
  // `Files to modify:` — and both the peer set and the runPaths read below
  // use that one read. A sibling whose scope is still unknown makes the peer
  // set unknown (null), and an unknown set expands nothing.
  const siblings = (opts['--sibling'] || []).map(Number).filter(Number.isInteger);
  const scopeOf = (doc) => ((doc && (doc.tier1 || doc).scope) || {}).declaredScope;
  const bodyFiles = bodyFileMap(opts['--body-file'], issue);
  const siblingScopes = siblings.map((m) => runningMemberScope({ root, issue: m, scopeOf, readBody: () => bodyOf(m, bodyFiles) }));
  const peerScopes = siblingScopes.every(Array.isArray) ? siblingScopes.flat() : null;
  let tier3;
  if (reviewOff || opts['--no-review']) {
    tier3 = planTier3({ issue, range: '', noReview: true, workReview: workReview.mode });
  } else {
    const fs = require('fs');
    const out = path.resolve(root, opts['--tier3']);
    const exists = fs.existsSync(out);
    const treeBefore = fs.readFileSync(path.resolve(root, opts['--tree-before']), 'utf8');
    // The run's paths (#3263): the declared scope each running member's
    // Tier 1 document recorded. A tree change outside them during the review
    // is another session's — reported, never failed. None readable: strict.
    // #4096: a sibling whose implementer is still running has no Tier 1
    // document yet; its scope is the siblingScopes read above (brief, else
    // issue body). Still unknown: strict.
    const runPaths = [];
    let scopesRead = Array.isArray(scopeOf(t1doc)) ? 1 : 0;
    if (scopesRead) runPaths.push(...scopeOf(t1doc));
    for (const d of siblingScopes) {
      if (d) { runPaths.push(...d); scopesRead += 1; }
    }
    // #3729: the run ledger's worktrees — a member spawned or torn down by
    // the rolling schedule during this review is the run's, not the reviewer's.
    const ledger = opts['--ledger'] ? readLedgerWorktrees(root, opts['--ledger']) : { worktrees: [], error: null };
    tier3 = evaluateTier3({
      issue, outputPath: rootRelative(root, opts['--tier3']), exists, text: exists ? fs.readFileSync(out, 'utf8') : '',
      treeBefore, treeBeforeIntact: sha256(treeBefore) === String(opts['--tree-before-sha']).toLowerCase(),
      treeAfter: git(TREE_STATUS_ARGS), root, siblings, runWorktrees: ledger.worktrees, ownClassifications: classTrust.vouched, gateWrites,
      ...(scopesRead === 1 + siblings.length ? { runPaths } : {}),
    });
    if (ledger.error) tier3 = { ...tier3, ledgerError: ledger.error };
    // #4243: the plan's restamp note, from the files tier3-plan read — touched, else declared.
    const t1scope = tier1.scope || {};
    tier3 = withPlanRestamp(tier3, { files: Array.isArray(t1scope.touched) && t1scope.touched.length ? t1scope.touched : (t1scope.declaredScope || []), root });
  }
  const reviewCycles = reviewCycleLimitOf(root);
  const decided = {
    ...decideOutcome({
      member: { issue, worktreePath: opts['--worktree'], branch: opts['--branch'] },
      tier1, tier3, fixCycles: spent.fixCyclesSpent.used, reviewCycles: reviewCycles.reviewCycles, reviewRetries: num(opts['--review-retries']) || 0, resumedFromCompaction: !!opts['--resumed'], epic: num(opts['--epic']), unswept: unsweptOf(opts), selection: selectionOf(opts),
      root, peerScopes, recordedScope: recordedExpandedScope(root, issue), ...runStateAdded(root, opts),
    }),
    reviewCycles,
    fixCyclesSpent: spent.fixCyclesSpent,
    ...(spent.fromRecord.stale ? { staleFixRecord: spent.fromRecord.stale } : {}),
  };
  // #3907: the fix record on a fix cycle; the filing fallback and the record
  // section on a merge — read against the member branch, not HEAD.
  // #4340: the parent session's rubric classifications decide file vs log.
  let decision = settleCorrectness({ issue, decision: decided, tier3, root, git, head: opts['--branch'] || 'HEAD', branch: opts['--branch'] || null, fileIssues: seams.fileIssues, classifications: classTrust.classifications, ...filingSeams(seams), onWrite: (f) => wrote.add(f) });
  // #4117: a recovered scope-declared path reaches the re-review through the
  // fix record — the next tier3-plan's prompt and tier1's re-run read it. A
  // filing halt records none, so the re-run recovers it again.
  if (decided.scopeRecovery && decision.action === 're-review') {
    recordScopeRecovery({ root, issue, paths: decided.expandedScope, head: opts['--branch'] || 'HEAD' });
    return { code: 0, envelope: { ok: true, subcommand: sub, tier3, ...decision, fixRecord: fixRecordFile(issue) } };
  }
  // #4250: every fix decision is stamped, so a re-run in this invocation
  // counts the cycle — a plain fail leaves no record of its own to count.
  if (decision.action === 'send-findings') {
    stampFixDecision({ root, issue, fixCycle: decision.fixCycle, invocation: spent.invocation, head: opts['--branch'] || 'HEAD', workRoot: spent.workRoot });
    decision = { ...decision, fixRecord: fixRecordFile(issue) };
  }
  if (decision.action === 'halt' && decision.attributedTo === 'filing') {
    return { code: 1, envelope: { ok: true, subcommand: sub, tier3, ...decision, worktreeKept: opts['--worktree'] } };
  }
  // #4406: this Tier 3's findings join the member's layer record, which the merge comment carries.
  if (decision.action === 'send-findings' || decision.action === 'merge') {
    decision = recordReviewLayer({ root, issue, tier3, decision, cycle: decision.action === 'send-findings' ? decision.fixCycle : decision.fixCycles + 1, invocation: spent.invocation });
  }
  // #4539: a Tier 3 review that ran and admitted the merge is the single
  // issue's diff review; Step 4g's review-plan reads the head it covered.
  if (decision.action === 'merge' && !tier3.skipped) {
    const written = opts['--branch']
      ? writeTier3Reviewed({ root, issue, git, branch: opts['--branch'], verdict: tier3.verdict || null, invocation: spent.invocation, workRoot: spent.workRoot })
      : { warning: `${tier3ReviewedFile(issue)} was not written (no --branch names the reviewed member tip); Step 4g will review #${issue}'s commits in full` };
    decision = { ...decision, ...(written.warning ? { tier3ReviewedWarning: written.warning } : { tier3Reviewed: written }) };
  }
  if (opts['--post-comment'] && decision.action === 'merge') {
    try {
      const posted = postComment({ issue, body: decision.comment.body, root, ghExec: seams.ghExec || cliGhExec });
      if (!decision.skipped) clearFixRecord(root, issue); // #3913: only once its table is posted
      const marked = markPostedAfterPost(root, issue, posted, decision);
      // #4110: the comment named the member's refused gh commands; only now
      // is the log cleared, so a failed post or an earlier halt keeps them.
      // A log left in place is named, never dropped: a later Tier 1 would report it again.
      // Resolved against --root, exactly as tier1 read the log (worktreePath).
      const cleared = (seams.clearRefusals || defaultClearRefusals)(opts['--worktree'] ? path.resolve(root, opts['--worktree']) : opts['--worktree']);
      return { code: 0, envelope: { ok: true, subcommand: sub, tier3, ...decision, ...marked, posted, ...(cleared ? {} : { refusalLogKept: opts['--worktree'] }) } };
    } catch (e) {
      return { code: 1, envelope: { ok: true, subcommand: sub, tier3, ...decision, posted: null, postError: String(e.stderr || e.message).trim() } };
    }
  }
  return { code: 0, envelope: { ok: true, subcommand: sub, tier3, ...decision } };
}

/** The `review-plan` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliReviewPlan(ctx) {
  const { sub, root, git, opts, fail, bodyOf, num, spentFixCycles } = ctx;
  const miss = requireOpts(opts, ['--issue']);
  if (miss) return fail(miss);
  const issue = num(opts['--issue']);
  let base = opts['--base'];
  // #3468: the base reaches git as `${base}..HEAD`, where a value starting
  // with '-' is read as an option — only a hex SHA may be one, the rule
  // log-changed-files.js applies to --since-commit (#3290).
  if (base !== undefined && !BASE_SHA_PATTERN.test(base)) return fail('--base takes a 4-40 character hex commit SHA');
  if (!base) {
    const r = require('./branch-diff.js').resolveBranchBase({ cwd: root });
    if (!r.ok) return fail(`cannot resolve the branch base: ${r.error || r.reason || 'unknown'} — pass --base SHA`, 1);
    base = r.sha;
  }
  const workReview = require('./framework-config.js').resolveWorkReview(root);
  // #4539: the Merge-Back Review Gate's Tier 3 record of this /work
  // invocation — the run root's, --work-root, as review-outcome resolves it.
  const spent = spentFixCycles(issue);
  if (spent.error) return fail(spent.error);
  const tier3Record = readTier3Reviewed({ root, issue, invocation: spent.invocation, git });
  const review = planSequentialReview({
    issue, body: bodyOf(issue, bodyFileMap(opts['--body-file'], issue)), base, git,
    workReview: workReview.mode, noReview: !!opts['--no-review'], skillPresent: diffReviewSkillPresent(root),
    root, // #3560: the brief's domains and frameworkPath come from --root, not process.cwd()
    tier3Reviewed: tier3Record && tier3Record.record ? tier3Record.record : null,
  });
  // #4408: every sequential skip (no-review, work-review-off, no-commits,
  // skill-absent) goes straight to Step 5, so review-outcome never runs — the
  // skip drops the staged layer record here, as recordReviewLayer does for any
  // skipped review, or a later inline run would post a halted spawned run's
  // layers as its own. #4539: a tier3-reviewed skip keeps it — Tier 3's merge
  // comment carries it, and the Step 4 re-read is still recorded into it.
  const cleared = review.skipped && review.reason !== 'tier3-reviewed' ? clearLayerRecord(root, issue) : { removed: false };
  const ignoredRecord = tier3Record && tier3Record.ignored ? { tier3Record: { file: tier3Record.file, ignored: tier3Record.ignored } } : {};
  return { code: 0, envelope: withDropWarning({ ok: true, subcommand: sub, workReview, base, review, ...ignoredRecord, ...(cleared.removed ? { layerRecordDropped: true } : {}) }, cleared) };
}

/** The `review-outcome` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliReviewOutcome(ctx) {
  const wrote = new Set();
  return withGateWrote(reviewOutcomeOf({ ...ctx, wrote }), ctx.root, wrote);
}

/** The `review-outcome` decision itself. */
function reviewOutcomeOf(ctx) {
  const { sub, root, git, opts, seams, fail, bodyOf, num, spentFixCycles, wrote } = ctx;
  const miss = requireOpts(opts, ['--issue', '--tier3', '--tree-before', '--tree-before-sha']);
  if (miss) return fail(miss);
  const issue = num(opts['--issue']);
  const classTrust = classificationsTrust(root, opts);
  const gateWrites = gateWritesTrust(root, issue, opts['--gate-wrote']);
  gateWrites.vouched.forEach((f) => wrote.add(f));
  const fs = require('fs');
  const out = path.resolve(root, opts['--tier3']);
  const exists = fs.existsSync(out);
  const treeBefore = fs.readFileSync(path.resolve(root, opts['--tree-before']), 'utf8');
  // The issue's declared scope is the run (#3263): another session's write
  // outside it during the review is reported, never failed.
  const runPaths = scopeDrift.parseDeclaredScope(bodyOf(issue, bodyFileMap(opts['--body-file'], issue))).paths;
  // #4243: the plan's restamp note, from the declared scope review-plan read.
  const tier3 = withPlanRestamp(evaluateTier3({
    issue, outputPath: rootRelative(root, opts['--tier3']), exists, text: exists ? fs.readFileSync(out, 'utf8') : '',
    treeBefore, treeBeforeIntact: sha256(treeBefore) === String(opts['--tree-before-sha']).toLowerCase(),
    treeAfter: git(TREE_STATUS_ARGS), root, ...(runPaths.length ? { runPaths } : {}), ownClassifications: classTrust.vouched, gateWrites,
  }), { files: runPaths, root });
  // #4035: a review over --nonstop post-review fix commits has no fix cycle
  // left — the member's own review spent it — so a fail halts at once.
  const postReviewFix = !!opts['--post-review-fix'];
  const reviewCycles = reviewCycleLimitOf(root);
  // #4223: the cycles spent come from the fix record too, never --fix-cycles
  // alone; a disagreement is reported and the larger count used. The
  // invocation is the run root's: --work-root, the issue itself by default.
  const spent = spentFixCycles(issue);
  if (spent.error) return fail(spent.error);
  const { invocation, fromRecord, fixCyclesSpent } = spent;
  // #4410: a spawned run's review is not decided until the parent has
  // recorded its Step 4 re-read; a skipped review drops the record instead.
  if (!tier3.skipped) {
    const refusal = unrecordedLayer({ root, issue, layer: 'step-4-reread', invocation, workRootFlag: opts['--work-root'] !== undefined });
    if (refusal) return { code: 1, envelope: { ok: false, subcommand: sub, ...refusal } };
  }
  const fixCycles = Math.max(fixCyclesSpent.used, postReviewFix ? reviewCycles.reviewCycles : 0);
  const decided = { ...decideReviewOutcome({ issue, tier3, fixCycles, reviewCycles: reviewCycles.reviewCycles, reviewRetries: num(opts['--review-retries']) || 0, declaredScope: runPaths, root }), reviewCycles, fixCyclesSpent, ...(fromRecord.stale ? { staleFixRecord: fromRecord.stale } : {}) };
  // #3907: the fix record on a fix cycle; the filing fallback and the record section on proceed.
  // #4340: the parent session's rubric classifications decide file vs log.
  let settled = settleCorrectness({ issue, decision: decided, tier3, root, git, head: 'HEAD', fileIssues: seams.fileIssues, classifications: classTrust.classifications, ...filingSeams(seams), onWrite: (f) => wrote.add(f) });
  if (settled.action === 'fix') {
    stampFixDecision({ root, issue, fixCycle: settled.fixCycle, invocation, workRoot: spent.workRoot });
    settled = { ...settled, fixRecord: fixRecordFile(issue) };
  }
  // #4406: this review's findings join the run's layer record, which the comment carries.
  const layered = recordReviewLayer({ root, issue, tier3, decision: settled, cycle: fixCycles + 1, invocation });
  const decision = postReviewFix ? asPostReviewFixDecision(layered, issue) : layered;
  if (opts['--post-comment'] && decision.comment && decision.action !== 'halt') {
    try {
      const posted = postComment({ issue, body: decision.comment.body, root, ghExec: seams.ghExec || cliGhExec });
      // #3913: only once its table is posted; a fix action keeps its record.
      if (decision.action === 'proceed' && !decision.skipped) clearFixRecord(root, issue);
      const marked = markPostedAfterPost(root, issue, posted, decision);
      return { code: 0, envelope: { ok: true, subcommand: sub, tier3, ...decision, ...marked, posted } };
    } catch (e) {
      return { code: 1, envelope: { ok: true, subcommand: sub, tier3, ...decision, posted: null, postError: String(e.stderr || e.message).trim() } };
    }
  }
  // #4634: a halt ends this session's run, as outcome's does.
  const ended = decision.action === 'halt' ? markRunStateHalted(root, opts) : {};
  // The halt's reader prints `report`, so a warning is said there too.
  const said = ended.runRecordWarning ? { report: `${decision.report}\n  ${ended.runRecordWarning}` } : {};
  return { code: decision.action === 'halt' ? 1 : 0, envelope: { ok: true, subcommand: sub, tier3, ...decision, ...ended, ...said } };
}

/** The `record-post-review-fix` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliRecordPostReviewFix(ctx) {
  const { sub, root, opts, seams, fail, num } = ctx;
  // #4035: a --nonstop sweep fix committed after the member's review passed,
  // recorded in its ## Work Review comment (edited in place, or posted).
  const miss = requireOpts(opts, ['--issue', '--commit', '--failure']);
  if (miss) return fail(miss);
  if (!BASE_SHA_PATTERN.test(opts['--commit'])) return fail('--commit takes a 4-40 character hex commit SHA');
  const issue = num(opts['--issue']);
  const fix = { commit: opts['--commit'], failure: opts['--failure'], detail: opts['--detail'] || null, rereview: opts['--rereview'] || null };
  const ghExec = seams.ghExec || cliGhExec;
  // gh contract (verified 2026-11-28, fixture tests/fixtures/merge-back-gate/
  // gh-issue-view-comments.json): `issue view --json comments` gives each
  // comment a `url` ending #issuecomment-<id> (its `id` is a node id); `gh api`
  // fills {owner}/{repo}; `--input -` reads the request body from stdin.
  const view = () => latestWorkReviewComment(JSON.parse(String(ghExec(['issue', 'view', String(issue), '--json', 'comments'], { cwd: root }))).comments, issue);
  const rowOf = (body) => body.split(/\r?\n/).find((l) => l.startsWith(`| ${fix.commit} |`)) || null;
  try {
    const latest = view();
    if (latest && latest.id) {
      // Read-then-PATCH has no lock on GitHub's side, so the edit is read
      // back: a concurrent edit that dropped the row gets one retry, and a
      // row still missing is reported, never claimed (#4035 review).
      const write = (current) => {
        const body = appendPostReviewFix(current.body, fix);
        ghExec(['api', '-X', 'PATCH', `repos/{owner}/{repo}/issues/comments/${current.id}`, '--input', '-'], { cwd: root, input: JSON.stringify({ body }) });
        return rowOf(body);
      };
      const want = write(latest);
      let after = view();
      let retried = false;
      if (!after || rowOf(after.body) !== want) {
        retried = true;
        if (after && after.id) write(after);
        after = view();
      }
      const verified = !!after && rowOf(after.body) === want;
      const envelope = { ok: verified, subcommand: sub, issue, action: 'updated', commentId: latest.id, url: latest.url, fix, verified, retried };
      if (!verified) envelope.error = `the ## Work Review comment on #${issue} does not show the row for ${fix.commit} after one retry`;
      return { code: verified ? 0 : 1, envelope };
    }
    const posted = postComment({ issue, body: appendPostReviewFix(`## Work Review — #${issue}`, fix), root, ghExec });
    return { code: 0, envelope: { ok: true, subcommand: sub, issue, action: 'posted', commentId: posted.id, url: posted.url, fix } };
  } catch (e) {
    return { code: 1, envelope: { ok: false, subcommand: sub, issue, error: String(e.stderr || e.message).trim() } };
  }
}

/** The `record-layer` subcommand (#4406): stage a verification layer's findings, and edit a posted record in place. */
function cliRecordLayer(ctx) {
  const { sub, root, opts, seams, fail, num } = ctx;
  const miss = requireOpts(opts, ['--issue', '--layer']);
  if (miss) return fail(miss);
  const issue = num(opts['--issue']);
  const layer = opts['--layer'];
  if (!RECORDABLE_LAYERS.includes(layer)) return fail(`--layer takes one of ${RECORDABLE_LAYERS.join(', ')}; the diff review is recorded by review-outcome and outcome`);
  if (opts['--member-result'] && layer !== 'self-check') return fail('--member-result applies to --layer self-check only');
  // #4448: the three are alternatives; --none states that the read found nothing, so it never rides with findings.
  if ([opts['--member-result'], opts['--finding'], opts['--none']].filter((v) => v !== undefined && v !== false).length > 1) return fail('give one of --member-result, --finding or --none, not more than one');
  const { isIssueNumber } = require('./input-validation.js');
  if (opts['--work-root'] !== undefined && !isIssueNumber(opts['--work-root'])) return fail('--work-root takes the issue number /work was given');
  // The run's /work invocation (rule 08 Step 1), keyed on its root: a
  // --concurrent member's is the epic's or tracker's, never its own.
  const sessionPid = seams.sessionPid !== undefined ? seams.sessionPid : require('./announce-ledger.js').normalizeSessionPid(process.env.CLAUDE_PID);
  const invocation = currentWorkInvocation({ root, workRoot: opts['--work-root'] !== undefined ? Number(opts['--work-root']) : issue, sessionPid });
  let findings;
  if (opts['--member-result']) {
    let result;
    try {
      const abs = require('./input-validation.js').safePath(root, opts['--member-result']);
      result = JSON.parse(require('fs').readFileSync(abs, 'utf8'));
    } catch (e) {
      return fail(`cannot read the implementer result ${opts['--member-result']}: ${e.message}`);
    }
    // #4432: valid JSON can be null or a primitive, which has no selfCheck to read.
    if (!result || typeof result !== 'object' || !Array.isArray(result.selfCheck)) return fail(`cannot read the implementer result ${opts['--member-result']}: it carries no selfCheck array`);
    findings = selfCheckFindings(result.selfCheck);
  } else if (opts['--finding']) {
    findings = opts['--finding'];
  } else if (opts['--none']) {
    findings = [];
  } else {
    return fail('give --finding <text> (repeatable), --none or, for self-check, --member-result <file>');
  }
  // #4432: a layer other than the self-check joins only this run's record. Over
  // another run's it is refused and the record kept, never appended to (that
  // run's posted comment is never edited from this one) and never replaced (a
  // sub-issue's re-read run without --work-root would otherwise destroy its
  // own run's record, and the in_review layer-check would then refuse nothing).
  const loaded = layer === 'self-check' ? null : loadLayerRecord(root, issue);
  // #4591: a file that is there but is not a record is not an inline run's
  // missing one, so it fails and keeps the file for the self-check to replace.
  if (loaded && loaded.unreadable) {
    const workRootArg = opts['--work-root'] !== undefined ? ` --work-root ${opts['--work-root']}` : '';
    return { code: 1, envelope: { ok: false, subcommand: sub, issue, layer, file: layerRecordFile(issue),
      error: `${notALayerRecord(issue)}, so this ${layer} read was not recorded and the file is kept. ${unreadableRecordRemedy({ issue, workRootArg, then: 're-run this command', passes: 'this command and layer-check' })}` } };
  }
  const staged = loaded && loaded.record;
  if (staged && !sameLayerRun(staged, invocation)) {
    const stamp = (v) => (v ? `/work invocation ${v}` : 'no /work invocation');
    return { code: 1, envelope: { ok: false, subcommand: sub, issue, layer, file: layerRecordFile(issue),
      error: `${layerRecordFile(issue)} holds another run's record (${stamp(staged.invocation)}; this record-layer resolved ${stamp(invocation && invocation.id)}), so nothing was recorded and the record is kept. A sub-issue of an epic or branch tracker passes --work-root <the issue /work was given>; a record a halted run left is removed by clear-member --issue ${issue}` } };
  }
  // #4448: only a spawned run has a record, and its onReturn stages the
  // self-check first (recordReviewLayer). A judgment layer with none staged is an
  // inline run's: recording it would open a record that counts the run as spawned.
  if (layer !== 'self-check' && !(staged && staged.layers && staged.layers['self-check'])) {
    return { code: 0, envelope: { ok: true, subcommand: sub, issue, layer, recorded: [], file: layerRecordFile(issue), noSpawnedRunRecord: true,
      notice: `Nothing recorded: ${layerRecordFile(issue)} holds no spawned-run record for #${issue} (no self-check entry), so this ${layer} read is an inline run's and is not part of a record. A spawned run stages its self-check first: record-layer --issue ${issue} --layer self-check --member-result <file>` } };
  }
  const { record, replacedUnreadable } = addLayerFindings(root, issue, layer, findings, invocation);
  const envelope = { ok: true, subcommand: sub, issue, layer, recorded: findings, file: layerRecordFile(issue) };
  // An unreadable staged file is replaced, never silently: the layers it held are lost.
  if (replacedUnreadable) envelope.warning = `${layerRecordFile(issue)} was not a layer record and was replaced; any layers it held are not in this run's record`;
  if (!opts['--post-comment'] || !record.posted) return { code: 0, envelope };
  // The comment carrying the record is already posted (a --concurrent
  // member's Step 4 re-read comes after its merge): its section is edited.
  // The id comes from a root scratch file, so it is checked before it is put
  // in an API path: only a positive integer names a comment (postComment
  // parses it from #issuecomment-<digits>); '1/../..' would name another endpoint.
  const id = record.posted.id;
  if (!(Number.isInteger(id) && id > 0) && !(typeof id === 'string' && /^[1-9]\d*$/.test(id))) {
    return { code: 1, envelope: { ...envelope, ok: false, error: `the record was posted but its comment id is unknown or not a comment id (${JSON.stringify(id)}, ${record.posted.url || 'no url'}); the layer is staged, not shown on the issue` } };
  }
  const ghExec = seams.ghExec || cliGhExec;
  const commentPath = `repos/{owner}/{repo}/issues/comments/${id}`;
  // gh contract: GET repos/{owner}/{repo}/issues/comments/<id> returns the
  // issue comment object, its markdown in a string `body` (GitHub REST
  // "Get an issue comment"). A reply without one is never written over:
  // withLayerSection('') would replace the comment with the section alone.
  const read = () => {
    const current = JSON.parse(String(ghExec(['api', commentPath], { cwd: root })));
    if (!current || typeof current.body !== 'string') throw Object.assign(new Error(`gh api ${commentPath} returned no comment body; the comment was not edited`), { noBody: true });
    return current.body;
  };
  const section = formatLayerSection(record);
  const holds = (body) => body.includes(section);
  const write = (body) => ghExec(['api', '-X', 'PATCH', commentPath, '--input', '-'], { cwd: root, input: JSON.stringify({ body: withLayerSection(body, section) }) });
  try {
    // Read-then-PATCH has no lock on GitHub's side (cliRecordPostReviewFix
    // edits the same comment), so the edit is read back: a concurrent edit
    // that dropped the section gets one retry, and a section still missing
    // is reported, never claimed.
    write(read());
    let after = read();
    let retried = false;
    if (!holds(after)) {
      retried = true;
      write(after);
      after = read();
    }
    if (!holds(after)) return { code: 1, envelope: { ...envelope, ok: false, retried, error: `the layer is staged, but comment ${id} does not show the record after one retry` } };
    // #4410: the comment now shows every staged layer.
    writeLayerRecord(root, issue, { ...record, posted: { ...record.posted, layers: Object.keys(record.layers) } });
    return { code: 0, envelope: { ...envelope, retried, updated: { id: record.posted.id, url: record.posted.url } } };
  } catch (e) {
    if (e.noBody) return { code: 1, envelope: { ...envelope, ok: false, error: e.message } };
    return { code: 1, envelope: { ...envelope, ok: false, error: `the layer is staged, but the comment was not edited: ${String(e.stderr || e.message).trim()}` } };
  }
}

/** The `hash` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliHash(ctx) {
  const { sub, root, opts, fail } = ctx;
  // #4340 review: the sha256 the outcome step checks --classifications-sha
  // against — the parent hashes the classifications file it wrote, so a
  // reviewer-written file at the same path is never trusted.
  const miss = requireOpts(opts, ['--file']);
  if (miss) return fail(miss);
  // --file is repeatable for other subcommands; hash takes exactly one.
  const files = [].concat(opts['--file']);
  if (files.length !== 1) return fail('hash takes exactly one --file');
  const [file] = files;
  let abs;
  try { abs = require('./input-validation.js').safePath(root, file); } catch (_e) { return fail(`--file must name a file inside the project: ${file}`); }
  const fs = require('fs');
  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  if (!fs.existsSync(abs)) return fail(`no such file: ${file}`);
  return { code: 0, envelope: { ok: true, subcommand: sub, file: rootRelative(root, file), sha256: sha256(fs.readFileSync(abs, 'utf8')) } };
}

/** The `tree-snapshot` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliTreeSnapshot(ctx) {
  const { sub, root, git, opts, fail } = ctx;
  // Taken before the Tier 3 reviewer spawns (#3204); `outcome --tree-before`
  // compares the tree after the review against it.
  const miss = requireOpts(opts, ['--out']);
  if (miss) return fail(miss);
  // --clear removes an earlier cycle's review file before the snapshot, so
  // the re-run's reviewer starts from an absent output (code review H2).
  const clear = opts['--clear'] || [];
  const bad = clear.filter((p) => !GATE_FILE.test(p));
  if (bad.length) return fail(`--clear takes only top-level .tmp-gate-* files: ${bad.join(', ')}`);
  // #4410: --member names a --concurrent gate member; its Tier 3 does not
  // start until the parent has recorded its Sub-Agent Review Gate re-read.
  if (opts['--member'] !== undefined) {
    const { isIssueNumber } = require('./input-validation.js');
    // --member is repeatable for merge-back and group-tier1; a snapshot is one member's.
    const named = [].concat(opts['--member']);
    if (named.length !== 1 || !isIssueNumber(named[0])) return fail('--member takes the one gate member\'s issue number');
    if (opts['--work-root'] !== undefined && !isIssueNumber(opts['--work-root'])) return fail('--work-root takes the issue number /work was given');
    const member = Number(named[0]);
    const sessionPid = ctx.seams.sessionPid !== undefined ? ctx.seams.sessionPid : require('./announce-ledger.js').normalizeSessionPid(process.env.CLAUDE_PID);
    const invocation = currentWorkInvocation({ root, workRoot: opts['--work-root'] !== undefined ? Number(opts['--work-root']) : member, sessionPid });
    const refusal = unrecordedLayer({ root, issue: member, layer: 'sub-agent-review', invocation });
    if (refusal) return { code: 1, envelope: { ok: false, subcommand: sub, ...refusal } };
  }
  const fs = require('fs');
  // Unlinked without a prior existence check (#4382): a file a concurrent run
  // removed first is already cleared, so ENOENT is ignored.
  const cleared = clear.filter((p) => ignoreEnoent(() => { fs.unlinkSync(path.resolve(root, p)); return true; }, false));
  const snapshot = git(TREE_STATUS_ARGS);
  fs.writeFileSync(path.resolve(root, opts['--out']), snapshot);
  // sha256 is what `outcome --tree-before-sha` verifies (#3220): the snapshot
  // sits in the root the reviewer writes to, so its integrity is checked, not assumed.
  return { code: 0, envelope: { ok: true, subcommand: sub, out: opts['--out'], cleared, sha256: sha256(snapshot), lines: snapshot.split(/\r?\n/).filter((l) => l.trim() !== '').length } };
}

/**
 * The run's agent count for a merge-back halt report (#4542): `--max-agents N
 * --agent-source S [--other-sessions K] [--agent-sizing W]`, or the count
 * `--state F` records.
 * Neither → `{ agents: null }` (no Agents line); a malformed value → `{ error }`.
 */
function mergeBackAgents(root, opts) {
  const whole = (v) => /^\d+$/.test(String(v));
  if (opts['--max-agents'] !== undefined) {
    if (!whole(opts['--max-agents'])) return { error: '--max-agents takes a whole number' };
    if (opts['--other-sessions'] !== undefined && !whole(opts['--other-sessions'])) return { error: '--other-sessions takes a whole number' };
    const sizing = opts['--agent-sizing'] === undefined ? null
      : require('./concurrent-orchestration.js').decodeAgentSizing(opts['--agent-sizing']);
    if (opts['--agent-sizing'] !== undefined && !sizing) return { error: '--agent-sizing takes <cores>:<free GiB>:<pid=agents,...|none|uncounted>' };
    return { agents: { maxAgents: Number(opts['--max-agents']), source: opts['--agent-source'], otherSessions: opts['--other-sessions'] === undefined ? null : Number(opts['--other-sessions']), ...(sizing ? { sizing } : {}) } };
  }
  if (opts['--state'] === undefined) return { agents: null };
  try {
    const { agentsOf } = require('./concurrent-orchestration.js');
    // Read as markRunStateHalted reads the same file (#4546): through the real
    // path, contained in the root, never through a link out of it.
    const state = JSON.parse(require('./input-validation.js').readFileContained(root, opts['--state']));
    return { agents: agentsOf(state || {}) };
  } catch (e) {
    return { error: `cannot read run state ${opts['--state']}: ${e.message}` };
  }
}

/**
 * The issues added to the run (#4537), read from `--state F` for a halt report
 * and its resume command: `added`, and `addedNotStarted` — those the run never
 * started — and `restored` (#4552): every one of them, since a state read here
 * survives the halt and the resume's carryFinishedMembers restores each from it,
 * so the resume command names none. No --state, or one that cannot be read (the
 * halt's own markRunStateHalted reports that as a stateWarning), names none.
 */
function runStateAdded(root, opts) {
  const none = { added: [], addedNotStarted: [], restored: [] };
  if (opts['--state'] === undefined) return none;
  try {
    const state = JSON.parse(require('./input-validation.js').readFileContained(root, opts['--state'])) || {};
    const nums = (v) => (Array.isArray(v) ? v.filter(Number.isInteger) : []);
    const started = nums(state.started);
    const added = nums(state.added).filter((n) => !nums(state.excluded).includes(n));
    return { added, addedNotStarted: added.filter((n) => !started.includes(n)), restored: [...added] };
  } catch (_e) {
    return none;
  }
}

/** The halt report's Agents line (#4542), on its own line — '' with no count. */
function agentLineOf(agents) {
  const line = agents ? require('./concurrent-orchestration.js').agentCountLine(agents) : null;
  return line ? `\n  ${line}` : '';
}

/** Remove this session's /work run record (#4634) from the root. */
function endWorkRun(root) {
  return require('./concurrency-plan.js').removeWorkRunRecord({ cwd: path.resolve(root) });
}

/**
 * Mark the `--state F` run state ended on a gate halt — merge-back's (#4543),
 * outcome's action halt and a batch's group-tier1 outcome.action halt (#4545):
 * the parent stops on the halt without calling next-steps again, so nextSteps never
 * sets `ended`, and workflow-trigger.js findRunStateFiles would read the halted
 * run as in progress. Writes `ended: true, halted: true` — the fields nextSteps
 * writes on its own halts — into the file, keeping its other fields. Returns
 * the envelope fields to add: `{}` with no --state or once written, else
 * `{ stateWarning }`; a failure never changes the halt's exit code.
 */
function markRunStateHalted(root, opts) {
  // #4634: a halt ends this session's run, --state or not.
  const record = endWorkRun(root);
  const unremoved = record.reason ? { runRecordWarning: `could not remove the run record ${record.path} (${record.reason}); other sessions count its agents until this session's next /work run or exit` } : {};
  if (opts['--state'] === undefined) return unremoved;
  try {
    // Read and written as the next-steps CLI does (concurrent-orchestration-cli.js):
    // through the real path, contained in the root, never through a link out of it.
    const { readFileContained, writeFileContained } = require('./input-validation.js');
    const state = JSON.parse(readFileContained(root, opts['--state']));
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('not a JSON object');
    writeFileContained(root, opts['--state'], JSON.stringify({ ...state, ended: true, halted: true }, null, 2));
    return unremoved;
  } catch (e) {
    return { ...unremoved, stateWarning: `could not mark the run state ${opts['--state']} ended (${e.message}); add #N to work may still read the halted run as in progress — re-run /work, or remove the file once the run is resolved` };
  }
}

/** The `merge-back` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliMergeBack(ctx) {
  const { sub, root, git, opts, seams, fail, bodyOf, num, isIssueNumber } = ctx;
  const miss = requireOpts(opts, ['--tracker', '--member']);
  if (miss) return fail(miss);
  const members = opts['--member'].map(parseMemberSpec);
  if (members.some((m) => !Number.isInteger(m.issue) || !m.branch)) return fail('--member takes N:BRANCH[:WORKTREE]');
  // #3834: checked before any merge — a NaN hold would let reclaimMerged
  // delete the tier1 file the post-merge readers still need.
  const holdSpecs = opts['--hold-tier1'] || [];
  if (!holdSpecs.every(isIssueNumber)) return fail('--hold-tier1 takes an issue number');
  // #4530: the run's other members, whose commits on the tip are never external.
  const runIssues = opts['--run-issue'] || [];
  if (!runIssues.every(isIssueNumber)) return fail('--run-issue takes an issue number');
  // #4542: the halt report's agent count comes in as options, or from --state.
  const { agents, error: agentsError } = mergeBackAgents(root, opts);
  if (agentsError) return fail(agentsError);
  const { mergeBack } = require('./concurrent-orchestration.js');
  const gitStatus = (args) => {
    const { spawnSync } = require('child_process');
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: CLI_GIT_TIMEOUT_MS });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  const current = gitStatus(['branch', '--show-current']).stdout.trim();
  if (current !== opts['--tracker']) return fail(`not on the tracker: current branch is ${current || '(detached)'}, expected ${opts['--tracker']}`, 1);
  // --unswept: members a --nonstop run already moved to in_review with no
  // sweep yet (#3202); a residual-conflict halt names them.
  const unswept = unsweptOf(opts);
  // #3272: before any merge, so a shared undeclared file is named as such
  // rather than surfacing as a residual conflict after reconciliation.
  if (members.length > 1) {
    const files = bodyFileMap(opts['--body-file']);
    const overlap = undeclaredOverlap(members.map((m) => ({
      issue: m.issue,
      body: bodyOf(m.issue, files),
      changed: gitStatus(['diff', '--name-only', `HEAD...${m.branch}`]).stdout.split('\n').map((l) => l.trim()).filter(Boolean),
    })));
    if (!overlap.ok) {
      return { code: 1, envelope: { ok: false, subcommand: sub, check: 'undeclared-overlap', overlaps: overlap.overlaps, merged: [], worktreesKept: members, reclaimed: [], report: `Halted before merge-back: ${overlapMessage(overlap.overlaps)} Nothing was merged; every worktree is kept.${agentLineOf(agents)}`, ...markRunStateHalted(root, opts) } };
    }
  }
  const result = mergeBack({ git: seams.gitStatus || gitStatus, tracker: opts['--tracker'], epic: num(opts['--epic']), selection: selectionOf(opts), members, order: members.map((m) => m.issue), unswept, runIssues: runIssues.map(Number), agents, ...runStateAdded(root, opts) });
  // #3799: a halt reclaims nothing — every worktree stays for KEPT_WORKTREE
  // on resume. A clean merge-back reclaims each merged member itself.
  // #4543: the halt marks the --state run state ended, as nextSteps does its own.
  if (!result.ok) return { code: 1, envelope: { subcommand: sub, ...result, reclaimed: [], ...markRunStateHalted(root, opts) } };
  const holdTier1 = holdSpecs.map(Number);
  const { reclaimed, kept } = reclaimMerged({ root, members, merged: result.merged, git, teardown: teardownOf(seams), holdTier1 });
  return { code: 0, envelope: { subcommand: sub, ...result, reclaimed, kept } };
}

/** The `group-tier1` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliGroupTier1(ctx) {
  const { sub, root, git, opts, fail, runSuite, runSelector, bodyOf, num, isIssueNumber } = ctx;
  const miss = requireOpts(opts, ['--base', '--member']);
  if (miss) return fail(miss);
  if (!opts['--member'].every(isIssueNumber)) return fail('--member takes an issue number');
  const files = bodyFileMap(opts['--body-file']);
  // #3286: --state is the run-state file; its regeneratedCommits are --own,
  // so one it cannot read is refused before Tier 1 — never a pass that
  // silently classifies the regenerated commit as external. #4545: read
  // contained in the root, as the halt's write is (never through a link out
  // of it), and the refusal carries the stateWarning a halt carries, since
  // the run stops here with its state unmarked.
  let recorded = [];
  if (opts['--state'] !== undefined) {
    try {
      const state = JSON.parse(require('./input-validation.js').readFileContained(root, opts['--state']));
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('not a JSON object');
      recorded = state.regeneratedCommits || [];
    } catch (e) {
      const refused = fail(`cannot read run state ${opts['--state']}: ${e.message}`, 1);
      // #4634: the run stops here, so the run record goes too.
      return { ...refused, envelope: { ...refused.envelope, ...markRunStateHalted(root, {}), stateWarning: `could not mark the run state ${opts['--state']} ended (it cannot be read: ${e.message}); add #N to work may still read the halted run as in progress — re-run /work, or remove the file once the run is resolved` } };
    }
  }
  const members = opts['--member'].map((n) => ({ issue: Number(n), body: bodyOf(Number(n), files) }));
  // #3774: --member-tier1-sha N=SHA [--member-tier1 N=F] [--clean-merge] —
  // each member's Tier 1 document (default .tmp-gate-<N>-tier1.json), verified
  // as outcome verifies it; a document whose sha is absent or differs is
  // never reused.
  let reuse;
  if (opts['--member-tier1'] || opts['--member-tier1-sha'] || opts['--clean-merge']) {
    const shas = bodyFileMap(opts['--member-tier1-sha']);
    const docs = { ...Object.fromEntries(Object.keys(shas).map((n) => [n, `.tmp-gate-${n}-tier1.json`])), ...bodyFileMap(opts['--member-tier1']) };
    reuse = { cleanMerge: !!opts['--clean-merge'], tier1: {}, untrusted: [] };
    const { safePath } = require('./input-validation.js');
    for (const [n, file] of Object.entries(docs)) {
      // A CLI-named path is contained in the root before any read (merge-back
      // review): one that escapes is untrusted and never opened.
      let resolved;
      try {
        resolved = safePath(root, file);
      } catch (_e) {
        reuse.untrusted.push({ issue: Number(n), reason: `${file} escapes the project root, so it was not read` });
        continue;
      }
      let text;
      try {
        text = require('fs').readFileSync(resolved, 'utf8');
      } catch (e) {
        reuse.untrusted.push({ issue: Number(n), reason: `${file} is unreadable (${e.code || e.message})` });
        continue;
      }
      if (!shas[n]) { reuse.untrusted.push({ issue: Number(n), reason: `${file} has no --member-tier1-sha` }); continue; }
      if (sha256(text) !== String(shas[n]).toLowerCase()) { reuse.untrusted.push({ issue: Number(n), reason: `${file} no longer matches its sha256` }); continue; }
      const doc = JSON.parse(text);
      reuse.tier1[Number(n)] = doc.tier1 || doc;
    }
  }
  // #4094: --ledger names the run's members, so a suite failure located
  // under a live member worktree is attributed to that member.
  let worktreeMembers = [];
  if (opts['--ledger']) {
    const read = ledgerWorktreeMembers(root, opts['--ledger']);
    if (read.error) return fail(read.error, 1);
    worktreeMembers = read.members;
  }
  const { resolveSuites } = require('./test-runner.js');
  const tier1 = runGroupTier1({
    reuse,
    recorded,
    worktreeMembers,
    base: opts['--base'], head: opts['--head'] || 'HEAD', members, epic: num(opts['--epic']),
    regenerated: opts['--regenerated'] || [], cwd: root, git, suites: resolveSuites(root).suites, runSuite, runSelector,
    prior: (opts['--prior'] || []).map(Number).filter(Number.isInteger),
    own: opts['--own'] || [],
    deferSuites: !!opts['--defer-suites'],
  });
  // Tier 2 is the parent's own read; this decides on Tier 1 and the parent
  // halts on its read independently, on the same terms.
  const worktreesKept = (opts['--kept-worktree'] || []).map((p) => ({ worktreePath: p }));
  const outcome = postMergeOutcome({ group: num(opts['--group']) || 1, tier1, epic: num(opts['--epic']), selection: selectionOf(opts), ...runStateAdded(root, opts), unswept: unsweptOf(opts), worktreesKept });
  // #4545: a halt marks the --state run state ended, as merge-back's does (#4543).
  const marked = outcome.action === 'halt' ? markRunStateHalted(root, opts) : {};
  return { code: tier1.ok ? 0 : 1, envelope: { ok: tier1.ok, subcommand: sub, tier1, outcome, ...marked } };
}

/** The `worktree-attribution` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliWorktreeAttribution(ctx) {
  const { sub, root, opts, fail } = ctx;
  // #4094: Step 4f's sweep is the parent's own run; a failed command's
  // captured output is attributed here by group-tier1's rule.
  const miss = requireOpts(opts, ['--output', '--exit-code']);
  if (miss) return fail(miss);
  if (!/^-?\d+$/.test(opts['--exit-code'])) return fail('--exit-code takes an integer');
  let text;
  try {
    text = require('fs').readFileSync(require('./input-validation.js').safePath(root, opts['--output']), 'utf8');
  } catch (e) {
    return fail(`cannot read --output ${opts['--output']}: ${e.message}`, 1);
  }
  let members = [];
  if (opts['--ledger']) {
    const read = ledgerWorktreeMembers(root, opts['--ledger']);
    if (read.error) return fail(read.error, 1);
    members = read.members;
  }
  const found = worktreeAttribution({ exitCode: Number(opts['--exit-code']), output: text }, { live: liveWorktreeDirs(root), members }) || [];
  const worktreeFailures = found;
  const report = worktreeFailures.length
    ? worktreeFailureLines(worktreeFailures).join('\n')
    : 'The failure is not accounted for by failing tests under live member worktrees: it is the tracker\'s.';
  return { code: 0, envelope: { ok: true, subcommand: sub, attributed: worktreeFailures.length > 0, worktreeFailures, report } };
}

/** The `batch-range` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliBatchRange(ctx) {
  const { sub, opts, fail, isIssueNumber } = ctx;
  const miss = requireOpts(opts, ['--member', '--head']);
  if (miss) return fail(miss);
  if (!opts['--member'].every(isIssueNumber)) return fail('--member takes an issue number');
  // #3668: a spec with no '=' became issue NaN and tip = the whole spec, so
  // the error named a missing tip rather than the malformed flag.
  const specs = opts['--base-of'] || [];
  if (!specs.every((spec) => spec.indexOf('=') > 0 && isIssueNumber(spec.slice(0, spec.indexOf('='))))) {
    return fail('--base-of takes N=SHA');
  }
  const bases = specs.map((spec) => {
    const i = spec.indexOf('=');
    return { issue: Number(spec.slice(0, i)), tip: spec.slice(i + 1) };
  });
  const range = batchRange({ members: opts['--member'].map(Number), bases, head: opts['--head'] });
  return { code: range.ok ? 0 : 1, envelope: { subcommand: sub, ...range } };
}

/** The `clear-member` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliClearMember(ctx) {
  const { sub, root, opts, fail, num } = ctx;
  // #3360: a member merged and In review leaves no scratch file. Its tier1
  // file outlives every outcome that names it as --sibling (--keep-tier1,
  // then --tier1-only), and a worktree teardown kept keeps all five, so a
  // resumed run still finds them.
  const miss = requireOpts(opts, ['--issue']);
  if (miss) return fail(miss);
  const issue = num(opts['--issue']);
  if (!Number.isInteger(issue)) return fail('--issue takes an issue number');
  if (opts['--keep-tier1'] && opts['--tier1-only']) return fail('give --keep-tier1 or --tier1-only, not both');
  const fs = require('fs');
  if (opts['--ledger']) {
    let entry;
    try {
      entry = (readJsonFile(root, opts['--ledger']).members || []).find((m) => m.issue === issue);
    } catch (e) {
      return { code: 1, envelope: { ok: false, subcommand: sub, issue, removed: [], error: `cannot read run ledger ${opts['--ledger']}: ${e.message} — every file kept` } };
    }
    if (entry && entry.worktreePath && fs.existsSync(path.resolve(root, entry.worktreePath))) {
      return { code: 0, envelope: { ok: true, subcommand: sub, issue, kept: true, worktreePath: entry.worktreePath, removed: [], absent: [] } };
    }
  }
  const all = memberScratch(issue);
  const files = opts['--tier1-only'] ? all.slice(0, 1) : opts['--keep-tier1'] ? all.slice(1) : all;
  const r = clearScratch({ root, files });
  return { code: r.ok ? 0 : 2, envelope: { subcommand: sub, issue, kept: false, ...r } };
}

/** The `reclaim` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliReclaim(ctx) {
  const { sub, root, git, opts, seams, fail } = ctx;
  // #3714: the accepted reclaim offer. Each worktree is re-checked first —
  // its state may have changed since the preamble offered it — then torn
  // down through worktree-teardown.js, never `git worktree remove` or rm.
  const miss = requireOpts(opts, ['--reclaim']);
  if (miss) return fail(miss);
  const specs = opts['--reclaim'].map(parseReclaimSpec);
  const bad = specs.find((s) => s.error);
  if (bad) return fail(`--reclaim takes [N:]wt/<branch>:<path> — ${bad.error}`);
  const results = reclaimWorktrees({ root, worktrees: specs, git, teardown: teardownOf(seams) });
  // Reclaimed means the worktree AND its branch are gone: a branch
  // `git branch -d` refused is a failure to report, not a success.
  const ok = results.every((r) => r.status === 'removed' && r.branchDeleted);
  return { code: ok ? 0 : 1, envelope: { ok, subcommand: sub, results } };
}

/** The `clear-run` subcommand (#4383: one handler per subcommand, given runCli's context). */
function cliClearRun(ctx) {
  const { sub, root, opts, fail } = ctx;
  // #3360: the run's state and ledger, once no member is left unmerged.
  // #4634: --run-record alone ends a run with no run files (one issue, or a halt).
  const miss = opts['--run-record'] ? null : requireOpts(opts, ['--file']);
  if (miss) return fail(miss);
  const r = clearScratch({ root, files: opts['--file'] || [] });
  if (!r.ok) return { code: 2, envelope: { subcommand: sub, ...r, error: `clear-run takes only top-level .tmp-gate-/brief-/rolling-/concurrent- files: ${r.refused.join(', ')}` } };
  // #4634: clear-run is a run of two or more issues' Step 6 cleanup, and
  // --run-record a one-issue run's: the run record goes with it.
  const record = endWorkRun(root);
  if (record.reason) return { code: 1, envelope: { subcommand: sub, ...r, ok: false, error: `the run record could not be removed: ${record.reason}` } };
  return { code: 0, envelope: { subcommand: sub, ...r, runRecordRemoved: record.removed } };
}

/** runCli's dispatch table (#4383): subcommand → handler(ctx). */
const CLI_HANDLERS = {
  'tier1': cliTier1,
  'tier3-plan': cliTier3Plan,
  'outcome': cliOutcome,
  'review-plan': cliReviewPlan,
  'review-outcome': cliReviewOutcome,
  'record-post-review-fix': cliRecordPostReviewFix,
  'hash': cliHash,
  'tree-snapshot': cliTreeSnapshot,
  'merge-back': cliMergeBack,
  'group-tier1': cliGroupTier1,
  'worktree-attribution': cliWorktreeAttribution,
  'batch-range': cliBatchRange,
  'clear-member': cliClearMember,
  'reclaim': cliReclaim,
  'clear-run': cliClearRun,
  'record-layer': cliRecordLayer,
};

/**
 * Parses argv and dispatches to the subcommand's handler in CLI_HANDLERS
 * (#4383), which is given the one context cliContext() builds.
 *
 * @param {string[]} argv
 * @param {{git?: Function, runSuite?: Function, readBody?: Function, ghExec?: Function, teardown?: Function}} [seams]
 * @returns {{code: number, envelope: object}}
 */
function runCli(argv, seams = {}) {
  const { sub, opts, error } = parseCliArgs(argv);
  const fail = (message, code = 2) => ({ code, envelope: { ok: false, subcommand: sub || null, error: message, usage: USAGE } });
  if (!sub || sub === '--help') return fail('missing subcommand');
  if (error) return fail(error);
  const ctx = cliContext(sub, opts, seams);
  // #3694: every subcommand reading --issue tests it here, before any git or
  // gh call — Number('abc') is NaN and Number('1e2') silently became #100.
  if (opts['--issue'] !== undefined && !ctx.isIssueNumber(opts['--issue'])) return fail('--issue takes an issue number');
  const handler = Object.prototype.hasOwnProperty.call(CLI_HANDLERS, sub) ? CLI_HANDLERS[sub] : null;
  return handler ? handler(ctx) : fail(`unknown subcommand: ${sub}`);
}

if (require.main === module) {
  let result;
  try {
    result = runCli(process.argv.slice(2));
  } catch (e) {
    result = { code: 1, envelope: { ok: false, error: e.message } };
  }
  process.stdout.write(JSON.stringify(result.envelope, null, 2) + '\n');
  process.exitCode = result.code;
}

module.exports = {
  suiteNamedFiles, suiteConfigChanges,
  runCli,
  CLI_HANDLERS,
  SCRATCH_FILE,
  clearScratch,
  memberScratch,
  mergeBackScratch,
  postComment,
  undeclaredOverlap,
  parseCliArgs,
  parseMemberSpec,
  parseReclaimSpec,
  reclaimWorktrees,
  reclaimMerged,
  notRunFailure,
  deferredNote,
  stalenessDeferrals,
  settleEnvironment,
  runTier1,
  selectorSelections,
  applyTier1Deferrals,
  defaultStaleMirrors,
  defaultCommandMismatches,
  defaultStepListDrift,
  reusableRun,
  memberBase,
  buildTier2,
  planTier3,
  planSequentialReview,
  readTier3Reviewed,
  tier3ReviewedFile,
  writeTier3Reviewed,
  decideReviewOutcome,
  formatReviewComment,
  appendPostReviewFix,
  latestWorkReviewComment,
  asPostReviewFixDecision,
  loadCriterionClasses,
  classifyFindings,
  correctnessDisposition,
  FILE_REASONS,
  cliGit,
  fileLinesReader,
  fixingCommits,
  formatFindingMarker,
  buildFindingBug,
  readFilingRubric,
  decideFiling,
  deployedPerManifest,
  formatReviewLog,
  reviewLogPath,
  securityCriteriaOf,
  findingTitle,
  loadCriterionNames,
  FINDING_TITLE_MAX,
  formatFixCycleRecord,
  settleCorrectness,
  clearFixRecord,
  fixRecordFile,
  layerRecordFile,
  sameLayerRun,
  readLayerRecord,
  formatLayerSection,
  withLayerSection,
  recordReviewLayer,
  stageSelfCheckLayer,
  unrecordedLayer,
  currentWorkInvocation,
  VERIFICATION_LAYERS,
  recordedExpandedScope,
  recordScopeRecovery,
  scopeRecoveryPaths,
  parseReview,
  checkReviewerTree,
  fileSha,
  readLedgerWorktrees,
  HOST_WRITTEN_PATHS,
  isHostWritten,
  dirtyTrackerPaths,
  parsePorcelain,
  unquoteGitPath,
  evaluateTier3,
  diffReviewSkillPresent,
  mayMerge,
  decideOutcome,
  classifyEnvironmentalFailure,
  failureExcerpt,
  worktreeAttribution,
  ledgerWorktreeMembers,
  cliRunSuite,
  EXCERPT_MAX_LINES,
  EXCERPT_MAX_CHARS,
  formatFindingsComment,
  resumeFixCycle,
  postMergeSet,
  runGroupTier1,
  decideSuiteReuse,
  decideMemberSuiteReuse,
  batchRange,
  postMergeOutcome,
  evaluateMember,
  MANIFEST_FILENAME,
  parseNameStatus,
  hashFile,
  applyReviewedHashes,
  recordReviewedHashes,
  verifyRecordedHashes,
};
