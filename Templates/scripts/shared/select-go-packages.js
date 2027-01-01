#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * select-go-packages.js — a Go `sweepSelect` selector (#4742).
 *
 * Maps every changed file to its package, adds the packages that import those
 * (transitively, and through their tests), and prints the selector contract
 * `test-runner.js` parses, one JSON document:
 *
 *   { "mode": "selected" | "full", "tests": [...], "total": N, "reason": "..." }
 *
 * A module-file change adds `everyPackage: true`: it changes every package, so
 * a per-change run takes the full answer even when the suite's `match[]` does
 * not reach the file. A fixture under `testdata/`, a file a package embeds, or a
 * C, assembly or other source `go build` compiles into a package adds
 * `reaches: true` for the same reason: Go builds or reads it, and no `match[]`
 * glob names it. Any other full answer runs a suite the change reaches.
 *
 * `tests` are package patterns relative to the working directory (`.`,
 * `./cmd/app`), so a `go test {files}` command takes them as they are; `total`
 * is the number of packages `go list ./...` reports there.
 *
 * A selector that cannot decide never decides fewer tests. Each of these
 * resolves to `mode: "full"`, naming why:
 *   - no changed files;
 *   - `go.mod`, `go.sum`, `go.work` or `go.work.sum` changed, or any other file
 *     that is not Go source;
 *   - a Go file in no listed package (its package deleted, `testdata`,
 *     `vendor`, another module, or excluded by build constraints);
 *   - with `--under=<dir>`, a change outside that directory: its tests run the
 *     built program, so they observe packages they never import;
 *   - `go` not found, `go list` failing, or any other error.
 *
 * Declared in a suite as, with `--tags=<tags>` for a build-tagged suite:
 *   "sweepSelect": "node .claude/scripts/shared/select-go-packages.js --files {files}"
 *
 * Node built-ins only, per the runtime dependency contract: it runs the
 * project's Go toolchain as a child process.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const toPosix = (p) => String(p).replace(/\\/g, '/').replace(/^(\.\/)+/, '');

/** Basenames whose change alters what every package builds against. */
const MODULE_FILES = new Set(['go.mod', 'go.sum', 'go.work', 'go.work.sum']);

/**
 * One package per line: directory, import path, imports, test imports, external
 * test imports, and its embed patterns. A module file path cannot hold `|`.
 */
const LIST_FORMAT = '{{.Dir}}\t{{.ImportPath}}\t{{join .Imports ","}}\t{{join .TestImports ","}}\t{{join .XTestImports ","}}\t'
  + '{{join .EmbedPatterns "|"}}|{{join .TestEmbedPatterns "|"}}|{{join .XTestEmbedPatterns "|"}}';

/**
 * The listing's time limit, inside runner-probe.js SELECTOR_TIMEOUT_MS (120 s),
 * so a slow toolchain ends in this script's own `full` verdict rather than a kill.
 */
const GO_TIMEOUT_MS = 90000;

/** Run `go`; throws on a non-zero exit, a timeout or a missing toolchain. */
function execGo(args, cwd) {
  return execFileSync('go', args, {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: GO_TIMEOUT_MS,
  });
}

/** `go list` output as `{ dir, id, imports, testImports, embeds }`, `dir` relative to `cwd`. */
function parsePackages(stdout, cwd, realpath) {
  const names = (field) => (field ? field.split(',') : []);
  return String(stdout)
    .split(/\r?\n/)
    .filter((l) => l.includes('\t'))
    .map((l) => {
      const [dir, id, imports, testImports, xTestImports, embeds] = l.split('\t');
      return {
        dir: toPosix(path.relative(cwd, realpath(dir))) || '.',
        id,
        imports: names(imports),
        testImports: [...names(testImports), ...names(xTestImports)],
        embeds: String(embeds || '').split('|').filter(Boolean),
      };
    });
}

const isWithin = (dir, root) => root === '.' || dir === root || dir.startsWith(`${root}/`);

/** A `path.Match` pattern as a regular expression: `*` and `?` never cross a `/`. */
function patternRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    const close = c === '[' ? pattern.indexOf(']', i + 1) : -1;
    if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (close !== -1) {
      out += pattern.slice(i, close + 1);
      i = close;
    } else out += (c === '\\' ? pattern[++i] || '' : c).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** Whether a package embeds `file`: a pattern naming a directory takes its subtree. */
function embedsFile(pkg, file) {
  if (!isWithin(path.posix.dirname(file), pkg.dir)) return false;
  const parts = (pkg.dir === '.' ? file : file.slice(pkg.dir.length + 1)).split('/');
  return pkg.embeds.some((pattern) => {
    const re = patternRegex(pattern.replace(/^all:/, ''));
    return parts.some((_, i) => re.test(parts.slice(0, i + 1).join('/')));
  });
}

/**
 * What `go build` compiles from a package's own directory besides Go source.
 * Headers are included by those, and may sit in a folder below it.
 */
const COMPILED_EXTENSIONS = new Set(['.c', '.cc', '.cpp', '.cxx', '.m', '.s', '.S', '.sx', '.f', '.F', '.for', '.f90', '.syso', '.swig', '.swigcxx']);
const HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx']);

/** Whether `go build` takes `file` into a package although it is no Go source. */
function compiledByGo(file, packages) {
  const ext = path.posix.extname(file);
  const dir = path.posix.dirname(file);
  if (COMPILED_EXTENSIONS.has(ext)) return packages.some((p) => p.dir === dir);
  return HEADER_EXTENSIONS.has(ext) && packages.some((p) => isWithin(dir, p.dir));
}

/**
 * How Go reads a file that is no Go source, or null. Patterns, not the matched
 * files, so a deleted embedded file is still recognized.
 */
function howGoReads(file, packages) {
  if (compiledByGo(file, packages)) return 'is a C, assembly or other source go build compiles into a package';
  const parts = file.split('/');
  const at = parts.indexOf('testdata');
  if (at !== -1 && at < parts.length - 1) {
    const root = parts.slice(0, at).join('/') || '.';
    if (packages.some((p) => isWithin(p.dir, root))) return 'is a test fixture under testdata/, which Go tests read';
  }
  if (packages.some((p) => embedsFile(p, file))) return 'is embedded by a Go package (go:embed)';
  return null;
}

/**
 * The packages a change to `changed` (import paths) can reach: those importing
 * one, transitively, plus those whose tests import any of them. A test import
 * reaches only its own package's test binary, so it is never carried further.
 */
function affectedBy(packages, changed) {
  const hit = new Set(changed);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of packages) {
      if (hit.has(p.id) || !p.imports.some((i) => hit.has(i))) continue;
      hit.add(p.id);
      grew = true;
    }
  }
  return packages.filter((p) => hit.has(p.id) || p.testImports.some((i) => hit.has(i)));
}

/**
 * Decide which Go packages a change set needs. Every repository fact is
 * injected, so the rules are testable without a Go toolchain.
 *
 * @param {object} input
 * @param {string[]} input.files the changed paths, relative to `cwd`
 * @param {string} input.cwd the module directory `go` runs in
 * @param {string} [input.tags] build tags the suite runs with
 * @param {string} [input.under] the subtree the suite runs, when its tests observe the built program
 * @param {(args: string[], cwd: string) => string} input.exec runs `go`, returns stdout; throws on failure
 * @param {(p: string) => string} input.realpath resolves a directory's links, as `go list` reports them
 * @returns {{mode: 'selected'|'full', tests: string[], total?: number, reason: string, everyPackage?: true, reaches?: true}}
 */
function selectGoPackages({ files, cwd, tags, under, exec = execGo, realpath = fs.realpathSync }) {
  const full = (reason) => ({ mode: 'full', tests: [], reason });
  const changed = [...new Set((files || []).map(toPosix).filter(Boolean))];
  if (changed.length === 0) return full('no changed files to select from');

  const moduleFile = changed.find((f) => MODULE_FILES.has(path.posix.basename(f)));
  if (moduleFile) return { ...full(`${moduleFile} changes what the packages build against`), everyPackage: true };
  const listPackages = () => {
    const stdout = exec(['list', '-e', ...(tags ? [`-tags=${tags}`] : []), '-f', LIST_FORMAT, './...'], cwd);
    return parsePackages(stdout, realpath(cwd), realpath);
  };

  const others = changed.filter((f) => !f.endsWith('.go'));
  if (others.length > 0) {
    const unmapped = `${others[0]} is not a Go source file`;
    let listed;
    try {
      listed = listPackages();
    } catch (err) {
      return { ...full(`${unmapped} and go list failed, so it may be embedded or a fixture: ${String(err.message).split('\n')[0]}`), reaches: true };
    }
    for (const f of others) {
      const how = howGoReads(f, listed);
      if (how) return { ...full(`${f} ${how}`), reaches: true };
    }
    return full(`${unmapped}, so it maps to no package`);
  }
  const inSubtree = (dir) => !under || dir === under || dir.startsWith(`${under}/`);
  const outside = changed.find((f) => !inSubtree(path.posix.dirname(f)));
  if (outside) return full(`${outside} is outside ${under}/, whose tests can observe it without importing it`);

  let packages;
  try {
    packages = listPackages();
  } catch (err) {
    return full(`go list failed: ${String(err.message).split('\n')[0]}`);
  }

  const byDir = new Map(packages.map((p) => [p.dir, p]));
  const unlisted = changed.find((f) => !byDir.has(path.posix.dirname(f)));
  if (unlisted) return full(`${unlisted} is in no listed Go package (deleted, testdata, vendor, another module or build constraints)`);

  const tests = affectedBy(packages, changed.map((f) => byDir.get(path.posix.dirname(f)).id))
    .filter((p) => inSubtree(p.dir))
    .map((p) => (p.dir === '.' ? '.' : `./${p.dir}`))
    .sort();
  return {
    mode: 'selected',
    tests,
    total: packages.filter((p) => inSubtree(p.dir)).length,
    reason: `${tests.length} Go package(s) hold or import the ${changed.length} changed file(s)`,
  };
}

/** `--tags=`, `--under=` and `--files`, which takes every following argument up to the next `--` flag. */
function parseArgs(argv) {
  const value = (name) => {
    const found = argv.find((a) => a.startsWith(`--${name}=`));
    return found ? found.slice(name.length + 3) : undefined;
  };
  const at = argv.indexOf('--files');
  const files = [];
  for (let i = at + 1; at !== -1 && i < argv.length && !argv[i].startsWith('--'); i++) files.push(argv[i]);
  const under = value('under');
  return {
    tags: value('tags'),
    under: under === undefined ? undefined : toPosix(under).replace(/\/+$/, ''),
    files,
  };
}

/**
 * CLI: `node select-go-packages.js [--tags=<tags>] [--under=<dir>] --files <path...>`.
 * Prints one JSON verdict; any thrown error resolves to mode full, still printed.
 * @returns {object} the verdict
 */
function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || ((s) => console.log(s));
  let verdict;
  try {
    verdict = selectGoPackages({
      ...parseArgs(argv), cwd: deps.cwd || process.cwd(), exec: deps.exec, realpath: deps.realpath,
    });
  } catch (err) {
    verdict = { mode: 'full', tests: [], reason: `selection failed, running everything: ${String(err.message).split('\n')[0]}` };
  }
  log(JSON.stringify(verdict));
  return verdict;
}

if (require.main === module) {
  main();
}

module.exports = { GO_TIMEOUT_MS, selectGoPackages, parsePackages, affectedBy, parseArgs, main };
