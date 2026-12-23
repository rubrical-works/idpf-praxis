// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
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
 * The parsing is pure over its inputs: no gh, no disk. Only the CLI's
 * `commit-edges` reads outside them — git, and through `readIssueStatus` one
 * `gh pmu view` per issue it would offer (#4326).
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
  return stripNotesMapped(value).text;
}

/**
 * stripNotes with, for each character of the result, its offset in the raw
 * value (#4285): listBreakOffset finds the list break on the same text
 * splitDependencyValue reads, then maps it back to the raw line.
 *
 * @param {string} value
 * @returns {{text: string, map: number[]}}
 */
function stripNotesMapped(value) {
  const s = String(value);
  let text = '';
  const map = [];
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
      text += ch;
      map.push(i);
    }
  }
  if (depth > 0) {
    text += s.slice(openAt);
    for (let i = openAt; i < s.length; i++) map.push(i);
  }
  return { text, map };
}

/**
 * The dependency list a line's value declares (#4278): its notes stripped,
 * then cut at the first sentence break — a `.` before whitespace or the end,
 * not closing an abbreviation such as `e.g.` (isSentenceBreak). What follows is prose (`#12 (note). Until #12 lands, …`), and split on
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
  const at = nextSentenceBreak(stripped, 0);
  if (at < 0) return { list: stripped.trim(), prose: '' };
  return { list: stripped.slice(0, at).trim(), prose: stripped.slice(at + 1).trim() };
}

/** A word whose `.` is an abbreviation, not a sentence break (#4285). */
const ABBREVIATION_END_RE = /(?:^|[^\w.])(?:e\.g|i\.e|etc|vs)$/i;

/**
 * Whether the `.` at `i` ends a sentence: whitespace or the end follows it,
 * and it does not close an abbreviation. One rule (#4285): `e.g.`, `i.e.`
 * and `vs.` never end the list — they introduce what follows. `etc.` often
 * closes a list, so it ends the sentence unless list entries follow it — a
 * `#N` then a `,`, a full stop or the end (`#12, etc. #15, #18`); prose
 * (`etc. #30 depends on this issue.`) stays prose. Callers pass the
 * notes-stripped value, so reader and writer decide on the same text.
 *
 * @param {string} s
 * @param {number} i
 * @returns {boolean}
 */
function isSentenceBreak(s, i) {
  if (s[i] !== '.' || !/^(\s|$)/.test(s.slice(i + 1, i + 2))) return false;
  const before = s.slice(0, i);
  if (!ABBREVIATION_END_RE.test(before)) return true;
  return /etc$/i.test(before) && !LIST_ENTRY_NEXT_RE.test(s.slice(i + 1));
}

/** What follows an `etc.` that continues the list: a `#N` entry, then `,`, a full stop or the end. */
const LIST_ENTRY_NEXT_RE = /^\s+#[1-9]\d*\s*(?:,|\.(?=\s|$)|$)/;

/** An abbreviation leading an entry (`etc. #15`, `e.g. #15`): a connective, dropped from the entry. */
const LEADING_ABBREVIATION_RE = /^(?:e\.g|i\.e|etc|vs)\.\s+(?=#)/i;

/** The offset of the first sentence break at or after `from`, or -1. */
function nextSentenceBreak(s, from) {
  for (let i = from; i < s.length; i++) {
    if (isSentenceBreak(s, i)) return i;
  }
  return -1;
}

/**
 * The offset in a raw value of the list's first sentence break (#4287): the
 * `.` splitDependencyValue ends the list at. It is found on the same
 * notes-stripped text the reader splits (#4285), then mapped back to the raw
 * value, so a `.` inside `(see v1.2. later)` is no break and a note after a
 * `.` cannot change whether it is one. -1 when there is no break.
 *
 * @param {string} value
 * @returns {number}
 */
function listBreakOffset(value) {
  const { text, map } = stripNotesMapped(value);
  const at = nextSentenceBreak(text, 0);
  return at < 0 ? -1 : map[at];
}

/** Every `#N` in prose, in order, once each; `#200` is never read as `#20`. */
const PROSE_REF_RE = /(?:^|[^\w/&#])#([1-9]\d*)(?![\w])/g;

/**
 * Which way a dependency the prose names runs (#4285): `reverse` when `#n` is
 * the subject of a reverse phrase whose object is this issue — `#n depends
 * on this issue`, `#n also waits on this`, `#n is blocked by #<self>`,
 * `#n and #m depend on this`, `#n, which depends on this issue, …` — so
 * #n waits on this issue; otherwise `forward`, this issue waits on #n.
 *
 * @param {string} prose
 * @param {number} n
 * @param {number} [self]
 * @returns {'forward'|'reverse'}
 */
function proseDirection(prose, n, self) {
  const text = String(prose);
  const object = Number.isInteger(self) && self > 0 ? `(?:this\\b|#${self}(?![\\w]))` : 'this\\b';
  const predicate = new RegExp(`^(?:depends?\\s+on|waits?\\s+(?:on|for)|(?:is|are)\\s+blocked\\s+by)\\s+${object}`, 'i');
  for (const m of text.matchAll(new RegExp(`(?:^|[^\\w/&#])#${n}(?![\\w])`, 'g'))) {
    // Walk from #n to the verb over the words a shared subject or relative
    // clause carries (`#30 and #31 depend…`, `#30, which depends…`); any
    // other word means #n is not the verb's subject.
    let rest = text.slice(m.index + m[0].length);
    for (;;) {
      rest = rest.replace(/^[\s,]+/, '');
      if (predicate.test(rest)) return 'reverse';
      const word = rest.match(/^#?\w+/);
      if (!word || !SUBJECT_GAP_RE.test(word[0])) break;
      rest = rest.slice(word[0].length);
    }
  }
  return 'forward';
}

/** A word between a subject issue and its verb: another issue, a conjunction, a relative pronoun, an adverb. */
const SUBJECT_GAP_RE = /^(?:#[1-9]\d*|and|or|which|that|who|also|still|both|too|then)$/i;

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
    const entries = isNone || value === '' ? [] : value.split(',').map((raw) => raw.trim().replace(LEADING_ABBREVIATION_RE, ''));
    // #4278: an issue the prose after the list names, and the list does not,
    // may be a dependency written as a sentence. It is reported, never read
    // as an edge and never dropped silently; it only orders softly
    // (proseEdges), in the direction its sentence states (#4285).
    const listed = entries.map((e) => (e.match(REF_RE) || [])[1]).filter(Boolean).map(Number);
    const unlisted = proseRefs(prose).filter((n) => !listed.includes(n) && n !== opts.self);
    if (isNone && unlisted.length === 0) continue;
    allNone = false;

    // #4285: a `named only in prose` entry is a soft ordering edge
    // (proseEdges, addSoftEdges), so its warning does not say none is recorded.
    const reject = (entry, reason, extra = {}) => {
      result.invalid.push({ entry, reason, ...extra });
      const recorded = reason === 'named only in prose'
        ? 'recorded as a soft ordering edge, unless it would close a cycle'
        : 'no edge recorded';
      result.warnings.push(`${label}: ${kind} entry ${JSON.stringify(entry)} is ${reason} — ${recorded}; not treated as satisfied.`);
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
    // #4285: the entry carries the direction its prose states (proseEdges).
    for (const n of unlisted) reject(`#${n}`, 'named only in prose', { direction: proseDirection(prose, n, opts.self) });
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
 * The issues the prose after a member's list names (#4278), each with the
 * direction its sentence states (#4285): `forward` (the member waits on it)
 * or `reverse` (`#C depends on this issue`: it waits on the member). These
 * are SOFT ordering edges — applied through addSoftEdges, which skips one
 * that would close a cycle.
 *
 * @param {{invalid: Array<{entry: string, reason: string, direction?: string}>}} parsed
 * @returns {Array<[number, 'forward'|'reverse']>} [target, direction] pairs
 */
function proseEdges(parsed) {
  return parsed.invalid
    .filter((i) => i.reason === 'named only in prose')
    .map((i) => [Number(i.entry.slice(1)), i.direction === 'reverse' ? 'reverse' : 'forward']);
}

/**
 * The edge a soft [member, target, direction] adds, as [waiter, waitedOn]:
 * forward has the member wait on the target, reverse the target on the member.
 *
 * @param {number} n
 * @param {number} t
 * @param {string} direction
 * @returns {[number, number]}
 */
function softEdge(n, t, direction) {
  return direction === 'reverse' ? [t, n] : [n, t];
}

/**
 * Add soft ordering edges to a graph, in member order, skipping any whose
 * target is not in the graph, any already there, and any that would close a
 * cycle with the edges already there. A skipped cyclic edge is warned,
 * naming both members in the direction it would have run.
 *
 * @param {Object<number, number[]>} edges - mutated
 * @param {Array<[number, Array<[number, string]>]>} soft - [member, proseEdges] pairs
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
    for (const [t, direction] of targets) {
      if (!(t in edges) || !(n in edges)) continue;
      const [waiter, waitedOn] = softEdge(n, t, direction);
      if (edges[waiter].includes(waitedOn)) continue;
      if (reaches(waitedOn, waiter)) {
        warnings.push(direction === 'reverse'
          ? `#${t}: ordering it after #${n}, whose Depends on prose says #${t} depends on it, would form a cycle — not applied; #${n} stays unresolved.`
          : `#${n}: ordering it after #${t}, which its Depends on prose names, would form a cycle — not applied; #${n} stays unresolved.`);
        continue;
      }
      edges[waiter].push(waitedOn);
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
// an injected `git(args) → stdout` (throwing on failure), and
// `deriveDependencyEdges` reads a board status through an injected
// `readStatus` (#4326), so only the CLI's defaults spawn anything.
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

/** A declared path as git prints one: forward slashes, no leading `./`. */
function slashPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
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
 * Minimize byproducts (#4267). `byproducts` names the declared paths that
 * `minimize-byproducts.js` reports for B's other declarations —
 * `minimize-records.json`, `extension-points.json` and the like, which every
 * minimize commit rewrites. A byproduct sits between a specific path and a
 * directory: when B declares a specific path that is not a byproduct, its
 * byproduct declarations are not consulted, so a commit sharing only a
 * generated record yields no edge. When every specific declaration is a
 * byproduct, the edges are kept and each carries `byproductOnly: true`;
 * `deriveDependencyEdges` keeps those out of its offer.
 *
 * @returns {Array<{dependsOn: number, paths: string[], commits: string[], directoryOnly?: true, byproductOnly?: true}>}
 *   sorted by `dependsOn`; paths are the declared paths a commit touched,
 *   commits in input order.
 */
function commitDependencyEdges({ self, declaredPaths, commits, byproducts } = {}) {
  if (!Array.isArray(declaredPaths) || declaredPaths.length === 0 || !Array.isArray(commits)) return [];
  const isDirectory = (p) => /[\\/]$/.test(String(p));
  const generated = new Set((Array.isArray(byproducts) ? byproducts : []).map(slashPath));
  const specific = declaredPaths.filter((p) => !isDirectory(p));
  const primary = specific.filter((p) => !generated.has(slashPath(p)));
  const directoryOnly = specific.length === 0;
  const byproductOnly = !directoryOnly && primary.length === 0;
  const consulted = directoryOnly ? declaredPaths : (byproductOnly ? specific : primary);
  const marker = directoryOnly ? { directoryOnly: true } : (byproductOnly ? { byproductOnly: true } : {});
  const byIssue = new Map();
  for (const c of commits) {
    const files = Array.isArray(c.files) ? c.files : [];
    const hit = consulted.filter((p) => files.some((f) => covers(p, f)));
    if (hit.length === 0) continue;
    for (const n of refsIn(c.message)) {
      if (self && n === self) continue;
      const e = byIssue.get(n) || { dependsOn: n, paths: [], commits: [], ...marker };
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
 * Byproducts (#4267): the declared paths `minimize-byproducts.js` reports for
 * B's other declarations, resolved against the repository's top level (else
 * the working directory) unless `byproducts` is passed. A `byproductOnly`
 * edge is never offered.
 *
 * Code-complete issues (#4326): an edge to an issue whose code is already
 * written is never offered — it would serialize work that can run in
 * parallel. An issue is code complete when every one of its edge commits is
 * reachable from `HEAD` (the working branch holds its code). Each such edge
 * stays in `edges` and is named in `excluded` with the reason
 * `code-complete`, so the omission never looks like an edge that was never
 * found. Only an edge that would otherwise be offered is checked. A failed
 * read of `HEAD`'s commits fails open: the edges stay offered and a warning
 * says why.
 *
 * An issue is also code complete when its board status is `in_review` or
 * `done`, or it is closed. That is read through the injected
 * `readStatus(n) → { status, state }`, asked only about an edge its commits
 * did not already exclude; this module reads no board itself, and with no
 * reader only the commits decide. A reader that throws, or answers with
 * neither field, fails open: the edge is offered and a warning names the
 * issue.
 *
 * @param {{self: number, body: string, git: Function, defaultRef?: string,
 *   byproducts?: string[],
 *   readStatus?: function(number): {status?: ?string, state?: ?string}}} input
 * @returns {{ok: boolean, edges: Array, offer: Array,
 *   excluded: Array<{dependsOn: number, reason: 'code-complete', detail: string}>,
 *   declaredPaths: string[], defaultRef: ?string, warnings: string[], error: ?string}}
 */
function deriveDependencyEdges({ self, body, git, defaultRef, byproducts, readStatus } = {}) {
  const { parseDeclaredScope } = require('../scope-drift-check.js');
  const declaredPaths = parseDeclaredScope(typeof body === 'string' ? body : '').authoredPaths || [];
  const result = { ok: true, edges: [], offer: [], excluded: [], declaredPaths, defaultRef: null, warnings: [], error: null };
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
  const generated = Array.isArray(byproducts) ? byproducts : declaredByproducts(declaredPaths, repoRoot(git));
  result.edges = commitDependencyEdges({ self, declaredPaths, commits: read.commits, byproducts: generated });
  const named = parseDependsOn(body, { self }).edges;
  const candidates = result.edges.filter((e) => !e.byproductOnly && !named.includes(e.dependsOn));
  if (candidates.length === 0) return result;
  const inHead = readHeadCommits({ git, defaultRef: read.defaultRef });
  if (!inHead.ok) result.warnings.push(`#${self}: ${inHead.error}, so no edge is excluded as code-complete by its commits.`);
  for (const e of candidates) {
    let detail = inHead.ok && e.commits.every((sha) => inHead.commits.has(sha)) ? DETAIL_REACHABLE : null;
    if (!detail && typeof readStatus === 'function') {
      try {
        detail = completeStatusDetail(readStatus(e.dependsOn));
      } catch (err) {
        result.warnings.push(`#${e.dependsOn}: status unreadable (${failureDetail(err, 'no reason given')}) — still offered as a dependency of #${self}.`);
      }
    }
    if (detail) result.excluded.push({ dependsOn: e.dependsOn, reason: CODE_COMPLETE, detail });
    else result.offer.push(e);
  }
  return result;
}

/** The reason an edge is kept out of the offer (#4326). */
const CODE_COMPLETE = 'code-complete';
const DETAIL_REACHABLE = 'every edge commit is reachable from HEAD';

/** Board statuses at which an issue's code is written (#4326). */
const COMPLETE_STATUSES = ['in_review', 'done'];

/** What a failed call said: its stderr when it has one, else its message. */
function failureDetail(e, fallback) {
  return (e && ((e.stderr && String(e.stderr).trim()) || e.message)) || fallback;
}

/**
 * Why a status answer makes its issue code complete, or null when it does
 * not (#4326): the issue is closed, or its board status is `in_review` or
 * `done` — read as the board prints it (`In review`) or as `gh pmu` takes it
 * (`in_review`). An answer carrying neither a status nor a state says nothing
 * about the issue, so it throws: the caller reports it and keeps the edge.
 *
 * @param {?{status?: ?string, state?: ?string}} answer
 * @returns {?string}
 */
function completeStatusDetail(answer) {
  const status = answer && typeof answer.status === 'string' ? answer.status.trim().toLowerCase().replace(/[\s-]+/g, '_') : null;
  const state = answer && typeof answer.state === 'string' ? answer.state.trim().toLowerCase() : null;
  if (!status && !state) throw new Error('the answer carries no status and no state');
  if (state === 'closed') return 'closed';
  return COMPLETE_STATUSES.includes(status) ? `status ${status}` : null;
}

// gh.js ships only with enableGitHubWorkflow and this script ships without it,
// so the implementer guard (#4090) is loaded at call time and skipped where
// gh.js is absent — as branch-sync-check.js does. The one call guarded here is
// a read, which the guard passes; it is routed so a later gh call cannot skip it.
function guardGhArgs(args, opts) {
  let guard;
  try { guard = require('./gh.js').guardGhArgs; } catch (err) { if (err && err.code === 'MODULE_NOT_FOUND') return; throw err; }
  guard(args, opts);
}

/** Upper bound on one status read from the CLI: /review-issue waits on each (#4326). */
const STATUS_TIMEOUT_MS = 15000;

/**
 * One issue's board status and open/closed state, as `gh pmu view <N>
 * --json=status,state` prints them (#4326) — the CLI's status reader. Throws
 * when gh fails or prints something else; deriveDependencyEdges turns that
 * into a warning and keeps the edge. `gh` is run directly, never through
 * `gh.js`, which ships only where `enableGitHubWorkflow` is on.
 *
 * @param {number} n
 * @param {{exec?: function(string, string[], Object): string}} [opts]
 * @returns {{status: ?string, state: ?string}}
 */
function readIssueStatus(n, { exec = require('child_process').execFileSync } = {}) {
  const args = ['pmu', 'view', String(n), '--json=status,state'];
  let raw;
  try {
    guardGhArgs(args, { spawnFns: [exec], source: 'depends-on.js' });
    raw = exec('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: STATUS_TIMEOUT_MS });
  } catch (e) {
    throw new Error(failureDetail(e, 'gh failed'));
  }
  const parsed = JSON.parse(String(raw));
  return { status: parsed && parsed.status != null ? parsed.status : null, state: parsed && parsed.state != null ? parsed.state : null };
}

/**
 * The commits `HEAD` holds that the default branch does not (#4326): the set
 * an edge's commits are looked up in. Every edge commit is outside the
 * default branch, so one in this set is on the working branch already.
 *
 * @param {{git: Function, defaultRef: string}} input
 * @returns {{ok: boolean, commits: Set<string>, error: ?string}}
 */
function readHeadCommits({ git, defaultRef }) {
  try {
    const out = String(git(['rev-list', 'HEAD', '--not', defaultRef]));
    return { ok: true, commits: new Set(out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)), error: null };
  } catch (e) {
    return { ok: false, commits: new Set(), error: `cannot read the commits HEAD holds (${failureDetail(e, 'git failed')})` };
  }
}

/** The repository's top level as git reports it, else the working directory. */
function repoRoot(git) {
  try {
    const top = String(git(['rev-parse', '--show-toplevel'])).trim();
    if (top) return top;
  } catch (_e) { /* not a work tree, or git failed */ }
  return process.cwd();
}

/**
 * The declared paths that are a minimize byproduct of another declared path
 * (#4267). Each declaration is resolved alone: `resolveByproducts` leaves out
 * any path already in its input, so resolving the whole set would hide the
 * very records file B declares beside its source.
 *
 * @param {string[]} declaredPaths
 * @param {string} root
 * @returns {string[]}
 */
function declaredByproducts(declaredPaths, root) {
  const { resolveByproducts } = require('./minimize-byproducts.js');
  const reported = new Set();
  for (const p of declaredPaths) {
    for (const b of resolveByproducts([slashPath(p)], { root })) reported.add(b);
  }
  return declaredPaths.filter((p) => reported.has(slashPath(p)));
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

/** The review types /review-issue 2a-vii offers a dependency for (#4199); any other --type is skipped (#4497). */
const COMMIT_EDGE_TYPES = new Set(['bug', 'enhancement']);

const USAGE = 'usage: depends-on.js commit-edges --issue <N> [--type <type>] [--default-ref <ref>] [--no-status]   (issue body on stdin;\n'
  + '                                 --no-status skips the board status read: only commits decide what is code complete;\n'
  + '                                 --type other than bug or enhancement: skipped, an empty offer, no git call)\n'
  + '       depends-on.js apply --add <N>[,<N>...]                          (issue body on stdin; new body on stdout)';

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/**
 * The nearest directory at or above `start` holding `.git`; `start` when none does.
 * Kept here, not borrowed from change-preview.js: depends-on.js ships on every
 * install, change-preview.js only with enableGitHubWorkflow (#4511).
 */
function checkoutRoot(start) {
  const nodePath = require('path');
  const nodeFs = require('fs');
  let dir = nodePath.resolve(start);
  for (;;) {
    if (nodeFs.existsSync(nodePath.join(dir, '.git'))) return dir;
    const parent = nodePath.dirname(dir);
    if (parent === dir) return nodePath.resolve(start);
    dir = parent;
  }
}

function main(argv = process.argv.slice(2), { stdin = () => require('fs').readFileSync(0, 'utf8'), out = process.stdout, err = process.stderr, git, readStatus = readIssueStatus, ...repoOpts } = {}) {
  const sub = argv[0];
  if (sub === 'commit-edges') {
    // #4510: /review-issue's $ISSUE, so owner/repo#N or an issue URL naming
    // this repository too — repoOpts is parseIssueArgument's { localRepo, root }.
    // No repoOpts → .gh-pmu.json at the checkout root above the cwd, so a run
    // from a subdirectory still recognizes this repository.
    const { parseIssueArgument } = require('./issue-ref-match.js');
    const opts = Object.keys(repoOpts).length ? repoOpts : { root: checkoutRoot(process.cwd()) };
    const parsed = parseIssueArgument(argValue(argv, '--issue'), opts);
    if (parsed && parsed.companion) {
      err.write(`depends-on.js commit-edges: --issue ${parsed.companion.ref} belongs to ${parsed.companion.repo}, not to this repository; dependency edges are derived for this repository's issues only.\n`);
      return 2;
    }
    const issue = parsed && parsed.issue;
    if (!issue) { err.write(`${USAGE}\n`); return 2; }
    // #4497: the type gate rule 09 § 2a-vii used to state ("bug and enhancement only").
    const type = argValue(argv, '--type');
    if (type !== null && !COMMIT_EDGE_TYPES.has(type)) {
      const skipped = { ok: true, skipped: true, reason: `#${issue} is a ${type}: the dependency offer is bug and enhancement only`, edges: [], offer: [], excluded: [], declaredPaths: [], defaultRef: null, warnings: [], error: null, line: null };
      out.write(`${JSON.stringify(skipped, null, 2)}\n`);
      return 0;
    }
    const runGit = git || ((args) => require('child_process').execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1e8, timeout: GIT_TIMEOUT_MS }));
    // #4326: the board status of each issue that would be offered is read
    // here, not in the pure layer; --no-status leaves the commits to decide.
    const statusReader = argv.includes('--no-status') ? undefined : (n) => readStatus(n);
    const r = deriveDependencyEdges({ self: issue, body: stdin(), git: runGit, defaultRef: argValue(argv, '--default-ref') || undefined, readStatus: statusReader });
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
  softEdge,
  addSoftEdges,
  commitDependencyEdges,
  resolveDefaultRef,
  readUnmergedRefCommits,
  deriveDependencyEdges,
  readIssueStatus,
  STATUS_TIMEOUT_MS,
  formatDependsOnLine,
  applyDependsOn,
  isDependencyLine,
  matchDependencyLine,
  isIssueDependencyValue,
  stripNotes,
  GIT_TIMEOUT_MS,
  COMMIT_EDGE_TYPES,
  main,
};
