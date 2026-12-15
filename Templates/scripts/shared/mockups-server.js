/**
 * @framework-script 0.131.0
 *
 * Static file server for a project's Mockups/, built on http-server (#3023).
 *
 * CONSUMER: Praxis Hub Manager. It spawns this script from the hub's framework
 * root to display a project's mockups (px-manager mockup-server.ts). The
 * framework no longer starts it itself: the /mockups serve flags were removed
 * (#4253), so nothing in this repository calls it, and that is expected. Keep
 * the script, its CLI and banner contract, and the http-server entry in
 * framework-manifest.json runtimeNpmDependencies;
 * tests/scripts/shared/mockups-server-retained.test.js fails if either goes.
 *
 * http-server's programmatic createServer provides the directory listing for
 * a set with no index.html and the 405 for a method other than GET or HEAD.
 * File bytes — a file, or a folder's index.html — are served by the guard
 * itself from a descriptor the shared openVerified has proved is inside the
 * root (#4254), with http-server's MIME lookup. This wrapper keeps the
 * contracts http-server does not provide:
 *   - the single-line boot banner the spawning process parses for the URL;
 *   - port fallback through the shared lib/local-server.js (#2430);
 *   - the shared request-safety primitives (#2468), run as an http-server
 *     `before` middleware so they see every request before http-server does.
 *
 * Directory listing is http-server's own: `/dir` redirects (302) to `/dir/`
 * and entries are relative `./name` hrefs, so the trailing slash is restored
 * before any link is followed. This replaces the hand-rolled absolute-href
 * listing of #2590.
 *
 * --no-listing (#3533) turns the listing off for a host that renders its own
 * index: a folder's index.html is still served, but a folder without one
 * returns 403 (empty body) instead of "Index of /". The default is unchanged,
 * and the boot banner is the same with the flag on.
 *
 * CLI:
 *   node mockups-server.js --root <dir> [--port <N>] [--no-listing]
 *
 * Programmatic:
 *   const { startServer, findAvailablePort, formatBanner } = require('./mockups-server');
 *   const { server, port } = await startServer({ root, port, listing });
 *   // listing defaults to true; listing: false is the same as --no-listing
 *
 * Port-in-use behavior (from #2377): if the requested port is occupied, falls
 * back to an OS-assigned free port (lib's fallbackToZero option) and reports
 * the actual port used.
 *
 * Rubrical Works (c) 2026
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const httpServer = require('http-server');
const lib = require('./lib/local-server.js');
// Shared request-safety primitives (#2468) — one implementation for every
// local server; local-server-call-sites.test.js fails on a private copy.
const { resolveSafe, resolveSafeReal, openVerified, decodePathname, isLoopbackHost } = lib;

// http-server's own MIME table and charset sniffer, so a served file gets the
// Content-Type http-server gave it. Both are dependencies of the declared
// http-server, not of this framework: they are resolved from http-server's
// own location, which finds them whether npm hoisted or nested them, in every
// install that has http-server.
const HTTP_SERVER_DIR = path.dirname(require.resolve('http-server'));
function fromHttpServer(id) {
  return require(require.resolve(id, { paths: [HTTP_SERVER_DIR] }));
}

// The installed version of an http-server dependency, for the load-time
// error; 'unknown version' when its package.json cannot be read (a package
// whose `exports` hides it, say), so the error still names the module.
function versionFromHttpServer(id) {
  try {
    return fromHttpServer(`${id}/package.json`).version || 'unknown version';
  } catch (_e) {
    return 'unknown version';
  }
}

// http-server ^14 pins neither module's API (#4313): mime 1.x has
// lookup(path, fallback), mime 2+ has only getType(path). Check the shape at
// load so a changed API fails startup with the module and version named,
// never as a TypeError inside the before middleware on every request.
function checkHttpServerDeps(mimeModule, sniffer, versions) {
  const versionOf = (id) => (versions && versions[id]) || versionFromHttpServer(id);
  const hasLookup = mimeModule && typeof mimeModule.lookup === 'function';
  const hasGetType = mimeModule && typeof mimeModule.getType === 'function';
  if (!hasLookup && !hasGetType) {
    throw new Error(`mockups-server: http-server's dependency mime ${versionOf('mime')} has neither lookup(path, fallback) nor getType(path)`);
  }
  if (typeof sniffer !== 'function') {
    throw new Error(`mockups-server: http-server's dependency html-encoding-sniffer ${versionOf('html-encoding-sniffer')} export is not a function (expected sniffer(bytes, { defaultEncoding }))`);
  }
}

// The Content-Type for a path by extension, through whichever API the
// installed mime has; application/octet-stream when it knows no type.
function contentTypeFor(mimeModule, filePath) {
  if (typeof mimeModule.lookup === 'function') {
    return mimeModule.lookup(filePath, 'application/octet-stream');
  }
  return mimeModule.getType(filePath) || 'application/octet-stream';
}

const mime = fromHttpServer('mime');
const htmlEncodingSniffer = fromHttpServer('html-encoding-sniffer');
checkHttpServerDeps(mime, htmlEncodingSniffer);

// What http-server sends for `cache: -1`.
const NO_CACHE = 'no-cache, no-store, must-revalidate';

function closeQuietly(fd) {
  try { fs.closeSync(fd); } catch (_e) { /* already closed */ }
}

// http-server's weak ETag (lib/core/etag.js with its default weakEtags).
function etagFor(stat) {
  return `W/"${[stat.ino, stat.size, stat.mtime.toISOString()].join('-')}"`;
}

// http-server's shouldReturn304 with its default weak comparison.
function notModified(req, lastModified, etag) {
  const since = req.headers && req.headers['if-modified-since'];
  const clientEtag = req.headers && req.headers['if-none-match'];
  if (!since && !clientEtag) return false;
  if (since) {
    const date = new Date(Date.parse(since));
    if (date.toString() === 'Invalid Date' || date < new Date(lastModified)) return false;
  }
  if (clientEtag && clientEtag !== etag && clientEtag !== `W/${etag}` && `W/${clientEtag}` !== etag) {
    return false;
  }
  return true;
}

// pipeline destroys the read stream (closing the descriptor) when the client
// goes away mid-response, not only when the file is fully read.
function streamDescriptor(fd, res, range) {
  pipeline(fs.createReadStream(null, { fd, autoClose: true, ...range }), res, () => {});
}

/**
 * Answer with the bytes behind an openVerified descriptor, the way
 * http-server's serve() answered (lib/core/index.js): its MIME lookup by
 * extension, a sniffed charset on a text type, the no-cache Cache-Control of
 * `cache: -1`, a weak ETag and Last-Modified with their 304, and a single
 * byte Range as 206 (416 when unsatisfiable). Never re-opens by path. The
 * descriptor is always closed.
 */
function sendDescriptor(req, res, opened, filePath, statusCode) {
  const { fd, stat } = opened;
  let type = contentTypeFor(mime, filePath);
  let bytes = null;
  if (/^text\/|^application\/(javascript|json)/.test(type)) {
    try {
      bytes = fs.readFileSync(fd);
    } catch (_e) {
      closeQuietly(fd);
      res.statusCode = 500;
      res.end();
      return;
    }
    type += `; charset=${htmlEncodingSniffer(bytes, { defaultEncoding: 'UTF-8' })}`;
  }
  const lastModified = stat.mtime.toUTCString();
  const etag = etagFor(stat);

  const range = req.headers && req.headers.range;
  if (range) {
    const total = Number(stat.size);
    const [first, last] = range.trim().replace(/bytes=/, '').split('-');
    const start = parseInt(first, 10);
    const end = Math.min(total - 1, last ? parseInt(last, 10) : total - 1);
    if (start > end || isNaN(start) || isNaN(end)) {
      closeQuietly(fd);
      res.statusCode = 416;
      res.setHeader('content-type', 'text/plain');
      res.end('Requested range not satisfiable');
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': type,
      'cache-control': NO_CACHE,
      'last-modified': lastModified,
      etag,
    });
    streamDescriptor(fd, res, { start, end });
    return;
  }

  res.setHeader('cache-control', NO_CACHE);
  res.setHeader('last-modified', lastModified);
  res.setHeader('etag', etag);
  if (notModified(req, lastModified, etag)) {
    closeQuietly(fd);
    res.statusCode = 304;
    res.end();
    return;
  }
  res.statusCode = statusCode;
  res.setHeader('content-length', bytes ? bytes.length : String(stat.size));
  res.setHeader('content-type', type);
  if (req.method === 'HEAD' || bytes) {
    closeQuietly(fd);
    res.end(req.method === 'HEAD' ? undefined : bytes);
    return;
  }
  streamDescriptor(fd, res);
}

function refuse(res) {
  res.statusCode = 400;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('400 Bad Request');
}

/**
 * A path that is not there: the root's 404.html with status 404, as
 * http-server answers, but opened through openVerified like any other file;
 * otherwise http-server's plain-text 404.
 */
function sendNotFound(req, res, root, hooks) {
  const page = openVerified(root, path.join(root, '404.html'), hooks);
  if (!page.error && page.stat.isFile()) {
    sendDescriptor(req, res, page, path.join(root, '404.html'), 404);
    return;
  }
  if (!page.error) closeQuietly(page.fd);
  res.statusCode = 404;
  res.setHeader('content-type', 'text/plain');
  res.end('File not found. :(');
}

const realpath = fs.realpathSync.native || fs.realpathSync;

// Every entry a path to `dir` passes through: each component of the lexical
// path from the root down, and each component of its real path from the real
// root down (a link inside the root can lead through other folders).
function componentsOf(root, dir) {
  const out = [];
  const walk = (base, target) => {
    out.push(base);
    let p = base;
    for (const part of path.relative(base, target).split(path.sep).filter(Boolean)) {
      p = path.join(p, part);
      out.push(p);
    }
  };
  walk(root, dir);
  walk(realpath(root), realpath(dir));
  return out;
}

/**
 * The identity of every entry on the way to `dir`, read with lstat so a link
 * is seen as itself: dev, ino and ctime (ns), which no process can set back.
 * Replacing an entry with a link creates a new entry, and removing or renaming
 * an entry, or putting it back, changes its ctime. So a snapshot taken before
 * the listing reads the folder and one taken when it is sent differ whenever
 * any entry on either path was swapped in between, even if the swap was
 * undone. `ids` holds each entry's path, dev and ino, `times` its ctime, so a
 * caller can tell an entry replaced (ids differ) from one only touched (#4314).
 * null when any entry cannot be read.
 */
function chainSnapshot(root, dir) {
  try {
    const stats = componentsOf(root, dir).map((p) => [p, fs.lstatSync(p, { bigint: true })]);
    return {
      ids: stats.map(([p, s]) => `${p}|${s.dev}|${s.ino}`).join('\n'),
      times: stats.map(([, s]) => String(s.ctimeNs)).join('\n'),
    };
  } catch (_e) {
    return null;
  }
}

/**
 * http-server's listing reads a folder by path (fs.stat, fs.readdir), and Node
 * has no readdir on a descriptor, so the listing cannot be served from the
 * folder the guard verified. Instead the guard snapshots every entry on the
 * lexical and real paths to the folder (chainSnapshot) before handing it on.
 * When http-server sends the listing (writeHead or end), the folder is opened
 * again with openVerified and must still be inside the root, be the same
 * object (dev + ino) the guard verified, and every entry on the way must be
 * unchanged since the snapshot; otherwise the listing is replaced by the
 * guard's 400. The window the snapshot pair brackets holds http-server's stat
 * and readdir, so a swap that stays in place and a swap that is undone before
 * the send are both refused (#4254).
 *
 * An ordinary edit on the chain (a file created, removed or renamed in the
 * folder or an ancestor) changes a ctime too, and a ctime alone cannot tell it
 * from a swap undone by renaming the entry back (dev and ino survive a
 * rename). So an entry replaced on the chain (its dev or ino differ, or it
 * cannot be read) is refused at once, as is a folder that no longer reopens
 * inside the root as the held object; when only ctimes differ, the pending
 * listing is dropped before any header is sent and the request is
 * re-dispatched once, from the middleware after the guard, under a fresh
 * snapshot (#4314). A second mismatch, or a retry that cannot be dispatched,
 * is the 400: one retry at most, so a chain that changes on every read is
 * refused, never re-read without bound, and a racer must win twice in a row.
 * Only the retry's listing is ever sent.
 *
 * @param {object} req union's RoutingStream (its `before` chain is re-run)
 * @param {object} res union's ResponseStream
 * @param {string} root Absolute served root
 * @param {string} dir The folder being listed
 * @param {fs.Stats} held The folder's stat from the guard's openVerified
 * @param {Function} guard The guard middleware, located in `req.before`
 * @param {number} [retries=1] Re-dispatches left
 */
function verifyListingOnSend(req, res, root, dir, held, guard, retries = 1) {
  const writeHead = res.writeHead;
  const end = res.end;
  // In a `before` middleware `res` is union's ResponseStream; the headers live
  // on the http.ServerResponse it wraps (`res.response`).
  const raw = res.response || res;
  const headersAtHandOff = raw.getHeaders();
  const before = chainSnapshot(root, dir);
  let verdict = null; // 'send' | 'retry' | 'refuse'
  const check = () => {
    if (verdict === null) {
      const again = openVerified(root, dir);
      const same = !again.error && again.stat.dev === held.dev && again.stat.ino === held.ino;
      if (!again.error) closeQuietly(again.fd);
      const after = same && before !== null ? chainSnapshot(root, dir) : null;
      if (!after || after.ids !== before.ids) verdict = 'refuse';
      else if (after.times === before.times) verdict = 'send';
      else verdict = retries > 0 ? 'retry' : 'refuse';
    }
    return verdict;
  };
  const release = () => {
    res.writeHead = writeHead;
    res.end = end;
  };
  const resetHeaders = (statusCode) => {
    for (const name of raw.getHeaderNames()) raw.removeHeader(name);
    raw.statusCode = statusCode;
    res.statusCode = statusCode;
  };
  const sendRefusal = () => {
    release();
    if (!raw.headersSent) {
      resetHeaders(400);
      raw.setHeader('Content-Type', 'text/plain; charset=utf-8');
    }
    return end.call(res, '400 Bad Request');
  };
  res.writeHead = function guardedWriteHead(...args) {
    // A refusal or a retry decides the status at end, below.
    return check() === 'send' ? writeHead.apply(this, args) : this;
  };
  res.end = function guardedEnd(...args) {
    const v = check();
    if (v === 'send') return end.apply(this, args);
    if (v === 'refuse' || raw.headersSent) return sendRefusal();
    // The folder is the one held; only the chain changed. Drop the pending
    // listing and run it again under a fresh snapshot.
    release();
    resetHeaders(200);
    for (const [name, value] of Object.entries(headersAtHandOff)) raw.setHeader(name, value);
    verifyListingOnSend(req, res, root, dir, held, guard, retries - 1);
    redispatch(req, res, guard, sendRefusal);
    return this;
  };
}

/**
 * Run union's `before` chain again from the middleware after `guard`, as
 * union's own dispatch does (a three-argument middleware gets a callback, the
 * others emit 'next'). The first pass's leftover 'next' listener is removed so
 * it cannot dispatch past the end. `onFail` answers when the chain cannot be
 * found, a middleware passes an error, or the chain runs out unanswered.
 */
function redispatch(req, res, guard, onFail) {
  const chain = req && Array.isArray(req.before) ? req.before : [];
  const start = chain.indexOf(guard);
  if (start === -1) { onFail(); return; }
  res.removeAllListeners('next');
  (function dispatch(i) {
    if (++i >= chain.length) { onFail(); return; }
    res.once('next', () => dispatch(i));
    if (chain[i].length === 3) {
      chain[i](req, res, (err) => { if (err) onFail(); else res.emit('next'); });
    } else {
      chain[i](req, res);
    }
  })(start);
}

/**
 * http-server `before` middleware: refuse what the shared primitives refuse,
 * then serve every file's bytes itself, from a descriptor openVerified has
 * proved is inside the root (#4254).
 *
 * - Non-loopback Host → 403. DNS-rebinding defense: a page resolving to
 *   127.0.0.1 would otherwise be same-origin and read the served tree.
 * - Malformed percent-encoding (decodePathname returns null) → 400. An
 *   unguarded decode in a request handler throws URIError and kills the
 *   process; http-server is never handed a path it would have to decode.
 * - A path resolveSafe rejects (traversal above the root, encoded traversal)
 *   → 400, so http-server's own containment is never the only defense.
 * - A path whose real location is outside the root (a link leaving it) → 400,
 *   the same answer a traversal gets (#4079).
 *
 * Then open-then-verify (#4098's contract, which replaced check-then-act
 * here): the checks above are judged on the path, and a process writing inside
 * the root could swap an entry for an escaping link after them. So a GET or
 * HEAD is never handed to http-server to open a file by path. The guard opens
 * the path once with openVerified, which proves the descriptor's object is
 * inside the root, and answers from that descriptor:
 * - a file → its bytes; a directory without its trailing slash → 302 to the
 *   slashed form; a directory → its index.html, opened the same way;
 * - an open or index.html that resolves outside → 400, as above;
 * - a missing extensionless path → retried with `.html`, as http-server's
 *   defaultExt did, through openVerified too;
 * - a missing path → 404, answered here: a hand-off would let http-server
 *   open a link created at that path after the check.
 * The answer keeps http-server's headers, ETag/Last-Modified 304s and byte
 * Ranges (sendDescriptor).
 * - a directory with no index.html → handed on (res.emit('next')) for
 *   http-server's listing, or 403 with --no-listing. The listing reads the
 *   folder by path, so verifyListingOnSend re-verifies the folder when the
 *   listing is sent and replaces it with 400 when it was swapped (#4254),
 *   re-running it once when the chain was only edited (#4314). It
 *   only ever carries names, sizes and dates, never file contents, and
 *   following any listed link is a new request through this guard.
 *   startServer turns http-server's autoIndex off (the string 'false') so the
 *   listing path never opens an index.html by path either.
 * - any other method → handed on; http-server answers 405 without opening
 *   anything.
 *
 * @param {string} root Absolute served root
 * @param {object} [opts]
 * @param {boolean} [opts.listing=true] false answers a folder with no
 *   index.html 403 instead of handing it on for a listing
 * @param {Function} [opts._afterOpen] Test hook passed to openVerified
 */
function requestGuard(root, opts = {}) {
  const listing = opts.listing !== false;
  const hooks = { _afterOpen: opts._afterOpen };
  return function guard(req, res) {
    if (!isLoopbackHost(req.headers && req.headers.host)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('403 Forbidden: non-loopback Host');
      return;
    }
    const rawUrl = req.url || '/';
    if (decodePathname(rawUrl) === null) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('400 Bad Request: malformed percent-encoding');
      return;
    }
    // The root itself is a directory request, not a file; resolveSafe maps it
    // to /index.html, which is inside the root by construction.
    // Lexical containment first, then the real path (#4079): a path whose real
    // location — through a symlink or junction — is outside the root is
    // refused too, so a static escaping link gets the traversal's answer.
    if (!resolveSafe(root, rawUrl) || !resolveSafeReal(root, rawUrl)) {
      refuse(res);
      return;
    }
    if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
      res.emit('next'); // http-server's 405; nothing is opened
      return;
    }

    // The same resolution resolveSafe just accepted, without its '/' →
    // '/index.html' mapping: here the root is the directory it is.
    const pathname = decodePathname(rawUrl);
    const target = path.resolve(root, '.' + pathname);
    const opened = openVerified(root, target, hooks);
    if (opened.error === 'outside') { refuse(res); return; }
    if (opened.error && !path.extname(pathname) && !pathname.endsWith('/')) {
      // http-server's defaultExt retry: `/page` is served as `/page.html`,
      // opened and verified like any other file.
      const withExt = openVerified(root, target + '.html', hooks);
      if (withExt.error === 'outside') { refuse(res); return; }
      if (!withExt.error && withExt.stat.isFile()) {
        sendDescriptor(req, res, withExt, target + '.html', 200);
        return;
      }
      if (!withExt.error) closeQuietly(withExt.fd);
    }
    if (opened.error) { sendNotFound(req, res, root, hooks); return; }

    if (opened.stat.isFile() && !pathname.endsWith('/')) {
      sendDescriptor(req, res, opened, target, 200);
      return;
    }
    closeQuietly(opened.fd);
    if (!opened.stat.isDirectory()) { sendNotFound(req, res, root, hooks); return; }

    if (!pathname.endsWith('/')) {
      // http-server's redirect, so the listing's relative hrefs resolve.
      const raw = rawUrl.split('#')[0];
      const q = raw.indexOf('?');
      res.statusCode = 302;
      res.setHeader('location', q === -1 ? `${raw}/` : `${raw.slice(0, q)}/${raw.slice(q)}`);
      res.end();
      return;
    }

    const indexPath = path.join(target, 'index.html');
    const index = openVerified(root, indexPath, hooks);
    if (index.error === 'outside') { refuse(res); return; }
    if (!index.error && index.stat.isFile()) {
      sendDescriptor(req, res, index, indexPath, 200);
      return;
    }
    if (!index.error) closeQuietly(index.fd);
    if (listing) {
      verifyListingOnSend(req, res, root, target, opened.stat, guard);
      res.emit('next'); // http-server's listing (autoIndex off: no open by path)
      return;
    }
    res.statusCode = 403;
    res.end();
  };
}

// Try the preferred port only, then fall back to OS-assigned.
async function findAvailablePort(preferred) {
  return lib.findAvailablePort(preferred, { range: 1, fallbackToZero: true });
}

/**
 * The http-server options startServer serves with. Exported so the #4254 race
 * tests build their server from exactly these, plus a test-only middleware.
 *
 * @param {string} absRoot Absolute served root
 * @param {object} [opts]
 * @param {boolean} [opts.listing=true]
 * @param {Function} [opts._afterOpen] Test hook passed through to requestGuard
 */
function serverOptions(absRoot, { listing = true, _afterOpen } = {}) {
  return {
    root: absRoot,
    cache: -1, // mockups are edited and reloaded; never serve a stale copy
    // http-server 14 reads `options.showDir !== 'false'` and
    // `options.autoIndex !== 'false'`: a boolean false is ignored, so each off
    // value must be the string 'false'.
    // With listing off the guard answers a folder itself and never reaches it.
    showDir: listing === false ? 'false' : true,
    // The guard serves a folder's index.html from a verified descriptor
    // (#4254); off here, http-server's listing never opens one by path.
    autoIndex: 'false',
    before: [requestGuard(absRoot, { listing, _afterOpen })],
  };
}

async function startServer({ root, port, listing = true }) {
  if (!root) throw new Error('startServer: root is required');
  const absRoot = path.resolve(root);
  const requested = typeof port === 'number' ? port : 3000;
  const chosen = requested === 0 ? 0 : await findAvailablePort(requested);
  const instance = httpServer.createServer(serverOptions(absRoot, { listing }));
  const listened = await lib.tryListen(instance.server, chosen);
  return { server: instance.server, port: listened };
}

function formatBanner(root, port) {
  return `Serving ${root} at http://localhost:${port}/`;
}

// Unrecognized flags are ignored, so a host passing a newer flag to an older
// helper keeps working.
function parseArgs(argv) {
  const out = { root: null, port: 3000, listing: true };
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--root') && i + 1 < argv.length) out.root = argv[++i];
    else if ((argv[i] === '--port' || argv[i] === '-p') && i + 1 < argv.length) out.port = Number(argv[++i]);
    else if (argv[i] === '--no-listing') out.listing = false;
  }
  return out;
}

async function main(argv) {
  const { root, port, listing } = parseArgs(argv);
  if (!root) {
    process.stderr.write('usage: mockups-server.js --root <dir> [--port <N>] [--no-listing]\n');
    process.exit(2);
  }
  const absRoot = path.resolve(root);
  if (!fs.existsSync(absRoot)) {
    process.stderr.write(`error: root not found: ${absRoot}\n`);
    process.exit(1);
  }
  const { port: actualPort } = await startServer({ root: absRoot, port, listing });
  process.stdout.write(formatBanner(absRoot, actualPort) + '\n');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`mockups-server error: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  startServer,
  findAvailablePort,
  formatBanner,
  requestGuard,
  serverOptions,
  resolveSafe,
  parseArgs,
  contentTypeFor,
  checkHttpServerDeps,
};
