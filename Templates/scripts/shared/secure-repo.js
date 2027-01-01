#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description Security audit of one GitHub repository (#4645, epic #4642). The
 * audit is read-only: it reads the settings each check of .claude/metadata/secure-repo-checks.json
 * names with `gh api`, evaluates the check's finding condition and prints one JSON
 * envelope in registry order: every check is `pass`, `finding`, `unverifiable`
 * (with its reason) or `not-applicable`. A setting that cannot be read is never a
 * pass, and neither is a workflow that the three workflow checks below do not
 * recognize as safe. The envelope's `report` (#4646) is the
 * text shown to the user: findings by severity with their remediation, the count
 * per status, the workflow counts, then the unverifiable checks. A secret,
 * deploy key or webhook appears by name or id only. The
 * envelope's `offers` (#4647) lists the automated remedies; `--remedy` makes
 * the one registered call of one of them, reads the check again and reports
 * `fixed` or `failed`, without retrying.
 * Usage: secure-repo.js [<owner/name>] [[--report-only] [--no-save] | --threats |
 * --remedy <check-id> [--item <name-or-id>]], where digits name an id and never the title or login
 * of an item that has one; `--report-only` gives an empty offer list and
 * `manual` lists the findings only a person can fix. `--summary --offered <n>
 * --manual <n> --fixed <n> --failed <n>` prints the closing counts and reads
 * nothing.
 *
 * Workflow shapes (#4692): .claude/metadata/secure-repo-workflow-shapes.json
 * holds, for each of the three checks that judge what a workflow runs or checks
 * out, the closed lists of recognized-safe and recognized-unsafe shapes. It is
 * checked against its schema when it is read, and while it is missing,
 * unreadable or fails that schema those checks are `unverifiable`. A step is
 * matched against a list with `safeStepOf` and `unsafeStepOf`, an expression
 * with `safeContextOf` and `unsafeExpressionOf` (#4701).
 *
 * Checkout check (#4693): `workflow-pull-request-target-checkout` is judged from
 * those shapes. A workflow without the `pull_request_target` trigger passes; a
 * recognized-unsafe step in any job is a finding; one whose jobs are all made of
 * recognized-safe steps passes; any other is unverifiable. No `run:` script is
 * read.
 *
 * Follow-up check (#4690): `workflow-run-checkout` judges the workflows with
 * the `workflow_run` trigger, which run with this repository's token and secrets
 * after another workflow. A step that checks out the head of the triggering run
 * is a finding; one whose jobs are all made of recognized-safe steps passes; any
 * other is unverifiable, one that downloads an artifact among them. A workflow
 * without the trigger passes. No `run:` script is read and no route is named.
 *
 * Injection check (#4694): `workflow-script-injection` is judged from the
 * expressions in script text: every `run:` script, and the `script` input of
 * `actions/github-script`. One that itself inserts a recognized-unsafe context,
 * in any letter case, is a finding. A workflow with no finding is unverifiable
 * when another expression there is not one listed context, a script names
 * `GITHUB_EVENT_PATH`, or a `with` value hands a recognized-unsafe context,
 * itself or through `env`, to an action or a called workflow; else it passes.
 * Outputs, `secrets`, the event object and `env` passed by other than a `with`
 * value are not followed.
 *
 * Route names (#4655, #4697): the reason of a workflow the checkout or the
 * injection check does not judge also names the first place it hands a value on
 * to something not read: a step or job output it inserts, the event file, a
 * called workflow or an action.
 * No value is followed to or from that place, and a route name decides no
 * status.
 *
 * Workflows not judged (#4695): each of those three checks lists in `notJudged`
 * every workflow it did not judge, with its file, one reason and the place the
 * reason applies to: a step, by its job and its `id`, else its `name`, else its
 * position in the job; a job; or the file alone. The report and the document
 * print them.
 *
 * Workflow counts (#4696): each of those three checks also counts, in
 * `workflowCounts`, the workflow files it recognized as safe and those it did not
 * judge, one that could not be read among the latter. Every file read is counted
 * once per check, as one of the two or as a finding; without a usable shapes
 * file none is judged. The report prints both counts.
 *
 * Threat checks (#4650): an audit also reads the project's
 * `Construction/Security-Reviews/threat-checks.json`, checked against
 * .claude/metadata/secure-repo-threat-checks-schema.json, and evaluates its
 * checks after the registry's; of a source that can hold a secret only a
 * repository's own list is read, and only the fields of SECRET_SOURCE_FIELDS
 * can be compared. An id that lacks the `threat-` prefix or is a
 * shipped check's is refused and named in `threats`, beside the file's
 * advisories. A file that cannot be read or fails its schema is named in
 * `threats.error` and treated as absent. A threat check whose `sourceUrl` a
 * registry check lists in `coversSources` is not evaluated and is named as
 * superseded. The report and the findings document both say what `threats`
 * holds. The audit never writes the file; `--remove-threat <id>` deletes
 * one superseded entry, and no other, when the user answers Remove.
 *
 * Threat update (#4651): the session searches, the script keeps the limit and
 * the record. `[<owner/name>] --threats` refuses as an audit does, then answers
 * `search: false` within 24 hours of the file's `lastUpdate`, or over a file it
 * cannot use, and otherwise lists the registry's `threatSources`, each `since`
 * its `lastRead` date, one with none marked `neverRead`, and `apiSources`, the
 * endpoints a candidate check may read. `--record-threats [--answered <source-id>]...
 * [--accepted]` adds the checks and advisories `--accepted` reads from standard input, advances
 * `lastUpdate`, sets the `lastRead` of each source that answered to the day
 * before in UTC, and names the others in `failed`; with none answered it writes
 * nothing.
 *
 * Candidates (#4652): `--check-candidates` reads the session's candidates from
 * standard input and answers those that may be offered to the user and those
 * refused, each with its reason; it writes nothing. A candidate is refused whose
 * remediation is not `manual`, whose `apiSource` is not, whole, an entry of the
 * registry's `getAllowlist`, that lacks a `sourceUrl`, `added` date or `threat`,
 * or that an audit would not evaluate. One that names no `apiSource`, `condition`
 * or `remediation` is an advisory: it needs `lookAt` too, and is refused when
 * the file already holds its `threat` under its `sourceUrl`. For an offered advisory
 * whose `sourceUrl` the file holds under other statements, `heldAtAddress` lists them
 * by address (#4667). `--record-threats` checks what it is given the same
 * way, and writes nothing when one is refused.
 *
 * Findings document (#4648): an audit keeps what the document is rendered from in
 * a run record, `.tmp-secure-repo-<hex>.json` under the directory the command
 * runs in, and names it in `record` (`saveError` when it cannot). `--save
 * <record> [--outcome <fixed|failed>:<check-id>[:<item>]]...` writes
 * `Construction/Security-Reviews/YYYY-MM-DD-<owner>-<repo>.md` there, owner and
 * repository in lowercase, and removes the record; a file of that name that is
 * not of this target is not replaced, and a save is refused while another writes
 * the files of that name (#4662). An offer with no outcome is `skipped`, an
 * automated finding with no offer `not offered`, any other finding `manual`.
 * Nothing is staged or committed. `--no-save` keeps no record, so nothing is
 * written. `--remotes` reads `git remote -v` from standard input. When the
 * repository gh reads for the directory, or one a remote can push to, is public
 * or its visibility cannot be read, or no remote is listed for a directory that has a repository,
 * `--save` writes nothing and answers `saved: false` with the statement in
 * `confirm`; `--accept-public` writes it, `--discard <record>` drops the
 * record.
 *
 * Saved envelope and comparison (#4649): `--save` also writes
 * `YYYY-MM-DD-<owner>-<repo>.json` beside the document, checked against
 * .claude/metadata/secure-repo-envelope-schema.json: the target, the date, every
 * check with its status and, for a finding, its first-seen date and remedy
 * outcome, which stay while a later run finds the check unverifiable or leaves
 * it out (#4664). An audit, with `--no-save` too, compares with the latest such file of
 * the target, one of the same day included, and classes every check as `new`,
 * `resolved`, `persisting`, `newly unverifiable`, `not previously checked` or
 * `unchanged`. The report and the document open with the counts, or `First
 * review of this target`. A file that cannot be read or fails its schema is
 * named there and treated as absent. A persisting finding and its offer carry
 * the first-seen date and the previous outcome.
 *
 * With no target the target is
 * `.gh-pmu.json` `repositories[0]` of the current directory. A run is refused,
 * with its cause and fix and before any check (#4644), for a target that is not
 * `<owner/name>`, a gh that is missing or unauthenticated, or a target that
 * cannot be read or on which the account lacks admin. Node built-ins and the gh
 * CLI only.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REGISTRY_PATH = path.join(__dirname, '..', '..', 'metadata', 'secure-repo-checks.json');
const THREAT_SCHEMA_PATH = path.join(__dirname, '..', '..', 'metadata', 'secure-repo-threat-checks-schema.json');
const ENVELOPE_SCHEMA_PATH = path.join(__dirname, '..', '..', 'metadata', 'secure-repo-envelope-schema.json');
const SHAPES_PATH = path.join(__dirname, '..', '..', 'metadata', 'secure-repo-workflow-shapes.json');
const SHAPES_SCHEMA_PATH = path.join(__dirname, '..', '..', 'metadata', 'secure-repo-workflow-shapes-schema.json');
// The checks whose recognized shapes that file holds (#4692).
const SHAPED_CHECKS = new Set(['workflow-pull-request-target-checkout', 'workflow-run-checkout', 'workflow-script-injection']);
// A check of the project's threat-checks file (#4650); no shipped id starts so.
const THREAT_PREFIX = 'threat-';
// The `list` of a source that may or may not answer a list, read to its last page.
const ANY_LIST = Symbol('any list');
const GH_TIMEOUT_MS = 60000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024; // a recursive tree listing is large
const DAY_MS = 86400000;
const INVITATION_MAX_AGE_DAYS = 7;
const TOKEN_MAX_AGE_DAYS = 365;
const WORKFLOWS_SOURCE = 'repos/{owner}/{repo}/contents/.github/workflows';
const TREE_SOURCE = 'repos/{owner}/{repo}/git/trees/{default_branch}?recursive=1';
// Checks of organization-owned repositories only, besides those that read orgs/{org}.
const ORGANIZATION_ONLY_CHECKS = new Set(['outside-collaborator-write-access']);
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const DIRECTORY_LIMIT = 1000; // the contents API lists no more of a directory, and does not paginate

// Sources that answer with a paginated list, by path: the value names the array
// inside each page, null when a page is the array itself.
const LIST_SOURCES = {
    'repos/{owner}/{repo}/actions/runners': 'runners',
    'repos/{owner}/{repo}/actions/secrets': 'secrets',
    'repos/{owner}/{repo}/activity': null,
    'repos/{owner}/{repo}/collaborators': null,
    'repos/{owner}/{repo}/dependabot/alerts': null,
    'repos/{owner}/{repo}/hooks': null,
    'repos/{owner}/{repo}/invitations': null,
    'repos/{owner}/{repo}/keys': null,
    'repos/{owner}/{repo}/rulesets': null,
    'repos/{owner}/{repo}/secret-scanning/alerts': null
};

// The implementer gh guard (#4090), where gh.js is deployed; it ships only with
// the GitHub workflow enabled.
function guardGhArgs(args, opts) {
    let guard;
    try { guard = require('./lib/gh.js').guardGhArgs; } catch (err) { if (err && err.code === 'MODULE_NOT_FOUND') return; throw err; }
    guard(args, opts);
}

// --- Workflow YAML ---

const YAML_ITEM = /^-(\s|$)/;
// A plain key starts with no indicator and holds no comment (`#` after a space).
const YAML_KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'[\]{}#&*!|>%@`,](?:(?!\s#)[^])*?)\s*:(?:\s+|$)/;
// A `'` another follows is half of an escape, not the end of the scalar.
const YAML_QUOTED = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'(?!'))/;
// What no plain scalar starts with: a reserved indicator, or a tag, which this
// parser does not read.
const YAML_RESERVED = /^(?:[!|>@`%,\]}#]|[-?:](?=\s|$))/;

// The one-character escapes of a double-quoted YAML scalar.
const YAML_ESCAPES = {
    0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
    ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029'
};
const YAML_ESCAPE = /\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[^])/g;

const unescapeYaml = (text) => text.replace(YAML_ESCAPE, (_, escape) => {
    if (escape.length > 1) return String.fromCodePoint(parseInt(escape.slice(1), 16));
    if (Object.hasOwn(YAML_ESCAPES, escape)) return YAML_ESCAPES[escape];
    throw new Error(`unsupported YAML: escape \\${escape}`);
});

const unquote = (text) => {
    if (text.startsWith('"')) return unescapeYaml(text.slice(1, -1));
    if (text.startsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
    return text;
};

/**
 * Drop a trailing comment: a `#` at the start or after a space, outside quotes.
 * A quote opens a quoted scalar only where a scalar starts: at the start of the
 * text or, in a flow collection, after `[`, `{`, `,`, a `: ` or the `:` behind a
 * quoted key. Anywhere else it is a character of a plain scalar.
 *
 * `quoted` says whether the text that is left ends with a closed quoted scalar:
 * a plain scalar can end in a quote character too.
 */
function scanComment(line) {
    const flow = /^\s*[[{]/.test(line);
    let quote = null;
    let opens = true; // a scalar may start at the next character that is not a space
    let quoted = false; // the last such character closed a quoted scalar
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) {
            // `\x` in a double-quoted scalar and `''` in a single-quoted one are escapes,
            // whose second character closes nothing.
            if (quote === '"' ? c === '\\' : c === '\'' && line[i + 1] === '\'') i++;
            else if (c === quote) { quote = null; quoted = true; }
        } else if ((c === '"' || c === "'") && opens) {
            quote = c;
            opens = false;
        } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
            return { text: line.slice(0, i).trimEnd(), quoted };
        } else if (!/\s/.test(c)) {
            opens = flow && (/[[{,]/.test(c) || (c === ':' && (quoted || /\s/.test(line[i + 1] || ''))));
            quoted = false;
        }
    }
    return { text: line.trimEnd(), quoted };
}

const stripComment = (line) => scanComment(line).text;

/** Drop the comment of a plain scalar's line, where a quote quotes nothing. */
const stripPlainComment = (line) => line.replace(/(?:^|\s)#[^]*$/, '').trimEnd();

const isBlank = (line) => line.trim() === '' || line.trim().startsWith('#');

/**
 * A quoted scalar's next line folded onto it: a blank line is a line break, a
 * double-quoted line ending in a backslash joins with no space, and any other
 * line break is a space.
 */
function foldQuoted(text, line) {
    if (line === '') return `${text}\n`;
    const backslashes = text.length - text.replace(/\\+$/, '').length;
    if (text.startsWith('"') && backslashes % 2 === 1) return text.slice(0, -1) + line;
    return text.endsWith('\n') ? text + line : `${text} ${line}`;
}

const INCOMPLETE = Symbol('incomplete');

/** A flow collection or quoted scalar; INCOMPLETE when it continues on the next line. */
function parseFlow(text) {
    let i = 0;
    const space = () => { while (/\s/.test(text[i] || '')) i++; };
    const value = () => {
        space();
        const open = text[i];
        if (open === undefined) throw INCOMPLETE;
        if (open === '"' || open === "'") {
            const quoted = YAML_QUOTED.exec(text.slice(i));
            if (!quoted) throw INCOMPLETE;
            i += quoted[0].length;
            return unquote(quoted[0]);
        }
        if (open !== '[' && open !== '{') {
            const plain = /^(?:(?!:\s)[^,[\]{}])*/.exec(text.slice(i))[0];
            i += plain.length;
            const scalar = plain.trim();
            if (/^[&*]/.test(scalar)) throw new Error('unsupported YAML: anchor or alias');
            if (YAML_RESERVED.test(scalar)) throw new Error('unsupported YAML: a value that starts with a reserved character');
            return scalar;
        }
        const close = open === '[' ? ']' : '}';
        const out = open === '[' ? [] : {};
        i++;
        for (;;) {
            space();
            if (text[i] === close) { i++; return out; }
            if (i >= text.length) throw INCOMPLETE;
            if (text[i] === ',') throw new Error('unsupported YAML: an empty flow entry');
            const item = value();
            space();
            if (open === '{' && item === '<<') throw new Error('unsupported YAML: merge key');
            if (open === '{' && Object.hasOwn(out, item)) throw new Error('unsupported YAML: duplicate key');
            if (open === '{' && item === '__proto__') throw new Error('unsupported YAML: a `__proto__` key');
            if (open === '[') out.push(item);
            else if (text[i] === ':') { i++; out[item] = value(); space(); } else out[item] = null;
            if (text[i] === ',') i++;
            else if (i >= text.length) throw INCOMPLETE;
            else if (text[i] !== close) throw new Error('unsupported YAML: malformed flow collection');
        }
    };
    try {
        const parsed = value();
        return { parsed, rest: text.slice(i) };
    } catch (err) {
        if (err === INCOMPLETE) return INCOMPLETE;
        throw err;
    }
}

/**
 * The text of a block scalar. A folded one (`>`) joins neighboring lines with a
 * space; a blank or more indented line keeps its line break.
 */
function blockText(lines, folded) {
    const first = lines.find((line) => line.trim() !== '') || '';
    const margin = first.length - first.trimStart().length;
    const plain = (line) => line.trim() !== '' && line.length - line.trimStart().length <= margin;
    return lines.reduce((text, line, i) => (
        i === 0 ? line.trim() : `${text}${folded && plain(lines[i - 1]) && plain(line) ? ' ' : '\n'}${line.trim()}`
    ), '');
}

/**
 * Parse the YAML subset workflow files use: block and flow collections, quoted,
 * plain and block scalars, comments. Scalars stay strings. Anything else
 * (anchors, aliases, tags, merge keys, tabs), a key given twice in one map, a
 * `__proto__` key and the syntax errors it looks for throw, so a file that is
 * not understood is unverifiable rather than passed. It is not a YAML validator.
 */
function parseYaml(source) {
    const lines = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    let pos = 0;
    const fail = (what) => { throw new Error(`unsupported YAML at line ${pos + 1}: ${what}`); };
    const indentOf = (line) => line.length - line.replace(/^ +/, '').length;

    const peek = () => {
        while (pos < lines.length && (isBlank(lines[pos]) || /^(---|\.\.\.)\s*$/.test(lines[pos]))) pos++;
        if (pos >= lines.length) return null;
        if (/^ *\t/.test(lines[pos])) fail('tab indentation');
        return { indent: indentOf(lines[pos]), body: lines[pos].trim() };
    };

    function inline(value, parentIndent) {
        if (/^[|>](?:[1-9]|[+-]|[1-9][+-]|[+-][1-9])?$/.test(stripComment(value))) {
            const block = [];
            while (pos < lines.length && (lines[pos].trim() === '' || indentOf(lines[pos]) > parentIndent)) block.push(lines[pos++]);
            // The header states the indentation, from the parent's column, or the first line sets it. A
            // line left of that can only be a comment, which ends the scalar: no more of it may follow.
            const stated = /[1-9]/.exec(stripComment(value))?.[0];
            const margin = stated ? parentIndent + Number(stated) : indentOf(block.find((line) => line.trim() !== '') || '');
            const left = block.findIndex((line) => line.trim() !== '' && indentOf(line) < margin);
            if (left >= 0 && !block.slice(left).every(isBlank)) fail('a block scalar line left of its indentation');
            return blockText(block, value.startsWith('>'));
        }
        if (/^[&*]/.test(value)) fail('anchor or alias');
        if (/^[["'{]/.test(value)) {
            const quotedScalar = /^["']/.test(value);
            // A later line of a flow collection is read with what stands before it, which says
            // whether a quote on it opens a scalar.
            const clean = (line, before = '') => (quotedScalar ? line : stripComment(before + line).slice(before.length));
            let text = clean(value);
            let commented = text !== value;
            for (;;) {
                const result = parseFlow(text);
                if (result !== INCOMPLETE) {
                    if (!isBlank(result.rest)) fail('text after a value');
                    return result.parsed;
                }
                if (pos >= lines.length) fail('unterminated value');
                const next = lines[pos].trim();
                const indent = indentOf(lines[pos]);
                // In a flow collection a comment line continues nothing, and a line of closing brackets
                // may stand at the indentation of the key that opened it.
                const outside = !quotedScalar
                    && (next.startsWith('#') || (indent === parentIndent && /^[\]}][\]}\s]*$/.test(stripComment(next))));
                if (next !== '' && indent <= parentIndent && !outside) fail('a continuation line that is not indented');
                // A comment ends a plain entry, so no more of one may follow it. A `:` with no space
                // after it goes on only after a quoted key; parseFlow refuses it behind any other
                // quoted scalar.
                if (commented && next !== '' && !next.startsWith('#')
                    && !/[[{,:]$/.test(text.trimEnd()) && !/^(?:[\]},]|:(?:\s|$))/.test(next)
                    && !(next.startsWith(':') && scanComment(text).quoted)) fail('a value that goes on after a comment');
                pos++;
                const part = clean(next, `${text} `);
                if (next !== '') commented = part !== next;
                text = quotedScalar ? foldQuoted(text, next) : `${text} ${part}`;
            }
        }
        let text = stripPlainComment(value);
        let commented = text !== value;
        while (pos < lines.length && !isBlank(lines[pos]) && indentOf(lines[pos]) > parentIndent) {
            if (commented) fail('a value that goes on after a comment');
            const next = lines[pos++].trim();
            const part = stripPlainComment(next);
            text += ` ${part}`;
            commented = part !== next;
        }
        if (YAML_RESERVED.test(text)) fail('a value that starts with a reserved character');
        if (/:(\s|$)/.test(text)) fail('`: ` in a plain value');
        return text;
    }

    function sequence(indent) {
        const out = [];
        for (let line = peek(); line && line.indent === indent && YAML_ITEM.test(line.body); line = peek()) {
            const rest = line.body.slice(1).trimStart();
            if (rest === '' || rest.startsWith('#')) {
                pos++;
                out.push(block(indent + 1));
            } else if (YAML_ITEM.test(rest) || YAML_KEY.test(rest)) {
                // Read the entry again as a block that starts in its own column.
                const column = indent + (line.body.length - rest.length);
                lines[pos] = ' '.repeat(column) + rest;
                out.push(block(column));
            } else {
                pos++;
                out.push(inline(rest, indent));
            }
        }
        return out;
    }

    function mapping(indent) {
        const out = {};
        for (let line = peek(); line && line.indent >= indent; line = peek()) {
            if (line.indent > indent) fail('unexpected indentation');
            if (YAML_ITEM.test(line.body)) break;
            const match = YAML_KEY.exec(line.body) || fail('expected a key');
            const key = unquote(match[1]);
            const rest = line.body.slice(match[0].length);
            if (key === '<<') fail('merge key');
            if (Object.hasOwn(out, key)) fail('duplicate key');
            // Assigning it would set the map's prototype, and the entry would never be read.
            if (key === '__proto__') fail('a `__proto__` key');
            pos++;
            if (rest === '' || rest.startsWith('#')) {
                const child = peek();
                out[key] = child && child.indent === indent && YAML_ITEM.test(child.body) ? sequence(indent) : block(indent + 1);
            } else {
                out[key] = inline(rest, indent);
            }
        }
        return out;
    }

    function block(minIndent) {
        const line = peek();
        if (!line || line.indent < minIndent) return null;
        if (YAML_ITEM.test(line.body)) return sequence(line.indent);
        if (YAML_KEY.test(line.body)) return mapping(line.indent);
        pos++;
        return inline(line.body, minIndent - 1);
    }

    const document = block(0);
    if (peek()) fail('content after the document');
    return document;
}

// --- Reading with gh ---

// A REST path: it cannot be read by gh as a flag or as a second argument.
const REST_PATH = /^(user|(repos|orgs)\/\S+)$/;

/** The one place a read is built, so a read can only be a GET request. */
function buildRequest(endpoint, { paginate = false, host } = {}) {
    if (!REST_PATH.test(endpoint)) throw new Error(`not a REST path the script reads: ${endpoint}`);
    const get = ['api', '--method', 'GET', ...(host ? ['--hostname', host] : [])];
    if (!paginate) return [...get, endpoint];
    return [...get, '--paginate', `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100`];
}

/**
 * Split `gh api --paginate` output, which holds one JSON document per page
 * back to back (gh 2.45 merges bare arrays into one, not objects).
 */
function parsePages(text) {
    const documents = [];
    let depth = 0;
    let inString = false;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inString) {
            if (c === '\\') i++;
            else if (c === '"') inString = false;
        } else if (c === '"') inString = true;
        else if (c === '{' || c === '[') { if (depth++ === 0) start = i; }
        else if (c === '}' || c === ']') { if (--depth === 0) documents.push(JSON.parse(text.slice(start, i + 1))); }
    }
    if (depth !== 0 || inString || documents.length === 0) throw new Error('the list response is incomplete');
    return documents;
}

/** One list from its pages; throws when the list was not read in full. */
function joinPages(pages, field) {
    const lists = pages.map((page) => (field ? page?.[field] : page));
    if (!lists.every(Array.isArray)) throw new Error('a page does not hold the expected list');
    const items = lists.flat();
    if (!field) return items;
    const total = pages[0].total_count;
    if (typeof total === 'number' && items.length < total) throw new Error(`${items.length} of ${total} items read`);
    return { ...pages[0], [field]: items };
}

/** `joinPages` of an answer whose shape is not known: a list, an object that wraps one, or neither. */
function joinAnyPages(pages) {
    if (Array.isArray(pages[0])) return joinPages(pages, null);
    const lists = Object.keys(pages[0] || {}).filter((key) => Array.isArray(pages[0][key]));
    if (lists.length === 1) return joinPages(pages, lists[0]);
    if (pages.length > 1) throw new Error('the list of its pages cannot be told');
    return pages[0];
}

// The sources whose entries can carry a secret, key material or a webhook URL, by
// path below the repository (#4646). Each entry is reduced where it is read to
// `entry`, its name or id and all that is ever printed of it, and the facts its
// checks judge, so no other field reaches the envelope or the report.
const SECRET_SOURCES = {
    'actions/secrets': ({ name, updated_at }) => ({ entry: { name }, name, updated_at }),
    keys: ({ id, title, read_only }) => ({ entry: { id, name: title }, id, title, read_only }),
    hooks: ({ id, active, config }) => ({
        entry: { id }, id, active, config: config && { insecure_ssl: config.insecure_ssl, secret: Boolean(config.secret) }
    }),
    'secret-scanning/alerts': ({ number }) => ({ entry: { id: number }, number })
};

// What a threat check can compare of those sources (#4650), as field paths: what
// is kept above, under GitHub's names. No condition can probe any other value.
const SECRET_SOURCE_FIELDS = {
    'actions/secrets': ['secrets.name', 'secrets.updated_at'],
    keys: ['id', 'title', 'read_only'],
    hooks: ['id', 'active', 'config.insecure_ssl', 'config.secret'],
    'secret-scanning/alerts': ['number']
};

// Every path where such a source answers, of a repository or an organization, an
// entry and anything below one included, in any letter case.
const SECRET_PATH = /^(?:repos\/[^/]+\/[^/]+|orgs\/[^/]+)\/(?:keys|hooks|actions\/secrets|secret-scanning)(?![\w-])/i;

/** The secret source an endpoint reads as a repository's own list, as SECRET_SOURCES names it, or null. */
function secretSource(endpoint) {
    const name = endpoint.split('?')[0].replace(/^repos\/[^/]+\/[^/]+\//, '');
    return Object.hasOwn(SECRET_SOURCES, name) ? name : null;
}

/**
 * Why a threat check cannot compare `field` of what an endpoint answers, or
 * null. Where answers can hold a secret, only a repository's own list is read,
 * which is reduced below, and of it only what is kept: nothing else is asked of
 * GitHub, so no condition can tell anything about another value.
 */
function withheld(endpoint, field) {
    const path = endpoint.split('?')[0];
    if (!SECRET_PATH.test(path)) return null;
    const names = (list) => list.map((name) => `\`${name}\``).join(', ');
    const source = secretSource(path);
    if (!source) {
        return `${path} is not read, as it can hold a secret: of such sources a threat check can read only `
            + `the repository's own ${names(Object.keys(SECRET_SOURCES))} lists`;
    }
    if (SECRET_SOURCE_FIELDS[source].includes(field)) return null;
    return `\`${field}\` is not kept from this source, whose entries can hold a secret: `
        + `a threat check can compare ${names(SECRET_SOURCE_FIELDS[source])} there`;
}

/** A secret source's list with each entry reduced; other data as it is. */
function redact(endpoint, data, list) {
    const reduce = SECRET_SOURCES[secretSource(endpoint)];
    if (!reduce) return data;
    // An entry that is null stays so: its check cannot judge it, as anywhere else.
    const reduced = (items) => items.map((item) => item && reduce(item));
    return list ? { [list]: reduced(data[list]) } : reduced(data);
}

function runGh(args, input) {
    guardGhArgs(args, { input, spawnFns: [spawnSync], source: 'secure-repo.js' });
    // gh fills `{owner}/{repo}` from the directory only while GH_REPO is unset.
    const env = { ...process.env, GH_REPO: undefined };
    return spawnSync('gh', args, { encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, input, env });
}

const PLAN_MESSAGE = /upgrade to github|advanced security|not available (for|on) (this|your)/i;

/**
 * Why a `gh api` call failed: a missing token scope, a plan without the feature,
 * a refusal, a missing resource, or gh itself. gh reports an HTTP failure on
 * stderr as `gh: <message> (HTTP <status>)`, with a further line naming a
 * scope the token lacks.
 */
function classifyFailure(result) {
    if (result.error) {
        const missing = result.error.code === 'ENOENT';
        return { cause: missing ? 'gh CLI not found' : `gh did not complete: ${result.error.code || result.error.message}`, missing };
    }
    const stderr = String(result.stderr || '');
    const http = /gh: ([^\n]*) \(HTTP (\d{3})\)/.exec(stderr);
    const message = http ? http[1] : stderr.trim().split('\n')[0] || `exit ${result.status}`;
    const status = http ? Number(http[2]) : null;
    const scope = /needs the "([^"]+)" scope/.exec(stderr);
    const rateLimited = status === 429 || /rate limit/i.test(message);
    let cause = status ? `HTTP ${status}` : 'gh failed';
    if (rateLimited) cause = 'API rate limit reached';
    else if (scope) cause = `missing token scope "${scope[1]}"`;
    else if (PLAN_MESSAGE.test(message)) cause = 'the plan does not include this feature';
    else if (status === 403) cause = 'permission refused, HTTP 403';
    else if (status === 404) cause = 'not found or not visible, HTTP 404';
    // gh exits 4 when it has no credentials; GitHub answers 401 to rejected ones.
    return { cause, message, status, rateLimited, unauthenticated: result.status === 4 || status === 401 };
}

/**
 * Each distinct source is read once; the answer is `{ok, data}` or
 * `{ok: false, reason}`. After a rate limit no further request is made.
 * `host` names where the reads go; without one gh picks.
 */
function createReader(run, host) {
    const answers = new Map();
    const request = (endpoint, list) => {
        const paginate = list !== undefined;
        const result = run(buildRequest(endpoint, { paginate, host }));
        if (result.error || result.status !== 0) {
            const { cause, ...failed } = classifyFailure(result);
            const detail = failed.message ? `: ${failed.message}` : '';
            return { ok: false, ...failed, reason: `${cause} (GET ${endpoint})${detail}` };
        }
        try {
            const join = (pages) => (list === ANY_LIST ? joinAnyPages(pages) : joinPages(pages, list));
            const data = paginate ? join(parsePages(result.stdout)) : JSON.parse(result.stdout);
            return { ok: true, data: redact(endpoint, data, list) };
        } catch (err) {
            // A parse error quotes the response, which may hold key material.
            const detail = err instanceof SyntaxError ? 'it is not valid JSON' : err.message;
            return { ok: false, reason: `the response could not be used (GET ${endpoint}): ${detail}` };
        }
    };
    let limited = false;
    return (endpoint, list) => {
        if (!answers.has(endpoint)) {
            if (limited) return { ok: false, reason: `API rate limit reached, so GET ${endpoint} was not read` };
            const answer = request(endpoint, list);
            limited = Boolean(answer.rateLimited);
            answers.set(endpoint, answer);
        }
        return answers.get(endpoint);
    };
}

/** Whether a value, once encoded, is one path segment: not empty and no dot segment. */
const fillsSegment = (value) => typeof value === 'string' && !['', '.', '..'].includes(value);

/** Fill `{placeholder}` segments; a value is encoded so it stays one path segment. */
function fillSource(source, values) {
    return source.replace(/\{(\w+)\}/g, (placeholder, name) => {
        if (!fillsSegment(values[name])) throw new Error(`no value for ${placeholder}`);
        return encodeURIComponent(values[name]);
    });
}

// --- Evaluation ---

/** A 404 the condition names (`404` and the message in backticks) means "not configured". */
const namedNotConfigured = (condition, answer) => answer.status === 404 && Boolean(answer.message)
    && /\b404\b/.test(condition) && condition.includes(`\`${answer.message}\``);

const PASS = Object.freeze({ status: 'pass' });
const FINDING = Object.freeze({ status: 'finding' });
const NOT_APPLICABLE = Object.freeze({ status: 'not-applicable' });
const unverifiable = (reason) => ({ status: 'unverifiable', reason });
/** What a check that recognizes workflows holds beside its status (#4696). */
const counted = (recognizedSafe, notJudged) => ({ workflowCounts: { recognizedSafe, notJudged } });

/** A finding when the value is `bad`; a value outside `known` is unreadable, never a pass. */
const flag = (value, bad, known, field) => {
    if (!known.includes(value)) return unverifiable(`\`${field}\` is not in the response`);
    return value === bad ? FINDING : PASS;
};
const booleanFlag = (value, bad, field) => flag(value, bad, [true, false], field);

/** A finding when any item tests true; an item that tests null cannot be judged. */
const anyItem = (items, test) => {
    if (!Array.isArray(items)) return unverifiable('the response does not hold the expected list');
    const results = items.map(test);
    if (results.includes(true)) return FINDING;
    return results.includes(null) ? unverifiable('a list item lacks the field the check reads') : PASS;
};
const anyListed = (items) => anyItem(items, () => true);

/**
 * `anyItem`, its finding naming each entry that matched by what `entryOf` keeps
 * of it, when it has a name or an id; a secret source's entries already hold
 * their own.
 */
const anyEntry = (items, test, entryOf = (item) => item.entry) => {
    const result = anyItem(items, test);
    if (result !== FINDING) return result;
    const entries = items.filter((item) => item && test(item) === true).map(entryOf);
    return { ...FINDING, items: entries.filter((entry) => (entry.id ?? entry.name ?? null) !== null) };
};

const olderThan = (timestamp, days, now) => {
    const age = now - Date.parse(timestamp);
    return Number.isNaN(age) ? null : age > days * DAY_MS;
};

const securityFeature = (name) => (repo) => flag(
    repo.security_and_analysis?.[name]?.status, 'disabled', ['enabled', 'disabled'],
    `security_and_analysis.${name}.status`
);

// --- Workflow checks ---

/** An expression with each `['name']` written as `.name`. */
const dotted = (text) => text.replace(/\[\s*'([\w-]+)'\s*\]/g, '.$1');

/** `env.NAME` put back to its value: the whole `${{ }}` around it, or the name alone. */
const withEnv = (text, env) => dotted(String(text))
    .replace(/\$\{\{\s*env\.([\w-]+)\s*\}\}/g, (expression, name) => String(env[name] ?? expression))
    .replace(/\benv\.([\w-]+)/g, (reference, name) => String(env[name] ?? reference));

/** A level's env laid over the outer one, which its own values may read. */
const layered = (outer, inner) => ({
    ...outer,
    ...Object.fromEntries(Object.entries(inner || {}).map(([name, value]) => [name, withEnv(value, outer)]))
});

const jobEnvOf = (workflow, job) => layered(layered({}, workflow.env), job?.env);

/** Every step, its `env` holding what the workflow, job and step levels set. */
const stepsOf = (workflow) => Object.values(workflow.jobs).flatMap((job) => {
    const jobEnv = jobEnvOf(workflow, job);
    return (job?.steps || []).map((step) => ({ ...step, env: layered(jobEnv, step?.env) }));
});
const eventsOf = (workflow) => (typeof workflow.on === 'string' ? [workflow.on]
    : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on));

/** A step by its `id`, else its `name`, else its position in the job, counted from 1. */
const stepLabel = (step, index) => [step?.id, step?.name].find((text) => typeof text === 'string' && text !== '') ?? index + 1;

/** A workflow not judged as one phrase: its file, the place in it where one is named, the reason (#4695). */
function describeUnjudged({ file, job, step, reason }) {
    const inStep = step === undefined ? '' : `, step ${JSON.stringify(step)}`;
    return `${file}${job === undefined ? '' : ` (job ${JSON.stringify(job)}${inStep})`} ${reason}`;
}

/**
 * A finding in any file stands; otherwise a file that was not read or judged,
 * or one of which `doubt` says why it cannot pass, blocks a pass. A check with a
 * `doubt` lists every such file in `notJudged`, beside a finding too (#4695), and
 * counts them and the files it recognized as safe (#4696).
 */
const inWorkflows = (matches, doubt) => (_data, ctx) => {
    const { files, unreadable, unparsed = [] } = ctx.workflows();
    const notJudged = [...unparsed];
    let found = 0;
    // Every file is read on past a finding, so that none not judged is left out.
    for (const { name, workflow } of files) {
        try {
            if (matches(workflow, ctx)) {
                found += 1;
                continue;
            }
            const why = doubt?.(workflow, ctx);
            if (why) notJudged.push({ file: name, ...why });
        } catch (err) {
            notJudged.push({ file: name, reason: `could not be evaluated: ${err.message}` });
        }
    }
    // A file that is no finding and not in the list is recognized as safe.
    const listed = doubt ? {
        ...counted(files.length + unparsed.length - found - notJudged.length, notJudged.length),
        ...(notJudged.length && { notJudged })
    } : {};
    if (found) return { ...FINDING, ...listed };
    // Without a list the reason names the first only; `unreadable` is a listing that names no file.
    const reason = (doubt ? notJudged : notJudged.slice(0, 1)).map(describeUnjudged).join('; ') || unreadable;
    return { ...(reason ? unverifiable(reason) : PASS), ...listed };
};

// --- Expressions ---

/** Where the '}}' closing the '${{' at `start` is, or -1; one inside a quoted string does not close it. */
function expressionEnd(text, start) {
    let quoted = false;
    for (let i = start + 3; i < text.length; i++) {
        if (text[i] === "'") quoted = !quoted;
        else if (!quoted && text.startsWith('}}', i)) return i;
    }
    return -1;
}

const EXPRESSION_TOKEN = /'(?:[^']|'')*'|&&|\|\||[=!<>]=|[!<>(),[\]]|[\w.*-]+/g;
const COMPARISON_OPERATOR = /^([=!]=|[<>]=?)$/;
// Functions whose result holds none of their arguments.
const TEST_FUNCTIONS = new Set(['contains', 'startswith', 'endswith', 'hashfiles']);

/**
 * The context paths an expression can insert into the text around it. A value
 * that is only tested (compared, negated, searched, or left of `&&`) is not
 * inserted. `['name']` reads as `.name`; a numeric index is dropped.
 */
function insertedPaths(expression) {
    const tokens = expression.match(EXPRESSION_TOKEN) || [];
    let i = 0;
    const take = (token) => tokens[i] === token && Boolean(++i);
    const either = () => {
        const out = both();
        while (take('||')) out.push(...both());
        return out;
    };
    const both = () => {
        let out = comparison();
        while (take('&&')) out = comparison();
        return out;
    };
    const comparison = () => {
        let out = operand();
        while (COMPARISON_OPERATOR.test(tokens[i] || '')) {
            i++;
            operand();
            out = [];
        }
        return out;
    };
    const withAccessors = (contextPath) => {
        let full = contextPath;
        for (;;) {
            if (take('[')) {
                const key = tokens[i] || '';
                either();
                take(']');
                if (key.startsWith("'")) full += `.${key.slice(1, -1)}`;
            } else if ((tokens[i] || '').startsWith('.')) full += tokens[i++];
            else return full;
        }
    };
    const operand = () => {
        if (take('!')) {
            operand();
            return [];
        }
        if (take('(')) {
            const out = either();
            take(')');
            return out;
        }
        const token = tokens[i++] || '';
        if (take('(')) {
            const args = [];
            while (i < tokens.length && !take(')')) {
                args.push(...either());
                take(',');
            }
            withAccessors('');
            return TEST_FUNCTIONS.has(token.toLowerCase()) ? [] : args;
        }
        return /^[a-z_]/i.test(token) ? [withAccessors(token)] : [];
    };
    return either();
}

// What someone without write access can choose. `contexts`: github.head_ref, the
// event's ref, and the objects that hold free text someone else wrote, inserted
// whole with toJSON. `eventFields`: the event values that end a path with one of
// these. The shapes file lists both for the injection check (#4701).
const UNTRUSTED = {
    contexts: [
        'github.head_ref', 'github.event.ref',
        'github', 'github.event',
        ...['issue', 'pull_request', 'pull_request.head', 'pull_request.head.repo', 'comment', 'review', 'review_comment',
            'discussion', 'head_commit', 'commits', 'pages', 'workflow_run', 'workflow_run.head_commit',
            'workflow_run.head_repository'].map((name) => `github.event.${name}`)
    ],
    eventFields: [
        'title', 'display_title', 'body', 'message', 'page_name', 'default_branch', 'head_branch', 'head.ref', 'head.label',
        'head.repo.description', 'head.repo.homepage', 'author.name', 'author.email', 'committer.name', 'committer.email'
    ]
};
const UNTRUSTED_CONTEXTS = new Set(UNTRUSTED.contexts);
const isEventField = (contextPath, field) => contextPath.startsWith('github.event.') && contextPath.endsWith(`.${field}`);

const isUntrustedPath = (contextPath) => UNTRUSTED_CONTEXTS.has(contextPath)
    || UNTRUSTED.eventFields.some((field) => isEventField(contextPath, field));

/** The body of each `${{ }}` in the text; a `}}` inside a quoted string does not end one. */
function expressionsIn(text) {
    const bodies = [];
    for (let start = text.indexOf('${{'); start >= 0; start = text.indexOf('${{', start + 3)) {
        const end = expressionEnd(text, start);
        if (end >= 0) bodies.push(text.slice(start + 3, end));
    }
    return bodies;
}

// --- Recognized shapes (#4701) ---

// What names the pull request head in a `with` value; its number alone does not.
const HEAD_NAME = /github\.head_ref(?![\w-])|github\.event\.pull_request\.head(?![\w-])|refs\/pull\//i;
// The `env` context in an expression, outside its quoted strings.
const ENV_CONTEXT = /(?<![\w.-])env(?![\w-])/i;
// What names the head in a `ref` (#4693): these paths, and no other property
// under head; and its number, under refs/pull/ only.
const REF_HEAD_CONTEXT = /github\.head_ref(?![\w.-])|github\.event\.pull_request\.head\.(?:sha|ref)(?![\w.-])/i;
const REF_NUMBER_CONTEXT = /github\.event\.(?:pull_request\.)?number(?![\w.-])/i;
// What names the head of the run that triggered a `workflow_run` workflow (#4690).
const TRIGGERING_HEAD = /github\.event\.workflow_run\.(?:head_sha|head_branch|head_repository)(?![\w-])/i;

/** A text with each `['name']` and each spaced dot written as `.name`; split, so a run of spaces is read once. */
const joinedPaths = (text) => dotted(text).split('.').map((part) => part.trim()).join('.');
const namesHead = (value) => HEAD_NAME.test(joinedPaths(value));
/** The body of each expression in a value, its quoted strings emptied. */
const contextsIn = (value) => expressionsIn(value).map((expression) => joinedPaths(expression).replace(/'[^']*'/g, ''));
const readsEnv = (value) => contextsIn(value).some((contexts) => ENV_CONTEXT.test(contexts));
/** Whether a `ref` value is an expression that names the pull request head. */
const refNamesHead = (value) => contextsIn(value).some((contexts) => REF_HEAD_CONTEXT.test(contexts)
    || (/refs\/pull\//i.test(value) && REF_NUMBER_CONTEXT.test(contexts)));

const namesTriggeringHead = (value) => TRIGGERING_HEAD.test(joinedPaths(value));
/** Whether a value is an expression that names the head of the triggering run. */
const expressionNamesTriggeringHead = (value) => contextsIn(value).some((contexts) => TRIGGERING_HEAD.test(contexts));

/** The action a step uses, `owner/name` in lowercase, or undefined when it names none at a version. */
const actionOf = (step) => /^([^@\s]+)@\S+$/.exec(step.uses)?.[1].toLowerCase();

/**
 * A step's `with` as [lowercase name, value] pairs, or null when it is not a
 * map of text: what such a step is handed cannot be judged.
 */
function inputsOf(step) {
    const inputs = step.with ?? {};
    if (!isObject(inputs)) return null;
    const pairs = Object.entries(inputs).map(([name, value]) => [name.toLowerCase(), value ?? '']);
    return pairs.every(([, value]) => typeof value === 'string') ? pairs : null;
}

/**
 * The id of the recognized-safe step entry a parsed step matches, or null. A
 * step that runs a script matches none, whatever the script says.
 */
function safeStepOf(step, entries) {
    if (!isObject(step) || Object.hasOwn(step, 'run')) return null;
    const inputs = inputsOf(step);
    if (!inputs || inputs.some(([, value]) => readsEnv(value))) return null;
    const action = actionOf(step);
    const refused = (shape, [name, value]) => shape.absentInputs?.includes(name)
        || (shape.noHeadValue && namesHead(value)) || (shape.noTriggeringHeadValue && namesTriggeringHead(value));
    const entry = entries.find((shape) => shape.action === action && !inputs.some((input) => refused(shape, input)));
    return entry?.id ?? null;
}

/**
 * The id of the listed context an expression is, or null. The whole expression
 * is compared, so a function or an operator never matches; `name.*` stands for
 * one property of `name`.
 */
function safeContextOf(expression, entries) {
    const text = expression.trim();
    const isListed = (context) => (context.endsWith('.*')
        ? text.startsWith(context.slice(0, -1)) && /^\w+$/.test(text.slice(context.length - 1))
        : text === context);
    return entries.find((shape) => isListed(shape.context))?.id ?? null;
}

/**
 * The id of the recognized-unsafe entry a parsed step matches, or null: the
 * entry's action, with its `headInput` an expression naming the pull request
 * head, by its ref or commit or by its number under refs/pull/, or with its
 * `triggeringHeadInput` an expression naming the head of the triggering run.
 */
function unsafeStepOf(step, entries) {
    if (!isObject(step) || !isObject(step.with)) return null;
    const action = actionOf(step);
    const namedBy = (input, names) => Object.entries(step.with).some(([name, value]) => name.toLowerCase() === input
        && typeof value === 'string' && names(value));
    const matches = ({ headInput, triggeringHeadInput }) => (headInput
        ? namedBy(headInput, refNamesHead)
        : namedBy(triggeringHeadInput, expressionNamesTriggeringHead));
    return entries.find((shape) => shape.action === action && matches(shape))?.id ?? null;
}

/** The id of the recognized-unsafe entry for a context an expression inserts, or null. */
function unsafeExpressionOf(expression, entries) {
    const entryOf = (contextPath) => entries.find(({ context, eventField }) => (
        context ? contextPath === context : isEventField(contextPath, eventField)
    ))?.id;
    return insertedPaths(expression).map(entryOf).find(Boolean) ?? null;
}

// --- Route names in a reason (#4655) ---

// The file that holds the whole event, by the runner's variable or the context.
const EVENT_FILE = /(?<!\w)GITHUB_EVENT_PATH(?!\w)|github\.event_path(?!\w)/i;
// The context paths that name the pull request head, or its number.
const HEAD_REFERENCE = /github\.head_ref|github\.event\.pull_request\.(head\b|number|merge_commit_sha)|github\.event\.number/;
const CHECKOUT_ACTION = /^actions\/checkout@/i;
// GitHub's own actions, github-script apart: it runs what it is given.
const GITHUB_ACTION = /^(actions|github)\/(?!github-script[@/])/i;
const SCRIPT_ACTION = /^actions\/github-script[@/]/i;
// The contexts that hold the head inside them.
const HEAD_OBJECTS = new Set(['github', 'github.event', 'github.event.pull_request']);
const EVENT_FILE_ROUTE = 'the event file (`$GITHUB_EVENT_PATH`)';
const OUTPUT_KINDS = new Map([['steps', 'a step output'], ['needs', 'a job output']]);

/**
 * What each workflow check looks for in the expressions of a text, and whether
 * an output named by a checkout's `ref` or `repository` is a route for it. Since
 * #4693 and #4694 a route only words a reason.
 */
const pathsInserted = (text) => expressionsIn(String(text)).flatMap(insertedPaths);
const INJECTED_VALUE = { brings: (text) => pathsInserted(text).some(isUntrustedPath), intoCheckout: false };
const holdsHead = (contextPath) => HEAD_REFERENCE.test(contextPath) || HEAD_OBJECTS.has(contextPath);
const HEAD_VALUE = { brings: (text) => pathsInserted(text).some((path) => holdsHead(path.toLowerCase())), intoCheckout: true };

/** `env.NAME` put back to its value inside each expression only: `process.env.NAME` outside one stays. */
function withEnvInExpressions(text, env) {
    const source = String(text);
    let out = '';
    let from = 0;
    for (let start = source.indexOf('${{'); start >= 0; start = source.indexOf('${{', from)) {
        const end = expressionEnd(source, start);
        if (end < 0) break;
        out += source.slice(from, start) + withEnv(source.slice(start, end + 2), env);
        from = end + 2;
    }
    return out + source.slice(from);
}

const valuesOf = (map) => (map && typeof map === 'object' ? Object.values(map).map(String) : []);

/**
 * The first step or job output a text inserts, as a route name, or null. It is
 * named as the expression writes it: what set it is not read. An `outcome`,
 * `conclusion` or `result` is the runner's own word, not an output.
 */
function outputNamedIn(text) {
    for (const contextPath of pathsInserted(text)) {
        const [context, name, member] = contextPath.split('.');
        const kind = OUTPUT_KINDS.get(context.toLowerCase());
        if (!kind || (member && member.toLowerCase() !== 'outputs')) continue;
        const path = name && name !== '*' ? `${context.toLowerCase()}.${name}` : context.toLowerCase();
        return `${kind} (\`${path}\`)`;
    }
    return null;
}

const firstOutputNamedIn = (texts) => texts.map(outputNamedIn).find(Boolean) || null;

/** The route a job that calls a workflow hands a value on by, or null. */
function calledRoute(job, env, brings) {
    const given = [...valuesOf(job.with), ...valuesOf(job.secrets)].map((value) => withEnvInExpressions(value, env));
    const handed = given.some((text) => brings(text) || EVENT_FILE.test(text)) || firstOutputNamedIn(given);
    return handed ? `the called workflow \`${job.uses}\`, which is not followed` : null;
}

/** The route a step hands a value on by, or null. */
function stepRoute(step, env, { brings, intoCheckout }) {
    const expanded = (values) => values.map((value) => withEnvInExpressions(value, env));
    if (!step?.uses) {
        const run = withEnvInExpressions(step?.run || '', env);
        // A comment line reads no file; GitHub still writes an expression into one.
        return EVENT_FILE.test(run.replace(/^[ \t]*#.*$/gm, '')) ? EVENT_FILE_ROUTE : outputNamedIn(run);
    }
    const uses = String(step.uses);
    if (CHECKOUT_ACTION.test(uses)) {
        return intoCheckout ? firstOutputNamedIn(expanded([`${step.with?.ref} ${step.with?.repository}`])) : null;
    }
    if (GITHUB_ACTION.test(uses)) return null;
    const given = expanded(valuesOf(step.with));
    // Job and workflow env reach a local or third-party action; a script action reads env safely.
    const handed = SCRIPT_ACTION.test(uses) ? given : [...given, ...valuesOf(env)];
    const action = `the ${uses.startsWith('./') ? 'local action' : 'action'} \`${uses}\`, which is not read`;
    if (handed.some((text) => EVENT_FILE.test(text))) return `${EVENT_FILE_ROUTE} given to ${action}`;
    return handed.some(brings) ? action : firstOutputNamedIn(handed);
}

/**
 * The first place a workflow hands a value on to something the checks do not
 * read, or null: a step or job output, the event file, a called workflow or an
 * action. No value is followed to or from it (#4697).
 */
function routeNotFollowed(workflow, value) {
    for (const job of Object.values(workflow.jobs)) {
        const jobEnv = jobEnvOf(workflow, job);
        const routes = job?.uses
            ? [calledRoute(job, jobEnv, value.brings)]
            : (job?.steps || []).map((step) => stepRoute(step, layered(jobEnv, step?.env), value));
        const route = routes.find(Boolean);
        if (route) return route;
    }
    return null;
}

/** Third-party: not local, not GitHub's own and not the target owner's. */
const unpinnedThirdParty = (uses, owner) => {
    if (typeof uses !== 'string' || uses.startsWith('./') || uses.startsWith('docker://')) return false;
    if (['actions', 'github', owner.toLowerCase()].includes(uses.split('/')[0].toLowerCase())) return false;
    return !/@[0-9a-f]{40}$/i.test(uses);
};

// --- The checkout checks (#4693, #4690) ---

const targetsPullRequest = (workflow) => eventsOf(workflow).includes('pull_request_target');
const followsAnotherRun = (workflow) => eventsOf(workflow).includes('workflow_run');
const jobsOf = (workflow) => Object.values(workflow.jobs);

/** Whether a job is made of recognized-safe steps: a called workflow has no steps to recognize. */
const isSafeJob = (job, entries) => Array.isArray(job?.steps) && job.steps.length > 0
    && job.steps.every((step) => safeStepOf(step, entries) !== null);

const hasUnsafeStep = (job, entries) => Array.isArray(job?.steps) && job.steps.some((step) => unsafeStepOf(step, entries) !== null);

/** A doubt with a route name added after its cause; the route decides nothing. */
function withRoute(doubt, workflow, value) {
    let route = null;
    try {
        route = routeNotFollowed(workflow, value);
    } catch {
        // Naming a route reads more than the check does: the cause and its place stand without one.
    }
    if (!route) return doubt;
    return { ...doubt, reason: `${doubt.reason}; the workflow hands a value on by a route the reader does not follow: ${route}` };
}

/** Where a job that is not made of recognized-safe steps only is not recognized, and why. */
function unrecognizedIn(job, held, entries) {
    if (held?.uses) return { job, reason: `calls the reusable workflow \`${held.uses}\`, which is not followed` };
    const steps = Array.isArray(held?.steps) ? held.steps : [];
    const at = steps.findIndex((step) => safeStepOf(step, entries) === null);
    if (at < 0) return { job, reason: 'has no step list to recognize' };
    return { job, step: stepLabel(steps[at], at), reason: 'is not a recognized-safe step' };
}

/** Where and why a workflow with the `trigger` is not made of recognized-safe jobs, or null. */
function unrecognizedUnder(trigger, workflow, entries) {
    const jobs = Object.entries(workflow.jobs);
    const unrecognized = jobs.find(([, job]) => !isSafeJob(job, entries));
    // No job recognizes nothing.
    if (jobs.length && !unrecognized) return null;
    return unrecognized
        ? unrecognizedIn(...unrecognized, entries)
        : { reason: `has a \`${trigger}\` trigger and no job` };
}

/** Where and why a `pull_request_target` workflow is not recognized as safe, or null. */
function checkoutDoubt(workflow, entries) {
    if (!targetsPullRequest(workflow)) return null;
    const doubt = unrecognizedUnder('pull_request_target', workflow, entries);
    return doubt && withRoute(doubt, workflow, HEAD_VALUE);
}

/**
 * Where and why a `workflow_run` workflow is not recognized as safe, or null. A
 * step that downloads an artifact is no recognized-safe step, so neither is its
 * workflow: whether the artifact is run cannot be read from the YAML. No route
 * is named: the routes of the other checks are of the pull request head.
 */
function followUpDoubt(workflow, entries) {
    return followsAnotherRun(workflow) ? unrecognizedUnder('workflow_run', workflow, entries) : null;
}

// --- The injection check (#4694) ---

/** The values of one input of a step; GitHub reads an input name in any letter case. */
const inputValues = (step, input) => Object.entries(step.with || {}).filter(([name]) => name.toLowerCase() === input)
    .map(([, value]) => value);

/**
 * The texts of a step that GitHub writes each expression into and then runs: its
 * `run`, and the `script` input of github-script.
 */
const scriptsIn = (step) => [step?.run, ...(SCRIPT_ACTION.test(step?.uses) ? inputValues(step, 'script') : [])]
    .map((text) => String(text || ''));
const scriptsOf = (workflow) => stepsOf(workflow).flatMap(scriptsIn);
const scriptExpressionsOf = (workflow) => scriptsOf(workflow).flatMap(expressionsIn);

/**
 * Whether an expression itself inserts a recognized-unsafe context. GitHub reads
 * a context name in any letter case. `env` and outputs are not followed.
 */
const insertsKnownUntrusted = (expression, entries) => unsafeExpressionOf(joinedPaths(expression).toLowerCase(), entries) !== null;

/**
 * Whether a text inserts a recognized-unsafe context, itself or through `env`,
 * however the reference is written. `tainted` holds the lowercase `env` names
 * with such a value; the whole `env` object, which `toJSON` takes and a computed
 * name may read, holds every one of them.
 */
const insertsThroughEnv = (text, tainted, entries) => expressionsIn(String(text)).some((expression) => (
    insertsKnownUntrusted(expression, entries) || insertedPaths(joinedPaths(expression).toLowerCase()).some((path) => {
        const [context, name] = path.split('.');
        if (context !== 'env') return false;
        return !name || name === '*' ? tainted.size > 0 : tainted.has(name);
    })
));

/** The `env` names that hold a recognized-unsafe value, each level laid over the one before. */
function taintedEnvNames(levels, entries) {
    const lowercased = (held) => new Set(Object.keys(held).filter((name) => held[name]).map((name) => name.toLowerCase()));
    return lowercased(levels.reduce((held, level) => ({
        ...held,
        ...Object.fromEntries(Object.entries(level || {})
            .map(([name, value]) => [name, insertsThroughEnv(value, lowercased(held), entries)]))
    }), {}));
}

/** Every step of every job, with the place that names it. */
const placedSteps = (workflow) => Object.entries(workflow.jobs).flatMap(([job, held]) => (held?.steps || [])
    .map((step, index) => ({ step, place: { job, step: stepLabel(step, index) } })));

/**
 * Each value `with:` hands to an action or to a called workflow, with the `env`
 * levels it can read and the place that hands it; a `script` that is judged as
 * script text is left out.
 */
const handedValues = (workflow) => Object.entries(workflow.jobs).flatMap(([name, job]) => {
    const jobLevels = [workflow.env, job?.env];
    const handing = job?.uses
        ? [{ entry: job, levels: jobLevels, place: { job: name } }]
        : (job?.steps || []).map((step, index) => ({
            entry: step, levels: [...jobLevels, step?.env], place: { job: name, step: stepLabel(step, index) }
        }));
    return handing.filter(({ entry }) => entry?.uses).flatMap(({ entry, levels, place }) => Object.entries(entry.with || {})
        .filter(([input]) => !(SCRIPT_ACTION.test(entry.uses) && input.toLowerCase() === 'script'))
        .map(([, value]) => ({ value, levels, place, uses: entry.uses })));
});

/** Where and why a workflow with no finding is not recognized as safe for injection, or null. */
function injectionDoubt(workflow, { safe, unsafe }) {
    const steps = placedSteps(workflow);
    const firstWithScript = (test) => steps.find(({ step }) => scriptsIn(step).some(test))?.place;
    const unlisted = firstWithScript((script) => expressionsIn(script).some((expression) => safeContextOf(expression, safe) === null));
    const readsEvent = firstWithScript((script) => EVENT_FILE.test(script));
    const handed = handedValues(workflow)
        .find(({ value, levels }) => insertsThroughEnv(value, taintedEnvNames(levels, unsafe), unsafe));
    // A called workflow is a job's own `uses`, so its place names no step.
    const handedReason = ({ place, uses }) => (place.step === undefined
        ? `calls the reusable workflow \`${uses}\` with an untrusted value in \`with:\`, which is not followed`
        : 'hands an untrusted value to an action in `with:`, which is not read');
    const doubt = (unlisted && { ...unlisted, reason: 'holds an expression in a script that is not a recognized-safe context' })
        || (readsEvent && { ...readsEvent, reason: 'names `GITHUB_EVENT_PATH` in a script, the file that holds the whole event' })
        || (handed && { ...handed.place, reason: handedReason(handed) });
    return doubt ? withRoute(doubt, workflow, INJECTED_VALUE) : null;
}

// --- Threat check conditions (#4650) ---

/** The values a dot path names, through every list on the way; undefined where it names none. */
const valuesAt = (data, keys) => {
    if (Array.isArray(data)) return data.flatMap((item) => valuesAt(item, keys));
    if (!keys.length) return [data];
    const holds = data !== null && typeof data === 'object' && Object.hasOwn(data, keys[0]);
    return holds ? valuesAt(data[keys[0]], keys.slice(1)) : [undefined];
};

/**
 * A finding when a value of `field` matches the condition. A value that is
 * missing, or of another type than the one compared with, is never a pass.
 */
const threatEvaluator = ({ field, equals, notEquals }) => (data) => {
    const negated = notEquals !== undefined;
    const expected = negated ? notEquals : equals;
    const result = anyItem(valuesAt(data, field.split('.')), (value) => {
        const comparable = value !== undefined && (expected === null || typeof value === typeof expected);
        return comparable ? (value === expected) !== negated : null;
    });
    return result.status === 'unverifiable'
        ? unverifiable(`\`${field}\` is missing from the response, or cannot be compared`)
        : result;
};

/**
 * Why an answer with no match cannot show there is none, or null: it holds only
 * part of what the source names, by the signs the registry's checks read too (a
 * tree not said to be whole, a directory listing at its limit, a file that was
 * not returned), or it starts at a later page.
 */
function partAnswer(endpoint, data) {
    if (/[?&]page=(?!1(?:&|$))/.test(endpoint)) return 'the source starts its list at a later page';
    const below = endpoint.replace(/^repos\/[^/]+\/[^/]+\//, '');
    const truncated = /^git\/trees\//i.test(below) ? data?.truncated !== false : data?.truncated === true;
    if (truncated) return 'the answer is truncated';
    if (data?.encoding === 'none') return 'the contents of the file were not returned';
    if (/^contents(?![\w-])/i.test(below) && data?.length >= DIRECTORY_LIMIT) return 'the directory listing stops at 1,000 entries';
    return null;
}

// --- Tag rulesets ---

const literalPrefix = (glob) => {
    const [prefix] = glob.split(/[*?[+]/);
    return glob[prefix.length] === '?' ? prefix.slice(0, -1) : prefix;
};

/** Whether a ruleset include provably matches every tag the pattern matches. */
function includeCovers(include, pattern) {
    if (include === '~ALL') return true;
    const glob = include.replace(/^refs\/tags\//, '');
    // A workflow filter reads + and ? as repetition and a ruleset does not, so
    // the same text holding either can match different tags.
    if ((glob === pattern && !/[+?]/.test(pattern)) || glob === '**/*') return true;
    const stem = glob.slice(0, -1);
    // `stem*` covers a pattern that starts with the stem and cannot reach past a `/`.
    return glob.endsWith('*') && literalPrefix(stem) === stem
        && literalPrefix(pattern).startsWith(stem) && !/\/|\*\*/.test(pattern.slice(stem.length));
}

/** Whether an exclude may match a tag the pattern matches; unsure counts as yes. */
function excludeOverlaps(exclude, pattern) {
    const a = literalPrefix(exclude.replace(/^refs\/tags\//, ''));
    const b = literalPrefix(pattern);
    return a.startsWith(b) || b.startsWith(a);
}

const releaseTagPatterns = (files) => [...new Set(['v*', ...files.flatMap((file) => [file.workflow.on?.push?.tags || []].flat())])]
    .filter((pattern) => typeof pattern === 'string' && !pattern.startsWith('!'));

function tagRulesetCheck(rulesets, ctx) {
    if (!Array.isArray(rulesets)) return unverifiable('the response does not hold the expected list');
    const answers = rulesets
        .filter((r) => r.target === 'tag' && r.enforcement === 'active')
        .map((r) => ctx.read(`${ctx.base}/rulesets/${encodeURIComponent(r.id)}`));
    const failed = answers.find((answer) => !answer.ok);
    if (failed) return unverifiable(failed.reason);
    const restricting = answers.map((answer) => answer.data).filter((r) => (
        ['creation', 'update', 'deletion'].every((type) => r.rules.some((rule) => rule.type === type))
    ));
    const { files, unreadable } = ctx.workflows();
    const patterns = releaseTagPatterns(files);
    const protectedByOne = restricting.some((r) => patterns.every((pattern) => (
        r.conditions.ref_name.include.some((include) => includeCovers(include, pattern))
        && !r.conditions.ref_name.exclude.some((exclude) => excludeOverlaps(exclude, pattern))
    )));
    if (!protectedByOne) return FINDING;
    return unreadable ? unverifiable(`release tag patterns unknown: ${unreadable}`) : PASS;
}

const SENSITIVE_NAMES = new Set([
    '.env', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials', 'credentials.json',
    '.netrc', '.git-credentials', '.pypirc', '.htpasswd'
]);
const SENSITIVE_EXTENSION = /\.(pem|key|p12|pfx|ppk|jks|keystore)$/;
const TEMPLATE_EXTENSION = /\.(example|sample|template|dist)$/;

const isSensitiveFile = (entry) => {
    const name = String(entry.path).split('/').pop().toLowerCase();
    if (entry.type !== 'blob' || TEMPLATE_EXTENSION.test(name)) return false;
    return SENSITIVE_NAMES.has(name) || name.startsWith('.env.') || SENSITIVE_EXTENSION.test(name);
};

/** What makes each registry check a finding, by check id: (data, ctx) => result. */
const EVALUATORS = {
    'account-2fa-disabled': (user) => booleanFlag(user.two_factor_authentication, false, 'two_factor_authentication'),
    'org-2fa-not-required': (org) => booleanFlag(org.two_factor_requirement_enabled, false, 'two_factor_requirement_enabled'),
    'delete-branch-on-merge-off': (repo) => booleanFlag(repo.delete_branch_on_merge, false, 'delete_branch_on_merge'),
    'outside-collaborator-write-access': (list) => anyEntry(list, (c) => (
        typeof c.permissions?.push === 'boolean' ? c.permissions.push : null
    ), (c) => ({ name: c.login })),
    'stale-pending-invitation': (list, ctx) => anyEntry(list, (i) => (
        i.expired === true || olderThan(i.created_at, INVITATION_MAX_AGE_DAYS, ctx.now)
    ), (i) => ({ id: i.id, name: i.invitee?.login })),
    'deploy-key-write-access': (list) => anyEntry(list, (k) => (typeof k.read_only === 'boolean' ? !k.read_only : null)),
    'codeowners-errors': (answer) => anyListed(answer.errors),
    'default-branch-unprotected': (branch) => booleanFlag(branch.protected, false, 'protected'),
    'tag-ruleset-missing': tagRulesetCheck,
    'workflow-token-permissive': (p) => {
        if (p.default_workflow_permissions === 'write' || p.can_approve_pull_request_reviews === true) return FINDING;
        if (p.default_workflow_permissions !== 'read') return unverifiable('`default_workflow_permissions` is not in the response');
        return booleanFlag(p.can_approve_pull_request_reviews, true, 'can_approve_pull_request_reviews');
    },
    'actions-all-allowed': (p) => {
        if (p.enabled === false) return PASS;
        if (p.enabled !== true || typeof p.allowed_actions !== 'string') return unverifiable('`allowed_actions` is not in the response');
        return p.allowed_actions === 'all' ? FINDING : PASS;
    },
    'workflow-pull-request-target-checkout': inWorkflows(
        (w, ctx) => targetsPullRequest(w) && jobsOf(w).some((job) => hasUnsafeStep(job, ctx.shapes.unsafe)),
        (w, ctx) => checkoutDoubt(w, ctx.shapes.safe)
    ),
    'workflow-run-checkout': inWorkflows(
        (w, ctx) => followsAnotherRun(w) && jobsOf(w).some((job) => hasUnsafeStep(job, ctx.shapes.unsafe)),
        (w, ctx) => followUpDoubt(w, ctx.shapes.safe)
    ),
    'workflow-script-injection': inWorkflows(
        (w, ctx) => scriptExpressionsOf(w).some((expression) => insertsKnownUntrusted(expression, ctx.shapes.unsafe)),
        (w, ctx) => injectionDoubt(w, ctx.shapes)
    ),
    'workflow-unpinned-action': inWorkflows((w, ctx) => [...Object.values(w.jobs), ...stepsOf(w)]
        .some((entry) => unpinnedThirdParty(entry?.uses, ctx.owner))),
    'workflow-permissions-undeclared': inWorkflows((w) => !('permissions' in w)),
    'self-hosted-runner-registered': (answer) => anyListed(answer.runners),
    'secret-scanning-disabled': securityFeature('secret_scanning'),
    'push-protection-disabled': securityFeature('secret_scanning_push_protection'),
    'dependabot-security-updates-disabled': securityFeature('dependabot_security_updates'),
    'secret-scanning-alerts-open': (list) => anyEntry(list, () => true),
    'dependabot-alerts-open': anyListed,
    'webhook-tls-verification-disabled': (list) => anyEntry(list, (h) => (
        h.config ? String(h.config.insecure_ssl ?? '0') === '1' : null
    )),
    'webhook-without-secret': (list) => anyEntry(list, (h) => (
        h.config && typeof h.active === 'boolean' ? h.active && !h.config.secret : null
    )),
    'sensitive-file-in-tree': (answer) => {
        // A match stands; without one, only a tree read in full can pass.
        const result = anyItem(answer.tree, isSensitiveFile);
        return result === FINDING || answer.truncated === false ? result : unverifiable('the tree listing is truncated');
    },
    'stale-token-secret': (answer, ctx) => anyEntry(answer.secrets, (s) => (
        /(^|_)(TOKEN|PAT)(_|$)/i.test(s.name) ? olderThan(s.updated_at, TOKEN_MAX_AGE_DAYS, ctx.now) : false
    )),
    'default-branch-force-pushed': anyListed
};

// The value an offer shows as current (#4647), by check id, from the data that
// made the check a finding.
const CURRENT_VALUES = {
    'delete-branch-on-merge-off': () => '`delete_branch_on_merge` false',
    'outside-collaborator-write-access': () => 'write access or higher',
    'stale-pending-invitation': () => `pending, expired or older than ${INVITATION_MAX_AGE_DAYS} days`,
    'deploy-key-write-access': () => '`read_only` false',
    'default-branch-unprotected': () => '`protected` false',
    'workflow-token-permissive': (p) => `\`default_workflow_permissions\` ${p.default_workflow_permissions}, `
        + `\`can_approve_pull_request_reviews\` ${p.can_approve_pull_request_reviews}`,
    'secret-scanning-disabled': () => '`security_and_analysis.secret_scanning.status` disabled',
    'push-protection-disabled': () => '`security_and_analysis.secret_scanning_push_protection.status` disabled',
    'dependabot-security-updates-disabled': () => '`security_and_analysis.dependabot_security_updates.status` disabled',
    'webhook-tls-verification-disabled': () => '`insecure_ssl` 1'
};

/**
 * The listing answered 404, which also answers a token that may not read the
 * contents. A tree read in full that lists no workflow file shows there is none,
 * as does GitHub's answer for a repository with no commits.
 */
function confirmNoWorkflows(read, listing, values) {
    const known = values();
    if (!known.default_branch) return { files: [], unreadable: listing.reason };
    const tree = read(fillSource(TREE_SOURCE, known));
    if (tree.status === 409 && tree.message === 'Git Repository is empty.') return { files: [], none: true };
    if (!tree.ok) return { files: [], unreadable: tree.reason };
    if (tree.data.tree.some((entry) => WORKFLOW_PATH.test(entry.path))) return { files: [], unreadable: listing.reason };
    if (tree.data.truncated !== false) return { files: [], unreadable: 'the tree listing is truncated' };
    return { files: [], none: true };
}

/**
 * Read and parse every workflow file; `unparsed` holds each that could not be,
 * `unreadable` names the first of them or says why none was listed, and `none`
 * says the target has no workflow file.
 */
function readWorkflows(read, repoPath, values) {
    const listing = read(`${repoPath}/contents/.github/workflows`);
    if (!listing.ok) {
        return listing.status === 404 ? confirmNoWorkflows(read, listing, values) : { files: [], unreadable: listing.reason };
    }
    if (!Array.isArray(listing.data)) return { files: [], unreadable: 'the workflow directory listing is not a list' };
    if (listing.data.length >= DIRECTORY_LIMIT) return { files: [], unreadable: 'the workflow directory listing stops at 1,000 files' };
    const files = [];
    const unparsed = [];
    const entries = listing.data.filter((e) => e.type !== 'dir' && /\.ya?ml$/i.test(e.name));
    if (entries.length === 0) return { files: [], none: true };
    for (const entry of entries) {
        const answer = read(`${repoPath}/contents/${String(entry.path).split('/').map(encodeURIComponent).join('/')}`);
        try {
            if (!answer.ok) throw new Error(answer.reason);
            if (answer.data.encoding !== 'base64') throw new Error('the contents API did not return the file');
            const workflow = parseYaml(Buffer.from(answer.data.content, 'base64').toString('utf8'));
            if (!workflow?.on || typeof workflow.jobs !== 'object' || !workflow.jobs) throw new Error('no `on` and `jobs` found');
            files.push({ name: entry.name, workflow });
        } catch (err) {
            unparsed.push({ file: entry.name, reason: `could not be read: ${err.message}` });
        }
    }
    return { files, unparsed, unreadable: unparsed.length ? describeUnjudged(unparsed[0]) : null };
}

/**
 * Evaluate every registry check against the target.
 * @param {object} opts
 * @param {string} opts.target - `owner/name`
 * @param {{checks: object[]}} opts.registry
 * @param {(args: string[]) => {status: number, stdout: string, stderr: string, error?: Error}} [opts.run] - runs `gh`
 * @param {number} [opts.now] - the time ages are measured from
 * @param {function} [opts.read] - a reader that has already read some sources
 * @param {string} [opts.shapesPath] - the workflow shapes file
 */
function audit({ target, registry, run = runGh, now = Date.now(), read = createReader(run), shapesPath = SHAPES_PATH }) {
    const [owner, name] = target.split('/');
    const repoPath = fillSource('repos/{owner}/{repo}', { owner, repo: name });
    const values = () => {
        const answer = read(repoPath);
        return { owner, repo: name, org: owner, default_branch: answer.ok ? answer.data.default_branch : undefined };
    };
    let workflows;
    const ctx = {
        owner,
        base: repoPath,
        now,
        read,
        workflows: () => {
            workflows = workflows || readWorkflows(read, repoPath, values);
            return workflows;
        }
    };

    const evaluate = (check) => {
        const threat = check.id.startsWith(THREAT_PREFIX);
        const evaluator = threat ? threatEvaluator(check.condition) : EVALUATORS[check.id];
        if (!evaluator) return unverifiable('no evaluator for this check id');
        // Before the workflows are read: without the shapes nothing is judged, not even that there are none.
        let shapes;
        if (SHAPED_CHECKS.has(check.id)) {
            const file = readChecked(shapesPath, SHAPES_SCHEMA_PATH);
            const fault = file ? file.error : 'it is missing';
            if (fault) {
                // The files are read all the same, so that each is counted: none is judged (#4696).
                const { files, unparsed = [] } = ctx.workflows();
                return {
                    ...unverifiable(`the workflow shapes file ${path.basename(shapesPath)} could not be used: ${fault}`),
                    ...counted(0, files.length + unparsed.length)
                };
            }
            shapes = file.data.checks[check.id];
        }
        if (check.apiSource === WORKFLOWS_SOURCE && !threat) {
            if (!ctx.workflows().none) return evaluator(null, { ...ctx, shapes });
            // A check that counts its workflows counts none here (#4696).
            return { ...NOT_APPLICABLE, ...(SHAPED_CHECKS.has(check.id) && counted(0, 0)) };
        }
        const organizationOnly = check.apiSource.includes('{org}') || ORGANIZATION_ONLY_CHECKS.has(check.id);
        const needsRepo = organizationOnly || check.apiSource.includes('{default_branch}');
        if (needsRepo) {
            const repo = read(repoPath);
            if (!repo.ok) return unverifiable(repo.reason);
            if (organizationOnly) {
                const type = repo.data.owner?.type;
                if (type === 'User') return NOT_APPLICABLE;
                if (type !== 'Organization') return unverifiable('the owner type is not in the response');
            }
        }
        const endpoint = fillSource(check.apiSource, needsRepo ? values() : { owner, repo: name });
        // Judged on the filled path, so that no placeholder can spell one.
        const kept = threat && withheld(endpoint, check.condition.field);
        if (kept) return unverifiable(kept);
        const sourcePath = check.apiSource.split('?')[0];
        // A threat check's source can be any list, so it is read to its last page too.
        const unknownList = threat && !Object.hasOwn(LIST_SOURCES, sourcePath);
        const answer = read(endpoint, unknownList ? ANY_LIST : LIST_SOURCES[sourcePath]);
        if (!answer.ok && !namedNotConfigured(check.condition, answer)) return unverifiable(answer.reason);
        const result = answer.ok ? evaluator(answer.data, ctx) : FINDING;
        // A match stands; a registry check judges how whole its own answer is.
        const part = threat && result === PASS && partAnswer(endpoint, answer.data);
        if (part) return unverifiable(part);
        return result.status === 'finding' ? { ...result, ...offerFacts(check, answer.data) } : result;
    };

    /** What an offer of an automated finding needs beyond the registry (#4647). */
    const offerFacts = ({ id, remediation }, data) => {
        if (remediation?.kind !== 'automated') return {};
        return {
            current: CURRENT_VALUES[id]?.(data) ?? 'not recorded',
            ...(remediation.apiCall.path.includes('{default_branch}') && { defaultBranch: values().default_branch })
        };
    };

    const checks = registry.checks.map((check) => {
        try {
            return { id: check.id, ...evaluate(check) };
        } catch (err) {
            return { id: check.id, ...unverifiable(`could not be evaluated: ${err.message}`) };
        }
    });
    return { ok: true, target, checks };
}

// --- Report (#4646) ---

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const SEVERITY_ORDER = [...SEVERITIES, 'unrated'];
const severityOf = (check) => (SEVERITIES.includes(check.severity) ? check.severity : 'unrated');
const STATUSES = ['pass', 'finding', 'unverifiable', 'not-applicable'];
const capitalized = (word) => word[0].toUpperCase() + word.slice(1);

function remediationLines(remediation) {
    if (remediation?.apiCall) {
        const { method, path: endpoint, body } = remediation.apiCall;
        const sent = body ? ` with body \`${JSON.stringify(body)}\`` : '';
        return [`API call: \`${method} ${endpoint}\`${sent}${remediation.destructive ? ' (removes something)' : ''}`];
    }
    return remediation?.steps || ['no remediation is recorded'];
}

/** A found entry by name or id; a name is quoted, so it stays on its line. */
const entryLabel = ({ id, name }) => (name === undefined ? `id ${id}`
    : `${JSON.stringify(name)}${id === undefined ? '' : ` (id ${id})`}`);

const registeredIn = (registry) => new Map(registry.checks.map((check) => [check.id, check]));

/** The findings by the registry's severity, most severe first, each as `linesOf` gives it. */
function severityGroups(checks, registered, linesOf) {
    const findings = checks.filter((c) => c.status === 'finding');
    const groups = SEVERITY_ORDER.flatMap((severity) => {
        const group = findings.filter((finding) => severityOf(registered.get(finding.id) || {}) === severity);
        return group.length === 0 ? [] : [`### ${capitalized(severity)}`, '', ...group.flatMap(linesOf), ''];
    });
    return groups.length ? groups : ['None.', ''];
}

const orNone = (lines) => (lines.length ? lines : ['None.']);
const countLines = (checks) => STATUSES.map((status) => `- ${status}: ${checks.filter((c) => c.status === status).length}`);
// A reason quotes names from the repository, so it is kept to its own line.
const oneLine = (text) => String(text).replace(/[\r\n]+/g, ' ');
const notJudgedLines = ({ notJudged = [] }) => notJudged.map((entry) => `  - not judged: ${oneLine(describeUnjudged(entry))}`);
// A check that lists its workflows gives them in place of its reason, which joins them.
const unverifiableLines = (checks) => orNone(checks.filter((c) => c.status === 'unverifiable').flatMap((c) => {
    const head = `- \`${c.id}\`${classMark(c)}`;
    return c.notJudged ? [head, ...notJudgedLines(c)] : [`${head}: ${oneLine(c.reason)}`];
}));
const stepLines = (remediation) => remediationLines(remediation).map((line) => `  - ${line}`);

/** How many of the workflow files read each check that recognizes them vouches for (#4696). */
function workflowLines(checks) {
    const lines = checks.filter((c) => c.workflowCounts).map(({ id, workflowCounts: { recognizedSafe, notJudged } }) => (
        `- \`${id}\`: ${recognizedSafe} recognized as safe, ${notJudged} not judged`
    ));
    return lines.length ? ['## Workflow files', '', ...lines, ''] : [];
}

/**
 * The report of an audit envelope: the findings by the registry's severity, most
 * severe first, each with its remediation; the count per status; the workflow
 * counts; and every unverifiable check with its reason.
 */
function renderReport({ target, checks, threats, comparison }, registry) {
    const registered = registeredIn(registry);
    const entryLines = (finding) => [
        `- \`${finding.id}\`${classMark(finding)}`,
        ...(finding.items || []).map((entry) => `  - found: ${entryLabel(entry)}`),
        ...stepLines(registered.get(finding.id).remediation),
        ...notJudgedLines(finding)
    ];
    return [
        `# Security audit of ${target}`, '',
        ...openingLines(comparison, checks),
        '## Findings', '',
        ...severityGroups(checks, registered, entryLines),
        '## Counts', '',
        ...countLines(checks), '',
        ...workflowLines(checks),
        '## Unverifiable', '',
        ...unverifiableLines(checks), '',
        ...threatLines(threats)
    ].join('\n');
}

/** What the threat-checks file holds besides the checks evaluated (#4650). */
function threatLines(threats) {
    if (!threats) return [];
    const { error, refused, superseded, advisories } = threats;
    const notes = [
        ...(error ? [`- The threat-checks file \`${THREAT_FILE.join('/')}\` was not used: ${error.replace(/[\r\n]+/g, ' ')}`] : []),
        ...refused.map(({ id, reason }) => `- refused: ${JSON.stringify(id)}: ${reason}`),
        // A superseded id passed the id rules, so it needs no quoting.
        ...superseded.map(({ id, sourceUrl, coveredBy }) => `- superseded: \`${id}\` was not evaluated: \`${coveredBy}\` covers ${sourceUrl}`)
    ];
    const listed = advisories.map(({ threat, sourceUrl, added, lookAt }) => (
        `- ${threat} (${sourceUrl}, added ${added}): look at ${lookAt}`
    ));
    return [
        ...(notes.length ? ['## Threat checks', '', ...notes, ''] : []),
        ...(listed.length ? ['## Advisories', '', ...listed, ''] : [])
    ];
}

// --- Offers (#4647) ---

// The placeholder of a per-item call path and the part of an item that fills it.
const ITEM_PLACEHOLDERS = { username: 'name', invitation_id: 'id', key_id: 'id', hook_id: 'id' };

/** The part of an item a per-item remedy's call path takes. */
const itemFieldOf = (remediation) => {
    const placeholder = Object.keys(ITEM_PLACEHOLDERS).find((name) => remediation.apiCall.path.includes(`{${name}}`));
    return ITEM_PLACEHOLDERS[placeholder];
};

/** The registry call of one remedy, its path filled for the target, the branch and the item. */
function remedyCall({ apiCall }, { target, defaultBranch, value }) {
    const [owner, repo] = target.split('/');
    const values = { owner, repo, default_branch: defaultBranch };
    for (const name of Object.keys(ITEM_PLACEHOLDERS)) values[name] = value;
    return { ...apiCall, path: fillSource(apiCall.path, values) };
}

/**
 * The remedies to offer for an audit envelope: every finding whose remediation is
 * automated, most severe first, a per-item one once for each offending item that
 * holds what its call names.
 */
function offerList({ target, checks }, registry) {
    const registered = new Map(registry.checks.map((check) => [check.id, check]));
    const offers = checks.filter((c) => c.status === 'finding').flatMap((finding) => {
        const entry = registered.get(finding.id);
        const { id: check, remediation } = entry;
        if (remediation?.kind !== 'automated') return [];
        const offer = (value, itemFacts, previousOutcome = finding.previousOutcome) => ({
            check,
            severity: severityOf(entry),
            destructive: remediation.destructive,
            current: finding.current,
            newValue: remediation.newValue,
            ...(previousOutcome && { previousOutcome, firstSeen: finding.firstSeen }),
            ...itemFacts,
            apiCall: remedyCall(remediation, { target, defaultBranch: finding.defaultBranch, value })
        });
        if (!remediation.perItem) return [offer()];
        const field = itemFieldOf(remediation);
        // Each item has its own earlier outcome; an item new to the finding has none.
        const earlier = finding.previousItems && new Map(finding.previousItems.map(({ item, outcome }) => [item, outcome]));
        return (finding.items || []).filter((item) => fillsSegment(String(item[field] ?? '')))
            .map((item) => {
                const value = String(item[field]);
                const previousOutcome = earlier ? earlier.get(value) ?? null : finding.previousOutcome;
                return offer(value, { item: value, label: entryLabel(item) }, previousOutcome);
            });
    });
    const rank = (offer) => SEVERITY_ORDER.indexOf(offer.severity);
    return offers.sort((a, b) => rank(a) - rank(b));
}

// --- Remedies (#4647) ---

const REMEDY_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

/** The gh arguments and stdin of a registry call; a body goes as JSON on stdin. */
function buildRemedyRequest({ method, path: endpoint, body }) {
    if (!REMEDY_METHODS.includes(method) || !REST_PATH.test(endpoint)) {
        throw new Error(`not a call the script makes: ${method} ${endpoint}`);
    }
    const args = ['api', '--method', method, endpoint];
    return body ? { args: [...args, '--input', '-'], input: JSON.stringify(body) } : { args };
}

/** The refusals of a remedy that need no request: the check and `--item` as the registry has them. */
function refuseRemedy(id, check, item) {
    if (!check) return refusal(`${id} is not a check of the registry`, 'take the check from `offers`');
    const { kind, perItem, steps } = check.remediation || {};
    if (kind !== 'automated') {
        return refusal(`${id} has a manual remediation, so no call is made for it`,
            (steps || ['no remediation is recorded']).join(' '));
    }
    if (perItem && item === undefined) {
        return refusal(`${id} acts on one item: --item <name-or-id> is required`, 'take the item from `offers`');
    }
    if (!perItem && item !== undefined) return refusal(`${id} does not act per item: --item is not accepted`, 'leave --item out');
    return null;
}

/**
 * Make the registered call of one automated check once, for one offending item
 * of a per-item check, then read the check again. Nothing is retried.
 * @returns {object} the outcome, `remedy` being `fixed` or `failed`, or the
 *   refusal envelope when no call was made
 */
function applyRemedy({ target, check, item, run, now, read }) {
    const { remediation } = check;
    const readCheck = (reader) => audit({ target, registry: { checks: [check] }, run, now, read: reader }).checks[0];
    const finding = readCheck(read);
    if (finding.status !== 'finding') {
        const why = finding.reason ? `: ${finding.reason}` : '';
        return refusal(`${check.id} is not a current finding: its status is ${finding.status}${why}`,
            'run the audit again and take the check from `offers`');
    }
    const field = remediation.perItem ? itemFieldOf(remediation) : undefined;
    const holds = (entry, key, value) => entry[key] !== undefined && entry[key] !== null && String(entry[key]) === value;
    let value;
    if (field) {
        // Ids are numbers. For an item that has one, digits are read as the id only,
        // so a title or login that spells another id never selects its own item.
        const key = field === 'id' && /^\d+$/.test(item) ? 'id' : 'name';
        const matches = (finding.items || []).filter((entry) => holds(entry, key, item));
        if (matches.length > 1) {
            return refusal(`--item "${item}" names more than one offending item: ${matches.map(entryLabel).join(', ')}`,
                'name one of them by its id');
        }
        if (matches.length === 0 || (matches[0][field] ?? null) === null) {
            return refusal(`--item "${item}" names no offending item of ${check.id}`, 'run the audit again and take the item from `offers`');
        }
        value = String(matches[0][field]);
    }

    let apiCall;
    let request;
    try {
        apiCall = remedyCall(remediation, { target, defaultBranch: finding.defaultBranch, value });
        request = buildRemedyRequest(apiCall);
    } catch (err) {
        return refusal(`the call of ${check.id} could not be built: ${err.message}`, 'update the framework, then run the audit again');
    }
    const outcome = (remedy, error) => ({
        ok: true, target, check: check.id, ...(field && { item }), apiCall, remedy, ...(error && { error })
    });
    const answer = run(request.args, request.input);
    if (answer.error || answer.status !== 0) {
        const { cause, message, missing } = classifyFailure(answer);
        // A call that was sent and got no answer may still have taken effect.
        const unknown = answer.error && !missing ? '; it may have been applied' : '';
        return outcome('failed', `${cause} (${apiCall.method} ${apiCall.path})${message ? `: ${message}` : ''}${unknown}`);
    }

    const after = readCheck(createReader(run));
    const itemGone = field && after.status === 'finding' && !after.items.some((entry) => holds(entry, field, value));
    if (after.status === 'pass' || itemGone) return outcome('fixed');
    return outcome('failed', after.status === 'unverifiable'
        ? `the call was accepted, but the setting could not be re-read: ${after.reason}`
        : 'the call was accepted, but the setting still reads as a finding');
}

/** Every finding no remedy is offered for, with its steps. */
function manualFindings({ checks }, registry) {
    const registered = new Map(registry.checks.map((check) => [check.id, check]));
    return checks.filter((c) => c.status === 'finding')
        .map((c) => registered.get(c.id))
        .filter((check) => check.remediation?.kind !== 'automated')
        .map((check) => ({ check: check.id, steps: check.remediation?.steps || [] }));
}

/** The closing counts: an offer neither fixed nor failed was skipped. */
const outcomeCounts = ({ offered, manual, fixed, failed }) => ({ fixed, skipped: offered - fixed - failed, failed, manual });

const COUNT_FLAGS = ['--offered', '--manual', '--fixed', '--failed'];

/** The `--summary` envelope, or the refusal of counts that cannot be one run's. */
function summarize({ positional, flags }) {
    const given = COUNT_FLAGS.map((flag) => flags[flag]);
    if (positional.length || !given.every((value) => /^\d+$/.test(value ?? ''))) {
        return refusal(USAGE, 'give --summary the four counts as whole numbers, and nothing else');
    }
    const [offered, manual, fixed, failed] = given.map(Number);
    if (fixed + failed > offered) return refusal(USAGE, 'fixed and failed cannot exceed offered');
    const counts = outcomeCounts({ offered, manual, fixed, failed });
    const line = Object.entries(counts).map(([name, count]) => `${capitalized(name)}: ${count}.`).join(' ');
    return { ok: true, counts, summary: line };
}

// --- Findings document (#4648) ---

const REVIEW_DIRECTORY = ['Construction', 'Security-Reviews'];
// GitHub reads a name in any case, so one repository has one file of each kind a day.
const reviewStem = (target) => target.replace('/', '-').toLowerCase();
const RECORD_NAME = /^\.tmp-secure-repo-[0-9a-f]+\.json$/;
const OUTCOMES = ['fixed', 'failed'];

const scratchName = (extension) => `.tmp-secure-repo-${crypto.randomBytes(4).toString('hex')}.${extension}`;
const offerKey = (check, item) => JSON.stringify([check, item ?? null]);

/** The local day of a time, as YYYY-MM-DD. */
const dayOf = (time) => {
    const day = new Date(time);
    const two = (n) => String(n).padStart(2, '0');
    return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
};

/**
 * Keep what the findings document is rendered from until `--save`. The checks
 * hold no secret: each was reduced where it was read (#4646). `refuseTarget`
 * let no permission but admin through.
 */
function keepRecord(projectDir, { target, checks, threats, comparison, unread }, offers, time, threatChecks) {
    const record = scratchName('json');
    const kept = {
        target, date: dayOf(time), permission: 'admin', checks, offers: offers.map(({ check, item }) => ({ check, item })),
        // The registry holds no threat check, so the document takes these from here.
        threatChecks: threatChecks.map(({ id, severity, remediation }) => ({ id, severity, remediation })),
        // As the audit found the file, which may have changed by the time of the save.
        threats,
        // Likewise the prior envelope, which the save may replace.
        comparison,
        unread
    };
    try {
        fs.writeFileSync(path.join(projectDir, record), JSON.stringify(kept), { flag: 'wx' });
    } catch (err) {
        const stayed = removeLeftover(path.join(projectDir, record));
        return { saveError: `the run record could not be written: ${err.message}${stayed ? `; ${stayed}` : ''}` };
    }
    return { record };
}

/** The `kept` run record of that name, or the refusal. */
function readRecord(projectDir, name) {
    if (!RECORD_NAME.test(name)) return refusal(`"${name}" is not a run record`, 'give the `record` of the audit');
    try {
        const kept = JSON.parse(fs.readFileSync(path.join(projectDir, name), 'utf8'));
        // The target and date become the file name, so neither can hold a path.
        const sound = typeof kept?.target === 'string' && TARGET_PATTERN.test(kept.target) && /^\d{4}-\d{2}-\d{2}$/.test(kept.date)
            && Array.isArray(kept.offers) && Array.isArray(kept.checks)
            && kept.checks.every((c) => typeof c?.id === 'string' && STATUSES.includes(c.status));
        if (!sound) throw new Error('it does not hold an audit');
        return { kept };
    } catch (err) {
        return refusal(`the run record ${name} could not be read: ${err.message}`, 'run the audit again');
    }
}

/** The `outcomes` `--outcome` gave, by offer, or the refusal of one that names none. */
function readOutcomes(values, offers) {
    const offered = new Set(offers.map((offer) => offerKey(offer?.check, offer?.item)));
    const outcomes = new Map();
    for (const value of values) {
        const [outcome, check, ...rest] = value.split(':');
        const item = rest.length ? rest.join(':') : undefined;
        if (!OUTCOMES.includes(outcome) || !offered.has(offerKey(check, item))) {
            return refusal(`--outcome "${value}" names no offer of this run`,
                'give <fixed|failed>:<check-id>, with :<item> exactly when the offer has an item');
        }
        outcomes.set(offerKey(check, item), outcome);
    }
    return { offered, outcomes };
}

/**
 * How a finding of a run ended: `of(item)`, and `perItem`, each entry with its
 * outcome, where the remedy acts on one item at a time.
 */
function findingOutcomes({ id, items = [] }, remediation, { offered, outcomes }) {
    const automated = remediation?.kind === 'automated';
    const of = (item) => {
        if (!automated) return 'manual';
        const key = offerKey(id, item);
        return offered.has(key) ? outcomes.get(key) || 'skipped' : 'not offered';
    };
    if (!(automated && remediation.perItem && items.length)) return { of };
    const field = itemFieldOf(remediation);
    const perItem = items.map((entry) => {
        const item = String(entry[field] ?? '');
        return { entry, item, outcome: of(item) };
    });
    return { of, perItem };
}

/** The findings document of a run record: names and ids only, as the report. */
function renderDocument({ target, date, permission, checks, threatChecks = [], threats, comparison }, { offered, outcomes }, registry) {
    const registered = registeredIn({ checks: [...registry.checks, ...threatChecks] });
    const entryLines = (finding) => {
        const { id, items = [] } = finding;
        const { remediation } = registered.get(id) || {};
        const { of, perItem } = findingOutcomes(finding, remediation, { offered, outcomes });
        const head = [`- \`${id}\`${classMark(finding)}`, ...stepLines(remediation)];
        if (perItem) return [...head, ...perItem.map(({ entry, outcome }) => `  - found: ${entryLabel(entry)}: ${outcome}`)];
        return [...head, ...items.map((entry) => `  - found: ${entryLabel(entry)}`), `  - outcome: ${of()}`, ...notJudgedLines(finding)];
    };
    return [
        `# Security review of ${target}`, '',
        ...openingLines(comparison, checks),
        `- Date: ${date}`,
        `- Target: ${target}`,
        `- Account permission: ${permission}`, '',
        '## Counts', '',
        ...countLines(checks), '',
        '## Findings', '',
        ...severityGroups(checks, registered, entryLines),
        '## Unverifiable', '',
        ...unverifiableLines(checks), '',
        '## Passed', '',
        ...orNone(checks.filter((c) => c.status === 'pass').map((c) => `- \`${c.id}\``)), '',
        ...threatLines(threats)
    ].join('\n');
}

// The outcome of a finding with several items: the first of these any item had.
const OUTCOME_RANK = ['failed', 'skipped', 'not offered', 'fixed'];

/**
 * What a later run compares with (#4649): every check with its status and, for a
 * finding, its first-seen date and remedy outcome. No label is kept. A finding
 * this run could not read, `unread`, stays with what it had recorded (#4664),
 * one left out of the run after the others.
 */
function savedEnvelope({ target, date, checks, threatChecks = [], unread = [] }, given, registry) {
    const registered = registeredIn({ checks: [...registry.checks, ...threatChecks] });
    const held = new Map(unread.map((was) => [was.id, was]));
    const inRun = new Set(checks.map((check) => check.id));
    const saved = (check) => {
        const { id, status, firstSeen = date } = check;
        if (status !== 'finding') return held.get(id) || { id, status };
        const { of, perItem } = findingOutcomes(check, registered.get(id)?.remediation, given);
        if (!perItem) return { id, status, firstSeen, outcome: of() };
        const outcome = OUTCOME_RANK.find((ranked) => perItem.some((one) => one.outcome === ranked));
        const items = perItem.filter(({ item }) => fillsSegment(item)).map(({ item, outcome }) => ({ item, outcome }));
        return { id, status, firstSeen, outcome, items };
    };
    return { version: 1, target, date, checks: [...checks.map(saved), ...unread.filter((was) => !inRun.has(was.id))] };
}

/** The envelope as written, or a throw: one that fails its schema could not be compared with. */
function envelopeText(envelope) {
    const schema = JSON.parse(fs.readFileSync(ENVELOPE_SCHEMA_PATH, 'utf8'));
    const broken = schemaError(envelope, schema, schema);
    if (broken) throw new Error(`the envelope fails its schema: ${broken}`);
    return `${JSON.stringify(envelope, null, 2)}\n`;
}

/** Remove a scratch file; the reason when it stays. */
function removeFile(file) {
    try {
        fs.rmSync(file, { force: true });
        return null;
    } catch (err) {
        return `${path.basename(file)} could not be removed: ${err.message}`;
    }
}

// A failed write may or may not have created its file.
const removeLeftover = (file) => (fs.existsSync(file) ? removeFile(file) : null);

/** What the file at a path holds: null when there is none. Throws when it cannot be read. */
function readIfPresent(file, encoding) {
    try {
        return fs.readFileSync(file, encoding);
    } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
        throw err;
    }
}

/**
 * The target the document at a path names in its header: null when there is no
 * file, empty when it names none. Throws when the file cannot be read.
 */
function documentTarget(file) {
    const text = readIfPresent(file, 'utf8');
    return text === null ? null : /^- Target: (\S+)\r?$/m.exec(text)?.[1] ?? '';
}

/**
 * The target the envelope at a path names: null when there is no file, or none
 * that can be parsed, which the audit named and treated as absent. Throws when
 * the file cannot be read.
 */
function envelopeTarget(file) {
    const text = readIfPresent(file, 'utf8');
    if (text === null) return null;
    try {
        const { target } = JSON.parse(text.replace(/^\uFEFF/, ''));
        return typeof target === 'string' ? target : null;
    } catch {
        return null;
    }
}

/**
 * Put each scratch file at its name: all of them, or what was there before is
 * put back. Throws with the cause, naming any file that could not be.
 */
function placeAll(directory, scratches) {
    const placed = [];
    try {
        for (const { scratch, name } of scratches) {
            const file = path.join(directory, name);
            const previous = readIfPresent(file);
            fs.renameSync(scratch, file);
            placed.push({ file, name, previous });
        }
    } catch (err) {
        const stuck = placed.filter(({ file, previous }) => {
            try {
                if (previous === null) fs.rmSync(file);
                else fs.writeFileSync(file, previous);
                return false;
            } catch {
                return true;
            }
        });
        if (!stuck.length) throw err;
        const named = stuck.map(({ name }) => [...REVIEW_DIRECTORY, name].join('/')).join(', ');
        throw new Error(`${err.message}; ${named} was written and could not be put back`);
    }
}

/**
 * Run `write` while no other save writes the files of `stem`. Targets that join
 * to one file name would otherwise both see no file, and the later rename
 * replace the other's review (#4662). A lock a stopped run left is removed by
 * hand.
 */
function whileLocked(directory, stem, write) {
    const name = `.tmp-secure-repo-lock-${stem}`;
    const lock = path.join(directory, name);
    try {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(lock, '', { flag: 'wx' });
    } catch (err) {
        if (err.code === 'EEXIST' && fs.existsSync(lock)) {
            return refusal(`another save is writing the files of ${stem}`,
                `save the run record again; if no save is running, first remove ${[...REVIEW_DIRECTORY, name].join('/')}`);
        }
        return refusal(`the findings document could not be written: ${err.message}`,
            'resolve that cause, then save the run record again');
    }
    const written = write();
    const stayed = removeFile(lock);
    if (!stayed) return written;
    const named = [...REVIEW_DIRECTORY, stayed].join('/');
    return written.ok ? { ...written, warning: named } : { ...written, error: `${written.error}; ${named}` };
}

/**
 * Write the document and the envelope over any of the same day and target, both
 * whole or neither. Two targets can join to one file name, so a file that is
 * not of this target is left as it is.
 */
function writeReview(projectDir, { target, date }, renderDocumentText, renderEnvelope) {
    const stem = `${date}-${reviewStem(target)}`;
    const directory = path.join(projectDir, ...REVIEW_DIRECTORY);
    return whileLocked(directory, stem, () => writeFiles(directory, stem, target, renderDocumentText, renderEnvelope));
}

function writeFiles(directory, stem, target, renderDocumentText, renderEnvelope) {
    const relative = (name) => [...REVIEW_DIRECTORY, name].join('/');
    const files = [
        {
            name: `${stem}.md`, extension: 'md', holds: 'review', targetOf: documentTarget, render: renderDocumentText,
            unnamed: 'holds no review that names its target'
        },
        { name: `${stem}.json`, extension: 'json', holds: 'envelope', targetOf: envelopeTarget, render: renderEnvelope }
    ];
    const scratches = [];
    try {
        for (const { name, holds, targetOf, unnamed } of files) {
            const held = targetOf(path.join(directory, name));
            if (held !== null && held.toLowerCase() !== target.toLowerCase()) {
                const what = held ? `holds the ${holds} of ${held}` : unnamed;
                return refusal(`${relative(name)} ${what}, so it was not replaced with that of ${target}`,
                    `move that file, and any other of ${stem}, elsewhere, then save the run record again`);
            }
        }
        const rendered = files.map((file) => ({ ...file, text: file.render() }));
        for (const { name, extension, text } of rendered) {
            const scratch = path.join(directory, scratchName(extension));
            scratches.push({ scratch, name });
            fs.writeFileSync(scratch, text, { flag: 'wx' });
        }
        placeAll(directory, scratches);
    } catch (err) {
        const stayed = scratches.map(({ scratch }) => removeLeftover(scratch)).filter(Boolean);
        const failed = `the findings document could not be written: ${err.message}`;
        const again = 'resolve that cause, then save the run record again';
        return stayed.length
            ? refusal(`${failed}; ${stayed.map(relative).join('; ')}`, `remove that file by hand, ${again}`)
            : refusal(failed, again);
    }
    return { ok: true, saved: true, path: relative(files[0].name), envelope: relative(files[1].name) };
}

// gh fills these placeholders with the repository of the directory it runs in.
const PROJECT_REPO = 'repos/{owner}/{repo}';
const NO_PROJECT_REPO = /unable to expand placeholder[^]*(no git remotes found|not a git repository)/;

// The hosts an address of a GitHub repository can name.
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com']);

/** The `owner/name` a remote address names on GitHub, or null. */
function githubRepository(address) {
    const scheme = address.includes('://');
    // `user@host:path` is git's short form of ssh; with a slash first it is a local path.
    const colon = address.indexOf(':');
    const slash = address.indexOf('/');
    if (!scheme && (colon < 1 || (slash >= 0 && slash < colon))) return null;
    let url;
    try {
        url = new URL(scheme ? address : `ssh://${address.slice(0, colon)}/${address.slice(colon + 1)}`);
    } catch {
        return null;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (!GITHUB_HOSTS.has(url.hostname.toLowerCase()) || parts.length !== 2) return null;
    const repository = `${parts[0]}/${parts[1].replace(/\.git$/, '')}`;
    return TARGET_PATTERN.test(repository) ? repository : null;
}

/** Each push address `git remote -v` lists, with the name of its remote. */
const pushRemotes = (listing) => listing.split(/\r?\n/).flatMap((line) => {
    const tab = line.indexOf('\t');
    const end = line.lastIndexOf(' (push)');
    return tab > 0 && end > tab ? [{ name: line.slice(0, tab), address: line.slice(tab + 1, end) }] : [];
});

/** The listing `--remotes` reads from standard input, or why there is none. */
function readListing(given, readInput) {
    if (!given) return { listing: '', why: '--remotes was not given' };
    try {
        return { listing: String(readInput()), why: 'the listing names none' };
    } catch (err) {
        return { listing: '', why: err.message };
    }
}

/**
 * The statement the user answers before the document is written, or null: no
 * repository it can be pushed to is public, or the project has none. gh reads
 * one repository of the directory; each push address of the remotes is read too,
 * on github.com whatever GH_HOST names, and one that cannot be judged is asked
 * about.
 */
function publicationRisk(run, target, remotes) {
    const read = createReader(run);
    // `githubRepository` accepts addresses of github.com only.
    const readPushed = createReader(run, 'github.com');
    const visibilityOf = (endpoint, reader = read) => {
        const answer = reader(endpoint);
        const visibility = answer.ok ? answer.data?.visibility : undefined;
        return {
            answer,
            isPublic: visibility === 'public',
            isHidden: visibility === 'private' || visibility === 'internal',
            why: answer.ok ? 'the response holds no visibility' : answer.reason
        };
    };
    const publishes = `committing this document would publish the open findings of ${target}`;
    const ifPublic = (unknown) => `${unknown}. If it is public, ${publishes}.`;

    const own = visibilityOf(PROJECT_REPO);
    if (!own.answer.ok && NO_PROJECT_REPO.test(own.answer.message || '')) return null;
    if (own.isPublic) return `The project's own repository is public: ${publishes}.`;
    if (!own.isHidden) return ifPublic(`The visibility of the project's own repository could not be read (${own.why})`);

    const { listing, why } = remotes();
    const pushed = pushRemotes(listing);
    if (!pushed.length) {
        return `The project's push remotes could not be listed (${why}), so a repository it pushes to may be public. If one is, ${publishes}.`;
    }
    for (const { name, address } of pushed) {
        // Neither statement quotes the address, which can hold a token.
        const repository = githubRepository(address);
        if (!repository) return ifPublic(`The remote ${name} is not a GitHub repository address, so its visibility could not be read`);
        const [owner, repo] = repository.split('/');
        const remote = visibilityOf(fillSource('repos/{owner}/{repo}', { owner, repo }), readPushed);
        if (remote.isPublic) return `The project can push to ${repository} (remote ${name}), which is public: ${publishes}.`;
        if (!remote.isHidden) return ifPublic(`The visibility of ${repository} (remote ${name}) could not be read (${remote.why})`);
    }
    return null;
}

/** `--discard`: drop the run record of a document that is not to be written. */
function discardRecord(projectDir, name) {
    if (!RECORD_NAME.test(name)) return refusal(`"${name}" is not a run record`, 'give the `record` of the audit');
    const stayed = removeFile(path.join(projectDir, name));
    return stayed ? refusal(`the run record ${stayed}`, 'remove the file by hand') : { ok: true, discarded: true };
}

/** `--save`: render the run record with its outcomes, write the document, drop the record. */
function saveDocument({ run, projectDir, registryPath, name, values, accepted, remotes }) {
    const record = readRecord(projectDir, name);
    if (!record.kept) return record;
    const given = readOutcomes(values, record.kept.offers);
    if (!given.outcomes) return given;
    const loaded = loadRegistry(registryPath);
    if (!loaded.registry) return loaded;
    const risk = accepted ? null : publicationRisk(run, record.kept.target, remotes);
    if (risk) return { ok: true, saved: false, confirm: risk };
    const written = writeReview(projectDir, record.kept,
        () => renderDocument(record.kept, given, loaded.registry),
        () => envelopeText(savedEnvelope(record.kept, given, loaded.registry)));
    const stayed = written.ok && removeFile(path.join(projectDir, name));
    const warning = [written.warning, stayed].filter(Boolean).join('; ');
    return warning ? { ...written, warning } : written;
}

// --- Project threat checks (#4650) ---

const THREAT_FILE = [...REVIEW_DIRECTORY, 'threat-checks.json'];

/** Whether the name after the prefix is kebab-case. */
const namesThreat = (id) => id.slice(THREAT_PREFIX.length).split('-').every((word) => /^[a-z0-9]+$/.test(word));

// The JSON Schema keywords the validator reads; the first five say nothing to check.
const SCHEMA_KEYWORDS = new Set([
    '$schema', '$id', '$defs', 'title', 'description',
    '$ref', 'type', 'const', 'enum', 'pattern', 'minLength', 'minItems', 'items',
    'required', 'properties', 'additionalProperties', 'oneOf'
]);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isType = (value, type) => {
    if (type === 'object') return isObject(value);
    if (type === 'array') return Array.isArray(value);
    return type === 'null' ? value === null : typeof value === type;
};

/**
 * Where a value breaks a schema, or null. The script needs no package (#4645),
 * so it reads the keywords the threat-checks schema uses, and throws on another
 * rather than pass what that one would reject.
 */
function schemaError(value, schema, root, at = '') {
    const unknown = Object.keys(schema).find((keyword) => !SCHEMA_KEYWORDS.has(keyword));
    if (unknown) throw new Error(`the schema uses ${unknown}, which the script does not read`);
    const fail = (what) => `${at || '/'} ${what}`;
    if (schema.$ref) return schemaError(value, root.$defs[schema.$ref.replace('#/$defs/', '')], root, at);
    const types = [schema.type || []].flat();
    if (types.length && !types.some((type) => isType(value, type))) return fail(`must be ${types.join(' or ')}`);
    if ('const' in schema && value !== schema.const) return fail(`must be ${JSON.stringify(schema.const)}`);
    if (schema.enum && !schema.enum.includes(value)) return fail(`must be one of ${schema.enum.join(', ')}`);
    if (typeof value === 'string') {
        if (value.length < (schema.minLength || 0)) return fail('is empty');
        if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return fail('does not have the required form');
    }
    if (Array.isArray(value) && value.length < (schema.minItems || 0)) return fail('holds too few entries');
    let parts = [];
    if (Array.isArray(value) && schema.items) parts = value.map((item, i) => [item, schema.items, `${at}/${i}`]);
    if (isObject(value)) {
        const properties = schema.properties || {};
        const missing = (schema.required || []).find((name) => !Object.hasOwn(value, name));
        if (missing) return fail(`lacks ${missing}`);
        // `additionalProperties` refuses any other name, or is the schema of its value.
        const others = schema.additionalProperties;
        const extra = Object.keys(value).find((name) => !Object.hasOwn(properties, name));
        if (extra !== undefined && others === false) return fail(`must not hold ${JSON.stringify(extra)}`);
        parts = Object.keys(value).flatMap((name) => {
            const part = Object.hasOwn(properties, name) ? properties[name] : others;
            return isObject(part) ? [[value[name], part, `${at}/${name}`]] : [];
        });
    }
    for (const [part, partSchema, where] of parts) {
        const broken = schemaError(part, partSchema, root, where);
        if (broken) return broken;
    }
    if (!schema.oneOf) return null;
    const matching = schema.oneOf.filter((option) => !schemaError(value, option, root, at)).length;
    return matching === 1 ? null : fail('must match exactly one of its alternatives');
}

/** Why data cannot be used as what the schema at `schemaPath`, or its `definition`, describes, or null. */
function unfit(data, schemaPath, definition) {
    try {
        const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
        const broken = schemaError(data, definition ? schema.$defs[definition] : schema, schema);
        return broken ? `it fails its schema: ${broken}` : null;
    } catch (err) {
        return `it could not be checked against its schema: ${err.message}`;
    }
}

/**
 * A JSON file that a schema describes: its `data` and `text`,
 * the `error` that keeps it from being used, or null when there is none.
 */
function readChecked(file, schemaPath) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (err) {
        const absent = err.code === 'ENOENT' || err.code === 'ENOTDIR';
        return absent ? null : { error: `it could not be read: ${err.code || err.message}` };
    }
    let data;
    try {
        data = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
        // A parse error quotes the file.
        return { error: 'it is not valid JSON' };
    }
    const error = unfit(data, schemaPath);
    return error ? { error } : { data, text };
}

const readThreatFile = (projectDir) => readChecked(path.join(projectDir, ...THREAT_FILE), THREAT_SCHEMA_PATH);

/** Each threat check: to be evaluated, superseded by a shipped one, or refused with its reason. */
function sortThreatChecks({ checks = [], advisories = [] }, registry) {
    const shipped = new Set(registry.checks.map((check) => check.id));
    const coveredBy = new Map(registry.checks.flatMap(({ id, coversSources = [] }) => coversSources.map((url) => [url, id])));
    const seen = new Set();
    const sorted = { checks: [], refused: [], superseded: [], advisories };
    for (const [index, check] of checks.entries()) {
        const { id, sourceUrl } = check;
        let reason = null;
        if (shipped.has(id)) reason = 'the id is that of a shipped check';
        else if (!id.startsWith(THREAT_PREFIX)) reason = `the id lacks the ${THREAT_PREFIX} prefix`;
        // The id goes into commands, so it holds nothing a shell reads.
        else if (!namesThreat(id)) reason = 'the id is not lowercase letters, digits and single hyphens';
        else if (seen.has(id)) reason = 'an earlier threat check has the same id';
        seen.add(id);
        if (reason) sorted.refused.push({ id, reason });
        // `index` is the entry's place in the file, for its removal.
        else if (coveredBy.has(sourceUrl)) sorted.superseded.push({ id, sourceUrl, coveredBy: coveredBy.get(sourceUrl), index });
        else sorted.checks.push(check);
    }
    return sorted;
}

/**
 * The project's threat checks to merge over the registry, and what the envelope
 * says of the rest; null when there is no file. The file is only read.
 */
function loadThreatChecks(projectDir, registry) {
    const file = readThreatFile(projectDir);
    if (!file) return null;
    const { checks, refused, superseded, advisories } = sortThreatChecks(file.data || {}, registry);
    const named = superseded.map(({ id, sourceUrl, coveredBy }) => ({ id, sourceUrl, coveredBy }));
    return { checks, threats: { ...(file.error && { error: file.error }), refused, superseded: named, advisories } };
}

/** JSON in the layout of `text`: its byte order mark, indent, line breaks and final line break. */
function inLayoutOf(text, data) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const indent = /\n([ \t]+)/.exec(text)?.[1];
    const body = JSON.stringify(data, null, indent).replace(/\n/g, eol);
    return `${text.startsWith('\uFEFF') ? '\uFEFF' : ''}${body}${text.endsWith('\n') ? eol : ''}`;
}

/**
 * Write the threat-checks file, the whole of it or nothing, in the layout of its
 * earlier `text` when it had one. Returns why it was not changed, or null.
 */
function writeThreatFile(projectDir, data, text) {
    const target = path.join(projectDir, ...THREAT_FILE);
    const scratch = path.join(path.dirname(target), scratchName('json'));
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const written = text === undefined ? `${JSON.stringify(data, null, 2)}\n` : inLayoutOf(text, data);
        fs.writeFileSync(scratch, written, { flag: 'wx' });
        fs.renameSync(scratch, target);
        return null;
    } catch (err) {
        const stayed = removeLeftover(scratch);
        return `${THREAT_FILE.join('/')} was not changed: ${err.message}${stayed ? `; ${stayed}` : ''}`;
    }
}

/**
 * `--remove-threat`: delete one superseded entry from the threat-checks file,
 * on the user's Remove. No other entry can be removed, and an audit never does.
 */
function removeThreatCheck({ projectDir, registryPath, id }) {
    const loaded = loadRegistry(registryPath);
    if (!loaded.registry) return loaded;
    const relative = THREAT_FILE.join('/');
    const file = readThreatFile(projectDir);
    if (!file?.data) {
        return refusal(`${relative} was not changed: ${file ? file.error : 'there is no file'}`,
            'resolve that cause, then run the audit again');
    }
    const entry = sortThreatChecks(file.data, loaded.registry).superseded.find((s) => s.id === id);
    if (!entry) {
        return refusal(`"${id}" is not a superseded threat check, so it was not removed`, 'take the id from `threats.superseded`');
    }
    const kept = { ...file.data, checks: file.data.checks.filter((_, index) => index !== entry.index) };
    const failed = writeThreatFile(projectDir, kept, file.text);
    if (failed) return refusal(failed, 'resolve that cause, then remove the entry again');
    return { ok: true, removed: id, path: relative };
}

// --- Threat update (#4651) ---

// How far back a source that was never read is read.
const FIRST_READ_DAYS = 30;

const utcDayOf = (time) => new Date(time).toISOString().slice(0, 10);

/**
 * The last-read date of a source recorded at `time`: the day before, in UTC. A
 * source can date its items in a zone behind UTC, and the search ran before the
 * record, so an item dated that day or later can appear after it was read. The
 * next update takes those days again.
 */
const readThrough = (time) => utcDayOf(time - DAY_MS);

/**
 * The answer to `--threats`: no search within 24 hours of the recorded update,
 * else the registry's sources to search, each `since` its last-read date, or,
 * marked `neverRead`, 30 days back when it has none. A recorded time further ahead than 24 hours is
 * not a recent one, so it blocks no search. Nor is there a search over a file
 * that cannot be used: its dates are unknown, and no update could be recorded.
 */
function planThreatUpdate(projectDir, { threatSources = [], getAllowlist = [] }, now) {
    const file = readThreatFile(projectDir);
    if (file?.error) {
        const reason = `the threat update was skipped: ${THREAT_FILE.join('/')} was not used: ${file.error}`;
        return { ok: true, search: false, reason };
    }
    const { lastUpdate, lastRead = {} } = file?.data || {};
    if (lastUpdate !== undefined && Math.abs(now - Date.parse(lastUpdate)) < DAY_MS) {
        const reason = `the threat update was skipped: the last one was at ${lastUpdate}, less than 24 hours ago`;
        return { ok: true, search: false, lastUpdate, reason };
    }
    const first = utcDayOf(now - FIRST_READ_DAYS * DAY_MS);
    // `neverRead` has no date to keep: until it is read, its `since` moves with each update.
    const sources = threatSources.map(({ id, name, url }) => ({
        id, name, url, since: lastRead[id] ?? first, ...(lastRead[id] === undefined && { neverRead: true })
    }));
    // What a candidate check may read, which the session cannot otherwise know (#4652).
    return { ok: true, search: true, sources, apiSources: getAllowlist };
}

/** The list `flag` reads from standard input, named `what`, or the refusal. */
function readList(readInput, flag, what) {
    const fix = `give ${flag} a JSON list of the ${what} on standard input`;
    let list;
    try {
        list = JSON.parse(String(readInput()).replace(/^\uFEFF/, ''));
    } catch (err) {
        // A parse error quotes the text.
        const why = err instanceof SyntaxError ? 'it is not valid JSON' : err.message;
        return refusal(`the ${what} could not be read: ${why}`, fix);
    }
    return Array.isArray(list) ? { list } : refusal(`the ${what} are not a list`, fix);
}

// What every candidate says of its threat (#4652).
const CANDIDATE_TEXT = [['sourceUrl', 'a source URL'], ['added', 'an added date'], ['threat', 'a threat statement']];

/** A threat with no API-readable condition: it names no source, condition or remediation. */
const isAdvisory = (candidate) => !['apiSource', 'condition', 'remediation'].some((key) => Object.hasOwn(candidate, key));

/** Why one candidate is not acceptable beside what `held` holds, or null. */
function candidateRefusal(candidate, held, registry) {
    if (!isObject(candidate)) return 'it is not an object';
    const missing = CANDIDATE_TEXT.find(([field]) => typeof candidate[field] !== 'string' || !candidate[field].trim());
    if (missing) return `it lacks ${missing[1]} (\`${missing[0]}\`)`;
    if (isAdvisory(candidate)) {
        // The next update reads the day before the last one again, so an item can come twice.
        // Only the same statement at the same address is refused: one item can describe more
        // than one threat, so a rewording is the user's to tell (`heldAtTheirAddresses`).
        const twice = held.advisories.some((a) => a.sourceUrl === candidate.sourceUrl && a.threat === candidate.threat);
        return unfit(candidate, THREAT_SCHEMA_PATH, 'advisory') || (twice ? 'the advisory is already held' : null);
    }
    if (candidate.remediation?.kind !== 'manual') return 'its remediation is not `manual`';
    // The whole endpoint: fetched text can add nothing to a listed one.
    if (!registry.getAllowlist?.includes(candidate.apiSource)) return 'its API source is not a GET endpoint on the shipped allowlist';
    const misshapen = unfit(candidate, THREAT_SCHEMA_PATH, 'check');
    if (misshapen) return misshapen;
    // The rules of ids and covered sources, by the sorting an audit does of the file with it added.
    const before = sortThreatChecks({ checks: held.checks }, registry);
    const after = sortThreatChecks({ checks: [...held.checks, candidate] }, registry);
    if (after.refused.length > before.refused.length) return after.refused.at(-1).reason;
    return after.superseded.length > before.superseded.length
        ? `the shipped check ${after.superseded.at(-1).coveredBy} covers its source`
        : null;
}

/**
 * The candidates of a `--threats` update, each acceptable beside the file's
 * `data` and the candidates before it, or `refused` under its id, else its
 * source URL, else its place in the list, with the reason.
 */
function sortCandidates(data, candidates, registry) {
    const held = { checks: [...(data.checks || [])], advisories: [...(data.advisories || [])] };
    const sorted = { checks: [], advisories: [], refused: [] };
    for (const [index, candidate] of candidates.entries()) {
        const reason = candidateRefusal(candidate, held, registry);
        if (reason) {
            const name = [candidate?.id, candidate?.sourceUrl].find((value) => typeof value === 'string' && value);
            sorted.refused.push({ candidate: name ?? `entry ${index + 1}`, reason });
            continue;
        }
        const kind = isAdvisory(candidate) ? 'advisories' : 'checks';
        held[kind].push(candidate);
        sorted[kind].push(candidate);
    }
    return sorted;
}

/**
 * The statements the file's `data` holds at the address of one of `offered`, by
 * address. They are kept off the advisories, which are recorded as returned.
 */
function heldAtTheirAddresses(data, offered) {
    return [...new Set(offered.map(({ sourceUrl }) => sourceUrl))]
        .map((sourceUrl) => ({
            sourceUrl,
            threats: (data.advisories || []).filter((a) => a.sourceUrl === sourceUrl).map((a) => a.threat)
        }))
        .filter(({ threats }) => threats.length);
}

/**
 * `--check-candidates`: which candidates on standard input may be offered to the
 * user, and in `heldAtAddress` what the file holds at their advisories'
 * addresses. Nothing is written, and the record checks what it is given again.
 */
function checkCandidates({ projectDir, registryPath, readInput }) {
    const loaded = loadRegistry(registryPath);
    if (!loaded.registry) return loaded;
    const given = readList(readInput, '--check-candidates', 'candidates');
    if (!given.list) return given;
    const file = readThreatFile(projectDir);
    if (file?.error) {
        return refusal(`no candidate was checked: ${THREAT_FILE.join('/')} was not used: ${file.error}`,
            'resolve that cause, then check the candidates again');
    }
    const data = file?.data || {};
    const sorted = sortCandidates(data, given.list, loaded.registry);
    const heldAtAddress = heldAtTheirAddresses(data, sorted.advisories);
    return { ok: true, ...sorted, ...(heldAtAddress.length && { heldAtAddress }) };
}

/**
 * `--record-threats`: add the accepted checks and advisories to the threat-checks file, advance
 * its last-update time, whether or not there are any, and the last-read date of
 * each source that answered. Every other source of the registry is `failed`: one
 * with a date keeps it, so the next update reads it from there. When none answered
 * there was no update: nothing is written.
 */
function recordThreatUpdate({ projectDir, registryPath, answered, accepted, now }) {
    const loaded = loadRegistry(registryPath);
    if (!loaded.registry) return loaded;
    const sources = loaded.registry.threatSources || [];
    const unknown = answered.find((id) => !sources.some((source) => source.id === id));
    if (unknown !== undefined) {
        return refusal(`"${unknown}" is not a threat source of the registry`, 'give --answered the `id` of a source that --threats listed');
    }
    const failedSources = sources.filter(({ id }) => !answered.includes(id)).map(({ id, name }) => ({ id, name }));
    if (!answered.length) {
        // A candidate cannot come from a search of no source, and is not dropped in silence.
        if (accepted.length) return refusal('candidates were accepted, but no source answered', 'give --answered each source that was read');
        const reason = 'no source could be reached, so nothing was written and the last-update time is unchanged';
        return { ok: true, recorded: false, reason, failed: failedSources };
    }
    const relative = THREAT_FILE.join('/');
    const file = readThreatFile(projectDir);
    if (file?.error) return refusal(`${relative} was not changed: ${file.error}`, 'resolve that cause, then run --threats again');
    const data = file?.data || { version: 1 };
    // Checked again here, so nothing unacceptable is written whatever is passed in (#4652).
    const sorted = sortCandidates(data, accepted, loaded.registry);
    if (sorted.refused.length) {
        const named = sorted.refused.map(({ candidate, reason }) => `${JSON.stringify(candidate)}: ${reason}`);
        return refusal(`${relative} was not changed: refused ${named.join('; ')}`,
            'correct or leave out those candidates, then record again');
    }
    const lastUpdate = new Date(now).toISOString();
    const lastRead = { ...data.lastRead, ...Object.fromEntries(answered.map((id) => [id, readThrough(now)])) };
    const added = Object.fromEntries(['checks', 'advisories'].filter((kind) => sorted[kind].length)
        .map((kind) => [kind, [...(data[kind] || []), ...sorted[kind]]]));
    const next = { ...data, lastUpdate, lastRead, ...added };
    const broken = unfit(next, THREAT_SCHEMA_PATH);
    if (broken) return refusal(`${relative} was not changed: with the accepted candidates ${broken}`, 'correct them, then record again');
    const failed = writeThreatFile(projectDir, next, file?.text);
    if (failed) return refusal(failed, 'resolve that cause, then record again');
    return { ok: true, recorded: true, path: relative, lastUpdate, added: accepted.length, failed: failedSources };
}

// --- Comparison with the prior run (#4649) ---

/** The class of a check by its status in the prior run and now. */
function changeClass(before, now) {
    if (before === undefined) return 'not previously checked';
    if (now === 'finding') return before === 'finding' ? 'persisting' : 'new';
    if (now === 'unverifiable') return before === 'unverifiable' ? 'unchanged' : 'newly unverifiable';
    // A finding that no longer applies is gone too.
    return before === 'finding' ? 'resolved' : 'unchanged';
}

/**
 * The status the prior run had a check at, undefined when it did not check it.
 * An entry with a first-seen date is a finding, or one kept unread (#4664): it
 * is that finding again once its check is read.
 */
function statusBefore(was, now) {
    if (!was?.firstSeen) return was?.status;
    if (now !== 'unverifiable') return 'finding';
    return was.leftOut ? undefined : was.status;
}

/**
 * The checks of a run compared with the saved envelope of the run before it,
 * each with its class, and the `comparison`: the prior date and the counts.
 * `unread` holds each finding the envelope recorded whose check this run did not
 * read, for the saved envelope (#4664), `leftOut` when the run did not hold it.
 * With no prior envelope the checks stay as they are and `since` is null.
 */
function compareRuns(checks, prior) {
    if (!prior) return { checks, comparison: { since: null } };
    const before = new Map(prior.checks.map((check) => [check.id, check]));
    const classed = checks.map((check) => {
        const was = before.get(check.id);
        const name = changeClass(statusBefore(was, check.status), check.status);
        // What a persisting finding keeps of the runs before it.
        const history = name === 'persisting' && {
            firstSeen: was.firstSeen, previousOutcome: was.outcome, ...(was.items && { previousItems: was.items })
        };
        return { ...check, class: name, ...history };
    });
    const count = (name) => classed.filter((check) => check.class === name).length;
    const comparison = { since: prior.date, new: count('new'), resolved: count('resolved'), persisting: count('persisting') };
    // Only a finding has a first-seen date, so it marks one however long ago it was read.
    const held = new Map(checks.map((check) => [check.id, check.status]));
    const unread = prior.checks.filter((was) => was.firstSeen && (held.get(was.id) ?? 'unverifiable') === 'unverifiable')
        .map(({ id, firstSeen, outcome, items }) => ({
            id, status: 'unverifiable', firstSeen, outcome, ...(items && { items }), ...(!held.has(id) && { leftOut: true })
        }));
    return { checks: classed, comparison, unread };
}

/**
 * The lines the report and the document open with: what changed since the prior
 * run, and each check it resolved.
 */
function openingLines(comparison, checks) {
    if (!comparison) return [];
    const { since, resolved, persisting, unusable = [] } = comparison;
    const line = since
        ? `Since ${since}: ${comparison.new} new, ${resolved} resolved, ${persisting} persisting`
        : 'First review of this target';
    const gone = checks.filter((check) => check.class === 'resolved').map((check) => `- resolved: \`${check.id}\``);
    const ignored = unusable.map(({ file, reason }) => (
        `- The saved envelope \`${file}\` was not used: ${reason.replace(/[\r\n]+/g, ' ')}`
    ));
    const notes = [...ignored, ...gone];
    return [line, '', ...(notes.length ? [...notes, ''] : [])];
}

/** A check's class after its id, with the history of a persisting one; one that did not change needs none. */
const classMark = ({ class: name, firstSeen, previousOutcome }) => {
    if (!name || name === 'unchanged') return '';
    return previousOutcome ? ` (${name}, first seen ${firstSeen}, previously ${previousOutcome})` : ` (${name})`;
};

/**
 * The saved `envelope` of the latest day for the target that can be used, or
 * null, and each later one that cannot be, as `unusable`: it is treated as absent.
 */
function priorEnvelope(projectDir, target) {
    const directory = path.join(projectDir, ...REVIEW_DIRECTORY);
    const relative = REVIEW_DIRECTORY.join('/');
    const suffix = `-${reviewStem(target)}.json`;
    const unusable = [];
    let names;
    try {
        names = fs.readdirSync(directory);
    } catch (err) {
        const absent = err.code === 'ENOENT' || err.code === 'ENOTDIR';
        if (!absent) unusable.push({ file: relative, reason: `it could not be read: ${err.code || err.message}` });
        return { envelope: null, unusable };
    }
    const dated = names.filter((name) => /^\d{4}-\d{2}-\d{2}-/.test(name) && name.slice(10) === suffix).sort().reverse();
    for (const name of dated) {
        const file = readChecked(path.join(directory, name), ENVELOPE_SCHEMA_PATH);
        if (file?.error) unusable.push({ file: `${relative}/${name}`, reason: file.error });
        // Two targets can share a file name: only an envelope of this one counts.
        else if (file && file.data.target.toLowerCase() === target.toLowerCase()) return { envelope: file.data, unusable };
    }
    return { envelope: null, unusable };
}

// --- Refusals (#4644) ---

const TARGET_PATTERN = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

// The keys of a repository answer's permissions block and the role each one
// grants, highest first.
const PERMISSIONS = [['admin', 'admin'], ['maintain', 'maintain'], ['push', 'write'], ['triage', 'triage'], ['pull', 'read']];

const refusal = (error, fix) => ({ ok: false, error, fix });

/** The refusal of an argument that is not `<owner/name>` shaped, made before any request. */
const refuseShape = (argument) => (TARGET_PATTERN.test(argument) ? null : refusal(
    `"${argument}" is not a repository name: expected <owner/name>`,
    'name the target as <owner/name>, for example octocat/Hello-World'
));

/**
 * Refuse when gh is missing or holds no credentials GitHub accepts. Any other
 * failure to read the account is not one of those: the target read reports it.
 * @returns {object|null} the refusal envelope, or null to go on
 */
function refuseGh(read) {
    const answer = read('user');
    if (answer.missing) {
        return refusal('gh is not installed: no `gh` command was found',
            'install the GitHub CLI (https://cli.github.com), then run `gh auth login`');
    }
    if (answer.unauthenticated) {
        return refusal('gh is not authenticated: GitHub accepted no credentials from it',
            'run `gh auth login`; if GH_TOKEN or GITHUB_TOKEN is set, correct or unset it first');
    }
    return null;
}

/**
 * Read the target once and refuse it unless the account holds admin on it.
 * @returns {object|null} the refusal envelope, or null to run the checks
 */
function refuseTarget(read, target) {
    const [owner, repo] = target.split('/');
    const answer = read(fillSource('repos/{owner}/{repo}', { owner, repo }));
    const permissions = answer.ok ? answer.data?.permissions : undefined;
    if (answer.status === 404) {
        return refusal(`${target} was not found, or is not visible to this account`,
            'check the spelling of the name, and with `gh auth status` which account gh is using');
    }
    if (!answer.ok) {
        return refusal(`the permission on ${target} could not be read: ${answer.reason}`,
            'resolve that cause, then run the command again');
    }
    if (permissions?.admin === true) return null;
    const held = PERMISSIONS.find(([key]) => permissions?.[key] === true);
    return refusal(
        `admin permission on ${target} is required; the account holds ${held ? held[1] : 'no permission'}`,
        'ask an owner of the repository for the Admin role, or name a repository you administer'
    );
}

/** The target of a run with no argument: `.gh-pmu.json` `repositories[0]`. */
function configuredTarget(projectDir) {
    const fix = 'name the target as <owner/name>';
    let repository;
    try {
        repository = JSON.parse(fs.readFileSync(path.join(projectDir, '.gh-pmu.json'), 'utf8')).repositories?.[0];
    } catch (err) {
        return refusal(`no target: .gh-pmu.json could not be read: ${err.message}`, fix);
    }
    if (typeof repository !== 'string' || !TARGET_PATTERN.test(repository)) {
        return refusal('no target: .gh-pmu.json repositories[0] is not a repository name', fix);
    }
    return { target: repository };
}

const USAGE = 'usage: secure-repo.js [<owner/name>] [[--report-only] [--no-save] | --remedy <check-id> [--item <name-or-id>]]'
    + ' | --summary --offered <n> --manual <n> --fixed <n> --failed <n>'
    + ' | --save <record> [--outcome <fixed|failed>:<check-id>[:<item>]]... [--remotes] [--accept-public]'
    + ' | --discard <record>'
    + ' | --remove-threat <id>'
    + ' | [<owner/name>] --threats'
    + ' | --check-candidates'
    + ' | --record-threats [--answered <source-id>]... [--accepted]';
const BARE_FLAGS = ['--report-only', '--no-save', '--summary', '--remotes', '--accept-public', '--threats', '--check-candidates',
    '--record-threats', '--accepted'];
const VALUE_FLAGS = ['--remedy', '--item', '--discard', '--remove-threat', '--save', '--outcome', '--answered', ...COUNT_FLAGS];
// Flags that do one thing with their value, and take no other argument.
const LONE_FLAGS = ['--discard', '--remove-threat'];
const SAVE_FLAGS = ['--save', '--outcome', '--remotes', '--accept-public'];
const RECORD_FLAGS = ['--record-threats', '--answered', '--accepted'];

/** The flags and the other arguments, or the refusal envelope. */
function parseArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        if (BARE_FLAGS.includes(argv[i])) {
            flags[argv[i]] = true;
            continue;
        }
        if (!VALUE_FLAGS.includes(argv[i])) {
            positional.push(argv[i]);
            continue;
        }
        const flag = argv[i];
        const value = argv[++i];
        const repeatable = flag === '--outcome' || flag === '--answered';
        if (value === undefined || value.startsWith('--') || (!repeatable && flag in flags)) {
            return refusal(USAGE, `give ${flag} one value`);
        }
        flags[flag] = repeatable ? [...(flags[flag] || []), value] : value;
    }
    const lone = LONE_FLAGS.find((flag) => flag in flags);
    if (lone && (positional.length || Object.keys(flags).length > 1)) {
        return refusal(USAGE, `give ${lone} with its ${lone === '--discard' ? 'record' : 'id'} and nothing else`);
    }
    if ('--threats' in flags && Object.keys(flags).length > 1) return refusal(USAGE, 'give --threats with a target or alone');
    if ('--check-candidates' in flags && (positional.length || Object.keys(flags).length > 1)) {
        return refusal(USAGE, 'give --check-candidates alone, its candidates on standard input');
    }
    const recording = '--record-threats' in flags;
    if (recording && (positional.length || Object.keys(flags).some((flag) => !RECORD_FLAGS.includes(flag)))) {
        return refusal(USAGE, 'give --record-threats with its --answered values and --accepted, nothing else');
    }
    if (!recording && RECORD_FLAGS.some((flag) => flag in flags)) return refusal(USAGE, 'give --answered and --accepted only with --record-threats');
    const saving = '--save' in flags;
    if (saving && (positional.length || Object.keys(flags).some((flag) => !SAVE_FLAGS.includes(flag)))) {
        return refusal(USAGE, 'give --save with its --outcome values, --remotes and --accept-public, nothing else');
    }
    if (!saving && SAVE_FLAGS.some((flag) => flag in flags)) return refusal(USAGE, 'give --outcome, --remotes and --accept-public only with --save');
    if ('--item' in flags && !('--remedy' in flags)) return refusal(USAGE, 'give --item only with --remedy');
    if ('--remedy' in flags && ['--report-only', '--no-save'].some((flag) => flag in flags)) {
        return refusal(USAGE, 'give --report-only and --no-save to the audit, not to --remedy');
    }
    const counting = COUNT_FLAGS.some((flag) => flag in flags);
    const auditing = ['--report-only', '--no-save', '--remedy'].some((flag) => flag in flags);
    if ('--summary' in flags ? auditing : counting) return refusal(USAGE, 'give the counts with --summary alone');
    return { positional, flags };
}

/** @returns {{target: string}|object} the target the arguments name, or the refusal envelope */
function resolveTarget(argv, projectDir) {
    if (argv.length > 1) return refusal(USAGE, 'name one target, or none');
    if (argv.length === 1) return refuseShape(argv[0]) || { target: argv[0] };
    return configuredTarget(projectDir);
}

// --- CLI ---

/** The `registry` of checks at a path, or the refusal. */
function loadRegistry(registryPath) {
    try {
        const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
        if (!Array.isArray(registry.checks) || !registry.checks.every((c) => typeof c?.apiSource === 'string')) {
            throw new Error('no checks array of checks, each with an apiSource');
        }
        return { registry };
    } catch (err) {
        return { ok: false, error: `the check registry could not be read: ${err.message}` };
    }
}

function main(argv, {
    run = runGh, now, registryPath = REGISTRY_PATH, shapesPath = SHAPES_PATH, projectDir = process.cwd(),
    write = (s) => process.stdout.write(s), readInput = () => fs.readFileSync(0, 'utf8')
} = {}) {
    const emit = (envelope) => write(`${JSON.stringify(envelope, null, 2)}\n`);
    const stop = (envelope) => { emit(envelope); return 1; };

    const parsed = parseArgs(argv);
    if (!parsed.flags) return stop(parsed);
    if (parsed.flags['--summary']) {
        const summary = summarize(parsed);
        emit(summary);
        return summary.ok ? 0 : 1;
    }
    if ('--save' in parsed.flags) {
        const { '--save': name, '--outcome': values = [], '--accept-public': accepted } = parsed.flags;
        const remotes = () => readListing(parsed.flags['--remotes'], readInput);
        const saved = saveDocument({ run, projectDir, registryPath, name, values, accepted, remotes });
        emit(saved);
        return saved.ok ? 0 : 1;
    }
    if ('--discard' in parsed.flags) {
        const discarded = discardRecord(projectDir, parsed.flags['--discard']);
        emit(discarded);
        return discarded.ok ? 0 : 1;
    }
    if ('--remove-threat' in parsed.flags) {
        const removed = removeThreatCheck({ projectDir, registryPath, id: parsed.flags['--remove-threat'] });
        emit(removed);
        return removed.ok ? 0 : 1;
    }
    if ('--check-candidates' in parsed.flags) {
        const sorted = checkCandidates({ projectDir, registryPath, readInput });
        emit(sorted);
        return sorted.ok ? 0 : 1;
    }
    if ('--record-threats' in parsed.flags) {
        const given = parsed.flags['--accepted'] ? readList(readInput, '--accepted', 'accepted checks') : { list: [] };
        const recorded = given.list ? recordThreatUpdate({
            projectDir, registryPath, answered: parsed.flags['--answered'] || [], accepted: given.list, now: now ?? Date.now()
        }) : given;
        emit(recorded);
        return recorded.ok ? 0 : 1;
    }
    const { '--remedy': remedyId, '--item': item } = parsed.flags;
    const resolved = resolveTarget(parsed.positional, projectDir);
    if (!resolved.target) return stop(resolved);
    const { target } = resolved;
    const loaded = loadRegistry(registryPath);
    if (!loaded.registry) return stop(loaded);
    const { registry } = loaded;
    const check = registry.checks.find((c) => c.id === remedyId);
    const unfit = remedyId === undefined ? null : refuseRemedy(remedyId, check, item);
    if (unfit) return stop(unfit);
    const read = createReader(run);
    const blocked = refuseGh(read) || refuseTarget(read, target);
    if (blocked) return stop(blocked);
    if (parsed.flags['--threats']) {
        emit(planThreatUpdate(projectDir, registry, now ?? Date.now()));
        return 0;
    }
    if (remedyId !== undefined) {
        const outcome = applyRemedy({ target, check, item, run, now, read });
        emit(outcome);
        return outcome.remedy === 'fixed' ? 0 : 1;
    }
    const project = loadThreatChecks(projectDir, registry);
    const threatChecks = project?.checks || [];
    // One list of checks: the shipped ones, then the project's threat checks.
    const merged = { ...registry, checks: [...registry.checks, ...threatChecks] };
    const audited = audit({ target, registry: merged, now, read, shapesPath });
    // Read before anything is written, so a same-day run compares with the file it replaces.
    const prior = priorEnvelope(projectDir, target);
    const compared = compareRuns(audited.checks, prior.envelope);
    const comparison = { ...compared.comparison, ...(prior.unusable.length && { unusable: prior.unusable }) };
    const envelope = { ...audited, checks: compared.checks, comparison, ...(project && { threats: project.threats }) };
    const offers = parsed.flags['--report-only'] ? [] : offerList(envelope, merged);
    emit({
        ...envelope,
        report: renderReport(envelope, merged),
        offers,
        manual: manualFindings(envelope, merged),
        ...(!parsed.flags['--no-save']
            && keepRecord(projectDir, { ...envelope, unread: compared.unread }, offers, now ?? Date.now(), threatChecks))
    });
    return 0;
}

module.exports = {
    audit, compareRuns, main, parseYaml,
    safeStepOf, safeContextOf, unsafeStepOf, unsafeExpressionOf, isUntrustedPath, UNTRUSTED, expressionsIn
};

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
