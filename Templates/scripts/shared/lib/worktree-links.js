// Rubrical Works (c) 2026
/**
 * @framework-script 0.133.0
 * worktree-links.js — Hub link recreation in worktrees, and the platform
 * link/unlink helpers teardown shares (#3123, PRD Concurrent-Work Story 1.6)
 *
 * A Praxis Hub Manager project keeps `.claude/hooks`, `.claude/metadata`,
 * `.claude/recipes` and `.claude/scripts/shared` as GITIGNORED LINKS into a
 * hub shared by every project on the machine, so a fresh worktree has no
 * framework runtime until those links exist inside it. `recreateLinks`
 * recreates them by READING the parent checkout's link targets — never by
 * computing a hub path — so a worktree follows whatever version the project
 * is pinned to, wherever that hub happens to live.
 *
 * LAYOUT IS READ, NOT INFERRED FROM DIRECTORY SHAPE. `framework-config.json`
 * `selfHosted: true` or `frameworkPath: "."` means self-hosted (this
 * repository: real directories, nothing to recreate). A hub `frameworkPath`
 * with hub links in the checkout means PHM. Neither marker and no links is
 * treated as self-hosted AND REPORTED AS AN ASSUMPTION, so a misdetected
 * project is visible in the hook's stderr rather than silently linkless.
 *
 * Which directories are candidates comes from `framework-manifest.json`
 * `deploymentFiles` targets (read from the hub root, since a deployed
 * project does not carry the manifest); nested targets fold into their
 * parent, and the four known targets are the fallback when no manifest
 * is readable — reported, never silent. A relative `frameworkPath` that is
 * itself a link in the checkout joins them (#3195), or `{frameworkPath}`
 * resolves to nothing inside the worktree.
 *
 * THE HUB-LINKED SET (#4088) is wider: those candidates plus every
 * `deploymentFiles` entry declaring `deploymentMode: "symlinked"`, plus the
 * copied agent definitions, refused by name (#4633). `hubLinkedPaths` names
 * the paths of that set a write reaches, so the review criterion and the
 * merge-back gate refuse them.
 *
 * TWO THINGS ARE DELIBERATELY ABSENT. No `node_modules` link: worktrees sit
 * under the project root, so Node's upward lookup reaches the parent's, and
 * the incident behind Story 1.7 (`git worktree remove --force` deleting
 * THROUGH a node_modules junction) is why a link there is a rule, not a
 * convenience. No copied rules: subagents inherit `.claude/rules/` from the
 * parent checkout.
 *
 * Platform: directory junctions on Windows (no elevation needed; the target
 * must be absolute) and directory symlinks on POSIX. `removeDirLink` removes
 * ONLY a link — a real directory is refused — so teardown can unlink first
 * and never delete through a link.
 *
 * Node built-ins and the dependency-free glob-grammar.js beside this file only
 * (deployed hooks and helpers resolve from the hub, #2418).
 */

const fs = require('fs');
const path = require('path');
// #4256: the glob grammar scope-drift-check.js matches with, shared rather than
// mirrored here. Its own module, so loading this one does not load the drift gate.
const { findClassEnd, findBraceGroup, classToRegex } = require('./glob-grammar.js');

/** The hub-managed directories a PHM project links, as the manifest names them. */
const DEFAULT_CANDIDATES = Object.freeze(['.claude/metadata', '.claude/recipes', '.claude/scripts/shared', '.claude/hooks']);

function norm(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readConfig(root) {
  return readJson(path.join(root, 'framework-config.json'));
}

/**
 * The manifest: from the hub root (`frameworkPath`) when the config names
 * one, else beside the config. Null when neither is readable.
 */
function readManifest(root, config) {
  const fp = config && typeof config.frameworkPath === 'string' && config.frameworkPath.trim() !== ''
    ? path.resolve(root, config.frameworkPath.trim())
    : null;
  return (fp && readJson(path.join(fp, 'framework-manifest.json'))) || readJson(path.join(root, 'framework-manifest.json'));
}

/**
 * Link candidates from a manifest's `deploymentFiles` targets, nested
 * targets folded into their parent (shared/lib is inside shared).
 *
 * @param {object|null} manifest
 * @returns {string[]} Relative paths; the defaults when the manifest declares none.
 */
function linkCandidates(manifest) {
  const d = manifest && manifest.deploymentFiles;
  if (!d || typeof d !== 'object') return [...DEFAULT_CANDIDATES];
  const targets = [];
  const push = (t) => { if (typeof t === 'string' && t.trim() !== '') targets.push(norm(t)); };
  if (d.metadata) push(d.metadata.target);
  if (d.recipes) push(d.recipes.target);
  if (d.scripts && typeof d.scripts === 'object') {
    for (const v of Object.values(d.scripts)) if (v && typeof v === 'object') push(v.target);
  }
  const top = topLevel(targets);
  return top.length > 0 ? top : [...DEFAULT_CANDIDATES];
}

/** Keep only the top-level entries: one nested under another is covered by it. */
function topLevel(paths) {
  const uniq = [...new Set(paths)];
  return uniq.filter((t) => !uniq.some((o) => o !== t && t.startsWith(`${o}/`)));
}

/**
 * The targets `deploymentFiles` declares `deploymentMode: "symlinked"`, at the
 * top level or one level down (as `scripts.shared` nests).
 */
function declaredSymlinkedTargets(manifest) {
  const d = manifest && manifest.deploymentFiles;
  if (!d || typeof d !== 'object') return [];
  const out = [];
  const visit = (entry) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)
      && entry.deploymentMode === 'symlinked' && typeof entry.target === 'string' && entry.target.trim() !== '') {
      out.push(norm(entry.target));
    }
  };
  for (const entry of Object.values(d)) {
    visit(entry);
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) for (const inner of Object.values(entry)) visit(inner);
  }
  return out;
}

/**
 * `deploymentFiles` entries declared `copied` and still refused like a hub
 * link (#4633), by name. `agents`: a project installed before the change still
 * holds the link until Praxis Hub Manager migrates it, so a write there would
 * reach the hub; and an upgrade replaces each copy, so an edit would be lost.
 */
const REFUSED_COPIES = Object.freeze(['agents']);

/** The targets the manifest declares for the REFUSED_COPIES entries. */
function refusedCopyTargets(manifest) {
  const d = manifest && manifest.deploymentFiles;
  if (!d || typeof d !== 'object') return [];
  return REFUSED_COPIES.map((name) => d[name] && d[name].target)
    .filter((t) => typeof t === 'string' && t.trim() !== '')
    .map(norm);
}

/**
 * The hub-linked set (#4088): every directory a Praxis Hub Manager project
 * must not write to. The link candidates `linkCandidates` reads, plus every
 * `deploymentFiles` entry declaring `deploymentMode: "symlinked"` — read from
 * the declaration, so a directory newly declared there is covered with no
 * code change — plus the refused copies (the agents folder, #4633). Wider than
 * `linkCandidates` on purpose: that list is what a worktree recreates and
 * teardown unlinks, and is left as it is.
 *
 * @param {object|null} manifest
 * @returns {string[]} Normalized relative paths, nested entries folded.
 */
function hubLinkedCandidates(manifest) {
  return topLevel([...linkCandidates(manifest), ...declaredSymlinkedTargets(manifest), ...refusedCopyTargets(manifest)]);
}

/**
 * The `frameworkPath` target as a link candidate (#3195): a Praxis Hub
 * Manager project can commit `frameworkPath: ".claude/framework"` and keep
 * that path as a gitignored link to the hub version folder, which no
 * manifest `deploymentFiles` target names. Generic on `frameworkPath` —
 * a candidate only when the project is not self-hosted, the path is
 * relative, stays under the root, and is a link in the root checkout.
 *
 * @param {{root: string, config?: object|null}} input
 * @returns {string|null} The normalized relative path, or null.
 */
function frameworkPathCandidate({ root, config = readConfig(root) }) {
  if (!config || config.selfHosted === true) return null;
  const fp = typeof config.frameworkPath === 'string' ? config.frameworkPath.trim() : '';
  if (fp === '' || path.isAbsolute(fp)) return null;
  // Containment is checked on the RESOLVED path (#3206): a string check
  // alone lets an interior `..` ("a/../../x") escape the root.
  const relNative = path.relative(path.resolve(root), path.resolve(root, fp));
  if (relNative === '' || relNative === '..' || relNative.startsWith(`..${path.sep}`) || path.isAbsolute(relNative)) return null;
  const rel = norm(relNative);
  try {
    return fs.lstatSync(path.join(root, rel)).isSymbolicLink() ? rel : null;
  } catch {
    return null;
  }
}

/**
 * Fold the `frameworkPath` candidate into the manifest candidates with the
 * same top-level filter `linkCandidates` applies (#3210): candidates nested
 * under it are dropped (its link covers them), and it is dropped when it is
 * nested under, or equal to, one of them. Without this, a nested candidate
 * that is itself a link would be created first with real parent directories,
 * and the frameworkPath link then skipped as a real directory in its place.
 *
 * Comparison is case-insensitive on win32, where `.claude/Metadata` and
 * `.claude/metadata` name the same directory.
 *
 * @param {string[]} candidates Normalized relative paths.
 * @param {string|null} fpLink The normalized frameworkPath candidate, or null.
 * @param {{platform?: string}} [opts]
 * @returns {string[]} A new list.
 */
function foldFrameworkPathCandidate(candidates, fpLink, { platform = process.platform } = {}) {
  if (!fpLink) return [...candidates];
  const key = platform === 'win32' ? (p) => p.toLowerCase() : (p) => p;
  const fp = key(fpLink);
  const under = (child, parent) => child.startsWith(`${parent}/`);
  if (candidates.some((c) => key(c) === fp || under(fp, key(c)))) return [...candidates];
  return [...candidates.filter((c) => !under(key(c), fp)), fpLink];
}

/**
 * The candidates that are links in the parent checkout, with their targets
 * read from the link itself.
 *
 * @param {{root: string, candidates?: string[]}} input
 * @returns {Array<{rel: string, linkPath: string, target: string}>}
 */
function readParentLinks({ root, candidates = DEFAULT_CANDIDATES }) {
  const found = [];
  for (const rel of candidates) {
    const linkPath = path.join(root, rel);
    let st;
    try { st = fs.lstatSync(linkPath); } catch { continue; }
    if (!st.isSymbolicLink()) continue;
    let target;
    try { target = fs.readlinkSync(linkPath); } catch { continue; }
    if (!path.isAbsolute(target)) target = path.resolve(path.dirname(linkPath), target);
    found.push({ rel, linkPath, target });
  }
  return found;
}

/**
 * Which layout a project is, and how that was decided.
 *
 * @param {{root: string}} input
 * @returns {{layout: 'self-hosted'|'phm', source: 'selfHosted'|'frameworkPath'|'links'|'assumed',
 *   reason: string, candidates: string[], manifestFound: boolean}}
 */
function detectLayout({ root, platform = process.platform }) {
  const config = readConfig(root);
  const manifest = readManifest(root, config);
  const candidates = foldFrameworkPathCandidate(linkCandidates(manifest), frameworkPathCandidate({ root, config }), { platform });
  const base = { candidates, manifestFound: manifest !== null };

  if (config && config.selfHosted === true) {
    return { ...base, layout: 'self-hosted', source: 'selfHosted', reason: 'framework-config.json declares selfHosted: true' };
  }
  const fp = config && typeof config.frameworkPath === 'string' ? config.frameworkPath.trim() : '';
  if (fp === '.' || fp === './') {
    return { ...base, layout: 'self-hosted', source: 'frameworkPath', reason: 'framework-config.json declares frameworkPath "."' };
  }
  const present = readParentLinks({ root, candidates });
  if (fp !== '' && present.length > 0) {
    return { ...base, layout: 'phm', source: 'frameworkPath', reason: `frameworkPath ${fp} and ${present.length} hub link(s) in the checkout` };
  }
  if (present.length > 0) {
    return { ...base, layout: 'phm', source: 'links', reason: `${present.length} hub link(s) in the checkout, no layout marker in framework-config.json` };
  }
  return {
    ...base,
    layout: 'self-hosted',
    source: 'assumed',
    reason: 'no selfHosted or frameworkPath marker and no hub links in the checkout — assuming self-hosted; checkout used as is',
  };
}

/**
 * Which of `paths` fall in the hub-linked set (#4088, #4633). Only a
 * Praxis Hub Manager layout has one; in a self-hosted layout (this
 * repository, where these paths are authored) the set is empty and nothing
 * is a hit. Comparison is case-insensitive on win32.
 *
 *
 * `literal: true` (#4256) is for a caller passing concrete paths — the files a
 * member's commits touched. Each is then compared as a path and never read as
 * a glob, as scope-drift-check.js `globMatch` tries the literal path first: a
 * real file named `pages/[id].js` or `.claude/{hooks,rules}/x.js` is a hit only
 * at or under a link. Without it an entry is a declaration, read as a glob.
 *
 * @param {{root: string, paths?: string[], literal?: boolean, platform?: string}} input
 * @returns {{layout: string, source: string, reason: string, hubLinked: string[],
 *   hits: Array<{path: string, linkedDir: string}>}}
 */
function hubLinkedPaths({ root, paths = [], literal = false, platform = process.platform }) {
  const detected = detectLayout({ root, platform });
  const out = { layout: detected.layout, source: detected.source, reason: detected.reason, hubLinked: [], hits: [] };
  if (detected.layout !== 'phm') return out;
  const config = readConfig(root);
  out.hubLinked = foldFrameworkPathCandidate(
    hubLinkedCandidates(readManifest(root, config)), frameworkPathCandidate({ root, config }), { platform },
  );
  const key = platform === 'win32' ? (p) => p.toLowerCase() : (p) => p;
  for (const p of paths) {
    // Whether the entry is a directory entry is read before norm strips the
    // trailing "/" that says so (#4255). An empty entry names nothing.
    const written = String(p).trim().replace(/\\/g, '/');
    if (written === '') continue;
    const isDirEntry = written.endsWith('/');
    const rel = norm(written) === '.' ? '' : norm(written);
    if (rel === '') {
      // The repository root (`./`, `.`): a directory entry holding every link,
      // reported as written — its normalized form is empty. A `literal` caller
      // passes files, and no file is the root.
      if (!literal && out.hubLinked.length > 0) out.hits.push({ path: written, linkedDir: out.hubLinked[0] });
      continue;
    }
    // A glob directory entry (`.claude/*/`) means the files under each
    // directory it matches, so it is tested as that glob with `/**` appended
    // and reported as written: without its "/" it would read as the no-hit
    // glob `.claude/*`.
    const globDir = !literal && isDirEntry && GLOB_CHARS.test(rel);
    const pattern = globDir ? `${rel}/**` : rel;
    // One rule (#4118 and its review): hub-linked-scope asks what a declared
    // entry points the work at, not what scope-drift-check.js globMatch
    // licenses. A wrongly flagged declaration is cheap (narrow it); a missed
    // one writes into every project on the hub.
    // - A concrete path (the merge-back caller's case) is a hit at or under a link.
    // - A directory entry names no file of its own, so it means the files
    //   under it: a hit when a link lies at or under it. Downstream
    //   `.claude/scripts/` is a plain directory whose only deployed content is
    //   the `shared` junction, so it can only mean hub files.
    // - A glob means its match set: a hit only when it can match a path under
    //   a link (globReaches). `.claude/*` matches the real files directly in
    //   `.claude/` and stops at a link's own name, so it is no hit. Skipped
    //   for a `literal` caller (#4256), whose paths are files, never globs.
    const linkedDir = out.hubLinked.find((d) => key(rel) === key(d) || key(rel).startsWith(`${key(d)}/`)
      || key(d).startsWith(`${key(rel)}/`)
      || (!literal && GLOB_CHARS.test(rel) && globReaches(key(pattern), key(d))));
    if (linkedDir) out.hits.push({ path: globDir ? `${rel}/` : rel, linkedDir });
  }
  return out;
}

const GLOB_CHARS = /[*?[{]/;

/**
 * Expand the brace groups of a glob (`a/{b,c/d}` -> `a/b`, `a/c/d`) so each
 * alternative can be split into segments. A `{` with no top-level comma or
 * no closer stays literal: the group is read by glob-grammar.js
 * `findBraceGroup`, the reader scope-drift-check.js matches with (#4256).
 */
function expandBraces(pattern) {
  for (let j = 0; j < pattern.length; j++) {
    if (pattern[j] === '[') {
      // A class is read before a brace: a `{` inside one is a member.
      const end = findClassEnd(pattern, j);
      if (end !== -1 && classToRegex(pattern.slice(j + 1, end)) !== null) j = end;
    } else if (pattern[j] === '{') {
      const group = findBraceGroup(pattern, j);
      // No group: a literal `{`, kept, and the scan goes on to any later group.
      if (group) {
        const head = pattern.slice(0, j);
        const tail = pattern.slice(group.end + 1);
        return group.alternatives.flatMap((alt) => expandBraces(head + alt + tail));
      }
    }
  }
  return [pattern];
}

/** One glob segment (no `/`) as a regex body: `*`, `?` and `[...]` within the segment. */
function segmentRegexBody(seg) {
  let re = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    const end = c === '[' ? findClassEnd(seg, i) : -1;
    // A negated class comes back with a `(?!/)` guard, which scope-drift-check.js
    // needs across segments and which changes nothing inside one.
    const cls = end !== -1 ? classToRegex(seg.slice(i + 1, end)) : null;
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (cls) {
      re += cls;
      i = end;
    } else re += c.replace(/[.+^$()|{}[\]\\]/g, '\\$&');
  }
  return re;
}

/**
 * Can the glob `pattern` match a path under `dir` (#4118 and its review)? The
 * glob half of the hubLinkedPaths rule — an entry is judged by what it points
 * the work at, and a glob points it at its match set (a directory entry, by
 * contrast, points it at the files under it). Matched segment by segment:
 * `**` spans any number of segments, `*`/`?`/`[...]` stay within one. When the
 * directory's segments run out first, the rest of the pattern can only name
 * paths under it — a hit. A pattern that runs out at or above the directory
 * (`.claude/*` over `.claude/hooks`) points at the entries it names there, the
 * link's own name at most, and at no file under it — no hit.
 * A segment carrying `**` among other characters (`x**.js`) spans `/` too, so
 * it is a hit when its text before the `**` can start the next segment.
 */
function globReaches(pattern, dir) {
  const D = dir.split('/');
  return expandBraces(pattern).some((alt) => {
    const P = alt.split('/').filter((s) => s !== '');
    const reach = (pi, di) => {
      // A pattern still holding segments once the link's run out can match a
      // file under it; one exhausted at or above the link matches only names
      // there, so its match set holds no file under the link (#4118 review).
      if (di === D.length) return pi < P.length;
      if (pi === P.length) return false;
      const seg = P[pi];
      if (seg === '**') return reach(pi + 1, di) || reach(pi, di + 1);
      if (seg.includes('**')) {
        return new RegExp(`^${segmentRegexBody(seg.slice(0, seg.indexOf('**')))}`).test(D[di]);
      }
      return new RegExp(`^${segmentRegexBody(seg)}$`).test(D[di]) && reach(pi + 1, di + 1);
    };
    return reach(0, 0);
  });
}

/**
 * Why each hit of `hubLinkedPaths` is refused, one sentence per kind: a hub
 * link, and each refused copy (#4633), which is not called a link. Shared by
 * the review criterion and merge-back Tier 1.
 *
 * @param {{root: string, hits: Array<{linkedDir: string}>}} input
 * @returns {string}
 */
function refusalReason({ root, hits }) {
  const copies = refusedCopyTargets(readManifest(root, readConfig(root)));
  const why = [];
  if (hits.some((h) => !copies.includes(h.linkedDir))) {
    why.push('A hub-linked directory is or reaches a link into the shared Praxis Hub Manager hub, so an edit there writes into every project\'s framework.');
  }
  for (const dir of [...new Set(hits.map((h) => h.linkedDir))].filter((d) => copies.includes(d))) {
    why.push(`\`${dir}\` is a per-project copy of the hub's files, refused like a link: a project not yet migrated still links it into the hub, and an upgrade replaces each copy, so an edit would be lost.`);
  }
  return why.join(' ');
}

/**
 * Back the `hub-linked-scope` review criterion (#4088): does the issue's
 * authored `Files to modify:` declaration name a path under a hub link, or a
 * glob or parent directory reaching one (#4118)? The
 * declaration is parsed by `scope-drift-check.js` `parseDeclaredScope` (its
 * `authoredPaths`), never re-parsed here; required lazily so the worktree
 * hooks that load this module do not load the drift gate.
 *
 * @param {{root: string, body: string, platform?: string}} input
 * @returns {{status: 'pass'|'fail', layout: string, hits: Array<{path: string, linkedDir: string}>, evidence: string}}
 */
function checkHubLinkedScope({ root, body, platform = process.platform }) {
  const { parseDeclaredScope } = require('../scope-drift-check.js');
  const declared = parseDeclaredScope(typeof body === 'string' ? body : '').authoredPaths || [];
  const r = hubLinkedPaths({ root, paths: declared, platform });
  const base = { layout: r.layout, hits: r.hits };
  if (r.layout !== 'phm') {
    return { ...base, status: 'pass', evidence: `${r.layout} layout (${r.reason}): no hub links, so no declared path writes into the hub` };
  }
  if (r.hits.length === 0) {
    return { ...base, status: 'pass', evidence: `Praxis Hub Manager layout: none of ${declared.length} declared path(s) reaches a hub-linked or refused directory (${r.hubLinked.join(', ')})` };
  }
  const named = r.hits.map((h) => `\`${h.path}\` (reaches \`${h.linkedDir}\`)`).join(', ');
  return {
    ...base,
    status: 'fail',
    evidence: `Files to modify names hub-linked path(s): ${named}. ${refusalReason({ root, hits: r.hits })} File the change upstream instead (a companion filing: /bug --target or /enhancement --target) and drop the path from this issue's local work.`,
  };
}

/**
 * Create a directory link: a junction on win32 (no elevation), a `dir`
 * symlink elsewhere. `fsImpl` and `platform` are injectable so both branches
 * are testable on one host.
 *
 * @returns {{linkPath: string, target: string, type: 'junction'|'dir'}}
 */
function createDirLink({ target, linkPath, platform = process.platform, fsImpl = fs }) {
  const type = platform === 'win32' ? 'junction' : 'dir';
  fsImpl.symlinkSync(target, linkPath, type);
  return { linkPath, target, type };
}

/**
 * Remove a directory link and ONLY a link. A real directory is refused —
 * this is the primitive teardown uses before `git worktree remove`, and the
 * one property it must have is never deleting through to a target.
 *
 * @returns {{ok: boolean, linkPath: string, error: string|null}}
 */
function removeDirLink({ linkPath, fsImpl = fs }) {
  let st;
  try {
    st = fsImpl.lstatSync(linkPath);
  } catch (err) {
    return { ok: false, linkPath, error: `${linkPath}: ${err.message}` };
  }
  if (!st.isSymbolicLink()) {
    return { ok: false, linkPath, error: `${linkPath} is not a link; refusing to remove a real directory` };
  }
  try {
    try {
      fsImpl.unlinkSync(linkPath);
    } catch (err) {
      // A junction on some Windows configurations unlinks only as a directory.
      if (err.code === 'EPERM' || err.code === 'EISDIR') fsImpl.rmdirSync(linkPath);
      else throw err;
    }
  } catch (err) {
    return { ok: false, linkPath, error: `${linkPath}: ${err.message}` };
  }
  return { ok: true, linkPath, error: null };
}

/**
 * Recreate the parent checkout's hub links inside a worktree.
 *
 * @param {{root: string, worktree: string, platform?: string, fsImpl?: object}} input
 * @returns {{ok: boolean, layout: string, source: string, reason: string, note: string|null,
 *   recreated: Array<{rel: string, target: string, linkPath: string}>,
 *   skipped: Array<{rel: string, reason: string}>, error: string|null}}
 *   Self-hosted: nothing recreated, `note` says so (and names the assumption
 *   when the layout was assumed). A link that cannot be created fails the
 *   whole call naming it; the caller (the hook) reports the half-made worktree.
 */
function recreateLinks({ root, worktree, platform = process.platform, fsImpl = fs }) {
  const detected = detectLayout({ root, platform });
  const out = {
    ok: true,
    layout: detected.layout,
    source: detected.source,
    reason: detected.reason,
    note: null,
    recreated: [],
    skipped: [],
    error: null,
  };
  if (detected.layout === 'self-hosted') {
    out.note = detected.source === 'assumed'
      ? `self-hosted layout (${detected.reason})`
      : 'self-hosted layout: checkout used as is, no links to recreate';
    return out;
  }
  if (!detected.manifestFound) out.note = 'no framework-manifest.json readable — using the default hub link candidates';

  for (const link of readParentLinks({ root, candidates: detected.candidates })) {
    const dest = path.join(worktree, link.rel);
    let st = null;
    try { st = fs.lstatSync(dest); } catch { st = null; }
    if (st) {
      out.skipped.push({ rel: link.rel, reason: st.isSymbolicLink() ? 'link already present' : 'a real directory is already in its place' });
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      createDirLink({ target: link.target, linkPath: dest, platform, fsImpl });
      out.recreated.push({ rel: link.rel, target: link.target, linkPath: dest });
    } catch (err) {
      out.ok = false;
      out.error = `cannot create link ${dest} -> ${link.target}: ${err.message}`;
      return out;
    }
  }
  return out;
}

/**
 * CLI: `node worktree-links.js hub-linked-scope [--root DIR] [--body-file F]`
 * — the issue body on stdin unless `--body-file` names it; prints the
 * checkHubLinkedScope result as JSON. Exit 0 on a result; 2 with a JSON
 * `{ok: false, error}` on bad usage, unreadable input or a failed check, so
 * the review criterion always gets a status or a named error, never a stack.
 */
const CLI_USAGE = 'node worktree-links.js hub-linked-scope [--root DIR] [--body-file F] (body on stdin)';

function main(argv = process.argv.slice(2)) {
  const fail = (error) => {
    process.stdout.write(JSON.stringify({ ok: false, error, usage: CLI_USAGE }, null, 2) + '\n');
    return 2;
  };
  const [sub, ...rest] = argv;
  if (sub !== 'hub-linked-scope') return fail(`unknown subcommand: ${sub === undefined ? '(none)' : sub}`);
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i];
    if (name !== '--root' && name !== '--body-file') return fail(`unexpected argument: ${name}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return fail(`${name} requires a value`);
    opts[name] = value;
    i++;
  }
  let body;
  try {
    body = opts['--body-file'] ? fs.readFileSync(opts['--body-file'], 'utf8') : fs.readFileSync(0, 'utf8');
  } catch (err) {
    return fail(`cannot read the issue body from ${opts['--body-file'] || 'stdin'}: ${err.message}`);
  }
  try {
    const root = path.resolve(opts['--root'] || process.cwd());
    process.stdout.write(JSON.stringify(checkHubLinkedScope({ root, body }), null, 2) + '\n');
  } catch (err) {
    return fail(`hub-linked-scope check failed: ${err && err.message ? err.message : String(err)}`);
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  DEFAULT_CANDIDATES,
  checkHubLinkedScope,
  linkCandidates,
  hubLinkedCandidates,
  hubLinkedPaths,
  refusalReason,
  frameworkPathCandidate,
  foldFrameworkPathCandidate,
  readParentLinks,
  detectLayout,
  createDirLink,
  removeDirLink,
  recreateLinks,
};
