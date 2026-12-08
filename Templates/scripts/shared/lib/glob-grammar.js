// Rubrical Works (c) 2026
/**
 * @framework-script 0.129.0
 * glob-grammar.js — how a declared-scope glob reads `[...]` classes and
 * `{a,b}` groups (#4256).
 *
 * The one owner of that grammar. `scope-drift-check.js` builds its matcher on
 * these readers, and `worktree-links.js` builds `globReaches` on them, so a
 * change here reaches both: before #4256 the second held a hand-mirrored copy,
 * which a grammar change would have left on the old behavior.
 *
 * It is a module of its own, never an export of `scope-drift-check.js`, so the
 * worktree hooks that load `worktree-links.js` do not load the drift gate.
 *
 * No requires at all: deployed hooks and helpers resolve from the hub (#2418).
 */

// Index of the `]` closing a class opened at `start`, or -1. A `]` right after
// the opener (or after its `!`/`^`) is a member, not the closer.
function findClassEnd(pattern, start) {
  let j = start + 1;
  if (pattern[j] === '!' || pattern[j] === '^') j++;
  if (pattern[j] === ']') j++;
  while (j < pattern.length && pattern[j] !== ']') {
    if (pattern[j] === '/') return -1;
    j++;
  }
  return j < pattern.length ? j : -1;
}

// For a `{` at `start`: { end, alternatives } split on top-level commas, or
// null when it is unclosed or has no top-level comma (then it is literal).
function findBraceGroup(pattern, start) {
  let depth = 0;
  const alternatives = [];
  let from = start + 1;
  for (let j = start; j < pattern.length; j++) {
    const c = pattern[j];
    if (c === '[') {
      const end = findClassEnd(pattern, j);
      if (end !== -1) { j = end; continue; }
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        if (alternatives.length === 0) return null;
        alternatives.push(pattern.slice(from, j));
        return { end: j, alternatives };
      }
    } else if (c === ',' && depth === 1) {
      alternatives.push(pattern.slice(from, j));
      from = j + 1;
    }
  }
  return null;
}

// A `[...]` body as a regex class, or null when the regex engine rejects it
// (a reversed range such as `[z-a]`). Null makes the `[` literal: one bad
// authored declaration must never throw out of matchesAny and break the scope
// check for every file — before #3613 `[` was always escaped and could not.
function classToRegex(body) {
  let negate = false;
  if (body[0] === '!' || body[0] === '^') { negate = true; body = body.slice(1); }
  body = body.replace(/[\\\]^]/g, (m) => '\\' + m);
  const cls = negate ? `(?!/)[^${body}]` : `[${body}]`;
  try {
    new RegExp(cls);
  } catch {
    return null;
  }
  return cls;
}

module.exports = { findClassEnd, findBraceGroup, classToRegex };
