// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * review-repair.js — Which review findings carry a deterministic fix, decided
 * by criterion id (#3544).
 *
 * Measured over 40 issues reviewed twice, most first-review findings were a
 * missing section the review itself had already worked out — #3509 Review #1
 * wrote the exact `**Depends on:**` line and deployment classification, then
 * returned `pending`, and a resolve cycle plus a full re-review pasted them
 * in. `/review-issue` now writes such a fix before finalize, unprompted and
 * listed in the comment, and `/resolve-review` classifies by the same data.
 *
 * Keyed by criterion **id** from `.claude/metadata/review-repairs.json`, never
 * by a slug of the display name, which drifts between reviews.
 *
 * Built-ins and shared siblings only (runtime dependency contract, #2418).
 */

const fs = require('fs');
const path = require('path');
const { DEPLOYMENT_PATH_TABLE } = require('./deployment-scope.js');

const DATA_PATH = path.join('.claude', 'metadata', 'review-repairs.json');
const NON_PASS = new Set(['warn', 'fail']);

/**
 * Read the repair data. Fails soft to an empty set: no data means nothing is
 * repairable, which leaves every finding standing — never a silent repair.
 * @param {string} [root]
 */
function loadRepairs(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root || process.cwd(), DATA_PATH), 'utf8'));
    return { ...parsed, repairs: parsed && typeof parsed.repairs === 'object' && parsed.repairs ? parsed.repairs : {} };
  } catch {
    return { repairs: {} };
  }
}

/** Whether this is the framework dev repo — `env: dev` entries apply only here. */
function isDevRepo(root) {
  return fs.existsSync(path.join(root || process.cwd(), 'CommandsSrc'));
}

/**
 * The data entry for a criterion id when it applies to this issue type and
 * review mode, else null. An omitted `mode` skips the mode filter
 * (`/resolve-review` reads findings from a comment that does not record it).
 *
 * @param {string} id
 * @param {{ type?: string, mode?: string, devRepo?: boolean, data?: object, root?: string }} ctx
 */
function repairEntry(id, ctx = {}) {
  const data = ctx.data || loadRepairs(ctx.root);
  // #3578: injected ctx.data is not normalized by loadRepairs — guard a
  // missing `repairs` object and rule out prototype keys such as `constructor`.
  const repairs = data && typeof data.repairs === 'object' && data.repairs ? data.repairs : {};
  if (!id || !Object.prototype.hasOwnProperty.call(repairs, id)) return null;
  const entry = repairs[id];
  if (!entry) return null;
  // #3564: an entry without array `types`/`modes` is malformed — not
  // repairable, whatever the caller supplied. Fails soft, like loadRepairs.
  if (!Array.isArray(entry.types) || !Array.isArray(entry.modes)) return null;
  if (ctx.type && !entry.types.includes(ctx.type)) return null;
  if (ctx.mode && !entry.modes.includes(ctx.mode)) return null;
  if (entry.env === 'dev') {
    const dev = typeof ctx.devRepo === 'boolean' ? ctx.devRepo : isDevRepo(ctx.root);
    if (!dev) return null;
  }
  return entry;
}

/**
 * Is this finding a pre-finalize repair? Repairable means: a warn or fail, a
 * criterion id whose entry applies here and is marked `preFinalize`, and a
 * concrete fix — the exact text or value to write. A finding whose fix cannot
 * be stated concretely is never repairable.
 *
 * A `test-ac` entry (#3588) also passes `checkTestAc`: `fix` is the AC text,
 * `files` the Files-to-modify paths it adds (default: the AC's own paths). A
 * refusal carries a named reason (`non-test-path: <path> …`, `no-suite-runs:
 * <path> …`, `conventions-unreadable: …`, `no-test-path: …`) and the finding
 * goes to /resolve-review Pass 2; an accepted one returns `files`.
 *
 * A `title` entry (#4615) takes the new title as `fix`; one `composeTitle()`
 * refuses (a placeholder, a bare prefix, two lines) is not concrete.
 *
 * A `deployment-impact` entry given `ctx.body` (#3986) is decided by
 * `deriveDeploymentImpact` alone: repairable with the derived line as `fix`
 * whether or not the finding carries one; a failed derivation is not
 * repairable (`unclassified: <paths>` with `unknown`, or `underivable`).
 *
 * @param {{ id?: string, status?: string, fix?: string, files?: string[] }} finding
 * @param {object} ctx - see repairEntry; plus `body` (the issue body, for
 *   derived kinds), and `readConventions(root)` and `resolveSuites(root)`
 *   injection points for the test-ac guard
 * @returns {{ repairable: boolean, id: string|null, kind: string|null, reason: string|null, files?: string[], fix?: string, unknown?: string[] }}
 */
function classifyRepair(finding, ctx = {}) {
  const id = finding && finding.id ? String(finding.id) : null;
  const no = (reason, kind = null) => ({ repairable: false, id, kind, reason });
  if (!finding || !NON_PASS.has(finding.status)) return no('status');
  const entry = repairEntry(id, ctx);
  if (!entry) return no('not-repairable');
  if (!entry.preFinalize) return no('not-pre-finalize', entry.kind);
  if (entry.kind === 'deployment-impact' && typeof ctx.body === 'string') {
    // #3986: a derived kind — the derivation is the fix, so no reviewer-written
    // `fix` is required, and a reviewer's `fix` cannot rescue a failed derivation.
    // Same presence test as the helper, so classify and write never disagree.
    if (hasImpactSection(ctx.body.split(/\r?\n/))) return no('already-present', entry.kind);
    const d = deriveDeploymentImpact(ctx.body, { root: ctx.root });
    if (!d.line) {
      const reason = d.unknown.length ? `unclassified: ${d.unknown.join(', ')}` : 'underivable';
      return { ...no(reason, entry.kind), unknown: d.unknown };
    }
    return { repairable: true, id, kind: entry.kind, reason: null, fix: d.line };
  }
  if (typeof finding.fix !== 'string' || finding.fix.trim() === '') return no('no-concrete-fix', entry.kind);
  if (entry.kind === 'title') {
    const { reason } = composeTitle('', finding.fix);
    if (reason) return no(reason, entry.kind);
  }
  if (entry.kind === 'test-ac') {
    const guard = checkTestAc(finding, ctx);
    if (guard.reason) return no(guard.reason, entry.kind);
    return { repairable: true, id, kind: entry.kind, reason: null, files: guard.files };
  }
  return { repairable: true, id, kind: entry.kind, reason: null };
}

// ─── Test-only AC guard (kind: test-ac, #3588) ───

// The conventions file lives in a copied skill, so it is read from the
// project, never the hub. Absent or unreadable fails closed: the finding is
// asked in /resolve-review Pass 2, never written unprompted.
const CONVENTIONS_PATH = path.join('.claude', 'skills', 'tdd-refactor-coverage-audit', 'resources', 'test-coverage-conventions.json');
const CONVENTIONS_LABEL = CONVENTIONS_PATH.replace(/\\/g, '/');

// Suite roles that cover files without running their tests. Roles are an open
// string (framework-config.schema.json), so this names the two known
// non-test roles rather than allowlisting test ones.
const NON_TEST_ROLES = new Set(['lint', 'compile-check']);

function defaultReadConventions(root) {
  return JSON.parse(fs.readFileSync(path.join(root || process.cwd(), CONVENTIONS_PATH), 'utf8'));
}

function defaultResolveSuites(root) {
  return require('./test-runner.js').resolveSuites(root || process.cwd());
}

/**
 * Glob → RegExp for testPatterns and suite `match[]`: `{dir}/` and `**\/` match
 * zero or more leading directories, `{stem}` one non-empty segment, `**` any
 * run, `*` within a segment. Everything else is literal.
 */
function patternToRegex(pattern) {
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith('{dir}/', i)) { re += '(?:.*/)?'; i += 6; continue; }
    if (pattern.startsWith('{stem}', i)) { re += '[^/]+'; i += 6; continue; }
    if (pattern.startsWith('**/', i)) { re += '(?:.*/)?'; i += 3; continue; }
    if (pattern.startsWith('**', i)) { re += '.*'; i += 2; continue; }
    const c = pattern[i];
    if (c === '*') re += '[^/]*';
    else re += /[.+^$()|{}[\]\\?]/.test(c) ? `\\${c}` : c;
    i++;
  }
  return new RegExp(`${re}$`);
}

function normalizePath(p) {
  return String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

// A bare (unbackticked) token is a path when it has a directory separator or
// ends in a file extension, and carries no whitespace or URL scheme. Erring toward "path" is
// the safe direction: a misread token is a non-test path, which prompts.
const EXTENSION = /\.[A-Za-z0-9]{1,8}$/;

function isPathToken(t) {
  if (!/^[\w.@~/-]+$/.test(t)) return false;
  return t.includes('/') || EXTENSION.test(t);
}

// A backticked token is delimited, so its shape alone decides (#3589): a path
// separator (`/` or `\`) or a trailing file extension makes it a path whatever
// other characters it carries — a Windows path or one with a space reaches the
// non-test check and refuses instead of being skipped, which failed open.
function isBacktickedPath(t) {
  return t.includes('/') || t.includes('\\') || EXTENSION.test(t);
}

/** Every path the AC text names: backticked tokens, then bare tokens with a `/` and an extension. */
function pathsInText(text) {
  const found = [];
  const add = (t) => { const p = normalizePath(t); if (p && !found.includes(p)) found.push(p); };
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const t = m[1].trim();
    if (isBacktickedPath(t)) add(t);
  }
  const bare = text.replace(/`[^`]*`/g, ' ');
  for (const raw of bare.split(/\s+/)) {
    const t = raw.replace(/^[("'[]+/, '').replace(/[)"'\],.;:!?]+$/, '');
    if (t.includes('/') && EXTENSION.test(t) && isPathToken(t)) add(t);
  }
  return found;
}

/**
 * The guard: every path the AC names, and every Files-to-modify path it adds
 * (`finding.files`, defaulting to the AC's own paths), must be a test path
 * under the conventions file's `testPatterns`, and a declared suite that runs
 * tests must cover it. Returns `{ reason }` naming the first refusal, or
 * `{ reason: null, files }`.
 *
 * @param {{ fix: string, files?: string[] }} finding
 * @param {{ root?: string, readConventions?: Function, resolveSuites?: Function }} ctx
 */
function checkTestAc(finding, ctx = {}) {
  const acPaths = pathsInText(finding.fix);
  const files = Array.isArray(finding.files) && finding.files.length
    ? [...new Set(finding.files.map(normalizePath).filter(Boolean))]
    : acPaths;
  const all = [...new Set([...acPaths, ...files])];
  if (all.length === 0) return { reason: 'no-test-path: the AC names no test file' };

  let conventions;
  try {
    conventions = (ctx.readConventions || defaultReadConventions)(ctx.root);
  } catch (err) {
    return { reason: `conventions-unreadable: ${CONVENTIONS_LABEL} (${err && err.message ? err.message : err})` };
  }
  const languages = conventions && typeof conventions.languages === 'object' && conventions.languages;
  if (!languages) return { reason: `conventions-unreadable: ${CONVENTIONS_LABEL} declares no languages` };
  const testRes = [];
  for (const lang of Object.values(languages)) {
    for (const p of (lang && Array.isArray(lang.testPatterns) ? lang.testPatterns : [])) {
      if (typeof p === 'string') testRes.push(patternToRegex(p));
    }
  }

  for (const p of all) {
    if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..') || !testRes.some((re) => re.test(p))) {
      return { reason: `non-test-path: ${p} is not a test path under ${CONVENTIONS_LABEL}` };
    }
  }

  let resolved;
  try {
    resolved = (ctx.resolveSuites || defaultResolveSuites)(ctx.root);
  } catch {
    resolved = null;
  }
  const suites = (resolved && Array.isArray(resolved.suites) ? resolved.suites : []).filter((s) =>
    s && s.execution !== 'manual-only' && !NON_TEST_ROLES.has(s.role) && Array.isArray(s.match));
  for (const p of all) {
    const runs = suites.some((s) =>
      s.match.some((g) => typeof g === 'string' && patternToRegex(g).test(p))
      && !(Array.isArray(s.exclude) ? s.exclude : []).some((g) => typeof g === 'string' && patternToRegex(g).test(p)));
    if (!runs) return { reason: `no-suite-runs: ${p} is run by no declared test suite (resolveSuites source: ${(resolved && resolved.source) || 'unavailable'})` };
  }
  return { reason: null, files };
}

// ─── Applying a test-ac repair (#3588) ───

const FILES_HEADERS = new Set(['**files to modify:**', '**files:**']);
const BLOCK_LINE = /^\s*(?:[-*+]\s|\|)/;

function headingLevel(line) {
  const m = line.match(/^\s*(#{1,6})\s+\S/);
  return m ? m[1].length : null;
}

/** Index to insert a new criterion at: after the AC section's last checkbox item. */
function locateAcInsert(lines) {
  const { computeFenceMask, matchCheckboxLine, isBoldMarker, ACCEPTANCE_CRITERIA_HEADINGS } = require('./checkbox-scan.js');
  const mask = computeFenceMask(lines);
  for (const form of ACCEPTANCE_CRITERIA_HEADINGS) {
    const start = lines.findIndex((l, i) => !mask[i] && form.pattern.test(l.toLowerCase()));
    if (start === -1) continue;
    let insertAt = start + 1;
    for (let j = start + 1; j < lines.length; j++) {
      if (mask[j]) continue;
      const level = headingLevel(lines[j]);
      if (level !== null && (form.level === null || level <= form.level)) break;
      if (level === null && isBoldMarker(lines[j])) break;
      if (matchCheckboxLine(lines[j])) {
        insertAt = j + 1;
        // Keep an item's indented continuation lines with it.
        while (insertAt < lines.length && /^\s+\S/.test(lines[insertAt]) && !matchCheckboxLine(lines[insertAt])) insertAt++;
      }
    }
    return { start, insertAt };
  }
  return null;
}

/**
 * Add paths to the `**Files to modify:**` declaration, keeping the one-block
 * shape `extractFilesToModifySection` accepts: bullets join a bullet list, a
 * row joins a table, and an absent declaration is written as one bullet block
 * before the AC section.
 */
function addDeclaredFiles(lines, paths, acStart) {
  const { computeFenceMask } = require('./checkbox-scan.js');
  const mask = computeFenceMask(lines);
  const header = lines.findIndex((l, i) => !mask[i] && FILES_HEADERS.has(l.trim().toLowerCase()));
  const out = lines.slice();
  if (header === -1) {
    out.splice(acStart, 0, '**Files to modify:**', ...paths.map((p) => `- \`${p}\``), '');
    return out;
  }
  let first = header + 1;
  while (first < out.length && out[first].trim() === '') first++;
  const isTable = first < out.length && out[first].trim().startsWith('|');
  let last = first - 1;
  // #3602: an indented continuation line under a bullet belongs to the block,
  // as locateAcInsert keeps one with its AC item — else `last` stops early and
  // new entries are spliced mid-list. Tables have no continuation lines.
  const inBlock = (line) => BLOCK_LINE.test(line) || (!isTable && last >= first && /^\s+\S/.test(line));
  while (last + 1 < out.length && inBlock(out[last + 1])) last++;
  if (last < first) {
    out.splice(header + 1, 0, ...paths.map((p) => `- \`${p}\``));
    return out;
  }
  if (isTable) {
    const cols = Math.max(1, out[first].trim().replace(/^\||\|$/g, '').split('|').length);
    // #3602: an unescaped '|' in a cell splits the row; so does a '\' left
    // unescaped before one (#4362). escapeTableCell is the writer
    // scope-drift-check's table reader inverts (#3613), so applyTestAcRepair's
    // parse-back reads the row as the path it was given.
    const { escapeTableCell } = require('../scope-drift-check.js');
    out.splice(last + 1, 0, ...paths.map((p) => `| ${[`\`${escapeTableCell(p)}\``, ...Array(cols - 1).fill('')].join(' | ')} |`));
    return out;
  }
  let bullet = last;
  while (bullet > first && !/^\s*[-*+]\s/.test(out[bullet])) bullet--;
  const marker = (out[bullet].match(/^(\s*[-*+])\s/) || [null, '-'])[1];
  out.splice(last + 1, 0, ...paths.map((p) => `${marker} \`${p}\``));
  return out;
}

/**
 * Write an accepted `test-ac` repair into the body, before finalize: append
 * the AC to the Acceptance Criteria section and any test file not yet declared
 * to `**Files to modify:**`, so `scope-drift-check.js` never halts on the new
 * test file. The returned `repair` is the findings `repairs` record
 * (`before` empty — nothing was replaced; `after` the text written), rendered
 * ✅ repaired in the review comment so it can be reverted.
 *
 * Writes nothing — `applied: false` with a reason — when the body has no AC
 * section, when the AC and every file are already present, or when the
 * written body does not parse back to the AC and paths it was given.
 *
 * @param {string} body
 * @param {{ criterion: string, ac: string, files?: string[] }} repair
 * @returns {{ applied: boolean, body: string, repair: {criterion: string, before: string, after: string}|null, reason: string|null }}
 */
function applyTestAcRepair(body, { criterion, ac, files } = {}) {
  const text = typeof body === 'string' ? body : '';
  const none = (reason) => ({ applied: false, body: text, repair: null, reason });
  const acText = typeof ac === 'string' ? ac.trim() : '';
  if (!acText) return none('no-ac: the repair carries no acceptance-criterion text');

  const { extractAcceptanceCriteria } = require('./checkbox-scan.js');
  const { extractFilesToModifySection } = require('../scope-drift-check.js');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let lines = text.split(/\r?\n/);
  const loc = locateAcInsert(lines);
  if (!loc) return none('no-ac-section: the body has no Acceptance Criteria section to append to');

  const hasAc = extractAcceptanceCriteria(text).items.some((i) => i.text === acText);
  const declared = new Set(extractFilesToModifySection(text).paths.map(normalizePath));
  const toAdd = [...new Set((Array.isArray(files) ? files : []).map(normalizePath).filter(Boolean))]
    .filter((p) => !declared.has(p));
  if (hasAc && toAdd.length === 0) return none('already-present: the AC and its test files are already in the body');

  const acLine = `- [ ] ${acText}`;
  if (!hasAc) lines.splice(loc.insertAt, 0, acLine);
  if (toAdd.length) lines = addDeclaredFiles(lines, toAdd, loc.start);
  const next = lines.join(eol);

  const paths = extractFilesToModifySection(next).paths.map(normalizePath);
  const ok = extractAcceptanceCriteria(next).items.some((i) => i.text === acText) && toAdd.every((p) => paths.includes(p));
  if (!ok) return none('write-unverified: the written body does not parse back to the AC and its files');

  const after = [];
  if (!hasAc) after.push(acLine);
  if (toAdd.length) after.push(`**Files to modify:** + ${toAdd.map((p) => `\`${p}\``).join(', ')}`);
  return { applied: true, body: next, repair: { criterion: criterion || null, before: '', after: after.join('\n') }, reason: null };
}

// ─── Deployment Impact derivation (kind: deployment-impact) ───

// Paths that never reach a user project — the `userProject` answers of the
// shared table in deployment-scope.js (#3565), which also records why a path
// such as CHANGELOG.md is dev-only here yet deployed for the changelog.
// Anything matched by neither this nor a deploymentFiles mapping is
// `unknown`, and one unknown path means no repair.
const DEV_ONLY = DEPLOYMENT_PATH_TABLE.filter((r) => r.userProject === 'dev-only').map((r) => r.pattern);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** One path → `{ scope: 'deployed'|'dev-only'|'unknown', area? }`. */
function classifyDeployPath(p, manifest, minimize) {
  const d = manifest.deploymentFiles || {};
  if (DEV_ONLY.some((re) => re.test(p))) return { scope: 'dev-only' };

  // Commands: source, Stage 1 and Stage 2 outputs share a file name.
  const cmd = p.match(/^(?:CommandsSrc|\.claude\/commands|\.min-mirror\/Templates\/commands)\/([^/]+\.md)$/);
  if (cmd) {
    const entry = ((d.commands && d.commands.registry) || []).find((c) => c.file === cmd[1]);
    if (!entry) return { scope: 'unknown' };
    return entry.env === 'dev' ? { scope: 'dev-only' } : { scope: 'deployed', area: 'commands' };
  }

  // Rules: the source, its .min-mirror copies (incl. a .dev.md side-file), the dev repo's .claude/rules/ output.
  const rules = Array.isArray(d.rules) ? d.rules : [];
  const ruleHits = rules.filter((r) => {
    const mirror = `.min-mirror/${r.src}`;
    return p === r.src || p === mirror || p === mirror.replace(/\.md$/, '.dev.md') || p === `.claude/rules/${r.dest}`;
  });
  if (ruleHits.length) {
    // This repo's .claude/rules/ holds `dev` and `both` outputs, so a dest
    // shared by a dev and a deployed variant (01-…) ships only when a `both`
    // entry owns it; a source or mirror path ships when any non-dev entry does.
    const ships = p.startsWith('.claude/rules/')
      ? ruleHits.some((r) => r.env === 'both')
      : ruleHits.some((r) => r.env !== 'dev');
    return ships ? { scope: 'deployed', area: 'rules' } : { scope: 'dev-only' };
  }

  // Deployed target directories (a new file there ships once registered).
  const dirs = [
    ['.claude/scripts/shared/', 'scripts'],
    [(d.scripts && d.scripts.hooks && d.scripts.hooks.target) || '.claude/hooks/', 'hooks'],
    [(d.metadata && d.metadata.source) || '.claude/metadata/', 'metadata'],
    [(d.recipes && d.recipes.source) || '.claude/recipes/', 'recipes'],
    [(d.agents && d.agents.source) || '.claude/agents/idpf/', 'agents'],
  ];
  for (const [prefix, area] of dirs) if (p.startsWith(prefix)) return { scope: 'deployed', area };
  if (p === 'framework-manifest.json') return { scope: 'deployed', area: 'manifest' };
  if (p.startsWith('Skills/Packaged/')) return { scope: 'deployed', area: 'skills' };

  // Stage 2 documents: minimize-config.json includedDirectories, or their .min-mirror/ copy.
  if (minimize) {
    const rel = p.replace(/^\.min-mirror\//, '');
    const excluded = (minimize.excludedFiles || []).includes(rel);
    const included = (minimize.includedDirectories || []).some((dir) => rel.startsWith(`${dir}/`));
    if (included) return excluded ? { scope: 'dev-only' } : { scope: 'deployed', area: 'docs' };
  }
  return { scope: 'unknown' };
}

/**
 * Derive the Deployment Impact line from the body's `**Files to modify:**`
 * against `framework-manifest.json` `deploymentFiles` (and, for Stage 2
 * documents, `minimize-config.json`). Returns `classification: null` — no
 * repair, the finding stands — when there is no declaration, no manifest, or
 * any path cannot be classified.
 *
 * @param {string} body
 * @param {{ root?: string }} [opts]
 * @returns {{ classification: 'dev-only'|'deployed'|null, areas: string[], unknown: string[], line: string|null }}
 */
function deriveDeploymentImpact(body, opts = {}) {
  const root = opts.root || process.cwd();
  const none = (unknown = []) => ({ classification: null, areas: [], unknown, line: null });
  const { parseDeclaredScope } = require('../scope-drift-check.js');
  const paths = (parseDeclaredScope(typeof body === 'string' ? body : '').authoredPaths || []).map((p) => p.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (paths.length === 0) return none();
  const manifest = readJson(path.join(root, 'framework-manifest.json'));
  if (!manifest || !manifest.deploymentFiles) return none(paths);
  const minimize = readJson(path.join(root, '.claude', 'scripts', 'framework', 'minimize-config.json'));

  const areas = new Set();
  const unknown = [];
  for (const p of paths) {
    const c = classifyDeployPath(p, manifest, minimize);
    if (c.scope === 'unknown') unknown.push(p);
    else if (c.scope === 'deployed') areas.add(c.area);
  }
  if (unknown.length) return none(unknown);
  if (areas.size === 0) return { classification: 'dev-only', areas: [], unknown: [], line: '**Deployment Impact:** dev-only' };
  const sorted = [...areas].sort();
  return { classification: 'deployed', areas: sorted, unknown: [], line: `**Deployment Impact:** deployed (${sorted.join(', ')})` };
}

// A body already assessed carries a section marker, never a mere mention: a
// `**Deployment Impact:**` bold label (optionally bulleted), a Deployment
// Impact heading, or the 'Impact: dev-only|deployed' shorthand the
// deployment-impact-assessed criterion also accepts. A prose line naming the
// phrase is not a section (#3986 review: its own body mentions it).
// Tested against the line with its indent, any blockquote markers and any
// bullet or numbered-list marker removed. A plain unbolded label and a table
// row whose first cell is the label, with or without a leading pipe, count too (#3992): the autoCheck accepts
// any Deployment Impact section, so a form missed here gets a second line.
// Every GFM emphasis wrapper counts, alone or combined — `**`, `__`, `*`, `_`,
// `***`, `**_` — in the label, the Impact shorthand and a table row's first
// cell alike, with the colon inside or outside. An emphasized label with no
// colon counts only when an impact value or the end of the line follows, so
// emphasized prose ('**Deployment Impact** is pending') is still a mention.
// A task-list box or a tab after the list marker is removed too (#3997).
const IMPACT_PRESENT = [
  /^[*_]{1,3}Deployment Impact(?::[*_]{1,3}|[*_]{1,3}:)/i,
  /^[*_]{1,3}Deployment Impact[*_]{1,3}(?: *(?:dev-only|deployed)\b| *$)/i,
  /^Deployment Impact:/i,
  /^#{1,6} +Deployment Impact\b/i,
  /^(?:[*_]{1,3}Impact(?::[*_]{1,3}|[*_]{1,3}:)|Impact:) *(?:dev-only|deployed)\b/i,
  // The leading pipe is optional in a GFM table row.
  /^\|? *[*_]{0,3}Deployment Impact:?[*_]{0,3}:? *\|/i,
];
// Indexes into IMPACT_PRESENT that impactMarkerForm() names (#4131).
const IMPACT_HEADING = 3;
const IMPACT_TABLE_ROW = 5;

/** The marker form of a line — 'line', 'heading' or 'table-row' — or null when it is no marker. */
function impactMarkerForm(line) {
  const { matchCheckboxLine } = require('./checkbox-scan.js');
  let t = line.trimStart();
  while (/^>/.test(t)) t = t.slice(1).trimStart();
  const unlisted = t.replace(/^(?:[-*+]|\d+[.)])[ \t]+/, '');
  if (unlisted !== t) {
    // A task-list item: the shared checkbox matcher yields the text after the box.
    const box = matchCheckboxLine(`- ${unlisted}`);
    t = box ? box.text : unlisted;
  }
  const i = IMPACT_PRESENT.findIndex((re) => re.test(t));
  if (i < 0) return null;
  if (i === IMPACT_TABLE_ROW) return 'table-row';
  return i === IMPACT_HEADING ? 'heading' : 'line';
}

/**
 * The prefix a marker line carries — indent, blockquote markers, a list marker
 * and a task-list box — kept when the line is replaced (#4131). Consumed one
 * simple pattern at a time; possibly the empty string.
 */
function markerPrefix(line) {
  let k = 0;
  const take = (re) => {
    const m = re.exec(line.slice(k));
    if (m) k += m[0].length;
    return Boolean(m);
  };
  take(/^[ \t]+/);
  while (take(/^>[ \t]*/));
  if (take(/^(?:[-*+]|\d+[.)])[ \t]+/)) {
    // The task box: the shared checkbox matcher yields the text after it.
    const { matchCheckboxLine } = require('./checkbox-scan.js');
    const rest = line.slice(k);
    const box = matchCheckboxLine(`- ${rest}`);
    if (box && box.text) k += rest.indexOf(box.text);
  }
  return line.slice(0, k);
}

// Structural line starts a heading's span never absorbs as its paragraph (#4131):
// a heading, a bold-label section (`**Label:**`, `__Label:__`, colon inside or
// outside), a list item, a table row, a fence, a blockquote, a horizontal rule
// or an HTML comment.
const NOT_PROSE = [
  /^#{1,6}(?:\s|$)/,
  /^(?:\*\*|__)[^*_]+?(?::(?:\*\*|__)|(?:\*\*|__):)/,
  /^(?:[-*+]|\d+[.)])(?:\s|$)/,
  /\|/,
  /^(?:```|~~~)/,
  /^>/,
  /^<!--/,
];

/** Whether a line is plain prose: non-blank, no structural start, not a horizontal rule. */
function isPlainProse(line) {
  const t = line.trim();
  const isRule = /^(?:-{3,}|\*{3,}|_{3,})$/.test(t.replace(/[ \t]/g, ''));
  return t !== '' && !isRule && !NOT_PROSE.some((re) => re.test(t));
}

/** Whether any unfenced line is a Deployment Impact section marker. */
function hasImpactSection(lines) {
  const { computeFenceMask } = require('./checkbox-scan.js');
  const mask = computeFenceMask(lines);
  return lines.some((l, i) => !mask[i] && impactMarkerForm(l));
}

/** The refusal reason for a failed deriveDeploymentImpact(), shared by both writers. */
function derivationRefusal(derived) {
  return derived.unknown.length
    ? `unclassified: ${derived.unknown.join(', ')} cannot be classified against deploymentFiles`
    : 'underivable: no Files to modify declaration, or no framework-manifest.json deploymentFiles';
}

/**
 * Write the derived `**Deployment Impact:**` line into the body at 2a-vi.
 * It and replaceDeploymentImpact() at /resolve-review Pass 2 (#4131) are the
 * only writers of that line (#3986), so every reviewer reaches the same
 * verdict from the same body. Placed before the Acceptance Criteria
 * section (the /bug and /enhancement template order), else appended.
 *
 * Writes nothing — `applied: false`, body unchanged — when the body already
 * carries the section (so a second application is a no-op) or when the
 * derivation fails; `unknown` then names the paths that could not be classified.
 *
 * @param {string} body
 * @param {{ root?: string, criterion?: string }} [opts]
 * @returns {{ applied: boolean, body: string, repair: {criterion: string|null, before: string, after: string}|null, reason: string|null, unknown: string[] }}
 */
function applyDeploymentImpactRepair(body, opts = {}) {
  return insertDeploymentImpact(body, opts, deriveDeploymentImpact);
}

/** applyDeploymentImpactRepair()'s insertion, its line from `derive` (#4538: a resolver's proposal). */
function insertDeploymentImpact(body, opts, derive) {
  const text = typeof body === 'string' ? body : '';
  const none = (reason, unknown = []) => ({ applied: false, body: text, repair: null, reason, unknown });
  let lines = text.split(/\r?\n/);
  if (hasImpactSection(lines)) {
    return none('already-present: the body already carries a Deployment Impact section');
  }

  const derived = derive(text, opts);
  if (!derived.line) return none(derivationRefusal(derived), derived.unknown);

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const loc = locateAcInsert(lines);
  if (loc) {
    // A blank line before as well when the AC heading directly follows text,
    // so the new line never joins the previous paragraph or list.
    const lead = loc.start > 0 && lines[loc.start - 1].trim() !== '' ? [''] : [];
    lines.splice(loc.start, 0, ...lead, derived.line, '');
  } else {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    lines = [...lines, '', derived.line, ''];
  }
  return {
    applied: true,
    body: lines.join(eol),
    repair: { criterion: opts.criterion || null, before: '', after: derived.line },
    reason: null,
    unknown: [],
  };
}

/**
 * Replace an existing Deployment Impact section with the derived line — the
 * `/resolve-review` Pass 2 Accept for a `deployment-impact` finding (#4131),
 * which reaches it only after 2a-vi's `applyDeploymentImpactRepair()` refused.
 * It and applyDeploymentImpactRepair() at 2a-vi are the only writers of that
 * line. The first unfenced marker is
 * replaced (a heading with its first paragraph); any further marker is
 * removed, so exactly one line remains. A body with no section is handed to
 * `applyDeploymentImpactRepair()`.
 *
 * Writes nothing — `applied: false`, body unchanged — when a declared path
 * cannot be classified (`unknown` names them), when the section is a table row
 * (rewriting one row would break the table), or when the line already equals
 * the derived one.
 *
 * A refusal carries `options`, the only Pass 2 answers left (#4497):
 * Provide alternative or Skip — there is no change to accept. When the
 * derivation is what refused (`unclassified`, `underivable`) and the resolver
 * passes a concrete `proposedLine` — one `**Deployment Impact:** dev-only` or
 * `deployed (<areas>)` line — the same rewrite writes that line into
 * `proposal` (`body`, `before`, `after`, `repair`) and `options` leads with
 * Accept suggestion, which writes `proposal.body` (#4538). A `table-row` or
 * `unchanged` refusal ignores a proposal, as does an applied rewrite.
 *
 * @param {string} body
 * @param {{ root?: string, criterion?: string, proposedLine?: string }} [opts]
 * @returns {{ applied: boolean, body: string, before: string, after: string|null, repair: {criterion: string|null, before: string, after: string}|null, reason: string|null, unknown: string[], options: string[]|null, proposal: {body: string, before: string, after: string, repair: object}|null }}
 */
function replaceDeploymentImpact(body, opts = {}) {
  const r = rewriteDeploymentImpact(body, opts);
  if (r.applied) return { ...r, options: null, proposal: null };
  const proposal = proposeDeploymentImpact(body, opts, r.reason);
  return { ...r, options: proposal ? PROPOSED_REWRITE_OPTIONS.slice() : REFUSED_REWRITE_OPTIONS.slice(), proposal };
}

/** What Pass 2 offers when replaceDeploymentImpact() writes nothing (#4497). */
const REFUSED_REWRITE_OPTIONS = Object.freeze(['Provide alternative', 'Skip']);
/** What it offers when that refusal carries a resolver-proposed line (#4538). */
const PROPOSED_REWRITE_OPTIONS = Object.freeze(['Accept suggestion', ...REFUSED_REWRITE_OPTIONS]);
// The one line a proposal may be: the two forms deriveDeploymentImpact() writes.
const PROPOSED_LINE = /^\*\*Deployment Impact:\*\* (?:dev-only|deployed \([^()\r\n]+\))$/;

/**
 * The resolver's proposed line written as the derived one would be, or null:
 * only after a derivation refusal, and only for a concrete line (#4538).
 */
function proposeDeploymentImpact(body, opts, reason) {
  if (!/^(?:unclassified|underivable):/.test(reason || '')) return null;
  const line = typeof opts.proposedLine === 'string' ? opts.proposedLine.trim() : '';
  if (!PROPOSED_LINE.test(line)) return null;
  const p = rewriteDeploymentImpact(body, opts, () => ({ line }));
  return p.applied ? { body: p.body, before: p.before, after: p.after, repair: p.repair } : null;
}

/** replaceDeploymentImpact()'s rewrite, its line from `derive`, before the refusal options are attached. */
function rewriteDeploymentImpact(body, opts = {}, derive = deriveDeploymentImpact) {
  const text = typeof body === 'string' ? body : '';
  const lines = text.split(/\r?\n/);
  const { computeFenceMask } = require('./checkbox-scan.js');
  const mask = computeFenceMask(lines);
  const markers = [];
  lines.forEach((l, i) => {
    const form = mask[i] ? null : impactMarkerForm(l);
    if (form) markers.push({ i, form });
  });
  if (markers.length === 0) {
    const r = insertDeploymentImpact(text, opts, derive);
    return { ...r, before: '', after: r.applied ? r.repair.after : null };
  }

  const none = (reason, before, unknown = []) => ({ applied: false, body: text, before, after: null, repair: null, reason, unknown });
  // The span each marker occupies: a heading runs through its first paragraph
  // only when that paragraph is plain prose (#4131 review cycle 2) — any
  // structural line ends it, and a heading followed by one spans itself alone.
  const prose = (j) => j < lines.length && !mask[j] && isPlainProse(lines[j]) && !impactMarkerForm(lines[j]);
  const spanEnd = ({ i, form }) => {
    if (form !== 'heading') return i;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (!prose(j)) return i;
    while (prose(j + 1)) j++;
    return j;
  };
  // Every span is measured against the original lines, and a marker inside an
  // earlier span belongs to that span — never a separate removal (#4131 review).
  const spans = [];
  for (const m of markers) {
    const last = spans[spans.length - 1];
    if (last && m.i <= last.end) continue;
    spans.push({ start: m.i, end: spanEnd(m) });
  }
  const first = spans[0];
  const before = lines.slice(first.start, first.end + 1).join('\n');
  if (markers.some((m) => m.form === 'table-row')) {
    return none('table-row: a Deployment Impact table row is not rewritten — the table would break', before);
  }

  const derived = derive(text, opts);
  if (!derived.line) return none(derivationRefusal(derived), before, derived.unknown);
  // A blockquote, list or task-list prefix is kept; only the text after it is replaced.
  const after = markerPrefix(lines[first.start]) + derived.line;
  if (spans.length === 1 && before === after) {
    return none('unchanged: the line already equals the derived one', before);
  }

  // Rebuild in one pass: the first span becomes the (prefixed) derived line; each later
  // span is dropped with one following blank line, so no double gap remains.
  const drop = new Set();
  const blankAt = new Set();
  spans.slice(1).forEach(({ start, end }) => {
    for (let j = start; j <= end; j++) drop.add(j);
    // The blank after it goes only when the line before is blank (or there is
    // none); after text or a list item it stays, so what follows never joins
    // that paragraph or becomes a lazy continuation (#4131 review).
    const leadBlank = start === 0 || lines[start - 1].trim() === '';
    if (leadBlank && end + 1 < lines.length && lines[end + 1].trim() === '') drop.add(end + 1);
    // Text on both sides: the span becomes one blank line instead, so they never join.
    if (!leadBlank && end + 1 < lines.length && lines[end + 1].trim() !== '') blankAt.add(start);
  });
  const rebuild = (from, to) => {
    const kept = [];
    for (let j = from; j <= to; j++) {
      if (j === first.start) kept.push(after);
      else if (blankAt.has(j)) kept.push('');
      else if ((j > first.start && j <= first.end) || drop.has(j)) continue;
      else kept.push(lines[j]);
    }
    return kept;
  };
  const out = rebuild(0, lines.length - 1);
  // The preview covers the whole changed region — first span through the last
  // removed span — so a removal never happens out of the user's sight.
  const regionEnd = spans[spans.length - 1].end;
  const trimTail = (arr) => { while (arr.length && arr[arr.length - 1].trim() === '') arr.pop(); return arr.join('\n'); };
  const previewBefore = trimTail(lines.slice(first.start, regionEnd + 1));
  const previewAfter = trimTail(rebuild(first.start, regionEnd));
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return {
    applied: true,
    body: out.join(eol),
    before: previewBefore,
    after: previewAfter,
    repair: { criterion: opts.criterion || null, before: previewBefore, after: previewAfter },
    reason: null,
    unknown: [],
  };
}

// ─── Title repair (kind: title, #4615) ───

// The type prefix an issue title carries (`[Bug]: `, `Story 1.2: `, `[epic] `),
// kept across a rename. TYPE_TAGS drives every form, in any case, with an
// optional number; a word not in it, bracketed or not, is title text.
const TYPE_TAGS = ['Bug', 'Enhancement', 'Story', 'Epic', 'PRD', 'Proposal', 'QA', 'Audit', 'Branch'];
const TYPE_TAG = `(?:${TYPE_TAGS.join('|')})[ 0-9.]*`;
// `[Tag]`, `[Tag]:` or `Tag:`.
const TITLE_PREFIX = new RegExp(`^(?:\\[${TYPE_TAG}\\]:?|${TYPE_TAG}:)\\s*`, 'i');
// A branch tracker: what follows is the branch name, which active-label.js
// getAllOpenTrackers reads back, so the title is never rewritten.
const BRANCH_TRACKER = /^\s*Branch:/i;
// GitHub's issue title limit.
const TITLE_MAX = 256;
const PLACEHOLDER_TITLE = /^(?:tbd|to be documented|\.{3}|…)$/i;

/**
 * `current` renamed to `next`: the current type prefix, then the new title with
 * any prefix of its own removed. A `reason` means nothing is to be written: no
 * concrete new title, or a `current` that is a branch tracker.
 *
 * @param {string} current
 * @param {string} next
 * @returns {{ title: string|null, reason: string|null }}
 */
function composeTitle(current, next) {
  const refuse = (reason) => ({ title: null, reason });
  if (BRANCH_TRACKER.test(String(current || ''))) return refuse('branch-tracker: the name after "Branch:" is the branch name, so a tracker is never renamed');
  const prefix = (String(current || '').match(TITLE_PREFIX) || [''])[0];
  const text = String(next || '').trim().replace(TITLE_PREFIX, '');
  if (!text || PLACEHOLDER_TITLE.test(text)) return refuse('no-title: no concrete new title to write');
  if (/[\r\n]/.test(text)) return refuse('multi-line: a title is one line');
  const title = `${prefix}${text}`;
  if (title.length > TITLE_MAX) return refuse(`too-long: ${title.length} characters, over the ${TITLE_MAX} limit`);
  if (title === current) return refuse('unchanged: the new title equals the current one');
  return { title, reason: null };
}

// gh.js ships under the same enableGitHubWorkflow gate as this script.
function defaultRunGh(args) {
  const { execFileTimed } = require('./exec.js');
  require('./gh.js').guardGhArgs(args, { spawnFns: [execFileTimed], source: 'review-repair.js' });
  return execFileTimed('gh', args, { encoding: 'utf8' });
}

/**
 * Rename the issue for a `title` repair, before finalize. Reads the current
 * title and writes `composeTitle()`'s result with `gh issue edit`, the title
 * passed as one argument, never through a shell. Writes nothing —
 * `applied: false` with a reason — when the new title is refused or a `gh` call
 * fails. The returned `repair` is the findings `repairs` record, the old and new
 * title, so the rename can be reverted.
 *
 * @param {{ issue: number|string, title: string, criterion?: string }} repair
 * @param {{ runGh?: (args: string[]) => string }} [opts]
 * @returns {{ applied: boolean, title: string|null, repair: {criterion: string, before: string, after: string}|null, reason: string|null }}
 */
function applyTitleRepair({ issue, title, criterion = 'title-clear' } = {}, { runGh = defaultRunGh } = {}) {
  const none = (reason) => ({ applied: false, title: null, repair: null, reason });
  let current;
  try {
    current = JSON.parse(runGh(['issue', 'view', String(issue), '--json', 'title'])).title;
    if (typeof current !== 'string') throw new Error('gh issue view returned no title');
  } catch (err) {
    return none(`read-failed: ${err.message}`);
  }
  const next = composeTitle(current, title);
  if (next.reason) return none(next.reason);
  try {
    runGh(['issue', 'edit', String(issue), '--title', next.title]);
  } catch (err) {
    return none(`write-failed: ${err.message}`);
  }
  return { applied: true, title: next.title, repair: { criterion, before: current, after: next.title }, reason: null };
}

// ─── Files to modify writer (rule 09 § 2a-ii (b), #4497) ───

/**
 * Write the review's derived file list as the `**Files to modify:**`
 * declaration `extractFilesToModifySection` reads: the header on its own line,
 * then one bullet block of backticked paths with no blank line inside it.
 * An existing declaration — bullet list or table — is replaced in place, so a
 * re-review never adds a second one and writing the same list twice leaves
 * the body unchanged. An absent one goes before the AC section, else at the
 * end. Writes nothing when no path is given or the written body does not
 * parse back to the list.
 *
 * @param {string} body
 * @param {string[]} paths
 * @returns {{ ok: boolean, changed: boolean, body: string, reason?: string }}
 */
function writeFilesToModify(body, paths) {
  const text = typeof body === 'string' ? body : '';
  const list = [...new Set((Array.isArray(paths) ? paths : []).map(normalizePath).filter(Boolean))];
  if (list.length === 0) return { ok: false, changed: false, body: text, reason: 'no-paths: no path to declare' };

  const { computeFenceMask } = require('./checkbox-scan.js');
  const { extractFilesToModifySection } = require('../scope-drift-check.js');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const block = ['**Files to modify:**', ...list.map((p) => `- \`${p}\``)];
  const mask = computeFenceMask(lines);
  const header = lines.findIndex((l, i) => !mask[i] && FILES_HEADERS.has(l.trim().toLowerCase()));

  let out;
  if (header !== -1) {
    let first = header + 1;
    while (first < lines.length && lines[first].trim() === '') first++;
    const isTable = first < lines.length && lines[first].trim().startsWith('|');
    let last = first - 1;
    const inBlock = (line) => BLOCK_LINE.test(line) || (!isTable && last >= first && /^\s+\S/.test(line));
    while (last + 1 < lines.length && inBlock(lines[last + 1])) last++;
    const end = last >= first ? last : header;
    out = [...lines.slice(0, header), ...block, ...lines.slice(end + 1)];
  } else {
    const loc = locateAcInsert(lines);
    if (loc) {
      out = [...lines.slice(0, loc.start), ...block, '', ...lines.slice(loc.start)];
    } else {
      const trimmed = lines.slice();
      while (trimmed.length && trimmed[trimmed.length - 1].trim() === '') trimmed.pop();
      const tail = lines.length - trimmed.length > 0 ? [''] : [];
      out = [...trimmed, ...(trimmed.length ? [''] : []), ...block, ...tail];
    }
  }
  const next = out.join(eol);
  const parsed = extractFilesToModifySection(next).paths.map(normalizePath);
  if (parsed.length !== list.length || parsed.some((p, i) => p !== list[i])) {
    return { ok: false, changed: false, body: text, reason: 'write-unverified: the written body does not parse back to the list' };
  }
  return { ok: true, changed: next !== text, body: next };
}

/**
 * CLI: `<body on stdin> | node review-repair.js files-to-modify <path>...`
 * prints the written body. An empty stdin (a failed read) or a refused write
 * exits 1 with nothing on stdout, so a `> file && gh pmu edit -F file` chain
 * never writes an empty body to the issue.
 *
 * `node review-repair.js title <issue> < <new title file>` renames the issue
 * (`applyTitleRepair`) and prints its result as JSON; a refusal exits 1.
 */
function main(argv = process.argv.slice(2), stdin = () => require('fs').readFileSync(0, 'utf8'), runGh = defaultRunGh) {
  const [command, ...paths] = argv;
  if (command === 'title' && /^[0-9]+$/.test(paths[0] || '')) {
    const r = applyTitleRepair({ issue: paths[0], title: stdin() }, { runGh });
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return r.applied ? 0 : 1;
  }
  if (command !== 'files-to-modify') {
    process.stderr.write('Usage: <body> | node review-repair.js files-to-modify <path>...\n'
      + '       node review-repair.js title <issue number> < <new title file>\n');
    return 2;
  }
  const body = stdin();
  if (!body.trim()) {
    process.stderr.write('Refused: the body on stdin is empty (a failed read?); nothing printed.\n');
    return 1;
  }
  const r = writeFilesToModify(body, paths);
  if (!r.ok) {
    process.stderr.write(`Refused: ${r.reason}; nothing printed.\n`);
    return 1;
  }
  process.stdout.write(r.body);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  loadRepairs, isDevRepo, repairEntry, classifyRepair, deriveDeploymentImpact, applyDeploymentImpactRepair, replaceDeploymentImpact, DATA_PATH,
  checkTestAc, pathsInText, applyTestAcRepair, addDeclaredFiles, CONVENTIONS_PATH, writeFilesToModify,
  composeTitle, applyTitleRepair, main,
};
