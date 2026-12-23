#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description File bug and enhancement issues on the local board — one entry
 * or a batch — with the standard template (#3049). The single creation path
 * for `/bug`, `/enhancement` and `/code-review` Step 8.
 *
 * THE DEFECT THIS REPLACES. `/code-review` Step 8 looped `Skill("bug")` per
 * approved finding. Rule 02 (#2934) states `Skill` transfers control and does
 * not return, so at most one issue-creating command runs per turn, and `/bug`
 * Step 4 ends in STOP: ten approved findings took ten turns of "next", and
 * whatever was still unfiled when the session compacted was lost. Before #2934
 * sessions fell back to a raw `gh pmu create`, which skipped the template and
 * the priority handling; #2934 closed that, and Step 8 was never updated.
 *
 * WHAT IS HERE AND WHAT IS NOT. Only the DETERMINISTIC mechanics: template,
 * label, status, assignee, a unique `.tmp-` body file, `gh pmu create`. The
 * JUDGED steps stay with the caller:
 *   - Priority is SUPPLIED, never derived. `/bug` derives it from the rubric
 *     and confirms it, `/enhancement` takes the rubric's `enhancementDefault`,
 *     `/code-review` takes each finding's rubric class priority (#4342). An
 *     entry without one fails rather than getting a default here — a default
 *     in this file would be a second priority rule. What IS checked here is
 *     membership: the priority must be on the board's scale
 *     (`lib/priority-scale.js`, `.gh-pmu.json` `fields.priority.values`).
 *   - The AC feasibility gates (`verificationGate`, `phaseFeasibility`) are
 *     judgments over prose, so this script never applies them. A CLI run
 *     requires each entry to declare both in `gatesApplied` (#4587): an entry
 *     that does not is refused, unless the run passes
 *     `--gates-skipped "<reason>"`, which files and records the reason in each
 *     result. `fileIssues()` called in-process requires no declaration. Each
 *     result names the gates not declared, and carries `gateHints` per
 *     acceptance criterion: a scan for the gates' `triggerPhrases`, read from
 *     ac-feasibility-prompts.json at run time and never restated here.
 *
 * THE FILING QUEUE. `/code-review` enqueues approved findings in
 * `.code-review-manifest.json` `filingQueue` BEFORE filing, and the manifest is
 * rewritten after EACH filing. An interrupted batch therefore resumes from
 * exactly the entries still unfiled — on "next", on a later run, or after
 * compaction — and never re-files one already on the board.
 *
 * NOT FOR `--target`. A companion filing must not touch the local board;
 * that path is `file-companion-issue.js`.
 *
 * CLI:
 *   node file-issue.js --input <entries.json>                  file entry/entries now
 *   node file-issue.js --input <entry.json> --render-to <md>   render one body, file nothing (--target path)
 *   node file-issue.js --manifest <path> --enqueue <entries.json>  queue, file nothing
 *   node file-issue.js --manifest <path>                       file every unfiled queue entry
 *   node file-issue.js --manifest <path> --list                report the unfiled entries
 *   node file-issue.js --schema
 *
 * The three forms that file or render take `--gates-skipped "<reason>"`.
 *
 * Output: JSON envelope on stdout. Exit 0 when every entry filed, 1 otherwise.
 * Node built-ins and `gh` only, per `04-deployment-awareness.md`.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileTimed } = require('./lib/exec.js');
const { resolveAssignee } = require('./lib/gh-pmu-config.js');
const { scanCheckboxes } = require('./lib/checkbox-scan.js');
// #4342: the valid priorities are the board's scale, read from .gh-pmu.json.
const { readPriorityScale } = require('./lib/priority-scale.js');

/** Gates `/bug` and `/enhancement` Step 2a apply by judgment; never applied here. */
const JUDGED_GATES = ['verificationGate', 'phaseFeasibility'];

const TYPES = {
  bug: { label: 'bug', prefix: '[Bug]: ' },
  enhancement: { label: 'enhancement', prefix: '[Enhancement]: ' },
};

const TBD = 'To be documented';

/** `prior-art-sweep.json` `bodyFormat.heading` — the emitted marker. */
const PRIOR_ART_HEADING = '**Prior Art:**';

/** Queue entries in these states are still unfiled. */
const UNFILED = ['queued', 'failed'];

const ENVELOPE_SCHEMA = {
  ok: 'boolean — true when every entry filed or updated',
  filed: 'number — new issues created',
  updated: 'number — confirmed duplicates that commented on (and possibly edited) an existing issue instead (#3516)',
  failed: 'number',
  results: '[{index, id?, type, title, ok, number|null, url|null, priority, gatesNotApplied: string[], gatesSkipped?: string, gateHints: [{criterion, hints: [{gate, phrase}]}], gateHintsNote, gateHintsError?, action?: "updated", bodyUpdated?: boolean, error?, warning?}]',
  checkDuplicates: '--check-duplicates: {ok, searchError?, searched?, results: [{index, title, classification: new|duplicate|related|unchecked, match: number|null, similarity?, reasons: string[]}]}',
};

// ─── Template ───────────────────────────────────────────────

function text(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : TBD;
}

/** The non-blank criteria of a supplied list, trimmed. */
function criteriaOf(list) {
  return Array.isArray(list) ? list.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()) : [];
}

function acLines(list) {
  const items = criteriaOf(list);
  return items.length ? items.map((s) => `- [ ] ${s}`).join('\n') : `- [ ] ${TBD}`;
}

function scopeLines(f) {
  return `- **In scope:** ${text(f.inScope)}\n- **Out of scope:** ${text(f.outOfScope)}`;
}

/**
 * Render the issue body — the same template `/bug` and `/enhancement` Step 3
 * carry. `**Deployment Impact:**` and `**External source:**` are emitted only
 * when supplied: they are FRAMEWORK-ONLY lines in the specs, so a deployed
 * caller never supplies them.
 */
function renderBody(entry) {
  const f = (entry && entry.fields) || {};
  const parts = [];
  if (entry.type === 'bug') {
    parts.push('## Bug Report', '', '**Description:**', text(f.description), '');
    parts.push('**Version:**', text(f.version), '');
    parts.push('**Steps to Reproduce:**', text(f.stepsToReproduce), '');
    parts.push('**Expected Behavior:**', text(f.expectedBehavior), '');
    parts.push('**Actual Behavior:**', text(f.actualBehavior), '');
  } else {
    parts.push('## Enhancement', '', '**Description:**', text(f.description), '');
    if (typeof f.priorArt === 'string' && f.priorArt.trim()) {
      // Accepts the full prior-art-sweep.json bodyFormat line or just its text.
      const pa = f.priorArt.trim();
      parts.push(pa.startsWith(PRIOR_ART_HEADING) ? pa : `${PRIOR_ART_HEADING} ${pa}`, '');
    }
    parts.push('**Motivation:**', text(f.motivation), '');
    parts.push('**Proposed Solution:**', text(f.proposedSolution), '');
    // FRAMEWORK-ONLY in /enhancement, like Deployment Impact (#3039).
    if (typeof f.externalSource === 'string' && f.externalSource.trim()) {
      parts.push(`**External source:** ${f.externalSource.trim()}`, '');
    }
  }
  // #3516: a finding /code-review classified related to an open issue.
  if (Number.isInteger(entry.relatedTo)) parts.push(`Related to #${entry.relatedTo}`, '');
  parts.push('**Scope:**', scopeLines(f), '');
  if (typeof f.deploymentImpact === 'string' && f.deploymentImpact.trim()) {
    parts.push(`**Deployment Impact:** ${f.deploymentImpact.trim()}`, '');
  }
  parts.push('**Acceptance Criteria:**', acLines(f.acceptanceCriteria));
  if (entry.type === 'bug') {
    parts.push('', '**Proposed Fix:**', text(f.proposedFix));
  }
  return parts.join('\n') + '\n';
}

// ─── Arguments ──────────────────────────────────────────────

function fullTitle(entry) {
  const t = String(entry.title).trim();
  const { prefix } = TYPES[entry.type];
  return t.startsWith(prefix) ? t : prefix + t;
}

/**
 * `gh pmu create` argv. Always `gh pmu`, never the bare `gh issue` form, which
 * files off the board (rule 02). Always `-F`, never inline `--body`.
 */
function buildCreateArgs({ entry, bodyFile }) {
  const args = ['pmu', 'create', '--title', fullTitle(entry), '--label', TYPES[entry.type].label];
  for (const l of Array.isArray(entry.labels) ? entry.labels : []) {
    if (l && l !== TYPES[entry.type].label) args.push('--label', String(l));
  }
  args.push('--status', entry.status || 'backlog');
  args.push('--priority', entry.priority);
  args.push('--assignee', resolveAssignee(entry.assignee));
  args.push('-F', bodyFile);
  return args;
}

/**
 * The board's priority scale for a project, or the reason it cannot be read.
 * Never throws: a filing reports the reason per entry.
 * @returns {{scale: string[]}|{error: string}}
 */
function boardScale(projectDir) {
  try {
    return { scale: readPriorityScale(projectDir) };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * First problem with an entry, or null. Checked before anything is created.
 * @param {object} entry
 * @param {{scale?: string[], error?: string}} [board] From boardScale(); defaults to the working directory's board.
 */
function validateEntry(entry, board = boardScale(process.cwd())) {
  if (!entry || typeof entry !== 'object') return 'entry is not an object';
  if (!TYPES[entry.type]) return `type must be "bug" or "enhancement" (got "${entry.type}")`;
  if (typeof entry.title !== 'string' || !entry.title.trim()) return 'title is required';
  if (entry.duplicateOf !== undefined) {
    // A confirmed duplicate files nothing, so it needs a target, not a priority.
    const n = entry.duplicateOf && entry.duplicateOf.issue;
    return Number.isInteger(n) && n > 0 ? null : 'duplicateOf.issue must be a positive issue number';
  }
  if (board.error) return `priority cannot be checked: ${board.error}`;
  if (!board.scale.includes(entry.priority)) {
    return `priority is required (${board.scale.join('|')} — the board's scale, got "${entry.priority}") — `
      + 'the caller supplies it; this script never derives one';
  }
  return null;
}

function gatesNotApplied(entry) {
  const applied = Array.isArray(entry && entry.gatesApplied) ? entry.gatesApplied : [];
  return JUDGED_GATES.filter((g) => !applied.includes(g));
}

/** The refusal for an entry that does not declare every judged gate, or null (#4587). */
function gatesRefusal(entry) {
  if (gatesNotApplied(entry).length === 0) return null;
  return `gatesApplied must name both judged gates (${JUDGED_GATES.join(', ')}): apply them and declare them, `
    + 'or file anyway with --gates-skipped "<reason>"';
}

// ─── Gate hints (#4587) ─────────────────────────────────────

/**
 * Every judged gate's trigger phrases, from the project's
 * ac-feasibility-prompts.json. NEVER THROWS: a file that cannot be used is
 * reported in each result, and never stops a filing.
 * @returns {{matchers: Array<{gate: string, phrase: string, pattern: RegExp}>}|{error: string}}
 */
function readGateMatchers(projectDir) {
  try {
    const file = path.join(projectDir, '.claude', 'metadata', 'ac-feasibility-prompts.json');
    const prompts = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      matchers: JUDGED_GATES.flatMap((gate) => prompts[gate].triggerPhrases.map((phrase) => ({
        gate,
        phrase,
        // Bounded on the left only: a phrase never starts inside a word.
        pattern: new RegExp(`(?<![A-Za-z0-9])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'),
      }))),
    };
  } catch (err) {
    return { error: `ac-feasibility-prompts.json could not be read: ${firstLine(err)}` };
  }
}

/** Said beside every `gateHints`, so an empty list is never read as a gate passed. */
const GATE_HINTS_NOTE = 'gateHints are a heuristic trigger-phrase scan: this script made no gate judgment, '
  + 'and a criterion with no hint has not passed either gate.';

/** One `{criterion, hints}` per criterion the entry writes to an issue. */
function gateHintFields(entry, gates) {
  if (gates.error) return { gateHints: [], gateHintsNote: GATE_HINTS_NOTE, gateHintsError: gates.error };
  // A confirmed duplicate writes only its additions, never `fields`.
  const written = entry && entry.duplicateOf !== undefined ? entry.duplicateOf : entry && entry.fields;
  return {
    gateHintsNote: GATE_HINTS_NOTE,
    gateHints: criteriaOf(written && written.acceptanceCriteria).map((criterion) => ({
      criterion,
      hints: gates.matchers.filter((m) => m.pattern.test(criterion)).map(({ gate, phrase }) => ({ gate, phrase })),
    })),
  };
}

function parseCreated(raw) {
  const s = String(raw || '');
  const url = (s.match(/https:\/\/\S+\/issues\/\d+/) || [])[0] || null;
  const m = url ? url.match(/\/issues\/(\d+)$/) : s.match(/#(\d+)/);
  return { number: m ? Number(m[1]) : null, url };
}

function firstLine(err) {
  return (err && err.message ? String(err.message) : String(err)).split('\n')[0];
}

// ─── Filing ─────────────────────────────────────────────────

// #4090: a mutating gh inside an idpf-implementer run is refused before it spawns.
// gh.js ships only with enableGitHubWorkflow and this script ships without it, so
// the guard is loaded at call time and skipped where gh.js is absent (#3669).
function guardGhArgs(args, opts) {
  let guard;
  try { guard = require('./lib/gh.js').guardGhArgs; } catch (err) { if (err && err.code === 'MODULE_NOT_FOUND') return; throw err; }
  guard(args, opts);
}

function defaultRunGh(args) {
  guardGhArgs(args, { spawnFns: [execFileTimed], source: 'file-issue.js' });
  return execFileTimed('gh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

// ─── Duplicates (#3516) ─────────────────────────────────────

function orNotRecorded(v) {
  return v === undefined || v === null || String(v).trim() === '' ? 'not recorded' : String(v).trim();
}

/**
 * The comment a confirmed duplicate posts on the matched issue: the new
 * finding's evidence, so the existing issue carries it instead of a second
 * issue carrying it alone.
 */
function renderDuplicateComment(entry) {
  const s = (entry && entry.source) || {};
  const r = (entry && entry.review) || {};
  const f = (entry && entry.fields) || {};
  const lines = [
    '## Code review finding (duplicate of this issue)',
    '',
    `**Finding:** ${String(entry.title).trim()}`,
    `- **File:** \`${orNotRecorded(s.file)}\``,
    `- **Lines:** ${orNotRecorded(s.lines)}`,
    `- **Severity:** ${orNotRecorded(s.severity)}`,
    `- **Diff tag:** ${orNotRecorded(s.diffTag)}`,
    `- **Review date:** ${orNotRecorded(r.date)}`,
    `- **Base SHA:** ${orNotRecorded(r.baseSha)}`,
  ];
  if (typeof f.description === 'string' && f.description.trim()) lines.push('', f.description.trim());
  return lines.join('\n') + '\n';
}

const isTableRow = (line) => /^\s*\|/.test(line);

/**
 * The one contiguous block under a `**Heading:**` — a table or a list, never
 * both — read the way scope-drift-check.js extractFilesToModifySection reads
 * it (#3523): blank lines between the heading and the block are skipped, and
 * the block ends at its first non-member line. Returns `{ kind, start, end }`
 * (`end` is the index after the block's last line; `start === end` for an
 * empty list), or null when the heading is absent.
 */
function declarationBlock(lines, headings) {
  const wanted = headings.map((h) => h.toLowerCase());
  const at = lines.findIndex((l) => wanted.includes(l.trim().toLowerCase()));
  if (at === -1) return null;
  let k = at + 1;
  while (k < lines.length && lines[k].trim() === '') k++;
  if (k < lines.length && isTableRow(lines[k])) {
    let end = k;
    while (end < lines.length && isTableRow(lines[end])) end++;
    return { kind: 'table', start: k, end };
  }
  let end = at + 1;
  for (let i = at + 1; i < lines.length; i++) {
    if (/^\s*[-*] /.test(lines[i])) end = i + 1;
    else if (lines[i].trim() !== '' || i > end) break;
  }
  return { kind: 'list', start: at + 1, end };
}

/** Split a markdown table row into its trimmed cells. */
function tableCells(row) {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/**
 * One table row per path, matching the header's column count: the path goes
 * in the first column whose header names a path or file (else the first
 * column), every other cell left empty.
 */
function pathRows(headerRow, paths) {
  const headers = tableCells(headerRow);
  const found = headers.findIndex((h) => /path|file/i.test(h));
  const col = found === -1 ? 0 : found;
  return paths.map((p) => `| ${headers.map((_, i) => (i === col ? `\`${p}\`` : '')).join(' | ')} |`);
}

/**
 * Add confirmed scope to an existing issue body: new paths to its
 * `Files to modify:` list and new acceptance criteria to its checklist. A path
 * or criterion already present is not repeated; a missing section is appended
 * rather than the addition dropped.
 */
function applyScopeAdditions(body, { files = [], acceptanceCriteria = [] } = {}) {
  const lines = String(body).replace(/\r\n/g, '\n').split('\n');
  const text = lines.join('\n');
  const newPaths = files.filter((p) => typeof p === 'string' && p.trim() && !text.includes(`\`${p.trim()}\``)).map((p) => p.trim());
  // A criterion is already present only as a checklist line of its own, gate
  // annotation aside — never as a substring of other body text (#3518).
  // Checklist lines come from the one shared scanner, never a second regex.
  const existingAcs = new Set(scanCheckboxes(text)
    .map((box) => String(box.text || '').replace(/\s*→\s*(?:QA|GATE):.*$/, '').trim()));
  const newAcs = acceptanceCriteria.filter((a) => typeof a === 'string' && a.trim() && !existingAcs.has(a.trim())).map((a) => `- [ ] ${a.trim()}`);
  // `toItems(block)` renders the additions in the existing block's own format,
  // so the declaration stays one contiguous block (#3523).
  const insert = (headings, count, toItems, heading) => {
    if (!count) return;
    const block = declarationBlock(lines, headings);
    if (!block) {
      while (lines.length && lines[lines.length - 1] === '') lines.pop();
      lines.push('', heading, ...toItems(null), '');
    } else {
      lines.splice(block.end, 0, ...toItems(block));
    }
  };
  insert(['**Files to modify:**', '**Files:**'], newPaths.length,
    (block) => (block && block.kind === 'table'
      ? pathRows(lines[block.start], newPaths)
      : newPaths.map((p) => `- \`${p}\``)),
    '**Files to modify:**');
  insert(['**Acceptance Criteria:**'], newAcs.length, () => newAcs, '**Acceptance Criteria:**');
  return lines.join('\n');
}

/**
 * Update the issue a confirmed duplicate matched: comment with the evidence,
 * then — only for confirmed scope additions — edit its body through the
 * body-file flow (`gh pmu view --body-stdout` → edit → `gh pmu edit -F`).
 * Never files an issue. NEVER THROWS.
 *
 * The two writes fail independently (#3519): a result that failed after the
 * comment went up carries `commentPosted: true`, and a retry given
 * `prior.commentPosted` skips the comment and redoes only the body edit.
 */
function updateOne(entry, result, d, prior) {
  const n = entry.duplicateOf.issue;
  const suffix = d.randomSuffix();
  const commentFile = path.join(d.cwd, `.tmp-dup-comment-${suffix}.md`);
  const bodyFile = path.join(d.cwd, `.tmp-${n}-${suffix}.md`);
  const out = { ...result, action: 'updated', number: n, bodyUpdated: false };
  let commentPosted = Boolean(prior && prior.commentPosted);
  try {
    if (!commentPosted) {
      d.writeFile(commentFile, renderDuplicateComment(entry));
      d.runGh(['issue', 'comment', String(n), '-F', commentFile]);
      commentPosted = true;
    }
    const { files, acceptanceCriteria } = entry.duplicateOf;
    if ((Array.isArray(files) && files.length) || (Array.isArray(acceptanceCriteria) && acceptanceCriteria.length)) {
      const current = String(d.runGh(['pmu', 'view', String(n), '--body-stdout']));
      const next = applyScopeAdditions(current, { files: files || [], acceptanceCriteria: acceptanceCriteria || [] });
      if (next !== current.replace(/\r\n/g, '\n')) {
        d.writeFile(bodyFile, next);
        d.runGh(['pmu', 'edit', String(n), '-F', bodyFile]);
        out.bodyUpdated = true;
      }
    }
    return { ...out, ok: true };
  } catch (err) {
    const failed = { ...result, number: null, error: firstLine(err) };
    if (commentPosted) failed.commentPosted = true;
    return failed;
  } finally {
    for (const f of [commentFile, bodyFile]) {
      try { if (fs.existsSync(f)) d.removeFile(f); } catch { /* best effort; the startup sweep collects .tmp-* */ }
    }
  }
}

/**
 * File one entry. NEVER THROWS — the caller is a command spec that reports.
 * An unparseable success is still a success: the issue exists, so it is
 * reported with a warning rather than as a failure that invites a re-file.
 */
function fileOne(entry, index, d, prior) {
  const result = {
    index,
    type: entry && entry.type,
    title: entry && entry.title,
    ok: false,
    number: null,
    url: null,
    priority: entry && entry.priority,
    gatesNotApplied: gatesNotApplied(entry),
    ...(d.gatesSkipped ? { gatesSkipped: d.gatesSkipped } : {}),
    ...gateHintFields(entry, d.gates),
  };
  const problem = validateEntry(entry, d.board) || (d.requireGates && !d.gatesSkipped ? gatesRefusal(entry) : null);
  if (problem) return { ...result, error: problem };
  if (entry.duplicateOf !== undefined) return updateOne(entry, result, d, prior);

  const suffix = d.randomSuffix();
  const bodyFile = path.join(d.cwd, `.tmp-${entry.type}-body-${suffix}.md`);
  try {
    d.writeFile(bodyFile, renderBody(entry));
    const created = parseCreated(d.runGh(buildCreateArgs({ entry, bodyFile })));
    const out = { ...result, ok: true, number: created.number, url: created.url };
    if (created.number === null) out.warning = 'gh pmu create succeeded but printed no issue number';
    return out;
  } catch (err) {
    return { ...result, error: firstLine(err) };
  } finally {
    try { d.removeFile(bodyFile); } catch { /* best effort; the startup sweep collects .tmp-* */ }
  }
}

function withDefaults(d) {
  const x = d || {};
  // Where .gh-pmu.json (#4342) and the gate prompts (#4587) are read. Not
  // `cwd`, which is only where the body files go: a caller may keep those in a
  // scratch directory.
  const projectDir = x.projectDir || process.cwd();
  return {
    cwd: x.cwd || process.cwd(),
    board: boardScale(projectDir),
    gates: readGateMatchers(projectDir),
    runGh: typeof x.runGh === 'function' ? x.runGh : defaultRunGh,
    writeFile: x.writeFile || ((p, body) => fs.writeFileSync(p, body, 'utf-8')),
    removeFile: x.removeFile || ((p) => fs.unlinkSync(p)),
    requireGates: x.requireGates === true,
    gatesSkipped: x.gatesSkipped || null,
    randomSuffix: x.randomSuffix || (() => crypto.randomBytes(4).toString('hex')),
  };
}

function summarize(results) {
  const ok = results.filter((r) => r.ok);
  const updated = ok.filter((r) => r.action === 'updated').length;
  return { ok: ok.length === results.length, filed: ok.length - updated, updated, failed: results.length - ok.length, results };
}

/**
 * File every entry in one invocation. A failure is recorded and the batch
 * continues — one bad entry must not strand the rest.
 */
function fileIssues(entries, deps) {
  const d = withDefaults(deps);
  const list = Array.isArray(entries) ? entries : [entries];
  return summarize(list.map((e, i) => fileOne(e, i, d)));
}

// ─── Queue (.code-review-manifest.json filingQueue) ────────

/** Add entries to the manifest's queue as `queued`. Mutates and returns ids. */
function enqueue(manifest, entries, now = new Date().toISOString()) {
  if (!Array.isArray(manifest.filingQueue)) manifest.filingQueue = [];
  const ids = [];
  for (const entry of Array.isArray(entries) ? entries : [entries]) {
    const id = `q-${crypto.randomBytes(4).toString('hex')}`;
    manifest.filingQueue.push({ id, status: 'queued', queuedAt: now, entry });
    ids.push(id);
  }
  return { ids };
}

/** Queue items not yet on the board: `queued`, or `failed` and due a retry. */
function queuedEntries(manifest) {
  const q = manifest && Array.isArray(manifest.filingQueue) ? manifest.filingQueue : [];
  return q.filter((item) => UNFILED.includes(item.status));
}

function writeManifest(p, manifest) {
  fs.writeFileSync(p, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
}

/**
 * File every unfiled queue entry, rewriting the manifest after EACH one so an
 * interruption loses nothing already filed. A filed entry whose `source.file`
 * is in `files` also gets the number appended to that file's `issueRefs`.
 */
function fileQueue(manifestPath, deps) {
  const d = withDefaults(deps);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  const results = [];
  for (const item of queuedEntries(manifest)) {
    const r = { id: item.id, ...fileOne(item.entry, results.length, d, { commentPosted: item.commentPosted === true }) };
    if (r.ok) {
      // A confirmed duplicate updated an existing issue (#3516): `updated`, not
      // `filed`, so the report and the record can list it separately.
      const updated = r.action === 'updated';
      item.status = updated ? 'updated' : 'filed';
      item.issue = r.number;
      item[updated ? 'updatedAt' : 'filedAt'] = new Date().toISOString();
      delete item.error;
      delete item.commentPosted;
      const src = item.entry && item.entry.source && item.entry.source.file;
      const fileEntry = src && manifest.files ? manifest.files[src] : null;
      if (fileEntry && r.number !== null) {
        fileEntry.issueRefs = Array.isArray(fileEntry.issueRefs) ? fileEntry.issueRefs : [];
        if (!fileEntry.issueRefs.includes(r.number)) fileEntry.issueRefs.push(r.number);
      }
    } else {
      item.status = 'failed';
      item.error = r.error;
      // The duplicate's comment is on the issue; the retry must not post it again (#3519).
      if (r.commentPosted) item.commentPosted = true;
    }
    writeManifest(manifestPath, manifest);
    results.push(r);
  }
  return summarize(results);
}

// ─── CLI ────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--schema' || a === '--list') out[a.slice(2)] = true;
    else if (['--input', '--manifest', '--enqueue', '--render-to', '--check-duplicates', '--gates-skipped'].includes(a) && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf-8'));
}

function main(argv, deps) {
  const args = parseArgs(argv);
  // #4587: the gate declaration is a CLI contract — every filing path below
  // carries it, and the override must state why.
  const reason = String(args['gates-skipped'] || '').trim();
  if (argv.includes('--gates-skipped') && (!reason || reason.startsWith('--'))) {
    return { code: 1, out: { ok: false, error: '--gates-skipped requires a reason: --gates-skipped "<reason>"' } };
  }
  const gated = { ...deps, requireGates: true, gatesSkipped: reason || null };
  if (args.schema) return { code: 0, out: ENVELOPE_SCHEMA };
  if (args['check-duplicates']) {
    // #3516: classify approved entries against open bugs and enhancements.
    // Read-only — files and edits nothing. A failed search exits 1 with every
    // entry `unchecked`, so it is reported rather than read as "all new".
    const { checkDuplicates } = require('./lib/issue-duplicates.js');
    const manifest = args.manifest ? readJson(args.manifest) : {};
    const r = checkDuplicates({ entries: readJson(args['check-duplicates']), manifest, ...withDefaults(deps) });
    return { code: r.ok ? 0 : 1, out: r };
  }
  if (args.manifest && args.enqueue) {
    const manifest = readJson(args.manifest);
    const { ids } = enqueue(manifest, readJson(args.enqueue));
    writeManifest(args.manifest, manifest);
    return { code: 0, out: { ok: true, queued: ids } };
  }
  if (args.manifest && args.list) {
    const items = queuedEntries(readJson(args.manifest));
    return { code: 0, out: { ok: true, unfiled: items.map((q) => ({ id: q.id, status: q.status, title: q.entry && q.entry.title, error: q.error })) } };
  }
  if (args.manifest) {
    const r = fileQueue(args.manifest, gated);
    return { code: r.ok ? 0 : 1, out: r };
  }
  if (args.input && args['render-to']) {
    // The --target companion path: same template, but file-companion-issue.js
    // does the filing, because the local board must not be touched.
    const entry = readJson(args.input);
    const problem = Array.isArray(entry) ? '--render-to takes one entry, not a batch' : validateEntry(entry) || (reason ? null : gatesRefusal(entry));
    if (problem) return { code: 1, out: { ok: false, error: problem } };
    fs.writeFileSync(args['render-to'], renderBody(entry), 'utf-8');
    return {
      code: 0,
      out: {
        ok: true,
        rendered: args['render-to'],
        gatesNotApplied: gatesNotApplied(entry),
        ...(reason ? { gatesSkipped: reason } : {}),
        ...gateHintFields(entry, withDefaults(deps).gates),
      },
    };
  }
  if (args.input) {
    const r = fileIssues(readJson(args.input), gated);
    return { code: r.ok ? 0 : 1, out: r };
  }
  return { code: 1, out: { ok: false, error: 'Usage: file-issue.js --input <json> [--render-to <md>] [--gates-skipped <reason>] | --manifest <path> [--enqueue <json> | --list | --gates-skipped <reason>] | --check-duplicates <json> [--manifest <path>] | --schema' } };
}

if (require.main === module) {
  let res;
  try {
    res = main(process.argv.slice(2));
  } catch (err) {
    res = { code: 1, out: { ok: false, error: firstLine(err) } };
  }
  process.stdout.write(JSON.stringify(res.out, null, 2) + '\n');
  process.exitCode = res.code;
}

module.exports = {
  JUDGED_GATES,
  TYPES,
  renderBody,
  buildCreateArgs,
  validateEntry,
  fileIssues,
  enqueue,
  queuedEntries,
  fileQueue,
  renderDuplicateComment,
  applyScopeAdditions,
  defaultRunGh,
  main,
};
