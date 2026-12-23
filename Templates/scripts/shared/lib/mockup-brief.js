#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description The idpf-mockup-generator spawn request for one /mockups screen: targets, brief, agent-or-inline plan and reply check (#4424)
 *
 * `/mockups` Step 2 spawns one `idpf-mockup-generator` per screen. The brief
 * is composed here from what Step 1 gathered — the screen, its kind and
 * elements, the Step 1e palette (CSS custom properties and fonts), the target
 * paths, and create or update with the existing files for an update — so the
 * main session passes a small JSON input and never writes the brief by hand.
 *
 * The targets are derived from the set, screen and kind, never taken from the
 * caller, and `checkResult()` holds the generator's reply to exactly them: a
 * reply that wrote another path, or skipped a target, is never a written
 * screen.
 *
 * Runtime dependencies: Node built-ins, `ajv` (declared in
 * framework-manifest.json runtimeNpmDependencies), and the ungated
 * specialist-resolver.js, subagent-fallback.js, dtcg-token-reader.js and
 * mockup-token-styles.js helpers.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { validateResult } = require('./subagent-result.js');
const { resolveBriefContext, briefContextLines } = require('./specialist-resolver.js');
const { withFallback } = require('./subagent-fallback.js');
const { withAgentOverride, spawnLabel } = require('./agent-override.js');
const { validateFilename } = require('./input-validation.js');

const ROLE = 'idpf-mockup-generator';
const KINDS = Object.freeze(['html', 'ascii', 'both']);
const MODES = Object.freeze(['create', 'update']);
/** Screens spawned at once; the rest wait for a batch to return. */
const MAX_PARALLEL = 4;
const SCHEMA = '.claude/metadata/mockup-generator-result-schema.json';
const INLINE_NOTICE = 'No Agent tool in this session — mockups are generated inline.';
const FALLBACK_FONTS = Object.freeze({ sans: 'Plus Jakarta Sans', mono: 'JetBrains Mono' });

/**
 * A Windows reserved device name, by input-validation.js's one rule (#4431):
 * any case, with or without an extension, and with spaces before the dot
 * ('NUL .txt'). Every other reason validateFilename refuses for is checked
 * before this one, so a refusal here is the device name.
 */
function isWindowsDevice(text) {
  try { validateFilename(text, 'win32'); return false; } catch { return true; }
}

/** Why a set or screen name cannot name a directory or file, or null when it can. */
function nameProblem(value) {
  const text = typeof value === 'string' ? value : '';
  if (!text.trim() || text !== text.trim()) return 'empty or padded';
  if (text === '.' || text === '..' || /[/\\]/.test(text)) return 'a path, not a name';
  if (text.endsWith('.')) return 'a trailing dot, which Windows drops from a file name';
  if (/[\u0000-\u001f\u007f<>:"|?*]/.test(text)) return 'a character no file name may hold';
  if (isWindowsDevice(text)) return 'a Windows reserved device name, which no file can take';
  if (text.includes('`')) return 'a backtick, which ends the code span each brief path is quoted in';
  if (text.includes(',')) return 'a comma, which separates screens in `plan --screens`';
  return null;
}

function assertName(label, value) {
  const why = nameProblem(value);
  if (why) throw new Error(`${JSON.stringify(value)} is not a valid ${label} name (${why}).`);
}

/**
 * The paths one screen is written to, repo-relative: its spec first, then each
 * mockup the kind asks for.
 * @param {{set: string, screen: string, kind: 'html'|'ascii'|'both'}} input
 * @returns {string[]}
 */
function targetPaths({ set, screen, kind }) {
  assertName('set', set);
  assertName('screen', screen);
  if (!KINDS.includes(kind)) throw new Error(`kind "${kind}" is not one of ${KINDS.join(', ')}.`);
  const base = `Mockups/${set}`;
  const out = [`${base}/Specs/${screen}.md`];
  if (kind !== 'html') out.push(`${base}/AsciiScreens/${screen}-mockup.md`);
  if (kind !== 'ascii') out.push(`${base}/Screens/${screen}-mockup.html`);
  return out;
}

/** A font value as CSS: a DTCG fontFamily may be a list. */
function fontText(value, fallback) {
  if (Array.isArray(value)) return value.length ? value.join(', ') : fallback;
  return typeof value === 'string' && value.trim() ? value : fallback;
}

/** The Step 1e palette: the one passed, or the project's own, loaded as Step 1e loads it. */
function loadPalette({ root, palette, noDesignSystem }) {
  if (palette) return palette;
  const { getMockupPalette } = require('./dtcg-token-reader.js');
  return getMockupPalette(root, { noDesignSystem: Boolean(noDesignSystem) });
}

function cssBlock(palette) {
  const { paletteToCSS } = require('../mockup-token-styles.js');
  return paletteToCSS(palette);
}

/**
 * An update's instruction lines. Gathered changes are listed; with none, an
 * update carrying elements is a Step 3 overwrite (replace the content with
 * them) and one carrying neither is a Step 1e pending regeneration (restyle only).
 */
function updateLines(changes, elements) {
  if (changes.length) return changes.map((c) => `- Change: ${c}`);
  if (elements.length) return ['- Changes: overwrite — replace the content with the elements above'];
  return ['- Changes: none — regenerate onto the design tokens below'];
}

const TOKENS_FILE = 'Design-System/idpf-design.tokens.json';

/** The brief's Tokens line: what the CSS block actually carries, never a claim the palette does not back. */
function tokenStatus({ root, kind, pal, noDesignSystem }) {
  if (noDesignSystem) return 'skipped (--no-design-system)';
  if (kind === 'ascii') return fs.existsSync(path.join(root, TOKENS_FILE)) ? `${TOKENS_FILE} (present; not used by ASCII)` : 'none (ASCII only)';
  return pal.hasTokens === false ? `none — ${TOKENS_FILE} missing or unreadable; the CSS below is the built-in default palette` : `${TOKENS_FILE} (applied)`;
}

/**
 * A list of one-line strings. Elements and changes can come from an issue body; each is one brief line,
 * so any line break collapses to a space — a value can never add a line (a `- Target:`) to the brief.
 */
const listOf = (value) => (Array.isArray(value) ? value.filter((v) => v !== null && v !== undefined).map((v) => String(v).replace(/\s+/g, ' ').trim()).filter(Boolean) : []);

/**
 * The idpf-mockup-generator spawn request for one screen.
 *
 * @param {object} input
 * @param {string} input.root            project root
 * @param {string} input.set             the mockup set (`Mockups/{set}/`)
 * @param {string} input.screen          the screen name (a Step 3 alternative name included)
 * @param {'html'|'ascii'|'both'} input.kind
 * @param {'create'|'update'} input.mode
 * @param {string[]} [input.elements]    the screen's elements; at least one for a create
 * @param {string[]} [input.changes]     an update's gathered changes (none for a pending regeneration), or a create's from basedOn
 * @param {string} [input.basedOn]       a create at a Step 3 alternative name in the Modify-existing flow: the existing screen it
 *                                       copies, with the changes applied; its files are named, so no element is needed
 * @param {number|string} [input.issue]  the `#NN` the run was given
 * @param {object} [input.palette]       the Step 1e palette; loaded from the project when absent
 * @param {boolean} [input.noDesignSystem]
 * @returns {{description: string, subagent_type: string, prompt: string, onNotFound: string, targets: string[], specialistNotice: string|null}}
 * @throws when an input cannot name a screen, or the mode does not fit what is on disk
 */
function buildMockupGeneratorRequest({ root, set, screen, kind, mode, elements, changes, issue, basedOn, palette, noDesignSystem }) {
  if (!MODES.includes(mode)) throw new Error(`mode "${mode}" is not create or update.`);
  const targets = targetPaths({ set, screen, kind });
  const [spec, ...mockups] = targets;
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  const existing = mockups.filter(exists);
  const els = listOf(elements);
  const chg = listOf(changes);
  const issueNo = issue !== undefined && issue !== null && String(issue).trim() ? String(issue).trim().replace(/^#/, '') : null;
  // One brief line each: an issue is a number, never text that could add a line.
  if (issueNo !== null && !/^\d+$/.test(issueNo)) throw new Error(`issue "${issue}" is not an issue number.`);
  let base = [];
  if (basedOn !== undefined && basedOn !== null && String(basedOn).trim()) {
    if (mode !== 'create') throw new Error('basedOn is for a create at an alternative name; an update names its own existing files — drop basedOn when re-spawning a saved copy.');
    assertName('basedOn', basedOn);
    const [baseSpec, ...baseMockups] = targetPaths({ set, screen: String(basedOn), kind });
    base = baseMockups.filter(exists);
    if (!base.length) throw new Error(`basedOn ${basedOn}: none of ${baseMockups.join(', ')} exists.`);
    if (exists(baseSpec)) base.push(baseSpec);
  }

  if (mode === 'create') {
    if (existing.length) throw new Error(`${existing.join(', ')} exists: a create never replaces it. Step 3's collision prompt decides — overwrite is an update, another name a create at that name.`);
    if (!els.length && !base.length) throw new Error('a create needs at least one element, or basedOn an existing screen.');
    if (!base.length && chg.length) throw new Error(`a create without basedOn has no screen to change, so it would drop these changes: ${chg.join('; ')} — give basedOn, or fold them into the elements.`);
  } else if (!existing.length) {
    throw new Error(`an update needs an existing mockup; none of ${mockups.join(', ')} exists.`);
  }

  const ctx = resolveBriefContext({ root });
  // One load for the Tokens line and the CSS block: they must describe the same palette.
  const pal = kind === 'ascii' ? null : loadPalette({ root, palette, noDesignSystem });
  const lines = [
    `${mode === 'create' ? 'Create' : 'Update'} the ${screen} mockup, as your definition (${ROLE}) states, and reply with your JSON result.`,
    '',
    ...briefContextLines(ctx),
    '',
    '### Screen',
    `- Set: ${set}`,
    `- Screen: ${screen}`,
    `- Kind: ${kind}`,
    `- Mode: ${mode}`,
    ...(issueNo !== null ? [`- Issue: #${issueNo}`] : []),
    ...els.map((e) => `- Element: ${e}`),
    ...existing.map((f) => `- Existing: \`${f}\``),
    ...(mode === 'update' ? mockups.filter((m) => !existing.includes(m)).map((m) => `- Existing: none for \`${m}\` — write it new, matching the existing mockup`) : []),
    ...(exists(spec) ? [`- Existing spec: \`${spec}\``] : ['- Existing spec: none — write a new spec']),
    ...base.map((f) => `- Based on: \`${f}\``),
    ...(mode === 'update' ? updateLines(chg, els) : base.length ? chg.map((c) => `- Change: ${c}`) : []),
    ...targets.map((t) => `- Target: \`${t}\``),
    '- Format: `.claude/commands/mockups.md` (the whole command)',
    `- Result schema: \`${SCHEMA}\``,
    '',
    '### Design tokens',
    `- Tokens: ${tokenStatus({ root, kind, pal, noDesignSystem })}`,
  ];
  if (kind === 'ascii') {
    lines.push('- Design tokens: not used (ASCII only)');
  } else {
    const fonts = pal.fonts || {};
    lines.push(
      `- Sans font: ${fontText(fonts.sans, FALLBACK_FONTS.sans)}`,
      `- Mono font: ${fontText(fonts.mono, FALLBACK_FONTS.mono)}`,
      '- CSS (put it verbatim in the mockup\'s `<style>` element):',
      '',
      '```css',
      cssBlock(pal),
      '```',
    );
  }
  // The project's framework-config.json agents override, when set (#4553).
  const request = withAgentOverride(withFallback({ description: `${mode === 'create' ? 'Create' : 'Update'} mockup ${set}/${screen} ${spawnLabel(ROLE, root)}`, subagent_type: ROLE, prompt: lines.join('\n') }), root);
  return { ...request, targets, specialistNotice: ctx.notice };
}

/**
 * Whether Step 2 spawns generators or generates inline. Without the Agent tool
 * every screen is generated in the main session, and the run says so once.
 * @param {{agentAvailable: boolean, screens: string[]}} input
 */
function generationPlan({ agentAvailable, screens }) {
  const list = Array.isArray(screens) ? screens : [];
  // One run per screen: two runs for one screen would write its one spec at once. Names are compared
  // case-folded: on a case-insensitive file system (Windows, macOS) `Login` and `login` are one file (#4426).
  const folded = list.map((s) => String(s).toLowerCase());
  const dup = list.find((s, i) => folded.indexOf(folded[i]) !== i);
  if (dup !== undefined) throw new Error(`screen ${dup} is listed twice: run it once, with kind both for its HTML and ASCII mockups.`);
  for (const s of list) assertName('screen', s);
  if (!agentAvailable) return { mode: 'inline', batches: list.length ? [list] : [], notice: INLINE_NOTICE };
  const batches = [];
  for (let i = 0; i < list.length; i += MAX_PARALLEL) batches.push(list.slice(i, i + MAX_PARALLEL));
  return { mode: 'agent', batches, notice: null };
}

/** The framework root this module ships in: the result schema is read from there, as subagent-result.js reads every role's. */
const FRAMEWORK_ROOT = path.join(__dirname, '..', '..', '..', '..');
/** Schema problems in a generator reply, through the shared subagent-result validator (ROLE_SCHEMAS), as every other role's reply is checked. */
function validate(doc) {
  const r = validateResult({ role: 'idpf-mockup-generator', value: doc, root: FRAMEWORK_ROOT });
  return r.ok ? [] : r.errors;
}

/**
 * The palette groups paletteToCSS emits, as [palette field, CSS name prefix,
 * token-tree group]. The token-key prefix is the group getMockupPalette reads
 * the field from (dtcg-token-reader.js), so a key is the path /design-system
 * compares: `fontFamily.sans`, never `font.sans`.
 */
const TOKEN_GROUPS = Object.freeze([['colors', 'color', 'color'], ['fonts', 'font', 'fontFamily'], ['spacing', 'spacing', 'dimension'], ['gradients', 'gradient', 'gradient']]);

/**
 * The design-token keys behind the CSS custom properties a mockup used, in the
 * catalog's form (`color.primary.500`, `fontFamily.sans`, `gradient.hero` — screen-catalog-schema
 * `tokenDependencies`), which /design-system's token propagation compares
 * against its changed keys. A name maps as paletteToCSS emits it: the first
 * token path to produce it wins.
 * @param {object} palette   the Step 1e palette
 * @param {string[]} names   custom property names (`--color-primary-500`)
 * @returns {{keys: string[], unknown: string[]}}
 */
function tokenKeysFor(palette, names) {
  const { cssNameSegment, gradientToCSS } = require('../mockup-token-styles.js');
  const byName = new Map();
  for (const [field, cssPrefix, group] of TOKEN_GROUPS) {
    for (const [key, value] of Object.entries((palette && palette[field]) || {})) {
      // paletteToCSS drops a gradient gradientToCSS cannot render; it is not in the brief's CSS block.
      if (field === 'gradients' && !gradientToCSS(value)) continue;
      const name = `--${cssPrefix}-${cssNameSegment(key)}`;
      if (!byName.has(name)) byName.set(name, `${group}.${key}`);
    }
  }
  const keys = [];
  const unknown = [];
  for (const name of names) {
    if (byName.has(name)) { if (!keys.includes(byName.get(name))) keys.push(byName.get(name)); } else unknown.push(name);
  }
  return { keys, unknown };
}

/**
 * A target's content, or null when it does not exist. Read without an
 * existence check first: the file can change between the check and the read
 * (#4363, #4473). Only ENOENT is absence; any other failure is thrown.
 * @returns {string|null}
 */
function readTarget(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Each target's content before the spawn — null for one that did not exist —
 * so a failed or skipped screen is put back exactly as it was, uncommitted
 * edits and an earlier accepted regeneration included. Never from git.
 * @returns {Object<string, string|null>}
 */
function snapshotTargets(root, targets) {
  const snap = {};
  for (const t of targets) snap[t] = readTarget(path.join(root, t));
  return snap;
}

/**
 * What undoing a screen does, from its pre-spawn snapshot: a target that
 * existed and now differs (or is gone) is restored to its snapshot content; a
 * target that did not exist and now does is removed. With no snapshot nothing
 * can be put back safely, so every target on disk is left and named.
 */
function cleanupFor(root, targets, snapshot) {
  const out = { restore: [], remove: [], left: [] };
  if (!root) return out;
  for (const t of targets) {
    const now = readTarget(path.join(root, t));
    if (!snapshot || !Object.prototype.hasOwnProperty.call(snapshot, t)) {
      if (now !== null) out.left.push(t);
    } else if (snapshot[t] === null) {
      if (now !== null) out.remove.push(t);
    } else if (now !== snapshot[t]) {
      out.restore.push(t);
    }
  }
  return out;
}

/**
 * Put a screen's targets back to their pre-spawn snapshot (a failed reply, or
 * Q5 "Skip this screen").
 * @returns {{restored: string[], removed: string[], left: string[]}}
 */
function undoScreen(root, targets, snapshot) {
  const plan = cleanupFor(root, targets, snapshot);
  for (const t of plan.restore) {
    const file = path.join(root, t);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, snapshot[t]);
  }
  for (const t of plan.remove) fs.rmSync(path.join(root, t), { force: true });
  return { restored: plan.restore, removed: plan.remove, left: plan.left };
}

/**
 * Whether a generator reply is a written screen: valid against the schema, for
 * the same screen and mode, with `filesWritten` exactly the brief's targets,
 * and every custom property it used defined by the Step 1e palette.
 * @param {{input: object, result: *, root?: string, snapshot?: object, before?: object}} args `input` is the brief input (set, screen, kind, mode, palette?, noDesignSystem?); `snapshot` the targets before the screen's first spawn (what undo restores); `before` the targets before this spawn (a Q5 re-spawn starts from the first spawn's output), defaulting to `snapshot`
 * @returns {{ok: boolean, problems: string[], tokenDependencies?: string[], cleanup?: {restore: string[], remove: string[], left: string[]}}}
 *   `tokenDependencies` (on ok) are design-token keys for the catalog upsert; `cleanup` (on a failure) is what `undo` would do
 */
function checkResult({ input, result, root, snapshot, before = snapshot }) {
  const targets = targetPaths(input);
  const fail = (problems) => ({ ok: false, problems, cleanup: cleanupFor(root, targets, snapshot) });
  if (!result || typeof result !== 'object' || Array.isArray(result)) return fail(['the reply is not a JSON object']);
  const schemaProblems = validate(result);
  if (schemaProblems.length) return fail(schemaProblems);
  if (result.outcome === 'error') return fail([`the generator reported an error: ${result.error}`]);
  const problems = [];
  if (result.screen !== input.screen) problems.push(`the reply names screen ${result.screen}, not ${input.screen}`);
  if (result.mode !== input.mode) problems.push(`the reply names mode ${result.mode}, not ${input.mode}`);
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
  const written = new Set(result.filesWritten.map(norm));
  for (const t of targets) if (!written.has(t)) problems.push(`target not written: ${t}`);
  for (const w of written) if (!targets.includes(w)) problems.push(`wrote a path outside the targets: ${w}`);
  if (root) {
    // The files, not the reply, decide: each target must be on disk, and at least one mockup that can change must
    // differ from its state before this spawn. Not each: a change may touch one of a both-kind screen's two
    // mockups. With neither changes nor elements (a pending regeneration) only styling moves, so only an HTML
    // mockup can change; an overwrite (elements, no changes) replaces content, so any mockup can.
    const [spec, ...allMockups] = targets;
    const contentMoves = input.mode === 'update' && (listOf(input.changes).length || listOf(input.elements).length);
    const mockupTargets = contentMoves ? allMockups : allMockups.filter((t) => t.endsWith('.html'));
    const unchanged = [];
    for (const t of targets) {
      const now = readTarget(path.join(root, t));
      if (now === null) { problems.push(`reported written but not on disk: ${t}`); continue; }
      if (mockupTargets.includes(t) && before && typeof before[t] === 'string' && now === before[t]) unchanged.push(t);
    }
    if (mockupTargets.length && unchanged.length === mockupTargets.length) problems.push(`reported written but no mockup changed since the spawn: ${unchanged.join(', ')}`);
  }
  let tokenDependencies = [];
  // A --no-design-system screen consumed no design token: it records none (screen-catalog designTokens 'skipped').
  if (result.tokenDependencies.length && !input.noDesignSystem) {
    const palette = loadPalette({ root, palette: input.palette, noDesignSystem: input.noDesignSystem });
    const { keys, unknown } = tokenKeysFor(palette, result.tokenDependencies);
    for (const name of unknown) problems.push(`used a custom property the palette does not define: ${name}`);
    tokenDependencies = keys;
  }
  return problems.length ? fail(problems) : { ok: true, problems, tokenDependencies };
}

/** A `.tmp-` scratch file inside the project root — the only paths the CLI reads or writes (as subagent-fallback.js and subagent-result.js require). */
function isProjectScratch(file, root) {
  const abs = path.resolve(root, file);
  const rel = path.relative(path.resolve(root), abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) && path.basename(abs).startsWith('.tmp-');
}

function assertScratch(root, file, label) {
  if (!isProjectScratch(file, root)) throw new Error(`${label} ${file} is not a .tmp- scratch file inside the project.`);
}

function readJson(root, file, label) {
  if (!file) throw new Error(`${label} needs a file path.`);
  assertScratch(root, file, label);
  try {
    return JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
  } catch (e) {
    throw Object.assign(new Error(`${file}: ${String(e.message).split('\n')[0]}`), { code: e.code });
  }
}

/** A snapshot file `brief --snapshot` wrote: `{first, last}`, each a target → content (null when absent) map. */
function readSnapshot(root, file) {
  const snap = readJson(root, file, '--snapshot');
  const isMap = (m) => m && typeof m === 'object' && !Array.isArray(m);
  if (!isMap(snap) || !isMap(snap.first) || !isMap(snap.last)) throw new Error(`${file}: not a snapshot brief --snapshot wrote ({first, last}).`);
  return snap;
}

/**
 * CLI, run from the project root; prints one JSON document:
 *   brief --input <input.json> [--snapshot <file>]   the spawn request and its targets; records the targets before this spawn, keeping the first spawn's
 *   undo --input <input.json> --snapshot <file>      put the targets back to their state before the first spawn (a failed reply, Q5 skip)
 *   plan --screens <A,B,…> [--no-agent]              agent batches, or inline with its notice
 *   check-result --input <input.json> --file <reply.json> [--snapshot <file>]
 * `<input.json>` holds the buildMockupGeneratorRequest input without `root`.
 */
function cli(argv, root = process.cwd()) {
  const [cmd, ...rest] = argv;
  const opt = (name) => { const i = rest.indexOf(name); return i === -1 ? undefined : rest[i + 1]; };
  switch (cmd) {
    case 'brief': {
      const input = readJson(root, opt('--input'), '--input');
      const { targets, ...request } = buildMockupGeneratorRequest({ ...input, root });
      const snap = opt('--snapshot');
      // `first` is the targets before the screen's first spawn (kept for undo); `last` before this one (for check-result).
      if (snap) {
        assertScratch(root, snap, '--snapshot');
        const now = snapshotTargets(root, targets);
        // Absent (ENOENT) is the first spawn; any other read failure is reported, never taken as absent (#4474).
        let prior = null;
        try {
          prior = readSnapshot(root, snap);
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
        fs.writeFileSync(path.resolve(root, snap), JSON.stringify({ first: prior ? prior.first : now, last: now }));
      }
      return { ok: true, targets, request, ...(snap ? { snapshot: snap } : {}) };
    }
    case 'undo': {
      const input = readJson(root, opt('--input'), '--input');
      const { first } = readSnapshot(root, opt('--snapshot'));
      return { ok: true, ...undoScreen(root, targetPaths(input), first) };
    }
    case 'plan': {
      const screens = String(opt('--screens') || '').split(',').map((s) => s.trim()).filter(Boolean);
      return { ok: true, ...generationPlan({ agentAvailable: !rest.includes('--no-agent'), screens }) };
    }
    case 'check-result': {
      const snap = opt('--snapshot') ? readSnapshot(root, opt('--snapshot')) : null;
      return checkResult({ input: readJson(root, opt('--input'), '--input'), result: readJson(root, opt('--file'), '--file'), root, snapshot: snap ? snap.first : undefined, before: snap ? snap.last : undefined });
    }
    default:
      return { ok: false, error: 'usage: mockup-brief.js brief --input <input.json> [--snapshot <file>] | undo --input <input.json> --snapshot <file> | plan --screens <A,B,…> [--no-agent] | check-result --input <input.json> --file <reply.json> [--snapshot <file>]' };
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
  KINDS,
  MODES,
  MAX_PARALLEL,
  INLINE_NOTICE,
  targetPaths,
  buildMockupGeneratorRequest,
  generationPlan,
  checkResult,
  tokenKeysFor,
  snapshotTargets,
  undoScreen,
  cli,
};
