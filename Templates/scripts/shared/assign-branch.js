#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * @description Interactive issue-to-branch assignment. Lists unassigned issues and open branches, supports direct assignment via arguments, and --add-ready flag for bulk-assigning all unassigned 'ready' status issues to the current branch. Used by /assign-branch command.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

// The sync site routes through lib/exec.js (#2469). The two callback-form
// execFile sites keep the raw import — lib/exec.js exposes promise wrappers, not
// callback ones — and carry an explicit budget instead, which is the other half
// of the contract. Both were unbounded: `gh pmu sub add` with no ceiling, and
// bulk --add-ready multiplies the exposure by the number of issues.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { execFileTimed: execFileSync, DEFAULT_TIMEOUT_MS, normalizeTimeoutError } = require('./lib/exec.js');
const { getAllOpenTrackers, findActiveTrackers } = require('./lib/active-label.js');
const { validateIssueNumber } = require('./lib/input-validation.js');
const { findRetired, wantsHelp, helpEnvelope } = require('./lib/command-args.js');
// #4090: a mutating gh inside an idpf-implementer run is refused before it spawns.
const { guardGhArgs } = require('./lib/gh.js');

/** The guard for one spawn by `spawnFn`: null to proceed, the refusal Error otherwise. */
function ghRefusal(cmd, args, spawnFn) {
    if (cmd !== 'gh') return null;
    try {
        guardGhArgs(args, { spawnFns: [spawnFn], source: 'assign-branch.js' });
        return null;
    } catch (err) {
        return err;
    }
}

// Timing helper
let showTiming = false;
const timers = {};

function startTimer(name) {
    if (showTiming) timers[name] = Date.now();
}

function endTimer(name) {
    if (showTiming && timers[name]) {
        console.log(`  ⏱ ${name}: ${Date.now() - timers[name]}ms`);
    }
}

// Configuration constants
const LARGE_SELECTION_THRESHOLD = 20;  // Warn when assigning more issues than this
const PARALLEL_BATCH_SIZE = 5;         // Number of issues to assign in parallel
const PARALLEL_THRESHOLD = 3;          // Use parallel assignment above this count
const PER_ISSUE_MOVE_MS = 3000;        // Added to the batched move's budget per issue (#3525)
const BATCH_MOVE_TIMEOUT_CAP_MS = 90000; // Ceiling on that budget, below the 120000 ms Bash call limit (#4050)
const MOVE_BUDGET_MS = 90000;          // Shared by the batched move and its per-issue fallbacks (#4091), as done-preamble.js MOVE_BUDGET_MS
const MOVE_VERIFY_RESERVE_MS = 10000;  // Part of MOVE_BUDGET_MS the batched spawn leaves for the Branch reads after a failed batched move, as done-preamble.js (#4091, #4283)
const RUN_BUDGET_MS = 110000;         // Ends the link phase too, 10 s below the 120000 ms Bash call limit (#4091)
const LABEL_BATCH_CAP = 50;            // Issues per batched GraphQL label query (#3724)

/**
 * Budget for one batched `gh pmu move` over `count` issues (#3525). gh-pmu
 * writes each issue's field in turn, so a fixed single-issue budget kills a
 * large batch that would have succeeded. The default stays the floor; each
 * issue adds PER_ISSUE_MOVE_MS, above the ~1.5–2s per write observed. The
 * growth stops at BATCH_MOVE_TIMEOUT_CAP_MS (#4050): the script runs as one
 * Bash call whose default limit is 120000 ms, so an uncapped budget let one
 * spawn outlive its caller. done-preamble.js caps its batched move the same.
 * assignIssuesToBranch further clips it to what is left of MOVE_BUDGET_MS,
 * which the batched move and its per-issue fallbacks share (#4091).
 */
function batchMoveTimeoutMs(count) {
    return Math.min(DEFAULT_TIMEOUT_MS + PER_ISSUE_MOVE_MS * Math.max(0, count), BATCH_MOVE_TIMEOUT_CAP_MS);
}

function execSyncSafe(cmd) {
    try {
        const parts = cmd.split(/\s+/);
        if (ghRefusal(parts[0], parts.slice(1), execFileSync)) return null;
        return execFileSync(parts[0], parts.slice(1), { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    } catch {
        return null;
    }
}

async function execAsyncSafe(cmd, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const result = await execAsyncResult(cmd, args, timeoutMs);
    return result.ok ? result.stdout : null;
}

/**
 * Like execAsyncSafe, but a failure keeps its reason (#3525). execAsyncSafe's
 * null contract is left alone — about a dozen call sites test for it — and only
 * the batched move, whose failure was undiagnosable, uses this form.
 * Timeout detection is lib/exec.js normalizeTimeoutError's, not re-derived.
 * @param {string} cmd - executable to run
 * @param {string[]} args - arguments passed to it
 * @param {number} [timeoutMs=DEFAULT_TIMEOUT_MS] - kill the process after this many milliseconds
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string, timedOut: boolean, code: (number|string|null), timeoutMs: number}>}
 */
async function execAsyncResult(cmd, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
    return new Promise((resolve) => {
        const refused = ghRefusal(cmd, args, execFile);
        if (refused) return resolve({ ok: false, timedOut: false, code: refused.code, stdout: '', stderr: refused.message, timeoutMs });
        execFile(cmd, args, { encoding: 'utf-8', timeout: timeoutMs }, (err, stdout, stderr) => {
            const out = { stdout: (stdout || '').trim(), stderr: (stderr || '').trim(), timeoutMs };
            if (!err) return resolve({ ok: true, timedOut: false, code: 0, ...out });
            const normalized = normalizeTimeoutError(err, `${cmd} ${args.join(' ')}`, timeoutMs);
            const timedOut = normalized.code === 'ETIMEDOUT';
            resolve({ ok: false, timedOut, code: timedOut ? null : (err.code ?? null), ...out });
        });
    });
}

/** One-line reason for a failed execAsyncResult: the timeout, else exit code and stderr. */
function describeExecFailure(result) {
    if (result.timedOut) return `timed out after ${result.timeoutMs}ms`;
    const code = result.code === null || result.code === undefined ? 'unknown' : result.code;
    return result.stderr ? `exit ${code}: ${result.stderr}` : `exit ${code}`;
}

/**
 * Safely parse JSON response, returning null if invalid
 * Validates response looks like JSON before parsing to catch
 * gh-pmu help text output (which starts with "Specify one or more...")
 */
function safeJsonParse(str) {
    if (!str || typeof str !== 'string') return null;
    const trimmed = str.trim();
    // JSON must start with { or [
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        return null;
    }
    try {
        return JSON.parse(trimmed);
    } catch {
        return null;
    }
}

/**
 * Get the last version from git tags
 */
function getLastVersion() {
    try {
        const tag = execSyncSafe('git describe --tags --abbrev=0');
        if (tag) {
            const match = tag.match(/v?(\d+)\.(\d+)\.(\d+)/);
            if (match) {
                return {
                    major: parseInt(match[1], 10),
                    minor: parseInt(match[2], 10),
                    patch: parseInt(match[3], 10),
                    raw: tag
                };
            }
        }
    } catch (err) {
        if (showTiming) console.log(`  ⚠ getLastVersion failed: ${err.message}`);
    }
    return null;
}

/**
 * Get issue labels for a given issue number, through `gh pmu view N
 * --json=labels` (#3753) — the tool that performs the move, so a bare number
 * resolves to the repository `gh pmu move N` assigns, not to the one the
 * working directory's git remote names (which `gh issue view N` without
 * --repo reads). gh pmu returns labels as strings; a `{ name }` object is
 * read too.
 */
async function getIssueLabels(issueNumber) {
    for (let attempt = 0; attempt < 2; attempt++) {
        const result = await execAsyncSafe('gh', ['pmu', 'view', String(issueNumber), '--json=labels']);
        if (result) {
            try {
                const data = JSON.parse(result);
                const labels = (data.labels || []).map(l => (typeof l === 'string' ? l : l && l.name)).filter(Boolean);
                return { labels, loaded: true };
            } catch {
                // fall through to retry
            }
        }
        if (attempt === 0) {
            console.log(`  ⚠ getIssueLabels(#${issueNumber}): first attempt failed, retrying...`);
        }
    }
    console.log(`  ⚠ getIssueLabels(#${issueNumber}): retry failed — epic label detection unavailable`);
    return { labels: [], loaded: false };
}

/**
 * This repository as `{ owner, name }`, from `.gh-pmu.json` `repositories[0]`
 * under `root` (#3724) — never hardcoded. Null when the file, the entry or its
 * `owner/name` shape is missing, which sends every label fetch per issue.
 * Null too when more than one repository is configured (#3740): an issue
 * number alone does not say which repository it lives in, so the batch is
 * not tried, and each issue is read per issue through `gh pmu view` (#3753)
 * — the same resolution as the `gh pmu move` that assigns it.
 * @param {string} [root=process.cwd()]
 * @returns {{owner: string, name: string}|null}
 */
function readRepoSlug(root = process.cwd()) {
    try {
        const cfg = JSON.parse(fs.readFileSync(path.join(root, '.gh-pmu.json'), 'utf-8'));
        const slug = Array.isArray(cfg.repositories) && cfg.repositories.length === 1 ? cfg.repositories[0] : null;
        const match = typeof slug === 'string' ? slug.trim().match(/^([^/\s]+)\/([^/\s]+)$/) : null;
        return match ? { owner: match[1], name: match[2] } : null;
    } catch {
        return null;
    }
}

/**
 * One GraphQL query reading the labels of every issue in `numbers`, aliased
 * `i<N>`. Each value is interpolated into the document, so anything that is
 * not a positive safe integer is left out (#3760): it can neither change the
 * query's structure nor fail the chunk, and the caller fetches it per issue as
 * an issue the response did not answer.
 */
function buildLabelQuery(numbers) {
    const nodes = numbers
        .filter(n => Number.isSafeInteger(n) && n > 0)
        .map(n => `i${n}: issue(number: ${n}) { labels(first: 100) { nodes { name } } }`)
        .join(' ');
    return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${nodes} } }`;
}

/**
 * Labels for one chunk in a single `gh api graphql` call (#3724). Returns a
 * Map of the issues the response answered; an issue it omitted or returned as
 * null is absent, so the caller fetches it per issue. Returns null when the
 * call failed outright or its output carries no `data.repository` — the
 * whole chunk then falls back. gh exits non-zero when a response carries
 * `errors` (a number that resolves to no issue), so partial data on a failed
 * exit is still read.
 */
async function fetchLabelChunk(numbers, repo) {
    const result = await execAsyncResult('gh', [
        'api', 'graphql',
        '-f', `query=${buildLabelQuery(numbers)}`,
        '-f', `owner=${repo.owner}`,
        '-f', `name=${repo.name}`,
    ]);
    const parsed = safeJsonParse(result.stdout);
    const repository = parsed && parsed.data && parsed.data.repository;
    if (!repository || typeof repository !== 'object') {
        console.log(`  ⚠ batched label fetch failed (${result.ok ? 'no repository in response' : describeExecFailure(result)}) — fetching ${numbers.length} issue(s) one at a time`);
        return null;
    }
    const answered = new Map();
    for (const num of numbers) {
        const node = repository[`i${num}`];
        const nodes = node && node.labels && Array.isArray(node.labels.nodes) ? node.labels.nodes : null;
        if (!nodes) continue;
        answered.set(num, { labels: nodes.map(l => l && l.name).filter(Boolean), loaded: true });
    }
    return answered;
}

/**
 * Fetch labels once per issue (#3283). The branch-tracker check and epic
 * expansion read the same labels, so main() builds this map once and hands it
 * to both rather than letting each fetch every issue again.
 *
 * Batched (#3724): one `gh api graphql` call per LABEL_BATCH_CAP issues,
 * repository from `.gh-pmu.json`. A failed chunk falls back to per-issue
 * getIssueLabels() for all of its issues; a successful one, only for the
 * issues it omitted — never recorded `loaded: true` with empty labels. The
 * per-issue fallback runs at most PARALLEL_BATCH_SIZE in flight.
 *
 * @param {number[]} issueNumbers
 * @param {{root?: string}} [options] - directory holding `.gh-pmu.json` (default: cwd)
 * @returns {Promise<Map<number, {labels: string[], loaded: boolean}>>}
 */
async function fetchLabelMap(issueNumbers, options = {}) {
    startTimer('fetchLabelMap');
    const map = new Map();
    const uniqueIssues = [...new Set(issueNumbers)];
    const repo = uniqueIssues.length > 0 ? readRepoSlug(options.root) : null;
    const fallback = [];
    if (!repo) {
        fallback.push(...uniqueIssues);
    } else {
        for (let i = 0; i < uniqueIssues.length; i += LABEL_BATCH_CAP) {
            const chunk = uniqueIssues.slice(i, i + LABEL_BATCH_CAP);
            const answered = await fetchLabelChunk(chunk, repo);
            for (const num of chunk) {
                if (answered && answered.has(num)) map.set(num, answered.get(num));
                else fallback.push(num);
            }
        }
    }
    let next = 0;
    async function worker() {
        while (next < fallback.length) {
            const num = fallback[next++];
            map.set(num, await getIssueLabels(num));
        }
    }
    const workers = Math.min(PARALLEL_BATCH_SIZE, fallback.length);
    await Promise.all(Array.from({ length: workers }, worker));
    endTimer('fetchLabelMap');
    return map;
}

/**
 * Group backlog issues for the listing by the labels fetchLabelMap() read
 * (#3556). `gh pmu list --json` offers no labels field, so reading `i.labels`
 * put every issue in Other and never fetched epic sub-issue counts.
 *
 * Label names are compared lower-cased, as expandEpicSubIssues and
 * findBranchTrackers compare them (#3571). An issue carrying more than one
 * type label is listed in exactly one group: the first matching type in TYPES
 * order (epic, bug, enhancement, story), so the listing never shows an issue
 * twice and agrees with the backlog count.
 *
 * @param {{number: number, title: string}[]} backlog
 * @param {Map<number, {labels: string[], loaded: boolean}>} labelMap
 * @returns {{epics: object[], bugs: object[], enhancements: object[], stories: object[], other: object[]}}
 */
function groupBacklogByLabel(backlog, labelMap) {
    const labelsOf = (i) => (labelMap.get(i.number) || { labels: [] }).labels;
    const has = (i, l) => labelsOf(i).some(name => String(name).toLowerCase() === l);
    const TYPES = ['epic', 'bug', 'enhancement', 'story'];
    const typeOf = (i) => TYPES.find(l => has(i, l)) || null;
    return {
        epics: backlog.filter(i => typeOf(i) === 'epic'),
        bugs: backlog.filter(i => typeOf(i) === 'bug'),
        enhancements: backlog.filter(i => typeOf(i) === 'enhancement'),
        stories: backlog.filter(i => typeOf(i) === 'story'),
        other: backlog.filter(i => typeOf(i) === null),
    };
}

/**
 * The backlog listing's closing hint (#3556): the branch goes in `--branch`,
 * the only form parseAssignArgs accepts since the positional slash-bearing
 * branch was retired (#2554, #3030).
 *
 * @param {string} branch
 * @returns {string}
 */
function backlogAssignHint(branch) {
    return `To assign specific issues: /assign-branch #N #M --branch ${branch}`;
}

/**
 * Expand epic issues into their sub-issues for bulk assignment.
 * When an issue with the 'epic' label is passed, fetches its sub-issues
 * and adds them to the issue list. Returns both the expanded list and
 * a Set of sub-issue numbers (for tracker linking exclusion).
 *
 * @param {number[]} issueNumbers - Issue numbers from args
 * @param {Map<number, {labels: string[], loaded: boolean}>} [labelMap] - Labels
 *   already fetched by fetchLabelMap; fetched here when omitted
 * @returns {Promise<{expanded: number[], epicSubIssues: Set<number>}>}
 */
async function expandEpicSubIssues(issueNumbers, labelMap) {
    const expanded = [];
    const epicSubIssues = new Set();
    const labelsByIssue = labelMap || await fetchLabelMap(issueNumbers);

    for (const num of issueNumbers) {
        expanded.push(num);
        const { labels, loaded } = labelsByIssue.get(num) || await getIssueLabels(num);

        if (!loaded) {
            console.log(`  ⚠ Epic #${num}: label detection failed — assign sub-issues manually`);
            continue;
        }

        // Canary: detect malformed label entries (e.g., from corrupted jq output)
        const validLabelPattern = /^[a-z0-9][a-z0-9 _-]*$/i;
        const malformed = labels.filter(l => !validLabelPattern.test(l));
        if (malformed.length > 0) {
            console.log(`  ⚠ Epic #${num}: malformed labels detected: ${malformed.join(', ')} — label data may be corrupted`);
        }

        if (!labels.some(l => l.toLowerCase() === 'epic')) continue;

        // Fetch sub-issues for this epic
        const result = await execAsyncSafe('gh', ['pmu', 'sub', 'list', String(num), '--json']);
        const data = safeJsonParse(result);
        const children = data && data.children ? data.children : [];

        if (children.length > 0) {
            const childNums = children.map(c => `#${c.number}`).join(', ');
            console.log(`  ↳ Epic #${num}: expanded ${children.length} sub-issues (${childNums})`);
            for (const child of children) {
                expanded.push(child.number);
                epicSubIssues.add(child.number);
            }
        } else {
            console.log(`  ⚠ Epic #${num}: has no sub-issues to expand`);
        }
    }

    return { expanded, epicSubIssues };
}

/**
 * Classify an expansion result for reporting purposes.
 * @param {object} opts
 * @param {number} opts.issueNumber
 * @param {boolean} opts.isEpic - Whether the issue has the epic label
 * @param {boolean} opts.labelsLoaded - Whether labels were successfully fetched
 * @param {Array} opts.children - Sub-issues found
 * @returns {{ status: string, count: number, warning: string|null }}
 */
function classifyExpansionResult({ issueNumber, isEpic, labelsLoaded, children }) {
    if (!labelsLoaded) {
        return {
            status: 'label_failed',
            count: 0,
            warning: `Epic #${issueNumber}: label detection failed — assign sub-issues manually`
        };
    }

    if (!isEpic) {
        return { status: 'not_epic', count: 0, warning: null };
    }

    if (children.length === 0) {
        return {
            status: 'no_children',
            count: 0,
            warning: `Epic #${issueNumber}: has no sub-issues to expand`
        };
    }

    return { status: 'expanded', count: children.length, warning: null };
}

/**
 * Identify which of the given issue numbers are branch trackers (have the
 * 'branch' label). Used to reject assignment operations targeting trackers
 * (#2403). Failed label fetches are treated as non-tracker — getIssueLabels
 * already emits a warning, so this function does not block on transient
 * fetch failures.
 *
 * @param {number[]} issueNumbers
 * @param {Map<number, {labels: string[], loaded: boolean}>} [labelMap] - Labels
 *   already fetched by fetchLabelMap; fetched here when omitted
 * @returns {Promise<number[]>} Issue numbers that are branch trackers
 */
async function findBranchTrackers(issueNumbers, labelMap) {
    const trackers = [];
    const labelsByIssue = labelMap || await fetchLabelMap(issueNumbers);
    for (const num of issueNumbers) {
        const { labels } = labelsByIssue.get(num) || await getIssueLabels(num);
        if (labels.some(l => l.toLowerCase() === 'branch')) {
            trackers.push(num);
        }
    }
    return trackers;
}

/**
 * Generate branch name suggestions based on context
 */
function generateBranchSuggestions(lastVersion, userInput, labels) {
    const suggestions = [];
    const hasBugLabel = labels.some(l => l.toLowerCase() === 'bug' || l.toLowerCase() === 'hotfix');
    const hasFeatureLabel = labels.some(l => ['enhancement', 'feature', 'epic', 'story'].includes(l.toLowerCase()));

    if (lastVersion) {
        const nextPatch = `v${lastVersion.major}.${lastVersion.minor}.${lastVersion.patch + 1}`;
        suggestions.push({
            branch: `patch/${nextPatch}`,
            description: `Next patch version (bug fixes only)`,
            recommended: hasBugLabel && !hasFeatureLabel
        });

        const nextMinor = `v${lastVersion.major}.${lastVersion.minor + 1}.0`;
        suggestions.push({
            branch: `release/${nextMinor}`,
            description: `Next minor version (new features)`,
            recommended: hasFeatureLabel && !hasBugLabel
        });

        const nextMajor = `v${lastVersion.major + 1}.0.0`;
        suggestions.push({
            branch: `release/${nextMajor}`,
            description: `Next major version (breaking changes)`
        });
    }

    if (userInput && !userInput.includes('/')) {
        const cleanName = userInput.replace(/^v/, '').replace(/[^a-zA-Z0-9.-]/g, '-');
        if (hasBugLabel) {
            suggestions.push({ branch: `patch/${cleanName}`, description: `Your input with patch prefix` });
        } else {
            suggestions.push({ branch: `release/${cleanName}`, description: `Your input with release prefix` });
        }
    }

    if (userInput && userInput.includes('/')) {
        suggestions.unshift({ branch: userInput, description: `Your specified branch`, recommended: true });
    }

    if (suggestions.length > 0 && !suggestions.some(s => s.recommended)) {
        suggestions[0].recommended = true;
    }

    return suggestions;
}

/**
 * Get sub-issue count - async version for parallel fetching
 */
async function getSubIssueCountAsync(issueNumber) {
    // Note: gh pmu sub list uses --json as boolean flag, not field selector
    const result = await execAsyncSafe('gh', ['pmu', 'sub', 'list', String(issueNumber), '--json']);
    const data = safeJsonParse(result);
    if (!data) return 0;
    if (data.children) return data.children.length;
    if (Array.isArray(data)) return data.length;
    return 0;
}

/**
 * Get open branches via label-based query (~0.8s).
 * Uses getAllOpenTrackers() to fetch all open branch tracker issues and parse
 * branch names from their titles. Returns tracker numbers alongside branch data
 * for correct tracker linking (fixes multi-branch bug where the old approach
 * always returned the active branch's tracker).
 */
function getOpenBranches() {
    startTimer('getOpenBranches');
    const trackers = getAllOpenTrackers();
    const branches = trackers.map(t => ({ version: t.branch, name: t.branch, tracker: t.number }));
    endTimer('getOpenBranches');
    return branches;
}

/**
 * Resolve the branch for an assignment that names none (#3160). One open
 * tracker is used as before, active or not. With 2+, the tracker carrying the
 * `active` label wins — but only when exactly one does and it is open; anything
 * else is ambiguous, never a guess.
 *
 * @param {{branches: Array<{name: string, tracker: number}>, activeTrackers: number[]|null}} input
 *   `activeTrackers` is findActiveTrackers(): null when the lookup failed.
 * @returns {{branch: string, source: 'single'|'active'}|{branch: null, ambiguous: true,
 *   reason: 'no-active'|'multiple-active'|'active-not-open'|'active-lookup-failed'}}
 */
function resolveImplicitBranch({ branches, activeTrackers }) {
    if (branches.length === 1) return { branch: branches[0].name, source: 'single' };
    const ambiguous = (reason) => ({ branch: null, ambiguous: true, reason });
    if (activeTrackers === null) return ambiguous('active-lookup-failed');
    if (activeTrackers.length === 0) return ambiguous('no-active');
    if (activeTrackers.length > 1) return ambiguous('multiple-active');
    const active = branches.find(b => b.tracker === activeTrackers[0]);
    return active ? { branch: active.name, source: 'active' } : ambiguous('active-not-open');
}

const AMBIGUITY_REASONS = {
    'no-active': 'no open tracker carries the active label',
    'multiple-active': 'more than one open tracker carries the active label',
    'active-not-open': 'the active-labeled tracker is not among the open trackers',
    'active-lookup-failed': 'the active-label lookup failed',
};

/**
 * Report an ambiguous implicit branch and fail (#3160). It used to print help
 * and exit 0, which a caller such as /work --assign read as an assignment.
 * Written to stderr so performAssignment() carries it into ASSIGN_FAILED.
 *
 * @param {{reason: string}} resolution
 * @param {Array<{name: string}>} branches
 * @param {{error: Function, exitCode: number}} [io] process-like sink; defaults to console + process
 */
function reportUnresolvedBranch(resolution, branches, io = { error: console.error, set exitCode(v) { process.exitCode = v; } }) {
    io.error(`BRANCH_AMBIGUOUS: ${AMBIGUITY_REASONS[resolution.reason] || resolution.reason}. No issues were assigned.`);
    io.error(`Open branches: ${branches.map(b => b.name).join(', ')}`);
    io.error('Re-run with --branch <name>.');
    io.exitCode = 1;
}

/**
 * Check if an issue has a branch/release field assigned
 * Checks multiple field names for compatibility across projects
 */
function hasBranchAssigned(issue) {
    const fv = issue.fieldValues;
    if (!fv) return false;
    // Check common field names (case-sensitive as returned by GitHub)
    return !!(fv.Branch || fv.Release || fv.branch || fv.release);
}

/**
 * Get issues by status (gh pmu handles caching internally)
 * @param {string} status - Status to query (default: 'backlog')
 */
async function getIssuesByStatus(status = 'backlog') {
    startTimer(`getIssuesByStatus(${status})`);
    const cmd = `gh pmu list --status ${status} --json=number,title,fieldValues`;
    const result = await execAsyncSafe('gh', ['pmu', 'list', '--status', status, '--json=number,title,fieldValues']);

    if (showTiming) {
        console.log(`  📋 Command: ${cmd}`);
        console.log(`  📋 Result length: ${result ? result.length : 'null'}`);
        if (result && result.length < 500) {
            console.log(`  📋 Result preview: ${result.substring(0, 200)}...`);
        }
    }

    const data = safeJsonParse(result);

    if (showTiming) {
        console.log(`  📋 Parsed data: ${data ? 'success' : 'null/failed'}`);
    }

    if (data) {
        const items = data.items || data || [];
        if (showTiming) {
            console.log(`  📋 Items found: ${items.length}`);
        }
        const filtered = items.filter(i => !hasBranchAssigned(i));
        if (showTiming) {
            console.log(`  📋 After filtering (no branch): ${filtered.length}`);
        }
        endTimer(`getIssuesByStatus(${status})`);
        return filtered;
    }

    if (showTiming) {
        console.log(`  ⚠️ No data returned from gh pmu list`);
    }
    endTimer(`getIssuesByStatus(${status})`);
    return [];
}

/**
 * Assign one issue to a branch. `execAsyncSafe` resolves null when
 * `gh pmu move` exits non-zero, so null is a failure — logged and returned
 * false, matching removeFromBranch (#3359, from #3054 item 3).
 * @returns {Promise<boolean>} true only when the move succeeded
 */
async function assignToBranch(issueNumber, branch, useCurrent = false) {
    try {
        const branchArg = useCurrent ? 'current' : branch;
        const displayBranch = useCurrent ? `${branch} (current)` : branch;
        console.log(`  → Assigning #${issueNumber} to ${displayBranch}`);
        const moveResult = await execAsyncSafe('gh', ['pmu', 'move', String(issueNumber), '--branch', branchArg]);
        if (moveResult === null) {
            console.log(`    ⚠ Failed to assign #${issueNumber} to ${displayBranch}`);
            return false;
        }
        return true;
    } catch (err) {
        console.log(`    ⚠ Failed to assign #${issueNumber}: ${err.message}`);
        return false;
    }
}

/**
 * Assign several issues in one `gh pmu move <N1> <N2> … --branch <b>` call
 * (#3359). A non-zero exit does not say which issue failed, so it falls back
 * to per-issue moves — in parallel batches above PARALLEL_THRESHOLD — and each
 * failing issue is named by assignToBranch.
 *
 * The batched move and its fallbacks share one MOVE_BUDGET_MS (#4091), as
 * done-preamble.js moveManyToDone's do (#4050): the batched spawn's timeout is
 * clipped to what is left of it less MOVE_VERIFY_RESERVE_MS, and a fallback —
 * bounded by DEFAULT_TIMEOUT_MS — starts only while that bound still fits. A
 * parallel group's members start together, so the group is checked once,
 * before it starts. After a batched move that did not succeed — cut off by its
 * timeout or failed on its own (#4283) — each member's Branch field is read
 * within the reserve: a member already on the
 * branch is assigned (and so linked), the rest fall back while the budget
 * fits. A member left without a fallback is reported as attempted by the
 * batched move; "not attempted — move budget spent" is only for a batch whose
 * budget was spent before the batched move could start. Neither is assigned.
 * The budget runs from `start`: main passes the script's own start through
 * assignAndLink, so its preparation time is deducted, as done-preamble.js
 * runBatch's is; the link phase after it is bounded by RUN_BUDGET_MS.
 * @param {number[]} issueNumbers
 * @param {string} branch
 * @param {boolean} [useCurrent=false]
 * @param {{ now?: Function, start?: number, budgetMs?: number, readBranch?: Function }} [deps] -
 *   `start` is when the budget began (defaults to now); `readBranch(n, timeoutMs)`
 *   resolves an issue's Branch field (defaults to readIssueBranch); injectable for tests
 * @returns {Promise<number[]>} the issues actually assigned, in input order
 */
async function assignIssuesToBranch(issueNumbers, branch, useCurrent = false, deps = {}) {
    if (issueNumbers.length === 0) return [];
    const branchArg = useCurrent ? 'current' : branch;
    const displayBranch = useCurrent ? `${branch} (current)` : branch;
    const now = deps.now || Date.now;
    const budgetMs = deps.budgetMs ?? MOVE_BUDGET_MS;
    const start = deps.start ?? now();
    const remaining = () => budgetMs - (now() - start);
    const notAttempted = (num) => console.log(`    ⚠ #${num} not attempted — move budget spent (${budgetMs} ms)`);

    // gh-pmu refuses a multi-issue move without --yes ("use --yes to confirm
    // bulk update of N issues") before updating anything.
    const confirm = issueNumbers.length > 1 ? ['--yes'] : [];
    // The batched spawn leaves MOVE_VERIFY_RESERVE_MS of the budget unused, so
    // a board read still fits after a cut-off or a failure. execFile reads a
    // timeout of 0 as "none", so a budget that leaves nothing skips the spawn.
    const timeout = Math.min(batchMoveTimeoutMs(issueNumbers.length), remaining() - MOVE_VERIFY_RESERVE_MS);
    if (timeout <= 0) {
        for (const num of issueNumbers) notAttempted(num);
        return [];
    }
    startTimer('batchAssign');
    const batched = await execAsyncResult('gh', ['pmu', 'move', ...issueNumbers.map(String), '--branch', branchArg, ...confirm],
        timeout);
    endTimer('batchAssign');
    if (batched.ok) {
        for (const num of issueNumbers) console.log(`  → Assigned #${num} to ${displayBranch}`);
        return [...issueNumbers];
    }

    console.log(`  ⚠ Batched move failed (${describeExecFailure(batched)}) — assigning one issue at a time to find the failures`);
    const done = new Set();
    // Whenever the batched move ran and did not succeed, each member's Branch
    // field is read, side by side, within the reserve the spawn left unused
    // (#4092); a member already on the branch is assigned, so it is linked to
    // the tracker like any other, and is not moved again. Not only after a
    // cut-off (#4277, #4283): a cut-off call may have set some members' Branch
    // before it died, and gh-pmu prints `failed` — and exits non-zero — for a
    // member whose alias came back with an error, a mutation GitHub may still
    // have applied. done-preamble.js moveManyToDone reads board status the same way.
    const boardBranch = new Map();
    const readBranch = deps.readBranch || readIssueBranch;
    const read = await Promise.all(issueNumbers.map(async (num) => {
        try { return await readBranch(num, MOVE_VERIFY_RESERVE_MS); } catch (_e) { return null; }
    }));
    const how = batched.timedOut ? 'the batched move was cut off' : 'the batched move reported failure';
    issueNumbers.forEach((num, i) => {
        boardBranch.set(num, read[i]);
        if (read[i] === branch) {
            done.add(num);
            console.log(`  → Assigned #${num} to ${displayBranch} (confirmed on the board after ${how})`);
        }
    });
    // A member the batched call attempted but did not confirm, with no fallback
    // left in the budget: said so, with the Branch value read, never "not attempted".
    const noFallback = (num) => {
        const seen = boardBranch.get(num);
        const outcome = batched.timedOut ? `was cut off by its ${timeout} ms timeout` : 'failed';
        console.log(`    ⚠ #${num} not assigned: the batched move attempted it and ${outcome} ` +
            `(Branch field ${seen == null ? 'unreadable' : `"${seen}"`}), and no fallback fit the ${budgetMs} ms move budget`);
    };
    const pending = issueNumbers.filter(num => !done.has(num));
    const fits = () => remaining() >= DEFAULT_TIMEOUT_MS;
    startTimer('perIssueAssign');
    if (pending.length > PARALLEL_THRESHOLD) {
        for (let i = 0; i < pending.length; i += PARALLEL_BATCH_SIZE) {
            const batch = pending.slice(i, i + PARALLEL_BATCH_SIZE);
            if (!fits()) {
                batch.forEach(noFallback);
                continue;
            }
            const results = await Promise.all(
                batch.map(num => assignToBranch(num, branch, useCurrent).then(ok => ({ num, ok })))
            );
            for (const r of results) if (r.ok) done.add(r.num);
        }
    } else {
        for (const num of pending) {
            if (!fits()) {
                noFallback(num);
                continue;
            }
            if (await assignToBranch(num, branch, useCurrent)) done.add(num);
        }
    }
    endTimer('perIssueAssign');
    return issueNumbers.filter(num => done.has(num));
}

/**
 * Read one issue's Branch field (`gh pmu view <n> --json=branch`, #4091).
 * @param {number} issueNumber
 * @param {number} timeoutMs - bound on the spawn
 * @returns {Promise<string|null>} the branch name, or null when the read
 *   failed or its output carries none
 */
async function readIssueBranch(issueNumber, timeoutMs) {
    const out = await execAsyncSafe('gh', ['pmu', 'view', String(issueNumber), '--json=branch'], timeoutMs);
    const data = safeJsonParse(out);
    return data && typeof data.branch === 'string' && data.branch.trim() ? data.branch.trim() : null;
}

/**
 * GitHub's refusal once a parent holds its maximum of sub-issues (#3404):
 * "Parent cannot have more than 100 sub-issues". A platform limit, not a
 * transient failure, so it is reported once per run rather than per child.
 */
const SUB_ISSUE_LIMIT_PATTERN = /cannot have more than (\d+) sub-issues/i;
const DEFAULT_SUB_ISSUE_LIMIT = 100;

/**
 * The link outcome every link path returns and `--link-json` prints (#3405).
 * `reasons` maps each `failed` child to its failure text; `limitSize` is the
 * limit GitHub named when any child landed in `limit`.
 * @returns {{linked: number, already: number, failed: number[], limit: number[], limitSize: number|null, reasons: Object<string, string>}}
 */
function emptyLinkOutcome() {
    return { linked: 0, already: 0, failed: [], limit: [], limitSize: null, reasons: {} };
}

/**
 * The sub-issue limit a gh-pmu failure message names, or null when the
 * failure is anything else.
 * @param {string} text
 * @returns {number|null}
 */
function subIssueLimitIn(text) {
    const m = SUB_ISSUE_LIMIT_PATTERN.exec(String(text || ''));
    return m ? Number(m[1]) : null;
}

/**
 * Whether a single-child `gh pmu sub add <tracker> <child>` reported the
 * child as already under this tracker: gh-pmu 1.8.0 prints
 * `✓ Issue #N is already a sub-issue of #T` and exits zero. A line naming a
 * different parent is not a match.
 * @param {string} output - stdout of the run
 * @param {number|string} issueNumber
 * @param {number|string} tracker
 * @returns {boolean}
 */
function isSingleChildAlreadyLinked(output, issueNumber, tracker) {
    const m = /^\s*✓\s+Issue #(\d+) is already a sub-issue of #(\d+)\s*$/m.exec(String(output || ''));
    return !!m && Number(m[1]) === Number(issueNumber) && Number(m[2]) === Number(tracker);
}

/**
 * Link a single issue to the branch tracker as a sub-issue. Logs success or
 * failure (never swallows errors silently); a sub-issue-limit refusal is left
 * to the caller's one warning.
 *
 * An issue linked alone is classified as it would be in a batch (#3413): a
 * child already under this tracker is `already`, a success. gh-pmu 1.8.0
 * reports one child as `✓ Issue #N is already a sub-issue of #T`, not in the
 * multi-child `✓ #N:` form; both are read, and a `✓ #N:` / `✗ #N:` line, when
 * printed, decides before the substring test can misread a title. Only output
 * carrying none of these falls back to the exit status and the substring test.
 *
 * A call that reports no outcome is classified as in linkBatchToTracker
 * (#4229, #4240, #4328): a failed call with no per-child line, or an exit 0
 * that printed nothing, leaves the outcome unknown, and one read of the
 * tracker's sub-issue list decides it. The reason is unreportedReason's: the
 * stderr minus gh's retry-warning lines, else `exit N`, the timeout or `no
 * result reported`. A sub-issue-limit refusal is the limit with no read, and
 * printed success output is linked with no read.
 * @param {number} [timeoutMs=DEFAULT_TIMEOUT_MS] - bound on the spawn (#4091)
 * @param {{readTimeoutMs?: function(): number}} [options] - bound on the list
 *   read, taken when it starts; defaults to DEFAULT_TIMEOUT_MS
 * @returns {Promise<{result: 'linked'|'already'|'failed'|'limit', limit?: number, reason?: string}>}
 */
function linkOneToTracker(issueNumber, tracker, timeoutMs = DEFAULT_TIMEOUT_MS, options = {}) {
    const readTimeoutMs = options.readTimeoutMs || (() => DEFAULT_TIMEOUT_MS);
    return new Promise((resolve) => {
        const subAddArgs = ['pmu', 'sub', 'add', String(tracker), String(issueNumber)];
        const refused = ghRefusal('gh', subAddArgs, execFile);
        if (refused) {
            console.log(`    ⚠ Failed to link #${issueNumber} to tracker #${tracker}: ${refused.message}`);
            return resolve({ result: 'failed', reason: refused.message });
        }
        execFile('gh', subAddArgs,
            { encoding: 'utf-8', timeout: timeoutMs }, (err, stdout, stderr) => {
                const fail = (reason) => {
                    const limit = subIssueLimitIn(reason);
                    if (limit) return resolve({ result: 'limit', limit });
                    console.log(`    ⚠ Failed to link #${issueNumber} to tracker #${tracker}: ${reason}`);
                    return resolve({ result: 'failed', reason });
                };
                const linked = (how = '') => {
                    console.log(`    ↳ Linked #${issueNumber} to tracker #${tracker}${how}`);
                    return resolve({ result: 'linked' });
                };
                const line = parseSubAddBatchOutput(stdout).get(Number(issueNumber));
                if ((line && line.result === 'already') ||
                    isSingleChildAlreadyLinked(stdout, issueNumber, tracker)) {
                    console.log(`    ↳ #${issueNumber} already linked to tracker #${tracker}`);
                    return resolve({ result: 'already' });
                }
                if (line && line.result === 'failed') return fail(line.detail);
                if (line && line.result === 'linked') return linked();
                // #4240, #4328: no per-child line, and the call failed or
                // printed nothing — the outcome is unreported, and the
                // tracker's list decides it, as in linkBatchToTracker. A
                // stderr reason does not show the link did not land; only
                // the sub-issue limit is decided without the read.
                const fromTracker = () => {
                    const reason = unreportedReason(err, stderr, timeoutMs);
                    if (subIssueLimitIn(reason)) return fail(reason);
                    return classifyFromTracker([issueNumber], tracker, reason, readTimeoutMs())
                        .then(found => (found.linked.length > 0 ? linked(' (read from its sub-issues)') : fail(found.failed[issueNumber])));
                };
                const output = (stdout || '').trim();
                if (err || !output) return fromTracker();
                if (output.includes('already') && (output.includes('parent') || output.includes('sub-issue'))) {
                    console.log(`    ⚠ #${issueNumber} already has a parent — skipped`);
                    return resolve({ result: 'failed', reason: output });
                }
                return linked();
            });
    });
}

/**
 * Whether this gh-pmu's `sub add` takes several children (gh-pmu 1.8.0,
 * gh-pmu#945), read from the `<child-issue>...` usage line of its help. The
 * framework enforces no minimum gh-pmu version, so an older one — or a help
 * call that fails — means the per-child loop.
 * @param {number} [timeoutMs=DEFAULT_TIMEOUT_MS] - bound on the help call (#4091)
 * @returns {Promise<boolean>}
 */
async function detectMultiChildSubAdd(timeoutMs = DEFAULT_TIMEOUT_MS) {
    const help = await execAsyncSafe('gh', ['pmu', 'sub', 'add', '--help'], timeoutMs);
    return !!help && /<child-issue>\.\.\./.test(help);
}

/**
 * Parse a multi-child `gh pmu sub add` run: one `✓ #N: <title>`,
 * `✓ #N: already linked` or `✗ #N: <reason>` line per child (gh-pmu 1.8.0).
 * The header and summary lines carry no `#N:` marker and are skipped.
 * @param {string} output - stdout of the run, whether it exited zero or not
 * @returns {Map<number, {result: 'linked'|'already'|'failed', detail: string}>}
 */
function parseSubAddBatchOutput(output) {
    const results = new Map();
    for (const line of String(output || '').split(/\r?\n/)) {
        const m = line.match(/^\s*([✓✗])\s+#(\d+):\s*(.*)$/);
        if (!m) continue;
        const detail = m[3].trim();
        let result = 'failed';
        if (m[1] === '✓') result = detail === 'already linked' ? 'already' : 'linked';
        results.set(Number(m[2]), { result, detail });
    }
    return results;
}

/**
 * gh's own retry notice (#4229): `Warning: transient error, retrying in 1.1s...`.
 * gh prints it to stderr while it retries a call that then succeeds, so it is
 * never a failure reason.
 */
const GH_RETRY_WARNING_LINE = /^\s*Warning:.*\bretrying\b.*$/i;

/**
 * stderr with gh's retry-warning lines removed (#4229).
 * @param {string} text
 * @returns {string} what is left, trimmed; '' when only warnings were printed
 */
function stripRetryWarnings(text) {
    return String(text || '').split(/\r?\n/).filter(l => !GH_RETRY_WARNING_LINE.test(l)).join('\n').trim();
}

/** Whether a `sub add` spawn was killed at its bound; lib/exec.js decides. */
function subAddTimedOut(err, timeoutMs) {
    return normalizeTimeoutError(err, 'gh pmu sub add', timeoutMs).code === 'ETIMEDOUT';
}

/**
 * Why a `sub add` left a child unreported (#4229): its stderr minus gh's retry
 * warnings, else the timeout or the exit code. Never the warning text.
 * @param {Error|null} err - the execFile error, if any
 * @param {string} stderr
 * @param {number} timeoutMs - the spawn's bound, named on a timeout
 * @returns {string}
 */
function unreportedReason(err, stderr, timeoutMs) {
    const cleaned = stripRetryWarnings(stderr);
    if (cleaned) return cleaned;
    if (err && subAddTimedOut(err, timeoutMs)) {
        return `timed out after ${timeoutMs}ms`;
    }
    if (err) return `exit ${err.code === null || err.code === undefined ? 'unknown' : err.code}`;
    return 'no result reported';
}

/**
 * The tracker's sub-issue numbers, from one `gh pmu sub list <tracker> --json`
 * (#4229) — the record of which links landed when `sub add` printed no
 * per-child line or timed out.
 * @param {number} tracker
 * @param {number} timeoutMs - bound on the read; none is made at 0 or below
 * @returns {Promise<Set<number>|null>} null when the read failed or was not made
 */
async function readTrackerChildren(tracker, timeoutMs) {
    if (!(timeoutMs > 0)) return null;
    const data = safeJsonParse(await execAsyncSafe('gh', ['pmu', 'sub', 'list', String(tracker), '--json'], timeoutMs));
    if (!data || !Array.isArray(data.children)) return null;
    return new Set(data.children.map(c => Number(c && c.number)));
}

/**
 * Classify children `sub add` left unreported from the tracker's sub-issue list
 * (#4229): present is linked, absent is failed with `reason`. An unreadable
 * list leaves each failed with `reason`, saying the list could not be read.
 * @param {number[]} unknown - children with no per-child result
 * @param {number} tracker
 * @param {string} reason - unreportedReason's text
 * @param {number} timeoutMs - bound on the list read
 * @returns {Promise<{linked: number[], failed: Object<string, string>}>}
 */
async function classifyFromTracker(unknown, tracker, reason, timeoutMs) {
    const children = await readTrackerChildren(tracker, timeoutMs);
    const result = { linked: [], failed: {} };
    for (const num of unknown) {
        if (children && children.has(Number(num))) result.linked.push(num);
        else if (children) result.failed[num] = `${reason}; not a sub-issue of #${tracker}`;
        else result.failed[num] = `${reason}; sub-issues of #${tracker} could not be read`;
    }
    return result;
}

/**
 * Link several issues in one `gh pmu sub add <tracker> <children…>` call.
 * gh-pmu links every child it can and exits non-zero if any failed, so the
 * per-child lines are read either way and nothing is retried: a retry would
 * only meet the same different-parent refusal.
 *
 * A child with no per-child line — gh printed only retry warnings, or the call
 * timed out — is unknown, not failed (#4229): one `gh pmu sub list` read then
 * decides each such child, bounded by `options.readTimeoutMs()`.
 * @param {number} [timeoutMs=DEFAULT_TIMEOUT_MS] - bound on the spawn (#4091)
 * @param {{readTimeoutMs?: function(): number}} [options] - bound on the list
 *   read, taken when it starts; defaults to DEFAULT_TIMEOUT_MS
 */
function linkBatchToTracker(issueNumbers, tracker, timeoutMs = DEFAULT_TIMEOUT_MS, options = {}) {
    const readTimeoutMs = options.readTimeoutMs || (() => DEFAULT_TIMEOUT_MS);
    return new Promise((resolve) => {
        const subAddArgs = ['pmu', 'sub', 'add', String(tracker), ...issueNumbers.map(String)];
        const outcome = emptyLinkOutcome();
        const fail = (num, reason) => {
            const limit = subIssueLimitIn(reason);
            if (limit) {
                outcome.limit.push(num);
                outcome.limitSize = limit;
                return;
            }
            outcome.failed.push(num);
            outcome.reasons[num] = reason;
            console.log(`    ⚠ Failed to link #${num} to tracker #${tracker}: ${reason}`);
        };
        const settle = async (err, stdout, stderr) => {
            const parsed = parseSubAddBatchOutput(stdout);
            const unknown = [];
            for (const num of issueNumbers) {
                const r = parsed.get(num);
                if (r && r.result === 'linked') {
                    outcome.linked++;
                    console.log(`    ↳ Linked #${num} to tracker #${tracker}`);
                } else if (r && r.result === 'already') {
                    outcome.already++;
                    console.log(`    ↳ #${num} already linked to tracker #${tracker}`);
                } else if (r) {
                    fail(num, r.detail);
                } else {
                    unknown.push(num);
                }
            }
            if (unknown.length > 0) {
                const reason = unreportedReason(err, stderr, timeoutMs);
                if (subIssueLimitIn(reason)) {
                    unknown.forEach(num => fail(num, reason));
                } else {
                    const found = await classifyFromTracker(unknown, tracker, reason, readTimeoutMs());
                    for (const num of unknown) {
                        if (found.linked.includes(num)) {
                            outcome.linked++;
                            console.log(`    ↳ Linked #${num} to tracker #${tracker} (read from its sub-issues)`);
                        } else {
                            fail(num, found.failed[num]);
                        }
                    }
                }
            }
            outcome.failed.sort((a, b) => issueNumbers.indexOf(a) - issueNumbers.indexOf(b));
            resolve(outcome);
        };
        // #4090: a refusal fails every child with its reason; nothing ran, so
        // the tracker is not read.
        const refused = ghRefusal('gh', subAddArgs, execFile);
        if (refused) {
            issueNumbers.forEach(num => fail(num, refused.message));
            return resolve(outcome);
        }
        execFile('gh', subAddArgs, { encoding: 'utf-8', timeout: timeoutMs }, settle);
    });
}

/**
 * Link issues to a tracker. With multi-child `sub add` (detected once per
 * run) and more than one issue, one call; otherwise sequentially, one child
 * per call — sequential avoids the race when several sub-issue additions
 * target the same parent (GitHub sub-issue API limitation).
 * @param {number[]} issueNumbers
 * @param {number} tracker
 * A child GitHub refuses because the tracker is at its sub-issue limit lands
 * in `limit`, not `failed` (#3404): its Branch field is already set, so the
 * run continues and the exit code is unchanged — one warning names it.
 * With a `deadline` (#4091), each gh call is bounded by what is left before
 * it, never past DEFAULT_TIMEOUT_MS, and none starts once it has passed: a
 * child not attempted lands in `failed` with a "not attempted — run budget
 * spent" reason, so the script still ends inside its Bash call.
 * @param {{multiChild?: boolean, deadline?: number, now?: Function}} [options] -
 *   `multiChild` skips detection when already known; `deadline` is a `now()`
 *   time; `now` is injectable for tests
 * @returns {Promise<ReturnType<typeof emptyLinkOutcome>>}
 */
async function linkAllToTracker(issueNumbers, tracker, options = {}) {
    let outcome = emptyLinkOutcome();
    if (!tracker || issueNumbers.length === 0) return outcome;
    console.log(`\nLinking to tracker #${tracker}...`);

    const now = options.now || Date.now;
    const timeLeft = () => (options.deadline == null
        ? DEFAULT_TIMEOUT_MS
        : Math.min(DEFAULT_TIMEOUT_MS, options.deadline - now()));
    const notAttempted = (num) => {
        const reason = 'not attempted — run budget spent';
        outcome.failed.push(num);
        outcome.reasons[num] = reason;
        console.log(`    ⚠ Failed to link #${num} to tracker #${tracker}: ${reason}`);
    };

    let multiChild = false;
    if (issueNumbers.length > 1) {
        if (options.multiChild !== undefined) multiChild = options.multiChild;
        else if (timeLeft() > 0) multiChild = await detectMultiChildSubAdd(timeLeft());
    }
    if (multiChild && timeLeft() > 0) {
        startTimer('batchLink');
        outcome = await linkBatchToTracker(issueNumbers, tracker, timeLeft(), { readTimeoutMs: timeLeft });
        endTimer('batchLink');
    } else if (multiChild) {
        issueNumbers.forEach(notAttempted);
    } else {
        for (const num of issueNumbers) {
            const left = timeLeft();
            if (left <= 0) {
                notAttempted(num);
                continue;
            }
            const one = await linkOneToTracker(num, tracker, left, { readTimeoutMs: timeLeft });
            if (one.result === 'linked') {
                outcome.linked++;
            } else if (one.result === 'already') {
                outcome.already++;
            } else if (one.result === 'limit') {
                outcome.limit.push(num);
                outcome.limitSize = one.limit;
            } else {
                outcome.failed.push(num);
                outcome.reasons[num] = one.reason;
            }
        }
    }

    const limitLabel = `GitHub's ${outcome.limitSize || DEFAULT_SUB_ISSUE_LIMIT} sub-issue limit`;
    if (outcome.limit.length > 0) {
        const nums = outcome.limit.map(n => `#${n}`).join(', ');
        console.log(`  ⚠ Tracker #${tracker} is at ${limitLabel}: ${nums} not linked. ` +
            'Their Branch field is set, but they are not tracker sub-issues, so `gh pmu sub list` ' +
            'and branch close will not see them.');
    }
    const notes = [];
    if (outcome.already > 0) notes.push(`${outcome.already} already linked`);
    if (outcome.limit.length > 0) notes.push(`${outcome.limit.length} not linked: tracker at ${limitLabel}`);
    if (outcome.failed.length > 0) notes.push(`${outcome.failed.length} failed`);
    const noteText = notes.length > 0 ? ` (${notes.join('; ')})` : '';
    console.log(`  ${outcome.linked + outcome.already}/${issueNumbers.length} linked to tracker #${tracker}${noteText}`);
    return outcome;
}

/**
 * The mutating phases of an assignment (#3359): one batched move, then one
 * link pass over the issues actually assigned — a failed move is neither
 * counted nor linked. Epic sub-issues are not linked: the epic is their parent.
 *
 * Both phases run against the script's start (#4091), so the preparation time
 * is deducted: /assign-branch runs in the foreground. (done-preamble.js no
 * longer does this: /done runs its --issues call in the background, and its
 * move budget starts at the batched move — #4238.) The moves get MOVE_BUDGET_MS from `start`, and the link phase what
 * is left of RUN_BUDGET_MS, which ends below the 120000 ms Bash call limit.
 * @param {{issueNumbers: number[], branch: string, useCurrent: boolean, tracker: (number|null),
 *   epicSubIssues: Set<number>, start?: number, now?: Function}} input -
 *   `start` is when the run began (main passes its own; defaults to now)
 * @returns {Promise<{assigned: number[], link: ReturnType<typeof emptyLinkOutcome>}>}
 */
async function assignAndLink({ issueNumbers, branch, useCurrent, tracker, epicSubIssues, start, now = Date.now }) {
    const runStart = start ?? now();
    const assigned = await assignIssuesToBranch(issueNumbers, branch, useCurrent, { now, start: runStart });
    console.log(`\n✓ ${assigned.length} issues assigned to ${branch}${useCurrent ? ' (current)' : ''}`);

    const linkable = assigned.filter(num => !epicSubIssues.has(num));
    const link = tracker && linkable.length > 0
        ? await linkAllToTracker(linkable, tracker, { deadline: runStart + RUN_BUDGET_MS, now })
        : emptyLinkOutcome();
    return { assigned, link };
}

/**
 * Order-independent argument parsing (#3030). Issue numbers stay bare; the
 * branch is `--branch <name>` (or `--branch=<name>`). A positional
 * prefix/name token — the retired form — is refused naming `--branch`, and
 * `--help` anywhere returns `{ help: true }` before anything else is read.
 * @param {string[]} args
 */
function parseAssignArgs(args) {
    if (wantsHelp(args)) return { help: true };
    const retired = findRetired('assign-branch', args);
    if (retired) {
        const token = args.find((a, i) => !a.startsWith('-') && a.includes('/') && args[i - 1] !== '--branch');
        return { error: { code: 'RETIRED_ARGUMENT', message: `${retired.message} (got \`${token}\`)` } };
    }

    let branch;
    let branchIndex = -1;
    const eq = args.findIndex(a => a.startsWith('--branch='));
    if (eq !== -1) {
        branch = args[eq].slice('--branch='.length);
    } else {
        branchIndex = args.indexOf('--branch');
        if (branchIndex !== -1) branch = args[branchIndex + 1];
    }
    if ((eq !== -1 || branchIndex !== -1) && (!branch || branch.startsWith('-'))) {
        return { error: { code: 'MISSING_ARGUMENT', message: '--branch requires a branch name.' } };
    }

    // Deduplicated: a repeated number is always the same issue, so a repeat can only
    // produce a redundant second assignment — which the script then reports as a
    // second issue assigned, overstating what it did (#2554).
    const issueNumbers = [...new Set(
        args.filter(a => a.match(/^#?\d+$/)).map(a => validateIssueNumber(a.replace('#', '')))
    )];
    // The token after `--branch` is its value, never free-text user input.
    const branchValueIndex = branchIndex === -1 ? -1 : branchIndex + 1;
    const userInput = args.find((a, i) => i !== branchValueIndex && !a.startsWith('-') && !a.includes('/') && !a.match(/^#?\d+$/));

    const confirmRemove = args.includes('--confirm-remove');
    return {
        branch,
        issueNumbers,
        userInput,
        addReady: args.includes('--add-ready'),
        confirmRemove,
        remove: args.includes('--remove') || confirmRemove,
        timing: args.includes('--timing'),
        linkJson: args.includes('--link-json'),
    };
}

/**
 * Split space-separated arguments passed as a single string (from skill invocation),
 * e.g. "#789 #790 #788" arriving as one arg instead of three. Anything else is
 * returned unchanged.
 * @param {string[]} args
 * @returns {string[]}
 */
function splitQuotedArgs(args) {
    if (args.length === 1 && args[0].includes(' ')) {
        return args[0].split(/\s+/).filter(a => a.trim());
    }
    return args;
}

async function main() {
    // The move and link budgets run from here, so preparation counts (#4091).
    const runStart = Date.now();
    const args = splitQuotedArgs(process.argv.slice(2));

    const parsed = parseAssignArgs(args);
    if (parsed.help) {
        console.log(JSON.stringify(helpEnvelope('assign-branch'), null, 2));
        return;
    }
    if (parsed.error) {
        console.error(`Error: ${parsed.error.message}`);
        process.exit(1);
        return;
    }
    const addReady = parsed.addReady;
    const confirmRemoveFlag = parsed.confirmRemove;
    const removeFlag = parsed.remove;
    showTiming = parsed.timing;
    let branch = parsed.branch;
    let issueNumbers = parsed.issueNumbers;
    const userInput = parsed.userInput;

    // Handle --remove mode
    if (removeFlag) {
        console.log('=== Assign-Branch --remove ===\n');
        if (issueNumbers.length === 0) {
            console.log('Error: --remove requires at least one issue number.');
            console.log('Usage: /assign-branch #N --remove');
            return;
        }

        // Show affected issues for confirmation. De-duplicated: an epic named
        // beside its own children expands them a second time (#3373).
        const { expanded: rawExpanded, epicSubIssues } = await expandEpicSubIssues(issueNumbers);
        const expanded = [...new Set(rawExpanded.map(Number))];
        console.log(`Issues to remove from branch (${expanded.length} total):`);
        for (const num of expanded) {
            const marker = epicSubIssues.has(num) ? ' (sub-issue)' : '';
            console.log(`  #${num}${marker}`);
        }
        console.log('');

        // --confirm-remove is the other side of the CONFIRM_REMOVE gate (#2814).
        // Without it main() printed the gate and returned, and removeIssues was
        // exported but never called from main() — so the only way to complete a
        // removal was to require() the module and call the export by hand.
        if (confirmRemoveFlag) {
            const result = await removeIssues(issueNumbers);
            console.log(JSON.stringify(result, null, 2));
            endTimer('total');
            // Exit non-zero when any removal failed, so a caller can tell.
            if (result.removed < result.total) process.exitCode = 1;
            return;
        }

        // Output for command spec to present confirmation via AskUserQuestion
        console.log('CONFIRM_REMOVE');
        console.log(JSON.stringify({ issues: expanded, epicSubIssues: [...epicSubIssues] }));
        console.log('');
        // The original numbers, not the expansion: --confirm-remove expands
        // epics again, so passing the children too processed them twice (#3373).
        console.log(`To complete: node .claude/scripts/shared/assign-branch.js ${issueNumbers.map(n => `${n}`).join(' ')} --confirm-remove`);
        endTimer('total');
        return;
    }

    console.log('=== Assign-Branch ===\n');
    startTimer('total');

    // Step 1: Get open branches via label-based query (~0.8s)
    const branches = getOpenBranches();
    const currentBranch = branches.length === 1 ? branches[0].version : null;

    // Step 2: Handle no branches case
    if (branches.length === 0) {
        console.log('NO_BRANCH_FOUND');
        console.log('');

        const lastVersion = getLastVersion();
        const labelsResult = issueNumbers.length > 0 ? await getIssueLabels(issueNumbers[0]) : { labels: [], loaded: false };
        const labels = labelsResult.labels;

        console.log(`CONTEXT:`);
        console.log(`  Last version: ${lastVersion ? lastVersion.raw : '(none)'}`);
        if (issueNumbers.length > 0) {
            console.log(`  Issue: #${issueNumbers[0]}`);
            console.log(`  Labels: ${labels.length > 0 ? labels.join(', ') : '(none)'}`);
        }
        if (userInput) {
            console.log(`  User input: ${userInput}`);
        }
        console.log('');

        const suggestions = generateBranchSuggestions(lastVersion, userInput, labels);

        if (suggestions.length > 0) {
            console.log('SUGGESTIONS:');
            suggestions.forEach((s, i) => {
                const recMarker = s.recommended ? ' (recommended)' : '';
                console.log(`${i + 1}|${s.branch}|${s.description}${recMarker}`);
            });
        } else {
            console.log('SUGGESTIONS:');
            console.log('1|release/v1.0.0|Initial release');
            console.log('2|patch/v0.0.1|Initial patch');
        }

        console.log('');
        console.log('ACTION_REQUIRED: Use AskUserQuestion to let user select a branch, then run:');
        console.log('  gh pmu branch start --name "<selected-branch>"');
        endTimer('total');
        return;
    }

    // Step 3: No --branch named but there is something to assign — one open
    // tracker is used as before; with 2+, the active-labeled one (#3160).
    // An ambiguous result fails non-zero instead of falling through to help.
    if (!branch && (issueNumbers.length > 0 || addReady)) {
        const resolution = resolveImplicitBranch({
            branches,
            activeTrackers: branches.length > 1 ? findActiveTrackers() : null,
        });
        if (resolution.ambiguous) {
            reportUnresolvedBranch(resolution, branches);
            endTimer('total');
            return;
        }
        branch = resolution.branch;
        console.log(resolution.source === 'active'
            ? `Using active branch: ${branch}\n`
            : `Using current branch: ${branch}\n`);
    }

    // Step 3a: Validate the branch token against the open-tracker list (#2554)
    // Branch detection is a shape heuristic ("contains a slash"), so any slash-bearing
    // token that reaches args wins the find() — a slash-command name like /work
    // forwarded from chat text is indistinguishable from a real branch by shape alone.
    // Membership in getOpenBranches() is the only check that tells the two apart, and
    // it runs before any mutation so a rejected token cannot be written to an issue.
    if (branch && !branches.some(b => b.name === branch)) {
        console.error(`Error: "${branch}" is not an open branch. No issues were assigned.`);
        console.error(`Open branches: ${branches.map(b => b.name).join(', ')}`);
        endTimer('total');
        process.exit(1);
        return;
    }

    // Step 4: Show help if no branch determined
    if (!branch) {
        console.log('Open Branches:');
        branches.forEach((r, i) => {
            const name = r.name || r.version || r;
            const currentMarker = (branches.length === 1) ? ' (current)' : '';
            console.log(`  ${i + 1}. ${name}${currentMarker}`);
        });
        console.log('');
        console.log('Usage:');
        if (branches.length === 1) {
            // Show quick workflow first when there's a current branch
            console.log('  /assign-branch --add-ready         # Quick: assign all ready issues');
            console.log('  /assign-branch #issue              # Assign single issue');
            console.log('  /assign-branch #issue #issue ...   # Assign multiple issues');
        } else {
            console.log('  /assign-branch --add-ready         # Assign all ready issues to current');
        }
        console.log('  /assign-branch #issue --branch <name>  # Assign to specific branch');
        console.log('');
        console.log('Examples:');
        if (currentBranch) {
            console.log(`  /assign-branch --add-ready          # Most common workflow`);
            console.log(`  /assign-branch #123`);
            console.log(`  /assign-branch #123 #124 #125`);
        }
        console.log(`  /assign-branch #123 --branch ${branches[0].version}\n`);
        endTimer('total');
        return;
    }

    // Step 5: Get issues to assign
    if (issueNumbers.length === 0) {
        // Handle --add-ready: assign all Ready issues immediately
        if (addReady) {
            const ready = await getIssuesByStatus('ready');

            if (ready.length === 0) {
                console.log('No unassigned ready issues found.');
                endTimer('total');
                return;
            }

            issueNumbers = ready.map(i => i.number);
            console.log(`Assigning all ${issueNumbers.length} ready issues to ${branch}...\n`);
        } else {
            // Handle backlog listing (no issues specified, no --add-ready)
            const backlog = await getIssuesByStatus('backlog');

            if (backlog.length === 0) {
                console.log('No unassigned backlog issues found.');
                endTimer('total');
                return;
            }

            // Group by type for display — labels come from fetchLabelMap (#3556)
            const labelMap = await fetchLabelMap(backlog.map(i => i.number));
            const { epics, bugs, enhancements, stories, other } = groupBacklogByLabel(backlog, labelMap);

            console.log(`Unassigned backlog issues (${backlog.length} total):\n`);

            // Fetch sub-issue counts in parallel for epics
            if (epics.length > 0) {
                console.log('── Epics ──');
                startTimer('epicSubCounts');
                const subCounts = await Promise.all(
                    epics.map(i => getSubIssueCountAsync(i.number))
                );
                endTimer('epicSubCounts');
                epics.forEach((i, idx) => {
                    console.log(`  #${i.number} - ${i.title} (${subCounts[idx]} sub-issues)`);
                });
            }

            if (bugs.length > 0) {
                console.log('\n── Bugs ──');
                bugs.forEach(i => console.log(`  #${i.number} - ${i.title}`));
            }

            if (enhancements.length > 0) {
                console.log('\n── Enhancements ──');
                enhancements.forEach(i => console.log(`  #${i.number} - ${i.title}`));
            }

            if (stories.length > 0) {
                console.log('\n── Stories ──');
                stories.forEach(i => console.log(`  #${i.number} - ${i.title}`));
            }

            if (other.length > 0) {
                console.log('\n── Other ──');
                other.forEach(i => console.log(`  #${i.number} - ${i.title}`));
            }

            console.log('\n---');
            console.log(backlogAssignHint(branch));
            endTimer('total');
            return;
        }
    }

    // Step 5a: Reject branch trackers as assignment targets (#2403)
    // Branch trackers are container issues, not units of implementation work;
    // assigning one to a branch is always a user mistake. Detected before any
    // mutation (epic expansion, assignment, tracker linking).
    // Labels are fetched once here and shared with Step 5b's epic expansion (#3283).
    const labelMap = await fetchLabelMap(issueNumbers);
    const trackerHits = await findBranchTrackers(issueNumbers, labelMap);
    if (trackerHits.length > 0) {
        for (const num of trackerHits) {
            console.error(`Error: Issue #${num} is a branch tracker and cannot be assigned. Target the sub-issues on the branch instead.`);
        }
        endTimer('total');
        process.exit(1);
        return;
    }

    // Step 5b: Expand epic issues into sub-issues
    // Deduplicated again after expansion: parse-time dedup cannot see a sub-issue the
    // user names explicitly *and* that expansion pulls in via its epic — those arrive
    // as two distinct tokens and only collide once the epic is expanded (#2554).
    const { expanded, epicSubIssues } = await expandEpicSubIssues(issueNumbers, labelMap);
    issueNumbers = [...new Set(expanded)];

    // Step 6: Confirm if large selection
    if (issueNumbers.length >= LARGE_SELECTION_THRESHOLD) {
        console.log(`WARNING: About to assign ${issueNumbers.length} issues to ${branch}.`);
        console.log('If this is too many, cancel and specify individual issue numbers.\n');
    }

    // Step 7: Assign issues (use --branch current when single branch)
    const useCurrent = (currentBranch && branch === currentBranch);

    // Resolve branch tracker from discovered branches (correct for target branch,
    // not just active branch — fixes multi-branch bug #1515)
    const branchEntry = branches.find(b => b.name === branch);
    const tracker = branchEntry ? branchEntry.tracker : null;

    console.log(`Assigning to ${branch}${useCurrent ? ' (current)' : ''}:\n`);

    // One gh call per phase (#3359): a batched move, then a batched link of
    // the issues that were actually assigned.
    const { assigned, link } = await assignAndLink({ issueNumbers, branch, useCurrent, tracker, epicSubIssues, start: runStart });
    // Machine-readable link outcome on request (#3405): work-preamble reads it,
    // since a limit-only outcome exits 0 (#3404) and the exit code cannot say so.
    if (parsed.linkJson) console.log(`LINK_OUTCOME ${JSON.stringify({ tracker: tracker || null, ...link })}`);
    // Fewer assigned than requested is a failure (#3373): work-preamble reads
    // exit 0 as "assigned", so `/work --assign` reported moves that never happened.
    const failed = issueNumbers.filter(num => !assigned.includes(num));
    if (failed.length > 0) {
        console.error(`Error: ${failed.length} of ${issueNumbers.length} issue(s) were not assigned to ${branch}: ${failed.map(n => `#${n}`).join(', ')}`);
        process.exitCode = 1;
    }
    endTimer('total');
}

// ============================================================================
// REMOVE FROM BRANCH (--remove flag)
// ============================================================================

/**
 * Map issues to the open branch tracker that lists them as children.
 *
 * `gh pmu sub remove` takes <parent-issue> <child-issue>..., and an issue does
 * not carry a usable back-pointer to its parent, so the mapping is built from
 * the tracker side: one `gh pmu sub list` per open tracker, once per run
 * rather than once per issue.
 *
 * An issue that no open tracker claims is left unmapped. Guessing a tracker
 * would unlink the issue from a branch it was never on.
 *
 * @param {number[]} issueNumbers - Issues to resolve
 * @returns {Promise<Map<number, number>>} child issue number -> tracker number
 */
async function resolveTrackerForIssues(issueNumbers) {
    const map = new Map();
    const wanted = new Set(issueNumbers.map(Number));
    if (wanted.size === 0) return map;

    for (const { tracker } of getOpenBranches()) {
        if (!tracker) continue;
        const raw = await execAsyncSafe('gh', ['pmu', 'sub', 'list', String(tracker), '--json']);
        const data = safeJsonParse(raw);
        const children = data && Array.isArray(data.children) ? data.children : [];
        for (const child of children) {
            const num = Number(child && child.number);
            if (wanted.has(num) && !map.has(num)) map.set(num, tracker);
        }
    }

    return map;
}

/**
 * Remove a single issue from its branch assignment.
 * Unlinks from tracker, removes assigned label, clears branch field, sets status to backlog.
 *
 * Each operation's result is inspected. `execAsyncSafe` resolves `null` on
 * failure and a (possibly empty) string on success, so the test is against
 * `null` specifically — a successful command with no stdout returns `''`,
 * which is falsy and must not be read as a failure.
 *
 * An operation string is recorded only for an operation that actually
 * completed. Before #2814 all three were pushed unconditionally and every
 * return value was discarded, so the envelope for a wholly failed removal was
 * indistinguishable from a successful one.
 *
 * @param {number} issueNumber - Issue to remove
 * @param {number|null} trackerNumber - Parent branch tracker, from resolveTrackerForIssues
 * @returns {{ ok: boolean, operations: string[], error?: string }}
 */
async function removeFromBranch(issueNumber, trackerNumber) {
    const operations = [];
    const failures = [];
    try {
        // Unlink from branch tracker sub-issues. --force because interactive
        // stdin is unavailable and gh-pmu prompts for confirmation here.
        if (trackerNumber) {
            const unlinked = await execAsyncSafe(
                'gh',
                ['pmu', 'sub', 'remove', String(trackerNumber), String(issueNumber), '--force']
            );
            if (unlinked === null) {
                failures.push(`unlink #${issueNumber} from tracker #${trackerNumber}`);
            } else {
                operations.push(`unlink #${issueNumber} from tracker #${trackerNumber}`);
            }
        } else {
            // Nothing to unlink is not a failure, but it is not an unlink
            // either — say which, rather than claiming one happened.
            operations.push(`no branch tracker found for #${issueNumber} (nothing to unlink)`);
        }

        // Remove assigned label through gh pmu (#3754), so a bare number
        // resolves to the repository the gh pmu sub remove and gh pmu move
        // beside it reach — `gh issue edit N` without --repo would follow the
        // working directory's git remote instead.
        const unlabeled = await execAsyncSafe('gh', ['pmu', 'edit', String(issueNumber), '--remove-label', 'assigned']);
        if (unlabeled === null) {
            failures.push(`remove assigned label from #${issueNumber}`);
        } else {
            operations.push(`remove assigned label from #${issueNumber}`);
        }

        // Clear branch field and set status to backlog — `--backlog` does both,
        // so the operation names both (#3359)
        const moved = await execAsyncSafe('gh', ['pmu', 'move', String(issueNumber), '--backlog']);
        const backlogOp = `clear Branch field and set status to backlog for #${issueNumber}`;
        if (moved === null) {
            failures.push(backlogOp);
        } else {
            operations.push(backlogOp);
        }

        if (failures.length > 0) {
            return { ok: false, operations, error: `Failed: ${failures.join('; ')}` };
        }
        return { ok: true, operations };
    } catch (err) {
        return { ok: false, operations, error: err.message };
    }
}

/**
 * Remove multiple issues from branch assignment.
 * Handles epic expansion — if an issue is an epic, all sub-issues are also removed.
 * @param {number[]} issueNumbers - Issues to remove
 * @returns {{ removed: number, total: number, results: object[] }}
 */
async function removeIssues(issueNumbers) {
    if (issueNumbers.length === 0) {
        return { removed: 0, total: 0, results: [] };
    }

    // Expand epics to include sub-issues, once each (#3373): an epic named
    // beside its children would otherwise remove every child twice.
    const { expanded: rawExpanded } = await expandEpicSubIssues(issueNumbers);
    const expanded = [...new Set(rawExpanded.map(Number))];

    // Resolve every parent tracker once for the run, not once per issue.
    const trackers = await resolveTrackerForIssues(expanded);

    const results = [];
    let removed = 0;

    for (const num of expanded) {
        const result = await removeFromBranch(num, trackers.get(Number(num)) || null);
        results.push({ issue: num, ...result });
        if (result.ok) removed++;
    }

    return { removed, total: expanded.length, results };
}

// Run main only when executed directly (not when required for testing)
if (require.main === module) {
    main().catch(console.error);
}

// Export functions for testing
module.exports = {
    getLastVersion,
    getIssueLabels,
    fetchLabelMap,
    readRepoSlug,
    buildLabelQuery,
    generateBranchSuggestions,
    getSubIssueCountAsync,
    getOpenBranches,
    getIssuesByStatus,
    assignToBranch,
    assignIssuesToBranch,
    assignAndLink,
    detectMultiChildSubAdd,
    parseSubAddBatchOutput,
    resolveTrackerForIssues,
    removeFromBranch,
    removeIssues,
    linkOneToTracker,
    linkAllToTracker,
    linkBatchToTracker,
    expandEpicSubIssues,
    groupBacklogByLabel,
    backlogAssignHint,
    classifyExpansionResult,
    findBranchTrackers,
    hasBranchAssigned,
    parseAssignArgs,
    splitQuotedArgs,
    resolveImplicitBranch,
    reportUnresolvedBranch,
    main,
    // Export helpers for testing
    execSyncSafe,
    execAsyncSafe,
    safeJsonParse,
    startTimer,
    endTimer,
    // Export configuration constants
    LARGE_SELECTION_THRESHOLD,
    PARALLEL_BATCH_SIZE,
    PARALLEL_THRESHOLD,
    PER_ISSUE_MOVE_MS,
    BATCH_MOVE_TIMEOUT_CAP_MS,
    MOVE_BUDGET_MS,
    RUN_BUDGET_MS,
    MOVE_VERIFY_RESERVE_MS,
    readIssueBranch,
    LABEL_BATCH_CAP,
    batchMoveTimeoutMs,
    // Export for mocking
    setShowTiming: (value) => { showTiming = value; }
};
