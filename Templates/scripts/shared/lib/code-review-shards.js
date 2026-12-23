// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description The /code-review reviewer split (#3167). Exports partitionQueue(), shardReport(), mergeShardResults() and validateShardResult(): shard the Step 4 queue for at most N reviewer Agents, each shard held to SHARD_LINE_CAP lines where a split can do it and every shard still over it reported before spawning (#4323), then validate and merge their results with the parent assigning every --diff tag. Under --refactor (#3797) the briefs carry the refactor criteria and wideScanCandidates() lists the merged findings the parent scans all files for.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * lib/code-review-shards.js — partition and merge for `/code-review --agents N`
 *
 * The parent owns every piece of state: it partitions, spawns, merges and is
 * the only writer of .code-review-manifest.json. A reviewer only reads its
 * shard and returns one result shaped by code-review-findings-schema.json.
 * Nothing a reviewer returns is trusted unchecked: a result that fails the
 * schema, a finding on a file outside its shard, or a line range past the end
 * of the file is rejected and reported, and a shard with no valid result
 * leaves every one of its files unreviewed — never approved.
 *
 * Node built-ins plus the declared `ajv` runtime dependency only.
 *
 * Refs #3167
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { classifyFindingRange } = require('./branch-diff.js');

const SCHEMA_PATH = path.join(__dirname, 'code-review-findings-schema.json');
/** The schema as the project-relative path a reviewer's brief names. */
const SCHEMA_REL = '.claude/scripts/shared/lib/code-review-findings-schema.json';

let compiled = null;

function compileSchema() {
  if (compiled) return compiled;
  const Ajv = require('ajv');
  const ajv = new Ajv({ allErrors: true, strict: false });
  const body = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  // Ajv's default dialect is draft-07; naming it would make Ajv look the
  // meta-schema up rather than use its own.
  delete body.$schema;
  compiled = ajv.compile(body);
  return compiled;
}

/** Validate one reviewer result against the findings schema. */
function validateShardResult(result) {
  const validate = compileSchema();
  if (validate(result)) return { ok: true, errors: [] };
  return {
    ok: false,
    errors: validate.errors.map((e) => `${e.instancePath || '(root)'} ${e.message}`),
  };
}

const toEntry = (f) => (typeof f === 'string' ? { path: f, lines: 1 } : { path: f.path, lines: Math.max(1, f.lines || 1) });

/**
 * The measured shard size (#3513): the most reviewable lines one shard
 * reviewer is given. partitionQueue() splits a directory group over it, and
 * shardReport() names every shard still over it (#4323).
 */
const SHARD_LINE_CAP = 5000;

const weightOf = (g) => g.reduce((sum, e) => sum + e.lines, 0);

/** Halve a multi-file group by line count: heaviest file first onto the lighter side. */
function halve(group) {
  const left = [];
  const right = [];
  let l = 0;
  let r = 0;
  const sorted = [...group].sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
  for (const e of sorted) {
    if (l <= r) { left.push(e); l += e.lines; } else { right.push(e); r += e.lines; }
  }
  return [left, right];
}

/**
 * Split the queue into at most `n` non-empty shards, each file in exactly one.
 * Files are grouped by directory and the groups placed largest-first on the
 * lightest shard, by line count. A group over SHARD_LINE_CAP lines is halved
 * into pieces of at most SHARD_LINE_CAP before placement, and a piece of such
 * a group that would push the lightest shard over the cap is halved again
 * (#4323); a group at or under the cap stays whole. When there are fewer
 * groups than `n`, the heaviest groups are split file by file so every
 * reviewer gets work. A single file is never split, and when the pieces
 * cannot fit under the cap in `n` shards they still go on the lightest shard:
 * shardReport() names any shard left over the cap.
 *
 * @param {Array<string|{path:string,lines?:number}>} files
 * @param {number} n positive integer — the --agents cap
 * @returns {string[][]}
 */
function partitionQueue(files, n) {
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`partitionQueue: n must be a positive integer, got ${String(n)}`);
  }
  const entries = (files || []).map(toEntry);
  if (entries.length === 0) return [];

  const byDir = new Map();
  for (const e of entries) {
    const dir = path.posix.dirname(e.path.replace(/\\/g, '/'));
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(e);
  }
  // A piece of a group over the cap may be halved again during placement; a
  // group at or under the cap never is.
  const splittable = new Set();
  let groups = [];
  const pending = [...byDir.values()];
  while (pending.length > 0) {
    const g = pending.pop();
    const oversized = weightOf(g) > SHARD_LINE_CAP && g.length > 1;
    if (!oversized) { groups.push(g); continue; }
    for (const piece of halve(g)) {
      splittable.add(piece);
      pending.push(piece);
    }
  }
  const target = Math.min(n, entries.length);

  // Fewer groups than reviewers: split the heaviest multi-file group in half.
  while (groups.length < target) {
    groups.sort((a, b) => weightOf(b) - weightOf(a));
    const idx = groups.findIndex((g) => g.length > 1);
    if (idx < 0) break;
    const pieces = halve(groups[idx]);
    if (splittable.has(groups[idx])) pieces.forEach((p) => splittable.add(p));
    groups.splice(idx, 1, ...pieces);
  }

  const order = (a, b) => weightOf(b) - weightOf(a) || a[0].path.localeCompare(b[0].path);
  groups.sort(order);
  const shards = Array.from({ length: target }, () => ({ files: [], load: 0 }));
  while (groups.length > 0) {
    const g = groups.shift();
    const lightest = shards.reduce((min, s) => (s.load < min.load ? s : min), shards[0]);
    if (lightest.load + weightOf(g) > SHARD_LINE_CAP && g.length > 1 && splittable.has(g)) {
      const pieces = halve(g);
      pieces.forEach((p) => splittable.add(p));
      groups.push(...pieces);
      groups.sort(order);
      continue;
    }
    lightest.files.push(...g.map((e) => e.path));
    lightest.load += weightOf(g);
  }
  return shards.map((s) => s.files).filter((s) => s.length > 0);
}

/**
 * What partitionQueue(files, n) returns, with each shard's line total and the
 * shards over SHARD_LINE_CAP (#4323) — for the parent to report before it
 * spawns a reviewer. A shard of one file over the cap is `unbounded`: no
 * --agents value splits a single file. `agents` is the smallest --agents value
 * at or above `n` that leaves every shard at or under the cap or holding a
 * single file; `message` states each oversized shard and that value, or is
 * null when no shard is over the cap.
 *
 * @param {Array<string|{path:string,lines?:number}>} files — as partitionQueue() takes them
 * @param {number} n positive integer — the --agents cap
 * @returns {{cap: number, shards: Array<{files: string[], lines: number}>,
 *   oversized: Array<{shard: number, lines: number, files: string[], unbounded: boolean}>,
 *   agents: number, message: string|null}}
 */
function shardReport(files, n) {
  const lines = new Map((files || []).map(toEntry).map((e) => [e.path, e.lines]));
  const measure = (k) => partitionQueue(files, k).map((s) => ({
    files: s,
    lines: s.reduce((sum, p) => sum + lines.get(p), 0),
  }));
  const over = (shards) => shards
    .map((s, shard) => ({ shard, lines: s.lines, files: s.files, unbounded: s.files.length === 1 }))
    .filter((s) => s.lines > SHARD_LINE_CAP);

  const shards = measure(n);
  const oversized = over(shards);
  let agents = n;
  if (oversized.some((o) => !o.unbounded)) {
    // Each file over the cap needs a shard of its own and the rest fill shards
    // of at most the cap, so no smaller value can bound them; lines.size
    // shards hold one file each, so the search always ends.
    const big = [...lines.values()].filter((l) => l > SHARD_LINE_CAP);
    const rest = [...lines.values()].reduce((sum, l) => sum + l, 0) - big.reduce((sum, l) => sum + l, 0);
    const floor = big.length + Math.ceil(rest / SHARD_LINE_CAP);
    for (agents = Math.max(n + 1, floor); agents < lines.size; agents++) {
      if (over(measure(agents)).every((o) => o.unbounded)) break;
    }
  }

  let message = null;
  if (oversized.length > 0) {
    const fmt = (x) => x.toLocaleString('en-US');
    const out = oversized.map((o) => `Shard ${o.shard + 1}/${shards.length} (${o.files.join(', ')}): ${fmt(o.lines)} lines, over the ${fmt(SHARD_LINE_CAP)}-line shard size${o.unbounded ? ' — a single file; no --agents value splits a single file' : ''}.`);
    if (agents > n) out.push(`--agents ${agents} bounds every shard that is not a single file to ${fmt(SHARD_LINE_CAP)} lines.`);
    message = out.join('\n');
  }
  return { cap: SHARD_LINE_CAP, shards, oversized, agents, message };
}

function lineCountOf(file, options, cache) {
  if (options.lineCounts && Object.prototype.hasOwnProperty.call(options.lineCounts, file)) {
    return options.lineCounts[file];
  }
  if (cache.has(file)) return cache.get(file);
  let count = null;
  try {
    const text = fs.readFileSync(path.join(options.cwd || process.cwd(), file), 'utf8');
    count = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  } catch {
    count = null;
  }
  cache.set(file, count);
  return count;
}

/**
 * Validate and merge reviewer results.
 *
 * @param {string[][]} shards — as partitionQueue() returned them
 * @param {Array<object|null|undefined>} results — aligned with `shards`; a
 *   missing entry is a reviewer that failed or returned nothing
 * @param {object} [options]
 * @param {object} [options.ranges] — Step 3's changed ranges; present means
 *   --diff, and every merged finding is tagged with classifyFindingRange()
 * @param {object} [options.lineCounts] — path → line count; read from
 *   `options.cwd` (default process.cwd()) for any file not listed
 * @returns {{findings: object[], reviewed: string[], unreviewed: string[], rejected: object[]}}
 */
function mergeShardResults(shards, results, options = {}) {
  const findings = [];
  const reviewed = [];
  const unreviewed = [];
  const rejected = [];
  const diff = options.ranges !== undefined && options.ranges !== null;
  const cache = new Map();

  (shards || []).forEach((shardFiles, shard) => {
    const result = results ? results[shard] : undefined;
    if (result === undefined || result === null) {
      rejected.push({ shard, reason: 'no-result', errors: [] });
      unreviewed.push(...shardFiles);
      return;
    }
    const v = validateShardResult(result);
    if (!v.ok) {
      rejected.push({ shard, reason: 'schema-invalid', errors: v.errors });
      unreviewed.push(...shardFiles);
      return;
    }

    const inShard = new Set(shardFiles);
    const claimed = new Set(result.filesReviewed);
    for (const file of shardFiles) (claimed.has(file) ? reviewed : unreviewed).push(file);

    for (const f of result.findings) {
      if (!inShard.has(f.path)) {
        rejected.push({ shard, reason: 'outside-shard', finding: f });
        continue;
      }
      const lines = lineCountOf(f.path, options, cache);
      if (lines === null || f.endLine < f.startLine || f.endLine > lines) {
        rejected.push({ shard, reason: 'line-range-past-end', finding: f, lines });
        continue;
      }
      const merged = { ...f };
      delete merged.diffTag;
      if (diff) merged.diffTag = classifyFindingRange(options.ranges, f.path, f.startLine, f.endLine);
      findings.push(merged);
    }
  });

  return { findings, reviewed, unreviewed, rejected };
}

/**
 * One changed-range span as `[start, end]`. Accepts both shapes a caller can
 * hold (#3747): the `{ start, end }` objects `branch-diff.js`
 * `changedFilesSinceBase()` returns, and `[start, end]` pairs. The single
 * normalization point, so the standalone and release-gate paths cannot diverge.
 * @param {{start: number, end: number}|number[]} span
 * @returns {number[]}
 */
function toSpan(span) {
  return Array.isArray(span) ? span : [span.start, span.end];
}

/** The refactor criteria file, relative to the project root (#3797). */
const REFACTOR_CRITERIA_REL = '.claude/metadata/refactor-review-criteria.json';

/**
 * Read the `/code-review --refactor` criteria (#3797).
 * @param {string} [root] project root (default: cwd)
 * @returns {{version: number, criteria: Array<{id: string, name: string, lookFor: string, wideScan: boolean}>}}
 */
function loadRefactorCriteria(root = process.cwd()) {
  return JSON.parse(fs.readFileSync(path.join(root, REFACTOR_CRITERIA_REL), 'utf8'));
}

/**
 * The refactor criteria as brief text: one line per criterion — its id as the
 * finding category, its look-for text, and `wideScan` when a match triggers the
 * parent's all-files scan.
 * @param {{criteria: object[]}} doc
 * @returns {string}
 */
function refactorCriteriaText(doc) {
  return (doc.criteria || [])
    .map((c) => `- \`${c.id}\` (${c.name})${c.wideScan ? ' [wideScan]' : ''}: ${c.lookFor}`)
    .join('\n');
}

/**
 * The merged findings the parent runs the all-files scan for (#3797): those
 * whose category is a criterion marked `wideScan`. Order is preserved.
 * @param {object[]} findings — mergeShardResults() `findings`, or inline Step 6 findings
 * @param {{criteria: object[]}} doc — the refactor criteria
 * @returns {object[]}
 */
function wideScanCandidates(findings, doc) {
  const wide = new Set((doc.criteria || []).filter((c) => c.wideScan).map((c) => c.id));
  return (findings || []).filter((f) => wide.has(f.category));
}

/**
 * The Agent request for one shard reviewer (#3504): the read-only
 * `idpf-code-reviewer` type, with the parent's not-found fallback step
 * (#3500). The prompt carries facts only — the shard's files, the Step 5
 * criteria, the Step 5c domain questions and the --diff changed ranges when
 * present — and names the result schema the parent validates against.
 *
 * @param {object} input
 * @param {number} input.shard          1-based shard number
 * @param {string[]} input.files        the shard's files, from partitionQueue()
 * @param {string} input.criteria       the Step 5 criteria, as text
 * @param {string} [input.domainQuestions] Step 5c questions, under --with
 * @param {Object<string, Array<{start: number, end: number}|number[]>>} [input.ranges] path → spans, under
 *   --diff; each span is a `{ start, end }` object (the `changedFilesSinceBase()` shape) or a
 *   `[start, end]` pair, both rendered as `start-end` (#3747)
 * @param {string} [input.root]          project root for the brief context (default: cwd)
 * @param {boolean} [input.refactor]     `--refactor` (#3797): the brief carries the
 *   refactor criteria from refactor-review-criteria.json in place of `criteria`,
 *   drops `domainQuestions`, and keeps the reviewer inside its shard — the
 *   parent runs the all-files scan after mergeShardResults()
 * @returns {{description: string, subagent_type: string, prompt: string, onNotFound?: string}}
 */
function buildShardRequest({ shard, files = [], criteria = '', domainQuestions = '', ranges, base, skills = [], root = process.cwd(), refactor = false } = {}) {
  const lines = refactor
    ? [
      `Review code-review shard ${shard}: a refactor-only review. Read each file below in full and report every refactor candidate against the refactor criteria; a bug or security problem you notice is reported too, with category \`correctness\` or \`security\`. Supply no diffTag.`,
      'Do not search outside your shard: for a criterion marked wideScan, report the candidate in your file only — the parent runs the all-files scan for other sites after merging every shard.',
      '',
    ]
    : [
      `Review code-review shard ${shard}: read each file below in full and judge it against the criteria. Supply no diffTag.`,
      '',
    ];
  // Specialist, domains and absolute frameworkPath, resolved at spawn (#3501):
  // always present — root defaults to the project the parent runs in.
  const { resolveBriefContext, briefContextLines } = require('./specialist-resolver.js');
  lines.push(...briefContextLines(resolveBriefContext({ root })));
  // Facts the gate's reviewer needs and the charter to judge against (#3505):
  // the base, the charter path, the skill paths — never the branch's account
  // of itself (commit messages, issue bodies, CHANGELOG text, a summary).
  const abs = (p) => path.resolve(root, p).split(path.sep).join('/');
  if (base && base.sha) lines.push(`- Base: \`${base.ref || base.sha}\` (${base.sha})`);
  lines.push(`- CHARTER.md: \`${abs('CHARTER.md')}\``);
  if (skills.length > 0) lines.push(`- Skills: ${skills.map((s) => `\`${abs(s)}\``).join(', ')}`);
  lines.push('');
  lines.push('### Files', ...files.map((f) => `- \`${f}\``), '');
  // --refactor (#3797): the refactor criteria replace the Step 5 criteria, and
  // domain criteria are not refactor criteria — neither reaches the brief.
  if (refactor) {
    lines.push('### Refactor criteria', refactorCriteriaText(loadRefactorCriteria(root)));
  } else {
    lines.push('### Criteria', criteria);
    if (domainQuestions) lines.push('', '### Domain questions', domainQuestions);
  }
  if (ranges && Object.keys(ranges).length > 0) {
    lines.push('', '### Changed ranges (context only)');
    for (const [file, spans] of Object.entries(ranges)) {
      lines.push(`- \`${file}\`: ${(spans || []).map(toSpan).map(([a, b]) => `${a}-${b}`).join(', ')}`);
    }
  }
  lines.push('', '### Result', `Reply with ONE JSON document valid against ${SCHEMA_REL}: filesReviewed[] and findings[] — and nothing else.`);
  // The project's framework-config.json agents override, when set (#4553).
  return require('./agent-override.js').withAgentOverride(require('./subagent-fallback.js').withFallback({
    description: `Code review shard ${shard} ${require('./agent-override.js').spawnLabel('idpf-code-reviewer', root)}`,
    subagent_type: 'idpf-code-reviewer',
    prompt: lines.join('\n'),
  }), root);
}

/**
 * The Release Review Gate's shard requests (#3505): the gate always splits, so
 * Step 6 never runs in the release session. Partitions the queued files for N
 * reviewers — N defaults to the `/work --concurrent` agents default — and
 * builds one author-free brief per shard: facts only (base, files, ranges,
 * charter path, criteria, domain questions, skills, project context). Any other
 * field the caller passes — a commit list, an issue body, a summary — is
 * ignored by construction, never forwarded.
 *
 * @param {object} input
 * @param {{ref: string, sha: string}} input.base  the base the gate resolved
 * @param {Array<{path: string, lines: number}>} input.files  the Step 4 queue
 * @param {Object<string, Array<{start: number, end: number}|number[]>>} [input.ranges]  path → spans, either
 *   shape buildShardRequest() accepts
 * @param {string} input.criteria  the Step 5 criteria, as text
 * @param {string} [input.domainQuestions]  Step 5c questions
 * @param {string[]} [input.skills]  skill file paths, relative to root
 * @param {number} [input.agents]  N; default the /work --concurrent default
 * @param {string} [input.root]  project root (default: cwd)
 * @returns {object[]} one spawn request per non-empty shard
 */
function buildGateShardRequests({ base, files = [], ranges = {}, criteria = '', domainQuestions = '', skills = [], agents, root = process.cwd() } = {}) {
  const n = agents === undefined ? require('./concurrency-plan.js').DEFAULT_MAX_AGENTS : agents;
  const shards = partitionQueue(files, n);
  return shards.map((shardFiles, i) => buildShardRequest({
    shard: `${i + 1}/${shards.length}`,
    files: shardFiles,
    criteria,
    domainQuestions,
    // Either span shape passes through: buildShardRequest() normalizes (#3747).
    ranges: Object.fromEntries(shardFiles.filter((f) => ranges[f]).map((f) => [f, ranges[f]])),
    base,
    skills,
    root,
  }));
}

module.exports = {
  buildGateShardRequests,
  loadRefactorCriteria,
  refactorCriteriaText,
  wideScanCandidates,
  SCHEMA_PATH,
  SHARD_LINE_CAP,
  partitionQueue,
  shardReport,
  mergeShardResults,
  validateShardResult,
  buildShardRequest,
};
