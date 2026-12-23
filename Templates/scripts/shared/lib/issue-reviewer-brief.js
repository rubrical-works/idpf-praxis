#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Build the spawn request for one idpf-issue-reviewer: specialist, domains and absolute frameworkPath in the brief (#3501)
 *
 * Concurrent /review-issue (#3199) dispatches one reviewer per issue, and a
 * single-issue /review-issue dispatches one too (#4556: planSingleIssueReview
 * plans it, settleSingleReview reads the reply). A reviewer gets no
 * SessionStart context, so without this its review would run without the
 * project's specialist — reviewing #42 with different expertise than an
 * inline review in the session, with nothing reporting it. The brief carries
 * the same project context every framework brief does
 * (`specialist-resolver.js` `resolveBriefContext()`), resolved at spawn time.
 *
 * The request is typed `idpf-issue-reviewer` and carries the #3500 not-found
 * step. `specialistNotice` is returned beside the request for the parent to
 * report once per run when no specialist could be used.
 *
 * Runtime dependencies: Node built-ins, and `ajv` through subagent-result.js
 * (declared in framework-manifest.json runtimeNpmDependencies).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { resolveBriefContext, briefContextLines } = require('./specialist-resolver.js');
const { withFallback, fallbackReason, formatFallbackReport } = require('./subagent-fallback.js');
const { withAgentOverride, spawnLabel } = require('./agent-override.js');
const { validateResult } = require('./subagent-result.js');

const REVIEWER_ROLE = 'idpf-issue-reviewer';

/**
 * The parent's flags, unchanged, with `--step-wise` present exactly once
 * (#3805): a dispatched reviewer never enters /review-issue's Step 3c resolve
 * pass. A flag the parent already passed keeps its position; otherwise
 * `--step-wise` is appended.
 *
 * @param {string[]} flags
 * @returns {string[]}
 */
function withStepWise(flags) {
  return flags.includes('--step-wise') ? [...flags] : [...flags, '--step-wise'];
}

/** The review mode framework-config.json declares, or the solo default with the reason it applied. */
function configReviewMode(root) {
  // The framework default is solo; a brief that fell back to it says why, so
  // a corrupt config never reads as a deliberate solo setting.
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'framework-config.json'), 'utf8'));
    // Not an object is unreadable here too, as resolveBriefContext() treats it.
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('framework-config.json is not an object');
    return typeof config.reviewMode === 'string' ? config.reviewMode : 'solo (default — framework-config.json declares none)';
  } catch {
    return 'solo (default — framework-config.json could not be read)';
  }
}

/**
 * The Step 2b answers block (#3805). A reviewer has no AskUserQuestion, so the
 * parent asks the subjective questions and the brief carries the answers.
 * Solo mode asks none, so it embeds none — whatever was passed.
 */
function answerLines(reviewMode, answers) {
  if (!answers || /^solo\b/.test(reviewMode)) return [];
  const pairs = Array.isArray(answers)
    ? answers.map((a) => [a && a.criterion, a && a.answer])
    : Object.entries(answers);
  const items = pairs.filter(([c, a]) => c && a !== undefined && a !== null && a !== '');
  if (items.length === 0) return [];
  // A free-text answer (an AskUserQuestion "Other" reply) may hold line
  // breaks; each answer stays on its own bullet, so it can never read as a
  // top-level brief field such as `- Review mode:` or `- Flags:`.
  const oneLine = (v) => String(v).replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return [
    '- Step 2b answers (asked by the parent; record them as userEvaluated, never re-ask):',
    ...items.map(([c, a]) => `  - ${oneLine(c)}: ${oneLine(a)}`),
  ];
}

/**
 * The brief line naming the finalize flags (#4583): the reviewer runs
 * review-finalize.js itself, so without them the comment's Reviewer line cannot
 * name the `(model, effort)` its spawn description named. Single-quoted: the
 * label holds spaces and parentheses, and the reviewer types it in a shell.
 *
 * Every dispatched brief carries it, concurrent runs included: the comment's
 * Reviewer line is posted by each reviewer's own finalize call, while
 * review-roster.js only renders what the session prints.
 */
function finalizeFlagsLine(label) {
  return `- Finalize flags (append to your review-finalize.js call, verbatim): --reviewer dispatched --spawn-label '${label}'`;
}

/**
 * @param {object} input
 * @param {number} input.issue
 * @param {string} input.root          the project root
 * @param {string} [input.repo]        owner/name from .gh-pmu.json
 * @param {string[]} [input.flags]     the run's /review-issue flags, passed through
 * @param {string} [input.reviewMode]  the review mode the parent resolved; overrides framework-config.json
 * @param {object|Array<{criterion: string, answer: string}>} [input.answers]  Step 2b answers the parent asked; embedded outside solo mode only
 * @returns {{description: string, subagent_type: string, prompt: string, onNotFound?: string, specialistNotice: string|null, findingsPath: string, spawnLabels: {typed: string, generalPurpose: string}}}
 */
function buildIssueReviewerRequest({ issue, root, repo, flags = [], reviewMode: resolvedMode, answers }) {
  const ctx = resolveBriefContext({ root });
  const reviewMode = typeof resolvedMode === 'string' && resolvedMode ? resolvedMode : configReviewMode(root);
  // Both labels are resolved once, here: a general-purpose run (planned, or a
  // not-found re-spawn) has no definition, so it reads only the override, and
  // the roster names the one for the subagent_type that ran without re-reading.
  const spawnLabels = { typed: spawnLabel(REVIEWER_ROLE, root), generalPurpose: spawnLabel(REVIEWER_ROLE, root, { definition: false }) };

  const lines = [
    `Review issue #${issue} through /review-issue Steps 1–3, as your definition (idpf-issue-reviewer) states, and reply with your JSON result.`,
    '',
    ...briefContextLines(ctx),
    `- Review mode: ${reviewMode}`,
    ...(repo ? [`- Repository: ${repo}`] : []),
    `- Flags: ${withStepWise(flags).join(' ')}`,
    finalizeFlagsLine(spawnLabels.typed),
    ...answerLines(reviewMode, answers),
  ];
  // The project's framework-config.json agents override, when set (#4553);
  // the description names the resolved model and effort (#4560).
  const typed = withFallback({ description: `Review issue #${issue} ${spawnLabels.typed}`, subagent_type: REVIEWER_ROLE, prompt: lines.join('\n') });
  // A not-found re-spawn keeps the prompt but runs under the general-purpose
  // label, so the finalize line's label follows it (#4583).
  typed.onNotFound += ` The one change to that prompt: in its \`Finalize flags\` line, set its \`--spawn-label\` to \`'${spawnLabels.generalPurpose}'\`, the label the re-spawned run's description ends with.`;
  const request = withAgentOverride(typed, root);
  // The reviewer's scratch is keyed by its one issue (rule 09 Step 3), so two
  // reviewers dispatched in one run never share a path (#3805). Carried beside
  // the request, not in the prompt, so /work's brief is unchanged.
  return { ...request, specialistNotice: ctx.notice, findingsPath: `.tmp-${issue}-findings.json`, spawnLabels };
}

/**
 * The request `/work` spawns to review an issue before its first AC (#3537).
 * Always `--step-wise`: the review returns `pending` instead of opening
 * /review-issue's Step 3c resolve pass inside `/work`, and `/work` decides what
 * follows. A stale-reviewed issue adds `--force`, since its `reviewed` label
 * would otherwise early-exit the preamble.
 *
 * @param {{ issue: number, root: string, repo?: string, stale?: boolean }} input
 */
function buildWorkReviewRequest({ issue, root, repo, stale = false }) {
  const flags = stale ? ['--force', '--step-wise'] : ['--step-wise'];
  return buildIssueReviewerRequest({ issue, root, repo, flags });
}

/**
 * The spawn requests for a concurrent /review-issue run (#3805): one reviewer
 * per issue. No request carries a `model` or `effort` unless the project's
 * framework-config.json `agents` override sets one (#4044, narrowed by #4553):
 * a value on the spawn overrides the agent definition, so with no override
 * the definition's `model:` and `effort:` lines decide. With the
 * `idpf-issue-reviewer` type absent, each request is `general-purpose` and
 * keeps any override; with none it runs on the default subagent model, since
 * no definition exists to supply one; `fallbackNotice` reports the fallback
 * once for the run, not per request.
 *
 * @param {object} input
 * @param {number[]} input.issues
 * @param {string} input.root
 * @param {string} [input.repo]
 * @param {string[]} [input.flags]
 * @param {string} [input.reviewMode]
 * @param {object|Array<{criterion: string, answer: string}>} [input.answers]
 * @param {boolean} [input.typeAvailable]  defaults to whether the role's definition file is on disk
 * @returns {{requests: object[], fallbackNotice: string|null}}
 */
function planIssueReviewerDispatch({ issues, root, repo, flags = [], reviewMode, answers, typeAvailable }) {
  const available = typeof typeAvailable === 'boolean' ? typeAvailable : fallbackReason(REVIEWER_ROLE, root) === 'not-registered';
  const requests = [...new Set(issues)].map((issue) => {
    const request = buildIssueReviewerRequest({ issue, root, repo, flags, reviewMode, answers });
    if (available) return request;
    // No definition supplies a default to a general-purpose run, so its label
    // reads only the override (#4560).
    const { onNotFound, ...rest } = request;
    const { typed, generalPurpose } = rest.spawnLabels;
    const prompt = rest.prompt.replace(finalizeFlagsLine(typed), () => finalizeFlagsLine(generalPurpose));
    return { ...rest, subagent_type: 'general-purpose', description: `Review issue #${issue} ${generalPurpose}`, prompt };
  });
  const fallbackNotice = available ? null : formatFallbackReport([{ role: REVIEWER_ROLE, reason: fallbackReason(REVIEWER_ROLE, root) }]);
  return { requests, fallbackNotice };
}

/**
 * What the parent settles itself before a single-issue review is dispatched,
 * from the issue's review-preamble.js envelope — or null when a reviewer takes
 * it. A reviewer cannot ask, follow a handoff or expand an epic, so each of
 * these stays in the main session exactly as before #4556. Mirrors
 * review-dispatch-plan.js `classifyMember`, which a multi-issue run uses: a
 * closed issue is parent-settled in both, with the same reopen steps (#4565).
 * That module ships only with the GitHub workflow, so it is not required here.
 *
 * @param {number} issue
 * @param {*} envelope
 * @returns {object|null}
 */
function settledByParent(issue, envelope) {
  if (envelope && typeof envelope === 'object' && envelope.ok === false) {
    const err = (Array.isArray(envelope.errors) && envelope.errors[0]) || {};
    const message = err.message || 'preamble failed';
    if (err.code === 'CLOSED') {
      // review-preamble.js returns no context and no criteria for a closed
      // issue, so there is nothing to review, inline or dispatched: the issue
      // is reopened first (rule 02 § Reopen Workflows).
      return {
        route: 'parent',
        reason: 'closed',
        message: `${message} Reopen it to review it: gh issue reopen ${issue}, then gh pmu move ${issue} --status ready, then run /review-issue #${issue} again.`,
      };
    }
    return { route: 'parent', reason: 'error', code: err.code || null, message };
  }
  if (!envelope || typeof envelope !== 'object' || envelope.ok !== true || !envelope.context || typeof envelope.context !== 'object') {
    return { route: 'parent', reason: 'error', code: 'NO_PREAMBLE', message: 'No usable review-preamble.js envelope: the preamble did not run or its output was not an envelope.' };
  }
  const ctx = envelope.context;
  if (ctx.earlyExit) return { route: 'parent', reason: 'early-exit', reviewCount: ctx.reviewCount, message: ctx.message };
  if (ctx.redirect) return { route: 'parent', reason: 'redirect', redirect: ctx.redirect, skill: String(ctx.redirect).replace(/^\//, '') };
  if (ctx.type === 'epic') return { route: 'parent', reason: 'epic', message: 'A typed epic is expanded into the multi-issue run.' };
  return null;
}

/** Flags the parent keeps from a single-issue reviewer's brief, each with whether it takes a value. */
const PARENT_ONLY_FLAGS = { '--accept': false, '--agents': true, '--sequential': false };

/**
 * Split the command's flags (#4556): `--accept` is consumed by the parent's
 * Step 3c resolve pass, and `--agents N` and `--sequential` shape a
 * multi-issue run only, so none reaches the brief. Every other token —
 * `--with`, `--without`, `--mode`, `--force`, `--prior-art`, `--step-wise` —
 * passes through in order, as the multi-issue brief passes them.
 */
function splitSingleIssueFlags(flags) {
  const reviewer = [];
  const parentOnly = [];
  for (let i = 0; i < flags.length; i += 1) {
    const name = String(flags[i]).split('=')[0];
    if (!Object.prototype.hasOwnProperty.call(PARENT_ONLY_FLAGS, name)) {
      reviewer.push(flags[i]);
      continue;
    }
    parentOnly.push(flags[i]);
    if (PARENT_ONLY_FLAGS[name] && !String(flags[i]).includes('=') && i + 1 < flags.length) parentOnly.push(flags[++i]);
  }
  return { reviewer, parentOnly };
}

/**
 * Plan a single-issue /review-issue (#4556): the same idpf-issue-reviewer a
 * multi-issue run dispatches, with one member. `route` is `parent` (settled
 * in the main session: a redirect, early exit, preamble error, closed issue,
 * typed epic or unreadable Step 2b answers), `inline` (no Agent tool: reviewed
 * in the main session) or `dispatch` (one reviewer, `request` its spawn request).
 *
 * @param {object} input
 * @param {number} input.issue
 * @param {string} input.root
 * @param {string} [input.repo]
 * @param {string[]} [input.flags]       the command's flags as given
 * @param {string} [input.reviewMode]
 * @param {object|Array} [input.answers] Step 2b answers the parent asked; any other value given (null: an unreadable file) stops the plan with ANSWERS_UNREADABLE
 * @param {object} [input.envelope]      the issue's review-preamble.js envelope
 * @param {boolean} [input.agentAvailable] false → the review runs inline, with a one-line notice
 * @param {boolean} [input.typeAvailable]
 * @returns {object}
 */
function planSingleIssueReview({ issue, root, repo, flags = [], reviewMode, answers, envelope, agentAvailable, typeAvailable }) {
  const { reviewer, parentOnly } = splitSingleIssueFlags(flags);
  // What the parent does after the verdict: `--step-wise` stops at `pending`;
  // otherwise the parent runs the Step 3c resolve pass, under `--accept` when given.
  const stepWise = flags.includes('--step-wise');
  const after = { stepWise, accept: flags.includes('--accept'), resolvePass: stepWise ? 'none' : 'on-pending', parentOnly };
  if (envelope !== undefined) {
    const settled = settledByParent(issue, envelope);
    if (settled) return { issue, ...settled, ...after };
  }
  // Answers the parent says it asked but that are not an object or array (an
  // unreadable or malformed answers file reads as null) stop the plan: a
  // reviewer dispatched without them would drop the user's Step 2b answers.
  if (answers !== undefined && (answers === null || typeof answers !== 'object')) {
    return { issue, route: 'parent', reason: 'error', code: 'ANSWERS_UNREADABLE', message: `The Step 2b answers for #${issue} could not be read as a JSON object or array: no reviewer is dispatched without them. Write the answers again and re-plan.`, ...after };
  }
  if (agentAvailable === false) {
    return { issue, route: 'inline', reason: 'agent-unavailable', notice: `Agent tool unavailable — reviewing #${issue} inline in the main session.`, ...after };
  }
  const { requests, fallbackNotice } = planIssueReviewerDispatch({ issues: [issue], root, repo, flags: reviewer, reviewMode, answers, typeAvailable });
  const [request] = requests;
  return { issue, route: 'dispatch', request, fallbackNotice, specialistNotice: request.specialistNotice, ...after };
}

/**
 * The dispatched reviewer's reply → what the parent does next (#4556). The
 * reply is validated against issue-reviewer-result-schema.json through
 * subagent-result.js; an empty, non-JSON, invalid or crashed reply, a
 * reviewer-reported error, or a result naming another issue stops the review
 * (`next: 'stop'`) with no verdict event — never a guessed or passing verdict.
 * A valid result's `labelAssigned` is the Step 3b verdict label (`null` — a
 * failed swap — emits none); `pending` opens the parent's Step 3c resolve
 * pass, or names `/resolve-review` under `--step-wise`.
 *
 * @param {object} input
 * @param {number} input.issue
 * @param {string} [input.text]        the reply text
 * @param {*} [input.value]            an already-parsed result
 * @param {string} [input.agentError]  the Agent call's error, when it crashed
 * @param {boolean} [input.stepWise]   the command was given `--step-wise`
 * @param {string} [input.root]        project root for the schema
 * @returns {{ok: boolean, passed: boolean, verdictLabel: 'reviewed'|'pending'|null, next: 'close'|'resolve-pass'|'resolve-review'|'stop', message: string, result?: object}}
 */
function settleSingleReview({ issue, text, value, agentError, stepWise = false, root = process.cwd() }) {
  const stop = (why) => ({ ok: false, passed: false, verdictLabel: null, next: 'stop', message: `Review of #${issue} failed: ${why}. No verdict is reported; re-run /review-issue #${issue}.` });
  const validation = validateResult({ role: REVIEWER_ROLE, text, value, agentError, instance: `#${issue}`, root });
  if (!validation.ok) return stop(`${validation.error} — ${(validation.errors || []).join('; ')}`);
  const result = validation.result;
  if (result.issue !== issue) return stop(`the result names #${result.issue}, not #${issue}`);
  if (result.outcome === 'error') return stop(result.error);
  const label = result.labelAssigned === 'reviewed' || result.labelAssigned === 'pending' ? result.labelAssigned : null;
  if (label === null) {
    return { ok: true, passed: false, verdictLabel: null, next: 'close', result, message: `#${issue} was finalized but its label swap failed: no verdict event, and the review is not a pass.` };
  }
  if (label === 'reviewed') return { ok: true, passed: true, verdictLabel: label, next: 'close', result, message: `#${issue} reviewed — ${result.recommendation}.` };
  return stepWise
    ? { ok: true, passed: false, verdictLabel: label, next: 'resolve-review', result, message: `#${issue} pending — next: /resolve-review #${issue}.` }
    : { ok: true, passed: false, verdictLabel: label, next: 'resolve-pass', result, message: `#${issue} pending — running the Step 3c resolve pass.` };
}

function readRepo(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, '.gh-pmu.json'), 'utf8'));
    const repo = (cfg.repositories || [])[0];
    return typeof repo === 'string' ? repo : undefined;
  } catch {
    return undefined;
  }
}

const USAGE = 'Usage: issue-reviewer-brief.js --issue <N> [--stale]'
  + ' | single --issue <N> [--envelope-file <f>] [--no-agent] [--review-mode <m>] [--answers-file <f>] [-- <command flags>]'
  + ' | settle --issue <N> (--reply-file <f> | --agent-error <message>) [--step-wise]';

/** The value after `name` in `args`, or undefined. */
function optionValue(args, name) {
  const i = args.indexOf(name);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : undefined;
}

/**
 * True when `file` names a `.tmp-` file inside `root` — the same check as
 * subagent-result.js `isProjectScratch`, which refuses any other file for its
 * `validate --file` (not exported there, so restated here). Every file this
 * CLI reads is a scratch file the parent wrote in the project root (rule 05's
 * `.tmp-` naming), so an absolute path, a `..` path or any other name is a
 * usage error, never read.
 */
function isProjectScratch(file, root) {
  const abs = path.resolve(root, file);
  const rel = path.relative(path.resolve(root), abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) && path.basename(abs).startsWith('.tmp-');
}

/** A JSON file's parsed content; a missing or unparseable file reads as `null`, which the callers treat as no usable value. */
function readJsonFile(root, file) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * CLI:
 * - `--issue N [--stale]` → `{ ok, request }` — the /work review step's spawn request;
 * - `single --issue N … [-- <command flags>]` → `{ ok, plan }` — planSingleIssueReview (#4556);
 * - `settle --issue N (--reply-file F | --agent-error M) [--step-wise]` → `{ ok, settle }` — settleSingleReview (#4556).
 * A stopped review is `ok: true` with `settle.next` `stop`: the command ran; the review did not pass.
 */
function main(argv = process.argv.slice(2)) {
  const sub = argv[0] === 'single' || argv[0] === 'settle' ? argv[0] : null;
  const dash = argv.indexOf('--');
  const own = dash === -1 ? argv : argv.slice(0, dash);
  const commandFlags = dash === -1 ? [] : argv.slice(dash + 1);
  const issue = Number(optionValue(own, '--issue'));
  if (!Number.isInteger(issue) || issue < 1) {
    process.stdout.write(JSON.stringify({ ok: false, error: USAGE }) + '\n');
    process.exit(1);
  }
  const root = process.cwd();
  const fileOptions = { single: ['--envelope-file', '--answers-file'], settle: ['--reply-file'] }[sub] || [];
  const outside = fileOptions.find((name) => own.includes(name) && !isProjectScratch(String(optionValue(own, name) || ''), root));
  if (outside) {
    process.stdout.write(JSON.stringify({ ok: false, error: `${outside} must name a .tmp- file inside the project root. ${USAGE}` }) + '\n');
    process.exit(1);
  }
  const print = (doc) => process.stdout.write(JSON.stringify({ ok: true, ...doc }, null, 2) + '\n');
  if (sub === 'single') {
    const envelopeFile = optionValue(own, '--envelope-file');
    const answersFile = optionValue(own, '--answers-file');
    print({
      plan: planSingleIssueReview({
        issue,
        root,
        repo: readRepo(root),
        flags: commandFlags,
        reviewMode: optionValue(own, '--review-mode'),
        answers: answersFile ? readJsonFile(root, answersFile) : undefined,
        envelope: envelopeFile ? readJsonFile(root, envelopeFile) : undefined,
        agentAvailable: !own.includes('--no-agent'),
      }),
    });
    return;
  }
  if (sub === 'settle') {
    const replyFile = optionValue(own, '--reply-file');
    let text;
    if (replyFile) {
      try {
        text = fs.readFileSync(path.resolve(root, replyFile), 'utf8');
      } catch {
        text = '';
      }
    }
    print({ settle: settleSingleReview({ issue, text, agentError: optionValue(own, '--agent-error'), stepWise: own.includes('--step-wise'), root }) });
    return;
  }
  print({ request: buildWorkReviewRequest({ issue, root, repo: readRepo(root), stale: own.includes('--stale') }) });
}

if (require.main === module) main();

module.exports = { buildIssueReviewerRequest, buildWorkReviewRequest, planIssueReviewerDispatch, planSingleIssueReview, settleSingleReview };
