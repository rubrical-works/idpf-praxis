// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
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
 * gates fire once each and event 1 is matched by event 2. A run of two or
 * more members moves each to `in_review` on its scoped tests, and one
 * end-of-run Step 4f sweep follows every `in_review` move; a halt names the
 * processed members it never covered (#3202, #4536). A one-member run keeps
 * its own Step 4f before its `in_review` move.
 *
 * `nextSteps` is the rolling schedule (#3274), and every run of two or more
 * issues runs it (#4528 — the fixed groups are gone). It turns a concurrency
 * plan (`concurrency-plan.js` — layers, in-plan dependencies and the run-last
 * tail) into that sequence, one call per recorded event:
 *   start: a member starts when an agent slot frees and every member it
 *          depends on has merged back — gates + event 1, then its spawn in its
 *          own worktree; a lone runnable member is spawned too, never worked
 *          inline, and `--agents 1` starts one member at a time
 *   gate:  the Merge-Back Review Gate per member (Tiers 1–3; the reviewer
 *          reuses its implementer's slot — #3130), then its merge-back
 *   batch: every merged member not yet batched — teardown, reconcile, the
 *          post-merge pass, then Steps 4–4c, 5, event 2 and the report each
 *   tail:  once every other member has passed, each tail member alone, in its
 *          own worktree through an agent, with a tail-start step naming why
 *          the plan could not prove it safe beside the others
 *   end:   one run-level Step 4f over every processed member, the Step 6a
 *          post-run audit on an epic or branch tracker run (#4529), then the
 *          run summary
 * No run STOPs after a sub-issue or sweeps per sub-issue, flag or not
 * (#4527, #4536, #4529).
 *
 * The helper returns spawn REQUESTS; the Agent call itself is a model tool
 * call it cannot make, and the Story 1.22 qa-required live run checks that
 * the session passes the request through unchanged.
 *
 * Pure over its inputs: no gh, no git, no disk — except the CLI runners,
 * which live in concurrent-orchestration-cli.js (#4434) and are re-exported
 * here. These touch disk:
 *   `next-steps`, `record-regenerated` — read and write the run state;
 *   `record-spawn` — reads and writes the run ledger;
 *   `resume-brief` — reads and rewrites the member's brief;
 *   `scope-request` — reads the member result and the scope-drift protected
 *     paths, and writes its fix record;
 *   `attribute-sweep` — reads its `--input` file;
 *   `layer-check` — reads the announce ledger and the staged layer record,
 *     through `layerCheck` and merge-back-gate.js.
 * `decide-path` reads nothing. This module's own disk access is `layerCheck`'s
 * reads and the brief's reads under the root (`splitDeclaredScope`'s minimize
 * sidecars; `projectInstructionFiles`, #4116, for a project's own CLAUDE.md
 * and rules — it reads the deployment
 * manifest, and framework-config.json for its frameworkPath, once per brief).
 * The specialist, domains and frameworkPath a brief carries arrive resolved, as
 * `briefContext` (#3561): the caller reads framework-config.json once per run.
 */

/** Steps the parent owns, by the ids rule 08 uses. */
const PARENT_STEPS = Object.freeze([
  '1', '1c', '2b', '2b-ii', '2c',
  'review-state-gate', 'pre-work-status-gate', 'event-1',
  '4', '4a', '4b', '4c', '4d', '4e', '4f', '4h',
  'merge-back', '5', 'event-2', '6',
]);

/** Steps a member agent owns. */
const MEMBER_STEPS = Object.freeze(['3']);

const PRE_WORK = ['review-state-gate', 'pre-work-status-gate', 'event-1'];
// Rule 08's order (#3261): Step 4c after 4d/4e, so their commits are logged
// and gated in the same pass; Step 4h's review re-check right before Step 5 (#4549).
const POST_WORK = ['4', '4a', '4b', '4d', '4e', '4c', '4f', '4h', '5', 'event-2'];

/** The entry points the gate and teardown steps name (#3158). */
const GATE_CLI = 'node .claude/scripts/shared/lib/merge-back-gate.js';
const TEARDOWN_CLI = 'node .claude/scripts/shared/lib/worktree-teardown.js';

// #4315: the run-level Step 4f sweep tests the merged tree after the last
// batch, so a rolling batch's post-merge pass defers its suite runs to it.
const DEFER_SUITES_NOTE = 'Report outcome.suitesDeferred: under --defer-suites the pass runs no suite — the suites deferred to Step 4f, which tests the merged tree after the last batch — except one whose testing.suites[] entry or named runner configuration this batch changed, which runs here; every mechanical check still runs, and the exclusive and cannot-narrow suites stay with the run-end deferred-suites step.';
/**
 * A post-merge failure that belongs to a member's worktree (#4094, #4177):
 * group-tier1's report-group outcome carries worktreeReport: a kept worktree,
 * or a running sibling's under the rolling schedule.
 */
const WORKTREE_REPORT_NOTE = "A failure only under a member's kept or running .tmp-wt-* worktree is that member's, not this pass's: report outcome.worktreeReport and continue (#4094).";
const ORCH_CLI = 'node .claude/scripts/shared/lib/concurrent-orchestration.js';
/** The nonstop summary's fix list (#4035): printed even when empty. */
const FIX_LIST = 'Print the summary of `announce-ledger.js fix-attempt --root <root> --list` verbatim.';
/** A plan with no recorded maxAgents: concurrency-plan.js's default --agents, never a copy. */
const { DEFAULT_MAX_AGENTS: DEFAULT_FIX_SLOTS, machineAgentCounts, MIN_AGENTS, MAX_AGENTS } = require('./concurrency-plan.js');

/**
 * merge-back's reclaim (#3799): after a clean merge it tears each merged
 * member down itself. `--hold-tier1 N` keeps the member's tier1 file, which
 * the post-merge pass reads for suite reuse (#3774) and a running sibling's
 * outcome reads for scope (#3263); the scratch-clear steps remove it later.
 */
const holdTier1 = (nums) => nums.map((n) => ` --hold-tier1 ${n}`).join('');
/**
 * The merge-back CLI's agent options (#4542): the run's count, source and
 * other sessions ride in as flags and its halt report prints the
 * agentCountLine. '' when no count is known. The single-issue path has no run
 * state; a rolling run's merge-back also gets --state, which a halt marks
 * ended (#4543).
 */
function agentFlags({ maxAgents, source, otherSessions, sizing } = {}) {
  if (!Number.isInteger(maxAgents)) return '';
  return ` --max-agents ${maxAgents} --agent-source ${source || 'unrecorded'}${Number.isInteger(otherSessions) ? ` --other-sessions ${otherSessions}` : ''}${sizing ? ` --agent-sizing ${encodeAgentSizing(sizing)}` : ''}`;
}

/**
 * The sizing arithmetic (#4634) as one shell-safe word for `--agent-sizing`:
 * `<cores>:<free GiB>:<pid>=<agents>,<pid>=u` — `u` an unreadable run record,
 * `none` no session counted, `uncounted` the registry unread.
 */
function encodeAgentSizing({ cpuCores, freeGiB, counted }) {
  const sessions = !Array.isArray(counted) ? 'uncounted'
    : counted.length ? counted.map((c) => `${c.pid}=${c.unreadable ? 'u' : c.agents}`).join(',') : 'none';
  return `${cpuCores}:${freeGiB}:${sessions}`;
}

/** One `<pid>=<agents>` or `<pid>=u` entry of --agent-sizing; null for anything else. */
function decodeSizedSession(entry) {
  const [pid, agents, ...rest] = entry.split('=');
  if (rest.length || !/^\d+$/.test(pid)) return null;
  if (agents === 'u') return { pid: Number(pid), agents: 1, unreadable: true };
  return /^\d+$/.test(agents || '') ? { pid: Number(pid), agents: Number(agents) } : null;
}

/** encodeAgentSizing's inverse; null for anything else. */
function decodeAgentSizing(text) {
  const [cores, free, sessions, ...rest] = String(text).split(':');
  const gib = Number(free);
  if (rest.length || !/^\d+$/.test(cores) || !free || !Number.isFinite(gib) || gib < 0 || !sessions) return null;
  const counted = sessions === 'uncounted' ? null : sessions === 'none' ? [] : sessions.split(',').map(decodeSizedSession);
  if (counted && counted.includes(null)) return null;
  return { cpuCores: Number(cores), freeGiB: gib, counted };
}

const RUN_RECORD_REMOVAL = `${GATE_CLI} clear-run --run-record`;
const END_RUN_NOTE = `Print report, then run \`${RUN_RECORD_REMOVAL}\`: the run has halted.`;
/**
 * #4634: the one place a step text that says the run halts or STOPs is made to
 * name the run record's removal, since a halt the parent takes from an
 * instruction passes no script that removes it. "halted" reports a past event.
 * A halt handed to next-steps is left alone: the halt step it prints names the
 * removal (END_RUN_NOTE), and the note would break the #3280 size bound.
 */
const RUN_END_NOTE = `On a halt or STOP, run \`${RUN_RECORD_REMOVAL}\`.`;
const HANDED_TO_NEXT_STEPS = 'it halts the run — and execute the steps it prints.';
const saysRunEnds = (text) => /halt(?!ed)|\bSTOP\b/i.test(text.split(HANDED_TO_NEXT_STEPS).join(''));
const namingRunEnd = (text) => (saysRunEnds(text) && !text.includes(RUN_RECORD_REMOVAL) ? `${text} ${RUN_END_NOTE}` : text);
const namingRunEndIn = (step) => ({
  ...step,
  ...Object.fromEntries(['instruction', 'onFailure'].filter((k) => typeof step[k] === 'string').map((k) => [k, namingRunEnd(step[k])])),
});
const RECLAIM_NOTE = 'Exit 0 → merge-back has reclaimed each merged member (its envelope\'s reclaimed and kept); the teardown step reports them.';
/**
 * #4530: a merge onto another session's commit is reported, not halted on —
 * the commits (external), each file both sides changed and the members whose
 * suites the post-merge pass re-runs (conditional § Step 3 names the rest).
 * Short: every batch's merge-back repeats it (#3280 size bound).
 */
const EXTERNAL_NOTE = 'Report its externalReport when present (#4530).';

/**
 * Parent step kinds that carry no `instruction`, each with the reason (#3158).
 * Every other parent step names what to run: a live run met a `teardown` step
 * that named nothing, found no entry point, and fell back to
 * `git worktree remove` — the call worktree-teardown.js exists to replace.
 * `kind: 'step'` entries are rule 08's own step ids and need none either;
 * any other id carries an instruction.
 */
const STEP_INSTRUCTION_EXEMPT = Object.freeze({
  spawn: 'Carries its own Agent request (description, isolation, prompt, and model and effort when the project overrides them, #4553); the parent passes it to the Agent tool unchanged, so there is nothing else to run.',
  'review-skip': 'Carries its reason (--no-review); the parent reports the skip, and Tier 3 is not run, so there is nothing to invoke.',
  'gate-stop': 'Records that the Review-State Gate stopped this member; nothing runs for it, which is the point of the step.',
  excluded: 'Records a member the selection review gate excluded before any spawn (#3846); nothing runs for it, and the run report names it.',
  'not-started': 'Records a member whose worktree could not be created, with its path and error; the parent reports it and runs nothing for it.',
  report: 'Carries its own text, the Sub-issue → In Review line the parent prints.',
  stop: 'Rule 08 Step 6 defines the STOP sequence: prune, report, event 2, STOP.',
  summary: 'Rule 08 Steps 6 and 6a define the run summary — the nonstop summary; `repeats` names what it repeats.',
});

/**
 * What `/work --nonstop` does with each failure (#4035): FIX it (bounded by
 * `nonstopFixes.attempts`, counted by announce-ledger.js `fix-attempt`),
 * RETRY it ONCE, or HALT. Without --nonstop the end-of-run sweep is FIX class
 * too (#4536); every other failure stops the run. The conditional spec's § Step 6 table is this list in prose, and a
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
 * The Step 6a post-run audit (#4529): every epic and branch tracker run ends
 * with it, flag or not, after the run-level Step 4f and before the run
 * report. A selection has no tree root, so it has none. `finishOnly` and
 * `carried` name the members whose Review-State Gate decision an earlier
 * invocation recorded (audit 6). The conditional file § Step 6a carries the
 * rest: audit (3)'s per-member coverage skill and the blocking rules.
 *
 * @param {{members: number[], finishOnly?: number[], carried?: number[]}} input
 * @returns {object} A parent step
 */
function auditStep({ members, finishOnly = [], carried = [] }) {
  const ids = (list) => list.join(',');
  const flags = `${finishOnly.length ? ` --finish-only ${ids(finishOnly)}` : ''}${carried.length ? ` --carried ${ids(carried)}` : ''}`;
  return {
    kind: 'audit', step: '6a', owner: 'parent', scope: 'run', members: [...members],
    // Short: the conditional § Step 6a carries the rest (#3280 size bound).
    instruction: `Post-run audit (conditional § Step 6a): \`node .claude/scripts/shared/nonstop-audit.js --issue <root> --processed ${ids(members)}${flags}\`.`,
  };
}

/**
 * The run-level Step 4f (#3202), on every run of two or more members
 * (#4536): one full sweep over every processed member after the last one,
 * FIX class (#4035). It records its verdict on the tracker, pass or fail, as
 * work-preamble.js buildSweepVerdictMarker, the record /done reads before it
 * pushes. A halt from its fix loop leaves every processed member in_review
 * and unswept: `onHalt` carries those members, the tracker marker to post and
 * the resume command, which `onFailure` names rather than repeats (#3280 size
 * bound).
 *
 * @param {{members: number[], slots?: number|null, resume: string}} input
 * @returns {object} A parent step
 */
function runSweepStep({ members, slots = null, resume, stateFile = null }) {
  const marker = buildUnsweptMarker(members);
  return {
    kind: 'step', step: '4f', owner: 'parent', scope: 'run', cwd: 'tracker', members: [...members],
    failureClass: 'fix', ...(slots ? { fixSlots: slots } : {}),
    instruction: `One full sweep over the changed files of these members and any context.unswept one, on the tracker: \`test-runner.js sweep --files <those files and regenerated paths> --deferred <the deferred-suites step's cannotNarrow ids>\`. Pass or fail, post on the tracker buildSweepVerdictMarker({ verdict, issues: [${members.join(', ')}], failing, tree, suites }) (work-preamble.js); once it passes, also post \`${buildUnsweptMarker([])}\` if an earlier halt left an unswept marker.`,
    onFailure: `${sweepFixOnFailure({ slots })} A halt from this loop (unattributable, or its attempts exhausted) leaves these members in_review and unswept: report Not swept, post onHalt.marker on the tracker, and resume with onHalt.resume once a Refs #N fix makes the sweep pass.${stateFile ? ` Record the halt first: run \`${ORCH_CLI} next-steps --state ${stateFile} --halted\`, so add #N to work does not read the halted run as finished (#4537).` : ''} On that halt also run \`${GATE_CLI} clear-run --run-record\`.`,
    onHalt: { unswept: [...members], marker, resume },
  };
}

/**
 * The per-member gate instructions, emitted once per run (#3280). A step
 * carrying `template` and `params` is read through instructionOf(); repeating
 * this text for every member made it half the preamble envelope. `{{n}}` is
 * the member; `{{tip}}` the tracker tip its range starts at (its own
 * worktree's — #3274); `{{siblings}}` and
 * `{{unswept}}` are pre-rendered flag lists.
 */
const MEMBER_TEMPLATE_TEXTS = {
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
    // #4410: a valid result stages the self-check layer, stamped with <root>'s invocation.
    + "Else run node .claude/scripts/shared/lib/subagent-result.js validate --role idpf-implementer --file .tmp-gate-{{n}}-member.json --work-root <root>. "
    // #4150: respawnable false is a setup failure; warnings name an unchecked selfCheck.
    + "ok: false → #{{n}}'s error: hold merge-back; re-spawn unless respawnable false (fix setup); siblings continue. Report warnings. Report a layerRecordWarning. "
    // #4137: an early return carrying scopeRequest has no commits, which Tier 1
    // fails, so it is routed here, before Tier 1.
    + "scopeRequest → before Tier 1: node .claude/scripts/shared/lib/concurrent-orchestration.js scope-request --issue {{n}} --file .tmp-gate-{{n}}-member.json; act on askUser, then next.",
  // #3500: applies to every spawn step of the run.
  'spawn-not-found': require('./subagent-fallback.js').withFallback({ subagent_type: 'idpf-implementer' }).onNotFound,
  'gate-tier1': `Run \`${GATE_CLI} tier1 --issue {{n}} --branch <#{{n}}'s wt/* branch> --worktree <#{{n}}'s worktree path> --tracker-tip {{tip}} --out .tmp-gate-{{n}}-tier1.json\` — it writes the Tier 1 document itself (#3225); record the sha256 its envelope's out reports, and do not redirect stdout into that file. Exit 1 is a Tier 1 failure: carry it to the outcome step, never merge past it.`,
  'gate-tier2': 'Read every file in .tmp-gate-{{n}}-tier1.json tier2.files, file by file, against #{{n}}\'s acceptance criteria, as tier2.instruction says. Record the read as pass or fail with the file and line of anything no AC asks for; the direct-work exemption never applies. Then, before the Tier 3 snapshot: node .claude/scripts/shared/lib/merge-back-gate.js record-layer --issue {{n}} --work-root <root> --layer sub-agent-review, one --finding "<file:line — what>" per mismatch, else --none (#4406); the snapshot and outcome refuse until it is recorded, and --none is never assumed (#4410).',
  'gate-tier3': `Run \`${GATE_CLI} tier3-plan --issue {{n}} --tracker-tip {{tip}} --branch <#{{n}}'s wt/* branch>\`. tier3.skipped → report tier3.message (Tiers 1–2 still decide). tier3.restamp → record its note and run it after merge-back, before the post-merge pass (#4233): the member's minimize record is the parent's to stamp. Otherwise run \`${GATE_CLI} tree-snapshot --out .tmp-gate-{{n}}-tree-before.txt --clear .tmp-gate-{{n}}-tier3.json --member {{n}} --work-root <root>\` (it clears an earlier review) and record its sha256, then spawn the reviewer Agent in slot {{slot}} as tier3.request.subagent_type, tier3.request.description as its description, with tier3.request.prompt exactly, and tier3.request.model and tier3.request.effort when present (#4553) (not found → tier3.request.onNotFound) — never the implementer's summary. The reviewer writes its own review to .tmp-gate-{{n}}-tier3.json (#3204); never re-word it. \`outcome --post-comment\` posts the comment; write no root file. A change in the running members' \`runPaths\` but this member's review, snapshot or a sibling's gate files fails Tier 3 (#3220); one outside is reported as \`external\`, not failed.`,
  // #4250: --work-root is fixed template text, so every outcome step carries
  // it — outcome counts the member's fix record in the run
  // root's /work invocation, which is never recorded under a member issue.
  'gate-outcome': `Run \`${GATE_CLI} outcome --issue {{n}} --work-root <root> --worktree <#{{n}}'s worktree path> --branch <#{{n}}'s wt/* branch> --tier1 .tmp-gate-{{n}}-tier1.json --tier1-sha <sha256 from #{{n}}'s tier1 --out envelope> --tier3 .tmp-gate-{{n}}-tier3.json --tree-before .tmp-gate-{{n}}-tree-before.txt --tree-before-sha <sha256 from #{{n}}'s tree-snapshot envelope> --classifications .tmp-gate-{{n}}-classifications.json --classifications-sha <sha256 from the hash --file .tmp-gate-{{n}}-classifications.json envelope>{{siblings}}{{ledger}}{{unswept}}{{selection}}{{state}} --post-comment\` (decideOutcome; write the classifications first, as conditional § Step 4g directs (#4340): at or above the rubric's file threshold is filed, the rest logged; \`--no-review\` for the three Tier 3 flags if it was skipped; \`--fix-cycles <send-findings.fixCycle>\` on the re-run). <root>: the issue the run's work-invocation is recorded under — epic or tracker, a selection's tracker, never a member (#4250). A run ledger worktree spawned or torn down mid-review is tier3.runWorktrees, not a failure; an unledgered \`.tmp-wt-*\` still fails (#3729). action merge → it posted: report posted.url (postError → re-run; never a file); send-findings → SendMessage it to the same implementer (worktree intact), re-run every tier once — one fix cycle; re-review → a reviewer-process failure (#3222), not a fix cycle: when it carries outsideContract (#3226), first report and clear those paths — remove or restore this run's writes; another session's path clears when it settles, never by deleting or reverting it — and never re-snapshot over them; then run \`${GATE_CLI} tree-snapshot --out .tmp-gate-{{n}}-tree-before.txt --clear .tmp-gate-{{n}}-tier3.json\` again, re-spawn the reviewer in slot {{slot}} (same tier3.request.prompt, and tier3.request.model and tier3.request.effort when present), tier3.request.description as its description, and re-run this outcome with the new sha and \`--review-retries 1\` (a second halts); scopeRecovery: tier3-plan first, no \`--review-retries\`; halt → print report and any stateWarning (the run state was not marked ended, #4545) or runRecordWarning: the --nonstop halt, worktree kept, never merged. After compaction add \`--resumed\`: the re-run IS the cycle.`,
  // #4410: a spawned member's Step 5 — the in_review move waits for the Step 4
  // re-read its posted merge comment shows. #4434: exit 2 is a usage error,
  // so the text names every non-zero exit as a refusal.
  // #4549: rule 08 Step 4h for a member, once the run is under way (midRun).
  // Its reviewer takes {{slot}}, the slot the member freed at merge-back: the
  // batch's steps come before this call's spawns, so the run stays in --agents.
  'review-recheck': `Rule 08 Step 4h at the midRun shape: run \`node .claude/scripts/shared/review-state.js --issue {{n}}\` and report its signals.changed. stale-reviewed, unless the run's --unreviewed waives it (the summary names #{{n}} as waived) → spawn one idpf-issue-reviewer from \`node .claude/scripts/shared/lib/issue-reviewer-brief.js --issue {{n}} --stale\` in slot {{slot}}, the slot #{{n}} freed, and wait for it before any later step of this call: no status move; reviewed → Step 5; pending (findings-pending, /resolve-review #{{n}}) or a failed review → halt before #{{n}}'s Step 5: print the halt, then run \`${ORCH_CLI} next-steps --state <stateFile> --halted\` and \`${GATE_CLI} clear-run --run-record\`.`,
  'in-review-check': `First run \`${ORCH_CLI} layer-check --issue {{n}} --work-root <root>\`: any non-zero exit refuses the in_review move: exit 1 until you run the record-layer command it names (--none only if your re-read found nothing) and re-check; exit 2 is a malformed call.`,
};
const MEMBER_TEMPLATES = Object.freeze(Object.fromEntries(Object.entries(MEMBER_TEMPLATE_TEXTS).map(([id, text]) => [id, namingRunEnd(text)])));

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
    instruction: `Run /fw-minimize-files ${source} through the Skill tool in the parent — a generative regeneration of its Stage 1 and Stage 2 outputs, never a script, a hand edit or a \`record\` stamp; a failed regeneration halts the run. Carry the paths it rewrote into regenerateAfterSkills and the regenerated-commit step. Do the same for any other CommandsSrc/ source a member's diff touched that no member declared.`,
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
    // #4403: the brief is shared with a single-issue run, so each Tier 1 claim
    // names the --concurrent case; since #4530 a single issue passes Tier 1 too.
    if (tier1.length > 0) lines.push(`Under \`--concurrent\`, Tier 1 fails a member whose commits touch a derived command output: ${list(tier1)}; a single-issue run's Tier 1 fails it too, and the parent's Step 4d regeneration overwrites it.`);
    if (conditional.length > 0) lines.push(`Under \`--concurrent\`, Tier 1 fails a member whose commits touch ${list(conditional)} only when the same commits also touch a \`CommandsSrc/\`, \`.claude/commands/\` or \`.min-mirror/Templates/commands/\` path — leave it untouched either way: the parent's Step 4d regeneration writes it.`);
    if (sidecars.length > 0) lines.push(`Under \`--concurrent\`, Tier 1 does not check ${list(sidecars)} — nothing at merge-back fails an edit to them, so leave them untouched yourself: the parent's Step 4d regeneration rewrites them.`);
  } else if (declaredScope.length > 0) {
    lines.push(...declaredScope.map((p) => `- \`${p}\``));
  }
  if (declaredScope.length > 0) {
    // #3272: a path outside this list is reported, not refused — except one
    // another member of the group also changed, which halts its merge-back.
    // #4530, #4539: a single-issue run has no group, but it passes the
    // Merge-Back Review Gate, whose merge comment reports the path.
    lines.push('Change only these paths. Under `--concurrent`, a path outside them is reported in the merge comment, and if another member of your group also changes it, the merge-back halts; '
      + 'on a single-issue run, the Merge-Back Review Gate\'s merge comment reports it too.');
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
  // #4742: members added whole-tree runs and reran commands after small edits.
  lines.push('Add no whole-tree test, lint or build run beyond the commands this brief and those plans name, and rerun none on an unchanged tree. '
    + 'After a comment-only edit, rerun only the formatting and lint checks among them; the run before return below still runs last.');
  lines.push('');

  // #4134: the merge-back gate's Tier 1 selection, run by the member first, so
  // a failure Tier 1 would find is fixed in the worktree rather than spending
  // the gate's fix cycle. One named command, never a restatement of Tier 1.
  lines.push('### Tier 1 tests before return');
  lines.push(`Once every AC is committed, from your worktree root run \`node ${testRunner} tier1 --files <every file your branch changed>\` — `
    + 'the test selection the merge-back gate\'s Tier 1 runs on your branch under `--concurrent` and on a single-issue run alike. It must pass before you write your result: fix a failure in a `Refs` commit and run it again. '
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
    + 'The parent\'s Tier 3 diff review, under `--concurrent` and on a single-issue run alike (where Step 4g reviews only the commits outside its range: added after merge-back, or already on the branch before your worktree was cut), still runs unchanged: this self-check is cheaper, not a replacement.');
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
 *   subagent-fallback.js `withFallback` adds (#3500); nextSteps strips it into a run template.
 */
function buildSpawnRequest({ issue, title, acceptanceCriteria, tddChecklist, root, description, proposedSolution, declaredScope, briefPath, briefContext, verificationMode, resume } = {}) {
  // A typed request carries the parent's fallback step (#3500), and the
  // project's framework-config.json agents override when one is set (#4553);
  // the description names the resolved model and effort (#4560).
  const { withFallback } = require('./subagent-fallback.js');
  const { withAgentOverride, spawnLabel } = require('./agent-override.js');
  const rootPath = normalizeRoot(root);
  const base = { description: `Work #${issue}: ${title || `#${issue}`} ${spawnLabel('idpf-implementer', rootPath)}`, subagent_type: 'idpf-implementer', isolation: 'worktree' };
  if (briefPath) {
    return withAgentOverride(withFallback({
      ...base,
      // Short on purpose: it is repeated per spawn in the run envelope (#3280).
      prompt: `Implement #${issue} in this worktree: read your brief at ${briefPath} first and follow it.`,
      briefPath,
    }), rootPath);
  }
  return withAgentOverride(withFallback({ ...base, prompt: buildMemberBrief({ issue, title, acceptanceCriteria, tddChecklist, root, description, proposedSolution, declaredScope, briefContext, verificationMode, resume }) }), rootPath);
}

/**
 * Every spawned member's brief, for the preamble to write (#3280): each
 * layer member and, since #4528, each run-last tail member. `nextSteps` stays
 * pure; the caller owns the disk. A missing root throws (#3576), as
 * briefPathOf does: a brief file needs a root to live under.
 *
 * @returns {Array<{issue: number, path: string, text: string}>}
 */
function memberBriefs({ plan = {}, members = {}, tddChecklist = null, root, briefContext = null, verificationMode = null } = {}) {
  if (normalizeRoot(root) === null) throw new Error('memberBriefs: a project root is required to place the brief files');
  const layers = Array.isArray(plan.layers) ? plan.layers : [];
  const tail = (Array.isArray(plan.tail) ? plan.tail : []).map((t) => t.number);
  return [...layers.flat(), ...tail].map((n) => ({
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
 * inline in the main session (#3882, #4527). With an Agent tool every run
 * spawns — a single issue and every member of a multi-issue run; nothing
 * opts a run out, so an `inline` input (the removed `--inline` flag, #4526)
 * changes nothing. Only a session with no Agent tool is inline, and says so
 * (`notice`). No config key decides it.
 *
 * @param {{inline?: boolean, agentAvailable?: boolean}} [input]
 * @returns {{path: 'spawn'|'inline', reason: 'default'|'no-agent-tool', notice: string|null}}
 */
function decideImplementationPath({ agentAvailable = true } = {}) {
  if (agentAvailable === false) return { path: 'inline', reason: 'no-agent-tool', notice: NO_AGENT_NOTICE };
  return { path: 'spawn', reason: 'default', notice: null };
}

/**
 * The issues a /work run with no concurrent plan hands to idpf-implementer
 * (#3882): a standard issue is its own target; an epic or branch tracker
 * works every remaining sub-issue (#4527 — no one-per-invocation STOP), so a
 * one-member tree yields one target. `nonstop` no longer changes the set.
 */
function implementerTargets({ type = 'standard', issue, order = [] } = {}) {
  if (type === 'epic' || type === 'branch') {
    return Array.isArray(order) ? [...order] : [];
  }
  return [issue];
}

/**
 * The Merge-Back Review Gate's tiers for a single issue's implementer (#4530):
 * the run templates a member of a run of two or more issues follows, rendered
 * for issue `n` with no siblings, slot 1 and the run root in place of
 * `<root>`. The tracker tip is the branch's current tip: Tier 1's range starts
 * at the member branch's merge base (memberBase), so another session's commit
 * on the branch is never counted as the member's.
 */
function singleIssueGateText(n, workRoot) {
  const tip = '<the current tip: git rev-parse HEAD>';
  const render = (template, params) => instructionOf({ template, params }).split('--work-root <root>').join(`--work-root ${workRoot}`);
  return `Tier 1: ${render('gate-tier1', { n, tip })} `
    + `Tier 2: ${render('gate-tier2', { n })} `
    + `Tier 3 (--no-review → skipped and reported, as a member's is; workReview off → tier3-plan's skip): ${render('gate-tier3', { n, tip, slot: 1 })} `
    + `Outcome: ${render('gate-outcome', { n, slot: 1, siblings: '', unswept: '' })}`;
}

/**
 * What the parent does when a non-concurrent implementer returns (#3882). The
 * result is copied and validated as a member's is (`member-result`). Since
 * #4530 the issue then passes the Merge-Back Review Gate's three tiers and
 * merges back through the same `merge-back` step a member of a run of two or
 * more issues takes (`mergeBack`: `git merge --no-ff` onto the branch's
 * current tip, its conflict, refusal and external-commit handling, then its
 * reclaim) — never a fast-forward-only merge or a rebase. `workRoot` is the
 * issue /work was given (#4429): rule 08 Step 1 records the run's
 * work-invocation under it, so an epic or branch sub-issue's layer record is
 * stamped with that invocation, and its Step 4 re-read and Step 4g check name
 * the same root. Since #4539 Tier 3 is the issue's one diff review: Step 4g's
 * review-plan reports the tier3-reviewed skip, or reviews only the commits
 * outside Tier 3's range (added after merge-back, or on the branch before the
 * worktree was cut).
 */
function implementerOnReturn(n, workRoot = n, agents = null) {
  return `On #${n}'s return: rm -f .tmp-gate-${n}-member.json, then cp "<#${n}'s worktree path>/.tmp-gate-${n}-member.json" .tmp-gate-${n}-member.json and run node .claude/scripts/shared/lib/subagent-result.js validate --role idpf-implementer --file .tmp-gate-${n}-member.json --work-root ${workRoot} `
    + `— a failed copy or ok: false is #${n}'s error: no merge-back, the worktree and brief kept for a re-spawn unless respawnable false (fix setup). Report warnings. Report a layerRecordWarning. `
    // #4406, #4410: the result file, removed below, is the only place selfCheck
    // exists; validating it stages the layer, so no separate step records it.
    + `A valid result stages its self-check layer (#4410), stamped with #${workRoot}'s /work invocation; Step 4's re-read records as record-layer --issue ${n} --work-root ${workRoot} --layer step-4-reread before Step 4g, whose review-outcome --work-root ${workRoot} refuses without it (conditional file § Step 4g). `
    // #4403: no per-commit read here — Step 4 re-reads every changed file and
    // Tier 3 reviews the branch diff, so a read on return repeated both.
    + `The Sub-Agent Review Gate on this path is Tier 2's file-by-file read below, Step 4's re-read of every changed file and Tier 3's diff review of the branch, each against #${n}'s acceptance criteria — no per-commit read on return. `
    + 'A non-empty unfinished is acted on before merge-back (a scope concern: STOP → REPORT → ASK). '
    // #4530: the single issue passes every tier a member of a run of two or
    // more issues passes, through the same templates, before it merges back.
    + `Then the Merge-Back Review Gate, all three tiers, exactly as a member of a run of two or more issues passes it (#4530). ${singleIssueGateText(n, workRoot)} `
    // #4530: the same merge-back step as a member (mergeBack), never --ff-only.
    // #4479: worktree-teardown.js never deletes the branch, so merge-back's
    // reclaim, which tears down through it and runs git branch -d, does.
    + `Outcome merge → merge back on the current branch: \`${GATE_CLI} merge-back --tracker <the current branch> --epic ${workRoot} --member ${n}:<#${n}'s wt/* branch>:<#${n}'s worktree path>${agentFlags(agents || {})}\` — git merge --no-ff onto the branch's current tip with a merge commit, never a fast-forward-only merge and never a rebase. `
    + `Exit 0 → it has reclaimed the worktree: torn down through worktree-teardown.js (never git worktree remove), the now-merged branch deleted with git branch -d (never -D, so an unmerged branch is refused, not lost) and its scratch cleared; a reclaim that refuses or fails is listed in kept — the worktree and branch kept, its reason reported, nothing forced. `
    + 'Report its externalReport when present: another session\'s commits on the branch, named as external, never a failure, each file both sides changed with that commit, and that Step 4f re-runs the suites on the merged tree, reusing no earlier result. '
    + `Exit 1 → print its report and halt: a conflict git cannot complete is aborted, and a merge that would overwrite uncommitted changes at the root is refused — nothing merged for #${n}, the worktree and branch kept, the files named. `
    // #4539: Tier 3 is #n's diff review; Step 4g reviews only what came after.
    + `Tier 3 is #${n}'s one diff review (#4539): once outcome admits the merge it records the reviewed tip (tier3Reviewed), and Step 4g's review-plan --issue ${n} --work-root ${workRoot} reports the skip tier3-reviewed, naming Tier 3 — then record Step 4's re-read with --post-comment — or reviews only the Refs #${n} commits outside Tier 3's range — added after merge-back (a Step 4c/4f fix) or already on the branch before the worktree was cut; a skipped Tier 3 leaves no record, so Step 4g reviews in full. `
    + `Then rm -f .tmp-gate-${n}-member.json and the brief. `
    // #4634: this path has no run-clear step, so the run record goes by command.
    + `At this run's Step 6 STOP, or on any halt, run \`${GATE_CLI} clear-run --run-record\`.`;
}

/**
 * One `idpf-implementer` spawn per worked issue for a /work run with no
 * concurrent plan — a single issue or a one-member tree (#3882, #4527), reusing the `--concurrent` brief and request builders. The
 * request carries `model` and `effort` only when the project's
 * framework-config.json `agents` override sets them (#4553); otherwise the
 * agent definition's frontmatter decides. Each entry is `{ issue, request, brief, onReturn }`; `brief` is
 * the `{ path, text }` the caller writes (null without a root — the brief is
 * then inline in the prompt). Pure: the caller owns the disk.
 *
 * @param {object} input
 * @param {'standard'|'epic'|'branch'} [input.type]
 * @param {number} [input.issue] - The issue /work was given.
 * @param {number[]} [input.order] - The remaining sub-issues, in processing order (epic/branch).
 * @param {object} [input.members] - Per-issue brief data, keyed by number (title, acceptanceCriteria, description, proposedSolution, declaredScope, and on a re-spawn resume { coveredAcs, commits }).
 * @param {string|null} [input.verificationMode] - resolveVerificationModeDetail().mode, resolved once by the parent.
 * @param {{maxAgents?: number, source?: string, otherSessions?: number|null}|null} [input.agents] - The run's agent count (#4542): each onReturn's merge-back command passes it, so a halt report prints the Agents line.
 * @returns {Array<{issue: number, request: object, brief: {path: string, text: string}|null, onReturn: string}>}
 */
function buildImplementerRequests({ type = 'standard', issue, order = [], members = {}, tddChecklist = null, root = null, briefContext = null, verificationMode = null, agents = null } = {}) {
  const rootPath = normalizeRoot(root);
  return implementerTargets({ type, issue, order }).map((n) => {
    const resume = (members[n] && members[n].resume) || null;
    const input = { issue: n, title: titleOf(members, n), acceptanceCriteria: acsOf(members, n), tddChecklist, root, ...briefDataOf(members, n), briefContext, verificationMode, resume };
    const brief = rootPath !== null ? { path: briefPathOf(root, n), text: buildMemberBrief(input) } : null;
    return { issue: n, request: buildSpawnRequest({ ...input, ...(brief ? { briefPath: brief.path } : {}) }), brief, onReturn: implementerOnReturn(n, Number.isInteger(issue) ? issue : n, agents) };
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
 * A member's Merge-Back Review Gate steps (#3130, #3141), the same four for
 * every member (#4434): Tier 1, Tier 2, the Tier 3 reviewer spawn — or its
 * reported skip under `--no-review` — and the outcome. Each step carries its
 * run-level template id and params (#3280), rendered by instructionOf(); the
 * per-member files are .tmp-gate-<n>-*, so the steps hand results on and the
 * startup sweep reclaims them (#3158). The reviewer takes the slot its
 * implementer freed, so a run never holds more than --agents agents.
 *
 * @param {number} n - the member
 * @param {object} opts
 * @param {object} [opts.where] - extra fields every step carries; `{}` under the rolling schedule
 * @param {number} opts.slot
 * @param {string} opts.tip - the tracker tip its Tier 1 range starts at
 * @param {boolean} [opts.noReview]
 * @param {string} opts.siblings - the pre-rendered ` --sibling` flags
 * @param {string|null} [opts.ledgerFile]
 * @param {string|null} [opts.stateFile] - the run state, passed as outcome's --state (#4545)
 * @param {string} opts.unswept - the pre-rendered ` --unswept` flags
 * @param {string} opts.selectionFlags - the ` --selection` flag, or ''
 * @returns {object[]}
 */
function memberGateSteps(n, { where = {}, slot, tip, noReview = false, siblings, ledgerFile = null, stateFile = null, unswept, selectionFlags }) {
  const at = { owner: 'parent', issue: n, ...where };
  return [
    { kind: 'step', step: 'gate-tier1', ...at, template: 'gate-tier1', params: { n, tip } },
    { kind: 'step', step: 'gate-tier2', ...at, template: 'gate-tier2', params: { n } },
    noReview
      ? { kind: 'review-skip', step: 'gate-tier3', ...at, reason: 'no-review' }
      : { kind: 'review-spawn', step: 'gate-tier3', ...at, slot, template: 'gate-tier3', params: { n, tip, slot } },
    // The outcome (#3141): merge with a findings comment, or exactly one fix
    // cycle back to the same implementer, or a halt.
    {
      kind: 'gate-outcome', step: 'gate-outcome', ...at, template: 'gate-outcome',
      // #4545: --state, so an outcome halt marks the run state ended.
      params: { n, slot, siblings, ...ledgerParam(ledgerFile), unswept, ...selectionParam(selectionFlags), ...(stateFile ? { state: ` --state ${stateFile}` } : {}) },
    },
  ];
}

/**
 * The worktree a halt keeps for member `n`, in the placeholder form the other
 * steps use, so the Resume line's "kept worktree" names it (#3938).
 */
const keptWorktree = (n) => ({ issue: n, worktreePath: `<#${n}'s worktree path>`, branch: `<#${n}'s wt/* branch>` });

/**
 * A halt step (#3140, #3846), one assembly for every halt (#4434): the
 * step's own `fields` and its haltReport. `moreFailed` (#3938) lists the
 * other members whose worktree creation failed, each read from
 * `failedCreation` for its half-made path; `keptMembers` the members whose
 * worktree the halt keeps. Every other haltReport argument is passed as given.
 *
 * @param {object} fields - the step's issue, reason, neverStarted, tailNotStarted, unswept, …
 * @param {object} report - haltReport's arguments, with `moreFailed` and `keptMembers` as issue numbers
 * @param {Map<number, {path?: string|null}>} [report.failedCreation]
 * @returns {object} A parent step
 */
function haltStep(fields, { failedCreation = new Map(), moreFailed = [], keptMembers = [], ...report } = {}) {
  // #4536: a halt that leaves members unswept carries the tracker marker to post.
  const unswept = Array.isArray(fields.unswept) ? fields.unswept : [];
  return {
    kind: 'halt', step: 'halt', owner: 'parent', failureClass: 'halt', ...fields,
    // #4634: a halted run is running no agents.
    instruction: END_RUN_NOTE,
    ...(unswept.length ? { unsweptMarker: buildUnsweptMarker(unswept) } : {}),
    report: haltReport({
      ...report,
      moreFailed: moreFailed.map((n) => ({ issue: n, worktreePath: (failedCreation.get(n) || {}).path || null })),
      worktreesKept: keptMembers.map(keptWorktree),
    }),
  };
}

/**
 * The rolling schedule (#3274; every multi-issue run since #4528): which
 * steps run next, given what has happened so far. A member starts as soon as
 * a slot frees and every member it depends on has merged back; the run-last
 * tail starts one member at a time once every other member has passed.
 *
 * The parent calls this after each recorded event and executes what it
 * returns. Run state (the parent records `merged` and `passed`; the rest is
 * carried over from the previous call's `state`):
 *   layers, dependsOn  — the plan's layer queues and in-plan dependencies;
 *   maxAgents          — slots; a member holds its slot from spawn until its
 *                        merge-back (its reviewer and fix cycle reuse it);
 *   agentSource, otherSessions — where maxAgents came from and the other
 *                        live sessions it was sized against (#4535), named
 *                        with it in the summary and this halt report;
 *   agentSizing        — the arithmetic of a sized count (#4634), shown there;
 *   started, slotOf    — members whose start sequence was emitted, and slots;
 *   merged             — members whose merge-back the parent recorded;
 *   batched, batches   — merged members already handed a post-merge batch;
 *   passed             — members whose batch the parent finished (in_review);
 *   stopped, notStarted — started members the Review-State Gate stopped, or
 *                        whose worktree could not be created ({issue, path,
 *                        error}); either halts the run (#3269);
 *   stateFile          — where the CLI keeps this state; named in the stop
 *                        and failed-creation instructions, and passed to
 *                        each merge-back (#4543), outcome and group-tier1
 *                        (#4545) command as --state;
 *   ended              — the end-of-run steps (or a halt) were emitted, or
 *                        merge-back (#4543), outcome or group-tier1 (#4545)
 *                        halted and marked it;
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
  // are never started, never counted, and never block a dependent.
  const excludedSet = new Set(Array.isArray(runState.excluded) ? runState.excluded : []);
  const order = layers.flat().filter((n) => !excludedSet.has(n));
  // #3301: finishOnly members are part of the run and count as passed once
  // finished, so T counts them too.
  // #3937: an excluded one is neither finished nor counted.
  const finishOnlyAll = (Array.isArray(runState.finishOnly) ? runState.finishOnly : []).filter((n) => !excludedSet.has(n));
  // #3888: the tail is counted from the first report — one denominator for
  // every report and halt in the run.
  const tail = (Array.isArray(runState.tail) ? runState.tail : []).filter((n) => !excludedSet.has(n));
  // #4272: a member carried as passed from before a rebuild (`carried`) is
  // in neither, yet counts in every report's processed — so it counts here too.
  const total = new Set([...order, ...finishOnlyAll, ...tail, ...passed]).size;
  const mergedSet = new Set(merged);
  const steps = [];
  const unsweptFlagsOf = (list_) => (list_.length ? ` ${list_.map((n) => `--unswept ${n}`).join(' ')}` : '');
  let unswept = unsweptFlagsOf(passed);
  // #4100: a selection run resumes with --issues over its members, never an excluded one.
  const resumeSelection = Array.isArray(runState.selection) ? runState.selection.filter((n) => !excludedSet.has(n)) : [];
  const selectionFlags = selectionFlag(resumeSelection);
  // #4537: issues added to the running run — members like any other, marked in the roster.
  const addedAll = (Array.isArray(runState.added) ? runState.added : []).filter((n) => !excludedSet.has(n));
  // #4552: with the run state on disk, a resume restores every one of them (carryFinishedMembers).
  const addedRestored = runState.stateFile ? addedAll : [];

  if (runState.ended) return { start: [], batch: null, steps, done: true, state: { ...runState } };

  // #4216: the command that records a member as passed — one wording for every
  // batch report and a stalled run's unpassed step.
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
    // #3861: a tail member the selection review gate excluded never starts,
    // and is never reported as not started; #4528: nor is a started one.
    const tailNotStarted = tail.filter((n) => !started.includes(n));
    steps.push(haltStep(
      {
        issue: halting, reason: failed ? 'worktree-creation-failed' : 'review-state-gate',
        neverStarted, tailNotStarted: [...tailNotStarted], unswept: [...passed],
      },
      {
        reason: `${cause}; never started: ${list(neverStarted)}`, processed: passed.length, total, unswept: passed, selection: resumeSelection,
        failed: { issue: halting, worktreePath: (failed && failed.path) || null, branch: null, files: [] },
        failedCreation, moreFailed: failedAll.slice(1),
        merged: [...merged], unmerged: started.filter((n) => !mergedSet.has(n) && n !== halting),
        tailNotStarted, keptMembers: kept, agents: agentsOf(runState),
        added: addedAll, addedNotStarted: addedAll.filter((n) => !started.includes(n)), restored: addedRestored,
      },
    ));
    return { start: [], batch: null, steps, done: true, state: { ...runState, ended: true, halted: true } };
  }

  // #3264: a resumed run's already-merged members are finished first, once —
  // never started, never spawned — and count as passed from then on.
  const finishing = !runState.resumeFinished ? finishOnlyAll : [];
  // #4549: a finish-only member never held a slot; its Step 4h reviewer takes
  // the lowest one no running member holds (the finish pass precedes any start).
  const freeSlot = lowestFreeSlot(started.filter((n) => !mergedSet.has(n) && !recordedPassed.includes(n)).map((n) => slotOf[n]));
  for (const n of finishing) {
    steps.push(resumeFinish(n));
    for (const sid of POST_WORK) if (sid !== '4f') steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n, ...recheckOf(sid, n, freeSlot) });
    steps.push({ kind: 'report', step: 'report', owner: 'parent', issue: n, text: `Sub-issue #${n}: ${titleOf(members, n)} → In Review (finished on resume)` });
  }
  // #4453: the flags follow the final `passed`, so every step this call issues
  // names the members the reconcile instruction does.
  if (finishing.length) { passed = [...passed, ...finishing]; unswept = unsweptFlagsOf(passed); }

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
    // #4549: each member's Step 4h reviewer takes the slot it frees here; one
    // with no recorded slot takes the lowest slot no running member holds.
    const freed = Object.fromEntries(fresh.map((n) => [n, slotOf[n]]));
    for (const n of fresh) delete slotOf[n];
    const spare = lowestFreeSlot(Object.values(slotOf).concat(Object.values(freed)));
    for (const n of fresh) if (!Number.isInteger(freed[n])) freed[n] = spare;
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
      instruction: `For every deferred-to-session entry the runner returned (deferredSkillInvocations in regeneration-runner.js), invoke that generator through the Skill tool in the parent before the batch continues — a script cannot run a Skill-invoked generator.${minimizeNote(commandSourcesOf(members, fresh, runState.touched || {}))} Then run regenerateAfterSkills({cwd, changedPaths}) over the paths they rewrote (#3272): it rebuilds what reads them, e.g. the extension registry, without deferring the skill again. Carry both sets of paths forward. A generator that fails halts the run, as at reconcile.`,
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
      instruction: `Run \`${GATE_CLI} batch-range ${fresh.map((n) => `--member ${n}`).join(' ')} --head <batch ${id}'s last commit: its last merge-back, or the regenerated-commit commit after it>\` with \`--base-of <N>=<tip>\` for every member started so far, in the order the tips were recorded; its base is the earliest worktree-creation tip among ${list(fresh)}. Then run \`${GATE_CLI} group-tier1${runState.stateFile ? ` --state ${runState.stateFile}` : ''} --base <earliest worktree-creation tip among ${list(fresh)}> --head <batch ${id}'s last commit> ${fresh.map((n) => `--member ${n}`).join(' ')} --group ${id}${priorFlags}${unswept}${selectionFlags} --epic <root>${runState.ledgerFile ? ` --ledger ${runState.ledgerFile}` : ''} [--own <the regenerated-commit sha> --regenerated <path> for each path it committed: the reconcile, deferred-skills and regenerateAfterSkills paths] [--own <sha>=<N> per 4d/4e commit] --defer-suites\` — Tiers 1–2 over this batch's own range: a later commit is outside it, and an earlier batch's members (--prior) are skipped, never failed. Then read every path in postMergeSet({memberDiffs, regenerated}) yourself (Tier 2). outcome.action halt, or a failed read, halts on the second-review-fail terms and runs \`${GATE_CLI} clear-run --run-record\`${runState.stateFile ? ` — print outcome.report (or the error) and any stateWarning: group-tier1 marks ${runState.stateFile} ended on its halt (#4545), and a stateWarning says the mark failed, so add #N to work can still read the run as in progress` : ''} (report any runRecordWarning); add --kept-worktree <path> for each worktree the teardown step kept, so the report names only those. Then, per member, record your Step 4 re-read in its posted merge comment: \`${GATE_CLI} record-layer --issue <N> --work-root <root> --layer step-4-reread\`, one --finding per mismatch, else --none, with --post-comment (#4406, #4410). ${WORKTREE_REPORT_NOTE} ${DEFER_SUITES_NOTE}`,
    });
    fresh.forEach((n, i) => {
      // #4410: a batch member was spawned, so its in_review move is checked.
      for (const sid of POST) steps.push({ kind: 'step', step: sid, owner: 'parent', issue: n, batch: id, ...(sid === '5' ? { template: 'in-review-check', params: { n } } : recheckOf(sid, n, freed[n])) });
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

  // Start members while a slot is free and their dependencies are done:
  // merged back, or passed (a finish-only or carried member never merges here).
  const passedSet = new Set(passed);
  const doneDep = (d) => mergedSet.has(d) || passedSet.has(d) || excludedSet.has(d);
  const running = started.filter((n) => !mergedSet.has(n) && !passedSet.has(n));
  // #4528: the run-last tail — members the plan could not prove safe — starts
  // one member at a time, and only once every other member and every tail
  // member before it has passed, so nothing runs or waits unpassed beside it.
  const nextTail = order.every((n) => passedSet.has(n)) ? tail.find((n) => !passedSet.has(n)) : undefined;
  const tailStartable = nextTail !== undefined && !started.includes(nextTail) && running.length === 0;
  const startable = (n) => !started.includes(n) && (dependsOn[n] || []).every(doneDep);
  const start = [];
  const used = new Set(running.map((n) => slotOf[n]));
  // #4117: a member spawned now branches from the current tip; while an
  // earlier batch's regenerated-commit is unrecorded, that tip may lack it.
  // The batch this call issues comes first in `steps`, so only earlier ones hold.
  const wouldStart = (running.length < maxAgents && order.some(startable)) || tailStartable;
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
    if (!startable(n)) continue;
    let slot = 1;
    while (used.has(slot)) slot += 1;
    used.add(slot);
    slotOf[n] = slot;
    start.push(n);
  }
  if (!unregenerated.length && tailStartable) {
    slotOf[nextTail] = 1;
    start.push(nextTail);
  }
  // #4528: every member — a lone runnable one and a tail member included — is
  // spawned in its own worktree; the parent never works one inline (#3342's
  // inline path is removed).
  const tailCauses = runState.tailCauses || {};
  for (const n of start) {
    started.push(n);
    const slot = slotOf[n];
    const tip = `<tip recorded when #${n}'s worktree was created>`;
    if (n === nextTail) {
      const c = tailCauses[n] || {};
      steps.push({
        kind: 'tail-start', step: 'tail-start', owner: 'parent', issue: n, ...(c.cause ? { cause: c.cause } : {}),
        instruction: `Report: #${n} is in the run-last tail${c.cause ? ` (${c.cause}: ${c.reason || 'no reason recorded'})` : ''} — the plan could not prove it safe beside the others, so it starts only now that every other member has passed, alone, in its own worktree through an agent.`,
      });
    }
    for (const sid of PRE_WORK) {
      steps.push({
        kind: 'step', step: sid, owner: 'parent', issue: n,
        ...(sid === 'review-state-gate' && runState.stateFile ? { instruction: `If this gate stops #${n}, run ${report(`--stopped ${n}`)} — ${HANDED_TO_NEXT_STEPS}` } : {}),
      });
    }
    steps.push({
      kind: 'spawn', step: 'spawn', owner: 'parent', issue: n, slot,
      request: stripFallback(buildSpawnRequest({ issue: n, title: titleOf(members, n), acceptanceCriteria: acsOf(members, n), tddChecklist, root, briefContext: runState.briefContext || null, verificationMode: runState.verificationMode || null, ...briefDataOf(members, n), ...(root && !runState.inlineBriefs ? { briefPath: briefPathOf(root, n) } : {}) })),
      ...(runState.ledgerFile ? { onSpawned: spawnRecord(runState.ledgerFile, n) } : {}),
      onReturn: 'member-result',
      ...(runState.stateFile ? { onFailure: `If #${n}'s worktree cannot be created, run ${report(`--not-started ${n}[=<half-made worktree path>]`)} — ${HANDED_TO_NEXT_STEPS}` } : {}),
    });
    steps.push({ kind: 'step', step: '3', owner: 'member', issue: n, suiteScope: 'worktree-parallel' });
    steps.push(...memberGateSteps(n, {
      slot, tip, noReview, siblings: ' --sibling <each other member running when the snapshot was taken>',
      ledgerFile: runState.ledgerFile, stateFile: runState.stateFile || null, unswept, selectionFlags,
    }));
    steps.push({
      kind: 'merge-back', step: 'merge-back', owner: 'parent', issue: n, order: [n],
      instruction: `When #${n}'s outcome is merge: on the tracker branch, run \`${GATE_CLI} merge-back --tracker <tracker branch> --member ${n}:<#${n}'s wt/* branch>:<#${n}'s worktree path>${holdTier1([n])}${unswept}${selectionFlags}${agentFlags(agentsOf(runState))}${runState.stateFile ? ` --state ${runState.stateFile}` : ''} --epic <root>${[...finishOnlyAll, ...order, ...tail].filter((k) => k !== n).map((k) => ` --run-issue ${k}`).join('')}\` onto the current tip. ${RECLAIM_NOTE} ${EXTERNAL_NOTE} Exit 1 → print report and any ${runState.stateFile ? 'stateWarning or ' : ''}runRecordWarning: a residual conflict halts the run, nothing later merges, every worktree is kept${runState.stateFile ? ` — merge-back marks ${runState.stateFile} ended (#4543), and a stateWarning says the mark failed, so add #N to work can still read the run as in progress` : ''}. Otherwise record #${n} as merged — with \`--touched ${n}=<path>\` for each CommandsSrc/ path in its Tier 1 scope.touched (#3998) — and call nextSteps again — its slot is free.`,
    });
  }

  // The run ends once every member, the run-last tail included, has passed
  // its batch: then the end-of-run steps.
  let ended = false;
  // #3888: a run that had members but nothing left to work once the excluded
  // ones were dropped is done too: it still prints its
  // summary and clears its run files. Only a run with no members never ends.
  const planned = layers.flat().length + (Array.isArray(runState.tail) ? runState.tail.length : 0) + (Array.isArray(runState.finishOnly) ? runState.finishOnly.length : 0);
  const done = planned > 0 && [...order, ...tail].every((n) => passed.includes(n));
  if (done && !batch && start.length === 0) {
    ended = true;
    // Nothing was worked when every member was excluded: no suite to run.
    if (total > 0) {
      steps.push({
        kind: 'deferred-suites', step: 'deferred-suites', owner: 'parent', serial: true,
        members: [...order, ...tail], scope: 'run-union', deferredReasons: ['exclusive', 'cannot-narrow'],
        instruction: 'Run no suite here: the run-level 4f runs the deferred set (deferredInvocations) and the sweep in one `test-runner.js sweep --files <changed> --deferred <cannotNarrow ids>` call, serially on the tracker, each command once (#4742). <changed> = the union of every member\'s changed files plus every reconcile step\'s regenerated paths; cannotNarrow = every suiteId a member\'s Tier 1 deferredSuites lists with reason cannot-narrow (#3159). Report that call\'s deferredSuites verdicts as this step\'s result, and name its deferredNotes: manualOnly, invalid, unmatchedExclusive, unmatchedCannotNarrow and every warning.',
      });
      steps.push(runSweepStep({ members: [...passed], slots: maxAgents, stateFile: runState.stateFile || null, resume: resumeCommand({ selection: resumeSelection, added: addedAll, restored: addedRestored }) }));
    }
    // #4272: members carried from before a rebuild of this state were gated
    // by an earlier invocation, so Step 6a's audit (6) is told which they are.
    const carried = (Array.isArray(runState.carried) ? runState.carried : []).filter((n) => passed.includes(n));
    const agentLine = agentCountLine(agentsOf(runState));
    // #4529: a tree run ends with the Step 6a post-run audit.
    const processedAll = [...passed];
    if (!Array.isArray(runState.selection) && processedAll.length > 0) {
      const finishOnlyHere = (Array.isArray(runState.finishOnly) ? runState.finishOnly : []).filter((n) => passed.includes(n));
      steps.push(auditStep({ members: processedAll, finishOnly: finishOnlyHere, carried }));
    }
    // #4537: the run report's roster marks each added issue; the end-of-run sweep above covered it as a member.
    const addedHere = addedAll.filter((n) => passed.includes(n));
    const addedNote = addedHere.length ? `${list(addedHere)} ${addedHere.length === 1 ? 'was' : 'were'} added mid-run: list ${addedHere.length === 1 ? 'it' : 'each'} in the roster marked "added mid-run" — the end-of-run sweep covered ${addedHere.length === 1 ? 'it' : 'them'} with every other member.` : '';
    const carriedNote = carried.length ? `${list(carried)} ${carried.length === 1 ? 'was' : 'were'} processed before this run state was rebuilt: keep ${carried.length === 1 ? 'it' : 'them'} in Step 6a's --processed and add \`--carried ${carried.join(',')}\` to nonstop-audit.js, so audit (6) reads ${carried.length === 1 ? 'its' : 'their'} Review-State Gate decision from the earlier invocation.` : '';
    const summaryNote = [carriedNote, addedNote].filter(Boolean).join(' ');
    steps.push({
      kind: 'summary', step: '6', owner: 'parent', processed: passed.length, repeats: ['leftover-worktrees'], fixes: FIX_LIST,
      // #4535: the run report names the agent count, its source and the other sessions.
      ...(agentLine ? { agentCount: agentLine } : {}),
      ...(carried.length ? { carried } : {}),
      ...(addedHere.length ? { added: addedHere } : {}),
      ...(summaryNote ? { instruction: summaryNote } : {}),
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
  const printed = steps.map(namingRunEndIn);
  if (batch) issued[`batch:${batch.id}`] = { batch, steps: printed.filter((s) => s.batch === batch.id) };
  for (const n of start) issued[`start:${n}`] = { start: [n], steps: printed.filter((s) => s.issue === n && s.batch === undefined) };

  return {
    start, batch, steps: printed, done: ended,
    state: { ...runState, started, slotOf, batched, batches, passed, issued, pendingTier1, ...(finishing.length ? { resumeFinished: true } : {}), ...(ended ? { ended: true, awaitingStop: true } : {}) },
  };
}

const list = (nums) => (nums.length ? nums.map((n) => `#${n}`).join(', ') : 'none');

/** Step 4h's template and params for member `n` in `slot` (#4549); nothing for any other step. */
function recheckOf(sid, n, slot) {
  return sid === '4h' ? { template: 'review-recheck', params: { n, slot } } : {};
}

/** The lowest slot number (from 1) not in `held` (#4549). */
function lowestFreeSlot(held) {
  const taken = new Set(held);
  let slot = 1;
  while (taken.has(slot)) slot += 1;
  return slot;
}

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
 * @param {string} label  'batch N'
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
    instruction: `Commit the paths the reconcile, deferred-skills and regenerateAfterSkills steps rewrote, and only those, as \`Refs #<root> — regenerate derived artifacts (${label})\`; <root> is the epic, or the branch tracker's own issue. Nothing rewritten → no commit; a failed commit halts the run.${record}`,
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

/**
 * The durable not-swept record a halt leaves on its tracker (#3270), as an
 * HTML comment line so it renders invisibly. Empty list → the clearing
 * marker. A halt report alone is a report, not a store. Every halt that
 * follows an in_review move posts it, on every run (#4536); work-preamble.js
 * re-exports it beside parseLatestUnswept.
 * @param {number[]} nums
 * @returns {string}
 */
function buildUnsweptMarker(nums) {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  return `<!-- unswept: ${sorted.length ? sorted.map((n) => `#${n}`).join(', ') : 'none'} -->`;
}

/**
 * The halt report's lines for issues added to the run (#4537): each is marked
 * "added mid-run", and one the run never started is listed as not started.
 * One wording for every halt report — nextSteps', mergeBack's and the gates'.
 */
function addedLines(added = [], addedNotStarted = []) {
  return [
    ...(added.length ? [`  Added mid-run: ${list(added)}`] : []),
    ...(addedNotStarted.length ? [`  Not started (added mid-run): ${list(addedNotStarted)}`] : []),
  ];
}

/** The halt report's "Not swept" line naming the in_review members the end-of-run sweep never reached. */
function unsweptLine(unswept) {
  // Every multi-issue run sweeps once after the last member (#3202, #4536),
  // so a halt leaves the processed members in_review and unswept; a resumed
  // run skips them. One wording for every halt that can follow them (#3223),
  // and the tracker marker a resumed run reads back as context.unswept.
  return `  Not swept (the end-of-run Step 4f never ran): ${list(unswept)} — run the declared verification set over their changes before /done; a resumed run skips in_review members. Post \`${buildUnsweptMarker(unswept)}\` on the tracker as a comment, so a resumed run sweeps them.`;
}

const AGENT_SOURCE_NOTE = Object.freeze({ flag: '--agents', probe: 'sized from this machine', default: 'the machine could not be read' });

/**
 * The run report's agent-count line (#4535): the run's agent count, its
 * source (`flag`, `probe` or `default`) and the other live sessions it was
 * sized against — null in `otherSessions` when they were not counted. One
 * wording for the end-of-run summary, nextSteps' halt report, a single-issue
 * run's Step 6 report (the preamble's `implementation.agentCount`) and a halt
 * mergeBack or createWorktrees reports — those carry no run state, so their
 * callers pass `agents`: the merge-back CLI takes it as options (#4542). A run state with
 * no recorded count (one written before #4535) gives no line.
 *
 * @param {{maxAgents?: number, source?: string, otherSessions?: number|null, sizing?: object|null}} input
 *   `sizing` (#4634) is resolveAgentCount's arithmetic; given, the line shows it.
 * @returns {string|null}
 */
function agentCountLine({ maxAgents, source, otherSessions, sizing } = {}) {
  if (!Number.isInteger(maxAgents)) return null;
  const src = source || 'unrecorded';
  const note = AGENT_SOURCE_NOTE[src] ? ` (${AGENT_SOURCE_NOTE[src]})` : '';
  const others = Number.isInteger(otherSessions) ? `${otherSessions} counted` : 'not counted';
  const arithmetic = sizing ? ` ${sizingArithmetic(sizing, maxAgents)}` : '';
  return `Agents: ${maxAgents} at once — source ${src}${note}; other sessions: ${others}.${arithmetic} The cap on agents of any kind: implementers, their reviewers and fix cycles share this cap.`;
}

/** How a sized count was reached (#4634): the machine, less each session counted, to `result`. */
function sizingArithmetic({ cpuCores, freeGiB, counted }, result) {
  const { byCores, byMemory } = machineAgentCounts({ cpuCores, freeGiB });
  const base = Math.min(byCores, byMemory);
  const named = (counted || []).map((c) => (c.unreadable
    ? `session ${c.pid} (1 agent: run record unreadable, counted as one)`
    : `session ${c.pid} (${c.agents} ${c.agents === 1 ? 'agent' : 'agents'})`));
  const less = !Array.isArray(counted) ? 'other sessions not counted'
    : named.length === 0 ? 'no other session counted'
      : `less ${named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`}`;
  const raw = base - (counted || []).reduce((sum, c) => sum + c.agents, 0);
  const total = raw === result ? `= ${result}` : `= ${raw}, held within ${MIN_AGENTS}-${MAX_AGENTS}: ${result}`;
  return `${cpuCores} CPU cores and ${freeGiB} GiB free memory give min(${byCores}, ${byMemory}) = ${base}, ${less} ${total}.`;
}

/** The agent count a run state records, as agentCountLine reads it (#4535). */
function agentsOf(runState = {}) {
  return { maxAgents: runState.maxAgents, source: runState.agentSource, otherSessions: runState.otherSessions, ...(runState.agentSizing ? { sizing: runState.agentSizing } : {}) };
}

/**
 * The `--nonstop` halt report for a concurrent run (#3140): what failed,
 * what was kept, what never merged, what never started, and how to resume.
 * Same contract as the sequential halt — sub-issue, completed count, resume
 * instructions — with the worktrees added, because they are the state.
 * `moreFailed` names members that failed alongside `failed` (#3938) — each
 * on its own Failed member line, so none is reported only in a step field.
 * `agents` (#4535), when given, adds the agentCountLine. `restored` (#4552)
 * names the added issues the resume restores from the surviving run state.
 */
function haltReport({ epic, selection, reason, failed, moreFailed = [], merged = [], unmerged = [], tailNotStarted = [], processed = 0, total = 0, worktreesKept = [], unswept = [], resumeFlags = '', agents = null, added = [], addedNotStarted = [], restored = [] } = {}) {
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
  // #4537: an issue added mid-run is marked; one still waiting is not started (added mid-run).
  lines.push(...addedLines(added, addedNotStarted));
  if (worktreesKept.length) {
    lines.push('  Worktrees kept for inspection:');
    for (const w of worktreesKept) lines.push(`    - ${w.worktreePath}${w.branch ? ` (${w.branch})` : ''}`);
  }
  if (unswept.length) lines.push(unsweptLine(unswept));
  lines.push(`  ${processed} of ${total} processed.`);
  const agentLine = agents ? agentCountLine(agents) : null;
  if (agentLine) lines.push(`  ${agentLine}`);
  // #4540: the run-shape flags are removed (#4527), so the resume is a plain /work.
  lines.push(`  Resume: inspect with git worktree list, resolve in the kept worktree, then ${resumeCommand({ epic, selection, flags: resumeFlags, added, restored })}; nothing was merged past the halt.`);
  return lines.join('\n');
}

/**
 * The /work command that resumes a halted concurrent run (#4100). A
 * selection's state files are keyed `<tracker>-selection`, which a
 * tracker-rooted `/work <tracker>` never reads, so a selection resumes with
 * `--issues` over its members — its ledger is read and a kept member is held.
 * Any other run resumes with its root (`<epic>` when unknown). No run-shape
 * flag is added (#4540): `--nonstop`, `--concurrent` and `--inline` are removed.
 *
 * @param {{epic?: number|string, selection?: number[], flags?: string, added?: number[], restored?: number[]}} input
 * @returns {string}
 */
function resumeCommand({ epic, selection, flags, added, restored } = {}) {
  const hasSelection = Array.isArray(selection) && selection.length;
  const target = hasSelection ? `--issues "${selection.join(',')}"` : (epic || '<epic>');
  const base = flags ? `/work ${target} ${flags}` : `/work ${target}`;
  // #4537: a selection run's list already holds each added issue (admitMember extends it);
  // a tracker-rooted run's resume reads only the tracker's sub-issues, so it names them.
  // #4552: except those in `restored` — the resumed run's preamble restores them from the
  // surviving run state (work-preamble.js carryFinishedMembers), so they need no add.
  const kept = new Set(Array.isArray(restored) ? restored : []);
  const extra = !hasSelection && Array.isArray(added) ? added.filter((n) => !kept.has(n)) : [];
  return extra.length ? `${base} (add ${extra.map((n) => `#${n}`).join(', ')} to work once it starts; not among the tracker's sub-issues)` : base;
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
 *   no sweep yet (#3202); the halt report lists them. `agents` (#4542) — the
 *   run's `{ maxAgents, source, otherSessions }`, which the merge-back CLI
 *   takes as options — adds the agentCountLine to the halt report. `added`,
 *   `addedNotStarted` and `restored` (#4537, #4552) are the run state's added
 *   issues, as merge-back-gate.js runStateAdded reads them.
 */
function mergeBack({ git, tracker, epic, selection, members = [], order = [], tail = [], processed = 0, total = 0, unswept = [], runIssues = [], agents = null, added = [], addedNotStarted = [], restored = [] } = {}) {
  const byIssue = new Map(members.map((m) => [m.issue, m]));
  const sequence = order.filter((n) => byIssue.has(n));
  const merged = [];
  // #4530: the run's own issues — a commit naming one is never external.
  const own = new Set([...members.map((m) => m.issue), ...(Array.isArray(selection) ? selection : []), ...runIssues, ...(Number.isInteger(epic) ? [epic] : [])]);
  for (let i = 0; i < sequence.length; i++) {
    const m = byIssue.get(sequence[i]);
    const ontoTip = git(['rev-parse', 'HEAD']).stdout.trim();
    const r = git(['merge', '--no-ff', '--no-edit', m.branch]);
    if (r.status === 0) {
      const tip = git(['rev-parse', 'HEAD']).stdout.trim();
      const { external, shared, unreadable } = externalCommits(git, { ontoTip, branch: m.branch, siblings: merged.map((x) => x.branch), own });
      merged.push({ issue: m.issue, branch: m.branch, ontoTip, tip, ...(external.length ? { external, shared } : {}), ...(unreadable ? { externalUnreadable: unreadable } : {}) });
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
    // #4453: a pre-merge-commit or commit-msg hook fails after git has merged
    // the tree, leaving MERGE_HEAD set with no conflicted path — a merge in
    // progress is aborted whatever its cause, so the tracker stays clean.
    const inProgress = conflicted.length > 0 || git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0;
    if (inProgress) git(['merge', '--abort']);
    const abortedNote = inProgress && failedToStart ? '; the merge was aborted, so the tracker is clean' : '';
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
            ? `merge failed — git could not merge ${m.branch} (see git's output below); nothing was merged for this member${abortedNote}`
            : 'residual merge conflict after reconciliation',
        failed: halted,
        merged: merged.map((x) => x.issue), unmerged, tailNotStarted: tail, processed, total, worktreesKept: members, unswept, agents, added, addedNotStarted, restored,
      }),
    };
  }
  // #4530: a merge onto another session's commit is reported, never halted on,
  // and the member's suites run again on the merged tree it never tested — as
  // they do when the read failed, since nothing then shows the tip unmoved.
  const rerunSuites = merged.filter((x) => x.external || x.externalUnreadable).map((x) => x.issue);
  return {
    ok: true, tracker, merged, halted: null, unmerged: [], tailNotStarted: [], worktreesKept: [], report: null,
    rerunSuites, ...(rerunSuites.length ? { externalReport: externalReport(merged) } : {}),
  };
}

/**
 * A git call's stdout, or the reason it gave none (#4530: a seam may throw or
 * fail). `error` names the git subcommand and its stderr, for the report.
 *
 * @returns {{ok: true, stdout: string}|{ok: false, error: string}}
 */
function gitRead(git, args) {
  const what = `git ${args[0]}`;
  try {
    const r = git(args);
    if (r && r.status === 0) return { ok: true, stdout: String(r.stdout || '') };
    const why = r ? (String(r.stderr || '').trim() || `exit ${r.status}`) : 'no result';
    return { ok: false, error: `${what} failed: ${why}` };
  } catch (e) {
    return { ok: false, error: `${what} failed: ${e && e.message ? e.message : String(e)}` };
  }
}

const linesOf = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);

/**
 * Another session's commits a member's merge took in (#4530): the non-merge
 * commits on `ontoTip` that neither the member's branch nor a sibling merged
 * before it in this merge-back holds, less any commit whose message — subject
 * or body, as the Refs convention allows — names one of the run's own issues
 * (`Refs #N` — a member merged by an earlier merge-back, or the run's
 * regenerated commit). `shared` names each file the member's branch and such
 * a commit both changed, with those commits. A git read that fails is never
 * taken as nothing found: `unreadable` names it, and the caller reports it
 * and re-runs the member's suites. This reports; it never gates.
 *
 * @returns {{external: Array<{sha: string, subject: string}>, shared: Array<{file: string, commits: string[]}>, unreadable?: string}}
 */
function externalCommits(git, { ontoTip, branch, siblings = [], own = new Set() }) {
  if (!/^[0-9a-f]{7,64}$/.test(ontoTip)) return { external: [], shared: [], unreadable: `the tip before the merge was unreadable (${JSON.stringify(ontoTip)})` };
  // One record per commit (%x1e), fields split by %x1f: the body may span lines.
  const log = gitRead(git, ['log', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', ontoTip, `^${branch}`, ...siblings.map((b) => `^${b}`)]);
  if (!log.ok) return { external: [], shared: [], unreadable: log.error };
  const isOwn = (message) => [...message.matchAll(/\bRefs #(\d+)/g)].some((x) => own.has(Number(x[1])));
  const external = log.stdout.split('\x1e').map((rec) => rec.replace(/^\s+/, '').split('\x1f'))
    .filter(([sha = '', subject = '', body = '']) => /^[0-9a-f]{7,64}$/.test(sha) && !isOwn(`${subject}\n${body}`))
    .map(([sha, subject = '']) => ({ sha, subject }));
  if (external.length === 0) return { external: [], shared: [] };
  const problems = [];
  const read = (args) => {
    const r = gitRead(git, args);
    if (!r.ok) problems.push(r.error);
    return r.ok ? linesOf(r.stdout) : [];
  };
  const mine = new Set(read(['diff', '--name-only', `${ontoTip}...${branch}`]));
  const byFile = new Map();
  for (const c of external) {
    for (const f of read(['diff-tree', '--no-commit-id', '--name-only', '-r', c.sha])) {
      if (mine.has(f)) byFile.set(f, [...(byFile.get(f) || []), c.sha]);
    }
  }
  const shared = [...byFile].map(([file, commits]) => ({ file, commits }));
  // The commits are known; only the files both sides changed may be incomplete.
  return { external, shared, ...(problems.length ? { unreadable: `files changed on both sides may be incomplete — ${problems.join('; ')}` } : {}) };
}

/** The run report's lines for merges onto another session's commits (#4530). */
function externalReport(merged) {
  const lines = ['Merged onto another session\'s commits (external — reported, never a failure):'];
  for (const m of merged.filter((x) => x.external || x.externalUnreadable)) {
    if (m.external) {
      lines.push(`  #${m.issue} merged onto ${m.ontoTip}, holding:`);
      for (const c of m.external) lines.push(`    - ${c.sha} ${c.subject}`);
      for (const s of m.shared) lines.push(`    Changed on both sides, merged cleanly: ${s.file} — #${m.issue} and ${s.commits.map((c) => c.slice(0, 12)).join(', ')}`);
    }
    // #4530 review fix: a failed read is named, never taken as no commits.
    if (m.externalUnreadable) lines.push(`  #${m.issue}: another session's commits on ${m.ontoTip} could not be read (${m.externalUnreadable}).`);
  }
  const issues = merged.filter((x) => x.external || x.externalUnreadable).map((x) => `#${x.issue}`).join(', ');
  lines.push(`  ${issues}: suites run again on the merged tree, which Tier 1 never tested; no earlier result is reused.`);
  return lines.join('\n');
}

/**
 * Create a worktree per member through the injected `create` (the
 * WorktreeCreate hook path), stopping at a failure under --nonstop (#3140).
 * A failed member is reported not started with its half-made path; nothing
 * is removed here — the path is for the user to inspect or tear down.
 *
 * @param {{members: number[], create: (m: {issue: number}) => {ok: boolean, path?: string, branch?: string, error?: string},
 *   nonstop?: boolean, epic?: number, selection?: number[], total?: number, agents?: object}} input - `selection` (#4100): a selection run's members, so the halt resumes it with --issues; `agents` (#4542): the run's `{ maxAgents, source, otherSessions }`, whose agentCountLine follows the Halted line
 */
function createWorktrees({ members = [], create, nonstop = false, epic, selection, total, agents = null } = {}) {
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
    const agentLine = agents ? agentCountLine(agents) : null;
    lines.unshift(`Halted: worktree creation failed for #${notStarted[notStarted.length - 1].issue}; ${neverStarted.length ? `never started: ${list(neverStarted)}` : 'no member after it'}. Created worktrees are kept. Resume: ${resumeCommand({ epic, selection })}.`, ...(agentLine ? [`  ${agentLine}`] : []));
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
 * appear; every member is spawned (#4528), a tail member included.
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
 * The agent slot a member holds, or null for a member with no spawn step in
 * `run`. Every member is spawned (#4528), a tail member included, and holds a
 * slot from spawn to merge-back. Implementer, reviewer and any fix-cycle re-spawn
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
 * One parent TaskList entry per member, naming its dependency layer or the
 * run-last tail, so compaction recovery can say where a member stands in the
 * rolling schedule (#3274, #4528) from TaskList alone.
 *
 * @returns {Array<{subject: string, description: string}>}
 */
function memberTasks({ plan = {}, members = {} } = {}) {
  const layers = Array.isArray(plan.layers) ? plan.layers : [];
  const tail = Array.isArray(plan.tail) ? plan.tail : [];
  const tasks = [];
  layers.forEach((l, i) => {
    for (const n of l) {
      tasks.push({
        subject: `Sub-issue #${n}: ${titleOf(members, n)} (layer ${i + 1})`,
        description: `Rolling member of layer ${i + 1} — starts in its own worktree when a slot frees and every member it depends on has merged back; the parent owns its gates, merge-back and status moves.`,
      });
    }
  });
  for (const t of tail) {
    tasks.push({
      subject: `Sub-issue #${t.number}: ${titleOf(members, t.number)} (tail)`,
      description: `Run-last tail${t.reason ? ` — ${t.reason}` : ''}; starts after every other member has passed, one at a time, in its own worktree through an agent.`,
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
 * The --concurrent in_review check (#4410): a spawned member moves to
 * in_review only once its posted merge comment's `### Verification layers`
 * section shows the Step 4 re-read — the parent's own read, which no script
 * records for it. merge-back-gate.js unrecordedLayer decides; a member with no
 * record (worked inline, or a skipped review dropped it) or another /work
 * invocation's record is never refused. A record file that is there but is not
 * a record is refused (#4603).
 *
 * @returns {{ok: true, issue: number, layer: string} | {ok: false, error: 'layer-not-recorded' | 'layer-record-other-invocation' | 'layer-record-unreadable', issue: number, layer: string, command?: string, report: string}}
 */
function layerCheck({ root, issue, workRoot, sessionPid } = {}) {
  const gate = require('./merge-back-gate.js');
  const pid = sessionPid !== undefined ? sessionPid : require('./announce-ledger.js').normalizeSessionPid(process.env.CLAUDE_PID);
  const { currentWorkInvocation } = gate;
  const invocation = currentWorkInvocation({ root, workRoot, sessionPid: pid });
  const refusal = gate.unrecordedLayer({ root, issue, layer: 'step-4-reread', invocation, onIssue: true, postComment: true });
  return refusal ? { ok: false, ...refusal } : { ok: true, issue, layer: 'step-4-reread' };
}

/**
 * Why an issue cannot be added to the running run before any gate runs
 * (#4532): the run has ended (a halted one, or one past its final STOP; a run
 * that finished and awaits its STOP still takes an addition, #4537), or the issue is already one of its members — a
 * layer, tail, finish-only, carried or passed member, or one the selection
 * review gate excluded. Checked first, so a refused `--assign` assigns nothing.
 *
 * @param {object} runState - the rolling run state
 * @param {number} n - the issue to add
 * @returns {{code: string, message: string}|null} null when nothing refuses it here
 */
function admissionRefusal(runState = {}, n) {
  // #4537: a run that finished (end-of-run steps issued, no halt) still takes an
  // addition until its final STOP: `awaitingStop` marks that window.
  if (runState.ended && !(runState.awaitingStop && !runState.halted)) {
    return { code: 'RUN_ENDED', message: `The /work run has ended, so #${n} was not added. To start one: work #${n}` };
  }
  const arr = (v) => (Array.isArray(v) ? v : []);
  if (arr(runState.excluded).includes(n)) {
    return { code: 'ALREADY_MEMBER', message: `#${n} is already a member of this run: the selection review gate excluded it. Resolve its review state, then re-run /work for it once this run ends.` };
  }
  const members = new Set([
    ...arr(runState.layers).flat(), ...arr(runState.tail), ...arr(runState.finishOnly),
    ...arr(runState.carried), ...arr(runState.passed),
  ]);
  if (members.has(n)) return { code: 'ALREADY_MEMBER', message: `#${n} is already a member of this run.` };
  return null;
}

/**
 * Admit an issue that passed its gates into the running run's state (#4532).
 * Pure: the caller wrote nothing yet, and writes `state` and `brief` only when
 * `admitted`. Its place follows the scheduling path's own verdicts (#4528):
 *
 * - concurrency-plan.js classifyMembers decides overlap and protected-path
 *   contests against every running or waiting member — the added issue's
 *   `Files to modify:` against each member's recorded declared scope — so it
 *   waits behind each one it overlaps or contests;
 * - its `**Depends on:**` edges: a running or waiting member is waited on, a
 *   merged or passed one is satisfied; a dependency outside the run (or one
 *   the plan cannot read) sends it to the run-last tail, as the plan does;
 * - no declared scope, or an unreadable protected list, sends it to the tail;
 * - a started tail member not yet passed is waited on, so nothing runs beside it.
 *
 * A queued member joins a new last layer with its `dependsOn`; nothing starts
 * here — the next `next-steps` call, the run's next scheduling decision, starts
 * it once a slot frees and what it waits on has merged back.
 *
 * @param {object} runState - the rolling run state
 * @param {{number: number, title?: string, body?: string}} issue - the gated issue
 * @param {{exists?: Function, protectedPatterns?: string[], concurrency?: object}} [opts] - classifyMembers' seams
 * @returns {{admitted: false, refusal: object}|{admitted: true, issue: number, reopened: boolean, placement: 'queue'|'tail',
 *   waitsOn: number[], cause?: string, reason?: string, position: number, state: object, brief: {path: string, text: string}|null}}
 */
function admitMember(runState = {}, issue = {}, { exists, protectedPatterns, concurrency } = {}) {
  const n = issue.number;
  const refusal = admissionRefusal(runState, n);
  if (refusal) return { admitted: false, refusal };
  const arr = (v) => (Array.isArray(v) ? v : []);
  const body = issue.body || '';
  const layers = arr(runState.layers);
  const tail = arr(runState.tail);
  const members = runState.members || {};
  const done = new Set([...arr(runState.merged), ...arr(runState.passed)]);
  const excluded = new Set(arr(runState.excluded));
  const started = arr(runState.started);
  // Running or waiting: every planned member not merged, passed or excluded.
  const pending = [...layers.flat(), ...tail].filter((m) => !done.has(m) && !excluded.has(m));
  // Each member's recorded scope, in the `Files to modify:` form classifyMembers reads.
  const scopeBody = (paths) => (paths.length ? `**Files to modify:**\n${paths.map((p) => `- \`${p}\``).join('\n')}\n` : '');
  const { classifyMembers } = require('./concurrency-plan.js');
  const infos = classifyMembers({
    members: [{ number: n, title: issue.title, body }, ...pending.map((m) => ({ number: m, body: scopeBody(arr(members[m] && members[m].declaredScope)) }))],
    protectedPatterns, exists, concurrency,
  });
  const own = infos[0];
  const waits = new Set([...own.overlaps, ...own.contests].map((o) => o.number));
  // A started tail member runs alone: nothing new starts beside it.
  for (const t of tail) if (started.includes(t) && pending.includes(t)) waits.add(t);
  const { parseDependsOn } = require('./depends-on.js');
  const deps = parseDependsOn(body, { self: n });
  const unresolved = [];
  for (const d of deps.edges) {
    if (pending.includes(d)) waits.add(d);
    else if (!done.has(d)) unresolved.push(`#${d}`);
  }
  for (const e of deps.invalid) {
    const ref = Number((String(e.entry).match(/#(\d+)/) || [])[1]);
    if (e.reason === 'named only in prose') { if (pending.includes(ref)) waits.add(ref); } else unresolved.push(JSON.stringify(e.entry));
  }
  const waitsOn = pending.filter((m) => waits.has(m));
  // A run-last tail member starts only once every layer member has passed, so
  // a layer member waiting on one would deadlock the run: it follows that
  // tail member in the tail instead.
  const behindTail = waitsOn.filter((m) => tail.includes(m));
  const tailCause = own.disposition === 'tail'
    ? { cause: own.cause, reason: own.reason }
    : unresolved.length ? { cause: 'unresolved-dependency', reason: `Depends on ${unresolved.join(', ')}, which this run cannot see done — not a member, or unreadable` }
      : behindTail.length ? { cause: 'behind-tail', reason: `waits on run-last tail member ${behindTail.map((m) => `#${m}`).join(', ')}, which starts only after every other member has passed` } : null;
  const entry = {
    title: issue.title,
    acceptanceCriteria: require('./checkbox-scan.js').extractAcceptanceCriteria(body).items.map((i) => i.text),
    ...extractBriefSections(body),
    declaredScope: own.scope,
  };
  // #4537: the addition is a member with an `added` marker, in the state's `added` list too,
  // so the report, the sweep and a resume all read it from the run state. A run that had
  // finished is reopened: its end-of-run steps were never past the final STOP, so the
  // addition is scheduled and merged back, and the sweep runs once more over every member.
  entry.added = true;
  const reopened = !!runState.ended;
  // eslint-disable-next-line no-unused-vars
  const { ended: _ended, awaitingStop: _awaiting, ...open } = runState;
  const state = { ...(reopened ? open : runState), members: { ...members, [n]: entry }, added: [...new Set([...arr(runState.added), n])] };
  if (Array.isArray(runState.selection)) state.selection = [...runState.selection, n];
  const unstarted = (list_) => list_.filter((m) => !started.includes(m) && !done.has(m) && !excluded.has(m)).length;
  let position;
  if (tailCause) {
    state.tail = [...tail, n];
    state.tailCauses = { ...(runState.tailCauses || {}), [n]: tailCause };
    position = unstarted(layers.flat()) + unstarted(tail) + 1;
  } else {
    state.layers = [...layers, [n]];
    state.dependsOn = { ...(runState.dependsOn || {}), [n]: waitsOn };
    position = unstarted(layers.flat()) + 1;
  }
  const root = runState.root || null;
  const brief = root && !runState.inlineBriefs
    ? { path: briefPathOf(root, n), text: buildMemberBrief({ issue: n, title: issue.title, acceptanceCriteria: entry.acceptanceCriteria, tddChecklist: runState.tddChecklist || null, root, ...briefDataOf(state.members, n), briefContext: runState.briefContext || null, verificationMode: runState.verificationMode || null }) }
    : null;
  return {
    admitted: true, issue: n, reopened, placement: tailCause ? 'tail' : 'queue', waitsOn: tailCause ? [] : waitsOn,
    ...(tailCause ? tailCause : {}), position, state, brief,
  };
}

/**
 * The CLI runners live in concurrent-orchestration-cli.js (#4434); this module
 * re-exports each one, so callers and tests keep their require. The CLI module
 * requires this one back, so it is required lazily, at call time — never while
 * this module loads — and the two never form a circular require at load.
 */
const cliModule = () => require('./concurrent-orchestration-cli.js');
const delegateCli = (name) => ({ [name]: (...args) => cliModule()[name](...args) })[name];

module.exports = {
  admissionRefusal,
  admitMember,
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
  runResumeBriefCli: delegateCli('runResumeBriefCli'),
  routeScopeRequest,
  runScopeRequestCli: delegateCli('runScopeRequestCli'),
  withExpandedScope,
  normScopePath,
  scopePathRefusal,
  shQuote,
  sameOwner,
  runDecidePathCli: delegateCli('runDecidePathCli'),
  layerCheck,
  runLayerCheckCli: delegateCli('runLayerCheckCli'),
  briefPathOf,
  memberBriefs,
  extractBriefSections,
  memberGateSteps,
  haltStep,
  nextSteps,
  carryOwedTier1,
  mergeBack,
  createWorktrees,
  haltReport,
  agentCountLine,
  agentsOf,
  encodeAgentSizing,
  decodeAgentSizing,
  resumeCommand,
  unsweptLine,
  addedLines,
  buildUnsweptMarker,
  runSweepStep,
  expectedLedger,
  attributionOf,
  attributeSweepFailures,
  runAttributeSweepCli: delegateCli('runAttributeSweepCli'),
  NONSTOP_FAILURE_CLASSES,
  sweepFixOnFailure,
  slotOf,
  fixCycleSlot,
  memberTasks,
  runNextStepsCli: delegateCli('runNextStepsCli'),
  recordSpawn,
  pruneRunLedger,
  runRecordSpawnCli: delegateCli('runRecordSpawnCli'),
  recordRegenerated,
  runRecordRegeneratedCli: delegateCli('runRecordRegeneratedCli'),
};

// The entry point ORCH_CLI names (#4434): every subcommand is dispatched by
// concurrent-orchestration-cli.js, required here once module.exports is complete.
if (require.main === module) {
  cliModule().main(process.argv.slice(2));
}
