// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * review-body-hash.js — The body hash a review records, so `review-state.js`
 * can tell a reviewed issue from one rewritten since its review (#3543).
 *
 * The `reviewed` label survives any later edit: #3538, #3199 and #3537 each
 * gained criteria or design sections after their last review and still read
 * reviewed-clean at the /work gate. `review-finalize.js` now records a hash of
 * the body in a hidden marker, written in the same body update as
 * `**Reviews:** N`; a mismatch is `stale-reviewed`.
 *
 * The hash covers what an author writes and excludes what the workflow writes
 * after a review, so working an issue never makes its review stale:
 *
 *   | Excluded                                   | Written by                      |
 *   |--------------------------------------------|---------------------------------|
 *   | `<!-- review-hash: … -->`                  | review-finalize.js (this file)  |
 *   | the `**Reviews:** N` line                  | review-finalize.js              |
 *   | checkbox state (`[x]` reads as `[ ]`)      | /work Step 4, /done             |
 *   | trailing `→ QA: #N` / `→ GATE: <phase>`    | /work Step 4a, 4b               |
 *   | the `### Files Changed` section            | /work Step 4c                   |
 *   | the `## Approval Decisions` section        | /review-test-plan Step 5a (#3635) |
 *   | `**Doc judgment:**` lines                  | /work Step 3b                   |
 *   | the `**Review gate bypassed:**` note       | tree-review-gate.js (#3552)     |
 *   | the `**Processing Order:**` section        | /work Step 2c (#3655)           |
 *   | a dated `**Notes (YYYY-MM-DD…):**` line    | /work, /done (#4549)            |
 *   | ` — evidence: …` on a template checklist box | /work Step 4, /done (#4549, #4580) |
 *   | a Documentation box rewritten as `No design decisions…` / `No tech debt…` | /work Step 3b (#4582) |
 *   | ` — resolves when …` before a gate suffix  | /work Step 4 out of phase (#4549) |
 *   | the PRD banner and `## Backlog Summary`    | /create-backlog Phase 7 (#4549) |
 *   | CRLF line endings, blank-line runs         | the GitHub web editor (#3064)   |
 *
 * The #4549 rows came from a branch measurement: 12 of 21 stale reviews on
 * idpf/0.132.0 were one of those lines and nothing else. A review recorded
 * over a body that already carried one hashed it, so that issue reads
 * stale-reviewed once and the next review records the new hash (the same
 * one-time cost #3552, #3635 and #3655 accepted).
 *
 * #4582 decided that a Documentation box the work rewrites when ticking it
 * (#4535: `No design decisions warranted — …`) is a work record, not a changed
 * criterion: the workflow writes that text, so it is excluded like appended
 * evidence. Limit accepted: only the two stems of the closed Documentation set
 * are mapped back, and a box the author rewrites into those stems reads clean.
 *
 * Lines inside a fenced code block are author content (#3580): none of the
 * workflow-write exclusions above (the marker, `**Reviews:**`, checkbox state,
 * gate suffixes, `### Files Changed`, `## Approval Decisions`,
 * `**Doc judgment:**`, the bypass note, Processing Order, the #4549 rows)
 * applies to them. Whitespace normalization still does: CRLF endings,
 * trailing whitespace and blank-line runs are normalized inside a fence too.
 *
 * Built-ins and shared siblings only (runtime dependency contract, #2418).
 */

const crypto = require('crypto');
const { normalizeEol } = require('./normalize-eol.js');
// The one checkbox definition (checkbox-scan.js) — never a second regex here.
const { matchCheckboxLine, computeFenceMask, isBoldMarker, ACCEPTANCE_CRITERIA_HEADINGS } = require('./checkbox-scan.js');

const MARKER_PATTERN = /<!-- review-hash: ([0-9a-f]+) -->/;
const MARKER_LINE = /^[ \t]*<!-- review-hash: [0-9a-f]+ -->[ \t]*$/;
const REVIEWS_LINE = /^\*\*Reviews:\*\*[ \t]*\d+[ \t]*$/;
const DOC_JUDGMENT_LINE = /^\*\*Doc judgment:\*\*/;
// tree-review-gate.js BYPASS_NOTE_MARKER, matched here rather than required:
// a lib loading a top-level script would invert the dependency direction.
const BYPASS_NOTE_LINE = /^\*\*Review gate bypassed:\*\*/;
// work-preamble.js PO_BOLD / PO_HEADING / PO_ITEM and the section-end rule of
// its findProcessingOrderSection (#3655), matched here for the same reason.
// A bold header with text after it is the inline form: that line alone. Else
// the section runs over list items carrying a `#N`, blank lines between them
// included, and ends at the first other line — a heading, prose, or an item
// with no `#N` — which is author content.
const PO_BOLD = /^\s*\*\*Processing Order:\*\*\s*(.*)$/;
const PO_HEADING = /^\s*#{1,6}\s+Processing Order:?\s*$/;
const PO_ITEM = /^\s*(?:\d+[.)]|[-*+])\s+/;
const PO_ANY_HEADING = /^\s*#{1,6}\s/;
const PO_REF = /#\d+/;

/** True for a line that continues an open Processing Order section. */
function continuesProcessingOrder(line) {
  if (line.trim() === '') return true;
  return PO_ITEM.test(line) && !PO_ANY_HEADING.test(line) && PO_REF.test(line);
}
// One trailing `→ QA: #N` / `→ GATE: <phase>` annotation. Applied in a loop
// rather than as a repeated group (security/detect-unsafe-regex).
const ONE_GATE_SUFFIX = /\s*→\s*(?:QA:\s*#\d+|GATE:\s*[A-Za-z-]+)\s*$/;

/** Strip every trailing gate annotation from an acceptance-criterion line. */
function stripGateSuffix(text) {
  let current = String(text);
  for (;;) {
    const next = current.replace(ONE_GATE_SUFFIX, '');
    if (next === current) return current;
    current = next;
  }
}
// The work-record lines of #4549. A dated note is the workflow's (an undated
// `**Notes:**` is the author's); its paragraph runs on over plain prose lines.
const NOTES_LINE = /^\*\*Notes \(\d{4}-\d{2}-\d{2}[^)]*\):\*\*/;
const NOT_PROSE = /^[ \t]*(?:#{1,6}[ \t]|[-*+][ \t]|\d+[.)][ \t]|\*\*|>|\||`{3,}|~{3,})/;
// /create-backlog Phase 7 Step 2 prepends this banner line to a PRD tracker.
const PRD_BANNER_LINE = /^> \*\*📋 PRD In Progress\*\*/;
// The story template's own checklists, either heading form: Definition of
// Done, Documentation and Edge Cases. A box under one gains ` — evidence: <text>`
// when the work ticks it (#4580: /work Step 4 and /done write that one marked
// form), so only that is stripped there; the box itself still counts, and any
// other text after a ` — ` is the author's and is hashed. Evidence written
// before #4580 in the unmarked form (#4535, #4537) now reads as author text. A trailing ` (<evidence>)` is not: the
// template's own boxes end in parentheses, so stripping it would change the
// hash of nearly every story reviewed before #4549.
const CHECKLIST_HEADING = /^(?:(#{1,6})[ \t]+|\*\*)(?:Definition of Done|Documentation(?: \(if applicable\))?|Edge Cases):?(?:\*\*)?$/i;
const CHECKLIST_EVIDENCE = /[ \t]+—[ \t]+evidence:[ \t].*$/;
// A Documentation box the work rewrote instead of annotating (#4582): the
// workflow's own `notWarrantedCheckbox` (doc-templates.json) and its tech-debt
// counterpart. Each reads as the template box it replaced. The set is closed
// (#2508), so only these two stems are matched; any other text under
// Documentation is still author content.
const DOCUMENTATION_HEADING = /Documentation/i;
const DOCUMENTATION_REWRITES = [
  { rewritten: /^No design decisions?\b/i, template: 'Design decisions documented (update existing or create `Construction/Design-Decisions/YYYY-MM-DD-{topic}.md`)' },
  { rewritten: /^No tech debt\b/i, template: 'Tech debt logged (update existing or create `Construction/Tech-Debt/YYYY-MM-DD-{topic}.md`)' },
];

/** A Documentation box's text with a rewritten box mapped back to its template text. */
function templateDocumentationText(text) {
  const rewrite = DOCUMENTATION_REWRITES.find((r) => r.rewritten.test(text));
  return rewrite ? rewrite.template : text;
}
// The resolving event an out-of-phase criterion names before its gate token
// (rule 08 Step 4, #2726): `… — resolves when <event> → GATE: <phase>`.
const RESOLVES_WHEN = /[ \t]+—[ \t]+resolves when\b.*$/;

/** True for a line that continues an open dated-note paragraph. */
function continuesNote(line) {
  return line.trim() !== '' && !NOT_PROSE.test(line);
}

/**
 * A criterion's text without its workflow annotations: the gate suffixes and,
 * only where a gate token was there, the ` — resolves when …` before it.
 */
function stripCriterionAnnotations(text) {
  const bare = stripGateSuffix(text);
  return bare === text ? bare : bare.replace(RESOLVES_WHEN, '');
}

/** True when `line` ends an open template checklist of heading `level` (null: the bold form). */
function endsChecklist(line, level) {
  const h = line.match(HEADING);
  if (h) return level === null || h[1].length <= level;
  return level === null && isBoldMarker(line);
}

// Workflow-written sections, each skipped from its heading to the next
// unfenced heading at `closesAt` level or above. Approval Decisions carries a
// `###` heading per gate, so it closes on level 2, never on its own children.
// A section with `through` also ends at its first unfenced line matching it,
// which is skipped too: the Backlog Summary's closing `---` rule (#4549).
const SKIPPED_SECTIONS = [
  { heading: /^###[ \t]+Files Changed[ \t]*$/, closesAt: 3 },
  { heading: /^##[ \t]+Approval Decisions[ \t]*$/, closesAt: 2 },
  { heading: /^##[ \t]+Backlog Summary[ \t]*$/, closesAt: 2, through: /^-{3,}$/, workRecord: true },
];
const HEADING = /^(#{1,6})[ \t]/;
const HASH_LENGTH = 16;

/**
 * The body as the hash sees it: workflow writes removed, line endings and
 * blank-line runs normalized.
 * @param {string} body
 * @param {{workRecords?: boolean}} [options] - `workRecords: false` keeps the
 *   #4549 work-record lines, as every hash recorded before #4549 did; only
 *   staleCause's search for the reviewed version needs it
 * @returns {string}
 */
function normalizeForHash(body, { workRecords = true } = {}) {
  if (typeof body !== 'string') return '';
  const sections = workRecords ? SKIPPED_SECTIONS : SKIPPED_SECTIONS.filter((s) => !s.workRecord);
  const out = [];
  // The open skipped section, or null.
  let skipping = null;
  // An open Processing Order section (#3655); a fenced line always ends it.
  let inOrder = false;
  // An open dated-note paragraph, and an open template checklist's heading
  // level (null for the bold form; undefined when none is open) (#4549).
  let inNote = false;
  let checklistLevel;
  let inDocumentation = false;
  const lines = normalizeEol(body).split('\n').map((raw) => raw.replace(/[ \t]+$/, ''));
  // Fenced lines are quoted author content (#3580): no workflow rule applies
  // to them, and a fenced heading neither opens nor closes a skipped section.
  const fenced = computeFenceMask(lines);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skipping) {
      if (!fenced[i] && skipping.through && skipping.through.test(line)) { skipping = null; continue; }
      const h = fenced[i] ? null : line.match(HEADING);
      if (!h || h[1].length > skipping.closesAt) continue;
      skipping = null;
    }
    if (inOrder) {
      if (!fenced[i] && continuesProcessingOrder(line)) continue;
      inOrder = false;
    }
    if (inNote) {
      if (!fenced[i] && continuesNote(line)) continue;
      inNote = false;
    }
    if (fenced[i]) { out.push(line); continue; }
    if (checklistLevel !== undefined && endsChecklist(line, checklistLevel)) checklistLevel = undefined;
    const opened = sections.find((s) => s.heading.test(line));
    if (opened) { skipping = opened; continue; }
    const order = PO_BOLD.exec(line);
    if (order || PO_HEADING.test(line)) {
      // The inline form is its header line alone; lines below it are author content.
      inOrder = !(order && order[1].trim());
      continue;
    }
    if (workRecords && NOTES_LINE.test(line)) { inNote = true; continue; }
    if (MARKER_LINE.test(line) || REVIEWS_LINE.test(line) || DOC_JUDGMENT_LINE.test(line) || BYPASS_NOTE_LINE.test(line)) continue;
    if (workRecords && PRD_BANNER_LINE.test(line)) continue;
    const checklist = workRecords ? CHECKLIST_HEADING.exec(line) : null;
    if (checklist) {
      checklistLevel = checklist[1] ? checklist[1].length : null;
      inDocumentation = DOCUMENTATION_HEADING.test(line);
    }
    const box = matchCheckboxLine(line);
    if (box) {
      // Rebuilt unchecked, indentation kept: checkbox state is a workflow write.
      const text = workRecords ? stripCriterionAnnotations(box.text) : stripGateSuffix(box.text);
      let kept = text;
      if (checklistLevel !== undefined) {
        kept = text.replace(CHECKLIST_EVIDENCE, '');
        if (inDocumentation) kept = templateDocumentationText(kept);
      }
      out.push(`${line.match(/^\s*/)[0]}- [ ] ${kept}`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{2,}/g, '\n\n').trim();
}

// ─── What changed since the review (#4549) ───

/** The reviewed parts a stale verdict names, in the order it names them. */
const REVIEWED_PARTS = Object.freeze(['acceptance-criteria', 'files-to-modify', 'other']);
// scope-drift-check.js extractFilesToModifySection's header and its one-block
// rule, matched here rather than required: a lib must not load a top-level script.
const FILES_HEADER = /^\*\*Files(?: to modify)?:\*\*$/i;
const ITEM_OR_ROW = /^[ \t]*(?:[-*+][ \t]|\|)/;

/** True when `line` (index `i` of `lines`) ends the open part `open`. */
function endsPart(open, line, i, lines) {
  if (open.id === 'acceptance-criteria') {
    // checkbox-scan.js extractAcceptanceCriteria's terminator.
    const h = line.match(HEADING);
    if (h) return open.level === null || h[1].length <= open.level;
    return isBoldMarker(line);
  }
  if (/^\*\*/.test(line) || /^#/.test(line)) return true;
  if (line.trim() !== '') return false;
  // A blank line ends the one block once it has content; before that it
  // continues only into a list or a table.
  return open.collected || !ITEM_OR_ROW.test(lines[i + 1] || '');
}

/**
 * A body's reviewed parts as the hash sees them: its acceptance-criteria
 * section, its `Files to modify:` declaration and everything else, each the
 * normalized lines it holds.
 * @param {string} body
 * @returns {Object<string, string>} part id → normalized text
 */
function reviewedParts(body) {
  const lines = normalizeForHash(body).split('\n');
  const fenced = computeFenceMask(lines);
  const parts = Object.fromEntries(REVIEWED_PARTS.map((id) => [id, []]));
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (open && !fenced[i] && endsPart(open, line, i, lines)) open = null;
    if (!open && !fenced[i]) {
      const form = ACCEPTANCE_CRITERIA_HEADINGS.find((f) => f.pattern.test(line.toLowerCase()));
      if (form) open = { id: 'acceptance-criteria', level: form.level };
      else if (FILES_HEADER.test(line.trim())) open = { id: 'files-to-modify', collected: false, header: true };
    }
    parts[open ? open.id : 'other'].push(line);
    if (open && open.id === 'files-to-modify') {
      if (!open.header && line.trim() !== '') open.collected = true;
      open.header = false;
    }
  }
  return Object.fromEntries(REVIEWED_PARTS.map((id) => [id, parts[id].join('\n')]));
}

/**
 * The reviewed parts that differ between two bodies, in REVIEWED_PARTS order.
 * Bodies whose normalized text differs only in where a line sits name `other`.
 * @param {string} before - the body the review hashed
 * @param {string} after - the body now
 * @returns {string[]} empty when the hash sees no change
 */
function changedParts(before, after) {
  if (normalizeForHash(before) === normalizeForHash(after)) return [];
  const a = reviewedParts(before);
  const b = reviewedParts(after);
  const changed = REVIEWED_PARTS.filter((id) => a[id] !== b[id]);
  return changed.length ? changed : ['other'];
}

/** sha256 of the normalized body, first 16 hex characters; `options` as normalizeForHash. */
function computeReviewHash(body, options) {
  return crypto.createHash('sha256').update(normalizeForHash(body, options), 'utf8').digest('hex').slice(0, HASH_LENGTH);
}

/**
 * Index of the real marker line — the first unfenced line matching
 * MARKER_LINE — or -1. Found the same way normalizeForHash excludes it, so a
 * marker quoted inside a code fence is author content, never read or
 * rewritten as the real one (#3620). `lines` may still carry a trailing `\r`.
 */
function findMarkerLine(lines) {
  const bare = lines.map((l) => l.replace(/\r$/, ''));
  const fenced = computeFenceMask(bare);
  return bare.findIndex((l, i) => !fenced[i] && MARKER_LINE.test(l));
}

/** The recorded hash, or null when the body carries no unfenced marker. */
function readReviewHash(body) {
  if (typeof body !== 'string') return null;
  const lines = body.split('\n');
  const at = findMarkerLine(lines);
  return at === -1 ? null : lines[at].match(MARKER_PATTERN)[1];
}

/**
 * Write the marker: replace an existing unfenced one in place, else put it on
 * the line after the first unfenced `**Reviews:** N`, else append it. Never two
 * markers; a marker or `**Reviews:**` line quoted inside a code fence is left
 * untouched.
 */
function writeReviewHash(body, hash) {
  const marker = `<!-- review-hash: ${hash} -->`;
  const text = typeof body === 'string' ? body : '';
  const existing = text.split('\n');
  const found = findMarkerLine(existing);
  if (found !== -1) {
    existing[found] = existing[found].replace(MARKER_PATTERN, marker);
    return existing.join('\n');
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  // Anchor on an unfenced `**Reviews:**` line only: a marker inserted after a
  // fenced example would sit inside the fence, where reads ignore it (#3620).
  const fenced = computeFenceMask(lines.map((l) => l.replace(/\r$/, '')));
  const at = lines.findIndex((l, i) => !fenced[i] && REVIEWS_LINE.test(l.replace(/\r$/, '').replace(/[ \t]+$/, '')));
  if (at !== -1) {
    lines.splice(at + 1, 0, marker);
    return lines.join(eol);
  }
  return `${text.trimEnd()}${eol}${marker}${eol}`;
}

module.exports = {
  computeReviewHash, readReviewHash, writeReviewHash, normalizeForHash, stripGateSuffix, MARKER_PATTERN,
  REVIEWED_PARTS, reviewedParts, changedParts,
};
