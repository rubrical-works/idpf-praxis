// Rubrical Works (c) 2026
/**
 * @framework-script 0.125.0
 * @description GitHub CLI wrapper with retry logic, transient-error detection, and safe exec helpers. Exports ghExec(), ghQuery(), isTransientError(), and related utilities. Used by most preamble and workflow scripts.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * lib/gh.js - GitHub CLI wrapper
 */

const { spawnSync } = require('child_process');
const { validateBranchName, validateRepo, validateTag, validateRunId } = require('./input-validation');
const { execTimed } = require('./exec');

/**
 * Server-side failure wording that is transient whatever its HTTP status
 * (#3491). A GraphQL server error arrives as HTTP 200 with an `errors` body,
 * so the 5xx test alone classed it permanent and nothing retried it.
 * Validation failures — not mergeable, head modified, required checks,
 * conflicts — match none of these and stay permanent.
 */
const TRANSIENT_PATTERNS = Object.freeze([
    /HTTP 5\d{2}/,
    /Something went wrong while executing your query/i,
    /\b(Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
]);

/**
 * Check if an error message indicates a transient server-side failure: an
 * HTTP 5xx, a GraphQL server error, or gateway/timeout wording (#3491). A
 * local exec timeout (ETIMEDOUT) is decided by the caller, never here (#2469).
 * @param {string} message - Error message to check
 * @returns {boolean} True if transient error
 */
function isTransientError(message) {
    const text = String(message || '');
    return TRANSIENT_PATTERNS.some((re) => re.test(text));
}

/**
 * Synchronous sleep using spawnSync
 * @param {number} ms - Milliseconds to sleep
 */
function sleepSync(ms) {
    if (process.platform === 'win32') {
        spawnSync('ping', ['-n', Math.ceil(ms / 1000) + 1, '127.0.0.1'], { stdio: 'ignore' });
    } else {
        spawnSync('sleep', [ms / 1000], { stdio: 'ignore' });
    }
}

/**
 * Execute a gh command and return parsed JSON
 * @param {string} args - gh command arguments
 * @param {object} options - Execution options
 * @param {number} options.retries - Max retries for transient errors (default: 3)
 * @param {number} options.retryDelay - Initial delay between retries in ms (default: 1000)
 * @returns {object} Parsed JSON response
 * @throws {Error} If gh command fails after all retries
 */
function exec(args, options = {}) {
    const { retries = 3, retryDelay = 1000 } = options;
    let lastError;
    let delay = retryDelay;

    // #4090: a mutating call inside an implementer run is refused, not retried.
    guardGhCommand(`gh ${args}`, { source: 'exec', spawnFns: [execTimed, require('child_process').execSync] });

    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const output = execTimed(`gh ${args}`, { encoding: 'utf8' });
            return output.trim();
        } catch (err) {
            lastError = err;

            // A timeout is terminal (#2469). Retrying a bounded 30s failure with
            // the exponential backoff below turns it into a ~2-minute one, well
            // past the point where waiting helps. Checked explicitly rather than
            // relying on it failing the isTransientError match by accident — if a
            // retry budget is ever wanted here it must be total wall-clock, not
            // per-attempt.
            if (err.code === 'ETIMEDOUT') {
                throw err;
            }

            // Only retry on transient errors
            if (attempt < retries && isTransientError(err.message)) {
                sleepSync(delay);
                delay *= 2; // Exponential backoff
                continue;
            }

            throw new Error(`gh ${args} failed: ${err.message}`);
        }
    }

    throw new Error(`gh ${args} failed after ${retries} retries: ${lastError.message}`);
}

/**
 * Execute a gh command and return parsed JSON
 * @param {string} args - gh command arguments
 * @returns {object} Parsed JSON response
 */
function execJson(args) {
    const output = exec(args);
    try {
        return JSON.parse(output);
    } catch {
        throw new Error(`Failed to parse gh output as JSON: ${output}`);
    }
}

/**
 * Get the latest workflow run
 * @param {string} repo - Repository in owner/repo format (optional)
 * @returns {object} Latest run info
 */
function getLatestRun(repo) {
    const repoArg = repo ? `--repo ${validateRepo(repo)}` : '';
    const runs = execJson(`run list --limit 1 --json databaseId,status,conclusion,name,headBranch,createdAt,updatedAt ${repoArg}`);
    return runs[0] || null;
}

/**
 * Get workflow runs with optional filtering
 * @param {object} options - Filter options
 * @param {number} options.limit - Max runs to return
 * @param {string} options.branch - Filter by branch
 * @param {string} options.repo - Repository
 * @returns {Array} Array of runs
 */
function getRuns(options = {}) {
    const { limit = 10, branch, repo } = options;
    const safeLimit = Number.isInteger(Number(limit)) ? Number(limit) : 10;
    let args = `run list --limit ${safeLimit} --json databaseId,status,conclusion,name,headBranch,createdAt,updatedAt`;
    if (branch) {
        args += ` --branch ${validateBranchName(branch)}`;
    }
    if (repo) args += ` --repo ${validateRepo(repo)}`;
    return execJson(args);
}

/**
 * Get a specific workflow run by ID
 * @param {number|string} runId - The run ID
 * @param {string} repo - Repository in owner/repo format (optional)
 * @returns {object} Run details with jobs
 */
function getRun(runId, repo) {
    const repoArg = repo ? `--repo ${validateRepo(repo)}` : '';
    return execJson(`run view ${validateRunId(runId)} --json databaseId,status,conclusion,name,jobs,createdAt,updatedAt ${repoArg}`);
}

/**
 * Get release information by tag
 * @param {string} tag - The release tag
 * @param {string} repo - Repository in owner/repo format (optional)
 * @returns {object} Release info with assets
 */
function getRelease(tag, repo) {
    // Validate inputs BEFORE the try so a malformed tag/repo fails loudly rather
    // than being swallowed by the "release might not exist" fallback (#2456).
    const safeTag = validateTag(tag);
    const repoArg = repo ? `--repo ${validateRepo(repo)}` : '';
    try {
        return execJson(`release view ${safeTag} --json tagName,name,body,createdAt,assets,url ${repoArg}`);
    } catch {
        // Release might not exist yet
        return null;
    }
}

/**
 * List releases
 * @param {object} options - Options
 * @param {number} options.limit - Max releases to return
 * @param {string} options.repo - Repository
 * @returns {Array} Array of releases
 */
function listReleases(options = {}) {
    const { limit = 10, repo } = options;
    const safeLimit = Number.isInteger(Number(limit)) ? Number(limit) : 10;
    const repoArg = repo ? `--repo ${validateRepo(repo)}` : '';
    try {
        return execJson(`release list --limit ${safeLimit} --json tagName,name,createdAt,isDraft,isPrerelease ${repoArg}`);
    } catch {
        return [];
    }
}

/**
 * Get the current repository in owner/repo format
 * @returns {string} Repository identifier
 */
function getCurrentRepo() {
    try {
        const output = exec('repo view --json nameWithOwner -q .nameWithOwner');
        return output;
    } catch {
        return null;
    }
}

/**
 * Check if gh CLI is available and authenticated
 * @returns {boolean}
 */
function isAvailable() {
    try {
        exec('auth status');
        return true;
    } catch {
        return false;
    }
}

/**
 * Get workflow run triggered by a tag push
 * @param {string} tag - The tag name
 * @param {string} repo - Repository (optional)
 * @returns {object|null} The run or null if not found
 */
function getTagTriggeredRun(tag, repo) {
    const runs = getRuns({ limit: 20, repo });

    // Look for a run on the tag ref
    for (const run of runs) {
        if (run.headBranch === tag || run.headBranch === `refs/tags/${tag}`) {
            return run;
        }
    }

    return null;
}

// ─── Implementer guard (#4090) ───
//
// An `idpf-implementer` run must never mutate GitHub: the parent owns board
// and issue state. Two paths reach `gh` from such a run, and the guard sits on
// both. A command the implementer types is refused by the PreToolUse hook
// `.claude/hooks/implementer-gh-guard.js`, which sees `agent_type` on the hook
// input. A `gh` a node script spawns is invisible to that hook, so it is
// refused here, where every script spawns it, when the run is marked.
//
// The mark is a file in the worktree's PRIVATE git directory
// (`.git/worktrees/<name>/`), written by the hook on an implementer's Bash
// call. Not an environment variable: the hook can rewrite the command to set
// one, but Claude Code checks permissions against the rewritten command, so
// every allow rule stopped matching (verified hands-on, #4090). The private
// git directory is never tracked, never in `git status`, removed with the
// worktree, and does not exist for the main working tree — so the main
// session's own `gh pmu move` is never marked. `IDPF_IMPLEMENTER_RUN=1` marks
// a process explicitly (tests, a parent that wants the guard on).
//
// Every refusal appends one JSON line to the refusal log beside the mark; the
// Merge-Back Review Gate reads it (`readGhRefusals`) and names each command.

const IMPLEMENTER_MARKER = 'idpf-implementer-run';
const REFUSAL_LOG = 'idpf-implementer-gh-refusals.jsonl';
const REFUSED_CODE = 'IMPLEMENTER_GH_REFUSED';

/** `gh pmu` subcommands that only read. Anything else under `pmu` mutates. */
const PMU_READ_ONLY = Object.freeze({
    board: true, completion: true, filter: true, help: true, history: true, list: true, view: true,
    sub: ['list'], branch: ['current', 'list'], label: ['list'], field: ['list'], config: ['verify'],
});

/** Core `gh` groups and the subcommands of each that mutate GitHub. */
const CORE_MUTATING = Object.freeze({
    issue: ['create', 'edit', 'close', 'reopen', 'comment', 'delete', 'transfer', 'pin', 'unpin', 'lock', 'unlock', 'develop'],
    pr: ['create', 'edit', 'close', 'reopen', 'comment', 'merge', 'review', 'ready', 'lock', 'unlock', 'update-branch'],
    label: ['create', 'edit', 'delete', 'clone'],
    release: ['create', 'edit', 'delete', 'upload', 'delete-asset'],
    repo: ['create', 'edit', 'delete', 'fork', 'rename', 'archive', 'unarchive', 'sync'],
    gist: ['create', 'edit', 'delete', 'rename'],
    workflow: ['run', 'enable', 'disable'],
    run: ['cancel', 'rerun', 'delete'],
    secret: ['set', 'delete', 'remove'],
    variable: ['set', 'delete'],
    cache: ['delete'],
});
const PROJECT_READ_ONLY = ['list', 'view', 'field-list', 'item-list'];
/**
 * Flags that take their value as the next word, so the value is never read as
 * a subcommand or an api endpoint: `gh api -H "Accept: …" graphql` names the
 * graphql endpoint, not the header. The `--flag=value` form is one word anyway.
 */
const VALUE_FLAGS = new Set([
    '-R', '--repo', '-H', '--header', '-X', '--method', '-q', '--jq', '-t', '--template',
    '-p', '--preview', '--hostname', '--cache', '-F', '-f', '--field', '--raw-field', '--input',
]);

function positionals(argv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const a = String(argv[i]);
        if (VALUE_FLAGS.has(a)) { i++; continue; }
        if (a.startsWith('-')) continue;
        out.push(a);
    }
    return out;
}

const hasFlag = (argv, names) => argv.some((a) => names.some((n) => a === n || String(a).startsWith(`${n}=`)));

function apiMutates(argv) {
    const args = argv.map(String);
    let method = null;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '-X' || args[i] === '--method') method = (args[i + 1] || '').toUpperCase();
        else if (/^--method=/.test(args[i])) method = args[i].slice(9).toUpperCase();
        else if (/^-X./.test(args[i])) method = args[i].slice(2).toUpperCase();
    }
    if (method) return method !== 'GET';
    const endpoint = positionals(args.slice(1))[0] || '';
    if (endpoint === 'graphql') return args.some((a) => /\bmutation\b/.test(a));
    // gh api sends POST when any field or an --input body is given.
    return hasFlag(args, ['-f', '-F', '--field', '--raw-field', '--input']);
}

/**
 * Whether a `gh` argument vector (without the leading `gh`) mutates GitHub.
 * Help and version requests never do.
 * @param {string[]} argv
 * @returns {boolean}
 */
function isMutatingGhArgs(argv) {
    const args = (Array.isArray(argv) ? argv : []).map(String);
    if (hasFlag(args, ['-h', '--help', '-v', '--version'])) return false;
    const pos = positionals(args);
    const [group, sub] = pos;
    if (!group) return false;
    if (group === 'pmu') {
        const [cmd, cmdSub] = pos.slice(1);
        if (!cmd) return false;
        if (cmd === 'status') return hasFlag(args, ['--update']);
        if (cmd === 'intake') return hasFlag(args, ['-a', '--apply']) && !hasFlag(args, ['--dry-run']);
        if (cmd === 'triage') return !hasFlag(args, ['-l', '--list', '--dry-run']);
        const ro = PMU_READ_ONLY[cmd];
        if (ro === true) return false;
        if (Array.isArray(ro)) return !ro.includes(cmdSub);
        return true;
    }
    if (group === 'api') return apiMutates(args);
    if (group === 'project') return !!sub && !PROJECT_READ_ONLY.includes(sub);
    if (group === 'repo' && sub === 'deploy-key') return ['add', 'delete'].includes(pos[2]);
    return Array.isArray(CORE_MUTATING[group]) && CORE_MUTATING[group].includes(sub);
}

const OPERATORS = ['&&', '||', ';;', ';', '|', '&', '(', ')', '\n'];

/**
 * Split a shell command line into segments of words, quotes resolved. A
 * command substitution — `$(…)` or backticks, inside double quotes too — is
 * returned as its own command text in `nested`, for the caller to parse.
 * Not a full shell parser: enough to find each command word.
 * @param {string} text
 * @returns {{segments: string[][], nested: string[]}}
 */
function splitShell(text) {
    const s = String(text || '');
    const segments = [];
    const nested = [];
    let words = [];
    let word = null;
    const endWord = () => { if (word !== null) { words.push(word); word = null; } };
    const endSegment = () => { endWord(); if (words.length) segments.push(words); words = []; };
    const takeSubstitution = (i) => {
        // s[i] is '$' and s[i+1] '(' — returns the index after the matching ')'.
        let depth = 1;
        let j = i + 2;
        for (; j < s.length && depth > 0; j++) {
            if (s[j] === '(') depth++;
            else if (s[j] === ')') depth--;
        }
        nested.push(s.slice(i + 2, j - 1));
        return j;
    };
    const takeBacktick = (i) => {
        const end = s.indexOf('`', i + 1);
        const j = end === -1 ? s.length : end;
        nested.push(s.slice(i + 1, j));
        return j + 1;
    };
    // A heredoc body is data, never a command: `<<WORD` / `<<-WORD` (quoted or
    // not) is recorded here, and its body is skipped at the line's newline.
    const heredocs = [];
    const takeHeredocOperator = (i) => {
        let j = i + 2;
        const strip = s[j] === '-';
        if (strip) j++;
        while (s[j] === ' ' || s[j] === '\t') j++;
        let delim = '';
        if (s[j] === "'" || s[j] === '"') {
            const q = s[j];
            const end = s.indexOf(q, j + 1);
            const k = end === -1 ? s.length : end;
            delim = s.slice(j + 1, k);
            j = k + 1;
        } else {
            while (j < s.length && !/[\s;&|()<>]/.test(s[j])) delim += s[j++];
        }
        if (delim) heredocs.push({ delim, strip });
        return j;
    };
    const skipHeredocBodies = (i) => {
        for (const { delim, strip } of heredocs.splice(0)) {
            while (i < s.length) {
                const nl = s.indexOf('\n', i);
                const end = nl === -1 ? s.length : nl;
                const line = s.slice(i, end);
                i = end + 1;
                if ((strip ? line.replace(/^\t+/, '') : line) === delim) break;
            }
        }
        return i;
    };
    let i = 0;
    while (i < s.length) {
        const c = s[i];
        if (c === "'") {
            const end = s.indexOf("'", i + 1);
            const j = end === -1 ? s.length : end;
            word = (word || '') + s.slice(i + 1, j);
            i = j + 1;
            continue;
        }
        if (c === '"') {
            word = word || '';
            i++;
            while (i < s.length && s[i] !== '"') {
                if (s[i] === '\\' && i + 1 < s.length) { word += s[i + 1]; i += 2; continue; }
                if (s[i] === '$' && s[i + 1] === '(') { i = takeSubstitution(i); continue; }
                if (s[i] === '`') { i = takeBacktick(i); continue; }
                word += s[i++];
            }
            i++;
            continue;
        }
        if (c === '\\' && i + 1 < s.length) {
            if (s[i + 1] !== '\n') word = (word || '') + s[i + 1];
            i += 2;
            continue;
        }
        if (c === '$' && s[i + 1] === '(') { endWord(); i = takeSubstitution(i); continue; }
        if (c === '`') { endWord(); i = takeBacktick(i); continue; }
        if (s.startsWith('<<', i) && s[i + 2] !== '<') { endWord(); i = takeHeredocOperator(i); continue; }
        if (c === '\n' && heredocs.length) { endSegment(); i = skipHeredocBodies(i + 1); continue; }
        const op = OPERATORS.find((o) => s.startsWith(o, i));
        if (op) { endSegment(); i += op.length; continue; }
        if (/\s/.test(c)) { endWord(); i++; continue; }
        word = (word || '') + c;
        i++;
    }
    endSegment();
    return { segments, nested };
}

const PREFIX_WORDS = new Set(['command', 'exec', 'env', 'time', 'nohup', 'sudo', 'xargs', 'builtin']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'eval']);
const isGhWord = (w) => /^gh(\.exe)?$/i.test(String(w).split(/[\\/]/).pop());

/**
 * Every `gh` invocation in a shell command line, as argument vectors without
 * the leading `gh`. Looks through env assignments, prefix words (`env`,
 * `xargs`, …), `bash -c "…"` and command substitutions.
 * @param {string} text
 * @param {number} [depth]
 * @returns {string[][]}
 */
function ghInvocationsInCommand(text, depth = 0) {
    if (depth > 4) return [];
    const { segments, nested } = splitShell(text);
    const found = [];
    for (const words of segments) {
        let k = 0;
        while (k < words.length) {
            const w = words[k];
            if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { k++; continue; }
            if (PREFIX_WORDS.has(w)) {
                k++;
                while (k < words.length && words[k].startsWith('-')) k++;
                continue;
            }
            break;
        }
        const cmd = words[k];
        if (cmd === undefined) continue;
        if (isGhWord(cmd)) { found.push(words.slice(k + 1)); continue; }
        if (SHELLS.has(cmd)) {
            const rest = words.slice(k + 1);
            const ci = rest.indexOf('-c');
            const script = cmd === 'eval' ? rest.join(' ') : (ci !== -1 ? rest[ci + 1] : null);
            if (script) found.push(...ghInvocationsInCommand(script, depth + 1));
        }
    }
    for (const inner of nested) found.push(...ghInvocationsInCommand(inner, depth + 1));
    return found;
}

/** The mutating `gh` invocations in a shell command line, each as `gh …` text. */
function mutatingGhCommands(text) {
    return ghInvocationsInCommand(text).filter(isMutatingGhArgs).map((argv) => ['gh', ...argv].join(' '));
}

/**
 * The private git directory of the LINKED worktree containing `cwd`, or null —
 * for the main working tree, outside any repository, or on any read error.
 * @param {string} cwd
 * @param {object} [fsMod]
 * @returns {string|null}
 */
function worktreeGitDir(cwd, fsMod = require('fs')) {
    const path = require('path');
    try {
        let dir = path.resolve(cwd || process.cwd());
        for (;;) {
            const dotGit = path.join(dir, '.git');
            if (fsMod.existsSync(dotGit)) {
                if (fsMod.statSync(dotGit).isDirectory()) return null;
                const m = /^gitdir:\s*(.+)$/m.exec(fsMod.readFileSync(dotGit, 'utf8'));
                if (!m) return null;
                const gitDir = path.resolve(dir, m[1].trim());
                return /[\\/]worktrees[\\/][^\\/]+$/.test(gitDir) ? gitDir : null;
            }
            const parent = path.dirname(dir);
            if (parent === dir) return null;
            dir = parent;
        }
    } catch (_) {
        return null;
    }
}

/** Mark the linked worktree at `cwd` as an implementer run. Returns the git dir, or null. Never throws. */
function markImplementerRun(cwd, fsMod = require('fs')) {
    const gitDir = worktreeGitDir(cwd, fsMod);
    if (!gitDir) return null;
    try {
        const marker = require('path').join(gitDir, IMPLEMENTER_MARKER);
        if (!fsMod.existsSync(marker)) fsMod.writeFileSync(marker, `${new Date().toISOString()}\n`);
        return gitDir;
    } catch (_) {
        return null;
    }
}

/** Whether this process runs inside a marked implementer run. */
function isImplementerRun({ cwd = process.cwd(), env = process.env, fsMod = require('fs') } = {}) {
    if (env && env.IDPF_IMPLEMENTER_RUN === '1') return true;
    const gitDir = worktreeGitDir(cwd, fsMod);
    return !!gitDir && fsMod.existsSync(require('path').join(gitDir, IMPLEMENTER_MARKER));
}

/** Append one refusal to the run's log. Returns whether it wrote. Never throws. */
function recordGhRefusal({ cwd = process.cwd(), command, source, fsMod = require('fs'), now = new Date() } = {}) {
    const gitDir = worktreeGitDir(cwd, fsMod);
    if (!gitDir) return false;
    try {
        fsMod.appendFileSync(require('path').join(gitDir, REFUSAL_LOG), JSON.stringify({ at: now.toISOString(), source, command }) + '\n');
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * The refusals recorded for the linked worktree at `worktreePath`, oldest
 * first. Unparseable lines are kept as their raw text, never dropped.
 * @returns {Array<{at: string|null, source: string|null, command: string}>}
 */
function readGhRefusals(worktreePath, fsMod = require('fs')) {
    const gitDir = worktreeGitDir(worktreePath, fsMod);
    if (!gitDir) return [];
    let raw;
    try {
        raw = fsMod.readFileSync(require('path').join(gitDir, REFUSAL_LOG), 'utf8');
    } catch (_) {
        return [];
    }
    return raw.split('\n').filter((l) => l.trim()).map((line) => {
        try {
            const o = JSON.parse(line);
            return { at: o.at || null, source: o.source || null, command: String(o.command) };
        } catch (_) {
            return { at: null, source: null, command: line };
        }
    });
}

/**
 * End the implementer run for the linked worktree at `worktreePath`: return
 * its refusals, then remove the refusal log and the mark. The Merge-Back
 * Review Gate calls this before its own suite runs, so the gate, a Tier 1
 * re-run and any later parent script in the worktree are not the
 * implementer's, and refusals are never reported twice. A fix-cycle
 * implementer's first Bash call re-marks the worktree (the hook), so the
 * hook→script path stays refused while it works. Never throws.
 * @returns {Array<{at: string|null, source: string|null, command: string}>}
 */
function consumeImplementerRun(worktreePath, fsMod = require('fs')) {
    const refusals = readGhRefusals(worktreePath, fsMod);
    const gitDir = worktreeGitDir(worktreePath, fsMod);
    if (gitDir) {
        for (const name of [REFUSAL_LOG, IMPLEMENTER_MARKER]) {
            try { fsMod.rmSync(require('path').join(gitDir, name), { force: true }); } catch (_) { /* best effort */ }
        }
    }
    return refusals;
}

function refusalMessage(command) {
    return `Refused: \`${command}\` mutates GitHub inside an idpf-implementer run (#4090). `
        + 'The parent owns board and issue state; mock gh in tests. The attempt is recorded for the Merge-Back Review Gate.';
}

/**
 * Refuse a mutating `gh` argument vector inside an implementer run: records
 * the refusal and throws `code: IMPLEMENTER_GH_REFUSED`. Anything else passes.
 * @param {string[]} argv - arguments after `gh`
 */
function guardGhArgs(argv, { cwd, env, source = 'gh.js', spawnFns = [] } = {}) {
    const args = (Array.isArray(argv) ? argv : []).map(String);
    if (!isMutatingGhArgs(args)) return;
    // A test double in place of the spawn function reaches nothing: a suite
    // mocking child_process runs the same inside a marked worktree as outside.
    if (spawnFns.some(isTestDouble)) return;
    const runCwd = cwd || process.cwd();
    if (!isImplementerRun({ cwd: runCwd, env: env || process.env })) return;
    const command = ['gh', ...args].join(' ');
    recordGhRefusal({ cwd: runCwd, command, source });
    const err = new Error(refusalMessage(command));
    err.code = REFUSED_CODE;
    throw err;
}

/**
 * guardGhArgs for every `gh` invocation in a shell command string, for the
 * scripts that run gh as a command line through one executor.
 * @param {string} command - the command line about to run
 */
function guardGhCommand(command, opts = {}) {
    for (const argv of ghInvocationsInCommand(command)) guardGhArgs(argv, opts);
}

/** A Jest mock or spy: `jest.fn`, `jest.mock` automocks and `jest.spyOn` all carry the flag. */
const isTestDouble = (fn) => typeof fn === 'function' && fn._isMockFunction === true;

module.exports = {
    exec,
    isTransientError,
    execJson,
    getLatestRun,
    getRuns,
    getRun,
    getRelease,
    listReleases,
    getCurrentRepo,
    isAvailable,
    getTagTriggeredRun,
    // #4090 implementer guard
    IMPLEMENTER_MARKER,
    REFUSAL_LOG,
    REFUSED_CODE,
    isMutatingGhArgs,
    splitShell,
    ghInvocationsInCommand,
    mutatingGhCommands,
    worktreeGitDir,
    markImplementerRun,
    isImplementerRun,
    recordGhRefusal,
    readGhRefusals,
    consumeImplementerRun,
    refusalMessage,
    guardGhArgs,
    guardGhCommand,
    isTestDouble,
};
