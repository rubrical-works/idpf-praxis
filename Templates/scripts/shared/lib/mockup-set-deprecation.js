#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.133.0
 * @description The set-level Deprecated mark /mockups reads and writes: list and view the mockup sets, mark and unmark one, filter the screen catalog (#4706)
 *
 * The mark is an empty regular file, `Mockups/{Name}/.deprecated`, shared with
 * Praxis Hub Manager's Mockup Viewer. Its content is never read: a writer
 * creates it empty, and a reader tests only that it exists and is a regular
 * file. When two writers make opposite changes, the last write wins. A set
 * inside `Mockups/Deprecated/` is deprecated by its folder, mark or no mark.
 *
 * Runtime dependencies: Node built-ins, and the ungated screen-catalog.js for
 * the `screens` subcommand.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MARK_FILE = '.deprecated';
/** `Mockups/Deprecated/` holds retired sets; it is not a set itself. */
const DEPRECATED_DIR = 'Deprecated';
// Any letter case: macOS and Windows read `Mockups/deprecated/` as that folder.
const isRetiredFolder = (name) => name.toLowerCase() === DEPRECATED_DIR.toLowerCase();

/** One bash word, whatever the name holds. */
const shellWord = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

/** `lstat`, or null when nothing is there. Any other failure is thrown. */
function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Why `set` cannot have its mark changed, or null when it can. */
function setProblem(root, set) {
  if (typeof set !== 'string' || !set || set === '.' || set === '..' || /[/\\\0]/.test(set) || isRetiredFolder(set)) {
    return `${JSON.stringify(set)} is not the name of a mockup set under Mockups/.`;
  }
  const stat = lstatOrNull(path.join(root, 'Mockups', set));
  if (stat && stat.isSymbolicLink()) return `Mockups/${set} is a link; only a set folder is marked, never what a link points to.`;
  if (stat && stat.isDirectory()) return null;
  const holder = folders(path.join(root, 'Mockups')).filter(isRetiredFolder)
    .find((dir) => lstatOrNull(path.join(root, 'Mockups', dir, set)));
  if (holder) return `Mockups/${holder}/${set}/ is deprecated by its folder; move it out of Mockups/${holder}/ to make it current.`;
  return `There is no mockup set Mockups/${set}/.`;
}

const notAFile = (markPath) => `${markPath} is not a regular file, so the set counts as current; it is left as it is.`;

/** Run one change of a set's mark, with its failures returned rather than thrown. */
function changeMark(root, set, change) {
  try {
    const problem = setProblem(root, set);
    if (problem) return { ok: false, set, error: problem };
    const markPath = `Mockups/${set}/${MARK_FILE}`;
    const changed = change(path.join(root, markPath), markPath);
    // pathArg is the mark as one shell word, for the command's git commands.
    return { ok: true, set, markPath, pathArg: shellWord(markPath), changed };
  } catch (e) {
    return { ok: false, set, error: e.message };
  }
}

/**
 * Mark a set Deprecated by creating its empty mark. A mark already there is
 * left untouched.
 * @param {string} root project root
 * @param {string} set  the folder name under `Mockups/`
 * @returns {{ok: boolean, set: string, markPath?: string, pathArg?: string, changed?: boolean, error?: string}}
 */
function markSet(root, set) {
  return changeMark(root, set, (file, markPath) => {
    try {
      // 'wx' creates the file or fails; it never writes through a link.
      fs.writeFileSync(file, '', { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const stat = lstatOrNull(file);
      if (stat && stat.isFile()) return false;
      throw new Error(notAFile(markPath));
    }
  });
}

/**
 * Make a marked set current again by removing its mark.
 * @param {string} root project root
 * @param {string} set  the folder name under `Mockups/`
 * @returns {{ok: boolean, set: string, markPath?: string, pathArg?: string, changed?: boolean, error?: string}}
 */
function unmarkSet(root, set) {
  return changeMark(root, set, (file, markPath) => {
    const stat = lstatOrNull(file);
    if (!stat) return false;
    if (!stat.isFile()) throw new Error(notAFile(markPath));
    try {
      fs.unlinkSync(file);
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
    return true;
  });
}

/** A set is marked only when its mark is a regular file; anything unreadable leaves it current. */
function isMarked(setDir) {
  try {
    return fs.lstatSync(path.join(setDir, MARK_FILE)).isFile();
  } catch {
    return false;
  }
}

/** The folder names directly under `dir`, sorted; none when `dir` is absent. */
function folders(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const isFolder = (entry) => {
    if (!entry.isSymbolicLink()) return entry.isDirectory();
    try {
      return fs.statSync(path.join(dir, entry.name)).isDirectory();
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ELOOP') return false; // a dangling link names no set
      throw e;
    }
  };
  return entries.filter(isFolder).map((entry) => entry.name).sort();
}

/**
 * Every mockup set with its deprecated state: the sets under `Mockups/`, then
 * the sets inside `Mockups/Deprecated/`, which are deprecated by their folder.
 * @param {string} root project root
 * @returns {{name: string, path: string, deprecated: boolean, by: 'mark'|'folder'|null}[]}
 */
function listSets(root) {
  const mockups = path.join(root, 'Mockups');
  const all = folders(mockups);
  const own = all.filter((name) => !isRetiredFolder(name)).map((name) => {
    const marked = isMarked(path.join(mockups, name));
    return { name, path: `Mockups/${name}`, deprecated: marked, by: marked ? 'mark' : null };
  });
  const retired = all.filter(isRetiredFolder).flatMap((dir) => folders(path.join(mockups, dir))
    .map((name) => ({ name, path: `Mockups/${dir}/${name}`, deprecated: true, by: 'folder' })));
  return [...own, ...retired];
}

/**
 * The screen-catalog entries of current sets, and those left out because their
 * `canonicalSpec` sits in a deprecated set.
 * @param {string} root project root
 * @param {{screens?: Object<string, {canonicalSpec?: string}>}} catalog
 * @returns {{screens: string[], omitted: string[]}} screen names
 */
function currentScreens(root, catalog) {
  const sets = listSets(root);
  const names = (keep) => new Set(sets.filter(keep).map((s) => s.name));
  const marked = names((s) => s.by === 'mark');
  const unretired = names((s) => s.by !== 'folder');
  const retired = names((s) => s.by === 'folder');
  const isDeprecated = (spec) => {
    const [top, set, ...rest] = String(spec || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').split('/');
    if (top !== 'Mockups' || !rest.length) return false;
    // A set moved into Mockups/Deprecated/ by hand keeps its old path in the catalog.
    return isRetiredFolder(set) || marked.has(set) || (retired.has(set) && !unretired.has(set));
  };
  const screens = [];
  const omitted = [];
  for (const [name, entry] of Object.entries((catalog && catalog.screens) || {})) {
    (isDeprecated(entry && entry.canonicalSpec) ? omitted : screens).push(name);
  }
  return { screens, omitted };
}

/**
 * What the Step 1e pending regeneration may rewrite. A screen is left out when
 * its spec is in a deprecated set, or when every mockup file named for it is.
 * @param {string} root project root
 * @param {object} catalog the loaded screen catalog, which is not changed
 * @returns {{catalog: object, targets: Object<string, {set: string, kind: 'html'|'ascii'|'both'}[]>}}
 *   `catalog` is a copy holding only the screens left in, never to be saved;
 *   `targets` gives each one's mockups in current sets (empty when no file is named for it)
 */
function regenerableScreens(root, catalog) {
  const sets = listSets(root).map((set) => ({
    ...set,
    html: files(path.join(root, set.path, 'Screens')),
    ascii: files(path.join(root, set.path, 'AsciiScreens'))
  }));
  const screens = {};
  const targets = {};
  for (const name of currentScreens(root, catalog).screens) {
    const held = sets.map((set) => {
      const html = set.html.includes(`${name}-mockup.html`);
      const ascii = set.ascii.includes(`${name}-mockup.md`);
      if (!html && !ascii) return null;
      return { set: set.name, deprecated: set.deprecated, kind: html && ascii ? 'both' : html ? 'html' : 'ascii' };
    }).filter(Boolean);
    const live = held.filter((copy) => !copy.deprecated);
    if (held.length && !live.length) continue;
    screens[name] = catalog.screens[name];
    targets[name] = live.map(({ set, kind }) => ({ set, kind }));
  }
  return { catalog: { ...catalog, screens }, targets };
}

const CLI = 'node .claude/scripts/shared/lib/mockup-set-deprecation.js';
/** Sets per page once they no longer fit: two of them, "More sets…" and Back. */
const PER_PAGE = 2;

/** The names of the files directly in `dir`, sorted; none when it is absent. */
function files(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function setLine(root, set) {
  const parts = ['Specs', 'Screens', 'AsciiScreens']
    .map((sub) => `${sub}: ${files(path.join(root, set.path, sub)).join(', ') || 'none'}`);
  return `${set.path}/${set.deprecated ? ' (Deprecated)' : ''} — ${parts.join('; ')}`;
}

/** The question choosing which set to mark or unmark, at most 4 options a page. */
function setQuestion(action, candidates, page) {
  const paged = candidates.length > PER_PAGE + 1;
  const pages = paged ? Math.ceil(candidates.length / PER_PAGE) : 1;
  const at = Number.isInteger(page) && page >= 1 && page <= pages ? page : 1;
  const shown = paged ? candidates.slice((at - 1) * PER_PAGE, at * PER_PAGE) : candidates;
  const options = shown.map((set) => ({ label: set.name, run: `${CLI} ${action} --set ${shellWord(set.name)}` }));
  if (paged) options.push({ label: 'More sets…', run: `${CLI} view --action ${action} --page ${(at % pages) + 1}` });
  options.push({ label: 'Back to the set list', run: `${CLI} view` });
  return { question: action === 'mark' ? 'Which set should be marked Deprecated?' : 'Which set should be unmarked?', options };
}

/**
 * Q1 "View/browse existing mockup sets": every set, the deprecated ones
 * labeled, and the next question. Each option's `run` is the command that
 * carries it out; an option without one ends the view. A linked set folder is
 * listed but offered no change, since `setProblem` refuses it.
 * @param {string} root project root
 * @param {{action?: 'mark'|'unmark', page?: number}} [options]
 * @returns {{ok: true, lines: string[], question: {question: string, options: {label: string, run?: string}[]}|null}}
 *   `question` is null when no set can be marked or unmarked
 */
function viewSets(root, { action, page } = {}) {
  const sets = listSets(root);
  const lines = sets.length ? sets.map((set) => setLine(root, set)) : ['No mockup sets under Mockups/.'];
  const changeable = sets.filter((s) => !lstatOrNull(path.join(root, s.path))?.isSymbolicLink());
  const candidates = {
    mark: changeable.filter((s) => !s.deprecated),
    unmark: changeable.filter((s) => s.by === 'mark')
  };
  if (action && candidates[action].length) return { ok: true, lines, question: setQuestion(action, candidates[action], page) };
  const options = [];
  if (candidates.mark.length) options.push({ label: 'Mark a set as Deprecated', run: `${CLI} view --action mark` });
  if (candidates.unmark.length) options.push({ label: 'Unmark a Deprecated set', run: `${CLI} view --action unmark` });
  if (!options.length) return { ok: true, lines, question: null };
  return { ok: true, lines, question: { question: 'Mark or unmark a mockup set?', options: [...options, { label: 'Done' }] } };
}

const USAGE = 'usage: mockup-set-deprecation.js list | screens | view [--action mark|unmark] [--page <n>] | mark --set <name> | unmark --set <name>';

/** CLI, run from the project root; prints one JSON document. */
function cli(argv, root = process.cwd()) {
  const [cmd, ...rest] = argv;
  const opt = (name) => { const i = rest.indexOf(name); return i === -1 ? undefined : rest[i + 1]; };
  switch (cmd) {
    case 'list':
      return { ok: true, sets: listSets(root) };
    case 'screens': {
      const { loadCatalog } = require('./screen-catalog.js');
      return { ok: true, ...currentScreens(root, loadCatalog(path.join(root, 'Mockups', 'screen-catalog.json'))) };
    }
    case 'view': {
      const action = opt('--action');
      if (action !== undefined && action !== 'mark' && action !== 'unmark') return { ok: false, error: USAGE };
      return viewSets(root, { action, page: Number(opt('--page')) });
    }
    case 'mark':
      return markSet(root, opt('--set'));
    case 'unmark':
      return unmarkSet(root, opt('--set'));
    default:
      return { ok: false, error: USAGE };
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
  MARK_FILE,
  DEPRECATED_DIR,
  markSet,
  unmarkSet,
  listSets,
  currentScreens,
  regenerableScreens,
  viewSets,
  cli
};
