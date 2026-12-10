// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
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
            // nosemgrep: child-process-exec-interpolated -- string-form wrapper: its callers here validate each value (validateRepo, validateTag, validateRunId, validateBranchName) and cleanup-artifacts.js passes GitHub-issued repo names and ids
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
// A test that puts a stub `gh` first on PATH writes this file beside it (#4231).
const GH_TEST_DOUBLE_MARKER = '.idpf-gh-test-double';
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

/**
 * Whether argv asks gh for help or its version, counting a flag only where gh
 * reads it as one (#4107). `VALUE_FLAGS` does not list subcommand value flags
 * (`--body`, `--status`, `--title`…), so a `-h`/`--help` right after any flag
 * without `=` is taken as that flag's value: `--body "-h"` posts the comment.
 * That over-refuses a help after a boolean flag (`--web -h`), the safe
 * direction for a guard. `-v`/`--version` live on the root command alone, so
 * they count only with no subcommand (`gh --version`).
 * @param {string[]} args
 * @returns {boolean}
 */
function isHelpRequest(args) {
    const help = args.some((a, i) => {
        if (!hasFlag([a], ['-h', '--help'])) return false;
        const prev = i > 0 ? args[i - 1] : null;
        return prev === null || !prev.startsWith('-') || prev.includes('=');
    });
    return help || (hasFlag(args, ['-v', '--version']) && positionals(args).length === 0);
}

/**
 * The values of every typed field (`-F`/`--field`, separate, `=`-attached,
 * `-Fkey=value` or `-F=key=value`), each with its `key=` removed. Raw fields (`-f`) are not
 * included: gh never reads a file for them.
 */
function typedFieldValues(args) {
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        let field = null;
        if (a === '-F' || a === '--field') field = args[++i];
        else if (a.startsWith('--field=')) field = a.slice(8);
        else if (/^-F./.test(a)) field = a.slice(a[2] === '=' ? 3 : 2); // -Fk=v and pflag's -F=k=v
        if (field == null) continue;
        const eq = field.indexOf('=');
        out.push(eq === -1 ? field : field.slice(eq + 1));
    }
    return out;
}

/**
 * Whether a GraphQL document holds a mutation operation (#4260): a `mutation`
 * keyword at the top level, outside every selection set, argument list and
 * string literal. A search term or argument that merely contains the word is
 * not one. A document it cannot read — an unterminated string, unbalanced
 * braces or parentheses — counts as a mutation, so the guard fails closed.
 * @param {string} text
 * @returns {boolean}
 */
function graphqlDocumentMutates(text) {
    const s = String(text);
    let depth = 0;
    let i = 0;
    while (i < s.length) {
        const c = s[i];
        if (c === '#') {
            while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
        } else if (s.startsWith('"""', i)) {
            i += 3;
            while (i < s.length && !s.startsWith('"""', i)) i += s.startsWith('\\"""', i) ? 4 : 1;
            if (i >= s.length) return true;
            i += 3;
        } else if (c === '"') {
            i++;
            while (i < s.length && s[i] !== '"') {
                if (s[i] === '\n' || s[i] === '\r') return true;
                i += s[i] === '\\' ? 2 : 1;
            }
            if (i >= s.length) return true;
            i++;
        } else if (c === '{' || c === '(' || c === '[') {
            depth++;
            i++;
        } else if (c === '}' || c === ')' || c === ']') {
            if (--depth < 0) return true;
            i++;
        } else if (/[_A-Za-z]/.test(c)) {
            const start = i;
            while (i < s.length && /[_0-9A-Za-z]/.test(s[i])) i++;
            if (depth === 0 && s.slice(start, i) === 'mutation') return true;
        } else {
            i++;
        }
    }
    return depth !== 0;
}

/**
 * The indexes and values of every `query` field (`-f`/`-F`/`--field`/`--raw-field`,
 * separate, `=`-attached, `-fquery=…` or `-f=query=…`): the GraphQL document
 * a `gh api graphql` call sends.
 */
function graphqlQueryFields(args) {
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        let field = null;
        let at = i;
        if (['-f', '-F', '--field', '--raw-field'].includes(a)) { at = i + 1; field = args[at]; }
        else if (a.startsWith('--field=')) field = a.slice(8);
        else if (a.startsWith('--raw-field=')) field = a.slice(12);
        else if (/^-[fF]./.test(a)) field = a.slice(a[2] === '=' ? 3 : 2);
        if (field != null && field.startsWith('query=')) out.push({ index: at, value: field.slice(6) });
        if (at !== i) i = at;
    }
    return out;
}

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
    if (endpoint === 'graphql') {
        // A query read from a file or stdin (`-F query=@q.graphql`, `-F query=@-`)
        // or sent as an --input body is not in argv: its kind is unknown, so fail closed.
        if (hasFlag(args, ['--input']) || typedFieldValues(args).some((v) => v.startsWith('@'))) return true;
        // The query document is judged by its operation type, so a search term
        // holding the word "mutation" stays read-only (#4260); any other
        // argument still counts the word anywhere, failing closed.
        const queries = graphqlQueryFields(args);
        if (queries.some((q) => graphqlDocumentMutates(q.value))) return true;
        const queryIndexes = new Set(queries.map((q) => q.index));
        return args.some((a, i) => !queryIndexes.has(i) && /\bmutation\b/.test(a));
    }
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
    if (isHelpRequest(args)) return false;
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
    // The index after the quoted text that opens at `q` (a `'` or `"`); in double
    // quotes a `\` escapes the next character. A `$( … )` inside double quotes is
    // a fresh quoting context in bash, so its quotes never end the span: it is
    // skipped whole (#4290, #4308).
    const skipQuoted = (q) => {
        let j = q + 1;
        while (j < s.length && s[j] !== s[q]) {
            if (s[q] !== '"') j++;
            else if (s[j] === '\\') j += 2;
            else if (s[j] === '$' && s[j + 1] === '(') {
                const end = closeParen(j + 2);
                j = end === -1 ? s.length : end;
            } else j++;
        }
        return Math.min(j + 1, s.length);
    };
    // The index of the backtick closing the backtick substitution whose body
    // starts at `from`, or `s.length` when it is unterminated: a backslash-escaped
    // character (`` \` ``) never ends the body (#4306, #4321).
    const closeBacktick = (from) => {
        let j = from;
        while (j < s.length && s[j] !== '`') j += s[j] === '\\' ? 2 : 1;
        return Math.min(j, s.length);
    };
    // The index after the `)` that closes an open `(` whose body starts at `from`,
    // or -1 when none does. A quoted paren is skipped; a backslash-escaped
    // character (`\'`, `\"`, `\)`) is literal, never a quote or paren. A backtick
    // substitution is skipped whole, to its next unescaped backtick, and a `#`
    // starting a word comments out the rest of its line (#4290, #4308, #4321).
    const closeParen = (from) => {
        let depth = 1;
        let j = from;
        while (j < s.length) {
            if (s[j] === '\\') { j += 2; continue; }
            if (s[j] === "'" || s[j] === '"') { j = skipQuoted(j); continue; }
            if (s[j] === '`') { j = closeBacktick(j + 1) + 1; continue; }
            if (s[j] === '#' && (j === from || /[\s;&|()]/.test(s[j - 1]))) {
                const nl = s.indexOf('\n', j);
                j = nl === -1 ? s.length : nl;
                continue;
            }
            if (s[j] === '(') depth++;
            else if (s[j] === ')' && --depth === 0) return j + 1;
            j++;
        }
        return -1;
    };
    const takeSubstitution = (i) => {
        // s[i] is '$' and s[i+1] '(' — returns the index after the matching ')'.
        // An unterminated `$(` has no `)` to drop, so its body runs to the end (#4330).
        const end = closeParen(i + 2);
        nested.push(s.slice(i + 2, end === -1 ? s.length : end - 1));
        return end === -1 ? s.length : end;
    };
    // The body is pushed as bash runs it (#4321): inside backticks a backslash
    // before `` ` ``, `$` or `\` is removed, so a nested escaped pair is a
    // substitution of its own; any other backslash stays.
    const takeBacktick = (i) => {
        const j = closeBacktick(i + 1);
        nested.push(s.slice(i + 1, j).replace(/\\([`$\\])/g, '$1'));
        return j + 1;
    };
    // The index of the `)` matching the second `(` of `((` at `i`, when that `)` is
    // directly followed by `)` — bash's test for arithmetic — or -1 otherwise.
    // Otherwise (`((gh …) )`, `((gh …); (true))`) bash runs nested subshells.
    // Quoted text and escapes are read as closeParen reads them (#4290).
    const arithmeticClose = (i) => {
        const j = closeParen(i + 2);
        return j !== -1 && s[j] === ')' ? j : -1;
    };
    // Bash still runs a `$(…)` or backtick substitution inside arithmetic, so each
    // is pushed to `nested` for the caller to parse; a nested `$(( … ))` stays arithmetic.
    const scanArithmetic = (from, to) => {
        for (let k = from; k < to;) {
            if (s[k] === '$' && s[k + 1] === '(') k = takeDollarParen(k).end;
            else if (s[k] === '`') k = takeBacktick(k);
            else k++;
        }
    };
    // `$(( … ))` is arithmetic expansion, as bash reads it (#4276, #4293): returns
    // its text as `arithmetic`. Any other `$(…)` is a command substitution.
    const takeDollarParen = (i) => {
        if (s[i + 2] === '(') {
            const j = arithmeticClose(i + 1);
            if (j !== -1) {
                scanArithmetic(i + 3, j - 1);
                return { end: j + 1, arithmetic: s.slice(i, j + 1) };
            }
        }
        return { end: takeSubstitution(i), arithmetic: null };
    };
    // A heredoc body is data, never a command: `<<WORD` / `<<-WORD` (quoted or
    // not) is recorded here, and its body is skipped at the line's newline.
    const heredocs = [];
    const takeHeredocOperator = (i) => {
        let j = i + 2;
        const strip = s[j] === '-';
        if (strip) j++;
        while (s[j] === ' ' || s[j] === '\t') j++;
        // Quote removal on the delimiter word, as bash does it (#4155, #4228):
        // `<<\EOF`, `<<E"OF"` and `<<'E'OF` all end at `EOF`. A quoted empty word
        // (`<<''`, `<<""`) still opens a heredoc: bash ends it at the first empty line (#4227).
        let delim = '';
        let quoted = false;
        while (j < s.length && !/[\s;&|()<>]/.test(s[j])) {
            if (s[j] === "'") {
                quoted = true;
                const end = s.indexOf("'", j + 1);
                const k = end === -1 ? s.length : end;
                delim += s.slice(j + 1, k);
                j = k + 1;
            } else if (s[j] === '"') {
                // In double quotes `\` escapes only `$`, `` ` ``, `"` and `\`; backslash-newline is dropped.
                quoted = true;
                j++;
                while (j < s.length && s[j] !== '"') {
                    if (s[j] === '\\' && s[j + 1] === '\n') { j += 2; continue; }
                    if (s[j] === '\\' && /[$`"\\]/.test(s[j + 1] || '')) j++;
                    delim += s[j++];
                }
                j++;
            } else if (s[j] === '\\' && j + 1 < s.length) {
                // Backslash-newline is a line continuation: it contributes nothing.
                quoted = true;
                if (s[j + 1] !== '\n') delim += s[j + 1];
                j += 2;
            } else {
                delim += s[j++];
            }
        }
        if (delim || quoted) heredocs.push({ delim, strip });
        return j;
    };
    const skipHeredocBodies = (i) => {
        for (const { delim, strip } of heredocs.splice(0)) {
            while (i < s.length) {
                const nl = s.indexOf('\n', i);
                const end = nl === -1 ? s.length : nl;
                // A CRLF line still matches its delimiter, as in block-cd.js.
                const line = s.slice(i, end).replace(/\r$/, '');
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
                if (s[i] === '$' && s[i + 1] === '(') {
                    const { end, arithmetic } = takeDollarParen(i);
                    if (arithmetic !== null) word += arithmetic;
                    i = end;
                    continue;
                }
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
        if (c === '$' && s[i + 1] === '(') {
            // A `$(( … ))` arithmetic expansion stays part of its word; a substitution ends it.
            const { end, arithmetic } = takeDollarParen(i);
            if (arithmetic !== null) word = (word || '') + arithmetic;
            else endWord();
            i = end;
            continue;
        }
        if (c === '`') { endWord(); i = takeBacktick(i); continue; }
        // A bare `(( … ))` arithmetic command is one word, as bash reads it (#4249):
        // its `<<` is a shift, never a heredoc. `$(( … ))` goes through takeDollarParen.
        // When arithmeticClose finds no arithmetic, bash runs nested subshells, so the
        // form falls through to the `(` operator and its gh counts.
        if (word === null && s.startsWith('((', i)) {
            const j = arithmeticClose(i);
            if (j !== -1) {
                scanArithmetic(i + 2, j - 1);
                word = s.slice(i, j + 1);
                i = j + 1;
                continue;
            }
        }
        // A `<<<` here-string is one operator: never let its last two `<` read as a heredoc (#4249).
        if (s.startsWith('<<<', i)) { word = (word || '') + '<<<'; i += 3; continue; }
        if (s.startsWith('<<', i)) { endWord(); i = takeHeredocOperator(i); continue; }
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
            // Read it directly rather than check first (#4363): ENOENT moves up a level,
            // EISDIR is the main working tree, and any other error ends in null below.
            let text = null;
            try {
                text = fsMod.readFileSync(dotGit, 'utf8');
            } catch (e) {
                if (e && e.code === 'EISDIR') return null;
                if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) throw e;
            }
            if (text !== null) {
                const m = /^gitdir:\s*(.+)$/m.exec(text);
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
        // Exclusive create (#4363): an existing marker is left as it is.
        fsMod.writeFileSync(marker, `${new Date().toISOString()}\n`, { flag: 'wx' });
        return gitDir;
    } catch (e) {
        return e && e.code === 'EEXIST' ? gitDir : null;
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
 * its refusals and remove the mark. The Merge-Back Review Gate calls this
 * before its own suite runs, so the gate, a Tier 1 re-run and any later parent
 * script in the worktree are not the implementer's. The refusal log stays
 * (#4110): a Tier 1 re-run before the merge comment posts — after a halt, a
 * crash or a resume — reports the same refusals, and the gate clears the log
 * (clearGhRefusals) only once the comment naming them has posted. A fix-cycle
 * implementer's first Bash call re-marks the worktree (the hook), so the
 * hook→script path stays refused while it works. Never throws.
 * @returns {Array<{at: string|null, source: string|null, command: string}>}
 */
function consumeImplementerRun(worktreePath, fsMod = require('fs')) {
    const refusals = readGhRefusals(worktreePath, fsMod);
    const gitDir = worktreeGitDir(worktreePath, fsMod);
    if (gitDir) {
        try { fsMod.rmSync(require('path').join(gitDir, IMPLEMENTER_MARKER), { force: true }); } catch (_) { /* best effort */ }
    }
    return refusals;
}

/**
 * Remove the refusal log of the linked worktree at `worktreePath` (#4110): the
 * gate calls this once the merge comment reporting the refusals has posted, so
 * they are never reported twice. Returns whether no log remains. Never throws.
 */
function clearGhRefusals(worktreePath, fsMod = require('fs')) {
    const gitDir = worktreeGitDir(worktreePath, fsMod);
    if (!gitDir) return true;
    try {
        fsMod.rmSync(require('path').join(gitDir, REFUSAL_LOG), { force: true });
        return true;
    } catch (_) {
        return false;
    }
}

function refusalMessage(command) {
    return `Refused: \`${command}\` mutates GitHub inside an idpf-implementer run (#4090). `
        + 'The parent owns board and issue state; mock gh in tests. The attempt is recorded for the Merge-Back Review Gate.';
}

/**
 * The argv the classifier sees for a gh call whose GraphQL request travels as
 * an `--input` body (#4109, #4260). isMutatingGhArgs sees only argv and fails
 * closed on `--input`, since the body is not in it. Here the body is read —
 * from `input` (the stdin string) for `--input -`, from the file for
 * `--input <path>` or `--input=<path>`, resolved against `cwd` — and a JSON
 * body with a string `query` becomes the equivalent `-f query=<text>`, which
 * the classifier judges by the query itself. Any other body (no stdin string,
 * an unreadable file, non-JSON, no string query) keeps `--input` and stays
 * refused, so the guard still fails closed.
 * @param {string[]} argv - arguments after `gh`
 * @param {{ input?: string, cwd?: string, fsMod?: object }} [opts]
 * @returns {string[]}
 */
function inputBodyGuardArgv(argv, { input, cwd = process.cwd(), fsMod = require('fs') } = {}) {
    const args = (Array.isArray(argv) ? argv : []).map(String);
    const i = args.findIndex((a) => a === '--input' || a.startsWith('--input='));
    if (i === -1) return args;
    const inline = args[i].startsWith('--input=');
    const source = inline ? args[i].slice(8) : args[i + 1];
    let body;
    if (source === '-') {
        if (typeof input !== 'string') return args;
        body = input;
    } else {
        if (!source) return args;
        try { body = fsMod.readFileSync(require('path').resolve(cwd, source), 'utf8'); } catch (_) { return args; }
    }
    let query;
    try { query = JSON.parse(body).query; } catch (_) { return args; }
    if (typeof query !== 'string') return args;
    return [...args.slice(0, i), '-f', `query=${query}`, ...args.slice(i + (inline ? 1 : 2))];
}

/**
 * Refuse a mutating `gh` argument vector inside an implementer run: records
 * the refusal and throws `code: IMPLEMENTER_GH_REFUSED`. Anything else passes.
 * A GraphQL `--input` body is classified by its query (inputBodyGuardArgv):
 * pass `input`, the stdin string, for `--input -`.
 * @param {string[]} argv - arguments after `gh`
 */
function guardGhArgs(argv, { cwd, env, input, source = 'gh.js', spawnFns = [] } = {}) {
    const args = inputBodyGuardArgv(argv, { input, cwd: cwd || process.cwd() });
    if (!isMutatingGhArgs(args)) return;
    // A test double in place of the spawn function reaches nothing: a suite
    // mocking child_process runs the same inside a marked worktree as outside.
    if (spawnFns.some(isTestDouble)) return;
    const runCwd = cwd || process.cwd();
    if (!isImplementerRun({ cwd: runCwd, env: env || process.env })) return;
    // A stub `gh` first on PATH that a test marked reaches nothing either (#4231).
    if (isPathStubGh({ env: env || process.env, cwd: runCwd, shell: spawnsThroughShell(spawnFns) })) return;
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

/**
 * A Jest mock or spy: `jest.fn`, `jest.mock` automocks and `jest.spyOn` all
 * carry the flag. A lib/exec.js wrapper is looked through to the
 * child_process function it spawns with (`spawnTarget`), so a suite that
 * mocks child_process under the wrapper is a test double too (#4129).
 */
const isTestDouble = (fn) => typeof fn === 'function' && (fn._isMockFunction === true
    || (typeof fn.spawnTarget === 'function' && isTestDouble(fn.spawnTarget())));

/**
 * Whether every spawn function runs its command through a shell: each one is,
 * or wraps (`spawnTarget`), child_process `exec` or `execSync`. Unknown or
 * shell-less spawns answer false, so the caller checks both resolutions.
 */
function spawnsThroughShell(spawnFns) {
    const cp = require('child_process');
    const target = (fn) => (typeof fn === 'function' && typeof fn.spawnTarget === 'function' ? target(fn.spawnTarget()) : fn);
    return Array.isArray(spawnFns) && spawnFns.length > 0
        && spawnFns.every((fn) => { const t = target(fn); return t === cp.exec || t === cp.execSync; });
}

/**
 * Walk one resolution's search list (#4231): 'stub' when the gh it runs is in
 * a marked directory, 'real' when it may be in an unmarked one, 'none' when
 * nothing there can run. A directory vouches only through `observed` names, the
 * ones gh.test.js pins against a real spawn; an `uncertain` position (the
 * Windows cwd) and the `possible`-only names can refuse but never vouch.
 * Vouching needs an entry the spawn would run: a regular file, executable on
 * POSIX (a `gh` directory or a file without an exec bit is skipped by the
 * spawn). Refusing stays on existence, so an unmarked entry of any kind refuses.
 */
function walkGhResolution(searchDirs, { observed, possible }, pathMod, fsMod, win) {
    const exists = (dir, names) => names.some((n) => fsMod.existsSync(pathMod.join(dir, n)));
    const runnable = (dir, names) => names.some((n) => {
        const p = pathMod.join(dir, n);
        try {
            if (!fsMod.statSync(p).isFile()) return false;
            if (!win) fsMod.accessSync(p, require('fs').constants.X_OK);
            return true;
        } catch (_) {
            return false;
        }
    });
    for (const { dir, uncertain } of searchDirs) {
        const marked = fsMod.existsSync(pathMod.join(dir, GH_TEST_DOUBLE_MARKER));
        const runsObserved = runnable(dir, observed);
        const mayRun = exists(dir, observed) || exists(dir, possible);
        if (uncertain || !runsObserved) {
            if (mayRun && !marked) return 'real';
            continue;
        }
        return marked ? 'stub' : 'real';
    }
    return 'none';
}

/**
 * Whether the `gh` a spawn would run is a test's stub (#4231). A suite that
 * puts a stub gh first on PATH spawns for real, so isTestDouble cannot see it;
 * the stub's directory names it with GH_TEST_DOUBLE_MARKER. It stands down
 * only under a test runner (JEST_WORKER_ID or NODE_TEST_CONTEXT in `env`), so
 * a marked directory alone never opens the guard outside a test run.
 *
 * The directory is found the way the spawn finds it, as observed on a real
 * spawn by gh.test.js (Windows, Node 24):
 * - a shell-less spawn (execFileSync) runs gh.exe, skipping gh.cmd and an
 *   extensionless gh; gh.com is unobserved, so it can refuse but never vouch;
 * - a shell spawn (cmd.exe) runs gh.cmd ahead of a gh.exe later on PATH; the
 *   other PATHEXT names are unobserved, and likewise only refuse;
 * - both resolve a quoted PATH entry unquoted;
 * - both search the cwd before PATH only when NoDefaultCurrentDirectoryInExePath
 *   is unset, so a gh in the cwd refuses when unmarked and never vouches.
 * On POSIX the first PATH directory holding `gh` runs it, and an empty entry
 * is the cwd at that place. Unless every spawn function is shown to use a
 * shell (`shell: true`), both Windows resolutions must land on a marked
 * directory or on nothing. Never throws.
 */
function isPathStubGh({ env = process.env, platform = process.platform, cwd = process.cwd(), shell = false, fsMod = require('fs') } = {}) {
    if (!env || !(env.JEST_WORKER_ID || env.NODE_TEST_CONTEXT)) return false;
    const win = platform === 'win32';
    // Paths are split and joined for the host fs; the platform sets only the search order and names.
    const pathMod = require('path');
    const pathValue = env.PATH !== undefined ? env.PATH
        : Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1];
    if (!pathValue) return false;
    const entries = String(pathValue).split(pathMod.delimiter)
        .map((entry) => (win ? entry.replace(/^"(.*)"$/, '$1') : entry));
    const searchDirs = win
        ? [{ dir: cwd, uncertain: true }, ...entries.filter(Boolean).map((dir) => ({ dir }))]
        : entries.map((entry) => ({ dir: entry || cwd }));
    const pathext = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((ext) => `gh${ext.toLowerCase()}`);
    const resolutions = win
        ? [{ observed: pathext.filter((n) => n === 'gh.cmd' || n === 'gh.exe'), possible: pathext }]
            .concat(shell ? [] : [{ observed: ['gh.exe'], possible: ['gh.com'] }])
        : [{ observed: ['gh'], possible: [] }];
    try {
        const results = resolutions.map((r) => walkGhResolution(searchDirs, r, pathMod, fsMod, win));
        return results.includes('stub') && results.every((r) => r !== 'real');
    } catch (_) {
        return false;
    }
}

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
    graphqlDocumentMutates,
    splitShell,
    ghInvocationsInCommand,
    mutatingGhCommands,
    worktreeGitDir,
    markImplementerRun,
    isImplementerRun,
    recordGhRefusal,
    readGhRefusals,
    consumeImplementerRun,
    clearGhRefusals,
    refusalMessage,
    inputBodyGuardArgv,
    guardGhArgs,
    guardGhCommand,
    isTestDouble,
    GH_TEST_DOUBLE_MARKER,
    isPathStubGh,
    spawnsThroughShell,
};
