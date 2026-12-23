// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 *
 * Shared machine probe: CPU cores and free memory (#4523).
 *
 * `probeMachine` is the one shared probe for both machine-sized limits: the
 * /work agent count and the #4251 test-worker limit. Each limit reads this
 * export unchanged, so the two never disagree about the machine they run on.
 *
 * Every reader is injectable, so a caller's tests never depend on the host.
 *
 * Runtime dependency contract: Node built-ins only (`os`).
 */

const os = require('os');

/**
 * Call a reader, turning a throw into a described failure.
 * @param {string} label the reader's name in a failure reason
 * @param {Function} reader
 * @returns {{value: *} | {error: string}}
 */
function callReader(label, reader) {
  try {
    return { value: reader() };
  } catch (err) {
    return { error: `${label} threw: ${err && err.message ? err.message : String(err)}` };
  }
}

/**
 * CPU cores from `availableParallelism()`, else `cpus().length`.
 * @returns {{value: number} | {error: string}}
 */
function readCpuCores(availableParallelism, cpus) {
  const failures = [];
  if (typeof availableParallelism === 'function') {
    const read = callReader('availableParallelism()', availableParallelism);
    if ('error' in read) failures.push(read.error);
    else if (Number.isInteger(read.value) && read.value > 0) return { value: read.value };
    else failures.push(`availableParallelism() returned ${String(read.value)}`);
  } else {
    failures.push('availableParallelism() is unavailable');
  }
  const read = typeof cpus === 'function'
    ? callReader('cpus()', cpus)
    : { error: 'cpus() is unavailable' };
  if ('error' in read) failures.push(read.error);
  else if (Array.isArray(read.value) && read.value.length > 0) return { value: read.value.length };
  else if (Array.isArray(read.value)) failures.push('cpus() returned no entries');
  else failures.push(`cpus() returned ${typeof read.value}, not an array`);
  return { error: `CPU cores unreadable: ${failures.join('; ')}` };
}

/**
 * Free memory in bytes from `freemem()`.
 * @returns {{value: number} | {error: string}}
 */
function readFreeMem(freemem) {
  const read = typeof freemem === 'function'
    ? callReader('freemem()', freemem)
    : { error: 'freemem() is unavailable' };
  if ('error' in read) return { error: `Free memory unreadable: ${read.error}` };
  if (typeof read.value === 'number' && Number.isFinite(read.value) && read.value > 0) {
    return { value: read.value };
  }
  return { error: `Free memory unreadable: freemem() returned ${String(read.value)}` };
}

/**
 * Read CPU cores and free memory.
 *
 * CPU cores come from `availableParallelism()` when it exists and returns a
 * positive integer, else `cpus().length`; free memory from `freemem()`. A
 * reader that throws, returns a non-number or returns a value <= 0 fails its
 * quantity: the result is then `{ ok: false, reason }`, the reason naming CPU,
 * memory or both — never a guessed number.
 *
 * @param {object} [readers]
 * @param {(() => number)|null} [readers.availableParallelism] defaults to
 *   `os.availableParallelism` (absent before Node 18.14)
 * @param {() => Array} [readers.cpus] defaults to `os.cpus`
 * @param {() => number} [readers.freemem] defaults to `os.freemem`
 * @returns {{ok: true, cpuCores: number, freeMemBytes: number} |
 *           {ok: false, reason: string}}
 */
function probeMachine({
  availableParallelism = os.availableParallelism,
  cpus = os.cpus,
  freemem = os.freemem,
} = {}) {
  const cpu = readCpuCores(availableParallelism, cpus);
  const mem = readFreeMem(freemem);
  const errors = [cpu.error, mem.error].filter(Boolean);
  if (errors.length > 0) return { ok: false, reason: errors.join('; ') };
  return { ok: true, cpuCores: cpu.value, freeMemBytes: mem.value };
}

module.exports = { probeMachine };
