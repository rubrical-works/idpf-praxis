// Rubrical Works (c) 2026
/**
 * @framework-script 0.127.0
 * github-status.js — Advisory GitHub service-status pre-flight (#4206)
 *
 * /done, /prepare-release, /prepare-beta and /merge-branch push, open PRs,
 * wait on CI and tag. During a GitHub incident those steps can fail partway or
 * yield CI verdicts that cannot be trusted, and a session cannot tell an outage
 * from a real failure. Before the first push each command runs this helper,
 * which reads GitHub's public Statuspage summary (no auth) and reports:
 *
 *   - every component of the command's profile that is not `operational`;
 *   - every active (unresolved) incident, with its latest update.
 *
 * `prompt` is true only when a profile component is not operational; the
 * calling command then asks proceed-or-stop. An open incident with every
 * profile component operational is reported but does not prompt.
 *
 * Advisory, never blocking: an unreachable or unparseable status API is
 * reported (`reachable: false`) with the explicit caveat that no information
 * is not the same as all clear, and the command continues. The CLI always
 * exits 0.
 *
 * Node built-ins only (`https`), per the Runtime Dependency Contract. The
 * transport is injectable so tests never reach the network.
 *
 * The `work` profile (#4207) is advisory-only: it never sets `prompt`, and a
 * degraded report names `gh pmu board` as the way to read true board state.
 *
 * CLI: node github-status.js --profile <base|base-actions|work> [--timeout <ms>]
 *   → JSON { ok, profile, reachable, prompt, degraded, missing, incidents,
 *            error, report }
 */

'use strict';

const https = require('https');

const SUMMARY_URL = 'https://www.githubstatus.com/api/v2/summary.json';
const DEFAULT_TIMEOUT_MS = 8000;
const NO_INFO_CAVEAT = 'No information is not the same as all clear.';

const BASE = Object.freeze(['Git Operations', 'API Requests', 'Issues', 'Pull Requests']);

/** Named component profiles; each command names one, never a list of its own. */
const PROFILES = Object.freeze({
  base: BASE,
  'base-actions': Object.freeze([...BASE, 'Actions']),
  // /work (#4207): the components that carry board moves and their display.
  work: Object.freeze(['Webhooks', 'Issues', 'API Requests']),
});

/**
 * Advisory-only profiles: a degraded component is reported but never sets
 * `prompt`, so the calling command continues without asking (#4207).
 */
const ADVISORY_ONLY = new Set(['work']);

/** A workaround line added to a degraded report, per profile. */
const PROFILE_HINTS = Object.freeze({
  work: 'Board view may lag: `gh pmu board` (e.g. `gh pmu board --status in_progress`) reads true board state through the API.',
});

const ACTIVE_INCIDENT = new Set(['investigating', 'identified', 'monitoring']);

function humanStatus(status) {
  return String(status || 'unknown').replace(/_/g, ' ');
}

function latestUpdate(incident) {
  const updates = Array.isArray(incident.incident_updates) ? incident.incident_updates : [];
  let latest = null;
  for (const u of updates) {
    if (!latest || String(u.created_at) > String(latest.created_at)) latest = u;
  }
  return latest ? { status: latest.status, body: latest.body, createdAt: latest.created_at } : null;
}

/**
 * Pure: the profile's view of a Statuspage summary.
 * @param {object} summary parsed summary.json
 * @param {string[]} components profile component names, in profile order
 */
function evaluateSummary(summary, components) {
  const byName = new Map((summary.components || []).map((c) => [c.name, c]));
  const degraded = [];
  const missing = [];
  for (const name of components) {
    const c = byName.get(name);
    if (!c) missing.push(name);
    else if (c.status !== 'operational') degraded.push({ name, status: c.status });
  }
  const incidents = (summary.incidents || [])
    .filter((i) => !i.resolved_at && ACTIVE_INCIDENT.has(i.status))
    .map((i) => ({
      name: i.name,
      status: i.status,
      impact: i.impact,
      components: (i.components || []).map((c) => c.name),
      latestUpdate: latestUpdate(i),
    }));
  return { reachable: true, degraded, missing, incidents, prompt: degraded.length > 0 };
}

/** Human-readable report for the calling command to print verbatim. */
function formatReport(result, profile) {
  if (!result.reachable) {
    return `GitHub status: unreachable (${result.error}) — continuing. ${NO_INFO_CAVEAT}`;
  }
  const lines = [];
  if (result.degraded.length === 0) {
    lines.push(`GitHub status (${profile}): all operational.`);
  } else {
    lines.push(`GitHub status (${profile}): ${result.degraded.length} component(s) not operational:`);
    for (const d of result.degraded) lines.push(`  - ${d.name}: ${humanStatus(d.status)}`);
  }
  if (result.missing.length) {
    lines.push(`  Not in the status summary (status unknown): ${result.missing.join(', ')}`);
  }
  if (result.degraded.length && PROFILE_HINTS[profile]) lines.push(PROFILE_HINTS[profile]);
  for (const i of result.incidents) {
    lines.push(`Active incident: ${i.name} (${humanStatus(i.status)}${i.impact ? `, impact ${i.impact}` : ''})`);
    if (i.latestUpdate) {
      lines.push(`  Latest update ${i.latestUpdate.createdAt}: ${i.latestUpdate.body}`);
    }
  }
  return lines.join('\n');
}

/**
 * One overall deadline bounds the whole fetch — DNS, connect and a body that
 * trickles in — which a socket idle timeout does not. Errors on the request
 * and on the response stream both reject, so a reset or a destroy mid-body
 * never surfaces as an uncaught exception and the CLI keeps its exit-0 contract.
 */
function httpsTransport(timeoutMs) {
  return (url) =>
    new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const fail = (err) => finish(reject, err);
      const req = https.get(url, { headers: { Accept: 'application/json' } }, (res) => {
        res.on('error', fail);
        if (res.statusCode !== 200) {
          res.resume();
          fail(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => finish(resolve, body));
      });
      req.on('error', fail);
      timer = setTimeout(() => {
        const err = new Error(`timed out after ${timeoutMs}ms`);
        req.destroy(err);
        fail(err);
      }, timeoutMs);
    });
}

/**
 * Fetch and evaluate. Never rejects for a network or parse failure — that is
 * `reachable: false`. Rejects only for an unknown profile (a caller bug).
 */
async function checkStatus({ profile, transport, transportFactory = httpsTransport, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const components = PROFILES[profile];
  if (!components) {
    throw new Error(`Unknown profile "${profile}" — expected one of: ${Object.keys(PROFILES).join(', ')}`);
  }
  const fetchBody = transport || transportFactory(timeoutMs);
  let result;
  try {
    const summary = JSON.parse(await fetchBody(SUMMARY_URL));
    result = evaluateSummary(summary, components);
    if (ADVISORY_ONLY.has(profile)) result.prompt = false;
  } catch (err) {
    result = {
      reachable: false,
      degraded: [],
      missing: [],
      incidents: [],
      prompt: false,
      error: err && err.message ? err.message : String(err),
    };
  }
  return { ok: true, profile, ...result, error: result.error || null, report: formatReport(result, profile) };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--timeout') out.timeoutMs = Number(argv[++i]);
  }
  return out;
}

/**
 * CLI entry. `deps` lets tests supply the transport (or a factory taking the
 * resolved timeout) and the writer; the CLI itself never exits non-zero.
 */
async function main(argv = process.argv.slice(2), deps = {}) {
  const write = deps.write || ((s) => process.stdout.write(s));
  const args = parseArgs(argv);
  try {
    const result = await checkStatus({
      profile: args.profile,
      transport: deps.transport,
      transportFactory: deps.transportFactory,
      timeoutMs: Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_TIMEOUT_MS,
    });
    write(JSON.stringify(result, null, 2) + '\n');
  } catch (err) {
    write(JSON.stringify({ ok: false, error: err.message }) + '\n');
  }
}

if (require.main === module) main();

module.exports = {
  PROFILES,
  SUMMARY_URL,
  DEFAULT_TIMEOUT_MS,
  evaluateSummary,
  checkStatus,
  formatReport,
  httpsTransport,
  parseArgs,
  main,
};
