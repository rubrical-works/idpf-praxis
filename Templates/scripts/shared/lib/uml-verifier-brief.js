#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description The /uml diagram store under Construction/UML-Diagrams/ and the idpf-uml-verifier spawn request: resolve a diagram, build its brief, check staleness, record a verification (#4310)
 *
 * `/uml` keeps one diagram per `<Type>/<short-description>.md` (a split
 * diagram as `<short-description>--overview.md` plus `--<part>.md` files),
 * each with YAML frontmatter recording its `type`, `source-kind` and
 * `sources`. Everything `/uml --update` and `/uml --verify` decide from that
 * frontmatter is decided here, so the command spec never parses it by hand.
 *
 * The verifier's check is independent only while its brief carries the
 * diagram file, its type and its source pointers and nothing else.
 * `buildUmlVerifierRequest()` reads all three from the stored file, never from
 * its caller, so no reasoning the generating session holds can reach the
 * verifier through this request.
 *
 * Runtime dependencies: Node built-ins, `yaml` (declared in
 * framework-manifest.json runtimeNpmDependencies), and the ungated
 * exec.js, specialist-resolver.js and subagent-fallback.js helpers.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const { execFileTimed } = require('./exec.js');
const { resolveBriefContext, briefContextLines } = require('./specialist-resolver.js');
const { withFallback } = require('./subagent-fallback.js');
const { withAgentOverride, spawnLabel } = require('./agent-override.js');

/** The store, relative to the project root. */
const STORE = 'Construction/UML-Diagrams';

/** One directory per type the mermaid-uml skill can draw, in its type map's order. */
const UML_TYPES = Object.freeze(['Sequence', 'Class', 'State', 'Activity', 'UseCase', 'Component', 'Deployment', 'Package', 'Object', 'InteractionOverview']);

/**
 * The `approximation` frontmatter value per approximated type:
 * `<Mermaid form> — <what it cannot show>`, from the skill's uml-type-map.md.
 * A native type has no entry and its diagram carries no `approximation`.
 */
const APPROXIMATIONS = Object.freeze({
  Activity: 'flowchart — forks and joins are plain nodes, not UML fork/join bars',
  InteractionOverview: 'flowchart — each node names a sequence diagram drawn separately',
  Component: 'C4 Component — no UML ports or provided/required interface lollipops',
  Deployment: 'C4 Deployment — nodes and execution environments, without UML stereotypes',
  Package: 'classDiagram namespaces — namespaces cannot nest and package dependencies are drawn between classes',
  Object: 'classDiagram — no underlined instance names',
});

const SOURCE_KINDS = Object.freeze(['code', 'issue', 'conversation']);
const ROLE = 'idpf-uml-verifier';

/**
 * Run git over recorded code sources. `--literal-pathspecs`: a source names one
 * file, so a bracket, `*`, `?` or leading `:` in it never widens the match
 * to a sibling (`app/[id]/page.tsx` would otherwise match `app/i/page.tsx`).
 * `core.quotePath=false` keeps a non-ASCII path as written.
 */
function gitOverSources(root, args) {
  return String(execFileTimed('git', ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }));
}


/**
 * Parse a `<Type>/<short-description>` argument.
 * @param {string} ref
 * @returns {{ok: true, type: string, slug: string} | {ok: false, error: string}}
 */
function parseRef(ref) {
  const text = String(ref || '').trim().replace(/\\/g, '/').replace(/\.md$/, '');
  const parts = text.split('/');
  if (parts.length === 1) {
    return { ok: false, error: `"${text}": a bare type directory is not accepted — name one diagram as <Type>/<short-description>.` };
  }
  if (parts.length !== 2) return { ok: false, error: `"${text}": expected <Type>/<short-description>.` };
  const [type, slug] = parts;
  if (!UML_TYPES.includes(type)) return { ok: false, error: `"${type}" is not one of the ten types: ${UML_TYPES.join(', ')}.` };
  const problem = subjectProblem(slug);
  if (problem) return { ok: false, error: problem };
  return { ok: true, type, slug };
}

/** Why a short description cannot name a diagram, or null when it can. */
function subjectProblem(slug) {
  if (String(slug).includes('--')) return `"${slug}" contains "--", which is reserved for the parts of a split diagram.`;
  const text = String(slug);
  if (!/^[a-z0-9-]+$/.test(text) || text.startsWith('-') || text.endsWith('-')) return `"${slug}" is not a kebab-case short description (lowercase letters, digits and single hyphens).`;
  return null;
}

/** Split a stored diagram into its frontmatter text and body; null when it has none. */
function splitFrontmatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  return m ? { raw: m[1], body: m[2] } : null;
}

/** The files of `<Type>/<slug>` on disk, repo-relative: `<slug>.md`, or every `<slug>--*.md`. */
function diagramFiles(root, type, slug) {
  const dir = path.join(root, STORE, type);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    // A missing type directory holds no diagram; any other failure is the caller's to report.
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
  const parts = names.filter((n) => n.startsWith(`${slug}--`) && n.endsWith('.md')).sort();
  const single = names.includes(`${slug}.md`) ? [`${slug}.md`] : [];
  return [...single, ...parts].map((n) => `${STORE}/${type}/${n}`);
}

/**
 * The files a plain `/uml` would overwrite for this type and subject:
 * `<slug>.md` or `<slug>--overview.md`, when either exists.
 */
function existingDiagram({ root, type, slug }) {
  return diagramFiles(root, type, slug).filter((f) => f.endsWith(`/${slug}.md`) || f.endsWith(`/${slug}--overview.md`));
}

/** Parse `verified: <date> @ <sha>`; null when absent. */
function parseVerified(value) {
  if (value === undefined || value === null || value === '') return null;
  const m = String(value).trim().match(/^(\S+) @ ([0-9a-fA-F]{4,40})$/);
  return m ? { date: m[1], sha: m[2] } : { invalid: String(value) };
}

/** Problems with one file's frontmatter, and its values when there are none. */
function readFrontmatter(root, rel) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, rel), 'utf8');
  } catch (e) {
    return { error: `${rel}: cannot be read (${e.code || e.message}).` };
  }
  const parts = splitFrontmatter(text);
  if (!parts) return { error: `${rel}: no frontmatter block.` };
  let fm;
  try {
    fm = YAML.parse(parts.raw);
  } catch (e) {
    return { error: `${rel}: frontmatter does not parse (${e.message.split('\n')[0]}).` };
  }
  if (!fm || typeof fm !== 'object' || Array.isArray(fm)) return { error: `${rel}: frontmatter is not a mapping.` };
  for (const field of ['type', 'source-kind', 'sources']) {
    if (fm[field] === undefined || fm[field] === null) return { error: `${rel}: frontmatter has no \`${field}\`.` };
  }
  if (!SOURCE_KINDS.includes(fm['source-kind'])) return { error: `${rel}: \`source-kind\` must be one of ${SOURCE_KINDS.join(', ')}.` };
  if (!Array.isArray(fm.sources)) return { error: `${rel}: \`sources\` must be a list.` };
  if (fm.sources.some((s) => s === null || s === undefined || String(s).trim() === '')) return { error: `${rel}: \`sources\` has an empty source list item.` };
  const sources = fm.sources.map(String);
  if (fm['source-kind'] !== 'conversation' && sources.length === 0) return { error: `${rel}: a ${fm['source-kind']} diagram records no sources.` };
  // A source is written into the brief inside backticks, one per line: a line
  // break, control character or backtick would let frontmatter text add free
  // lines to the verifier's prompt, which carries pointers only (#4428).
  const unsafe = sources.find((s) => /[\u0000-\u001f\u007f\u2028\u2029`]/.test(s));
  if (unsafe) return { error: `${rel}: source ${JSON.stringify(unsafe)} contains a line break, a control character or a backtick.` };
  if (fm['source-kind'] === 'code') {
    const slash = sources.find((s) => s.includes('\\'));
    if (slash) return { error: `${rel}: code source "${slash}" must use forward slashes only.` };
    const bad = sources.find((s) => path.isAbsolute(s) || /^[A-Za-z]:/.test(s) || /^\.[\\/]/.test(s) || s.split(/[\\/]/).includes('..'));
    if (bad) return { error: `${rel}: code source "${bad}" is not a repo-relative file path.` };
  }
  if (fm['source-kind'] === 'issue') {
    const bad = sources.find((s) => !/^#\d+$/.test(s));
    if (bad) return { error: `${rel}: issue source "${bad}" is not #N.` };
  }
  // The verifier never reports what the approximation says the stand-in cannot
  // show, so the value is the type's own fixed text or nothing: a free-text
  // value would let the generating session excuse a real mismatch (#4428).
  const expected = Object.prototype.hasOwnProperty.call(APPROXIMATIONS, fm.type) ? APPROXIMATIONS[fm.type] : null;
  if (expected === null && fm.approximation !== undefined) return { error: `${rel}: \`approximation\` is not allowed on the native type ${fm.type}.` };
  if (expected !== null && fm.approximation !== expected) return { error: `${rel}: \`approximation\` must be "${expected}" for ${fm.type}.` };
  const verified = parseVerified(fm.verified);
  if (verified && verified.invalid) return { error: `${rel}: \`verified\` "${verified.invalid}" is not <date> @ <sha>.` };
  return { type: fm.type, sourceKind: fm['source-kind'], sources, approximation: expected, verified };
}

/**
 * Resolve `<Type>/<short-description>` to its stored files and recorded source.
 * A split diagram's parts resolve as one set; the source and type are read
 * from the overview (or the single file).
 *
 * @returns {{ok: true, ref: string, type: string, slug: string, files: string[], split: boolean,
 *            sourceKind: string, sources: string[], approximation: string|null, verified: {date: string, sha: string}|null}
 *         | {ok: false, error: string}}
 */
function resolveDiagram({ root, ref }) {
  const parsed = parseRef(ref);
  if (!parsed.ok) return parsed;
  const { type, slug } = parsed;
  const files = diagramFiles(root, type, slug);
  if (files.length === 0) {
    return { ok: false, error: `No diagram at ${STORE}/${type}/${slug}.md (or ${slug}--overview.md).` };
  }
  const split = !files.includes(`${STORE}/${type}/${slug}.md`);
  const primary = split ? files.find((f) => f.endsWith('--overview.md')) || files[0] : `${STORE}/${type}/${slug}.md`;
  // A single file beside part files is two diagrams under one name (#4454).
  const single = `${STORE}/${type}/${slug}.md`;
  if (files.includes(single) && files.length > 1) {
    return { ok: false, error: `${single} sits beside part files (${files.filter((f) => f !== single).map((f) => path.posix.basename(f)).join(', ')}): a diagram is one ${slug}.md or ${slug}--overview.md with its --<part> files, never both.` };
  }
  let fm;
  for (const f of files) {
    const r = readFrontmatter(root, f);
    if (r.error) return { ok: false, error: r.error };
    if (r.type !== type) return { ok: false, error: `${f}: \`type\` "${r.type}" does not match its directory ${type}.` };
    if (f === primary) fm = r;
  }
  return { ok: true, ref: `${type}/${slug}`, type, slug, files, split, sourceKind: fm.sourceKind, sources: fm.sources, approximation: fm.approximation, verified: fm.verified };
}

/**
 * Whether `--verify` runs the verifier. A conversation source has nothing
 * independent to check against, and a session without the Agent tool cannot
 * spawn one: both are skipped with their reason, never reported as a pass.
 */
function verificationPlan({ sourceKind, agentAvailable }) {
  if (sourceKind === 'conversation') return { run: false, outcome: 'skipped — no independent source' };
  if (!agentAvailable) return { run: false, outcome: 'skipped — no Agent tool' };
  return { run: true };
}

/**
 * The idpf-uml-verifier spawn request for one diagram. Its brief carries the
 * project context, the diagram files, the type and the source pointers, all
 * read from disk — the only inputs are `root` and `ref`, so nothing else a
 * caller passes reaches the verifier.
 *
 * @param {{root: string, ref: string}} input
 * @returns {{description: string, subagent_type: string, prompt: string, onNotFound: string, specialistNotice: string|null}}
 * @throws when the diagram cannot be resolved or its source is a conversation
 */
function buildUmlVerifierRequest({ root, ref }) {
  const d = resolveDiagram({ root, ref });
  if (!d.ok) throw new Error(d.error);
  if (d.sourceKind === 'conversation') throw new Error(`${d.ref}: skipped — no independent source`);
  const ctx = resolveBriefContext({ root });
  const lines = [
    `Verify the diagram ${d.ref} against its source, as your definition (idpf-uml-verifier) states, and reply with your JSON result.`,
    '',
    ...briefContextLines(ctx),
    '',
    '### Diagram',
    `- Diagram: ${d.ref}`,
    ...d.files.map((f) => `- Diagram file: \`${f}\``),
    `- Type: ${d.type}`,
    ...(APPROXIMATIONS[d.type] ? [`- Approximation: ${APPROXIMATIONS[d.type]}`] : []),
    `- Source kind: ${d.sourceKind}`,
    ...d.sources.map((s) => `- Source: \`${s}\``),
    '- Result schema: `.claude/metadata/uml-verifier-result-schema.json`',
  ];
  // The project's framework-config.json agents override, when set (#4553).
  const request = withAgentOverride(withFallback({ description: `Verify UML diagram ${d.ref} ${spawnLabel(ROLE, root)}`, subagent_type: ROLE, prompt: lines.join('\n') }), root);
  return { ...request, specialistNotice: ctx.notice };
}

/**
 * Whether the diagram's file-path sources changed after its verified commit.
 * Only file paths are compared: an issue source is never reported unchanged.
 *
 * @returns {string} one of the report lines `/uml` relays unchanged
 */
function staleness({ root, sourceKind, sources, verified }) {
  if (sourceKind === 'issue') return 'staleness not checked — issue source';
  if (sourceKind === 'conversation') return 'staleness not checked — conversation source';
  if (!verified || !verified.sha) return 'staleness not checked — never verified';
  // An empty path list after `--` would make git diff the whole tree.
  if (!Array.isArray(sources) || sources.length === 0) return 'staleness not checked — no recorded source';
  // git diff lists tracked paths only: an untracked source would read as unchanged however it is edited.
  let tracked;
  try {
    tracked = gitOverSources(root, ['ls-files', '--', ...sources]).split(/\r?\n/).filter(Boolean);
  } catch (e) {
    return `staleness not checked — git could not list tracked files: ${String(e.message).split('\n')[0]}`;
  }
  const untracked = sources.find((s) => !tracked.includes(s.replace(/\\/g, '/')));
  if (untracked) return `staleness not checked — ${untracked} is not tracked by git`;
  let out;
  try {
    out = gitOverSources(root, ['diff', '--name-only', verified.sha, '--', ...sources]);
  } catch (e) {
    return `staleness not checked — git could not compare against ${verified.sha}: ${String(e.message).split('\n')[0]}`;
  }
  return String(out).trim() ? `source changed since verified @ ${verified.sha}` : `source unchanged since verified @ ${verified.sha}`;
}

/**
 * Whether a verifier reply covers what the brief named: the same diagram, every
 * diagram file (each --<part> of a split) and every source. A reply that skipped
 * any of them is not a pass, however its elements read.
 *
 * @returns {{ok: boolean, covered: boolean, problems: string[]} | {ok: false, error: string}}
 */
function checkResult({ root, ref, result }) {
  const d = resolveDiagram({ root, ref });
  if (!d.ok) return d;
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
  const problems = [];
  if (!result || typeof result !== 'object') return { ok: false, covered: false, problems: ['the reply is not a JSON object'] };
  if (result.diagram !== d.ref) problems.push(`the reply names ${result.diagram}, not ${d.ref}`);
  const filesRead = new Set((Array.isArray(result.filesRead) ? result.filesRead : []).map(norm));
  for (const f of d.files) if (!filesRead.has(norm(f))) problems.push(`diagram file not read: ${f}`);
  const sourcesRead = new Set((Array.isArray(result.sourcesRead) ? result.sourcesRead : []).map(norm));
  for (const s of d.sources) if (!sourcesRead.has(norm(s))) problems.push(`source not read: ${s}`);
  return { ok: problems.length === 0, covered: problems.length === 0, problems };
}

/**
 * Write `verified: <date> @ <sha>` into the frontmatter of every file of the
 * diagram, replacing any earlier value. The body is left byte for byte.
 */
function recordVerified({ root, ref, date, sha }) {
  const d = resolveDiagram({ root, ref });
  if (!d.ok) return d;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || !/^[0-9a-fA-F]{4,40}$/.test(String(sha))) {
    return { ok: false, error: 'record-verified needs --date YYYY-MM-DD and --sha <commit>.' };
  }
  // The recorded sha must stand for the content the verifier read: a code
  // source with uncommitted or untracked changes would be recorded against a
  // commit that does not hold it.
  if (d.sourceKind === 'code') {
    let status;
    try {
      status = gitOverSources(root, ['status', '--porcelain', '--', ...d.sources]);
    } catch (e) {
      return { ok: false, error: `record-verified could not check the sources with git (${String(e.message).split('\n')[0]}); nothing was recorded.` };
    }
    const dirty = status.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3));
    if (dirty.length) return { ok: false, error: `record-verified refused: ${dirty[0]} has uncommitted changes or is untracked, so --sha would not stand for the source the verifier read. Commit the sources, then verify again.` };
    // The working tree matches HEAD for the sources, so --sha stands for what
    // was read only when it is a commit whose sources equal HEAD's (#4454).
    let head;
    let moved;
    try {
      try {
        head = gitOverSources(root, ['rev-parse', '--verify', `${String(sha)}^{commit}`]).trim();
      } catch {
        return { ok: false, error: `record-verified refused: --sha ${sha} is not a commit in this repository; nothing was recorded.` };
      }
      moved = gitOverSources(root, ['diff', '--name-only', head, 'HEAD', '--', ...d.sources]).split(/\r?\n/).filter(Boolean);
    } catch (e) {
      return { ok: false, error: `record-verified could not compare --sha with HEAD (${String(e.message).split('\n')[0]}); nothing was recorded.` };
    }
    if (moved.length) return { ok: false, error: `record-verified refused: ${moved[0]} differs between --sha ${sha} and HEAD, so --sha would not stand for the source the verifier read. Use a commit that holds the sources as they are now (HEAD).` };
  }
  // Every new text is composed before any file is written, and a write that
  // fails part-way restores the files already written: the parts of a split
  // diagram never disagree on when it was verified.
  const planned = [];
  for (const rel of d.files) {
    const abs = path.join(root, rel);
    const before = fs.readFileSync(abs, 'utf8');
    const eol = before.includes('\r\n') ? '\r\n' : '\n';
    const parts = splitFrontmatter(before);
    if (!parts) return { ok: false, error: `${rel}: no frontmatter block; no file was changed.` };
    const kept = parts.raw.split(/\r?\n/).filter((l) => !/^verified:/.test(l));
    kept.push(`verified: ${date} @ ${sha}`);
    planned.push({ rel, abs, before, after: `---${eol}${kept.join(eol)}${eol}---${eol}${parts.body}` });
  }
  const written = [];
  for (const p of planned) {
    try {
      fs.writeFileSync(p.abs, p.after);
      written.push(p);
    } catch (e) {
      const unrestored = [];
      for (const w of written) {
        try {
          fs.writeFileSync(w.abs, w.before);
        } catch {
          unrestored.push(w.rel);
        }
      }
      const state = unrestored.length ? `these files keep the new value and could not be restored: ${unrestored.join(', ')}` : 'no file was changed';
      return { ok: false, error: `record-verified could not write ${p.rel} (${String(e.message).split('\n')[0]}); ${state}.` };
    }
  }
  return { ok: true, files: d.files, verified: `${date} @ ${sha}` };
}

/**
 * Whether `file` is a relative `.tmp-` scratch file inside `root`. The same
 * rule as mockup-brief.js `isProjectScratch`, which is not exported; an
 * absolute path is refused outright.
 */
function isProjectScratch(file, root) {
  if (path.isAbsolute(String(file)) || /^[A-Za-z]:/.test(String(file))) return false;
  const abs = path.resolve(root, file);
  const rel = path.relative(path.resolve(root), abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) && path.basename(abs).startsWith('.tmp-');
}

/**
 * CLI, run from the project root; prints one JSON document:
 *   resolve --diagram <Type>/<slug>          the stored files and recorded source
 *   exists --diagram <Type>/<slug>           files a plain /uml would overwrite (none → [])
 *   brief --diagram <Type>/<slug> [--no-agent]  the verifier request, or the skip outcome
 *   staleness --diagram <Type>/<slug>        the staleness report line
 *   check-result --diagram <Type>/<slug> --file <reply.json>   whether the verifier reply covered every diagram file and source
 *   record-verified --diagram <Type>/<slug> --sha <sha> [--date YYYY-MM-DD]
 */
function cli(argv, root = process.cwd()) {
  const [cmd, ...rest] = argv;
  const opt = (name) => { const i = rest.indexOf(name); return i === -1 ? undefined : rest[i + 1]; };
  const ref = opt('--diagram');
  const usage = { ok: false, error: 'usage: uml-verifier-brief.js resolve|exists|brief|staleness|check-result|record-verified --diagram <Type>/<short-description> [--no-agent] [--file <reply.json>] [--sha <sha>] [--date YYYY-MM-DD]' };
  if (!ref) return usage;
  const parsed = parseRef(ref);
  if (!parsed.ok) return parsed;
  switch (cmd) {
    case 'resolve':
      return resolveDiagram({ root, ref });
    case 'exists':
      return { ok: true, files: existingDiagram({ root, type: parsed.type, slug: parsed.slug }) };
    case 'brief': {
      const d = resolveDiagram({ root, ref });
      if (!d.ok) return d;
      const plan = verificationPlan({ sourceKind: d.sourceKind, agentAvailable: !rest.includes('--no-agent') });
      if (!plan.run) return { ok: true, skipped: plan.outcome, files: d.files, staleness: staleness({ root, ...d }) };
      return { ok: true, files: d.files, staleness: staleness({ root, ...d }), request: buildUmlVerifierRequest({ root, ref }) };
    }
    case 'staleness': {
      const d = resolveDiagram({ root, ref });
      return d.ok ? { ok: true, staleness: staleness({ root, ...d }) } : d;
    }
    case 'check-result': {
      const file = opt('--file');
      if (!file) return { ok: false, error: 'check-result needs --file <reply.json>.' };
      // Same scratch rule as mockup-brief.js: a `.tmp-` file inside the project, relative (#4454).
      if (!isProjectScratch(file, root)) return { ok: false, error: `--file ${file} is not a .tmp- scratch file inside the project.` };
      let result;
      try {
        result = JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
      } catch (e) {
        return { ok: false, error: `${file}: ${String(e.message).split('\n')[0]}` };
      }
      return checkResult({ root, ref, result });
    }
    case 'record-verified':
      return recordVerified({ root, ref, date: opt('--date') || new Date().toISOString().slice(0, 10), sha: opt('--sha') });
    default:
      return usage;
  }
}

if (require.main === module) {
  let out;
  try {
    out = cli(process.argv.slice(2));
  } catch (e) {
    out = { ok: false, error: e.message };
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(out.ok ? 0 : 1);
}

module.exports = {
  STORE,
  UML_TYPES,
  APPROXIMATIONS,
  parseRef,
  subjectProblem,
  existingDiagram,
  resolveDiagram,
  verificationPlan,
  buildUmlVerifierRequest,
  staleness,
  checkResult,
  recordVerified,
  cli,
};
