// Rubrical Works (c) 2026
/**
 * @framework-script 0.127.0
 * depends-on.js — Parse a sub-issue body's `**Depends on:** #N, #M` line into
 * dependency edges (#3127, PRD Concurrent-Work Story 1.10)
 *
 * `--nonstop` and `--concurrent` remove the per-member STOP where a human
 * would notice a wrong order, so the parent needs an explicit graph rather
 * than heuristics. `/create-backlog` and `/add-story` author the line; this
 * reads it.
 *
 * A `**Blocked by:** #N` line is read the same way (#4191); a body carrying
 * several such lines gets the union of their edges, and is `none` only when
 * every line says `none`.
 *
 * The line's value is `none` or a comma-separated list of `#N` references.
 * A parenthetical note on an entry is ignored (`#12 (shares helpers)`),
 * nested parentheses included (#4278), and so is prose after the list's
 * first sentence break (`#12 (note). Until #12 lands, …`) — except that an
 * issue the prose names and the list does not is an invalid entry
 * (`named only in prose`), so it is reported rather than dropped.
 *
 * One hard rule: an entry that cannot be read as a valid member dependency —
 * malformed (`#abc`, `Story 1.1`, a bare `3126`), a self-reference, or a
 * number outside the member set — yields NO edge plus a warning, and is
 * recorded in `invalid` so `isSatisfied` can never report the member ready.
 * Dropping it silently would make an unreadable dependency look like none.
 *
 * A missing line is `found: false` with no warning: it is the state of every
 * issue authored before the line existed, not an error.
 *
 * Pure over its inputs: no gh, no disk.
 */

// #4191: `**Blocked by:**` is a synonym. review-references.js already counts
// a `Blocked by` line as a dependency, so /work ordering and /review-issue
// Step 3a read it too — one form review accepts is one form work honors.
// Every such line in a body is read; their edges are unioned. A line counts
// in any case, bold or not, colon inside or outside the bold (`**Blocked
// By:**`, `**Blocked by**:`, `Blocked by:`), but only at the start of a line
// with a colon: a phrase inside a sentence is prose, not a declaration. A
// Markdown list marker (`-`, `*`, `+`, `1.`, `1)`) and its space may come
// first (#4204): `- **Blocked by:** #12` is the same declaration in a list.
// A non-bold line must also carry a `#N` or say `none` (see
// matchDependencyLine). A line inside a fenced code block is an example, not
// a declaration: it is skipped (checkbox-scan.js computeFenceMask).
// review-references.js asks isDependencyLine rather than keeping a grammar of
// its own, so the line it warns about is the line /work orders by.
// LINE_PREFIX_RE takes the indent and list marker (one regex with an optional
// marker group would nest quantifiers); DEP_LINE_RE reads the rest. Its group
// 1 is the optional bold (backreferenced so it closes), group 2 the kind,
// group 3 the value.
const LIST_PREFIX_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const INDENT_RE = /^[ \t]*/;
const DEP_LINE_RE = /^(\*\*)?(depends on|blocked by)(?::\1|\1:)[ \t]*(.*)$/i;
const KIND_LABEL = { 'depends on': 'Depends on', 'blocked by': 'Blocked by' };
const REF_RE = /^#([1-9]\d*)$/;
/** An issue reference anywhere in a value (no `g` flag: `.test` keeps no state). */
const NUMBER_REF_RE = /(^|[^\w/&#])#[1-9]\d*\b/;

/**
 * A value with its parenthetical notes removed (#4278). Parentheses are
 * matched by depth, so a note holding its own — `(whose `(default)` marker
 * changes)` — goes whole; a single-pass `\([^)]*\)` stopped at the inner `)`
 * and left the rest on the entry. A `(` never closed is not a note: it and
 * what follows are kept, so the entry still reads as malformed.
 *
 * @param {string} value
 * @returns {string}
 */
function stripNotes(value) {
  const s = String(value);
  let out = '';
  let depth = 0;
  let openAt = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') {
      if (depth === 0) openAt = i;
      depth++;
    } else if (ch === ')' && depth > 0) {
      depth--;
    } else if (depth === 0) {
      out += ch;
    }
  }
  return depth > 0 ? out + s.slice(openAt) : out;
}

/**
 * The dependency list a line's value declares (#4278): its notes stripped,
 * then cut at the first sentence break — a `.` before whitespace or the end.
 * What follows is prose (`#12 (note). Until #12 lands, …`), and split on
 * commas it became malformed entries. A `.` inside a word (`Story 1.1`) is
 * no break, so such an entry is still read, and rejected.
 *
 * @param {string} value
 * @returns {string}
 */
function dependencyList(value) {
  return splitDependencyValue(value).list;
}

/**
 * The value split at its first sentence break: the list, and the prose after
 * it (notes stripped from both). The prose is never read as entries, but an
 * issue it names is reported (see proseRefs), never dropped silently.
 *
 * @param {string} value
 * @returns {{list: string, prose: string}}
 */
function splitDependencyValue(value) {
  const stripped = stripNotes(value);
  const m = stripped.match(/\.(?=\s|$)/);
  if (!m) return { list: stripped.trim(), prose: '' };
  return { list: stripped.slice(0, m.index).trim(), prose: stripped.slice(m.index + 1).trim() };
}

/**
 * The offset in a raw value of the list's first sentence break (#4287): the
 * `.` splitDependencyValue ends the list at, found outside notes with
 * stripNotes's depth walk, so a `.` inside `(see v1.2. later)` is no break.
 * A `(` never closed is not a note, as in stripNotes: what follows it is
 * still searched. -1 when there is no break.
 *
 * @param {string} value
 * @returns {number}
 */
function listBreakOffset(value) {
  const s = String(value);
  let depth = 0;
  let openAt = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') {
      if (depth === 0) openAt = i;
      depth++;
    } else if (ch === ')' && depth > 0) {
      depth--;
    } else if (depth === 0 && ch === '.' && /^(\s|$)/.test(s.slice(i + 1, i + 2))) {
      return i;
    }
  }
  if (depth > 0) {
    const rest = s.slice(openAt).search(/\.(?=\s|$)/);
    if (rest >= 0) return openAt + rest;
  }
  return -1;
}

/** Every `#N` in prose, in order, once each; `#200` is never read as `#20`. */
const PROSE_REF_RE = /(?:^|[^\w/&#])#([1-9]\d*)(?![\w])/g;

function proseRefs(prose) {
  const out = [];
  for (const m of String(prose).matchAll(PROSE_REF_RE)) {
    const n = Number(m[1]);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Whether a value says `none` (notes and trailing prose ignored).
 *
 * @param {string} value
 * @returns {boolean}
 */
function isNoneValue(value) {
  return /^none$/i.test(dependencyList(value));
}

/**
 * The default non-bold value test: `none` or a value carrying `#N`.
 *
 * @param {string} value
 * @returns {boolean}
 */
function isIssueDependencyValue(value) {
  return isNoneValue(value) || NUMBER_REF_RE.test(value);
}

/**
 * One line read as a dependency declaration, or null. Fences are the
 * caller's concern: this sees one line, not the body around it.
 * story-dependency-inference.js reads PRD story lines through this too
 * (#4203), so one grammar serves issue bodies and stories.
 *
 * @param {string} line - A trailing `\r` is ignored.
 * @param {{acceptValue?: function(string): boolean}} [opts]
 *   `acceptValue` decides whether a NON-bold line's value makes it a
 *   declaration; the default is isIssueDependencyValue. A bold line is a
 *   declaration whatever it returns.
 * @returns {?{prefix: string, kind: string, value: string}}
 */
function matchDependencyLine(line, opts = {}) {
  const l = String(line).replace(/\r$/, '');
  const prefix = (l.match(LIST_PREFIX_RE) || l.match(INDENT_RE))[0];
  const m = l.slice(prefix.length).match(DEP_LINE_RE);
  if (!m) return null;
  // Bold is the declaration form: its value is always read, so a prose
  // value is a malformed entry. A non-bold line is a declaration only when
  // its value is `none` or carries an issue reference — `Blocked by: the CI
  // outage` is prose, and reading it would leave the member never ready.
  const acceptValue = typeof opts.acceptValue === 'function' ? opts.acceptValue : isIssueDependencyValue;
  if (!m[1] && !acceptValue(m[3])) return null;
  return { prefix, kind: KIND_LABEL[m[2].toLowerCase()], value: m[3] };
}

/**
 * Whether parseDependsOn reads this line, outside a fenced block, as a
 * dependency declaration.
 *
 * @param {string} line
 * @returns {boolean}
 */
function isDependencyLine(line) {
  return matchDependencyLine(line) !== null;
}

/**
 * Every dependency line outside fenced blocks, in body order.
 *
 * @param {string} body
 * @returns {{lines: string[], found: Array<{index: number, prefix: string, kind: string, value: string}>}}
 *   `lines` is the body split on `\n` (a `\r` kept), `index` points into it.
 */
function dependencyLines(body) {
  const { computeFenceMask } = require('./checkbox-scan.js');
  const lines = body.split('\n');
  const bare = lines.map((l) => l.replace(/\r$/, ''));
  const mask = computeFenceMask(bare);
  const found = [];
  bare.forEach((l, index) => {
    if (mask[index]) return;
    const m = matchDependencyLine(l);
    if (m) found.push({ index, ...m });
  });
  return { lines, found };
}

/**
 * @param {string} body - Issue body.
 * @param {{self?: number, members?: number[]}} [opts]
 *   `self` is the issue's own number (self-reference check). `members` is the
 *   set a dependency must belong to; omitted → membership is not checked,
 *   reported as `membershipChecked: false`.
 * @returns {{found: boolean, none: boolean, edges: number[],
 *   invalid: Array<{entry: string, reason: string}>, warnings: string[],
 *   membershipChecked: boolean}}
 */
function parseDependsOn(body, opts = {}) {
  const members = Array.isArray(opts.members) ? new Set(opts.members) : null;
  const result = {
    found: false,
    none: false,
    edges: [],
    invalid: [],
    warnings: [],
    membershipChecked: members !== null,
  };
  if (typeof body !== 'string') return result;

  const { found } = dependencyLines(body);
  if (found.length === 0) return result;
  result.found = true;

  const label = opts.self ? `#${opts.self}` : 'this issue';
  let allNone = true;
  for (const { kind, value: rawValue } of found) {
    const { list: value, prose } = splitDependencyValue(rawValue);
    const isNone = /^none$/i.test(value);
    const entries = isNone || value === '' ? [] : value.split(',').map((raw) => raw.trim());
    // #4278: an issue the prose after the list names, and the list does not,
    // may be a dependency written as a sentence. It is reported, never read
    // as an edge and never dropped silently.
    const listed = entries.map((e) => (e.match(REF_RE) || [])[1]).filter(Boolean).map(Number);
    const unlisted = proseRefs(prose).filter((n) => !listed.includes(n) && n !== opts.self);
    if (isNone && unlisted.length === 0) continue;
    allNone = false;

    const reject = (entry, reason) => {
      result.invalid.push({ entry, reason });
      result.warnings.push(`${label}: ${kind} entry ${JSON.stringify(entry)} is ${reason} — no edge recorded; not treated as satisfied.`);
    };

    if (value === '') reject('', 'empty');

    for (const entry of entries) {
      const ref = entry.match(REF_RE);
      if (!ref) { reject(entry, 'malformed'); continue; }
      const n = Number(ref[1]);
      if (opts.self && n === opts.self) { reject(entry, 'self-reference'); continue; }
      if (members && !members.has(n)) { reject(entry, 'non-member'); continue; }
      if (!result.edges.includes(n)) result.edges.push(n);
    }
    for (const n of unlisted) reject(`#${n}`, 'named only in prose');
  }
  result.none = allNone;
  return result;
}

/**
 * Whether every dependency is done. Any invalid entry makes the answer
 * false, whatever else is done — an unreadable dependency is unknown, not
 * absent.
 *
 * @param {{edges: number[], invalid: Array}} parsed - parseDependsOn result.
 * @param {Set<number>} done
 * @returns {boolean}
 */
function isSatisfied(parsed, done) {
  if (parsed.invalid.length > 0) return false;
  return parsed.edges.every((n) => done.has(n));
}

/** The issue number an unreadable entry starts with (`#12 whose …`), if any. */
const LEADING_REF_RE = /^#([1-9]\d*)(?![\w])/;

/**
 * The numbers a member must be ORDERED after (#4278): its edges, plus the
 * number leading each malformed entry (`#12 whose marker changes`), its own
 * excepted. Those entries stay in `invalid`, so the member is never treated
 * as satisfied; this only keeps it from running ahead of what they name.
 * buildGraph and topo-order.js both read edges through this, so they agree.
 *
 * @param {{edges: number[], invalid: Array<{entry: string, reason: string}>}} parsed
 * @param {number} [self]
 * @returns {number[]}
 */
function orderingEdges(parsed, self) {
  const named = parsed.invalid
    .filter((i) => i.reason === 'malformed')
    .map((i) => (i.entry.match(LEADING_REF_RE) || [])[1])
    .filter(Boolean)
    .map(Number)
    .filter((n) => n !== self);
  return [...new Set([...parsed.edges, ...named])];
}

/**
 * The numbers the prose after a member's list names (#4278): its
 * `named only in prose` entries. Prose does not say which way a dependency
 * runs (`#C depends on this issue`), so these are SOFT ordering edges —
 * applied through addSoftEdges, which skips one that would close a cycle.
 *
 * @param {{invalid: Array<{entry: string, reason: string}>}} parsed
 * @returns {number[]}
 */
function proseEdges(parsed) {
  return parsed.invalid
    .filter((i) => i.reason === 'named only in prose')
    .map((i) => Number(i.entry.slice(1)));
}

/**
 * Add soft ordering edges to a graph, in member order, skipping any whose
 * target is not in the graph and any that would close a cycle with the edges
 * already there. A skipped edge is warned, naming both members.
 *
 * @param {Object<number, number[]>} edges - mutated
 * @param {Array<[number, number[]]>} soft - [member, targets] pairs
 * @returns {string[]} warnings
 */
function addSoftEdges(edges, soft) {
  const reaches = (from, to) => {
    const seen = new Set();
    const stack = [from];
    while (stack.length > 0) {
      const n = stack.pop();
      if (n === to) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(...(edges[n] || []));
    }
    return false;
  };
  const warnings = [];
  for (const [n, targets] of soft) {
    for (const t of targets) {
      if (!(t in edges) || edges[n].includes(t)) continue;
      if (reaches(t, n)) {
        warnings.push(`#${n}: ordering it after #${t}, which its Depends on prose names, would form a cycle — not applied; #${n} stays unresolved.`);
        continue;
      }
      edges[n].push(t);
    }
  }
  return warnings;
}

/**
 * Parse every member against the set's own numbers.
 *
 * @param {Array<{number: number, body: string}>} members
 * @returns {{edges: Object<number, number[]>, invalid: Object<number, Array>, warnings: string[]}}
 *   `invalid` carries only members that have invalid entries. `edges` are
 *   ordering edges (orderingEdges, then proseEdges through addSoftEdges),
 *   restricted to the set — the edges topo-order.js orders by.
 */
function buildGraph(members) {
  const graph = { edges: {}, invalid: {}, warnings: [] };
  if (!Array.isArray(members)) return graph;
  const numbers = members.map((m) => m.number);
  const soft = [];
  for (const m of members) {
    const parsed = parseDependsOn(m.body, { self: m.number, members: numbers });
    graph.edges[m.number] = orderingEdges(parsed, m.number).filter((n) => numbers.includes(n));
    soft.push([m.number, proseEdges(parsed)]);
    if (parsed.invalid.length > 0) graph.invalid[m.number] = parsed.invalid;
    graph.warnings.push(...parsed.warnings);
  }
  graph.warnings.push(...addSoftEdges(graph.edges, soft));
  return graph;
}

// ---------------------------------------------------------------------------
// #4199 — derive an edge from unmerged commits on declared files.
//
// THE RULE: issue B depends on issue A when a path in B's `**Files to
// modify:**` was changed by a `Refs #A` commit not yet in the default branch,
// and A ≠ B. The evidence is the shared paths and the commit SHAs.
//
// Stories keep `story-dependency-inference.js`, which reads acceptance
// criteria. This rule is for bugs and enhancements, whose bodies carry no
// such structure but whose declared files and commit history are facts. It
// never writes a line: `/review-issue` offers what `offer` names and the user
// decides.
//
// `commitDependencyEdges` is pure. `readUnmergedRefCommits` reads git through
// an injected `git(args) → stdout` (throwing on failure), so this module still
// spawns nothing itself.
// ---------------------------------------------------------------------------

/** Every `Refs #N` in a commit message, as numbers; `#200` is never read as `#20`. */
const REFS_RE = /\bRefs #([1-9]\d*)(?![0-9])/g;

function refsIn(message) {
  const out = [];
  for (const m of String(message || '').matchAll(REFS_RE)) {
    const n = Number(m[1]);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * A declared path covers a file when it is a directory (trailing `/`) holding
 * it, or matches it as a glob the way scope-drift-check.js reads `**Files to
 * modify:**` — equality included. A declaration written with backslashes is
 * read with forward slashes, as git prints paths; case is kept, since git's
 * paths are case-exact.
 */
function covers(rawDeclared, file) {
  const declared = String(rawDeclared).replace(/\\/g, '/');
  if (declared.endsWith('/') && file.startsWith(declared)) return true;
  const { matchesAny } = require('../scope-drift-check.js');
  return matchesAny(file, [declared]);
}

/**
 * Pure: the edges B's declared paths imply over a set of commits.
 *
 * @param {{self?: number, declaredPaths?: string[],
 *   commits?: Array<{sha: string, message: string, files: string[]}>}} input
 * Directory declarations (#4208). A declaration ending in `/` (`tests/`,
 * `tests\\`) covers every file under it, so on a branch with many unmerged
 * commits it matched them all and flooded the `/review-issue` Step 2a-vii
 * offer. When B also declares at least one specific path (a file or a glob),
 * its directory declarations are not consulted here: edges come from the
 * specific paths alone. When every declaration is a directory, the edges are
 * kept — there is nothing more specific to go on — and each carries
 * `directoryOnly: true`, so a caller can tell them apart. `covers()` itself is
 * unchanged.
 *
 * @returns {Array<{dependsOn: number, paths: string[], commits: string[], directoryOnly?: true}>}
 *   sorted by `dependsOn`; paths are the declared paths a commit touched,
 *   commits in input order.
 */
function commitDependencyEdges({ self, declaredPaths, commits } = {}) {
  if (!Array.isArray(declaredPaths) || declaredPaths.length === 0 || !Array.isArray(commits)) return [];
  const isDirectory = (p) => /[\\/]$/.test(String(p));
  const specific = declaredPaths.filter((p) => !isDirectory(p));
  const directoryOnly = specific.length === 0;
  const consulted = directoryOnly ? declaredPaths : specific;
  const byIssue = new Map();
  for (const c of commits) {
    const files = Array.isArray(c.files) ? c.files : [];
    const hit = consulted.filter((p) => files.some((f) => covers(p, f)));
    if (hit.length === 0) continue;
    for (const n of refsIn(c.message)) {
      if (self && n === self) continue;
      const e = byIssue.get(n) || (directoryOnly ? { dependsOn: n, paths: [], commits: [], directoryOnly: true } : { dependsOn: n, paths: [], commits: [] });
      for (const p of hit) if (!e.paths.includes(p)) e.paths.push(p);
      if (!e.commits.includes(c.sha)) e.commits.push(c.sha);
      byIssue.set(n, e);
    }
  }
  return [...byIssue.values()].sort((a, b) => a.dependsOn - b.dependsOn);
}

/**
 * The default branch's ref: `origin/HEAD`'s target when the clone records
 * one, else `main`.
 */
function resolveDefaultRef(git) {
  try {
    const ref = String(git(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'])).trim();
    if (ref) return ref;
  } catch (_e) { /* no origin/HEAD recorded */ }
  return 'main';
}

/**
 * The non-merge commits on any local branch (and HEAD) that the default
 * branch does not contain, oldest first, each with its message and files.
 *
 * @param {{git: Function, defaultRef?: string}} input
 * @returns {{ok: boolean, defaultRef: string, commits: Array<{sha: string, message: string, files: string[]}>, error: ?string}}
 */
function readUnmergedRefCommits({ git, defaultRef } = {}) {
  const ref = defaultRef || resolveDefaultRef(git);
  try {
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    const out = String(git(['-c', 'core.quotepath=false', 'log', 'HEAD', '--branches', '--not', ref,
      '--no-merges', '--reverse', '--name-only', '--format=%x1e%H%x1f%B%x1f']));
    const commits = [];
    for (const rec of out.split('\x1e')) {
      if (!rec.trim()) continue;
      const [sha, message, rest = ''] = rec.split('\x1f');
      const files = rest.split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
      commits.push({ sha: sha.trim(), message, files });
    }
    return { ok: true, defaultRef: ref, commits, error: null };
  } catch (e) {
    const detail = (e && (e.stderr ? String(e.stderr).trim() : e.message)) || 'git failed';
    return { ok: false, defaultRef: ref, commits: [], error: `cannot read commits outside ${ref}: ${detail}` };
  }
}

/**
 * B's edges from its body and the repository, and which of them the body does
 * not already declare (`offer`). Fails open: a git failure yields no edge and
 * names the error — a missing edge is the state before #4199, never a false one.
 *
 * @param {{self: number, body: string, git: Function, defaultRef?: string}} input
 * @returns {{ok: boolean, edges: Array, offer: Array, declaredPaths: string[],
 *   defaultRef: ?string, warnings: string[], error: ?string}}
 */
function deriveDependencyEdges({ self, body, git, defaultRef } = {}) {
  const { parseDeclaredScope } = require('../scope-drift-check.js');
  const declaredPaths = parseDeclaredScope(typeof body === 'string' ? body : '').authoredPaths || [];
  const result = { ok: true, edges: [], offer: [], declaredPaths, defaultRef: null, warnings: [], error: null };
  if (declaredPaths.length === 0) {
    result.warnings.push(`#${self}: no Files to modify declared, so no edge can be derived from commits.`);
    return result;
  }
  const read = readUnmergedRefCommits({ git, defaultRef });
  result.defaultRef = read.defaultRef;
  if (!read.ok) {
    result.ok = false;
    result.error = read.error;
    return result;
  }
  result.edges = commitDependencyEdges({ self, declaredPaths, commits: read.commits });
  const named = parseDependsOn(body, { self }).edges;
  result.offer = result.edges.filter((e) => !named.includes(e.dependsOn));
  return result;
}

/** The line `/review-issue` offers for a set of edges. */
function formatDependsOnLine(numbers) {
  return `**Depends on:** ${numbers.map((n) => `#${n}`).join(', ')}`;
}

/**
 * Write accepted dependencies into a body without losing what is there: an
 * existing line keeps its entries and notes and gains the new numbers; `none`
 * is replaced; with no line, one is inserted before `**Acceptance
 * Criteria:**`, else appended. A number already named is not repeated.
 *
 * @param {string} body
 * @param {number[]} numbers
 * @returns {string}
 */
function applyDependsOn(body, numbers) {
  const add = [...new Set((numbers || []).filter((n) => Number.isInteger(n) && n > 0))];
  if (add.length === 0) return body;
  // A number any dependency line names — a `**Blocked by:**` line included
  // (#4191) — is never written again, on every branch below.
  const named = parseDependsOn(body).edges;
  const fresh = add.filter((n) => !named.includes(n));
  if (fresh.length === 0) return body;
  // The first **Depends on:** line outside fenced blocks is the one written.
  const { lines, found } = dependencyLines(body);
  const target = found.find((f) => f.kind === 'Depends on');
  if (target) {
    const cr = lines[target.index].endsWith('\r') ? '\r' : '';
    const current = lines[target.index].replace(/\s+$/, '');
    const entries = fresh.map((n) => `#${n}`).join(', ');
    // The new numbers go where parseDependsOn reads the list: before its
    // first sentence break (#4287). Appended after prose, they read as prose.
    const brk = listBreakOffset(target.value);
    const at = brk < 0 ? -1 : lines[target.index].replace(/\r$/, '').length - target.value.length + brk;
    const written = isNoneValue(target.value)
      ? target.prefix + formatDependsOnLine(fresh)
      : at >= 0
        ? `${current.slice(0, at)}, ${entries}${current.slice(at)}`
        : `${current}, ${entries}`;
    return [...lines.slice(0, target.index), written + cr, ...lines.slice(target.index + 1)].join('\n');
  }
  const line = formatDependsOnLine(fresh);
  // The acceptance-criteria heading is found the one way every script finds
  // it (#2616): checkbox-scan.js's headings, outside fenced blocks.
  const { computeFenceMask, ACCEPTANCE_CRITERIA_HEADINGS } = require('./checkbox-scan.js');
  const mask = computeFenceMask(lines.map((l) => l.replace(/\r$/, '')));
  const at = lines.findIndex((l, i) => !mask[i] && ACCEPTANCE_CRITERIA_HEADINGS.some((h) => h.pattern.test(l.replace(/\r$/, '').toLowerCase())));
  if (at >= 0) return [...lines.slice(0, at), line, '', ...lines.slice(at)].join('\n');
  return `${body.replace(/\s+$/, '')}\n\n${line}\n`;
}

/** Upper bound on one git call from the CLI: /review-issue waits on it (#4199 review). */
const GIT_TIMEOUT_MS = 30000;

const USAGE = 'usage: depends-on.js commit-edges --issue <N> [--default-ref <ref>]   (issue body on stdin)\n'
  + '       depends-on.js apply --add <N>[,<N>...]                          (issue body on stdin; new body on stdout)';

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function main(argv = process.argv.slice(2), { stdin = () => require('fs').readFileSync(0, 'utf8'), out = process.stdout, err = process.stderr, git } = {}) {
  const sub = argv[0];
  if (sub === 'commit-edges') {
    const issue = Number(argValue(argv, '--issue'));
    if (!Number.isInteger(issue) || issue <= 0) { err.write(`${USAGE}\n`); return 2; }
    const runGit = git || ((args) => require('child_process').execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1e8, timeout: GIT_TIMEOUT_MS }));
    const r = deriveDependencyEdges({ self: issue, body: stdin(), git: runGit, defaultRef: argValue(argv, '--default-ref') || undefined });
    const line = r.offer.length > 0 ? formatDependsOnLine(r.offer.map((e) => e.dependsOn)) : null;
    out.write(`${JSON.stringify({ ...r, line }, null, 2)}\n`);
    return 0;
  }
  if (sub === 'apply') {
    const add = String(argValue(argv, '--add') || '').split(',').map((s) => Number(s.trim().replace(/^#/, ''))).filter((n) => Number.isInteger(n) && n > 0);
    if (add.length === 0) { err.write(`${USAGE}\n`); return 2; }
    // An empty body means the read upstream failed; printing a body of only
    // the Depends on line would let the edit that follows wipe the issue.
    const body = stdin();
    if (!String(body).trim()) { err.write('depends-on.js apply: refusing an empty issue body (did the read fail?)\n'); return 1; }
    out.write(applyDependsOn(body, add));
    return 0;
  }
  err.write(`${USAGE}\n`);
  return 2;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  parseDependsOn,
  isSatisfied,
  buildGraph,
  orderingEdges,
  proseEdges,
  addSoftEdges,
  commitDependencyEdges,
  resolveDefaultRef,
  readUnmergedRefCommits,
  deriveDependencyEdges,
  formatDependsOnLine,
  applyDependsOn,
  isDependencyLine,
  matchDependencyLine,
  isIssueDependencyValue,
  GIT_TIMEOUT_MS,
  main,
};
