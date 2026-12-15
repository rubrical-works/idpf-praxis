/**
 * @framework-script 0.131.0
 *
 * Shared 127.0.0.1 server infrastructure (#2377, #2429). Its server consumer is
 * mockups-server.js, which Praxis Hub Manager spawns to display Mockups/ (#4253);
 * command-help.js uses openBrowserCrossPlatform. Provides:
 *
 *   - tryListen(server, port)                — promise-wrapped listen on 127.0.0.1
 *   - findAvailablePort(preferred, opts)    — try preferred then walk a small range;
 *                                              optional fallback to OS-assigned port
 *   - bindLoopbackServer(opts)              — composed: create + bind + return port
 *   - openBrowserCrossPlatform(url)         — process.platform dispatch (no throw on fail)
 *   - attachGracefulShutdown(server, onClose) — SIGINT/SIGTERM clean shutdown wiring
 *
 * Zero npm dependencies. Built-ins only: http, child_process. Its consumers run from
 * a framework root without populated node_modules — see
 * .claude/rules/04-deployment-awareness.md "Runtime Dependency Contract".
 *
 * Rubrical Works (c) 2026
 */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_RANGE = 10; // try preferred + next 9 consecutive ports before exhaustion

/**
 * Bind `server` to `port` on `host`. Resolves with the actual port number (matters
 * when `port === 0` — OS assigns one). Rejects with the underlying listen error.
 */
function tryListen(server, port, host = DEFAULT_HOST) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(addr && typeof addr === 'object' ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(port, host);
  });
}

/**
 * Find a free port on 127.0.0.1.
 *
 * @param {number} preferred  Starting port. Required.
 * @param {object} [opts]
 * @param {number} [opts.range=10]            How many consecutive ports to try
 *                                            (preferred, preferred+1, ..., preferred+range-1).
 * @param {boolean} [opts.fallbackToZero=false] If true, after the range is exhausted, attempt
 *                                              listen(0) for an OS-assigned port. Used by
 *                                              mockups-server.js for backwards-compat with #2377.
 * @returns {Promise<number>} The available port.
 * @throws Error 'PORT_EXHAUSTED' (code='PORT_EXHAUSTED') with `tried` (number[]) when
 *         the entire range is occupied and fallbackToZero is false.
 */
async function findAvailablePort(preferred, opts) {
  if (typeof preferred !== 'number' || preferred < 0) {
    throw new TypeError('findAvailablePort: preferred port must be a non-negative number');
  }
  const range = (opts && typeof opts.range === 'number' && opts.range > 0) ? opts.range : DEFAULT_RANGE;
  const fallbackToZero = !!(opts && opts.fallbackToZero);

  const tried = [];
  for (let i = 0; i < range; i++) {
    const candidate = preferred + i;
    tried.push(candidate);
    const probe = http.createServer();
    try {
      const actual = await tryListen(probe, candidate);
      await new Promise((r) => probe.close(r));
      return actual;
    } catch (err) {
      try { probe.close(); } catch (_) { /* ignore */ }
      if (err && err.code === 'EADDRINUSE') {
        // try next port in range
        continue;
      }
      throw err;
    }
  }

  if (fallbackToZero) {
    const probe = http.createServer();
    try {
      const actual = await tryListen(probe, 0);
      await new Promise((r) => probe.close(r));
      return actual;
    } catch (err) {
      try { probe.close(); } catch (_) { /* ignore */ }
      throw err;
    }
  }

  const exhausted = new Error(
    `PORT_EXHAUSTED: no free port in range ${tried[0]}..${tried[tried.length - 1]} on ${DEFAULT_HOST}. ` +
    `Free a port in that range or pass a different starting port.`,
  );
  exhausted.code = 'PORT_EXHAUSTED';
  exhausted.tried = tried;
  throw exhausted;
}

/**
 * Create an HTTP server bound to 127.0.0.1, with port-range fallback.
 *
 * @param {object} opts
 * @param {function} opts.requestHandler  (req, res) => void
 * @param {number} opts.port              Preferred starting port. Use 0 for OS-assigned.
 * @param {object} [opts.portOpts]        Forwarded to findAvailablePort (range, fallbackToZero).
 * @returns {Promise<{server: http.Server, port: number}>}
 */
async function bindLoopbackServer({ requestHandler, port, portOpts }) {
  if (typeof requestHandler !== 'function') {
    throw new TypeError('bindLoopbackServer: requestHandler is required');
  }
  if (typeof port !== 'number') {
    throw new TypeError('bindLoopbackServer: port is required (use 0 for OS-assigned)');
  }
  const chosenPort = port === 0 ? 0 : await findAvailablePort(port, portOpts);
  const server = http.createServer(requestHandler);
  const listened = await tryListen(server, chosenPort);
  return { server, port: listened };
}

/**
 * Open a URL in the user's default browser. Cross-platform via process.platform.
 *
 * Does NOT throw on failure — returns {ok:false, error} so callers can keep the
 * server up and print the URL for manual open (AC1.1.6 / Story 1.1).
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {function} [opts._spawn=child_process.spawn]  Injection point for tests.
 * @returns {Promise<{ok: boolean, command?: string, error?: Error}>}
 */
function openBrowserCrossPlatform(url, opts) {
  return new Promise((resolve) => {
    if (typeof url !== 'string' || !url) {
      resolve({ ok: false, error: new Error('openBrowserCrossPlatform: url is required') });
      return;
    }
    const spawnFn = (opts && opts._spawn) ? opts._spawn : spawn;
    let cmd;
    let args;
    if (process.platform === 'win32') {
      // `start` is a cmd builtin; route through cmd /c.
      // Empty quoted "" prevents start from treating the URL as a window title.
      cmd = 'cmd';
      args = ['/c', 'start', '""', url];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    try {
      const child = spawnFn(cmd, args, { stdio: 'ignore', detached: true });
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      child.once('error', (err) => settle({ ok: false, command: cmd, error: err }));
      // If spawn succeeds, the child detaches; we resolve optimistically. On most
      // platforms there is no way to know the browser actually opened — that's
      // acceptable per AC1.1.6 (CLI prints URL regardless).
      child.once('spawn', () => settle({ ok: true, command: cmd }));
      // Safety: resolve ok after a short grace period if no spawn/error fires
      // (rare on broken child_process mocks in tests).
      setTimeout(() => settle({ ok: true, command: cmd }), 250).unref();
      try { child.unref(); } catch (_) { /* not all envs */ }
    } catch (err) {
      resolve({ ok: false, command: cmd, error: err });
    }
  });
}

/**
 * Attach SIGINT + SIGTERM handlers that close the server gracefully, optionally
 * running an async `onShutdown(signal)` first (for flush/persist work).
 *
 * Returns a `detach()` function that removes the handlers — used by tests to avoid
 * cross-test pollution.
 *
 * @param {http.Server} server
 * @param {function} [onShutdown] async (signal: string) => void
 * @returns {function} detach()
 */
function attachGracefulShutdown(server, onShutdown) {
  let shuttingDown = false;
  const handler = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (typeof onShutdown === 'function') {
        await onShutdown(signal);
      }
    } catch (_) {
      // best-effort shutdown — don't block server.close on user callback errors
    }
    server.close(() => {
      // server.close fires once all in-flight connections close; tests can verify
      // no zombie ports remain after this.
    });
  };
  const sigint = () => handler('SIGINT');
  const sigterm = () => handler('SIGTERM');
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  return function detach() {
    process.removeListener('SIGINT', sigint);
    process.removeListener('SIGTERM', sigterm);
  };
}

// ─── Request-safety primitives (#2468) ───────────────────────────────────
//
// Both local servers previously carried byte-identical private copies of
// resolveSafe(), and neither validated Host. One implementation here means a
// single review miss cannot again produce two vulnerable call sites.

/**
 * Decode a raw request path: the query and hash are dropped, then the path is
 * percent-decoded; an empty path is `/`.
 *
 * @param {string} urlPath Raw request path (may contain query/hash/encoding)
 * @returns {string|null} The decoded pathname, or null on malformed percent-encoding
 */
function decodePathname(urlPath) {
  try {
    const p = decodeURIComponent(String(urlPath == null ? '' : urlPath).split('?')[0].split('#')[0]);
    return p === '' ? '/' : p;
  } catch (_e) {
    return null; // malformed percent-encoding — caller should answer 400
  }
}

/**
 * Resolve a request URL path to an absolute file path strictly inside `root`.
 *
 * Containment uses path.relative() rather than string prefix comparison.
 * `resolved.startsWith(path.resolve(root))` — the superseded check — has no
 * trailing separator, so serving `Mockups/login` also served
 * `Mockups/login-internal/...`: the sibling's absolute path genuinely starts
 * with the root's. path.relative() is correct on both separators without the
 * caller reasoning about trailing-separator normalization, which is the exact
 * class of reasoning that produced the bug.
 *
 * Malformed percent-encoding returns null rather than throwing. decodeURIComponent
 * raises URIError on input like `/%zz`; called synchronously in a request
 * handler that killed the process.
 *
 * @param {string} root Served root directory
 * @param {string} urlPath Raw request path (may contain query/hash/encoding)
 * @returns {string|null} Absolute path inside root, or null if unsafe/undecodable
 */
function resolveSafe(root, urlPath) {
  let p = decodePathname(urlPath);
  if (p === null) return null;
  if (p === '/') p = '/index.html';

  const rootAbs = path.resolve(root);
  const resolved = path.resolve(rootAbs, '.' + p);
  const rel = path.relative(rootAbs, resolved);

  // Outside the root when the relative path climbs out ('..') or is absolute
  // (different drive on Windows). An empty rel means resolved === root itself.
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

// realpathSync.native expands Windows 8.3 short names the same way on both
// sides of the comparison; the JS fallback is used where native is absent.
const realpath = fs.realpathSync.native || fs.realpathSync;

function isPresent(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (_e) {
    return false;
  }
}

function isInside(rootReal, candidate) {
  const rel = path.relative(rootReal, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * resolveSafe plus a real-path containment check (#4079).
 *
 * resolveSafe is lexical: a symlink or junction inside the served root whose
 * target is outside it passes, because its URL path is inside the root, and
 * every server here reads files with fs.stat / createReadStream, which follow
 * links. This resolves the nearest existing ancestor of the lexical path
 * (the path itself when it exists) with realpath and requires it to lie
 * inside realpath(root). A path that does not exist yet is judged by the
 * ancestor it would be created under, so a missing file under an escaping
 * link is refused too, while an ordinary missing file stays a 404.
 *
 * @param {string} root Served root directory
 * @param {string} urlPath Raw request path
 * @returns {string|null} The lexical absolute path (as resolveSafe returns it),
 *   or null when unsafe, undecodable, or really located outside the root
 */
function resolveSafeReal(root, urlPath) {
  const resolved = resolveSafe(root, urlPath);
  if (resolved === null) return null;

  let rootReal;
  try {
    rootReal = realpath(path.resolve(root));
  } catch (_e) {
    return null; // the root itself cannot be resolved — refuse, never guess
  }

  return realContained(rootReal, resolved) ? resolved : null;
}

// Whether the nearest existing ancestor of `p` (p itself when it exists)
// really lies inside rootReal.
function realContained(rootReal, p) {
  let probe = p;
  for (;;) {
    try {
      return isInside(rootReal, realpath(probe));
    } catch (e) {
      if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return false;
      // An entry that exists but cannot be resolved is a dangling link:
      // its target is unknown, so it is refused rather than judged by its parent.
      if (isPresent(probe)) return false;
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
}

function closeQuietly(fd) {
  try { fs.closeSync(fd); } catch (_e) { /* already closed */ }
}

/**
 * Open a path and prove the opened object really lives inside `root` (#4098).
 *
 * resolveSafeReal alone is check-then-act: a process able to write inside the
 * root can swap an entry for an escaping link between the check and a later
 * open by path. This opens FIRST and then verifies the descriptor: realpath of
 * the path must lie inside realpath(root), and the object at that real path
 * must be the one the descriptor holds (same dev + ino, compared as BigInt so
 * Windows file indexes are exact). The caller reads from the descriptor only,
 * so no later open by path can be redirected; a swap after the open makes the
 * realpath or the identity disagree, and the path is refused.
 *
 * @param {string} root Served root directory
 * @param {string} filePath Absolute lexical path (from resolveSafe)
 * @param {object} [opts]
 * @param {Function} [opts._afterOpen] Test hook run between the open and the verify
 * @returns {{fd:number, stat:fs.BigIntStats}|{error:'not-found'|'outside'}}
 *   On success the caller owns `fd` and must close it. A path that cannot be
 *   opened is 'not-found' when its nearest existing ancestor is inside the
 *   root, 'outside' otherwise.
 */
function openVerified(root, filePath, opts = {}) {
  let rootReal;
  try {
    rootReal = realpath(path.resolve(root));
  } catch (_e) {
    return { error: 'outside' }; // the root itself cannot be resolved — refuse
  }

  let fd;
  try {
    // O_NONBLOCK (POSIX only; 0 where undefined): opening a FIFO for reading
    // would otherwise block the event loop until a writer appears. It has no
    // effect on regular files, and a FIFO's fstat is not a file, so the caller
    // answers 404 as it did when it only stat'ed the path.
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (_e) {
    return { error: realContained(rootReal, filePath) ? 'not-found' : 'outside' };
  }

  try {
    if (typeof opts._afterOpen === 'function') opts._afterOpen();
    const held = fs.fstatSync(fd, { bigint: true });
    const real = realpath(filePath);
    if (isInside(rootReal, real)) {
      const atReal = fs.statSync(real, { bigint: true });
      if (atReal.dev === held.dev && atReal.ino === held.ino) return { fd, stat: held };
    }
  } catch (_e) {
    // Vanished or unresolvable between the open and the verify — refuse.
  }
  closeQuietly(fd);
  return { error: 'outside' };
}

/**
 * Whether a Host header points at loopback.
 *
 * Absent this check a DNS-rebinding page resolving to 127.0.0.1 becomes
 * same-origin to a local server. That is what makes the traversal and the
 * malformed-decode DoS remotely reachable rather than local-only — it is the
 * precondition for the other two defects, not a lesser sibling.
 *
 * Matches the full hostname, never a substring: `localhost.evil.example`
 * resolves wherever the attacker chooses.
 *
 * @param {string|null|undefined} hostHeader Raw Host header (may include :port)
 * @returns {boolean}
 */
function isLoopbackHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;

  let host = hostHeader.trim();
  // Bracketed IPv6 literal, optionally with a port: [::1] / [::1]:9000
  // Parsed by index rather than regex: a `[^\]]+` quantifier here trips
  // eslint security/detect-unsafe-regex, and string slicing is both cheaper
  // and easier to read than a pattern that has to be argued safe.
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close === -1) return false;
    const rest = host.slice(close + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return false;
    const addr = host.slice(1, close).toLowerCase();
    return addr === '::1' || addr === '0:0:0:0:0:0:0:1';
  }
  // Strip a trailing :port from hostname / IPv4 forms
  host = host.replace(/:\d+$/, '').toLowerCase();

  if (host === 'localhost') return true;
  if (host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

module.exports = {
  tryListen,
  findAvailablePort,
  bindLoopbackServer,
  openBrowserCrossPlatform,
  attachGracefulShutdown,
  resolveSafe,
  resolveSafeReal,
  openVerified,
  decodePathname,
  isLoopbackHost,
  // exposed for tests / introspection
  DEFAULT_HOST,
  DEFAULT_RANGE,
};
