// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * The one sanitizer for untrusted text a hook renders into additionalContext
 * (#4390; OWASP LLM01). startup-hook.js (sanitizeRepoText: commit subjects,
 * paths and directory names, #3014, #3904) and workflow-trigger.js
 * (quoteIssueText: issue titles and criteria, #4376) both call it, so the two
 * cannot drift apart again. Node built-ins only: it is not a hook, and it
 * ships beside the hooks that require it.
 */

// ANSI CSI sequences, private-mode `?` parameters included (`ESC[?25l`).
const ANSI_CSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

// Unicode format controls that hide or reorder text without showing:
// zero-width characters and marks (U+200B-U+200F), bidi embeddings and
// overrides (U+202A-U+202E), bidi isolates (U+2066-U+2069) and the byte order
// mark (U+FEFF). Removed outright: each is invisible, so no space stands in.
const FORMAT_CONTROLS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

// C0 controls (newlines included), DEL, C1 controls and the line and paragraph
// separators: each becomes a space so the text stays on one line.
const LINE_BREAKING_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * Untrusted text made safe to render as data: ANSI sequences and format
 * controls removed, control and separator characters turned to spaces,
 * whitespace collapsed, double quotes and backticks made single quotes so
 * neither a surrounding quote nor an inline-code span (#3940) can be closed
 * from inside, and capped at `max` code points with `…` appended, so the cap
 * never splits a surrogate pair.
 *
 * @param {string} text
 * @param {number} max - the longest result, in code points, before the `…`
 * @returns {string} unquoted
 */
function sanitizeHookText(text, max) {
  const clean = String(text || '')
    .replace(ANSI_CSI, '')
    .replace(FORMAT_CONTROLS, '')
    .replace(LINE_BREAKING_CONTROLS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/["`]/g, "'")
    .trim();
  const codePoints = Array.from(clean);
  return codePoints.length > max ? `${codePoints.slice(0, max).join('')}…` : clean;
}

module.exports = { sanitizeHookText };
