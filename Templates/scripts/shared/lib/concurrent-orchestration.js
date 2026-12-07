// Rubrical Works (c) 2026
/**
 * @framework-script 0.128.0
 * concurrent-orchestration.js — The parent's step sequence for
 * `/work --concurrent` (#3129, PRD Concurrent-Work Story 1.12)
 *
 * A concurrent run splits one `/work` between two roles:
 *   - the PARENT session owns Steps 1, 1c, 2b, 2b-ii, 2c, the Review-State and
 *     Pre-Work Status gates, events 1 and 2, Steps 4 and 4a–4f, merge-back,
 *     Step 5 and Step 6 — every gate, announcement and status move;
 *   - each MEMBER agent owns Step 3 only: the TDD cycle, in its own worktree
 *     (`isolation: "worktree"`), committing per AC with `Refs #N`.
 * So every per-issue guarantee of sequential `/work` holds per member: the
 * gates fire once each, event 1 is matched by event 2, and — in default mode
 * — the Step 4f sweep precedes the `in_review` move. Under `--nonstop` one
 * end-of-run sweep follows every `in_review` move instead, and a halt names
 * the processed members it never covered (#3202).
 *
 * `buildRun` turns a concurrency plan (`concurrency-plan.js` — groups by
 * dependency layer, then the sequential tail) into that sequence:
 *   group: gates + event 1 per member → spawn each member (one slot each) →
 *          the Merge-Back Review Gate per member (Tiers 1–3; the reviewer
 *          reuses its implementer's slot — #3130) → merge-back in Processing
 *          Order → worktree teardown → Steps 4–4f, 5, event 2 and the report
 *          per member → STOP (default mode only)
 *   tail:  each member as sequential `/work`, the parent working Step 3
 *          inline, with the default per-member STOP
 *   end:   one run-level Step 4f over every processed member, then the
 *          nonstop summary (`--nonstop` only)
 * `--nonstop` removes every STOP and reports each member as it reaches
 * `in_review`; it also drops the per-group and per-tail-member Step 4f for
 * that single end-of-run sweep (#3202).
 *
 * The helper returns spawn REQUESTS; the Agent call itself is a model tool
 * call it cannot make, and the Story 1.22 qa-required live run checks that
 * the session passes the request through unchanged.
 *
 * Under `--nonstop` the parent follows `nextSteps` instead — the rolling
 * schedule (#3274): a member starts when a slot frees, not when its group
 * drains. Default mode keeps the fixed groups and their per-group STOP.
 *
 * Pure over its inputs: no gh, no git, no disk — except the CLIs at the
 * bottom (`next-steps`, `replan`, `record-spawn`, `record-regenerated`), which
 * read and write the run's state and ledger files, and the brief's reads under
 * the root (`splitDeclaredScope`'s minimize sidecars; `projectInstructionFiles`,
 * #4116, for a project's own CLAUDE.md and rules — it reads the deployment
 * manifest, and framework-config.json for its frameworkPath, once per brief).
 * The specialist, domains and frameworkPath a brief carries arrive resolved, as
 * `briefContext` (#3561): the caller reads framework-config.json once per run.
 */

/** Steps the parent owns, by the ids rule 08 uses. */
const PARENT_STEPS = Object.freeze([
  '1', '1c', '2b', '2b-ii', '2c',
  'review-state-gate', 'pre-work-status-gate', 'event-1',
  '4', '4a', '4b', '4c', '4d', '4e', '4f',
  'merge-back', '5', 'event-2', '6',
]);

/** Steps a member agent owns. */
const MEMBER_STEPS = Object.freeze(['3']);

const PRE_WORK = ['review-state-gate', 'pre-work-status-gate', 'event-1'];
// Rule 08's order (#3261): Step 4c after 4d/4e, so their commits are logged
// and gated in the same pass.
const POST_WORK = ['4', '4a', '4b', '4d', '4e', '4c', '4f', '5', 'event-2'];

/** The entry points the gate and teardown steps name (#3158). */
const GATE_CLI = 'node .claude/scripts/shared/lib/merge-back-gate.js';
const TEARDOWN_CLI = 'node .claude/scripts/shared/lib/worktree-teardown.js';

/**
 * group-tier1's suite-reuse flags (#3774): each member's Tier 1 sha (its
 * document is .tmp-gate-<N>-tier1.json) and --clean-merge, so a pass over the
 * very tree Tier 1 tested reuses its suite results instead of repeating them.
 */
const SUITE_REUSE_FLAGS = ' --member-tier1-sha <N>=<its tier1 --out sha256> per member [--clean-merge if no merge conflicted]';

/** How a post-merge step reports the suite reuse (#3774). */
// #4315: the run-level Step 4f sweep tests the merged tree after the last
// batch, so a rolling batch's post-merge pass defers its suite runs to it.
const DEFER_SUITES_NOTE = 'Report outcome.suitesDeferred: under --defer-suites the pass runs no suite — the suites deferred to Step 4f, which tests the merged tree after the last batch — except one whose testing.suites[] entry or named runner configuration this batch changed, which runs here; every mechanical check still runs, and the exclusive and cannot-narrow suites stay with the run-end deferred-suites step.';
const SUITE_REUSE_NOTE = 'Report outcome.suiteReuse when present: the suites Tier 1 ran were reused, not re-run, over the tree it names; a conflict, a regenerated path or a different tree re-runs them (tier1.suiteReuse.reason), and deferred suites always run.';
/**
 * A post-merge failure that belongs to a member's worktree (#4094, #4177):
 * group-tier1's report-group outcome carries worktreeReport under both
 * schedules: a kept worktree under fixed groups, a running sibling's under the
 * rolling schedule. One sentence for both steps, so they cannot drift.
 */
const WORKTREE_REPORT_NOTE = "A failure only under a member's kept or running .tmp-wt-* worktree is that member's, not this pass's: report outcome.worktreeReport and continue (#4094).";
const ORCH_CLI = 'node .claude/scripts/shared/lib/concurrent-orchestration.js';
/** The nonstop summary's fix list (#4035): printed even when empty. */
const FIX_LIST = 'Print the summary of `announce-ledger.js fix-attempt --root <root> --list` verbatim.';
/** A plan with no recorded maxAgents: concurrency-plan.js's default --agents, never a copy. */
const { DEFAULT_MAX_AGENTS: DEFAULT_FIX_SLOTS } = require('./concurrency-plan.js');

/**
 * merge-back's reclaim (#3799): after a clean merge it tears each merged
 * member down itself. `--hold-tier1 N` keeps the member's tier1 file, which
 * the post-merge pass reads for suite reuse (#3774) and a running sibling's
 * outcome reads for scope (#3263); the scratch-clear steps remove it later.
 */
const holdTier1 = (nums) => nums.map((n) => ` --hold-tier1 ${n}`).join('');
const RECLAIM_NOTE = 'Exit 0 → merge-back has reclaimed each merged member (its envelope\'s reclaimed and kept); the teardown step reports them.';

/**
 * Parent step kinds that carry no `instruction`, each with the reason (#3158).
 * Every other parent step names what to run: a live run met a `teardown` step
 * that named nothing, found no entry point, and fell back to
 * `git worktree remove` — the call worktree-teardown.js exists to replace.
 * `kind: 'step'` entries are rule 08's own step ids and need none either;
 * any other id carries an instruction.
 */
const STEP_INSTRUCTION_EXEMPT = Object.freeze({
  spawn: 'Carries its own Agent request (description, isolation, prompt); the parent passes it to the Agent tool unchanged, so there is nothing else to run.',
  'review-skip': 'Carries its reason (--no-review); the parent reports the skip, and Tier 3 is not run, so there is nothing to invoke.',
  'gate-stop': 'Records that the Review-State Gate stopped this member; nothing runs for it, which is the point of the step.',
  excluded: 'Records a member the selection review gate excluded before any spawn (#3846); nothing runs for it, and the run report names it.',
  'not-started': 'Records a member whose worktree could not be created, with its path and error; the parent reports it and runs nothing for it.',
  halt: 'Carries its own report, the --nonstop halt text; the parent prints it and stops.',
  report: 'Carries its own text, the Sub-issue → In Review line the parent prints.',
  stop: 'Rule 08 Step 6 defines the STOP sequence: prune, report, event 2, STOP.',
  summary: 'Rule 08 Steps 6 and 6a define the run summary — the nonstop summary, or under the groups schedule the run report in `text` (#3846); `repeats` names what it repeats.',
});

/**
 * What `/work --nonstop` does with each failure (#4035): FIX it (bounded by
 * `nonstopFixes.attempts`, counted by announce-ledger.js `fix-attempt`),
 * RETRY it ONCE, or HALT. Default mode is unchanged: a human steps in at every
 * STOP. The conditional spec's § Step 6 table is this list in prose, and a
 * contract test keeps the two in step.
 */
const NONSTOP_FAILURE_CLASSES = Object.freeze({
  fix: Object.freeze([
    Object.freeze({ id: 'red-phase-test', description: 'A test failing inside an AC\'s TDD cycle where RED expects it: expected, not a failure — the cycle continues to GREEN, exactly as in default mode.' }),
    Object.freeze({ id: 'scoped-test-after-green', description: 'A scoped test failing after GREEN: TDD failure recovery, then a fix commit under the issue\'s Refs #N — bounded by nonstopFixes.attempts, each attempt recorded with announce-ledger.js fix-attempt.' }),
    Object.freeze({ id: 'end-of-run-sweep', description: 'A failing end-of-run Step 4f sweep: each failing test attributed to its owning member (attribute-sweep), fixed under Refs #<owner>, Step 4c for that owner, the sweep re-run — bounded by nonstopFixes.attempts.' }),
  ]),
  retryOnce: Object.freeze([
    Object.freeze({ id: 'gh-pmu', description: 'A failed gh pmu call: retried once, unchanged; a second failure halts (gh-pmu-retry-failed).' }),
  ]),
  halt: Object.freeze([
    Object.freeze({ id: 'second-review-gate-fail', description: 'A Step 4g or Merge-Back Review Gate fail after its fix cycles are spent (the top-level reviewCycles, default 2 — #4117, #4340), a failed post-review-fix re-review among them.' }),
    Object.freeze({ id: 'findings-pending', description: 'A Review-State Gate findings-pending verdict: unresolved review findings need /resolve-review, a human decision.' }),
    Object.freeze({ id: 'residual-merge-conflict', description: 'A merge conflict left after the json-merge driver and reconciliation: every worktree is kept for inspection.' }),
    Object.freeze({ id: 'worktree-creation-failed', description: 'A member worktree that could not be created: the run cannot place the member anywhere safe.' }),
    Object.freeze({ id: 'unattributable-sweep-failure', description: 'An end-of-run sweep failure no single member owns: a fix the run cannot assign to a Refs #N is never committed.' }),
    Object.freeze({ id: 'fix-attempts-exhausted', description: 'A failure still failing after nonstopFixes.attempts fixes: the halt report lists every attempt made.' }),
    Object.freeze({ id: 'gh-pmu-retry-failed', description: 'A gh pmu call that failed again on its one retry.' }),
    // Unchanged from before #4035, which reclassified only test and gh pmu failures.
    Object.freeze({ id: 'ac-unverified', description: 'An unchecked AC carrying no gate marker at Step 4b: unfinished work, never forced past.' }),
    Object.freeze({ id: 'qa-filing-failed', description: 'A QA sub-issue Step 4a could not file: the gate it would hold is missing.' }),
  ]),
});

/**
 * The run-level Step 4f's onFailure under --nonstop (#4035): the bounded fix
 * loop in place of the halt. `slots` (a concurrent run's --agents) is set when
 * a fix may be handed to an agent; a sequential run fixes inline.
 */
function sweepFixOnFailure({ slots = null } = {}) {
  const where = slots ? ` On the tracker after merge-back; a fix agent takes an --agents slot (at most ${slots}).` : '';
  // Commands by script name: the conditional file § Step 4f carries the rest.
  return 'FIX, not halt: `concurrent-orchestration.js attribute-sweep --input <root .tmp- file>` (halt verdict halts); per owner '
    + '`announce-ledger.js fix-attempt --issue <owner> --root <root> --failure sweep:<test>` (halt halts), the same with `--begin`, a `Refs #<owner>` fix, `--attach <id> --commit <sha>`, Step 4c, '
    + '`merge-back-gate.js record-post-review-fix`, a post-review fix Step 4g if workReview applies (a fail halts), re-run the sweep.'
    + where;
}

/**
 * The per-member gate instructions, emitted once per run (#3280). A step
 * carrying `template` and `params` is read through instructionOf(); repeating
 * this text for every member made it half the preamble envelope. `{{n}}` is
 * the member; `{{tip}}` the tracker tip its range starts at (the group's, or
 * under the rolling schedule its own worktree's — #3274); `{{siblings}}` and
 * `{{unswept}}` are pre-rendered flag lists.
 */
const MEMBER_TEMPLATES = Object.freeze({
  // #3502: a spawn step's onReturn names this; {{n}} is the step's issue.
  // #3590: the member writes its result inside its worktree (isolation refuses
  // any other path), so this step copies it to the root before validating.
  // #3596: a root copy left by an earlier spawn must never be validated as
  // this member's result, so it is removed first and a failed copy stops here.
  // A failed copy means the member wrote no result, and a file the copy did
  // not just produce is never validated (#3596). #4137 shortened this text to
  // keep the once-per-run templates inside the #3280 size bound.
  'member-result': "Before #{{n}}'s merge-back: rm -f .tmp-gate-{{n}}-member.json, then cp \"<#{{n}}'s worktree path>/.tmp-gate-{{n}}-member.json\" .tmp-gate-{{n}}-member.json. "
    + "cp fails → #{{n}}'s error, without validating. "
    + "Else run node .claude/scripts/shared/lib/subagent-result.js validate --role idpf-implementer --file .tmp-gate-{{n}}-member.json. "
    // #4150: respawnable false is a setup failure; warnings name an unchecked selfCheck.
    + "ok: false → #{{n}}'s error: hold merge-back; re-spawn unless respawnable false (fix setup); siblings continue. Report warnings. "
    // #4137: an early return carrying scopeRequest has no commits, which Tier 1
    // fails, so it is routed here, before Tier 1.
    + "scopeRequest → before Tier 1: node .claude/scripts/shared/lib/concurrent-orchestration.js scope-request --issue {{n}} --file .tmp-gate-{{n}}-member.json; act on askUser, then next.",
  // #3500: applies to every spawn step of the run.
  'spawn-not-found': require('./subagent-fallback.js').withFallback({ subagent_type: 'idpf-implementer' }).onNotFound,
  'gate-tier1': `Run \`${GATE_CLI} tier1 --issue {{n}} --branch <#{{n}}'s wt/* branch> --worktree <#{{n}}'s worktree path> --tracker-tip {{tip}} --out .tmp-gate-{{n}}-tier1.json\` — it writes the Tier 1 document itself (#3225); record the sha256 its envelope's out reports, and do not redirect stdout into that file. Exit 1 is a Tier 1 failure: carry it to the outcome step, never merge past it.`,
  'gate-tier2': 'Read every file in .tmp-gate-{{n}}-tier1.json tier2.files, file by file, against #{{n}}\'s acceptance criteria, as tier2.instruction says. Record the read as pass or fail with the file and line of anything no AC asks for; the direct-work exemption never applies.',
  'gate-tier3': `Run \`${GATE_CLI} tier3-plan --issue {{n}} --tracker-tip {{tip}} --branch <#{{n}}'s wt/* branch>\`. tier3.skipped → report tier3.message (Tiers 1–2 still decide). tier3.restamp → record its note and run it after merge-back, before the post-merge pass (#4233): the member's minimize record is the parent's to stamp. Otherwise run \`${GATE_CLI} tree-snapshot --out .tmp-gate-{{n}}-tree-before.txt --clear .tmp-gate-{{n}}-tier3.json\` (it clears an earlier review) and record its sha256, then spawn the reviewer Agent in slot {{slot}} as tier3.request.subagent_type with tier3.request.prompt exactly (not found → tier3.request.onNotFound) — never the implementer's summary. The reviewer writes its own review to .tmp-gate-{{n}}-tier3.json (#3204); never re-word it. \`outcome --post-comment\` posts the comment; write no root file. A change in the running members' \`runPaths\` but this member's review, snapshot or a sibling's gate files fails Tier 3 (#3220); one outside is reported as \`external\`, not failed.`,
  // #4250: --work-root is fixed template text, so the groups and the rolling
  // step both carry it — outcome counts the member's fix record in the run
  // root's /work invocation, which is never recorded under a member issue.
  'gate-outcome': `Run \`${GATE_CLI} outcome --issue {{n}} --work-root <root> --worktree <#{{n}}'s worktree path> --branch <#{{n}}'s wt/* branch> --tier1 .tmp-gate-{{n}}-tier1.json --tier1-sha <sha256 from #{{n}}'s tier1 --out envelope> --tier3 .tmp-gate-{{n}}-tier3.json --tree-before .tmp-gate-{{n}}-tree-before.txt --tree-before-sha <sha256 from #{{n}}'s tree-snapshot envelope> --classifications .tmp-gate-{{n}}-classifications.json --classifications-sha <sha256 from the hash --file .tmp-gate-{{n}}-classifications.json envelope>{{siblings}}{{ledger}}{{unswept}}{{selection}} --post-comment\` (decideOutcome; write the classifications first, as conditional § Step 4g directs (#4340): at or above the rubric's file threshold is filed, the rest logged; \`--no-review\` for the three Tier 3 flags if it was skipped; \`--fix-cycles <send-findings.fixCycle>\` on the re-run). <root>: the issue the run's work-invocation is recorded under — epic or tracker, a selection's tracker, never a member (#4250). A run ledger worktree spawned or torn down mid-review is tier3.runWorktrees, not a failure; an unledgered \`.tmp-wt-*\` still fails (#3729). action merge → it posted: report posted.url (postError → re-run; never a file); send-findings → SendMessage it to the same implementer (worktree intact), re-run every tier once — one fix cycle; re-review → a reviewer-process failure (#3222), not a fix cycle: when it carries outsideContract (#3226), first report and clear those paths — remove or restore this run's writes; another session's path clears when it settles, never by deleting or reverting it — and never re-snapshot over them; then run \`${GATE_CLI} tree-snapshot --out .tmp-gate-{{n}}-tree-before.txt --clear .tmp-gate-{{n}}-tier3.json\` again, re-spawn the reviewer in slot {{slot}} (same tier3.request.prompt) and re-run this outcome with the new sha and \`--review-retries 1\` (a second halts); scopeRecovery: tier3-plan first, no \`--review-retries\`; halt → print report: the --nonstop halt, worktree kept, never merged. After compaction add \`--resumed\`: the re-run IS the cycle.`,
  // #3774: a group's post-merge pass (#3141), one template for every group.
  // {{state}} and {{unswept}} are pre-rendered flags; {{members}} the --member list.
  'post-merge-pass': `Run \`${GATE_CLI} group-tier1{{state}} --base <tip recorded at group {{group}} start> {{members}} --group {{group}}{{unswept}}{{selection}} --epic <root>{{ledger}} [--own <the regenerated-commit sha> --regenerated <path> for each path it committed: the reconcile, deferred-skills and regenerateAfterSkills paths] [--own <sha>=<N> per 4d/4e commit]${SUITE_REUSE_FLAGS}\` — Tiers 1–2 once more, in the parent: Tier 1 over the tracker range, skipping the merge-back merges. Then read every path in postMergeSet({memberDiffs, regenerated}) yourself (Tier 2, every regenerated path too). outcome.action halt, or a failed read, halts on the second-review-fail terms; add --kept-worktree <path> for each worktree the teardown step kept, so the report names only those. ${WORKTREE_REPORT_NOTE} ${SUITE_REUSE_NOTE}`,
});

/**
 * A step's instruction: its own `instruction`, or its template rendered with
 * its params (#3280). An unknown template renders to '' — never a guess.
 */
function instructionOf(step, templates = MEMBER_TEMPLATES) {
  if (!step) return '';
  if (typeof step.instruction === 'string') return step.instruction;
  if (!step.template) return '';
  const text = templates && templates[step.template];
  if (typeof text !== 'string') return '';
  const params = step.params || {};
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => (params[k] === undefined || params[k] === null ? '' : String(params[k])));
}

/** A run step carries the not-found step as a template, emitted once per run (#3280, #3500). */
const stripFallback = ({ onNotFound: _onNotFound, ...request }) => request;

const titleOf = (members, n) => (members[n] && members[n].title) || `#${n}`;
const acsOf = (members, n) => (members[n] && Array.isArray(members[n].acceptanceCriteria) ? members[n].acceptanceCriteria : []);
const briefDataOf = (members, n) => {
  const m = members[n] || {};
  return {
    description: typeof m.description === 'string' ? m.description : '',
    proposedSolution: typeof m.proposedSolution === 'string' ? m.proposedSolution : '',
    declaredScope: Array.isArray(m.declaredScope) ? m.declaredScope : [],
  };
};

/**
 * The parent checkout as a forward-slash path with no trailing slash, or null
 * when there is none — the one normalization every root-relative path uses (#3576).
 * The filesystem root `/` normalizes to `''`, which is a root: callers test
 * `=== null`, never truthiness, so `${rootPath}/x` still yields `/x`.
 *
 * @param {string|null|undefined} root
 * @returns {string|null}
 */
function normalizeRoot(root) {
  if (root === undefined || root === null || root === '') return null;
  return String(root).replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * The `CommandsSrc/` sources the given members touched or declared (#3998),
 * de-duplicated in member order: first each member's touched paths — the
 * `touched` map the parent records with `next-steps --touched N=<path>` from
 * the member's Tier 1 `scope.touched`, or `members[N].touched` — then its
 * declared scope. Before merge-back only the declaration is known; the
 * minimize-source step prose covers a source neither names.
 */
function commandSourcesOf(members = {}, issues = [], touched = {}) {
  const out = [];
  const isSource = (p) => typeof p === 'string' && /^CommandsSrc\/.+\.md$/.test(p);
  for (const n of issues) {
    const m = members[n] || {};
    const seen = [
      ...(Array.isArray(touched[n]) ? touched[n] : []),
      ...(Array.isArray(m.touched) ? m.touched : []),
      ...briefDataOf(members, n).declaredScope,
    ];
    for (const p of seen) if (isSource(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * Why a no-argument /fw-minimize-files is not enough (#3998) — said only when
 * per-source steps follow, so a run touching no command source pays nothing.
 */
const minimizeNote = (sources) => (sources.length === 0 ? '' : ' A no-argument /fw-minimize-files entry never stands in for the per-source minimize-source steps that follow: it trusts the minimize record, which a hand edit stamped with `minimize-helper.js record` makes read as fresh.');

/**
 * One explicit `/fw-minimize-files CommandsSrc/<file>` step per touched
 * command source (#3998), run in the parent after the deferred skills.
 */
function minimizeSourceSteps(sources, where) {
  return sources.map((source) => ({
    kind: 'minimize-source', step: 'deferred-skills', owner: 'parent', ...where,
    skill: 'fw-minimize-files', args: source,
    invoke: `Skill(${JSON.stringify('fw-minimize-files')}, ${JSON.stringify(source)})`,
    instruction: `Run /fw-minimize-files ${source} through the Skill tool in the parent — a generative regeneration of its Stage 1 and Stage 2 outputs, never a script, a hand edit or a \`record\` stamp. Carry the paths it rewrote into regenerateAfterSkills and the regenerated-commit step. Do the same for any other CommandsSrc/ source a member's diff touched that no member declared.`,
  }));
}

/**
 * A declared scope split into the paths a member edits and the minimize
 * byproducts only the parent regenerates (#3998): the derived command outputs
 * Tier 1 fails on, plus whatever minimize-byproducts.js `resolveByproducts`
 * names for the declared `CommandsSrc/` sources (the extension registry, and
 * the targets file for an untracked source) — that helper is the one owner of
 * the byproduct mapping, so no sidecar path is restated here. It reads the
 * minimize sidecars under `root`; a project that does not minimize commands (a
 * user project, or one that minimizes only skills and has no `CommandsSrc/`,
 * #4327 — its .claude/commands are hand-written) has no byproducts. Declaration order is kept in each list.
 *
 * @param {string[]} declaredScope
 * @param {{root?: string|null}} [opts] - The project root; default the cwd.
 * @returns {{edit: string[], byproducts: string[]}}
 */
function splitDeclaredScope(declaredScope = [], { root = null } = {}) {
  const { derivedOutputPaths, hasCommandMinimizeChain } = require('../scope-drift-check.js');
  if (!hasCommandMinimizeChain(root || process.cwd())) return { edit: [...declaredScope], byproducts: [] };
  const { resolveByproducts } = require('./minimize-byproducts.js');
  const sources = declaredScope.filter((p) => /^CommandsSrc\/.+\.md$/.test(p));
  const byproductSet = new Set([
    ...derivedOutputPaths(declaredScope),
    ...(sources.length ? resolveByproducts(sources, root ? { root } : {}) : []),
  ]);
  const isByproduct = (p) => byproductSet.has(p);
  return { edit: declaredScope.filter((p) => !isByproduct(p)), byproducts: declaredScope.filter(isByproduct) };
}

/**
 * A re-spawn brief's Resume section (#3882): the ACs `Refs #N` commits on the
 * branch already cover, those commits, and the AC to start at. Empty for a
 * first spawn (no `resume`, or nothing covered).
 *
 * @param {number} issue
 * @param {{coveredAcs?: string[], commits?: Array<{sha: string, subject: string}>}|null} resume
 * @param {string[]} acceptanceCriteria
 * @returns {string[]}
 */
function resumeLines(issue, resume, acceptanceCriteria = []) {
  const covered = resume && Array.isArray(resume.coveredAcs) ? resume.coveredAcs : [];
  if (covered.length === 0) return [];
  const commits = Array.isArray(resume.commits) ? resume.commits : [];
  const next = acceptanceCriteria.find((ac) => !covered.includes(ac));
  const lines = ['### Resume', `This is a re-spawn. These acceptance criteria are already covered by \`Refs #${issue}\` commits on the branch — do not redo them:`];
  lines.push(...covered.map((ac) => `- [x] ${ac}`));
  if (commits.length > 0) {
    lines.push('Commits already on the branch:');
    lines.push(...commits.map((c) => `- ${c.sha} ${c.subject}`));
  }
  lines.push(next
    ? `Start at the first uncovered acceptance criterion: ${next}. List the covered ones in \`acVerification\` with these commits as evidence, and their commits first in \`commits\`.`
    : 'Every acceptance criterion is covered: verify each against the branch, and name anything still missing in `unfinished`.');
  lines.push('');
  return lines;
}

/**
 * The verification mode the parent resolved (#3882), so the member applies
 * the same RED/GREEN evidence rule. Empty when the caller passed none.
 */
function verificationModeLines(verificationMode, rootPath = null) {
  if (!verificationMode) return [];
  const conditional = `${rootPath !== null ? `${rootPath}/` : ''}Reference/work-execution-conditional.md`;
  const rule = verificationMode === 'host-process'
    ? `RED and GREEN evidence come from the host process, not from an automated test run: read \`${conditional}\` § Step 3-host and apply it in place of the RED and GREEN evidence below.`
    : 'The strict gate: RED is a test run seen to fail, GREEN the same run passing.';
  return ['### Verification mode', `\`${verificationMode}\` (resolved by the parent for this run). ${rule}`, ''];
}

/**
 * The project's own instruction files (#4116): its `CLAUDE.md`, and any rule
 * file under `.claude/rules/` the framework did not deploy. `idpf-implementer`
 * declares `omitClaudeMd: true`, which drops a project's own CLAUDE.md and
 * rules with the framework's, so the brief names these for the member to Read.
 *
 * A rule is the framework's when the deployment manifest's `deploymentFiles.rules`
 * names it as a `dest` — the manifest at `root`, else at framework-config.json
 * `frameworkPath`. With neither readable, a `NN-*.md` name (the framework's
 * numbering) is taken as the framework's. Reads disk under `root`; the `fs`
 * seam is for tests.
 *
 * @param {string|null} root - the parent checkout
 * @param {{fs?: object}} [seams]
 * @returns {{claudeMd: string|null, rules: string[]}} absolute forward-slash paths; rules sorted
 */
function projectInstructionFiles(root, { fs = require('fs') } = {}) {
  const rootPath = normalizeRoot(root);
  if (rootPath === null) return { claudeMd: null, rules: [] };
  const at = (rel) => `${rootPath}/${rel}`;
  const isFile = (p) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  };
  const readJson = (p) => {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
  };

  const claudeMd = isFile(at('CLAUDE.md')) ? at('CLAUDE.md') : null;

  let names = [];
  try { names = fs.readdirSync(at('.claude/rules')).filter((n) => n.endsWith('.md')); } catch { names = []; }
  if (names.length === 0) return { claudeMd, rules: [] };

  let manifest = readJson(at('framework-manifest.json'));
  if (!manifest) {
    const cfg = readJson(at('framework-config.json'));
    // A relative frameworkPath is relative to the project, never the process cwd.
    const fp = cfg && typeof cfg.frameworkPath === 'string' && cfg.frameworkPath ? normalizeRoot(require('path').resolve(rootPath, cfg.frameworkPath)) : null;
    if (fp !== null) manifest = readJson(`${fp}/framework-manifest.json`);
  }
  const declared = manifest && manifest.deploymentFiles && Array.isArray(manifest.deploymentFiles.rules)
    ? new Set(manifest.deploymentFiles.rules.map((r) => r && r.dest).filter(Boolean))
    : null;
  const isFrameworks = (n) => (declared ? declared.has(n) : /^\d{2}-.+\.md$/.test(n));
  const rules = names.filter((n) => !isFrameworks(n) && isFile(at(`.claude/rules/${n}`))).sort().map((n) => at(`.claude/rules/${n}`));
  return { claudeMd, rules };
}

/**
 * The brief's Project instructions section (#4116); empty when the project has
 * neither its own CLAUDE.md nor a rule file of its own.
 *
 * @param {{claudeMd: string|null, rules: string[]}} files
 * @returns {string[]}
 */
function projectInstructionLines(files) {
  const paths = [...(files && files.claudeMd ? [files.claudeMd] : []), ...((files && files.rules) || [])];
  if (paths.length === 0) return [];
  return [
    '### Project instructions',
    'Your definition does not load the project\'s instructions at spawn (`omitClaudeMd: true`). Where the project\'s settings carry `claudeMdExcludes` (#4183), the worktree\'s copies do not load when you read files inside it either. This project has its own: Read every file below before your first acceptance criterion. Their conventions govern the code you write, alongside your definition\'s Guardrails.',
    ...paths.map((p) => `- \`${p}\``),
    '',
  ];
}

/**
 * An existing brief with its Resume section added, or an earlier one replaced
 * (#3882) — for a re-spawn whose brief file already exists. The issue number
 * is read from the brief's `## Work #N` heading.
 *
 * @param {string} text - the brief
 * @param {{coveredAcs?: string[], commits?: object[]}} resume
 * @param {string[]} acceptanceCriteria - the issue's ACs, in body order
 * @returns {string}
 */
function withResume(text, resume, acceptanceCriteria = []) {
  const m = String(text).match(/^## Work #(\d+)/m);
  const issue = m ? Number(m[1]) : null;
  const stripped = String(text).replace(/### Resume\n[\s\S]*?\n\n(?=### )/, '');
  const section = resumeLines(issue, resume, acceptanceCriteria).join('\n');
  if (!section) return stripped;
  const anchor = stripped.search(/^### (?:Verification mode|TDD cycle)/m);
  if (anchor === -1) return `${stripped}\n\n${section}`;
  return `${stripped.slice(0, anchor)}${section}\n${stripped.slice(anchor)}`;
}

/** A scope path normalized to forward slashes with no leading `./` (#4137). */
const normScopePath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
/** True for an empty, absolute, drive-qualified or root-escaping path (#4137). */
const escapesRoot = (p) => !p || /^([a-zA-Z]:|\/)/.test(p) || p.split('/').includes('..');
/**
 * Why a scope path cannot be granted, or null when it can (#4145): one that
 * escapes the root, or one holding a backtick or a line break — the brief's
 * Granted line quotes each path in backticks on one line and recovers earlier
 * grants by those spans, so such a path would be mis-split on the next grant.
 */
const scopePathRefusal = (p) => {
  if (escapesRoot(p)) return 'outside the project root';
  if (p.includes('`')) return "contains a backtick, which the brief's Granted line cannot carry";
  if (/[\r\n]/.test(p)) return "contains a line break, which the brief's one-line Granted entry cannot carry";
  return null;
};

const GRANTED_PREFIX = 'Granted after your scopeRequest (#4137): ';

/**
 * A brief whose Declared scope also lists the paths a scope-request granted
 * (#4137), for the re-spawn: the fix record's `expandedScope` reaches Tiers 1
 * and 3, and this is how it reaches the member, which would otherwise read the
 * granted path as undeclared and request it again. Each path joins the list
 * once, and one Granted line names every path granted so far (an earlier one
 * is replaced, never repeated). A brief with no Declared scope section is
 * returned unchanged.
 *
 * @param {string} text - the brief
 * @param {string[]} paths - the granted paths, normalized
 * @returns {string}
 */
function withExpandedScope(text, paths = []) {
  const src = String(text);
  if (!paths.length) return src;
  const start = src.search(/^### Declared scope$/m);
  if (start === -1) return src;
  const after = src.slice(start + 1).search(/^### /m);
  const end = after === -1 ? src.length : start + 1 + after;
  let lines = src.slice(start, end).replace(/\n+$/, '').split('\n');
  const listed = new Set(lines.map((l) => (l.match(/^- `(.+)`$/) || [])[1]).filter(Boolean));
  const earlier = lines.find((l) => l.startsWith(GRANTED_PREFIX));
  const granted = earlier ? [...earlier.matchAll(/`([^`]+)`/g)].map((m) => m[1]) : [];
  for (const p of paths) if (!granted.includes(p)) granted.push(p);
  lines = lines.filter((l) => !l.startsWith(GRANTED_PREFIX));
  const fresh = paths.filter((p) => !listed.has(p)).map((p) => `- \`${p}\``);
  // New entries go at the end of the edit list: before the byproducts header
  // when there is one, else before the closing "Change only…" or "No declared…" line.
  let at = lines.findIndex((l) => l.startsWith('Byproducts the parent regenerates'));
  if (at === -1) at = lines.findIndex((l) => l.startsWith('Change only these paths') || l.startsWith('No declared scope'));
  if (at === -1) at = lines.length;
  lines.splice(at, 0, ...fresh);
  lines.push(`${GRANTED_PREFIX}${granted.map((p) => `\`${p}\``).join(', ')} — these are declared now: edit them, and do not request them again.`);
  return `${src.slice(0, start)}${lines.join('\n')}\n\n${src.slice(end)}`;
}

/**
 * The inline brief a member agent receives. It carries everything the member
 * needs and names what it must not do, because the parent owns those steps
 * and a member doing them would double a gate or an announcement.
 *
 * `root` is the parent checkout. Skills are gitignored there and never reach a
 * worktree, so a checklist command naming `.claude/skills/` relatively would
 * resolve to nothing in the member's cwd (#3162); with `root` it names the
 * parent's absolute path instead.
 *
 * @param {object} input
 * @param {number} input.issue - The member's issue number.
 * @param {string} [input.title] - Its title; `#<issue>` when absent.
 * @param {string[]} [input.acceptanceCriteria] - The AC lines, rendered as checkboxes.
 * @param {object|null} [input.tddChecklist] - tdd-checklist.json; null renders the inline cycle.
 * @param {string|null} [input.root] - The parent checkout, absolute.
 * @param {string} [input.description] - The issue's description section (#3203); omitted when empty.
 * @param {string} [input.proposedSolution] - Its proposed solution (#3203); an absent one is said.
 * @param {string[]} [input.declaredScope] - Its `Files to modify:` paths (#3203); an empty list is said.
 * @param {{lines: string[], notice: string|null}|null} [input.briefContext] - The project-context
 *   lines (specialist, domains, frameworkPath) the caller resolved once per run (#3561).
 * @returns {string}
 */
function buildMemberBrief({ issue, title, acceptanceCriteria = [], tddChecklist, root, description = '', proposedSolution = '', declaredScope = [], briefContext = null, verificationMode = null, resume = null } = {}) {
  const rootPath = normalizeRoot(root);
  const skillsRoot = rootPath !== null ? `${rootPath}/.claude/skills/` : null;
  const resolveSkills = (line) => (skillsRoot ? line.replace(/(^|[\s`'"(])\.claude\/skills\//g, `$1${skillsRoot}`) : line);
  const lines = [`## Work #${issue}: ${title || `#${issue}`}`, ''];

  // Specialist, domains and absolute frameworkPath (#3501): a member gets no
  // SessionStart context. The caller resolves them once per run and passes
  // the rendered lines in `briefContext` (#3561) — no disk read here.
  if (briefContext && Array.isArray(briefContext.lines)) lines.push(...briefContext.lines, '');
  // #4116: the implementer omits the project instructions at spawn, and where
  // the project's settings carry claudeMdExcludes the worktree's copies do not
  // load either (#4183); this section names them for an unconditional Read.
  lines.push(...projectInstructionLines(projectInstructionFiles(rootPath)));

  // The approach and scope the issue was reviewed with (#3203). Without them a
  // member implements from AC text alone, and Tier 1 then enforces a declared
  // scope the member never saw. An absent section is said, never left blank.
  if (description) lines.push('### Description', description, '');
  lines.push('### Proposed solution', proposedSolution || 'No proposed solution was found in the issue body — derive the approach from the acceptance criteria and the code.', '');
  lines.push('### Declared scope');
  // #3998: the minimize byproducts stay in `Files to modify:` so the parent's
  // Step 4d commit passes the scope check, but a member that saw them listed
  // beside the source hand-edited them. They are named apart, as never-touch.
  const { edit, byproducts } = splitDeclaredScope(declaredScope, { root: rootPath });
  if (byproducts.length > 0) {
    lines.push('Files you edit:');
    lines.push(...(edit.length > 0 ? edit.map((p) => `- \`${p}\``) : ['- (none besides the byproducts below)']));
    lines.push('Byproducts the parent regenerates — never touch:');
    lines.push(...byproducts.map((p) => `- \`${p}\``));
    lines.push('These are written only by rule 08 Step 4d in the parent (`/fw-minimize-files CommandsSrc/<file>.md` or `carry-frontmatter`), after merge-back. Never edit them, and never stamp them with `minimize-helper.js record`.');
    // #4010, #4017: Tier 1 fails only the derived command outputs, judged
    // commit by commit (merge-back-gate.js memberDerivedOutputs(git, range):
    // the union of derivedOutputPaths(c.touched) over the member's commits).
    // A path derived on its own fails unconditionally; one derived only beside
    // a command-chain path (the minimize records file) fails only when the same
    // commit touches such a path; a resolveByproducts sidecar is never failed.
    // The brief's wording below ("the same commits") is no looser than that.
    const { derivedOutputPaths } = require('../scope-drift-check.js');
    const derived = new Set(derivedOutputPaths(declaredScope));
    const tier1 = byproducts.filter((p) => derivedOutputPaths([p]).length > 0);
    const conditional = byproducts.filter((p) => derived.has(p) && !tier1.includes(p));
    const sidecars = byproducts.filter((p) => !derived.has(p));
    const list = (ps) => ps.map((p) => `\`${p}\``).join(', ');
    if (tier1.length > 0) lines.push(`Tier 1 fails a member whose commits touch a derived command output: ${list(tier1)}.`);
    if (conditional.length > 0) lines.push(`Tier 1 fails a member whose commits touch ${list(conditional)} only when the same commits also touch a \`CommandsSrc/\`, \`.claude/commands/\` or \`.min-mirror/Templates/commands/\` path — leave it untouched either way: the parent's Step 4d regeneration writes it.`);
    if (sidecars.length > 0) lines.push(`Tier 1 does not check ${list(sidecars)} — nothing at merge-back fails an edit to them, so leave them untouched yourself: the parent's Step 4d regeneration rewrites them.`);
  } else if (declaredScope.length > 0) {
    lines.push(...declaredScope.map((p) => `- \`${p}\``));
  }
  if (declaredScope.length > 0) {
    // #3272: a path outside this list is reported, not refused — except one
    // another member of the group also changed, which halts its merge-back.
    lines.push('Change only these paths. A path outside them is reported in the merge comment; if another member of your group also changes it, the merge-back halts.');
    // #4137: a needed undeclared path is reported before it is committed to,
    // not left for Tier 3's scope-declared criterion to fail after the fact.
    lines.push('If an AC needs a path outside this list, do not commit a change to it: write your result and return before the first commit touching it, '
      + 'with `scopeRequest: [{ path, reason }]` naming each such path and why the AC needs it. It is still a full result: `commits` may be empty, '
      + '`unfinished` names the ACs not yet worked, every other field is set. The parent adds the path to your scope, or asks the user, and re-spawns you.');
  } else {
    lines.push('No declared scope (`Files to modify:`) was found in the issue body — keep the change to the files the acceptance criteria need.');
  }
  lines.push('');

  lines.push('### Acceptance criteria');
  if (acceptanceCriteria.length === 0) {
    lines.push('This issue has no acceptance criteria — work it as a single unit and say so in your report.');
  } else {
    lines.push(...acceptanceCriteria.map((ac) => `- [ ] ${ac}`));
  }
  lines.push('');
  // #3882: a re-spawn after a failed or interrupted implementer starts at the
  // first AC no `Refs #N` commit covers; the parent resolved which those are.
  lines.push(...resumeLines(issue, resume, acceptanceCriteria));
  // #3882: the parent resolves the verification mode once per run
  // (resolveVerificationModeDetail), so the member applies the same rule.
  lines.push(...verificationModeLines(verificationMode, rootPath));

  lines.push('### TDD cycle (per AC)');
  if (tddChecklist && tddChecklist.red && tddChecklist.green && tddChecklist.refactor) {
    for (const phase of ['red', 'green', 'refactor']) {
      lines.push(`**${phase.toUpperCase()}**`);
      lines.push(...(tddChecklist[phase].required || []).map((r) => `- ${resolveSkills(r)}`));
      lines.push(`- Gate: ${tddChecklist[phase].gate}`);
    }
    if (skillsRoot) {
      lines.push(`Skills are not in this worktree: run any skill script at \`${skillsRoot}\` by that absolute path, with this worktree as cwd, so it reads your commits. `
        + 'If it is missing there too, report `Skipped coverage audit: tdd-refactor-coverage-audit skill not installed.` once, not per cycle.');
    }
  } else {
    lines.push('TDD checklist unavailable — use the inline cycle: RED (a failing test, run and seen to fail), '
      + 'GREEN (minimal code until it passes), REFACTOR (report the decision; tests still pass).');
  }
  lines.push('');

  // #3880: the per-AC test command. "The tests scoped to the files you touch"
  // read as the touched directory tree — 204 suites for a one-file change.
  // Named by the parent's absolute path, as skills are: a sparse worktree may
  // not carry .claude/scripts/. Run from the worktree, it reads the worktree's
  // framework-config.json and runs each suite's per-AC selector there.
  const testRunner = `${rootPath !== null ? `${rootPath}/` : ''}.claude/scripts/shared/lib/test-runner.js`;
  lines.push('### Per-AC tests');
  lines.push(`After each AC, from your worktree root run \`node ${testRunner} scoped --files <every file this AC changed>\`, `
    + 'then run every command in its `runs[]` — each carries a `selection` line saying how its tests were chosen. All must pass before you commit. '
    + 'A suite listed in `selectedNone` ran nothing: that is not a pass — say so in `acVerification`. '
    + 'Do not run a whole test directory instead; the parent runs the full sweep after merge-back.');
  lines.push('');

  // #4134: the merge-back gate's Tier 1 selection, run by the member first, so
  // a failure Tier 1 would find is fixed in the worktree rather than spending
  // the gate's fix cycle. One named command, never a restatement of Tier 1.
  lines.push('### Tier 1 tests before return');
  lines.push(`Once every AC is committed, from your worktree root run \`node ${testRunner} tier1 --files <every file your branch changed>\` — `
    + 'the test selection the merge-back gate\'s Tier 1 runs on your branch. It must pass before you write your result: fix a failure in a `Refs` commit and run it again. '
    + 'A failure you cannot fix goes in `unfinished`, with the command and its failing run; never return as if it passed.');
  lines.push('');

  // The constant contract — commit rules, what the parent owns, the result
  // format — lives in the idpf-implementer definition (#3502). The brief names
  // only what is specific to this member, plus where to read the definition
  // when the member runs as a general-purpose fallback (#3500).
  const rootPrefix = rootPath !== null ? `${rootPath}/` : '';

  // #4138: the member reviews its own diff against the criteria the
  // idpf-diff-reviewer applies at Tier 3, before it returns. The file is named,
  // never restated, so the set is whatever it holds at run time; named by the
  // parent's path, as skills are, because a worktree may not carry .claude/skills/.
  lines.push('### Self-check before return');
  lines.push(`Before writing your result, review your branch diff against every \`criteria[]\` entry in \`${rootPrefix}.claude/skills/diff-review/review-criteria.json\` `
    + '(read it now; do not work from a remembered list), and fix what it finds, committed per your commit contract. '
    + 'Record the pass in the result as `selfCheck`, one entry per criterion id: `{ criterion, status }`. '
    + 'The parent\'s Tier 3 diff review still runs unchanged: this self-check is cheaper, not a replacement.');
  lines.push('');

  lines.push('### Role and result');
  lines.push('- You are `idpf-implementer`: your commit contract, what the parent owns and your result format are in that definition. '
    + `If you were spawned without it (a general-purpose fallback), read \`${rootPrefix}.claude/agents/idpf/idpf-implementer.md\` first and follow it.`);
  lines.push(`- Commit message: \`Refs #${issue} — <what this commit implements>\`.`);
  // The member runs under worktree isolation, which refuses a write outside
  // its worktree (#3590): the file goes at the worktree root, root or not, and
  // the parent's member-result step copies it to the project root.
  lines.push(`- Result file: \`.tmp-gate-${issue}-member.json\` at your worktree root — never outside it, by any tool; the parent copies it from there.`);
  return lines.join('\n');
}

/**
 * Where a member's brief is written (#3280): `.tmp-brief-<N>.md` at the
 * project root, absolute, because the member reads it from its worktree.
 * The member's scratch-clear step removes it (#3360); the `.tmp-` prefix
 * leaves the startup stale-scratch sweep as the fallback for a halted run.
 * A missing root throws (#3576): there is no file to place, and a brief path
 * built under `undefined/` would hand the member a file that does not exist.
 */
function briefPathOf(root, issue) {
  const rootPath = normalizeRoot(root);
  if (rootPath === null) throw new Error(`briefPathOf: a project root is required to place #${issue}'s brief file`);
  return `${rootPath}/.tmp-brief-${issue}.md`;
}

/**
 * The Agent request the parent issues for one member.
 *
 * With `briefPath` the prompt only points at the brief file (#3280): the
 * member reads it itself, so the parent never copies or re-words the brief
 * and the preamble envelope never carries it. Without one — no root to place
 * a file under — the brief is inline, as before.
 *
 * @param {object} input - buildMemberBrief's input (issue, title, acceptanceCriteria,
 *   tddChecklist, root, description, proposedSolution, declaredScope, briefContext), plus:
 * @param {string} [input.briefPath] - The brief file, absolute; when set the prompt only points at it.
 * @returns {{description: string, subagent_type: 'idpf-implementer', isolation: 'worktree', prompt: string,
 *   briefPath?: string, onNotFound: string}} `onNotFound` is the parent's fallback step that
 *   subagent-fallback.js `withFallback` adds (#3500); buildRun strips it into a run template.
 */
function buildSpawnRequest({ issue, title, acceptanceCriteria, tddChecklist, root, description, proposedSolution, declaredScope, briefPath, briefContext, verificationMode, resume } = {}) {
  const base = { description: `Work #${issue}: ${title || `#${issue}`}`, subagent_type: 'idpf-implementer', isolation: 'worktree' };
  // A typed request carries the parent's fallback step (#3500).
  const { withFallback } = require('./subagent-fallback.js');
  if (briefPath) {
    return withFallback({
      ...base,
      // Short on purpose: it is repeated per spawn in the run envelope (#3280).
      prompt: `Implement #${issue} in this worktree: read your brief at ${briefPath} first and follow it.`,
      briefPath,
    });
  }
  return withFallback({ ...base, prompt: buildMemberBrief({ issue, title, acceptanceCriteria, tddChecklist, root, description, proposedSolution, declaredScope, briefContext, verificationMode, resume }) });
}

/**
 * Every group member's brief, for the preamble to write (#3280). `buildRun`
 * stays pure; the caller owns the disk. A missing root throws (#3576), as
 * briefPathOf does: a brief file needs a root to live under.
 *
 * @returns {Array<{issue: number, path: string, text: string}>}
 */
function memberBriefs({ plan = {}, members = {}, tddChecklist = null, root, briefContext = null, verificationMode = null } = {}) {
  if (normalizeRoot(root) === null) throw new Error('memberBriefs: a project root is required to place the brief files');
  const groups = Array.isArray(plan.groups) ? plan.groups : [];
  return groups.flat().map((n) => ({
    issue: n,
    path: briefPathOf(root, n),
    // #3882: the parent-resolved verification mode, as on a non-concurrent run.
    text: buildMemberBrief({ issue: n, title: titleOf(members, n), acceptanceCriteria: acsOf(members, n), tddChecklist, root, ...briefDataOf(members, n), briefContext, verificationMode }),
  }));
}

/**
 * The notice a run gives once when the session has no Agent tool (#3882).
 */
const NO_AGENT_NOTICE = 'No Agent tool is available in this session, so /work implements in the main session for this run (inline path); '
  + 'the mid-AC commit checkpoint applies, and with no agent output for the Sub-Agent Review Gate to read, Step 4\'s re-read of every changed file carries the verification.';

/**
 * Whether one /work issue is implemented by a spawned `idpf-implementer` or
 * inline in the main session (#3882). Spawning is the default on every run —
 * a single issue, and each sub-issue of an epic or branch tracker in default
 * and `--nonstop` mode. `--inline` opts the run out; a session with no Agent
 * tool is inline too and says so (`notice`). No config key decides it.
 *
 * @param {{inline?: boolean, agentAvailable?: boolean}} [input]
 * @returns {{path: 'spawn'|'inline', reason: 'default'|'inline-flag'|'no-agent-tool', notice: string|null}}
 */
function decideImplementationPath({ inline = false, agentAvailable = true } = {}) {
  if (inline) return { path: 'inline', reason: 'inline-flag', notice: null };
  if (agentAvailable === false) return { path: 'inline', reason: 'no-agent-tool', notice: NO_AGENT_NOTICE };
  return { path: 'spawn', reason: 'default', notice: null };
}

/**
 * The issues a non-concurrent /work run hands to idpf-implementer (#3882): a
 * standard issue is its own target; an epic or branch tracker works one
 * sub-issue per invocation in default mode (the first in processing order)
 * and every remaining one under `--nonstop`.
 */
function implementerTargets({ type = 'standard', issue, order = [], nonstop = false } = {}) {
  if (type === 'epic' || type === 'branch') {
    const remaining = Array.isArray(order) ? order : [];
    return nonstop ? [...remaining] : remaining.slice(0, 1);
  }
  return [issue];
}

/**
 * What the parent does when a non-concurrent implementer returns (#3882). With
 * no sibling members, merge-back is a fast-forward of the worktree branch and
 * Tiers 1 and 3 of the Merge-Back Review Gate do not run: Step 4f and Step 4g
 * already cover the issue. The result is copied and validated as a
 * `--concurrent` member's is (`member-result`).
 */
function implementerOnReturn(n) {
  return `On #${n}'s return: rm -f .tmp-gate-${n}-member.json, then cp "<#${n}'s worktree path>/.tmp-gate-${n}-member.json" .tmp-gate-${n}-member.json and run node .claude/scripts/shared/lib/subagent-result.js validate --role idpf-implementer --file .tmp-gate-${n}-member.json `
    + `— a failed copy or ok: false is #${n}'s error: no merge-back, the worktree and brief kept for a re-spawn unless respawnable false (fix setup). Report warnings. `
    + `Run the Sub-Agent Review Gate: read every file git show --name-only names for each commit in the result, against #${n}'s acceptance criteria. `
    + 'A non-empty unfinished is acted on before merge-back (a scope concern: STOP → REPORT → ASK). '
    + `Merge back with git merge --ff-only <#${n}'s wt/* branch> on the current branch — no siblings, so Tiers 1 and 3 of the Merge-Back Review Gate do not run; Steps 4f and 4g cover the issue. `
    + `A fast-forward fails → halt with the worktree kept and git's error reported, never a merge commit or a rebase. `
    + `Otherwise tear it down with \`${TEARDOWN_CLI} --root <project-root> --worktree <#${n}'s worktree path>\` (never git worktree remove), then rm -f .tmp-gate-${n}-member.json and the brief.`;
}

/**
 * One `idpf-implementer` spawn per worked issue for a non-concurrent /work
 * run (#3882), reusing the `--concurrent` brief and request builders. The
 * request carries no `model`: the agent definition's `model:` frontmatter
 * decides it. Each entry is `{ issue, request, brief, onReturn }`; `brief` is
 * the `{ path, text }` the caller writes (null without a root — the brief is
 * then inline in the prompt). Pure: the caller owns the disk.
 *
 * @param {object} input
 * @param {'standard'|'epic'|'branch'} [input.type]
 * @param {number} [input.issue] - The issue /work was given.
 * @param {number[]} [input.order] - The remaining sub-issues, in processing order (epic/branch).
 * @param {boolean} [input.nonstop]
 * @param {object} [input.members] - Per-issue brief data, keyed by number (title, acceptanceCriteria, description, proposedSolution, declaredScope, and on a re-spawn resume { coveredAcs, commits }).
 * @param {string|null} [input.verificationMode] - resolveVerificationModeDetail().mode, resolved once by the parent.
 * @returns {Array<{issue: number, request: object, brief: {path: string, text: string}|null, onReturn: string}>}
 */
function buildImplementerRequests({ type = 'standard', issue, order = [], nonstop = false, members = {}, tddChecklist = null, root = null, briefContext = null, verificationMode = null } = {}) {
  const rootPath = normalizeRoot(root);
  return implementerTargets({ type, issue, order, nonstop }).map((n) => {
    const resume = (members[n] && members[n].resume) || null;
    const input = { issue: n, title: titleOf(members, n), acceptanceCriteria: acsOf(members, n), tddChecklist, root, ...briefDataOf(members, n), briefContext, verificationMode, resume };
    const brief = rootPath !== null ? { path: briefPathOf(root, n), text: buildMemberBrief(input) } : null;
    return { issue: n, request: buildSpawnRequest({ ...input, ...(brief ? { briefPath: brief.path } : {}) }), brief, onReturn: implementerOnReturn(n) };
  });
}

/**
 * Top-level body headings that end a brief section (#3203). The acceptance-
 * criteria heading is recognized by checkbox-scan.js's shared list, never a
 * local pattern: that file is the one owner of the AC anchor (#2616).
 */
const SECTION_END = /^\*\*(?:Files to modify|Files|Testing considerations|Scope|In scope|Out of scope|Deployment Impact|Prior Art|Related[^*]*|Reviews|Version|Steps to Reproduce|Expected Behavior|Actual Behavior|Motivation|Description|Proposed (?:Fix|Solution)(?: \(Auto-Generated\))?|Doc judgment|External source):\*\*/i;
const isAcHeading = (line) => require('./checkbox-scan.js').ACCEPTANCE_CRITERIA_HEADINGS.some((f) => f.pattern.test(line.toLowerCase()));

/**
 * Markers a Proposed Solution carries inside itself (#3219): review Step 2a-ii
 * writes Approach, Files to modify, Implementation steps and Testing
 * considerations in that order, so these never end the section. The Files
 * block is skipped — it is the declared scope, rendered separately.
 */
const FILES_MARKER = /^\*\*(?:Files to modify|Files):\*\*/i;
const SOLUTION_INNER = /^\*\*(?:Files to modify|Files|Testing considerations):\*\*/i;

/**
 * A heading naming a body section, at any level — it ends a bold-marker
 * section (#3219). The acceptance-criteria heading is absent on purpose:
 * `isAcHeading` ends a section there through checkbox-scan.js's list (#2616).
 */
const SECTION_HEADING = /^#{1,6}\s+(?:Proposed (?:Fix|Solution)|Description|Scope|Files Changed|Prior Art|Motivation|Steps to Reproduce|Expected Behavior|Actual Behavior)\b/i;
const headingLevel = (line) => (/^(#{1,6})\s/.exec(line) || [])[1]?.length || 0;

/**
 * Whether `line` ends a section that began at `startLine` (#3219). A heading
 * start ends at a heading of the same or higher level, so its own `###`
 * sub-sections stay inside. A bold-marker start ends at a heading naming
 * another body section at any level (`#### Proposed Solution` included), or
 * at a heading as high as the body's own section level (`docLevel`).
 */
function endsSection(line, startLine, docLevel) {
  const level = headingLevel(line);
  if (!level) return false;
  const startLevel = headingLevel(startLine);
  if (startLevel) return level <= startLevel;
  return SECTION_HEADING.test(line) || level <= docLevel;
}

function sectionAfter(lines, isStart, { inner = null } = {}) {
  // Fence-aware (#3219): a heading or marker quoted inside a code fence neither
  // starts nor ends a section — checkbox-scan.js owns the fence rule.
  const fenced = require('./checkbox-scan.js').computeFenceMask(lines);
  const start = lines.findIndex((l, i) => !fenced[i] && isStart(l));
  if (start === -1) return '';
  // The body's section level: its first heading before the start, else `##`.
  const docLevel = lines.slice(0, start).map(headingLevel).find(Boolean) || 2;
  const first = lines[start].replace(/^\*\*[^*]+:\*\*\s*/, '').replace(/^#+\s+[^\n]*$/, '');
  const out = first.trim() ? [first.trim()] : [];
  let inFiles = false;
  let filesCollected = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (fenced[i]) {
      if (!inFiles) out.push(line);
      continue;
    }
    if (inner && inner.test(line)) {
      inFiles = FILES_MARKER.test(line);
      filesCollected = false;
      if (!inFiles) out.push(line);
      continue;
    }
    if (inFiles && (/^\*\*/.test(line) || headingLevel(line))) {
      // A bold line or heading ends the block (#3231), as in
      // extractFilesToModifySection; the line itself falls through to the
      // normal handling below (inner marker, section end, AC heading).
      inFiles = false;
    }
    if (inFiles) {
      // The Files block is one contiguous list or table, read as
      // extractFilesToModifySection reads it (#3228): a blank line continues
      // the block only while nothing is collected, and ends it after.
      if (line.trim()) filesCollected = true;
      else if (filesCollected) inFiles = false;
      continue;
    }
    if (SECTION_END.test(line) || isAcHeading(line) || endsSection(line, lines[start], docLevel)) break;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The parts of an issue body a member brief carries (#3203): the description
 * and the Proposed Solution / Proposed Fix, sub-headings included. Each stops
 * at the next top-level heading, so review metadata (`**Reviews:**`, Prior Art,
 * Files Changed) and the `**Files to modify:**` block — rendered separately as
 * the declared scope — never reach it.
 *
 * @param {string} body
 * @returns {{description: string, proposedSolution: string}}
 */
function extractBriefSections(body) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  return {
    description: sectionAfter(lines, (l) => /^\*\*Description:\*\*/i.test(l)),
    proposedSolution: sectionAfter(lines, (l) => /^\*\*Proposed (?:Fix|Solution)(?: \(Auto-Generated\))?:\*\*/i.test(l) || /^#{2,4}\s+Proposed (?:Fix|Solution)/i.test(l), { inner: SOLUTION_INNER }),
  };
}

/**
 * The parent's step sequence for one run.
 *
 * @param {{plan?: {groups?: number[][], tail?: Array<{number: number}>},
 *   members?: Object<number, {title?: string, acceptanceCriteria?: string[]}>,
 *   nonstop?: boolean, tddChecklist?: object|null, noReview?: boolean, root?: string|null,
 *   inlineBriefs?: boolean, briefContext?: {lines: string[], notice: string|null}|null}} [input]
 *   `noReview` (`--no-review`) replaces each Tier 3 reviewer spawn with a
 *   reported skip; Tiers 1–2 still run. `root` is the parent checkout, passed
 *   into each member's brief so skill paths resolve outside the worktree (#3162);
 *   with a root each spawn request points at the member's brief file instead
 *   of carrying it (#3280), unless `inlineBriefs` says the files could not be
 *   written. `reviewStopped` and `notStarted` are the run-time decisions the
 *   `replan` CLI records; `stateFile` names that run-state file, so each
 *   review gate and spawn says how to re-plan after its decision (#3269).
 *   `selection` (#4100) is a selection run's members: its halts resume it with
 *   `/work --issues`, and its gate steps pass `--selection` to the gate CLI.
 *   `briefContext` is the run's resolved project context (#3561) —
 *   specialist-resolver.js `resolveBriefContext()` plus its rendered `lines`
 *   — which every member brief carries; absent, briefs carry no context block.
 * @returns {{steps: object[], total: number, templates: Object<string, string>, specialistNotice: string|null}}
 *   `specialistNotice` is `briefContext.notice` (#3501): set when no project
 *   specialist could be used, for the parent to report once for the run.
 *   Each step has `kind` and `owner`; per-issue steps carry `issue` and,
 *   inside a group, `group` (1-based). Implementer and reviewer spawns carry
 *   the member's `slot` (1-based within its group).
 */
function buildRun({ plan = {}, members = {}, nonstop = false, tddChecklist = null, noReview = false, reviewStopped = [], notStarted = [], excluded = [], root = null, inlineBriefs = false, stateFile = null, ledgerFile = null, briefContext = null, verificationMode = null, selection = null } = {}) {
  const groups = Array.isArray(plan.groups) ? plan.groups : [];
  const tail = (Array.isArray(plan.tail) ? plan.tail : []).map((t) => t.number);
  // #3264: members a resumed run found already merged on the tracker.
  const finishOnly = Array.isArray(plan.finishOnly) ? plan.finishOnly : [];
  // #3846: members the selection review gate excluded before any spawn are
  // dropped from the run, not halted on; they are named in the run report.
  const dropped = new Set(Array.isArray(excluded) ? excluded : []);
  const total = [...groups.flat(), ...tail, ...finishOnly].filter((n) => !dropped.has(n)).length;
  const stopped = new Set(Array.isArray(reviewStopped) ? reviewStopped : []);
  const failedCreation = new Map((Array.isArray(notStarted) ? notStarted : []).map((n) => [n.issue, n]));
  const steps = [];
  // The per-member gate templates ride with any run that has a group (#3280).
  const runTemplates = () => (groups.length > 0 ? { ...MEMBER_TEMPLATES } : {});
  // A specialist that could not be used is reported once for the run (#3501),
  // from the context the caller resolved (#3561) — never a disk read here.
  const specialistNotice = briefContext && briefContext.notice ? briefContext.notice : null;
  // Members that reached in_review, in order; its length is the processed count.
  const swept = [];
  // Under --nonstop every halt after an earlier group's in_review moves names
  // those members as unswept (#3202 merge-back; #3223 outcome, reconcile,
  // post-merge) — a resumed run skips in_review members.
  const unsweptFlags = () => (nonstop && swept.length ? ` ${swept.map((n) => `--unswept ${n}`).join(' ')}` : '');
  // #3846: with no STOP between groups, every hard stop halts the run on both
  // schedules. Default mode sweeps each group before its in_review moves, so
  // its halts leave nothing unswept; it resumes without --nonstop.
  const haltUnswept = () => (nonstop ? [...swept] : []);
  // #4100: a selection run resumes with --issues over the members it still
  // holds — one the selection review gate excluded is not resumed.
  const resumeSelection = Array.isArray(selection) ? selection.filter((n) => !dropped.has(n)) : [];
  const selectionFlags = selectionFlag(resumeSelection);
  const haltResume = { selection: resumeSelection, ...(nonstop ? {} : { epic: '<root>', resumeFlags: '--concurrent' }) };
  const halt = (fields, reportArgs) => {
    steps.push({
      kind: 'halt', step: 'halt', owner: 'parent', failureClass: 'halt', ...fields, unswept: haltUnswept(),
      report: haltReport({ ...reportArgs, ...haltResume, processed: swept.length, total, unswept: haltUnswept() }),
    });
    return { steps, total, templates: runTemplates(), specialistNotice };
  };
  const live = (list) => list.filter((n) => !dropped.has(n));

  // The Review-State Gate runs for every member (#3139); a member it stops
  // gets a `gate-stop` step and NOTHING after it — no Pre-Work gate, no event
  // 1, no spawn — so the ledger never holds an opener for work that never
  // began. Since #3846 that stop is a hard stop: the run halts there.
  // Both decisions are made at run time, after this plan was built (#3269):
  // with a run-state file each names the re-plan, and the parent continues
  // from the steps it prints. Returns the members that proceed, and the
  // member that halted the run (or null).
  const replan = (flag) => `\`${ORCH_CLI} replan --state ${stateFile} ${flag}\``;
  const reviewGate = (list, group) => {
    const proceed = [];
    for (const n of list) {
      if (dropped.has(n)) {
        steps.push({ kind: 'excluded', step: 'excluded', owner: 'parent', issue: n, ...(group ? { group } : {}), reason: 'selection-review-gate' });
        continue;
      }
      step('review-state-gate', n, {
        group,
        ...(stateFile ? { instruction: `If this gate stops #${n}, run ${replan(`--stopped ${n}`)} — it halts the run — and execute the steps it prints.` } : {}),
      });
      if (!stopped.has(n)) { proceed.push(n); continue; }
      steps.push({ kind: 'gate-stop', step: 'gate-stop', owner: 'parent', issue: n, ...(group ? { group } : {}), reason: 'review-state-gate' });
      return { proceed, halted: n };
    }
    return { proceed, halted: null };
  };

  const step = (id, issue, extra = {}) => steps.push({
    kind: 'step', step: id, owner: MEMBER_STEPS.includes(id) && extra.inGroup ? 'member' : 'parent',
    issue, ...(extra.group ? { group: extra.group } : {}),
    // Which suites Step 3 may run (#3132): inside a worktree only parallel
    // suites, the exclusive ones deferred to the parent; the tail runs in
    // the root as sequential /work and defers nothing.
    ...(id === '3' ? { suiteScope: extra.inGroup ? 'worktree-parallel' : 'root' } : {}),
    ...(extra.instruction ? { instruction: extra.instruction } : {}),
    ...(extra.onFailure ? { onFailure: extra.onFailure } : {}),
    ...(extra.template ? { template: extra.template, params: extra.params } : {}),
  });
  // A member's post-work steps, split at the sweep (#3262): `part` 'pre' is
  // 4–4c (4d/4e commit, so they must precede the group's post-merge pass and
  // its 4f — #3284), 'post' is Step 5 onward; no part emits both, for the tail.
  const SWEEP_AT = POST_WORK.indexOf('4f');
  const finish = (n, group, part) => {
    // Inside a group Step 4f is the GROUP's, run once on the tracker after
    // reconciliation (#3139); a tail member keeps its own, as sequential /work.
    // Under --nonstop neither exists: one run-level sweep follows the last
    // member (#3202).
    const ids = part === 'pre' ? POST_WORK.slice(0, SWEEP_AT) : part === 'post' ? POST_WORK.slice(SWEEP_AT) : POST_WORK;
    for (const id of ids) {
      if (id === '4f' && (group || nonstop)) continue;
      // #3846: a tail member's own sweep — no STOP follows it now, so a
      // failure is a hard stop, as the group sweep's is.
      step(id, n, { group, ...(id === '4f' ? { onFailure: `A failing sweep halts the run: #${n} does not move to in_review and no later member starts. Report each failing suite and resume with ${resumeCommand({ epic: '<root>', selection: resumeSelection, flags: '--concurrent' })} once a Refs #${n} fix commit makes the sweep pass.` } : {}) });
    }
    if (part === 'pre') return;
    swept.push(n);
    steps.push({
      kind: 'report', step: 'report', owner: 'parent', issue: n, ...(group ? { group } : {}),
      text: `Sub-issue #${n}: ${titleOf(members, n)} → In Review (${swept.length}/${total} processed)`,
    });
  };

  // Finished before any group (#3264): no spawn, no gate, no merge-back —
  // their commits are on the tracker; only their remaining steps run.
  // No STOP after each one (#3846): the run STOPs once, after its report.
  // An excluded member is skipped, as `total` skips it (#3861).
  for (const n of live(finishOnly)) {
    steps.push(resumeFinish(n));
    finish(n);
  }

  for (let i = 0; i < groups.length; i++) {
    const planned = groups[i];
    const group = i + 1;
    steps.push({
      kind: 'group-start', owner: 'parent', group, members: [...planned],
      instruction: `Record the tracker tip before group ${group}: \`git rev-parse HEAD\` on the tracker branch. Every member's Tier 1 range (<tip>..<its wt/* branch>) and the post-merge pass's --base start there. After compaction it is the first parent of the group's first merge-back merge.`,
    });
    const laterGroups = live(groups.slice(i + 1).flat());
    const liveTail = live(tail);
    // #3861: every earlier group merged and reached in_review before this one
    // started (a halt returns), so a halt here names them as merged.
    const mergedBefore = live(groups.slice(0, i).flat());
    // A member the Review-State Gate stops halts the run (#3846): nothing
    // after it starts — the rest of its group, later groups, the tail.
    const gate = reviewGate(planned, group);
    if (gate.halted !== null) {
      // #3964: a member the gate let through whose worktree creation failed
      // is named on its own Failed member line and carried as notStarted, as
      // the creation halt does — never also listed as never started.
      const failedBefore = gate.proceed.filter((n) => failedCreation.has(n));
      const neverStarted = [...live(planned).filter((n) => n !== gate.halted && !failedBefore.includes(n)), ...laterGroups];
      return halt(
        { issue: gate.halted, group, reason: 'review-state-gate', ...(failedBefore.length ? { notStarted: failedBefore } : {}), neverStarted, tailNotStarted: liveTail },
        {
          reason: `#${gate.halted} stopped by the review-state-gate; never started: ${list(neverStarted)}`, failed: { issue: gate.halted, worktreePath: null, branch: null, files: [] },
          moreFailed: failedBefore.map((n) => ({ issue: n, worktreePath: failedCreation.get(n).path || null })),
          merged: mergedBefore, unmerged: [], tailNotStarted: liveTail, worktreesKept: [],
        },
      );
    }
    // A member whose worktree could not be created is NOT STARTED (#3140):
    // reported with the half-made path, no Pre-Work gate, no event 1, no
    // spawn. The run halts here on both schedules (#3846) and names the
    // tail that never started — the run's last step.
    const groupMembers = gate.proceed.filter((n) => {
      if (!failedCreation.has(n)) return true;
      const f = failedCreation.get(n);
      steps.push({ kind: 'not-started', step: 'not-started', owner: 'parent', issue: n, group, path: f.path || null, error: f.error || null });
      return false;
    });
    const failedHere = gate.proceed.filter((n) => failedCreation.has(n));
    if (failedHere.length > 0) {
      return halt(
        { group, reason: 'worktree-creation-failed', notStarted: failedHere, neverStarted: laterGroups, tailNotStarted: liveTail },
        {
          reason: `worktree creation failed for ${list(failedHere)}`,
          failed: { issue: failedHere[0], worktreePath: failedCreation.get(failedHere[0]).path || null, branch: null, files: [] },
          // #3938: every failed member is named, not only the first.
          moreFailed: failedHere.slice(1).map((n) => ({ issue: n, worktreePath: failedCreation.get(n).path || null })),
          // #3938: the group's created sibling worktrees — and any member
          // already running in one — are kept, in the placeholder form the
          // other steps use, so the Resume line's "kept worktree" names them.
          merged: mergedBefore, unmerged: [...groupMembers, ...laterGroups], tailNotStarted: liveTail,
          worktreesKept: groupMembers.map((n) => ({ issue: n, worktreePath: `<#${n}'s worktree path>`, branch: `<#${n}'s wt/* branch>` })),
        },
      );
    }
    for (const n of groupMembers) for (const id of PRE_WORK.slice(1)) step(id, n, { group });
    groupMembers.forEach((n, j) => {
      steps.push({
        kind: 'spawn', step: 'spawn', owner: 'parent', issue: n, group, slot: j + 1,
        request: stripFallback(buildSpawnRequest({ issue: n, title: titleOf(members, n), acceptanceCriteria: acsOf(members, n), tddChecklist, root, briefContext, verificationMode, ...briefDataOf(members, n), ...(root && !inlineBriefs ? { briefPath: briefPathOf(root, n) } : {}) })),
        ...(stateFile ? { onFailure: `If #${n}'s worktree cannot be created, run ${replan(`--not-started ${n}[=<half-made worktree path>]`)} and continue from #${n}'s not-started step in the steps it prints.` } : {}),
        ...(ledgerFile ? { onSpawned: spawnRecord(ledgerFile, n) } : {}),
        onReturn: 'member-result',
      });
      step('3', n, { group, inGroup: true });
    });
    // Merge-Back Review Gate (#3130, merge-back-gate.js), per member before
    // the group merges. The reviewer takes the slot its implementer freed —
    // a group is at most --agents members, so at most --agents agents of any
    // kind run at once.
    // Every gate step names its merge-back-gate.js subcommand (#3158); the
    // per-member files are .tmp-gate-<n>-* so the steps hand results on and
    // the startup sweep reclaims them.
    // The per-member text is a run-level template (#3280): each step carries
    // its template id and params, rendered by instructionOf().
    groupMembers.forEach((n, j) => {
      step('gate-tier1', n, { group, template: 'gate-tier1', params: { n, tip: `<tip recorded at group ${group} start>` } });
      step('gate-tier2', n, { group, template: 'gate-tier2', params: { n } });
      steps.push(noReview
        ? { kind: 'review-skip', step: 'gate-tier3', owner: 'parent', issue: n, group, reason: 'no-review' }
        : {
          kind: 'review-spawn', step: 'gate-tier3', owner: 'parent', issue: n, group, slot: j + 1,
          template: 'gate-tier3', params: { n, tip: `<tip recorded at group ${group} start>`, slot: j + 1 },
        });
      // The outcome (#3141): merge with a findings comment, or exactly one
      // fix cycle back to the same implementer, or a halt.
      steps.push({
        kind: 'gate-outcome', step: 'gate-outcome', owner: 'parent', issue: n, group,
        template: 'gate-outcome',
        params: { n, slot: j + 1, siblings: groupMembers.filter((m) => m !== n).map((m) => ` --sibling ${m}`).join(''), ...ledgerParam(ledgerFile), unswept: unsweptFlags(), ...selectionParam(selectionFlags) },
      });
    });
    steps.push({
      kind: 'merge-back', step: 'merge-back', owner: 'parent', group, order: [...groupMembers],
      instruction: `On the tracker branch, run \`${GATE_CLI} merge-back --tracker <tracker branch> ${groupMembers.map((n) => `--member ${n}:<#${n}'s wt/* branch>:<#${n}'s worktree path>`).join(' ')}${holdTier1(groupMembers)}${unsweptFlags()}${selectionFlags}\` — members merge --no-ff in that order (${groupMembers.map((n) => `#${n}`).join(', ')}), each onto the current tip. ${RECLAIM_NOTE} Exit 1 → print report: a residual conflict, or members sharing a path outside their declared scope (check undeclared-overlap, before any merge — #3272), halts the run, nothing later merges, every worktree is kept.`,
    });
    steps.push({
      kind: 'teardown', step: 'teardown', owner: 'parent', group, members: [...groupMembers],
      instruction: teardownReport(`group ${group}`),
    });
    // Exclusive suites and Step 4f run on the tracker branch only once no
    // worktree of the group exists (#3132): worktrees sit under the project
    // root, so a run from the root would collect their files. The framework
    // names no runner flag itself: a suite declaring worktreeExclude carries
    // its own (#4089); for the rest, sequencing is the mechanism. A directory
    // still present is reported, never fatal.
    steps.push({
      kind: 'leftover-check', step: 'leftover-check', owner: 'parent', group,
      instruction: 'Run leftoverWorktrees({root}) (test-runner.js). Report each .tmp-wt-* path as reported (excluded, or possibly collected: declare worktreeExclude) and continue; under --nonstop repeat the report in the final summary.',
    });
    // Reconciliation (#3139): after merge-back the parent regenerates the
    // declared derived artifacts over the group's changed paths, invokes
    // every generator the runner had to defer to the session, and only then
    // runs Step 4f — once, on the tracker, never per worktree. The audits
    // that follow read a concurrent run as they read a sequential one
    // because this is where the group becomes one tree again.
    steps.push({
      kind: 'reconcile', step: 'reconcile', owner: 'parent', group, members: [...groupMembers],
      instruction: `Run runRegeneration({cwd, changedPaths}) (regeneration-runner.js) with changedPaths = the union of every member's changed files; a failed generator or verification halts under the --nonstop contract${nonstop && swept.length ? `, and the halt report lists Not swept: ${list(swept)} (the end-of-run Step 4f never ran for them) — run the declared verification set over their changes before /done` : ''}. Carry its changedPaths into the deferred-suites union and the post-merge review range.`,
    });
    steps.push({
      kind: 'deferred-skills', step: 'deferred-skills', owner: 'parent', group,
      instruction: `For every deferred-to-session entry the runner returned (deferredSkillInvocations in regeneration-runner.js), invoke that generator through the Skill tool in the parent before the group continues — a script cannot run a Skill-invoked generator.${minimizeNote(commandSourcesOf(members, groupMembers))} Then run regenerateAfterSkills({cwd, changedPaths}) over the paths they rewrote (#3272): it rebuilds what reads them, e.g. the extension registry, without deferring the skill again. Carry both sets of paths forward.`,
    });
    steps.push(...minimizeSourceSteps(commandSourcesOf(members, groupMembers), { group }));
    steps.push(regeneratedCommit({ group }, stateFile));
    // After reconciliation (#3272): the exclusive suites test the reconciled
    // tree, not one side's copy of a derived artifact.
    steps.push({
      kind: 'deferred-suites', step: 'deferred-suites', owner: 'parent', group, serial: true,
      members: [...groupMembers], scope: 'group-union', deferredReasons: ['exclusive', 'cannot-narrow'],
      instruction: 'Run deferredInvocations({suites, changedFiles, cannotNarrow}) (test-runner.js) with changedFiles = the union of every member\'s changed files plus the regenerated paths from the reconcile and deferred-skills steps, and cannotNarrow = every suiteId a member\'s Tier 1 deferredSuites lists with reason cannot-narrow (#3159 — this step is the only place those run). Run each returned run once, serially, on the tracker branch: the exclusive suites, then the cannot-narrow ones. Name manualOnly, invalid, unmatchedExclusive, unmatchedCannotNarrow and every warning.',
    });
    // Every member's 4–4c first (#3262, #3284): their 4d/4e commits land on
    // the tracker before the post-merge pass, so the pass reviews them and the
    // group 4f (default mode) sweeps them. Step 5 onward follows both.
    for (const n of groupMembers) finish(n, group, 'pre');
    // Post-merge pass (#3141): Tiers 1–2 once more, in the parent, over the
    // members' diffs ∪ the runner's regenerated paths ∪ the members' 4d/4e
    // commits — a regenerated file no member's diff named is reviewed here —
    // before the group is reported.
    // #3774: a run-level template, as the per-member gate steps are (#3280) —
    // the suite-reuse flags would otherwise repeat once per group.
    steps.push({
      kind: 'post-merge-pass', step: 'post-merge-pass', owner: 'parent', group, members: [...groupMembers],
      template: 'post-merge-pass',
      params: {
        group,
        state: stateFile ? ` --state ${stateFile}` : '',
        members: groupMembers.map((n) => `--member ${n}`).join(' '),
        unswept: unsweptFlags(),
        ...selectionParam(selectionFlags),
        // #4094: the ledger names a kept worktree's member for group-tier1.
        ...ledgerParam(ledgerFile),
      },
    });
    if (!nonstop) {
      steps.push({
        kind: 'step', step: '4f', owner: 'parent', group, cwd: 'tracker', members: [...groupMembers],
        // #3846: the next group starts right after this one, so a failing
        // group sweep is a hard stop rather than something a STOP surfaces.
        onFailure: `A failing sweep halts the run: no member of group ${group} moves to in_review, ${laterGroups.length ? `later groups (${list(laterGroups)})` : 'no later group'} and the tail (${list(liveTail)}) never start. Report each failing suite, keep every worktree, and resume with ${resumeCommand({ epic: '<root>', selection: resumeSelection, flags: '--concurrent' })} once a Refs #N fix commit makes the sweep pass.`,
      });
    }
    for (const n of groupMembers) finish(n, group, 'post');
    // #3360: every sibling outcome ran before the group's merge-back, so each
    // member's five scratch files go once the group is reported. Default mode
    // only: under --nonstop the preamble runs groups on the rolling schedule
    // (nextSteps), which emits its own cleanup. No STOP follows (#3846): the
    // next group's steps come straight after.
    if (!nonstop) {
      for (const n of groupMembers) steps.push(memberClear(n, { ledgerFile, where: { group } }));
    }
  }

  // The sequential tail: standard /work per member, with no STOP between
  // members (#3846); a gate stop halts the run as it does inside a group.
  const tailGate = reviewGate(tail);
  for (const n of tailGate.proceed) {
    for (const id of PRE_WORK.slice(1)) step(id, n);
    step('3', n);
    finish(n);
  }
  if (tailGate.halted !== null) {
    const rest = live(tail).slice(live(tail).indexOf(tailGate.halted) + 1);
    return halt(
      { issue: tailGate.halted, reason: 'review-state-gate', neverStarted: [], tailNotStarted: rest },
      { reason: `#${tailGate.halted} stopped by the review-state-gate; never started: ${list(rest)}`, failed: { issue: tailGate.halted, worktreePath: null, branch: null, files: [] }, merged: live(groups.flat()), unmerged: [], tailNotStarted: rest, worktreesKept: [] },
    );
  }

  // Default mode (#3846): one report naming every group, each member's
  // status and the tail, then the run's only STOP. Reaching it means no hard
  // stop fired, so every member not excluded is In Review.
  if (!nonstop && groups.length + tail.length + finishOnly.length > 0) {
    steps.push({
      kind: 'summary', step: '6', owner: 'parent', schedule: 'groups',
      groups: groups.map((g) => [...g]), tail: [...tail], excluded: [...dropped], processed: swept.length, total,
      repeats: groups.length > 0 ? ['leftover-worktrees'] : [],
      text: runReport({ groups, tail, finishOnly, excluded: [...dropped], members, processed: swept.length, total }),
    });
    steps.push({ kind: 'stop', step: '6', owner: 'parent', scope: 'run' });
  }

  // --nonstop: the run's only full sweep, over every processed member's
  // changed files, after the last member and before the summary (#3202). A
  // failure halts the run with every processed member left in_review.
  // #4035: a failure there is fixed, bounded, before anything halts.
  if (nonstop && swept.length > 0) {
    const slots = groups.length > 0 ? (plan.maxAgents || DEFAULT_FIX_SLOTS) : null;
    steps.push({
      kind: 'step', step: '4f', owner: 'parent', scope: 'run', cwd: 'tracker', members: [...swept],
      failureClass: 'fix', ...(slots ? { fixSlots: slots } : {}), onFailure: sweepFixOnFailure({ slots }),
    });
  }
  if (nonstop && total > 0) {
    steps.push({ kind: 'summary', step: '6', owner: 'parent', processed: swept.length, repeats: groups.length > 0 ? ['leftover-worktrees'] : [], fixes: FIX_LIST });
  }
  return { steps, total, templates: runTemplates(), specialistNotice };
}

/**
 * The --nonstop rolling schedule (#3274): which steps run next, given what
 * has happened so far. Fixed groups wait for their slowest member and the
 * whole gate tail before the next group starts; here a member starts as soon
 * as a slot frees and every member it depends on has merged back.
 *
 * The parent calls this after each recorded event and executes what it
 * returns. Run state (the parent records `merged` and `passed`; the rest is
 * carried over from the previous call's `state`):
 *   layers, dependsOn  — the plan's layer queues and in-plan dependencies;
 *   maxAgents          — slots; a member holds its slot from spawn until its
 *                        merge-back (its reviewer and fix cycle reuse it);
 *   started, slotOf    — members whose start sequence was emitted, and slots;
 *   merged             — members whose merge-back the parent recorded;
 *   batched, batches   — merged members already handed a post-merge batch;
 *   passed             — members whose batch the parent finished (in_review);
 *   stopped, notStarted — started members the Review-State Gate stopped, or
 *                        whose worktree could not be created ({issue, path,
 *                        error}); either halts the run (#3269);
 *   stateFile          — where the CLI keeps this state; named in the stop
 *                        and failed-creation instructions;
 *   ended              — the end-of-run steps (or a halt) were emitted;
 *   owedTier1          — an earlier run's tier1 cleanup the preamble issued
 *                        as this run's first steps (#4076); dropped here, as
 *                        the parent's next call comes after those steps ran.
 * A batch is every merged member not yet batched: teardown, reconcile and
 * the post-merge pass over that batch's own range, then each member's Steps
 * 4–5. The exclusive and cannot-narrow suites wait for the run's end, after
 * the last teardown, because a running member's worktree always exists
 * mid-run (#3132). Pure: the input is never mutated.
 *
 * @returns {{start: number[], batch: {id: number, members: number[]}|null,
 *   steps: object[], done: boolean, state: object}}
 */
function nextSteps(input = {}) {
  // eslint-disable-next-line no-unused-vars
  const { owedTier1: _cleared, ...runState } = input;
  const {
    layers = [], dependsOn = {}, maxAgents = DEFAULT_FIX_SLOTS, members = {}, tddChecklist = null, root = null, noReview = false,
    merged = [], passed: recordedPassed = [],
  } = runState;
  let passed = recordedPassed;
  const started = [...(runState.started || [])];
  const batched = [...(runState.batched || [])];
  const slotOf = { ...(runState.slotOf || {}) };
  let batches = runState.batches || 0;
  // #3846: members a selection's review gate excluded before the first start
  // are never started, never counted, and never block a dependent — as under
  // the groups schedule, where `replan --excluded` drops them the same way.
  const excludedSet = new Set(Array.isArray(runState.excluded) ? runState.excluded : []);
  const order = layers.flat().filter((n) => !excludedSet.has(n));
  // #3301: finishOnly members are part of the run and count as passed once
  // finished, so T counts them too — buildRun's total already does.
  // #3937: an excluded one is neither finished nor counted, as in buildRun.
  const finishOnlyAll = (Array.isArray(runState.finishOnly) ? runState.finishOnly : []).filter((n) => !excludedSet.has(n));
  // #3888: the tail is counted from the first report, as buildRun's total
  // counts it — one denominator for every report and halt in the run.
  const tail = (Array.isArray(runState.tail) ? runState.tail : []).filter((n) => !excludedSet.has(n));
  // #4272: a member carried as passed from before a rebuild (`carried`) is
  // in neither, yet counts in every report's processed — so it counts here too.
  const total = new Set([...order, ...finishOnlyAll, ...tail, ...passed]).size;
  const mergedSet = new Set(merged);
  const steps = [];
  const unswept = passed.length ? ` ${passed.map((n) => `--unswept ${n}`).join(' ')}` : '';
  // #4100: a selection run resumes with --issues over its members, never an excluded one.
  const resumeSelection = Array.isArray(runState.selection) ? runState.selection.filter((n) => !excludedSet.has(n)) : [];
  const selectionFlags = selectionFlag(resumeSelection);

  if (runState.ended) return { start: [], batch: null, steps, done: true, state: { ...runState } };

  // #4216: the command that records a member as passed — one wording for the
  // inline report, every batch report and a stalled run's unpassed step.
  const report = (flag) => `\`${ORCH_CLI} next-steps --state ${runState.stateFile} ${flag}\``;
  const passedCommand = (n) => (runState.stateFile ? report(`--passed ${n}`) : `next-steps --passed ${n}`);
  const recordPassed = (n) => `Once this report is printed, run ${passedCommand(n)} and execute what it prints.`;

  // A started member the Review-State Gate stopped, or whose worktree could
  // not be created (#3269), halts the run under the --nonstop contract: none
  // of its later steps runs, nothing new starts, every worktree is kept.
  const stoppedSet = new Set(runState.stopped || []);
  const failedCreation = new Map((runState.notStarted || []).map((f) => [f.issue, f]));
  const halting = started.find((n) => !mergedSet.has(n) && (stoppedSet.has(n) || failedCreation.has(n)));
  if (halting !== undefined) {
    const failed = failedCreation.get(halting);
    const neverStarted = order.filter((n) => !started.includes(n));
    // #3938: every started member whose creation failed is named, and every
    // started, unmerged member that has a worktree (its creation did not fail
    // and the Review-State Gate did not stop it before the spawn) is kept —
    // in the placeholder form the other steps use.
    const unmergedStarted = started.filter((n) => !mergedSet.has(n));
    // #3964: a review-state-gate halt names the failed creations after the
    // halting member, so each gets its own Failed member line too.
    const failedCreations = unmergedStarted.filter((n) => failedCreation.has(n));
    const failedAll = failed ? failedCreations : [halting, ...failedCreations];
    const kept = unmergedStarted.filter((n) => !failedCreation.has(n) && !stoppedSet.has(n));
    // #3964: a creation halt also names the started members the gate stopped.
    const gateStopped = unmergedStarted.filter((n) => stoppedSet.has(n));
    const cause = failed
      ? `worktree creation failed for ${list(failedAll)}${gateStopped.length ? `; ${list(gateStopped)} stopped by the review-state-gate` : ''}`
      : `#${halting} stopped by the review-state-gate`;
    // #3861: a tail member the selection review gate excluded never starts
    // and is never reported as not started — as at the run's end.
    const tailNotStarted = tail;
    steps.push({
      kind: 'halt', step: 'halt', owner: 'parent', failureClass: 'halt', issue: halting, reason: failed ? 'worktree-creation-failed' : 'review-state-gate',
      neverStarted, tailNotStarted: [...tailNotStarted], unswept: [...passed],
      report: haltReport({
        reason: `${cause}; never started: ${list(neverStarted)}`, processed: passed.length, total, unswept: passed, selection: resumeSelection,
        failed: { issue: halting, worktreePath: (failed && failed.path) || null, branch: null, files: [] },
        moreFailed: failedAll.slice(1).map((n) => ({ issue: n, worktreePath: failedCreation.get(n).path || null })),
        merged: [...merged], unmerged: started.filter((n) => !mergedSet.has(n) && n !== halting),
        tailNotStarted,
        worktreesKept: kept.map((n) => ({ issue: n, worktreePath: `<#${n}'s worktree path>`, branch: `<#${n}'s wt/* branch>` })),
      }),
    });
    return { start: [], batch: null, steps, done: true, state: { ...runState, ended: true, halted: true } };
  }

  // #3264: a resumed run's already-merged members are finished first, once —
  // never started, never spawned — and count as passed from then on.
  const finishing = !runState.resumeFinished ? finishOnlyAll : [];
  for (const n of finishing) {
    steps.push(resumeFinish(n));
    for (const sid of POST_WORK) if (sid !== '4f') steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n });
    steps.push({ kind: 'report', step: 'report', owner: 'parent', issue: n, text: `Sub-issue #${n}: ${titleOf(members, n)} → In Review (finished on resume)` });
  }
  if (finishing.length) passed = [...passed, ...finishing];

  // #3360: a merged member's tier1 file held for the members running beside
  // it is removed once they have all merged — each ran its outcome first.
  const ledgerFile = runState.ledgerFile || null;
  const pendingTier1 = { ...(runState.pendingTier1 || {}) };
  for (const [k, holders] of Object.entries(pendingTier1)) {
    // #4068: a holder the selection review gate excluded never runs its
    // outcome in this run, so it no longer holds the file.
    if (!holders.every((m) => mergedSet.has(m) || passed.includes(m) || excludedSet.has(m))) continue;
    steps.push(memberClear(Number(k), { mode: 'tier1-only', ledgerFile }));
    delete pendingTier1[k];
  }

  // A batch: every merged member not yet handed one, in merge order.
  let batch = null;
  const fresh = merged.filter((n) => !batched.includes(n));
  if (fresh.length > 0) {
    batches += 1;
    batch = { id: batches, members: fresh };
    batched.push(...fresh);
    for (const n of fresh) delete slotOf[n];
    const id = batches;
    // Members an earlier batch already passed: inside this range, never this batch's to attribute.
    const priorFlags = (runState.batched || []).map((n) => ` --prior ${n}`).join('');
    steps.push({
      kind: 'teardown', step: 'teardown', owner: 'parent', batch: id, members: [...fresh],
      instruction: teardownReport(`batch ${id}`),
    });
    steps.push({
      kind: 'leftover-check', step: 'leftover-check', owner: 'parent', batch: id,
      instruction: 'Run leftoverWorktrees({root}) (test-runner.js). Report each .tmp-wt-* path as reported (excluded, or possibly collected: declare worktreeExclude) and continue — under the rolling schedule the running members\' worktrees are expected here; repeat the report in the final summary.',
    });
    steps.push({
      kind: 'reconcile', step: 'reconcile', owner: 'parent', batch: id, members: [...fresh],
      instruction: `Run runRegeneration({cwd, changedPaths}) (regeneration-runner.js) with changedPaths = the union of batch ${id}'s members' changed files; a failed generator or verification halts under the --nonstop contract${passed.length ? `, and the halt report lists Not swept: ${list(passed)} (the end-of-run Step 4f never ran for them) — run the declared verification set over their changes before /done` : ''}. Carry its changedPaths into the post-merge review range and the end-of-run deferred suites.`,
    });
    steps.push({
      kind: 'deferred-skills', step: 'deferred-skills', owner: 'parent', batch: id,
      instruction: `For every deferred-to-session entry the runner returned (deferredSkillInvocations in regeneration-runner.js), invoke that generator through the Skill tool in the parent before the batch continues — a script cannot run a Skill-invoked generator.${minimizeNote(commandSourcesOf(members, fresh, runState.touched || {}))} Then run regenerateAfterSkills({cwd, changedPaths}) over the paths they rewrote (#3272): it rebuilds what reads them, e.g. the extension registry, without deferring the skill again. Carry both sets of paths forward.`,
    });
    steps.push(...minimizeSourceSteps(commandSourcesOf(members, fresh, runState.touched || {}), { batch: id }));
    steps.push(regeneratedCommit({ batch: id }, runState.stateFile || null));
    // #3284: each member's 4–4c before the pass, so its 4d/4e commits are in
    // the range the pass reviews; Step 5 onward and the report follow it.
    const PRE = POST_WORK.slice(0, POST_WORK.indexOf('4f'));
    const POST = POST_WORK.slice(POST_WORK.indexOf('4f') + 1);
    for (const n of fresh) for (const sid of PRE) steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n, batch: id });
    steps.push({
      kind: 'post-merge-pass', step: 'post-merge-pass', owner: 'parent', batch: id, members: [...fresh],
      instruction: `Run \`${GATE_CLI} batch-range ${fresh.map((n) => `--member ${n}`).join(' ')} --head <batch ${id}'s last commit: its last merge-back, or the regenerated-commit commit after it>\` with \`--base-of <N>=<tip>\` for every member started so far, in the order the tips were recorded; its base is the earliest worktree-creation tip among ${list(fresh)}. Then run \`${GATE_CLI} group-tier1${runState.stateFile ? ` --state ${runState.stateFile}` : ''} --base <earliest worktree-creation tip among ${list(fresh)}> --head <batch ${id}'s last commit> ${fresh.map((n) => `--member ${n}`).join(' ')} --group ${id}${priorFlags}${unswept}${selectionFlags} --epic <root>${runState.ledgerFile ? ` --ledger ${runState.ledgerFile}` : ''} [--own <the regenerated-commit sha> --regenerated <path> for each path it committed: the reconcile, deferred-skills and regenerateAfterSkills paths] [--own <sha>=<N> per 4d/4e commit] --defer-suites\` — Tiers 1–2 over this batch's own range: a later commit is outside it, and an earlier batch's members (--prior) are skipped, never failed. Then read every path in postMergeSet({memberDiffs, regenerated}) yourself (Tier 2). outcome.action halt, or a failed read, halts on the second-review-fail terms; add --kept-worktree <path> for each worktree the teardown step kept, so the report names only those. ${WORKTREE_REPORT_NOTE} ${DEFER_SUITES_NOTE}`,
    });
    fresh.forEach((n, i) => {
      for (const sid of POST) steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n, batch: id });
      steps.push({
        kind: 'report', step: 'report', owner: 'parent', issue: n, batch: id,
        text: `Sub-issue #${n}: ${titleOf(members, n)} → In Review (${passed.length + i + 1}/${total} processed)`,
        instruction: recordPassed(n),
      });
    });
    // #3360: after the reports, each member's scratch files. A member still
    // running may name one of these as --sibling, so its tier1 file waits.
    const stillRunning = started.filter((m) => !mergedSet.has(m) && !passed.includes(m));
    for (const n of fresh) {
      if (stillRunning.length) pendingTier1[n] = [...stillRunning];
      steps.push(memberClear(n, { mode: stillRunning.length ? 'keep-tier1' : 'all', ledgerFile, holders: stillRunning, where: { batch: id } }));
    }
  }

  // Start members while a slot is free and their dependencies are done: merged
  // back, or — for a member worked inline (#3342) — passed.
  const passedSet = new Set(passed);
  const doneDep = (d) => mergedSet.has(d) || passedSet.has(d) || excludedSet.has(d);
  const running = started.filter((n) => !mergedSet.has(n) && !passedSet.has(n));
  const runnable = order.filter((n) => !started.includes(n) && (dependsOn[n] || []).every(doneDep));
  const start = [];
  const used = new Set(running.map((n) => slotOf[n]));
  // #4117: a member spawned now branches from the current tip; while an
  // earlier batch's regenerated-commit is unrecorded, that tip may lack it.
  // The batch this call issues comes first in `steps`, so only earlier ones hold.
  const wouldStart = running.length < maxAgents && order.some((n) => !started.includes(n) && (dependsOn[n] || []).every(doneDep));
  const unregenerated = wouldStart ? unrecordedBatches(runState) : [];
  if (unregenerated.length) {
    steps.push({
      kind: 'regenerated-wait', step: 'regenerated-wait', owner: 'parent', batches: unregenerated,
      instruction: `No member starts while batch ${unregenerated.join(', ')}'s regenerated-commit is unrecorded: its spawn would branch from a tip without it. Record each — ${unregenerated.map((b) => `\`${ORCH_CLI} record-regenerated --state ${runState.stateFile} --batch ${b}\` with --path per committed path, or --none when it rewrote nothing`).join('; ')} — then run \`${ORCH_CLI} next-steps --state ${runState.stateFile}\` and execute what it prints.`,
    });
  }
  for (const n of order) {
    if (unregenerated.length) break;
    if (running.length + start.length >= maxAgents) break;
    if (started.includes(n)) continue;
    if (!(dependsOn[n] || []).every(doneDep)) continue;
    let slot = 1;
    while (used.has(slot)) slot += 1;
    used.add(slot);
    slotOf[n] = slot;
    start.push(n);
  }
  // #3342: a member runnable alone, with nothing running, buys no parallelism
  // from a worktree — it is worked inline in the tracker checkout instead, and
  // recorded passed (never merged) once its report is printed.
  const inline = [...(runState.inline || [])];
  const lone = start.length === 1 && running.length === 0 && runnable.length === 1;
  for (const n of start) {
    started.push(n);
    const slot = slotOf[n];
    const tip = `<tip recorded when #${n}'s worktree was created>`;
    for (const sid of PRE_WORK) {
      steps.push({
        kind: 'step', step: sid, owner: 'parent', issue: n,
        ...(sid === 'review-state-gate' && runState.stateFile ? { instruction: `If this gate stops #${n}, run ${report(`--stopped ${n}`)} — it halts the run — and execute the steps it prints.` } : {}),
      });
    }
    if (lone) {
      inline.push(n);
      delete slotOf[n];
      steps.push({
        kind: 'inline', step: 'inline', owner: 'parent', issue: n,
        instruction: `#${n} is the only runnable member and none is running: work it inline in the tracker checkout as standard /work Steps 3–5 — no worktree, no member agent, no merge-back, and so no Merge-Back Review Gate; the Sub-Agent Review Gate is N/A on this direct-work path. Every other gate applies unchanged.`,
      });
      steps.push({ kind: 'step', step: '3', owner: 'parent', issue: n, suiteScope: 'root' });
      for (const sid of POST_WORK) if (sid !== '4f') steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n });
      // #3360: no gate files, but the preamble wrote its brief. Before the
      // report, whose instruction moves the run on.
      steps.push(memberClear(n, { ledgerFile }));
      steps.push({
        kind: 'report', step: 'report', owner: 'parent', issue: n,
        text: `Sub-issue #${n}: ${titleOf(members, n)} → In Review (${passed.length + 1}/${total} processed)`,
        instruction: recordPassed(n),
      });
      continue;
    }
    steps.push({
      kind: 'spawn', step: 'spawn', owner: 'parent', issue: n, slot,
      request: stripFallback(buildSpawnRequest({ issue: n, title: titleOf(members, n), acceptanceCriteria: acsOf(members, n), tddChecklist, root, briefContext: runState.briefContext || null, verificationMode: runState.verificationMode || null, ...briefDataOf(members, n), ...(root && !runState.inlineBriefs ? { briefPath: briefPathOf(root, n) } : {}) })),
      ...(runState.ledgerFile ? { onSpawned: spawnRecord(runState.ledgerFile, n) } : {}),
      onReturn: 'member-result',
      ...(runState.stateFile ? { onFailure: `If #${n}'s worktree cannot be created, run ${report(`--not-started ${n}[=<half-made worktree path>]`)} — it halts the run — and execute the steps it prints.` } : {}),
    });
    steps.push({ kind: 'step', step: '3', owner: 'member', issue: n, suiteScope: 'worktree-parallel' });
    steps.push({ kind: 'step', step: 'gate-tier1', owner: 'parent', issue: n, template: 'gate-tier1', params: { n, tip } });
    steps.push({ kind: 'step', step: 'gate-tier2', owner: 'parent', issue: n, template: 'gate-tier2', params: { n } });
    steps.push(noReview
      ? { kind: 'review-skip', step: 'gate-tier3', owner: 'parent', issue: n, reason: 'no-review' }
      : { kind: 'review-spawn', step: 'gate-tier3', owner: 'parent', issue: n, slot, template: 'gate-tier3', params: { n, tip, slot } });
    steps.push({
      kind: 'gate-outcome', step: 'gate-outcome', owner: 'parent', issue: n, template: 'gate-outcome',
      params: { n, slot, siblings: ' --sibling <each other member running when the snapshot was taken>', ...ledgerParam(runState.ledgerFile), unswept, ...selectionParam(selectionFlags) },
    });
    steps.push({
      kind: 'merge-back', step: 'merge-back', owner: 'parent', issue: n, order: [n],
      instruction: `When #${n}'s outcome is merge: on the tracker branch, run \`${GATE_CLI} merge-back --tracker <tracker branch> --member ${n}:<#${n}'s wt/* branch>:<#${n}'s worktree path>${holdTier1([n])}${unswept}${selectionFlags}\` onto the current tip. ${RECLAIM_NOTE} Exit 1 → print report: a residual conflict halts the run, nothing later merges, every worktree is kept. Otherwise record #${n} as merged — with \`--touched ${n}=<path>\` for each CommandsSrc/ path in its Tier 1 scope.touched (#3998) — and call nextSteps again — its slot is free.`,
    });
  }

  // The run ends once every member has passed its batch: the sequential tail,
  // worked in the root as standard /work, then the end-of-run steps.
  let ended = false;
  // #3888: a run that had members but nothing left to work once the excluded
  // ones were dropped is done too, as buildRun's is: it still prints its
  // summary and clears its run files. Only a run with no members never ends.
  const planned = layers.flat().length + (Array.isArray(runState.tail) ? runState.tail.length : 0) + (Array.isArray(runState.finishOnly) ? runState.finishOnly.length : 0);
  const done = planned > 0 && order.every((n) => passed.includes(n));
  if (done && !batch && start.length === 0) {
    ended = true;
    tail.forEach((n, i) => {
      for (const sid of PRE_WORK) steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n });
      steps.push({ kind: 'step', step: '3', owner: 'parent', issue: n, suiteScope: 'root' });
      for (const sid of POST_WORK) if (sid !== '4f') steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n });
      steps.push({
        kind: 'report', step: 'report', owner: 'parent', issue: n,
        text: `Sub-issue #${n}: ${titleOf(members, n)} → In Review (${passed.length + i + 1}/${total} processed)`,
      });
    });
    // Nothing was worked when every member was excluded: no suite to run.
    if (total > 0) {
      steps.push({
        kind: 'deferred-suites', step: 'deferred-suites', owner: 'parent', serial: true,
        members: [...order], scope: 'run-union', deferredReasons: ['exclusive', 'cannot-narrow'],
        instruction: 'Now that no member worktree exists, run deferredInvocations({suites, changedFiles, cannotNarrow}) (test-runner.js) with changedFiles = the union of every member\'s changed files plus every reconcile step\'s regenerated paths, and cannotNarrow = every suiteId a member\'s Tier 1 deferredSuites lists with reason cannot-narrow (#3159). Run each returned run once, serially, on the tracker branch: the exclusive suites, then the cannot-narrow ones. Name manualOnly, invalid, unmatchedExclusive, unmatchedCannotNarrow and every warning.',
      });
      const slots = maxAgents;
      steps.push({
        kind: 'step', step: '4f', owner: 'parent', scope: 'run', cwd: 'tracker', members: [...passed, ...tail],
        failureClass: 'fix', fixSlots: slots, onFailure: sweepFixOnFailure({ slots }),
      });
    }
    // #4272: members carried from before a rebuild of this state were gated
    // by an earlier invocation, so Step 6a's audit (6) is told which they are.
    const carried = (Array.isArray(runState.carried) ? runState.carried : []).filter((n) => passed.includes(n));
    steps.push({
      kind: 'summary', step: '6', owner: 'parent', processed: passed.length + tail.length, repeats: ['leftover-worktrees'], fixes: FIX_LIST,
      ...(carried.length ? { carried, instruction: `${list(carried)} ${carried.length === 1 ? 'was' : 'were'} processed before this run state was rebuilt: keep ${carried.length === 1 ? 'it' : 'them'} in Step 6a's --processed and add \`--carried ${carried.join(',')}\` to nonstop-audit.js, so audit (6) reads ${carried.length === 1 ? 'its' : 'their'} Review-State Gate decision from the earlier invocation.` } : {}),
    });
    const runFiles = [runState.stateFile, ledgerFile].filter(Boolean);
    if (runFiles.length) steps.push(runClear(runFiles));
  }

  // #4216: nothing left to run, yet merged members were never recorded as
  // passed — a run whose reports were printed without --passed stalls here,
  // so name each member and the command that records it instead of nothing.
  const unpassed = merged.filter((n) => !passedSet.has(n));
  if (!ended && steps.length === 0 && unpassed.length) {
    steps.push({
      kind: 'unpassed', step: 'unpassed', owner: 'parent', members: unpassed,
      instruction: `Nothing runs next: ${list(unpassed)} merged back but ${unpassed.length === 1 ? 'is' : 'are'} not recorded as passed. Once each one's report is printed, run ${unpassed.map(passedCommand).join(', then ')} and execute what it prints.`,
    });
  }

  // #3349: keep every set handed out, so an output the parent lost can be
  // printed again verbatim. A rebuild cannot reproduce it: the state holds no
  // per-batch membership or `passed` snapshot.
  const issued = { ...(runState.issued || {}) };
  if (batch) issued[`batch:${batch.id}`] = { batch, steps: steps.filter((s) => s.batch === batch.id) };
  for (const n of start) issued[`start:${n}`] = { start: [n], steps: steps.filter((s) => s.issue === n && s.batch === undefined) };

  return {
    start, batch, steps, done: ended,
    state: { ...runState, started, slotOf, batched, batches, passed, issued, inline, pendingTier1, ...(finishing.length ? { resumeFinished: true } : {}), ...(ended ? { ended: true } : {}) },
  };
}

const list = (nums) => (nums.length ? nums.map((n) => `#${n}`).join(', ') : 'none');

/**
 * The batches an earlier next-steps call issued whose regenerated-commit is
 * not yet recorded — neither a commit (`regeneratedCommits`) nor `--none`
 * (`regeneratedNone`) — ascending (#4117). Only a run with a state file can
 * record one, so without it nothing is pending.
 */
function unrecordedBatches(runState = {}) {
  if (!runState.stateFile) return [];
  const recorded = new Set([
    ...(runState.regeneratedCommits || []).map((e) => e.batch),
    ...(runState.regeneratedNone || []).map((e) => e.batch),
  ].filter(Number.isInteger));
  const out = [];
  for (let b = 1; b <= (runState.batches || 0); b++) if (!recorded.has(b)) out.push(b);
  return out;
}

/**
 * The teardown step (#3799): a report of what merge-back already did, never
 * an instruction to compose teardown commands. `merge-back` reclaims each
 * merged member itself (merge-back-gate.js reclaimMerged — the re-check,
 * worktree-teardown.js, the branch deletion and the member's scratch), and a
 * halted merge-back reclaims nothing, so its worktrees stay for KEPT_WORKTREE.
 * @param {string} label  'group N' or 'batch N'
 */
function teardownReport(label) {
  return `Report ${label}'s teardown from its merge-back envelope — merge-back already did it; run nothing for a reclaimed member. Each entry in reclaimed: worktree torn down through worktree-teardown.js, its wt/* branch deleted (branchDeleted; a branchError is reported, never forced), its scratch cleared (cleared). Each entry in kept: report its worktreePath and reason — dirty, off the tracker, or a teardown that kept or halted — and leave it as it is; once resolved it is torn down with its command, \`${TEARDOWN_CLI} --root <project-root> --worktree <its worktree path>\` — never \`git worktree remove\` or rm -rf, which delete through the worktree's links. merge-back leaves a kept member's scratch in place.`;
}

/**
 * A member's scratch-file cleanup step (#3360), once it is merged and In
 * review: `merge-back-gate.js clear-member`, the guarded remover. `mode`
 * 'all' removes its three gate files, its brief and its result file (#3558);
 * 'keep-tier1' keeps the tier1 file for the running members in `holders`,
 * whose outcome may name this member as --sibling and read that file for its
 * scope; 'tier1-only' removes it once they have all merged. `--ledger` lets
 * clear-member keep all five when teardown kept the member's worktree.
 */
function memberClear(n, { mode = 'all', ledgerFile = null, holders = [], where = {}, owed = false } = {}) {
  const args = ['clear-member', '--issue', String(n), ...(ledgerFile ? ['--ledger', ledgerFile] : []),
    ...(mode === 'keep-tier1' ? ['--keep-tier1'] : mode === 'tier1-only' ? ['--tier1-only'] : [])];
  const why = owed
    ? `an earlier run on this key halted before it cleared .tmp-gate-${n}-tier1.json, and ${holders.length ? `${list(holders)}, which it was held for, ${holders.length === 1 ? 'runs' : 'run'} no gate outcome in this run (absent, or worked in the sequential tail)` : 'it recorded no member it was held for'}, so no outcome here reads it (#4068)`
    : mode === 'keep-tier1'
      ? `it keeps .tmp-gate-${n}-tier1.json, since ${list(holders)} ran beside #${n} and an outcome naming it as --sibling reads that file; a later step removes it once they have merged`
      : mode === 'tier1-only'
        ? `every member that ran beside #${n} has merged, so no outcome reads its tier1 file any more`
        : `#${n} is merged and In review, so its gate files and brief have no reader left`;
  return {
    kind: 'scratch-clear', step: 'scratch-clear', owner: 'parent', issue: n, ...where, args,
    instruction: `Run \`${GATE_CLI} ${args.join(' ')}\` — ${why}. It keeps every file while the ledger's worktree for #${n} still exists (teardown kept it), so a resumed run finds them. Never remove them by hand.`,
  };
}

/**
 * The owed tier1 cleanup an earlier rolling run on the same key left in its
 * state file (#4068). A re-run rewrites `.tmp-rolling-<key>.json`, so the
 * preamble reconciles the earlier `pendingTier1` first rather than drop it:
 * an entry whose holders are all members of the new run is carried forward —
 * nextSteps clears it once they have merged, passed or been excluded — and an
 * entry with a holder outside the new run, which never merges in it, gets its
 * `--tier1-only` scratch-clear step now. clear-member keeps the file while the
 * ledger's worktree for the member still exists, so the step is always safe.
 * The entries cleared now are returned in `clearing` (#4076): the preamble
 * keeps them in the state it writes as `owedTier1` until the parent's next
 * next-steps call, which runs after the clear step, so a run interrupted
 * before that step re-issues it here — `owedTier1` is read like pendingTier1.
 * @param {{prior?: object|null, runMembers?: number[], ledgerFile?: string|null}} input
 * @returns {{carried: Object<string, number[]>, clearing: Object<string, number[]>, steps: object[]}}
 */
function carryOwedTier1({ prior = null, runMembers = [], ledgerFile = null } = {}) {
  const field = (name) => (prior && prior[name] && typeof prior[name] === 'object' ? prior[name] : {});
  const owed = { ...field('owedTier1'), ...field('pendingTier1') };
  const inRun = new Set(runMembers.map(Number));
  const carried = {};
  const clearing = {};
  const steps = [];
  for (const [k, holders] of Object.entries(owed)) {
    const held = (Array.isArray(holders) ? holders : []).map(Number);
    const absent = held.filter((m) => !inRun.has(m));
    if (held.length && !absent.length) {
      carried[k] = held;
      continue;
    }
    clearing[k] = held;
    steps.push(memberClear(Number(k), { mode: 'tier1-only', ledgerFile, holders: absent, owed: true }));
  }
  return { carried, clearing, steps };
}

/** The run's last cleanup (#3360): the rolling state and ledger, after the run-level sweep passed. */
function runClear(files) {
  const args = ['clear-run', ...files.flatMap((f) => ['--file', f])];
  return {
    kind: 'scratch-clear', step: 'scratch-clear', owner: 'parent', scope: 'run', args,
    instruction: `Only once the run-level Step 4f passed and the summary is printed: run \`${GATE_CLI} ${args.join(' ')}\` — every member merged, so the run state and ledger have no reader left. A failed sweep halts the run and keeps both for --resumed.`,
  };
}

/** A resumed run's already-merged member (#3264): finished, never re-spawned. */
function resumeFinish(n) {
  return {
    kind: 'resume-finish', step: 'resume-finish', owner: 'parent', issue: n,
    instruction: `#${n}'s commits are already merged on the tracker (a resumed run), so it is not spawned again: run its remaining steps below over the commits already there.`,
  };
}

/**
 * The commit that lands a group's or batch's generated outputs (#3272).
 * Uncommitted they failed group-tier1's uncommitted check; committed under a
 * member they failed its scope; a branch tracker has no epic. So they are
 * committed once, naming the run's root issue — the epic, or the branch
 * tracker's own issue, which is also a selection run's root (#3681): its
 * members merge back onto the current branch's tracker — and passed to
 * group-tier1 as --epic <root> with each
 * path as --regenerated, which accepts exactly that commit.
 *
 * @param {{group?: number, batch?: number}} where
 * @returns {object} A parent step
 */
function regeneratedCommit(where, stateFile = null) {
  const label = where.group !== undefined ? `group ${where.group}` : `batch ${where.batch}`;
  const flag = where.group !== undefined ? `--group ${where.group}` : `--batch ${where.batch}`;
  // #3286: recorded in the run state, the commit reaches group-tier1's
  // regenerated-paths check without the parent typing its sha as --own.
  const record = stateFile
    ? ` Then, with the commit at HEAD, run \`${ORCH_CLI} record-regenerated --state ${stateFile} ${flag} --path <path> for each path it committed\` — the post-merge pass reads the sha from there.${where.batch !== undefined ? ` No commit → \`${ORCH_CLI} record-regenerated --state ${stateFile} ${flag} --none\`: no member starts until it is recorded (#4117).` : ''}`
    : '';
  return {
    kind: 'regenerated-commit', step: 'regenerated-commit', owner: 'parent', ...where,
    instruction: `Commit the paths the reconcile, deferred-skills and regenerateAfterSkills steps rewrote, and only those, as \`Refs #<root> — regenerate derived artifacts (${label})\`; <root> is the epic, or the branch tracker's own issue. Nothing rewritten → no commit.${record}`,
  };
}

/** Whether a recorded entry belongs to `where` — the same `group`, or the same `batch`. */
const sameOwner = (e, where) => e.group === where.group && e.batch === where.batch;

/**
 * Record a regenerated-output commit in the run state (#3286). Pure: returns
 * a new state with `regeneratedCommits` holding `{sha, paths, group|batch}`,
 * keyed by sha and owner (`group` or `batch`): an earlier entry for the same
 * sha and owner is replaced in place, and another owner recorded against the
 * same sha — one commit covering two batches — gets its own entry (#4211).
 */
function recordRegenerated(state, { sha, paths = [], group, batch, none = false } = {}) {
  const where = group !== undefined ? { group } : { batch };
  // #4117: a batch that rewrote nothing makes no commit, but it is finished —
  // recorded in `regeneratedNone`, never as a sha-less commit group-tier1 reads.
  if (none) {
    const done = [...((state && state.regeneratedNone) || [])];
    if (!done.some((e) => sameOwner(e, where))) done.push(where);
    return { ...(state || {}), regeneratedNone: done };
  }
  const entry = { sha, paths: [...paths], ...where };
  const list = [...((state && state.regeneratedCommits) || [])];
  const at = list.findIndex((e) => e.sha === sha && sameOwner(e, where));
  if (at === -1) list.push(entry); else list[at] = entry;
  return { ...(state || {}), regeneratedCommits: list };
}

/** The halt report's "Not swept" line naming the in_review members the end-of-run sweep never reached. */
function unsweptLine(unswept) {
  // --nonstop sweeps once after the last member (#3202), so a halt leaves the
  // processed members in_review and unswept; a resumed run skips them. One
  // wording for every halt that can follow them (#3223).
  return `  Not swept (the end-of-run Step 4f never ran): ${list(unswept)} — run the declared verification set over their changes before /done; a resumed run skips in_review members.`;
}

/**
 * The one report a default `--concurrent` run ends with (#3846): every group,
 * each member's resulting status, and the tail — printed before the run's
 * only STOP. The run reaches it only when no hard stop fired, so every member
 * not excluded by the selection review gate is In Review. Pure.
 *
 * @param {{groups?: number[][], tail?: number[], finishOnly?: number[], excluded?: number[],
 *   members?: object, processed?: number, total?: number}} input
 * @returns {string}
 */
function runReport({ groups = [], tail = [], finishOnly = [], excluded = [], members = {}, processed = 0, total = 0 } = {}) {
  const out = new Set(excluded);
  const status = (n) => `#${n} ${titleOf(members, n)} → ${out.has(n) ? 'excluded by the selection review gate (not worked)' : 'In Review'}`;
  const lines = [`Concurrent run complete: ${processed} of ${total} processed`];
  // #3888: an excluded finish-only member ran no steps, so it is labeled as excluded.
  if (finishOnly.length) lines.push(`  Finished on resume: ${finishOnly.map(status).join(' · ')}`);
  groups.forEach((g, i) => lines.push(`  Group ${i + 1}: ${g.map(status).join(' · ')}`));
  lines.push(`  Tail: ${tail.length ? tail.map(status).join(' · ') : 'none'}`);
  return lines.join('\n');
}

/**
 * The `--nonstop` halt report for a concurrent run (#3140): what failed,
 * what was kept, what never merged, what never started, and how to resume.
 * Same contract as the sequential halt — sub-issue, completed count, resume
 * instructions — with the worktrees added, because they are the state.
 * `moreFailed` names members that failed alongside `failed` (#3938) — each
 * on its own Failed member line, so none is reported only in a step field.
 */
function haltReport({ epic, selection, reason, failed, moreFailed = [], merged = [], unmerged = [], tailNotStarted = [], processed = 0, total = 0, worktreesKept = [], unswept = [], resumeFlags = '--nonstop --concurrent' } = {}) {
  const lines = [`Halted: ${reason}`];
  if (failed) {
    const where = failed.worktreePath ? ` — worktree kept: ${failed.worktreePath}${failed.branch ? ` (${failed.branch})` : ''}` : '';
    lines.push(`  Failed member: #${failed.issue}${where}`);
    if (failed.files && failed.files.length) {
      lines.push(failed.refused ? '  Local changes in the way:' : '  Conflicting files:');
      for (const f of failed.files) lines.push(`    - ${f}`);
    }
    // git's own account, verbatim (#3263): the only record of what it saw.
    const stderr = String(failed.stderr || '').trim();
    if (stderr) {
      lines.push('  git said:');
      for (const l of stderr.split('\n')) lines.push(`    ${l.trimEnd()}`);
    }
  }
  for (const f of moreFailed) {
    lines.push(`  Failed member: #${f.issue}${f.worktreePath ? ` — worktree kept: ${f.worktreePath}` : ''}`);
  }
  lines.push(`  Merged before the halt: ${list(merged)}`);
  lines.push(`  Not merged: ${list(unmerged)}`);
  lines.push(`  Never started (tail): ${list(tailNotStarted)}`);
  if (worktreesKept.length) {
    lines.push('  Worktrees kept for inspection:');
    for (const w of worktreesKept) lines.push(`    - ${w.worktreePath}${w.branch ? ` (${w.branch})` : ''}`);
  }
  if (unswept.length) lines.push(unsweptLine(unswept));
  lines.push(`  ${processed} of ${total} processed.`);
  // #3846: a default --concurrent run halts too now; it resumes without --nonstop.
  lines.push(`  Resume: inspect with git worktree list, resolve in the kept worktree, then ${resumeCommand({ epic, selection, flags: resumeFlags })}; nothing was merged past the halt.`);
  return lines.join('\n');
}

/**
 * The /work command that resumes a halted concurrent run (#4100). A
 * selection's state files are keyed `<tracker>-selection`, which a
 * tracker-rooted `/work <tracker>` never reads, so a selection resumes with
 * `--issues` over its members — its ledger is read and a kept member is held.
 * Any other run resumes with its root (`<epic>` when unknown).
 *
 * @param {{epic?: number|string, selection?: number[], flags: string}} input
 * @returns {string}
 */
function resumeCommand({ epic, selection, flags } = {}) {
  const target = Array.isArray(selection) && selection.length ? `--issues "${selection.join(',')}"` : (epic || '<epic>');
  return `/work ${target} ${flags}`;
}

/** The ` --selection N,N` flag a gate step passes on a selection run (#4100); '' otherwise. */
function selectionFlag(selection) {
  return Array.isArray(selection) && selection.length ? ` --selection ${selection.join(',')}` : '';
}

/** A template's `selection` param — absent on a tracker-rooted run, so the step carries no empty key (#3280 size bound). */
function selectionParam(flag) {
  return flag ? { selection: flag } : {};
}

/**
 * Merge each member's worktree branch onto the tracker, in Processing Order,
 * each onto the tracker's CURRENT tip (#3140). The tip is read immediately
 * before every merge, never cached: a peer may have pushed during the group,
 * and a disjoint merge onto the newer tip is the normal case. A merge git
 * cannot complete — a residual conflict once the json-merge driver and
 * reconciliation have had their say, with a member's own commits or a
 * peer's — is aborted so the tracker stays clean, and the run halts: no
 * later member is merged, every worktree is kept, and the report names the
 * conflicting files.
 *
 * @param {{git: (args: string[]) => {status: number, stdout: string, stderr: string},
 *   tracker: string, epic?: number, selection?: number[], members: Array<{issue: number, branch: string, worktreePath: string}>,
 *   order: number[], tail?: number[], processed?: number, total?: number, unswept?: number[]}} input
 *   `unswept` names members a `--nonstop` run already moved to in_review with
 *   no sweep yet (#3202); the halt report lists them.
 */
function mergeBack({ git, tracker, epic, selection, members = [], order = [], tail = [], processed = 0, total = 0, unswept = [] } = {}) {
  const byIssue = new Map(members.map((m) => [m.issue, m]));
  const sequence = order.filter((n) => byIssue.has(n));
  const merged = [];
  for (let i = 0; i < sequence.length; i++) {
    const m = byIssue.get(sequence[i]);
    const ontoTip = git(['rev-parse', 'HEAD']).stdout.trim();
    const r = git(['merge', '--no-ff', '--no-edit', m.branch]);
    if (r.status === 0) {
      merged.push({ issue: m.issue, branch: m.branch, ontoTip, tip: git(['rev-parse', 'HEAD']).stdout.trim() });
      continue;
    }
    const conflicted = git(['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    // #3263: git refuses to start a merge that would overwrite local changes
    // at the root (often another session's), naming them in stderr as
    // tab-indented lines; nothing to abort. #3293: only that text means
    // refused — a mistyped branch, a hook or GPG failure or a held index.lock
    // also leave no conflicted path, and are reported as a merge failure.
    const stderr = r.stderr || '';
    const tabbed = stderr.split('\n').filter((l) => /^\t/.test(l)).map((l) => l.trim()).filter(Boolean);
    const refused = conflicted.length === 0 && /would be overwritten by merge/.test(stderr);
    const failedToStart = conflicted.length === 0 && !refused;
    const files = refused ? tabbed : conflicted;
    if (conflicted.length > 0) git(['merge', '--abort']);
    const halted = { issue: m.issue, branch: m.branch, worktreePath: m.worktreePath, ontoTip, files, stderr, ...(refused ? { refused: true } : {}) };
    const unmerged = sequence.slice(i + 1);
    return {
      ok: false, tracker, merged, halted, unmerged, tailNotStarted: [...tail], worktreesKept: [...members],
      report: haltReport({
        epic,
        selection,
        reason: refused
          ? 'merge refused — local changes at the root would be overwritten (uncommitted or staged, possibly another session\'s); nothing was merged for this member'
          : failedToStart
            ? `merge failed — git could not merge ${m.branch} (see git's output below); nothing was merged for this member`
            : 'residual merge conflict after reconciliation',
        failed: halted,
        merged: merged.map((x) => x.issue), unmerged, tailNotStarted: tail, processed, total, worktreesKept: members, unswept,
      }),
    };
  }
  return { ok: true, tracker, merged, halted: null, unmerged: [], tailNotStarted: [], worktreesKept: [], report: null };
}

/**
 * Create a worktree per member through the injected `create` (the
 * WorktreeCreate hook path), stopping at a failure under --nonstop (#3140).
 * A failed member is reported not started with its half-made path; nothing
 * is removed here — the path is for the user to inspect or tear down.
 *
 * @param {{members: number[], create: (m: {issue: number}) => {ok: boolean, path?: string, branch?: string, error?: string},
 *   nonstop?: boolean, epic?: number, selection?: number[], total?: number}} input - `selection` (#4100): a selection run's members, so the halt resumes it with --issues
 */
function createWorktrees({ members = [], create, nonstop = false, epic, selection, total } = {}) {
  const created = [];
  const notStarted = [];
  let halted = false;
  let neverStarted = [];
  for (let i = 0; i < members.length; i++) {
    const issue = members[i];
    const r = create({ issue });
    if (r && r.ok) {
      created.push({ issue, path: r.path, branch: r.branch || null });
      continue;
    }
    notStarted.push({ issue, path: (r && r.path) || null, error: (r && r.error) || 'worktree creation failed' });
    if (nonstop) {
      halted = true;
      neverStarted = members.slice(i + 1);
      break;
    }
  }
  // The half-made path is a .tmp-wt-* worktree that may hold hub links, so the
  // way out is the unlink-first teardown — never git worktree remove (#3186).
  const lines = notStarted.map((n) => `#${n.issue} not started: ${n.error}${n.path ? ` — half-made worktree at ${n.path} (inspect, or tear it down with \`${TEARDOWN_CLI} --root <project-root> --worktree ${n.path}\` — never git worktree remove)` : ''}`);
  if (halted) {
    lines.unshift(`Halted: worktree creation failed for #${notStarted[notStarted.length - 1].issue}; ${neverStarted.length ? `never started: ${list(neverStarted)}` : 'no member after it'}. Created worktrees are kept. Resume: ${resumeCommand({ epic, selection, flags: '--nonstop --concurrent' })}.`);
  }
  return { ok: notStarted.length === 0, created, notStarted, halted, neverStarted, total: total || members.length, report: lines.length ? lines.join('\n') : null };
}

/**
 * The ledger rows a run produces, in run order (#3139): one `work-started`
 * per event-1 step and one `work-completed` per event-2 step, each naming
 * that member alone — `issues: [n]` is singular by design (rule 08 Step 6).
 * What `announce.js` records when the parent executes the sequence, so the
 * pairing audit can be checked against the run before it is run.
 *
 * @returns {Array<{event: 'work-started'|'work-completed', issues: number[]}>}
 */
function expectedLedger(run) {
  const rows = [];
  for (const s of (run && run.steps) || []) {
    if (s.step === 'event-1') rows.push({ event: 'work-started', issues: [s.issue] });
    if (s.step === 'event-2') rows.push({ event: 'work-completed', issues: [s.issue] });
  }
  return rows;
}

/**
 * Per-member commit attribution (#3139): the `Refs #N` every spawned member
 * is briefed to put on each commit, keyed by member. Only spawned members
 * appear — a tail member is worked by the parent under standard /work.
 *
 * @returns {Object<number, {refs: string, brief: string}>}
 */
function attributionOf(run) {
  const out = {};
  for (const s of (run && run.steps) || []) {
    if (s.kind === 'spawn') out[s.issue] = { refs: `Refs #${s.issue}`, brief: s.request.prompt };
  }
  return out;
}

/**
 * A repository-relative path in one form: forward slashes, no leading ./, and
 * — given `root` — no repository-root prefix, matched without regard to case
 * (#4035 review: Jest and node --test name failing files by absolute path).
 * A path outside `root` is left as given.
 */
function normPath(p, root = null) {
  let out = String(p || '').replace(/\\/g, '/');
  if (root) {
    const prefix = `${String(root).replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    if (out.toLowerCase().startsWith(prefix.toLowerCase())) out = out.slice(prefix.length);
  }
  return out.replace(/^(\.\/)+/, '');
}

/**
 * Attribute each failing test of an end-of-run Step 4f sweep to the member
 * that owns it (#4035), so --nonstop can fix the failure under that member's
 * Refs #N instead of halting. Evidence only, never a guess:
 *   1. one member changed the failing test file → that member (changed-test);
 *   2. otherwise one member's scoped selection (test-runner.js
 *      selectorInvocations, tier 'scoped', over its changed files) names the
 *      test → that member (selected).
 * No member, or several, is unattributable; a member whose selector could not
 * narrow (`selected: null`) is named in `unknown`, never chosen. Any
 * unattributable failure makes the verdict `halt`: the run cannot commit a
 * fix it cannot assign. Pure.
 *
 * @param {{failing?: Array<{test: string, suite?: string}>,
 *   members?: Object<number, {changedFiles?: string[], selected?: string[]|null}>,
 *   root?: string}} input  `root` strips the repository root from absolute paths.
 * @returns {{verdict: 'fix'|'halt'|'none', attributed: object[], unattributed: object[], byOwner: Object<number, string[]>}}
 */
function attributeSweepFailures({ failing = [], members = {}, root = null } = {}) {
  const norm = (p) => normPath(p, root);
  const entries = Object.entries(members).map(([n, m]) => ({
    issue: Number(n),
    changed: new Set(((m && m.changedFiles) || []).map(norm)),
    selected: m && Array.isArray(m.selected) ? new Set(m.selected.map(norm)) : null,
  }));
  const attributed = [];
  const unattributed = [];
  const byOwner = {};
  for (const f of failing) {
    const test = norm(f && f.test);
    const suite = f && f.suite ? { suite: f.suite } : {};
    const direct = entries.filter((e) => e.changed.has(test)).map((e) => e.issue);
    const selecting = entries.filter((e) => e.selected && e.selected.has(test)).map((e) => e.issue);
    let owner = null;
    let via = null;
    if (direct.length === 1) { owner = direct[0]; via = 'changed-test'; }
    // A member whose selector could not narrow may select this test too, so a
    // sole selecting member is only the owner when every other selector
    // narrowed (#4035 review). A changed test file needs no selector.
    const unknown = entries.filter((e) => e.selected === null && !direct.includes(e.issue) && !selecting.includes(e.issue)).map((e) => e.issue);
    if (direct.length === 0 && selecting.length === 1 && unknown.length === 0) { owner = selecting[0]; via = 'selected'; }
    if (owner !== null) {
      attributed.push({ test, ...suite, owner, via });
      (byOwner[owner] = byOwner[owner] || []).push(test);
      continue;
    }
    const candidates = [...new Set([...direct, ...selecting])].sort((a, b) => a - b);
    const reason = candidates.length > 1 ? `several members (${list(candidates)}) changed or select it`
      : candidates.length === 1 ? `${list(candidates)} selects it, but ${list(unknown)} could not narrow and may select it too`
        : 'no member changed or selects it';
    unattributed.push({ test, ...suite, candidates, unknown, reason });
  }
  const verdict = failing.length === 0 ? 'none' : unattributed.length ? 'halt' : 'fix';
  return { verdict, attributed, unattributed, byOwner };
}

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
    resolved = require('./input-validation.js').safePath(root, file);
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `--input ${e.message}; write it as a .tmp- file in the root` } };
  }
  let input;
  try {
    input = JSON.parse(require('fs').readFileSync(resolved, 'utf8'));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `cannot read ${file}: ${e.message}` } };
  }
  // Absolute test paths are made repository-relative against the root.
  const r = attributeSweepFailures({ ...input, root });
  return { code: r.verdict === 'halt' ? 1 : 0, envelope: { ok: true, ...r } };
}

/**
 * The agent slot a group member holds, or null for a tail member (worked by
 * the parent, no agent). Implementer, reviewer and any fix-cycle re-spawn
 * all use this one slot, which is what keeps a run within `--agents`.
 */
function slotOf(run, issue) {
  const spawn = ((run && run.steps) || []).find((s) => s.kind === 'spawn' && s.issue === issue);
  return spawn ? spawn.slot : null;
}

/** The slot a fix cycle re-spawns the implementer into: its own. */
function fixCycleSlot(run, issue) {
  return slotOf(run, issue);
}

/**
 * One parent TaskList entry per member, naming its group, so compaction
 * recovery can say which group a member belongs to from TaskList alone.
 *
 * @returns {Array<{subject: string, description: string}>}
 */
function memberTasks({ plan = {}, members = {}, rolling = false } = {}) {
  const groups = Array.isArray(plan.groups) ? plan.groups : [];
  const tail = Array.isArray(plan.tail) ? plan.tail : [];
  const tasks = [];
  // Under the rolling schedule (#3274) there are no groups to name; a member
  // is placed by its dependency layer.
  const layers = rolling && Array.isArray(plan.layers) ? plan.layers : null;
  if (layers) {
    layers.forEach((l, i) => {
      for (const n of l) {
        tasks.push({
          subject: `Sub-issue #${n}: ${titleOf(members, n)} (layer ${i + 1})`,
          description: `Rolling member of layer ${i + 1} — starts in its own worktree when a slot frees and every member it depends on has merged back; the parent owns its gates, merge-back and status moves.`,
        });
      }
    });
  }
  (layers ? [] : groups).forEach((g, i) => {
    for (const n of g) {
      tasks.push({
        subject: `Sub-issue #${n}: ${titleOf(members, n)} (group ${i + 1})`,
        description: `Concurrent member of group ${i + 1} — runs in its own worktree; the parent owns its gates, merge-back and status moves.`,
      });
    }
  });
  for (const t of tail) {
    tasks.push({
      subject: `Sub-issue #${t.number}: ${titleOf(members, t.number)} (tail)`,
      description: `Sequential tail${t.reason ? ` — ${t.reason}` : ''}; worked by the parent after every group, as standard /work.`,
    });
  }
  return tasks;
}

/**
 * Quote a value as one POSIX shell word (#3717): wrapped in single quotes, so
 * $, backticks and \ pass literally; an embedded single quote is written as
 * '\'' (close, escaped quote, reopen).
 *
 * @param {string} s
 * @returns {string}
 */
function shQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/**
 * The reclaim offer (#3714): worktrees a cancelled or teardown-denied run left
 * that hold nothing — on the tracker, clean — offered for teardown before any
 * member is spawned. Offer, never force: `accept` is the one command an
 * accepted offer runs (`merge-back-gate.js reclaim`, which re-checks each
 * worktree, tears it down through worktree-teardown.js, deletes its branch
 * with `git branch -d` and clears a recorded member's scratch); `decline` is
 * null — declining runs nothing. Pure.
 *
 * @param {Array<{branch: string, worktreePath: string, issue: number|null}>} reclaimable
 * @returns {object|null} null when nothing is reclaimable
 */
function reclaimOfferStep(reclaimable) {
  const items = Array.isArray(reclaimable) ? reclaimable : [];
  if (items.length === 0) return null;
  const spec = (w) => `${w.issue ? `${w.issue}:` : ''}${w.branch}:${w.worktreePath}`;
  // Single-quoted (#3717): a project root may contain a space, which would
  // split the path, and git allows $, backticks and \ in a branch name, which
  // a POSIX shell still expands inside double quotes.
  const accept = `${GATE_CLI} reclaim ${items.map((w) => `--reclaim ${shQuote(spec(w))}`).join(' ')}`;
  const named = items.map((w) => `${w.worktreePath} (${w.branch}${w.issue ? `, #${w.issue}` : ', unrecorded'})`).join('; ');
  return {
    kind: 'reclaim-offer', step: 'reclaim', owner: 'parent', scope: 'run',
    worktrees: items.map((w) => ({ ...w })),
    accept,
    decline: null,
    instruction: `Before any member is spawned, offer teardown of ${items.length} reclaimable worktree${items.length === 1 ? '' : 's'} — on the tracker with a clean tree, so each holds nothing: ${named}. Ask once with AskUserQuestion, naming them; make sure no other session's run is using one. Accepting runs \`${accept}\` and reports each result — removed (its wt/* branch deleted, a recorded member's gate files and brief cleared), or refused, kept or halted with its reason. Declining runs nothing: every worktree, branch and file stays as it is.`,
  };
}

module.exports = {
  reclaimOfferStep,
  PARENT_STEPS,
  MEMBER_STEPS,
  STEP_INSTRUCTION_EXEMPT,
  GATE_CLI,
  TEARDOWN_CLI,
  MEMBER_TEMPLATES,
  instructionOf,
  buildMemberBrief,
  projectInstructionFiles,
  splitDeclaredScope,
  buildSpawnRequest,
  decideImplementationPath,
  NO_AGENT_NOTICE,
  implementerTargets,
  buildImplementerRequests,
  withResume,
  runResumeBriefCli,
  routeScopeRequest,
  runScopeRequestCli,
  withExpandedScope,
  runDecidePathCli,
  briefPathOf,
  memberBriefs,
  extractBriefSections,
  buildRun,
  nextSteps,
  carryOwedTier1,
  mergeBack,
  createWorktrees,
  haltReport,
  resumeCommand,
  runReport,
  unsweptLine,
  expectedLedger,
  attributionOf,
  attributeSweepFailures,
  runAttributeSweepCli,
  NONSTOP_FAILURE_CLASSES,
  sweepFixOnFailure,
  slotOf,
  fixCycleSlot,
  memberTasks,
  runNextStepsCli,
  runReplanCli,
  recordSpawn,
  pruneRunLedger,
  runRecordSpawnCli,
  recordRegenerated,
  runRecordRegeneratedCli,
};

/**
 * The run ledger (#3264): which worktree and branch each spawned member got.
 * Branches are harness-named (`wt/<agent-name>`, no issue number), so after
 * a halt or compaction nothing else maps a kept worktree back to its member.
 * Pure upsert by issue.
 *
 * @param {{members?: Array<{issue: number, branch: string, worktreePath: string}>}} ledger
 * @param {{issue: number, branch: string, worktreePath: string}} entry
 * @returns {{members: object[]}}
 */
function recordSpawn(ledger, entry) {
  const members = ((ledger && ledger.members) || []).filter((m) => m.issue !== entry.issue);
  const at = ((ledger && ledger.members) || []).findIndex((m) => m.issue === entry.issue);
  const next = { issue: entry.issue, branch: entry.branch, worktreePath: entry.worktreePath };
  if (at === -1) members.push(next); else members.splice(at, 0, next);
  return { ...(ledger || {}), members };
}

/**
 * Drop run-ledger entries nothing can match any more (#3350). `recordSpawn`
 * only ever adds, so members of a long-finished run stayed in the ledger and
 * could mis-attribute a worktree should a branch name be reused. An entry is
 * dropped only when its worktree is gone AND its member is not in the active
 * set; an entry whose worktree still exists is kept whatever its member's
 * state, since that is a kept worktree #3264's resume matching reports.
 * Paths compare through concurrency-plan.js `normalizeWorktreePath`, as
 * `matchKeptWorktrees` compares them (#3718). Pure.
 *
 * @param {{members: object[]}|null} ledger
 * @param {{worktrees: {worktreePath: string}[], active: number[]}} opts
 * @returns {{ledger: object|null, dropped: number[]}}
 */
function pruneRunLedger(ledger, { worktrees = [], active = [] } = {}) {
  if (!ledger || !Array.isArray(ledger.members)) return { ledger: ledger || null, dropped: [] };
  const { normalizeWorktreePath } = require('./concurrency-plan.js');
  const onDisk = new Set(worktrees.map((w) => normalizeWorktreePath(w.worktreePath)));
  const dropped = [];
  const members = ledger.members.filter((m) => {
    const keep = onDisk.has(normalizeWorktreePath(m.worktreePath)) || active.includes(m.issue);
    if (!keep) dropped.push(m.issue);
    return keep;
  });
  return { ledger: { ...ledger, members }, dropped };
}

/**
 * gate-outcome's `--ledger` param (#3729): absent with no ledger file, so
 * outcome stays strict and the step carries no empty key (#3280 size bound).
 */
function ledgerParam(ledgerFile) {
  return ledgerFile ? { ledger: ` --ledger ${ledgerFile}` } : {};
}

/** The command a spawn step names for the parent to run once the spawn returns. */
function spawnRecord(ledgerFile, n) {
  return `Once #${n}'s spawn returns, run \`${ORCH_CLI} record-spawn --ledger ${ledgerFile} --issue ${n} --branch <its wt/* branch> --worktree <its worktree path>\`.`;
}

/** `record-spawn --ledger F --issue N --branch B --worktree P` (#3264). */
function runRecordSpawnCli(argv) {
  const fs = require('fs');
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--ledger', '--issue', '--branch', '--worktree'].includes(a)) opts[a] = argv[++i];
    else if (a !== 'record-spawn') return { code: 1, envelope: { ok: false, error: `unexpected argument: ${a}` } };
  }
  const missing = ['--ledger', '--issue', '--branch', '--worktree'].filter((k) => !opts[k]);
  if (missing.length) return { code: 1, envelope: { ok: false, error: `missing ${missing.join(', ')}` } };
  // A non-numeric or zero --issue would write a phantom entry no resume can
  // match (#3623); refused like --merged/--passed/--stopped (#3595).
  const issue = parseIssueFlag(opts['--issue']);
  if (issue === null) return { code: 1, envelope: { ok: false, error: issueFlagError('--issue', opts['--issue']) } };
  // Read directly, ENOENT meaning first use (#3446, CodeQL js/file-system-race):
  // an existence check first could miss a ledger and replace it with an empty one.
  let ledger = { members: [] };
  try { ledger = JSON.parse(fs.readFileSync(opts['--ledger'], 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') {
      return { code: 1, envelope: { ok: false, error: `cannot read run ledger ${opts['--ledger']}: ${e.message}` } };
    }
  }
  const next = recordSpawn(ledger, { issue, branch: opts['--branch'], worktreePath: opts['--worktree'] });
  fs.writeFileSync(opts['--ledger'], JSON.stringify(next, null, 2));
  return { code: 0, envelope: { ok: true, ledger: opts['--ledger'], members: next.members } };
}

// `--not-started N[=<half-made worktree path>]` (#3269). N must be a positive
// integer; anything else returns null so the CLI refuses it (#3576) — an empty
// value once became Number('') = 0, a phantom issue 0 in the run state.
// One rule (#3694): input-validation.js isIssueNumber (#3675) tests the text —
// no leading zero, sign, space, exponent or radix prefix.
const { isIssueNumber } = require('./input-validation.js');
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
 * writes the new state back. With replan below, the only disk access in this
 * module; nextSteps and buildRun themselves stay pure.
 */
function runNextStepsCli(argv) {
  const fs = require('fs');
  const opts = { merged: [], passed: [], stopped: [], notStarted: [], excluded: [], touched: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') opts.state = argv[++i];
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
  let state;
  try {
    state = JSON.parse(fs.readFileSync(opts.state, 'utf8'));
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
  fs.writeFileSync(opts.state, JSON.stringify({ ...r.state, ...recorded, passed: addNums(recorded.passed, r.state.passed || []) }, null, 2));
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
  const fs = require('fs');
  const opts = { stopped: [], notStarted: [], excluded: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') opts.state = argv[++i];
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
  let state;
  try {
    state = JSON.parse(fs.readFileSync(opts.state, 'utf8'));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `cannot read run state ${opts.state}: ${e.message}` } };
  }
  const next = {
    ...state,
    reviewStopped: addNums(state.reviewStopped, opts.stopped),
    notStarted: addNotStarted(state.notStarted, opts.notStarted),
    excluded: addNums(state.excluded, opts.excluded),
  };
  fs.writeFileSync(opts.state, JSON.stringify(next, null, 2));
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
  const fs = require('fs');
  const opts = { paths: [] };
  // #3694: refused like every other CLI here (#3595, #3623) — Number('') is 0,
  // and a bad --group once fell through to --batch.
  const refuse = (error) => ({ code: 1, envelope: { ok: false, error } });
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') opts.state = argv[++i];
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
  const where = Number.isInteger(opts.group) ? { group: opts.group } : Number.isInteger(opts.batch) ? { batch: opts.batch } : null;
  if (!where) return { code: 1, envelope: { ok: false, error: '--group <G> or --batch <B> is required' } };
  let state;
  try {
    state = JSON.parse(fs.readFileSync(opts.state, 'utf8'));
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `cannot read run state ${opts.state}: ${e.message}` } };
  }
  if (opts.none) {
    const next = recordRegenerated(state, { none: true, ...where });
    fs.writeFileSync(opts.state, JSON.stringify(next, null, 2));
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
  fs.writeFileSync(opts.state, JSON.stringify(next, null, 2));
  return { code: 0, envelope: { ok: true, state: opts.state, recorded: next.regeneratedCommits.find((e) => e.sha === sha && sameOwner(e, where)) } };
}

/**
 * `resume-brief --brief <file> --covered "<AC text>" ... [--commit "<sha> <subject>" ...] [--root <dir>]`
 * (#3882): before re-spawning an implementer that failed or was interrupted,
 * the parent rewrites its brief with the ACs already covered by Refs #N
 * commits on the branch, so the new implementer starts at the first uncovered
 * one. The ACs are read from the brief's own Acceptance criteria section; a
 * --covered text that is not one of them is refused, as is an unexpected argument
 * or a --brief path outside the root (default the cwd). `seams.fs` and
 * `seams.cwd` are injectable.
 */
function runResumeBriefCli(argv, seams = {}) {
  const fsx = seams.fs || require('fs');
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
    resolved = require('./input-validation.js').safePath(root, opts.brief);
  } catch (e) {
    return { code: 1, envelope: { ok: false, error: `--brief ${e.message}` } };
  }
  const text = fsx.readFileSync(resolved, 'utf8');
  // The AC lines come from checkbox-scan.js, the one owner of the AC heading (#2616).
  const acs = require('./checkbox-scan.js').extractAcceptanceCriteria(text).items.filter((i) => !i.checked).map((i) => i.text);
  const unknown = opts.covered.filter((c) => !acs.includes(c));
  if (unknown.length > 0) return { code: 1, envelope: { ok: false, error: `not an acceptance criterion of this brief: ${unknown.map((u) => JSON.stringify(u)).join(', ')}` } };
  // #4137: a path a scope-request granted joins the brief's Declared scope.
  // #4145: a backtick path is refused too — the Granted line cannot carry it.
  const refused = opts.expanded.filter(scopePathRefusal);
  if (refused.length > 0) return { code: 1, envelope: { ok: false, error: `--expanded refused: ${refused.map((p) => `${JSON.stringify(p)} (${scopePathRefusal(p)})`).join(', ')}` } };
  fsx.writeFileSync(resolved, withExpandedScope(withResume(text, { coveredAcs: opts.covered, commits: opts.commits }, acs), opts.expanded));
  return { code: 0, envelope: { ok: true, brief: opts.brief, covered: opts.covered, expanded: opts.expanded, next: acs.find((ac) => !opts.covered.includes(ac)) || null } };
}

/**
 * Split a member result's `scopeRequest` (#4137) by where each path goes: an
 * always-protected path (`protectedPatterns`, the scope-drift-protected-paths
 * patterns) to the user, who alone can add it to `Files to modify:`; any other
 * path to the member's fix record as `expandedScope` (#4021, #4117); a path
 * that is absolute, climbs out of the root or holds a backtick or line break (#4145) is
 * `invalid` with its `refusal`, never recorded. Pure.
 */
function routeScopeRequest({ result, protectedPatterns = [] } = {}) {
  const entries = result && Array.isArray(result.scopeRequest) ? result.scopeRequest : [];
  const out = { requested: entries.length > 0, expanded: [], protected: [], invalid: [] };
  const { matchesAny } = require('../scope-drift-check.js');
  const patterns = protectedPatterns.map((p) => (p && typeof p === 'object' ? p.pattern : p));
  for (const entry of entries) {
    const p = normScopePath(entry && entry.path);
    const reason = String((entry && entry.reason) || '');
    const refusal = scopePathRefusal(p);
    if (refusal) out.invalid.push({ path: p, reason, refusal });
    else if (matchesAny(p, patterns)) out.protected.push({ path: p, reason });
    else if (!out.expanded.includes(p)) out.expanded.push(p);
  }
  return out;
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
  const fsx = seams.fs || require('fs');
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
    const resolved = require('./input-validation.js').safePath(root, opts.file);
    result = JSON.parse(fsx.readFileSync(resolved, 'utf8'));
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

if (require.main === module) {
  const argv = process.argv.slice(2);
  // One JSON envelope even when a run*Cli throws (a failed state or ledger
  // write) — the parent parses stdout, never a stack trace (#3623).
  let result;
  try {
    result = argv[0] === 'replan' ? runReplanCli(argv)
      : argv[0] === 'resume-brief' ? runResumeBriefCli(argv.slice(1))
      : argv[0] === 'scope-request' ? runScopeRequestCli(argv.slice(1))
      : argv[0] === 'decide-path' ? runDecidePathCli(argv.slice(1))
      : argv[0] === 'record-spawn' ? runRecordSpawnCli(argv)
        : argv[0] === 'record-regenerated' ? runRecordRegeneratedCli(argv)
          : argv[0] === 'attribute-sweep' ? runAttributeSweepCli(argv)
            : runNextStepsCli(argv);
  } catch (e) {
    result = { code: 1, envelope: { ok: false, error: e.message } };
  }
  process.stdout.write(JSON.stringify(result.envelope, null, 2) + '\n');
  process.exitCode = result.code;
}
