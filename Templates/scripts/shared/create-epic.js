#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.128.0
 * @description Shared epic-creation helper (#2408). Used by /add-story and
 * /split-story to create epics through a single, testable code path. Returns
 * the standard JSON envelope { ok, epicNumber, labelsVerified, branchAssigned,
 * branch, errors[], warnings[] }.
 *
 * Behaviors:
 *   - No charter check of its own (#3645): the /create-backlog scope call on
 *     the source PRD is the one check, so an epic theme is not matched against
 *     Out of Scope by shared words.
 *   - Single source-of-truth body template (eliminates drift between callers).
 *   - Post-create label verification — ensures `gh pmu create --label epic`
 *     actually attached the label (catches silent label-miss).
 *   - Optional branch auto-assignment via `--assign-branch`.
 *
 * CLI:
 *   node create-epic.js --theme "<text>" [--source-issue N]
 *                       [--priority <p>] [--assignee <login>]
 *                       [--assign-branch] [--schema]
 *
 *   <p> is a level on the board's priority scale (.gh-pmu.json
 *   fields.priority.values); omitted → the rubric's enhancementDefault.
 *
 * Output: JSON envelope on stdout. Exit 0 when ok, 1 on hard failure
 * (createIssue threw or post-create label check failed).
 */

const fs = require('fs');
const path = require('path');
// Spawns bounded via lib/exec.js (#2469) — aliased to the original names
// so call sites are unchanged.
const { execFileTimed: execFileSync } = require('./lib/exec.js');
// #4090: a mutating gh inside an idpf-implementer run is refused before it spawns.
const { guardGhArgs } = require('./lib/gh.js');
// #2599: assignee comes from the --assignee override, else a JS constant.
// No configuration file is consulted (see lib/gh-pmu-config.js).
const { resolveAssignee, DEFAULT_ASSIGNEE } = require('./lib/gh-pmu-config.js');

// #4342: the priority scale is the board's (.gh-pmu.json), and the default is
// the rubric's enhancementDefault setting — no literal list or level here.
const { readRubricSettings, readPriorityScale } = require('./lib/priority-scale.js');
/** Characters of `gh pmu create` output quoted in an unparseable-output error (#3672). */
const RAW_OUTPUT_LIMIT = 500;

const ENVELOPE_SCHEMA = {
  ok: 'boolean — false on createIssue failure or missing epic label',
  epicNumber: 'number|null — issue number returned by gh pmu create',
  labelsVerified: 'boolean — true when post-create label check found `epic`',
  branchAssigned: 'boolean — true when --assign-branch succeeded',
  branch: 'string|null — branch name if assignment was attempted',
  errors: 'string[] — hard failures',
  warnings: 'string[] — branch-assign failures and similar non-fatal notes'
};

// ─── Argument Parsing ───────────────────────────────────────

/**
 * @param {string[]} argv
 * @param {{projectDir?: string}} [opts] Where .gh-pmu.json is read; defaults to the working directory.
 */
function parseArgs(argv, { projectDir = process.cwd() } = {}) {
  const out = {
    theme: null,
    sourceIssue: null,
    priority: null,
    assignee: undefined,
    assignBranch: false,
    schema: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--schema') {
      out.schema = true;
    } else if (a === '--theme' && i + 1 < argv.length) {
      out.theme = argv[++i];
    } else if (a === '--source-issue' && i + 1 < argv.length) {
      // #3668: strip '#', then the round-trip check review-preamble.js and
      // resolve-preamble.js use — parseInt alone read '12abc' as 12.
      const cleaned = String(argv[++i]).replace(/^#/, '');
      const n = parseInt(cleaned, 10);
      if (Number.isNaN(n) || n <= 0 || String(n) !== cleaned) {
        return { error: 'Invalid --source-issue value (must be a positive integer).' };
      }
      out.sourceIssue = n;
    } else if (a === '--priority' && i + 1 < argv.length) {
      out.priority = argv[++i];
    } else if (a === '--assignee' && i + 1 < argv.length) {
      out.assignee = argv[++i];
    } else if (a === '--assign-branch') {
      out.assignBranch = true;
    }
  }
  if (out.schema) return out;
  if (out.theme === null || out.theme === '') {
    return { error: 'Missing or empty --theme <text> argument.' };
  }
  // An explicit --priority is checked for board membership only, as
  // file-issue.js checks an entry; the rubric is read only when its
  // enhancementDefault is needed, so a board narrower than the rubric's levels
  // does not refuse a priority it declares.
  if (out.priority === null) {
    try {
      out.priority = readRubricSettings(projectDir).enhancementDefault;
    } catch (err) {
      return { error: `Cannot resolve the default priority: ${err.message}` };
    }
    return out;
  }
  let scale;
  try {
    scale = readPriorityScale(projectDir);
  } catch (err) {
    return { error: `Cannot resolve the priority scale: ${err.message}` };
  }
  if (!scale.includes(out.priority)) {
    return { error: `Invalid --priority "${out.priority}" (must be one of the board's ${scale.join(', ')}).` };
  }
  return out;
}

// ─── Body Template (single source of truth) ─────────────────

function buildEpicBody({ theme, sourceIssue }) {
  const sourceLine = sourceIssue
    ? `\n**Source issue:** #${sourceIssue}\n`
    : '';
  return `## Epic: ${theme}

### Vision

${theme}

### Stories

Stories will be linked via \`/add-story\`.

### Acceptance Criteria

- [ ] All stories completed
- [ ] Integration tested
- [ ] Documentation updated
${sourceLine}
**Note:** This epic was created via the shared \`create-epic.js\` helper.
Expand with detailed acceptance criteria as scope becomes clearer.
`;
}

// ─── Label / Issue-Number Helpers ───────────────────────────

function hasEpicLabel(labels) {
  if (!Array.isArray(labels)) return false;
  for (const l of labels) {
    if (typeof l === 'string' && l === 'epic') return true;
    if (l && typeof l === 'object' && l.name === 'epic') return true;
  }
  return false;
}

function parseCreatedIssueNumber(text) {
  if (!text) return null;
  const m = text.match(/#(\d+)|\/issues\/(\d+)/);
  if (!m) return null;
  return parseInt(m[1] || m[2], 10);
}

// ─── Pure Pipeline ──────────────────────────────────────────

/**
 * @param {{theme:string, sourceIssue?:number, priority?:string, assignee?:string, assignBranch?:boolean}} args
 * @param {object} deps - Injected I/O for testability.
 *   createIssue({theme, body, priority, assignee}) → { number, labels, rawOutput }
 *   verifyLabels(number)    → label[]
 *   currentBranch()         → string|null
 *   assignBranch(number, branch) → { ok }
 */
function run(args, deps) {
  const errors = [];
  const warnings = [];
  let epicNumber = null;
  let labelsVerified = false;
  let branchAssigned = false;
  let branch = null;

  const theme = args.theme;
  let priority = args.priority;
  if (!priority) {
    try {
      priority = readRubricSettings().enhancementDefault;
    } catch (e) {
      errors.push(`Cannot resolve the default priority: ${e.message}`);
      return { ok: false, epicNumber, labelsVerified, branchAssigned, branch, errors, warnings };
    }
  }

  // 1. Create issue
  const body = buildEpicBody({ theme, sourceIssue: args.sourceIssue });
  let created;
  try {
    created = deps.createIssue({ theme, body, priority, assignee: args.assignee });
  } catch (e) {
    errors.push(`gh pmu create failed: ${e.message}`);
    return {
      ok: false,
      epicNumber: null,
      labelsVerified: false,
      branchAssigned: false,
      branch: null,
      errors,
      warnings
    };
  }

  epicNumber = created && created.number
    ? created.number
    : parseCreatedIssueNumber(created && created.rawOutput);

  // An issue was probably created, but its number is unknown: say that, and
  // hand back the raw output so the caller can find it — never a label miss
  // on "#null" (#3672).
  if (!epicNumber) {
    const raw = String((created && created.rawOutput) || '').trim();
    const shown = raw.length > RAW_OUTPUT_LIMIT ? `${raw.slice(0, RAW_OUTPUT_LIMIT)}…` : raw;
    errors.push(
      `gh pmu create succeeded but no issue number was found in its output: ${shown ? JSON.stringify(shown) : '(empty)'}`
    );
    return { ok: false, epicNumber: null, labelsVerified: false, branchAssigned: false, branch: null, errors, warnings };
  }

  // 3. Verify epic label is actually present (always re-fetch — don't trust
  //    the createIssue return, since the whole point of the gate is to catch
  //    silent label-miss after gh pmu create).
  let labels = [];
  if (epicNumber) {
    try { labels = deps.verifyLabels(epicNumber); } catch (_e) { labels = []; }
  }
  labelsVerified = hasEpicLabel(labels);
  if (!labelsVerified) {
    errors.push(
      `Created issue #${epicNumber} is missing the \`epic\` label after gh pmu create.`
    );
  }

  // 4. Branch assignment (optional)
  if (args.assignBranch && epicNumber) {
    try { branch = deps.currentBranch(); } catch (_e) { branch = null; }
    if (!branch) {
      warnings.push('--assign-branch requested but no current branch detected; skipped.');
    } else {
      try {
        const r = deps.assignBranch(epicNumber, branch);
        if (r && r.ok) {
          branchAssigned = true;
        } else {
          warnings.push(`Branch assignment to "${branch}" did not succeed.`);
        }
      } catch (e) {
        warnings.push(`Branch assignment failed: ${e.message}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    epicNumber,
    labelsVerified,
    branchAssigned,
    branch,
    errors,
    warnings
  };
}

// ─── Real I/O bindings (used only by main) ──────────────────

/**
 * Build the `gh pmu create` argv for an epic.
 *
 * The assignee is always emitted — never omitted when empty. Dropping the flag
 * would silently create an unassigned issue, which is exactly the failure mode
 * gh-pmu v1.5.1 replaced with a hard abort (#2489). The value reaching here has
 * already been resolved from the caller's --assignee override or the constant
 * (#2599); the `|| DEFAULT_ASSIGNEE` guard covers a direct call that passes none.
 *
 * @param {{theme: string, priority: string, assignee: string, bodyFile: string}} opts
 * @returns {string[]} argv for execFile('gh', argv)
 */
function buildCreateArgs({ theme, priority, assignee, bodyFile }) {
  return [
    'pmu', 'create',
    '--title', `Epic: ${theme}`,
    '--label', 'epic',
    '--status', 'backlog',
    '--priority', priority,
    '--assignee', assignee || DEFAULT_ASSIGNEE,
    '-F', bodyFile
  ];
}

function createIssueReal({ theme, body, priority, assignee }) {
  const tmp = `.tmp-epic-body-${process.pid}.md`;
  fs.writeFileSync(tmp, body, 'utf-8');
  try {
    // An explicitly configured but unresolvable login makes gh pmu exit 1
    // before the createIssue mutation. That error propagates out of here to
    // run(), which reports it — it is never caught and retried unassigned.
    const createArgs = buildCreateArgs({
      theme,
      priority,
      assignee: resolveAssignee(assignee),
      bodyFile: tmp
    });
    guardGhArgs(createArgs, { spawnFns: [execFileSync], source: 'create-epic.js' });
    const raw = execFileSync('gh', createArgs, { encoding: 'utf-8' });
    const number = parseCreatedIssueNumber(raw);
    return { number, labels: null, rawOutput: raw };
  } finally {
    try { fs.unlinkSync(tmp); } catch (_e) { /* best effort */ }
  }
}

function verifyLabelsReal(number) {
  try {
    const viewArgs = ['pmu', 'view', String(number), '--json=labels'];
    guardGhArgs(viewArgs, { spawnFns: [execFileSync], source: 'create-epic.js' });
    const raw = execFileSync('gh', viewArgs, { encoding: 'utf-8' });
    return JSON.parse(raw).labels || [];
  } catch (_e) {
    return [];
  }
}

function currentBranchReal() {
  try {
    return execFileSync('git', ['branch', '--show-current'], { encoding: 'utf-8' }).trim() || null;
  } catch (_e) {
    return null;
  }
}

function assignBranchReal(number, _branch) {
  const moveArgs = ['pmu', 'move', String(number), '--branch', 'current'];
  guardGhArgs(moveArgs, { spawnFns: [execFileSync], source: 'create-epic.js' });
  execFileSync('gh', moveArgs, {
    encoding: 'utf-8'
  });
  return { ok: true };
}

// ─── Main ───────────────────────────────────────────────────

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    process.stderr.write(args.error + '\n');
    process.exit(2);
    return;
  }
  if (args.schema) {
    process.stdout.write(JSON.stringify(ENVELOPE_SCHEMA, null, 2) + '\n');
    process.exit(0);
    return;
  }

  const envelope = run(args, {
    createIssue: createIssueReal,
    verifyLabels: verifyLabelsReal,
    currentBranch: currentBranchReal,
    assignBranch: assignBranchReal
  });

  process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
  process.exit(envelope.ok ? 0 : 1);
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  buildCreateArgs,
  buildEpicBody,
  hasEpicLabel,
  parseCreatedIssueNumber,
  run,
  main,
  ENVELOPE_SCHEMA
};
