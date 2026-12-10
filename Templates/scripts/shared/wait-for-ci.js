#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * @description Poll GitHub Actions workflow status with adaptive timeout. Monitors workflow runs
 * by commit SHA with 15-second polling intervals and 5-minute default timeout. Detects running/queued
 * jobs and extends timeout by 30s increments up to a 15-minute hard cap; a caller may set its own step and
 * cap with --extend-by and --max-total, bounded at 30 minutes (#4196). Returns structured JSON with
 * run status, conclusion, and URL. Used by /prepare-release CI gate and /work --wait.
 *
 * Before declaring NO_RUNS it waits out a registration window: GitHub registers a
 * push- or tag-triggered run a few seconds after the push, so an empty first poll
 * is re-polled every 15s for up to 90s, and a run appearing inside the window is
 * gated on (#2952). The no_runs payload reports how long it waited.
 *
 * A `--branch` wait on the checked-out branch is keyed to the local HEAD, so a
 * completed run on an older commit never supplies the verdict (#4081).
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const { execSync } = require('child_process');

// --- Exit Codes ---

const EXIT_CODES = {
    SUCCESS: 0,        // CI passed
    FAILURE: 1,        // CI failed
    TIMEOUT: 2,        // Timeout, no jobs running
    NO_RUNS: 3,        // No CI runs found
    TIMEOUT_RUNNING: 5 // Timeout, jobs still running (hit the 15-min cap, or --max-total)
};

// --- Constants ---

const DEFAULT_TIMEOUT = 300000;   // 5 minutes
const POLL_INTERVAL = 15000;      // 15 seconds — a finished run is noticed within 15s (#2952)
// Registration window (#2952). An empty poll right after a push is usually a
// run GitHub has not registered yet, not a run that will never exist, so the
// gate re-polls before concluding NO_RUNS. Counted in time slept, not wall
// clock, so the bound holds however long each gh call takes.
const REGISTRATION_INTERVAL = 15000; // 15 seconds between empty polls
const REGISTRATION_WINDOW = 90000;   // give up after 90 seconds with no run
const EXTENSION_MS = 30000;       // 30 seconds per extension
const MAX_CAP = 900000;           // 15 minutes hard cap (#3022: the release waits request 900s)
// Ceiling for a per-call --max-total and --extend-by (#4196). The release PR
// wait extends in 300s steps up to here; every other caller keeps MAX_CAP.
const MAX_TOTAL_CEILING = 1800000; // 30 minutes
const GH_CALL_TIMEOUT = 30000;    // 30s per gh call — a hung call must not eat the budget
const MAX_FETCH_ATTEMPTS = 3;     // consecutive gh failures before aborting

// --- Adaptive Timeout Logic ---

/**
 * Determine whether to extend the timeout based on running jobs.
 * @param {object} opts
 * @param {number} opts.elapsed - Elapsed time in ms
 * @param {number} opts.currentTimeout - Current timeout in ms
 * @param {boolean} opts.hasRunningJobs - Whether jobs are currently running/queued
 * @param {number} opts.maxCap - Maximum timeout cap in ms (default 900000)
 * @param {number} opts.extensionMs - Extension increment in ms (default 30000)
 * @returns {{ extended: boolean, newTimeout: number, capped: boolean }}
 */
function getAdaptiveTimeout({ elapsed, currentTimeout, hasRunningJobs, maxCap = MAX_CAP, extensionMs = EXTENSION_MS }) {
    if (!hasRunningJobs) {
        return { extended: false, newTimeout: currentTimeout, capped: false };
    }

    if (currentTimeout >= maxCap) {
        return { extended: false, newTimeout: currentTimeout, capped: true };
    }

    // A step that would pass the cap is clamped to it (#4202): a step that
    // does not divide the remaining budget still reaches the cap.
    return { extended: true, newTimeout: Math.min(currentTimeout + extensionMs, maxCap), capped: false };
}

// --- Running Job Detection ---

/**
 * Check if any runs are in running or queued state.
 * @param {Array<{databaseId: number, status: string, name: string, conclusion: string|null}>} runs
 * @returns {{ hasRunning: boolean, runningJobs: Array<{databaseId: number, name: string, status: string}> }}
 */
function checkRunningJobs(runs) {
    if (!runs || runs.length === 0) {
        return { hasRunning: false, runningJobs: [] };
    }

    const runningJobs = runs
        .filter(r => r.status === 'in_progress' || r.status === 'queued')
        .map(r => ({ databaseId: r.databaseId, name: r.name, status: r.status }));

    return { hasRunning: runningJobs.length > 0, runningJobs };
}

// --- Sleep ---

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// --- Argument Parsing ---

/**
 * Parse the CLI arguments the /work rule and release flows actually pass.
 * Previously main() never read process.argv at all, so `--branch` and
 * `--timeout` were silently discarded and the gate inspected whatever run was
 * newest repo-wide (#2464).
 *
 * Accepts both `--flag value` and `--flag=value`. Unknown arguments are an
 * error rather than a no-op, so a future spec/script drift surfaces loudly.
 *
 * @param {string[]} argv - Arguments after the node/script pair
 * A --timeout above MAX_CAP is clamped and the clamp is reported (#3022):
 * `requestedTimeoutMs`, `clamped` and `clampWarning` say what was asked for,
 * and run() writes the warning to stderr. A silent clamp let three release
 * specs describe a 15-minute budget the script never granted.
 *
 * `--extend-by` and `--max-total` (#4196) set this call's extension step and
 * total cap, in seconds. Omitted, they are EXTENSION_MS and MAX_CAP; a value
 * above MAX_TOTAL_CEILING is clamped to it and reported in `capWarnings`.
 * `--timeout` is clamped to the total cap in force.
 *
 * @returns {{ok: true, branch: string|null, commit: string|null, timeoutMs: number,
 *           requestedTimeoutMs: number|null, clamped: boolean, clampWarning: string|null,
 *           extensionMs: number, maxTotalMs: number, capWarnings: string[]}
 *          |{ok: false, error: string}}
 */
function parseArgs(argv) {
    const result = { ok: true, branch: null, commit: null, workflow: null, timeoutMs: DEFAULT_TIMEOUT, requestedTimeoutMs: null, clamped: false, clampWarning: null, extensionMs: EXTENSION_MS, maxTotalMs: MAX_CAP, capWarnings: [] };
    let timeoutSeen = null;
    const ceilingSeen = {};

    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        let name = token;
        let value = null;

        const eq = token.indexOf('=');
        if (token.startsWith('--') && eq !== -1) {
            name = token.slice(0, eq);
            value = token.slice(eq + 1);
        }

        if (!['--branch', '--commit', '--sha', '--timeout', '--workflow', '--extend-by', '--max-total'].includes(name)) {
            return { ok: false, error: `Unknown argument: ${token}` };
        }

        if (value === null) {
            value = argv[i + 1];
            i++;
        }

        if (value === undefined || value === '' || String(value).startsWith('--')) {
            return { ok: false, error: `Missing value for ${name}` };
        }

        if (name === '--branch') {
            result.branch = value;
        } else if (name === '--commit' || name === '--sha') {
            result.commit = value;
        } else if (name === '--workflow') {
            // #3676: wait on one workflow's runs — the run Step 4.4a dispatched,
            // which a sibling push run finishing first must not stand in for.
            result.workflow = value;
        } else if (name === '--extend-by' || name === '--max-total') {
            ceilingSeen[name] = value;
        } else {
            timeoutSeen = value;
        }
    }

    for (const [flag, key] of [['--extend-by', 'extensionMs'], ['--max-total', 'maxTotalMs']]) {
        if (ceilingSeen[flag] === undefined) continue;
        const seconds = Number(ceilingSeen[flag]);
        if (!Number.isFinite(seconds) || seconds <= 0) {
            return { ok: false, error: `Invalid ${flag} value: ${ceilingSeen[flag]}` };
        }
        result[key] = Math.min(seconds * 1000, MAX_TOTAL_CEILING);
        if (seconds * 1000 > MAX_TOTAL_CEILING) {
            result.capWarnings.push(`${flag} ${seconds}s exceeds the ${MAX_TOTAL_CEILING / 1000}s ceiling; using ${MAX_TOTAL_CEILING / 1000}s.`);
        }
    }

    if (timeoutSeen !== null) {
        // Seconds on the wire (the /work rule passes --timeout 300), ms internally.
        const seconds = Number(timeoutSeen);
        if (!Number.isFinite(seconds) || seconds <= 0) {
            return { ok: false, error: `Invalid --timeout value: ${timeoutSeen}` };
        }
        result.requestedTimeoutMs = seconds * 1000;
        const cap = result.maxTotalMs;
        result.timeoutMs = Math.min(result.requestedTimeoutMs, cap);
        result.clamped = result.requestedTimeoutMs > cap;
        if (result.clamped) {
            result.clampWarning = `--timeout ${seconds}s exceeds the ${cap / 1000}s cap; waiting at most ${cap / 1000}s.`;
        }
    } else {
        // A --max-total below the default must bound the default too.
        result.timeoutMs = Math.min(result.timeoutMs, result.maxTotalMs);
    }

    return result;
}

/**
 * Reject a branch name or SHA that could break out of its double quotes in the
 * gh command line. Branch names legitimately contain `/`, `.`, `_` and `-`.
 * @param {string} value
 * @param {string} label
 * @returns {string} the validated value
 * @throws {Error} when the value carries shell metacharacters
 */
function assertShellSafe(value, label) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9._\-/]+$/.test(value)) {
        throw new Error(`Unsafe ${label}: ${String(value).substring(0, 40)}`);
    }
    return value;
}

/**
 * Expand an abbreviated `--commit`/`--sha` to the full SHA (#3165).
 *
 * `gh run list --commit` matches only a full SHA, and matchesFilter() compares
 * against GitHub's 40-character headSha, so a short value matched nothing and
 * the script exited NO_RUNS — which the rule reads as "continue". A 40-hex
 * value is returned untouched with no lookup, so a SHA absent from the local
 * object store keeps working; a shorter hex value goes through git; anything
 * else, or a value git cannot resolve, throws.
 *
 * @param {string} value
 * @param {object} [deps] - `execSync` override for tests
 * @returns {string} the full 40-character SHA
 * @throws {Error} naming the value when it cannot be resolved
 */
function resolveCommit(value, deps = {}) {
    if (/^[0-9a-f]{40}$/i.test(value)) return value;
    if (!/^[0-9a-f]{4,39}$/i.test(value)) {
        throw new Error(`--commit/--sha value "${value}" is not a commit SHA.`);
    }
    const exec = deps.execSync || execSync;
    let out;
    try {
        // nosemgrep: child-process-exec-interpolated -- value is checked against ^[0-9a-f]{4,39}$ first
        out = String(exec(`git rev-parse --verify "${value}^{commit}"`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    } catch {
        throw new Error(`--commit/--sha value "${value}" does not resolve to a commit in this repository.`);
    }
    if (!/^[0-9a-f]{40}$/i.test(out)) {
        throw new Error(`--commit/--sha value "${value}" does not resolve to a commit in this repository.`);
    }
    return out;
}

/**
 * The commit a `--branch`-only wait is keyed to (#4081): the local HEAD, when
 * the branch waited on is the one checked out.
 *
 * Without it the newest completed run on the branch answered, even one days
 * old on another commit, before the pushed head's runs had registered. A tag
 * or any branch not checked out returns null and keeps the branch-only scope.
 *
 * @param {string} branch
 * @param {object} [deps] - `execSync` override for tests
 * @returns {string|null} the full HEAD SHA, or null
 */
function resolveBranchHead(branch, deps = {}) {
    const exec = deps.execSync || execSync;
    const git = (cmd) => String(exec(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    try {
        if (git('git symbolic-ref --quiet --short HEAD') !== branch) return null;
        const sha = git('git rev-parse HEAD');
        return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
    } catch {
        return null;
    }
}

/**
 * Build the `gh run list` command for the requested scope. headBranch/headSha
 * are requested so selectRun() can re-check what gh returned rather than
 * trusting the filter blindly.
 * @param {{branch: string|null, commit: string|null, workflow?: string|null, limit?: number}} opts
 * @returns {string}
 */
function buildRunListCommand({ branch, commit, workflow = null, limit = 10 }) {
    let cmd = `gh run list --limit ${Number(limit)}`;
    if (branch) {
        cmd += ` --branch "${assertShellSafe(branch, 'branch name')}"`;
    }
    if (commit) {
        cmd += ` --commit "${assertShellSafe(commit, 'commit sha')}"`;
    }
    if (workflow) {
        cmd += ` --workflow "${assertShellSafe(workflow, 'workflow')}"`;
    }
    cmd += ' --json databaseId,status,conclusion,name,headBranch,headSha';
    return cmd;
}

/**
 * Build the `gh run view` command that re-checks a tracked run by id (#3241).
 * Same fields as the listing, so the verdict code reads either shape.
 * @param {number|string} runId
 * @returns {string}
 * @throws {Error} when the id is not a plain positive integer
 */
function buildRunViewCommand(runId) {
    if (!/^[0-9]+$/.test(String(runId))) {
        throw new Error(`Unsafe run id: ${String(runId).substring(0, 40)}`);
    }
    return `gh run view ${runId} --json databaseId,status,conclusion,name,headBranch,headSha`;
}

/**
 * Whether the tracked run must be re-checked instead of trusting this poll's
 * selection (#3241).
 *
 * The branch-filtered listing is not stable right after a run is created: a
 * run the gate was already waiting on can drop out of it, leaving nothing,
 * only non-executing runs, or only some other completed run (a cancelled one
 * is still a candidate). None of those may decide the verdict while the
 * tracked run's own state is unknown. A different run still in flight is a
 * real newer target, so the gate follows it — the original in-flight rule.
 *
 * @param {object|null} target - this poll's selectRun() result
 * @param {number|null} trackedRunId
 * @returns {boolean}
 */
function needsTrackedRecheck(target, trackedRunId) {
    if (trackedRunId === null) return false;
    if (!target) return true;
    return target.databaseId !== trackedRunId && target.status === 'completed';
}

/**
 * Whether a single run is in the requested scope. gh is asked to filter, but
 * the returned rows are re-checked so a gh version that ignores a flag cannot
 * silently reintroduce the original bug.
 * @param {object} run
 * @param {{branch: string|null, commit: string|null}} filter
 * @returns {boolean}
 */
function matchesFilter(run, { branch, commit }) {
    if (branch && run.headBranch !== branch) return false;
    if (commit && run.headSha !== commit) return false;
    return true;
}

/**
 * Conclusions meaning the workflow never executed (#2627).
 *
 * GitHub reports these on runs that were created and then did nothing — a
 * `pull_request_target` workflow whose job-level conditions excluded it, for
 * instance. Such a run carries no information about the tree, so it must not
 * supply the verdict.
 *
 * `cancelled` is deliberately NOT here. A cancelled run did start, and the
 * push/pull_request concurrency dedup (#2571) cancels on purpose — that is a
 * real signal about a real run, and a different question from this one.
 */
const NON_EXECUTING_CONCLUSIONS = new Set(['skipped', 'neutral']);

/**
 * Whether a run completed without ever executing.
 * @param {object} run
 * @returns {boolean}
 */
function isNonExecuting(run) {
    return run.status === 'completed' && NON_EXECUTING_CONCLUSIONS.has(run.conclusion);
}

/**
 * Pick the run the verdict should be keyed to.
 *
 * Runs that never executed are not candidates (#2627). Before this, the newest
 * matching run won outright: a Dependabot labeler that concluded `skipped` in
 * seconds displaced an `in_progress` `Tests` run and the gate exited 1 —
 * "CI workflow failed: skipped" — on a tree it had not examined.
 *
 * This narrows the candidate set a second time. #2464 narrowed it from
 * repo-wide to branch-scoped; branch scoping decides WHICH BRANCH answers and
 * cannot decide WHICH WORKFLOW answers, which is why that fix did not prevent
 * this one.
 *
 * @param {Array<object>} runs
 * @param {{branch: string|null, commit: string|null}} filter
 * @returns {object|null} the newest matching run that executed, or null
 */
function selectRun(runs, filter) {
    if (!runs || runs.length === 0) {
        return null;
    }

    const candidates = runs.filter(r => matchesFilter(r, filter) && !isNonExecuting(r));
    if (candidates.length === 0) {
        return null;
    }

    // A run still in flight outranks a completed one, regardless of age.
    //
    // Dropping the skipped run alone is NOT enough, and gets this exact
    // incident wrong in the opposite direction: on the observed four-run SHA
    // (skipped / success / in_progress / success) the next-newest candidate is
    // a green Semgrep, so the gate would exit 0 — reporting a PASS while the
    // real Tests run was still executing. That trades a spurious halt for a
    // spurious pass on the release merge gate, which is worse.
    //
    // Waiting is always safe here: the caller polls until the selected run
    // completes or the timeout fires, and both outcomes already have codes.
    // Same defect class as #2541, where a sibling gate drew its verdict from
    // the wrong run set and reported success while another workflow failed.
    const inFlight = candidates.find(r => r.status !== 'completed');
    return inFlight || candidates[0];
}

/**
 * The verdict for one commit: every executed run on it, not the one run
 * selectRun() keyed to (#3046).
 *
 * With every run complete, selectRun() returns the newest listed run, so a
 * green Semgrep listed above a red Tests on the same SHA passed the gate. The
 * group is the runs sharing `target`'s headSha — by default the newest
 * candidate's — so an older commit on the branch never fails a newer one.
 * Non-executing runs are excluded exactly as in selectRun() (#2627). Same
 * aggregation as verify-dist-deploy.js (#2552).
 *
 * @param {Array<object>} runs
 * @param {{branch: string|null, commit: string|null}} filter
 * @param {object} [target] - the run being tracked; defaults to selectRun()
 * @returns {{state: 'none'|'waiting'|'pass'|'fail', run: object|null, sha: string|null, failing: Array<object>}}
 */
function decideVerdict(runs, filter, target = selectRun(runs, filter)) {
    if (!target) return { state: 'none', run: null, sha: null, failing: [] };
    const group = (runs || []).filter(r =>
        matchesFilter(r, filter) && !isNonExecuting(r) && r.headSha === target.headSha);
    if (!group.some(r => r.databaseId === target.databaseId)) group.push(target);

    const inFlight = group.find(r => r.status !== 'completed');
    if (inFlight) return { state: 'waiting', run: inFlight, sha: target.headSha, failing: [] };

    // A cancelled run is superseded when another run of the same workflow on
    // this commit ran to a conclusion: that is the push/pull_request dedup
    // (#2571) cancelling a duplicate on purpose, not a failure of the tree.
    const superseded = (r) => r.conclusion === 'cancelled'
        && group.some(o => o !== r && o.name === r.name && o.conclusion !== 'cancelled');
    const failing = group.filter(r => r.conclusion !== 'success' && !superseded(r));
    return { state: failing.length ? 'fail' : 'pass', run: target, sha: target.headSha, failing };
}

// --- Main ---

/**
 * The exit-code contract, beside the code that implements it (#2765).
 *
 * The /work rule used to enumerate these five codes and their gate actions
 * in prose, where they could drift from EXIT_CODES without anything failing.
 * Mirrors work-preamble.js --schema: mutually exclusive with every other
 * argument, prints JSON, exits 0.
 */
function schema() {
    return {
        script: 'wait-for-ci.js',
        arguments: ['--branch <name> (keyed to the local HEAD when <name> is checked out, #4081)','--commit <sha> | --sha <sha>', '--workflow <file name>', '--timeout <seconds>', `--extend-by <seconds> (extension step while runs are in flight; default ${EXTENSION_MS / 1000}, at most ${MAX_TOTAL_CEILING / 1000})`, `--max-total <seconds> (total cap; default ${MAX_CAP / 1000}, at most ${MAX_TOTAL_CEILING / 1000})`, '--schema'],
        modes: [
            { mode: '--pr-tested --pr <branch> --sha <merge commit>', meaning: 'Decide whether /prepare-release Step 4.4a may skip its post-merge wait (#3444). Prints {path: skip|wait, reason, runId, runs, workflows}; exits 0 on either path, 1 on bad arguments. Waits nothing.' }
        ],
        exitCodes: [
            { code: EXIT_CODES.SUCCESS,         name: 'SUCCESS',         meaning: 'CI passed for the selected run.',                                                    ruleAction: 'continue' },
            { code: EXIT_CODES.FAILURE,         name: 'FAILURE',         meaning: 'CI failed, bad arguments, or gh unavailable after retries.',                          ruleAction: 'STOP' },
            { code: EXIT_CODES.TIMEOUT,         name: 'TIMEOUT',         meaning: 'Timeout with no jobs running.',                                                       ruleAction: 'STOP' },
            { code: EXIT_CODES.NO_RUNS,         name: 'NO_RUNS',         meaning: `No CI runs found for this branch/commit after a ${REGISTRATION_WINDOW / 1000}s registration window (re-polled every ${REGISTRATION_INTERVAL / 1000}s), or every matching run was non-executing.`, ruleAction: 'continue' },
            { code: EXIT_CODES.TIMEOUT_RUNNING, name: 'TIMEOUT_RUNNING', meaning: 'Timeout with jobs still running at the total cap (15 minutes, or --max-total up to 30); re-run --wait or check the run.', ruleAction: 'STOP' }
        ]
    };
}

/**
 * Run the CI gate and return an exit code.
 * @param {string[]} argv - Arguments after the node/script pair
 * @param {object} [deps] - Injectable boundaries: `fetchRuns(cmd)` and `sleep(ms)`
 * @returns {Promise<number>} process exit code
 */
async function run(argv = [], deps = {}) {
    const fetchRuns = deps.fetchRuns || defaultFetchRuns;
    const fetchRun = deps.fetchRun || defaultFetchRun;
    const wait = deps.sleep || sleep;

    if (argv[0] === '--pr-tested') return runPrTested(argv, deps);

    if (argv.includes('--schema')) {
        if (argv.some(a => a !== '--schema')) {
            console.log(JSON.stringify({
                success: false,
                message: '--schema cannot be combined with other arguments.',
                data: { status: 'bad_arguments' }
            }));
            return EXIT_CODES.FAILURE;
        }
        console.log(JSON.stringify(schema(), null, 2));
        return EXIT_CODES.SUCCESS;
    }

    const parsed = parseArgs(argv);
    if (!parsed.ok) {
        console.log(JSON.stringify({
            success: false,
            message: parsed.error,
            data: { status: 'bad_arguments' }
        }));
        return EXIT_CODES.FAILURE;
    }

    if (parsed.commit) {
        try {
            parsed.commit = resolveCommit(parsed.commit, deps);
        } catch (e) {
            console.log(JSON.stringify({
                success: false,
                message: e.message,
                data: { status: 'bad_arguments' }
            }));
            return EXIT_CODES.FAILURE;
        }
    } else if (parsed.branch) {
        // #4081: a completed run on any other commit must never decide.
        const head = (deps.resolveBranchHead || resolveBranchHead)(parsed.branch, deps);
        if (head) {
            parsed.commit = head;
            console.error(`Waiting on ${parsed.branch} at its checked-out head ${head}.`);
        }
    }

    for (const warning of parsed.capWarnings) {
        console.error(`Warning: ${warning}`);
    }
    if (parsed.clamped) {
        console.error(`Warning: ${parsed.clampWarning}`);
    }

    const filter = { branch: parsed.branch, commit: parsed.commit };
    const startTime = Date.now();
    let timeout = parsed.timeoutMs;

    try {
        // --workflow narrows the listing server-side; matchesFilter() still
        // re-checks branch and SHA on what gh returned (#3676).
        const command = buildRunListCommand({ ...filter, workflow: parsed.workflow });
        let consecutiveFailures = 0;
        let registrationWaited = 0;
        // Held from the first successful selection on (#3241): once the gate
        // is waiting on a run, that run's own state decides the verdict even
        // if the branch listing later stops returning it.
        let trackedRunId = null;

        while (true) {
            const elapsed = Date.now() - startTime;

            // A timed-out or transiently-failing gh call must not fail the gate
            // outright — but it must not retry forever either (#2464).
            let runs;
            let target;
            try {
                runs = await fetchRuns(command);
                target = selectRun(runs, filter);
                if (needsTrackedRecheck(target, trackedRunId)) {
                    const listed = (runs || []).find(r => r.databaseId === trackedRunId);
                    target = listed || await fetchRun(trackedRunId);
                }
                consecutiveFailures = 0;
            } catch (fetchErr) {
                consecutiveFailures++;
                if (consecutiveFailures >= MAX_FETCH_ATTEMPTS) {
                    console.log(JSON.stringify({
                        success: false,
                        message: `CI check failed: gh unavailable after ${consecutiveFailures} attempts (${fetchErr.message})`,
                        data: { status: 'gh_unavailable', attempts: consecutiveFailures }
                    }));
                    return EXIT_CODES.FAILURE;
                }
                console.error(`gh call failed (${fetchErr.message}) — retry ${consecutiveFailures}/${MAX_FETCH_ATTEMPTS}`);
                await wait(POLL_INTERVAL);
                continue;
            }

            if (target) {
                trackedRunId = target.databaseId;
            }

            // Reached only while no run has ever been tracked: a tracked run
            // is re-checked by id above, never sent down the registration path.
            if (!target) {
                const scope = parsed.branch || parsed.commit
                    ? ` for ${parsed.commit ? `commit ${parsed.commit}` : `branch ${parsed.branch}`}`
                    : '';
                // Runs matched the filter but every one of them was non-executing.
                // Same exit code — there is still nothing to gate on — but the
                // operator needs to tell "nothing ran" from "nothing exists",
                // since only the first means a real run may still be coming.
                const nonExecuting = (runs || []).filter(r => matchesFilter(r, filter));
                if (nonExecuting.length > 0) {
                    console.log(JSON.stringify({
                        success: false,
                        message: `No CI runs executed${scope} (${nonExecuting.length} run(s) matched but concluded ${[...new Set(nonExecuting.map(r => r.conclusion))].join('/')})`,
                        data: {
                            status: 'no_executing_runs',
                            branch: parsed.branch,
                            commit: parsed.commit,
                            nonExecutingRunIds: nonExecuting.map(r => r.databaseId)
                        }
                    }));
                    return EXIT_CODES.NO_RUNS;
                }
                // Nothing matched at all. Keep polling until the registration
                // window is spent — a run that is about to exist must not read
                // as one that never will (#2952).
                if (registrationWaited < REGISTRATION_WINDOW) {
                    console.error(`No CI run registered${scope} yet — re-polling (${Math.round(registrationWaited / 1000)}s of ${REGISTRATION_WINDOW / 1000}s)`);
                    await wait(REGISTRATION_INTERVAL);
                    registrationWaited += REGISTRATION_INTERVAL;
                    continue;
                }
                console.log(JSON.stringify({
                    success: false,
                    message: `No CI runs found${scope} after waiting ${Math.round(registrationWaited / 1000)}s for one to register`,
                    data: {
                        status: 'no_runs',
                        branch: parsed.branch,
                        commit: parsed.commit,
                        waitedMs: registrationWaited,
                        registrationWindowMs: REGISTRATION_WINDOW
                    }
                }));
                return EXIT_CODES.NO_RUNS;
            }

            if (target.status === 'completed') {
                // The whole commit decides, not the run listed first (#3046).
                const verdict = decideVerdict(runs, filter, target);
                if (verdict.state === 'pass') {
                    console.log(JSON.stringify({
                        success: true,
                        message: 'CI workflow completed successfully',
                        data: { runId: target.databaseId, branch: target.headBranch, sha: target.headSha }
                    }));
                    return EXIT_CODES.SUCCESS;
                }
                if (verdict.state === 'fail') {
                    const failing = verdict.failing.map(f => ({ runId: f.databaseId, name: f.name, conclusion: f.conclusion }));
                    console.log(JSON.stringify({
                        success: false,
                        message: `CI workflow failed: ${failing.map(f => `${f.name} (${f.conclusion})`).join(', ')}`,
                        data: {
                            runId: verdict.failing[0].databaseId,
                            conclusion: verdict.failing[0].conclusion,
                            branch: target.headBranch,
                            sha: target.headSha,
                            failing
                        }
                    }));
                    return EXIT_CODES.FAILURE;
                }
                // 'waiting': a sibling on the same commit is still running —
                // fall through to the timeout and poll path below.
            }

            // Check if we've exceeded current timeout
            if (elapsed >= timeout) {
                // Check for running jobs before giving up — scoped to the runs
                // that matched the filter, not everything gh returned. A tracked
                // run re-checked by id is counted even when the listing dropped
                // it, or the gate would time out on a run still executing (#3241).
                const scoped = (runs || []).filter(r => matchesFilter(r, filter));
                if (!scoped.some(r => r.databaseId === target.databaseId)) {
                    scoped.push(target);
                }
                const { hasRunning, runningJobs } = checkRunningJobs(scoped);
                const adaptive = getAdaptiveTimeout({
                    elapsed,
                    currentTimeout: timeout,
                    hasRunningJobs: hasRunning,
                    maxCap: parsed.maxTotalMs,
                    extensionMs: parsed.extensionMs
                });

                if (adaptive.extended) {
                    const stepMs = adaptive.newTimeout - timeout;
                    timeout = adaptive.newTimeout;
                    const jobDetails = runningJobs.map(j => `${j.name} (${j.status})`).join(', ');
                    console.error(`CI jobs still running at ${Math.round(elapsed / 1000)}s: ${jobDetails}. Extending timeout by ${Math.round(stepMs / 1000)}s to ${Math.round(timeout / 1000)}s of ${parsed.maxTotalMs / 1000}s...`);
                    // Continue polling
                } else if (adaptive.capped && hasRunning) {
                    // Hit the total cap (15 minutes, or --max-total) with jobs still running
                    const jobDetails = runningJobs.map(j => `${j.name} (${j.status})`).join(', ');
                    const elapsedMin = Math.round(elapsed / 60000);
                    // The deadline actually used, never the configured --max-total (#4202).
                    const ceilingMin = Math.round(timeout / 60000);
                    console.log(JSON.stringify({
                        success: false,
                        message: `CI jobs still running after ${elapsedMin} minutes: ${jobDetails}. The ${ceilingMin}-minute ceiling was reached.`,
                        data: {
                            status: 'timeout_running',
                            timeoutMs: timeout,
                            runningJobs: runningJobs
                        }
                    }));
                    return EXIT_CODES.TIMEOUT_RUNNING;
                } else {
                    // No jobs running — standard timeout
                    console.log(JSON.stringify({
                        success: false,
                        message: 'CI workflow did not complete in time',
                        data: { status: 'timeout', timeoutMs: timeout }
                    }));
                    return EXIT_CODES.TIMEOUT;
                }
            }

            const elapsedSec = Math.round(elapsed / 1000);
            console.error(`Waiting for CI... (${elapsedSec}s)`);
            await wait(POLL_INTERVAL);
        }

    } catch (err) {
        console.log(JSON.stringify({
            success: false,
            message: `CI check failed: ${err.message}`
        }));
        return EXIT_CODES.FAILURE;
    }
}

/**
 * Default polling boundary — shells out to gh and parses the JSON rows.
 *
 * The timeout is the point: without it a hung gh call blocks the event loop
 * indefinitely and the adaptive-timeout logic — which only runs *between*
 * polls — can never fire, making the 5/15-minute contract unenforceable
 * (#2464).
 *
 * @param {string} command
 * @param {object} [deps] - `execSync` override for tests
 * @returns {Array<object>}
 */
function defaultFetchRuns(command, deps = {}) {
    const exec = deps.execSync || execSync;
    const runsJson = exec(command, { encoding: 'utf8', timeout: GH_CALL_TIMEOUT });
    return JSON.parse(runsJson);
}

/**
 * Default by-id boundary for the tracked run (#3241). Same per-call timeout as
 * the listing, for the same reason.
 * @param {number} runId
 * @param {object} [deps] - `execSync` override for tests
 * @returns {object}
 */
function defaultFetchRun(runId, deps = {}) {
    const exec = deps.execSync || execSync;
    const runJson = exec(buildRunViewCommand(runId), { encoding: 'utf8', timeout: GH_CALL_TIMEOUT });
    return JSON.parse(runJson);
}

// --- Post-merge skip decision (#3444) ---
//
// /prepare-release Step 4.4a waits on main's merge commit. When main did not
// move between the PR run and the merge, that commit's tree is the tree the
// pull_request runs already passed, so the wait re-tests it. These functions
// decide, from evidence, whether the PR runs already cover every workflow the
// merge commit will trigger. Every gap resolves to `wait`, the existing gate.

/**
 * A branch filter this check does not evaluate (#3472). `+`, `?` and `[...]`
 * carry meaning in a GitHub filter; read as literals they decided "[mM]ain"
 * does not trigger on main, and an unescaped `?` built an invalid RegExp whose
 * reason named no pattern (#3700). Rather than re-implement GitHub's matcher, the decision
 * waits and names the pattern.
 */
class UnsupportedBranchPattern extends Error {
    constructor(pattern) {
        super(`branch filter '${pattern}' uses +, ? or [...], which this check does not evaluate`);
        this.pattern = pattern;
    }
}

/**
 * Glob for one GitHub Actions branch pattern, without its `!` prefix: `*`
 * stays in one segment, `**` crosses.
 */
function branchGlobMatches(pattern, branch) {
    const p = String(pattern);
    if (/[+?[\]]/.test(p)) throw new UnsupportedBranchPattern(p);
    const re = p.replace(/[.^${}()|\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
    return new RegExp(`^${re}$`).test(branch);
}

/**
 * Whether a filter list matches a branch, by GitHub's rule: patterns apply in
 * order, a matching pattern includes the branch and a matching `!pattern`
 * removes it, so the last matching pattern decides (#3689) — `['**', '!main']`
 * excludes main. An unsupported pattern makes the result unknown only where
 * it could change it: one after it that matches still decides (#3484), and a
 * negation cannot remove a branch nothing included. Throws the unsupported
 * pattern when the result stays unknown.
 */
function filterMatchesBranch(patterns, branch) {
    let state = false; // true, false, or null when an unsupported pattern leaves it unknown
    let cause = null;
    for (const raw of patterns) {
        const p = String(raw);
        const negated = p.startsWith('!');
        let hit;
        try {
            hit = branchGlobMatches(negated ? p.slice(1) : p, branch);
        } catch (e) {
            if (!(e instanceof UnsupportedBranchPattern)) throw e;
            hit = null;
        }
        if (hit === true) {
            state = !negated;
        } else if (hit === null && state !== !negated) {
            state = null;
            cause = new UnsupportedBranchPattern(p);
        }
    }
    if (state === null) throw cause;
    return state;
}

/**
 * Whether one `on:` entry triggers for a branch. A map with only tag filters
 * is a tag trigger; `branches` must match; `branches-ignore` must not.
 */
function eventTriggersBranch(config, branch) {
    if (config === null || config === undefined || typeof config !== 'object') return true;
    const list = (v) => (Array.isArray(v) ? v : (v === undefined ? null : [v]));
    const branches = list(config.branches);
    const ignore = list(config['branches-ignore']);
    if (!branches && !ignore && (config.tags || config['tags-ignore'])) return false;
    if (branches) return filterMatchesBranch(branches, branch);
    if (ignore) return !filterMatchesBranch(ignore, branch);
    return true;
}

/**
 * Parse a workflow file's `on:` into an event map (string and list forms
 * become keys with a null config). Throws on a file that does not parse.
 *
 * @param {string} text - workflow YAML
 * @returns {object} event name → config
 */
function workflowEvents(text) {
    const yaml = require('yaml');
    const doc = yaml.parse(text) || {};
    const on = doc.on !== undefined ? doc.on : doc[true];
    if (typeof on === 'string') return { [on]: null };
    if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [e, null]));
    if (on && typeof on === 'object') return on;
    return {};
}

/**
 * Whether a job `if:` limits the job to push events (#3972): exactly
 * `github.event_name == 'push'`, either quote style, either operand order,
 * with or without a `${{ }}` wrapper. Anything else — a disjunction, a
 * negation, `always() && …` — is unclassified and returns false, so the
 * decision keeps waiting on it.
 */
function isPushOnlyCondition(cond) {
    if (typeof cond !== 'string') return false;
    let c = cond.trim();
    const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(c);
    if (wrapped) c = wrapped[1].trim();
    return /^github\.event_name\s*==\s*(['"])push\1$/.test(c) || /^(['"])push\1\s*==\s*github\.event_name$/.test(c);
}

/**
 * The skipped PR-run jobs that still force the wait (#3972): every skipped job
 * except one the workflow defines with a push-only `if:`. That job is skipped
 * on every pull_request run by design, so no PR run can carry its result;
 * excluding it leaves it ungated — it first runs on the push run, which a skip
 * does not wait for (#3989; see the design record). A job is
 * matched by its `name:` (else its key), or as a matrix leg `<name> (…)`; a
 * job that matches no definition, or a file that does not parse, is kept.
 *
 * A run name that ALSO matches a job without a push-only `if:` is kept:
 * GitHub lets two jobs share a display name, and a job may itself be named
 * `<push-only name> (…)`, so the name alone cannot say which one skipped.
 *
 * The naming this relies on — a job reported by `name:` else its key, a matrix
 * leg as `<name> (<values>)` — is how runs display on GitHub; it is not
 * verified against a documented `gh run view --json jobs` contract. A name
 * that does not follow it matches no definition and is kept, so a mismatch
 * costs a wait, never a false skip. A non-push-only job's `name:` holding a
 * `${{ … }}` expression renders differently from its raw text, so each
 * expression in it matches any text (#3988): a run name it could render to is
 * kept, never taken for the push-only job's matrix leg.
 *
 * @param {string} text - workflow YAML
 * @param {object[]} jobs - `gh run view --json jobs` entries
 * @returns {string[]} names of the skipped jobs that still force the wait
 */
function unexplainedSkippedJobs(text, jobs) {
    const skipped = (jobs || []).filter((j) => j.conclusion === 'skipped').map((j) => j.name);
    if (!skipped.length) return skipped;
    let defs = {};
    try {
        const doc = require('yaml').parse(text) || {};
        if (doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs)) defs = doc.jobs;
    } catch {
        return skipped;
    }
    const pushOnlyNames = [];
    const otherNames = [];
    for (const [key, def] of Object.entries(defs)) {
        const pushOnly = def && typeof def === 'object' && isPushOnlyCondition(def.if);
        (pushOnly ? pushOnlyNames : otherNames).push(String((def && def.name) || key));
    }
    const matches = (name, n) => name === n || String(name).startsWith(`${n} (`);
    // Another job's name: holding a `${{ … }}` expression is stored raw, so its
    // rendered run name cannot equal it (#3988): each expression matches any
    // text, keeping that job's skip rather than taking it for the push-only one.
    const expressionPattern = (n) => {
        const parts = n.split(/\$\{\{[\s\S]*?\}\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        return new RegExp(`^${parts.join('[\\s\\S]*')}(?: \\([\\s\\S]*\\))?$`);
    };
    const matchesOther = (name, n) => matches(name, n) || (n.includes('${{') && expressionPattern(n).test(String(name)));
    const byDesign = (name) => pushOnlyNames.some((n) => matches(name, n)) && !otherNames.some((n) => matchesOther(name, n));
    return skipped.filter((name) => !byDesign(name));
}

/** Whether an event map triggers `name` for `branch`. */
function eventTriggers(events, name, branch) {
    return Object.prototype.hasOwnProperty.call(events, name) && eventTriggersBranch(events[name], branch);
}

/**
 * Read a workflow file's `on:` and say whether it runs on a push to `branch`
 * and on pull_request into it. Throws on a file that does not parse — the
 * caller turns that into `wait`.
 *
 * @param {string} text - workflow YAML
 * @param {string} branch - default branch
 * @returns {{push: boolean, pullRequest: boolean}}
 */
function workflowTriggers(text, branch) {
    const events = workflowEvents(text);
    return {
        push: eventTriggers(events, 'push', branch),
        pullRequest: eventTriggers(events, 'pull_request', branch),
    };
}

/**
 * Decide whether Step 4.4a may skip its post-merge wait (#3444). Pure: every
 * input was gathered by gatherPostMergeEvidence() or a test.
 *
 * Workflows pair with runs by workflow id (`workflowDatabaseId`), never by
 * name — downstream projects name workflows freely, two may share a name,
 * and one may have none.
 *
 * A workflow that runs on pull_request into the default branch but not on
 * push to it (#3676) is required too: it is the run that gated the merge,
 * and no push run re-checks the merge commit. Where its pull_request filter
 * cannot be evaluated, whether it ran on the PR head decides (#3484 keeps
 * such a filter from forcing the wait on its own).
 *
 * Every result carries `dispatch` and `undispatchable` (#3676): the file
 * names of the pull_request-only workflows a merge commit on the wait path
 * gets no automatic run from — those that declare workflow_dispatch, which
 * Step 4.4a starts on the default branch, and those it cannot start — and
 * `planKnown`, false when that plan could not be derived (see planDispatch).
 *
 * @returns {{path: 'skip'|'wait', reason: string, runId: number|null, runs: object[], workflows: string[],
 *           dispatch: string[], undispatchable: string[], planKnown: boolean}}
 */
function decidePostMergeSkip(input) {
    const { mergeSha, prMergeSha, mergeTree, prHeadSha, prHeadTree, defaultBranch, workflows, prRuns, errors = [] } = input || {};
    const plan = planDispatch({ workflows, defaultBranch, prRuns, prHeadSha });
    const wait = (reason, extra = {}) => ({ path: 'wait', reason, runId: null, runs: [], workflows: [], ...plan, ...extra });

    if (errors.length) return wait(`lookup failed: ${errors.join('; ')}`);
    if (!defaultBranch) return wait('lookup failed: default branch unknown');
    if (!mergeSha || !prMergeSha || !prHeadSha) return wait('lookup failed: merge commit or PR head SHA unknown');
    if (mergeSha !== prMergeSha) return wait(`main moved after the merge: MERGE_SHA ${mergeSha} is not the PR's merge commit ${prMergeSha}`);
    if (!mergeTree || !prHeadTree) return wait('lookup failed: a tree could not be resolved');
    if (mergeTree !== prHeadTree) return wait(`merge commit tree ${mergeTree} differs from the PR head tree ${prHeadTree}; the PR runs did not test this tree`);
    if (!Array.isArray(workflows)) return wait('lookup failed: workflow list unavailable');
    if (!Array.isArray(prRuns)) return wait('lookup failed: pull_request runs unavailable');

    const required = [];
    for (const wf of workflows) {
        let events;
        try { events = workflowEvents(wf.text); } catch (e) {
            return wait(`lookup failed: ${wf.path} could not be parsed (${e.message})`);
        }
        let push;
        let pullRequest;
        try {
            push = eventTriggers(events, 'push', defaultBranch);
            pullRequest = eventTriggers(events, 'pull_request', defaultBranch);
        } catch (e) {
            if (!(e instanceof UnsupportedBranchPattern)) return wait(`lookup failed: ${wf.path} triggers could not be evaluated (${e.message})`);
            // A push filter that cannot be read, or one beside an unreadable
            // pull_request filter, waits as before (#3472). A pull_request-only
            // filter falls back to the run evidence (#3484, #3676).
            if (push !== false) return wait(`${wf.path}: ${e.message}`, { workflows: [wf.path] });
            pullRequest = ranOnPrHead(wf, prRuns, prHeadSha);
        }
        if (push && !pullRequest) {
            return wait(`${wf.path} runs on push to ${defaultBranch} but not on pull_request, so no PR run covers it`, { workflows: [wf.path] });
        }
        if (push || pullRequest) required.push(wf);
    }
    if (required.length === 0) return wait(`no workflow runs on push to or pull_request into ${defaultBranch}; no run tested this tree`);

    const runs = [];
    for (const wf of required) {
        const candidates = prRuns.filter((r) => r.workflowDatabaseId === wf.id && r.event === 'pull_request' && r.headSha === prHeadSha);
        const ok = candidates.find((r) => r.status === 'completed' && r.conclusion === 'success');
        if (!ok) return wait(`no successful pull_request run of ${wf.path} on PR head ${prHeadSha}`, { workflows: [wf.path] });
        // A job skipped by a push-only if: is skipped on every pull_request
        // run by design, so no PR run can carry its result (#3972). It is
        // ignored, which leaves it ungated: it first runs on the push run,
        // which a skip does not wait for (#3989; see the design record).
        const skipped = unexplainedSkippedJobs(wf.text, ok.jobs);
        if (skipped.length) {
            return wait(`${wf.path} PR run ${ok.databaseId} skipped job(s) ${skipped.join(', ')}, which a push run may execute`, { workflows: [wf.path] });
        }
        runs.push({ workflow: wf.path, runId: ok.databaseId, url: ok.url });
    }
    return {
        path: 'skip',
        reason: `merge commit ${mergeSha} has the PR-tested tree ${mergeTree}; every workflow gating ${defaultBranch} passed on pull_request for ${prHeadSha}`,
        runId: runs[0].runId,
        runs,
        workflows: runs.map((r) => r.workflow),
        dispatch: [],
        undispatchable: [],
        planKnown: true,
    };
}

/** Whether a workflow has a pull_request run on the PR head (#3676). */
function ranOnPrHead(wf, prRuns, prHeadSha) {
    return Array.isArray(prRuns) && prRuns.some((r) => r.workflowDatabaseId === wf.id && r.event === 'pull_request' && r.headSha === prHeadSha);
}

/**
 * The pull_request-only workflows a merge commit gets no push run from (#3676),
 * by file name: `dispatch` declares workflow_dispatch, `undispatchable` does
 * not. `planKnown` is false when the plan could not be derived — the workflow
 * list or default branch is unknown, or a workflow cannot be parsed or its push
 * filter read — so an empty plan is never mistaken for "no pull_request-only
 * workflow" (Tier 3 review of #3676). Step 4.4a STOPs on it. Pure.
 */
function planDispatch({ workflows, defaultBranch, prRuns, prHeadSha }) {
    const out = { dispatch: [], undispatchable: [], planKnown: true };
    if (!Array.isArray(workflows) || !defaultBranch) return { ...out, planKnown: false };
    for (const wf of workflows) {
        let events;
        let pullRequest;
        try {
            events = workflowEvents(wf.text);
            if (eventTriggers(events, 'push', defaultBranch)) continue;
        } catch {
            out.planKnown = false;
            continue;
        }
        try {
            pullRequest = eventTriggers(events, 'pull_request', defaultBranch);
        } catch (e) {
            // Any other error, or the run-evidence fallback with no runs to
            // read, leaves this workflow unclassified: the plan is unknown,
            // never silently short a workflow (second Tier 3 review of #3676).
            if (!(e instanceof UnsupportedBranchPattern) || !Array.isArray(prRuns)) {
                out.planKnown = false;
                continue;
            }
            pullRequest = ranOnPrHead(wf, prRuns, prHeadSha);
        }
        if (!pullRequest) continue;
        const file = String(wf.path).split('/').pop();
        (Object.prototype.hasOwnProperty.call(events, 'workflow_dispatch') ? out.dispatch : out.undispatchable).push(file);
    }
    return out;
}

/**
 * Split `gh api --paginate` output into its pages (#3472): gh prints one JSON
 * document per page, back to back, so a single JSON.parse throws past the
 * first page. Tracks string state so a brace inside a value does not split.
 * @param {string} text
 * @returns {object[]} one parsed document per page
 * @throws {SyntaxError} on a truncated or malformed document
 */
function parseJsonPages(text) {
    const pages = [];
    let depth = 0, inString = false, escaped = false, start = -1;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{' || ch === '[') { if (depth++ === 0) start = i; }
        else if (ch === '}' || ch === ']') { if (--depth === 0) pages.push(JSON.parse(text.slice(start, i + 1))); }
    }
    if (depth !== 0 || inString) throw new SyntaxError('Unexpected end of JSON input in a paginated gh api response');
    return pages;
}

/**
 * Gather decidePostMergeSkip()'s inputs with gh and git, through
 * execFileSync and argument arrays (no shell). A failed call is recorded in
 * `errors` rather than thrown, so the decision reports it as the reason.
 */
function gatherPostMergeEvidence({ pr, mergeSha }, deps = {}) {
    const exec = deps.execFileSync || require('child_process').execFileSync;
    // stderr piped: an expected miss (a workflow absent from the merged tree)
    // must not print git's "fatal:" line above the envelope.
    const call = (file, args) => String(exec(file, args, { encoding: 'utf8', timeout: GH_CALL_TIMEOUT, stdio: ['pipe', 'pipe', 'pipe'] }));
    const out = { mergeSha, prMergeSha: null, mergeTree: null, prHeadSha: null, prHeadTree: null, defaultBranch: null, workflows: null, prRuns: null, errors: [] };
    try {
        const view = JSON.parse(call('gh', ['pr', 'view', pr, '--json', 'headRefOid,mergeCommit']));
        out.prHeadSha = view.headRefOid || null;
        out.prMergeSha = (view.mergeCommit && view.mergeCommit.oid) || null;
        out.mergeTree = call('git', ['rev-parse', `${mergeSha}^{tree}`]).trim();
        out.prHeadTree = call('git', ['rev-parse', `${out.prHeadSha}^{tree}`]).trim();
        out.defaultBranch = call('gh', ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name']).trim();
        const listed = parseJsonPages(call('gh', ['api', 'repos/{owner}/{repo}/actions/workflows', '--paginate']))
            .flatMap((page) => page.workflows || []);
        out.workflows = [];
        for (const wf of listed) {
            if (wf.state && wf.state !== 'active') continue;
            let text;
            try { text = call('git', ['show', `${mergeSha}:${wf.path}`]); } catch { continue; } // absent from the merged tree: it cannot run on it
            out.workflows.push({ id: wf.id, path: wf.path, text });
        }
        out.prRuns = JSON.parse(call('gh', ['run', 'list', '--commit', out.prHeadSha, '--event', 'pull_request', '--limit', '50',
            '--json', 'databaseId,workflowDatabaseId,event,headSha,status,conclusion,url']));
        for (const r of out.prRuns) {
            if (r.status === 'completed' && r.conclusion === 'success') {
                r.jobs = JSON.parse(call('gh', ['run', 'view', String(r.databaseId), '--json', 'jobs'])).jobs || [];
            }
        }
    } catch (e) {
        out.errors.push(String(e.message || e).split('\n')[0]);
    }
    return out;
}

/** `--pr-tested --pr <branch> --sha <MERGE_SHA>`: print the decision envelope, exit 0. */
function runPrTested(argv, deps = {}) {
    const badArguments = (message) => {
        console.log(JSON.stringify({ success: false, message, data: { status: 'bad_arguments' } }));
        return EXIT_CODES.FAILURE;
    };
    const opts = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--pr-tested') continue;
        // --flag=value as parseArgs() accepts it (#3472).
        const eq = a.startsWith('--') ? a.indexOf('=') : -1;
        const name = eq === -1 ? a : a.slice(0, eq);
        let value = eq === -1 ? null : a.slice(eq + 1);
        if ((name === '--pr' || name === '--sha') && value === null && argv[i + 1] && !argv[i + 1].startsWith('--')) value = argv[++i];
        if ((name === '--pr' || name === '--sha') && value) opts[name] = value;
        else return badArguments(`Unknown or incomplete argument: ${a}`);
    }
    if (!opts['--pr'] || !opts['--sha']) return badArguments('--pr-tested requires --pr <branch> and --sha <merge commit>');
    // An abbreviated merge SHA never equals mergeCommit.oid, which read as
    // "main moved after the merge" (#3472); expand it as --commit is (#3165).
    let mergeSha;
    try {
        mergeSha = resolveCommit(opts['--sha'], deps);
    } catch (e) {
        return badArguments(e.message);
    }
    const evidence = gatherPostMergeEvidence({ pr: opts['--pr'], mergeSha }, deps);
    console.log(JSON.stringify(decidePostMergeSkip(evidence), null, 2));
    return EXIT_CODES.SUCCESS;
}

// --- Module Guard ---

if (require.main === module) {
    run(process.argv.slice(2)).then(code => process.exit(code));
}

// --- Exports (for testing) ---

module.exports = {
    run,
    schema,
    parseArgs,
    resolveCommit,
    resolveBranchHead,
    buildRunListCommand,
    buildRunViewCommand,
    needsTrackedRecheck,
    selectRun,
    decideVerdict,
    decidePostMergeSkip,
    workflowTriggers,
    unexplainedSkippedJobs,
    gatherPostMergeEvidence,
    parseJsonPages,
    matchesFilter,
    isNonExecuting,
    NON_EXECUTING_CONCLUSIONS,
    defaultFetchRuns,
    defaultFetchRun,
    checkRunningJobs,
    getAdaptiveTimeout,
    EXIT_CODES,
    DEFAULT_TIMEOUT,
    POLL_INTERVAL,
    REGISTRATION_INTERVAL,
    REGISTRATION_WINDOW,
    EXTENSION_MS,
    MAX_CAP,
    MAX_TOTAL_CEILING,
    GH_CALL_TIMEOUT,
    MAX_FETCH_ATTEMPTS
};
