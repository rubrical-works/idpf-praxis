// Rubrical Works (c) 2026
/**
 * @framework-script 0.129.0
 * @description Issue-history retrieval for the prior-art sweep: every term over every repository in one gh api graphql request (plus at most one narrowing follow-up when a term is over the cap), matched locally against title and stripped body. Exports searchIssueHistory(), buildRequest(), matchIssue() and main().
 * @checksum sha256:placeholder
 *
 * issue-history-search.js
 *
 * Issue-history retrieval for the prior-art sweep (#3631). Replaces the
 * on-disk cache of #3607: there is nothing to invalidate, because nothing is
 * kept. One sweep is ONE `gh api graphql` request, whatever its term or
 * repository count, plus at most one narrowing follow-up when a term is over
 * the cap (#4006, below):
 *
 *   - **One aliased search per term.** `tN: search(type: ISSUE, first: 100,
 *     query: "\"<term>\" repo:<a> repo:<b> is:issue")` returning `issueCount`
 *     and the first page (100 results, GitHub's `first` limit). The term is one
 *     quoted phrase, so an `OR` inside it is never a search operator (#3084).
 *     When the qualifier list would push a search query past GitHub's
 *     MAX_SEARCH_QUERY characters, the repositories are split across aliases
 *     (`tN_0`, `tN_1`, ...) in the SAME request.
 *   - **Reachability probed in the same request.** Search silently ignores a
 *     `repo:` qualifier for a repository that does not exist or cannot be
 *     read, so each repository is also probed with `rN: repository(...)`; a
 *     null probe makes that repository a skipped surface with GitHub's reason,
 *     never a surface with zero hits.
 *   - **Matched locally.** GitHub search tokenizes and also matches comments,
 *     so every result is re-filtered: a hit only when the term occurs,
 *     case-insensitively and as an exact substring, in the title or in
 *     `stripExcludedSections(body)` (prior-art-marker.js, #2874).
 *   - **Never a silent zero.** A term whose `issueCount` exceeds the results
 *     read is reported as counted, not fully read, naming both numbers; a term
 *     whose search errored is `failed` with its reason; a request that fails
 *     outright skips every repository.
 *   - **Over-cap terms narrowed (#4006).** When any term is over the cap, ONE
 *     follow-up request per sweep (never per term) ANDs each over-cap term
 *     with the sweep's other term of the smallest positive count (never a
 *     case or whitespace variant of itself), and reports that narrowed count
 *     as `narrowed` beside the original. No over-cap term → no follow-up.
 *     Both requests share one time budget, SWEEP_BUDGET_MS (#4020): the
 *     follow-up gets only what the first left, and is not sent — each
 *     over-cap term's `narrowed` `failed`, naming the budget — when too
 *     little remains. The results read are GitHub's best-match order, not
 *     newest or oldest; hits are then re-sorted locally by issue number.
 *
 * The request travels by file (`gh api graphql --input <file>`), never inline,
 * and the file is removed afterwards. GitHub's `rateLimit` is returned with the
 * result: the latest reading, its `cost` summed over the sweep's requests. Node built-ins and sibling framework modules only
 * (runtime dependency contract, #2418).
 *
 * CLI:
 *   node issue-history-search.js --term <t> [--term <t> ...] [--repo <owner/name> ...] [--root <dir>]
 * No --repo → this repository, from .gh-pmu.json `repositories[0]`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// #4090: a mutating gh inside an idpf-implementer run is refused before it spawns.
const { guardGhArgs } = require('./gh.js');
const { stripExcludedSections } = require('./prior-art-marker.js');

/** Results read per search: GitHub's `first` limit. */
const FIRST = 100;
/** GitHub's maximum length of one search query string. */
const MAX_SEARCH_QUERY = 256;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/**
 * Bound on each `gh api graphql` call, of which a sweep makes up to two: the
 * request and at most one narrowing follow-up (#2469 spawn timeout contract).
 */
const GH_TIMEOUT_MS = 120000;
/**
 * Bound on the whole sweep: the first request plus the narrowing follow-up
 * together (#4020). The helper runs as a CLI from an agent's shell tool, whose
 * default command budget is 120 s, so the sweep must return inside it: the
 * first request gets min(GH_TIMEOUT_MS, budget), the follow-up only what is
 * left of the budget, and none when less than MIN_FOLLOW_UP_MS remains.
 */
const SWEEP_BUDGET_MS = 105000;
/** Below this much remaining budget the follow-up is not sent (#4020). */
const MIN_FOLLOW_UP_MS = 5000;

const errMessage = (e) => (e && e.message ? e.message : String(e));

/** Milliseconds from a monotonic clock: a wall-clock adjustment never moves it (#4020). */
const monotonicNow = () => Number(process.hrtime.bigint() / 1000000n);

/** Run gh; `opts.timeout` bounds this call, never above GH_TIMEOUT_MS. An injected `run(args, opts)` may ignore opts. */
function defaultRun(args, opts = {}) {
  const requested = Number.isFinite(opts.timeout) && opts.timeout > 0 ? opts.timeout : GH_TIMEOUT_MS;
  // The request travels as `--input <file>`: gh.js reads the file and
  // classifies the body's query, so a read-only search passes (#4260).
  guardGhArgs(args, { spawnFns: [execFileSync], source: 'issue-history-search.js' });
  return execFileSync('gh', args, {
    encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: Math.min(requested, GH_TIMEOUT_MS), stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * A term as GitHub searches it: double quotes (which cannot be escaped inside
 * a phrase) become spaces and whitespace runs collapse to one space (#3690).
 * The query and the local re-filter both use this form, so a term GitHub
 * matched is never rejected locally for a quote or a doubled space.
 */
function normalizeTerm(term) {
  return String(term || '').replace(/"/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Does `term` occur in the title or the excluded-sections-stripped body?
 * Both sides are compared in normalized form, case-insensitively.
 */
function matchIssue(issue, term) {
  const t = normalizeTerm(term).toLowerCase();
  if (!t) return false;
  if (normalizeTerm(issue.title).toLowerCase().includes(t)) return true;
  return normalizeTerm(stripExcludedSections(String(issue.body || ''))).toLowerCase().includes(t);
}

/** A term as one search phrase: its normalized form, quoted. */
function phrase(term) {
  return `"${normalizeTerm(term)}"`;
}

/** Split repositories into groups whose qualifiers fit beside `head` in one search query. */
function groupRepos(head, repos) {
  const groups = [];
  let current = [];
  const len = (g) => `${head} ${g.map((r) => `repo:${r}`).join(' ')} is:issue`.length;
  for (const repo of repos) {
    if (current.length && len([...current, repo]) > MAX_SEARCH_QUERY) {
      groups.push(current);
      current = [];
    }
    current.push(repo);
  }
  if (current.length) groups.push(current);
  return groups;
}

/**
 * The single GraphQL request for a sweep: `{ query, searches, probes }`.
 * `searches` maps each alias to its term and repositories; `probes` maps each
 * probe alias to its repository.
 */
function buildRequest({ repos, terms }) {
  const searches = [];
  terms.forEach((term, i) => {
    const head = phrase(term);
    const groups = groupRepos(head, repos);
    groups.forEach((group, g) => {
      const alias = groups.length === 1 ? `t${i}` : `t${i}_${g}`;
      const q = `${head} ${group.map((r) => `repo:${r}`).join(' ')} is:issue`;
      searches.push({ alias, term, repos: group, q });
    });
  });
  const probes = repos.map((repo, i) => ({ alias: `r${i}`, repo }));
  const fields = 'issueCount nodes { ... on Issue { number title state body repository { nameWithOwner } } }';
  const parts = ['rateLimit { cost remaining limit resetAt }'];
  for (const s of searches) parts.push(`${s.alias}: search(type: ISSUE, first: ${FIRST}, query: ${JSON.stringify(s.q)}) { ${fields} }`);
  for (const p of probes) {
    const [owner, name] = p.repo.split('/');
    parts.push(`${p.alias}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { nameWithOwner }`);
  }
  return { query: `query { ${parts.join(' ')} }`, searches, probes };
}

/**
 * The one follow-up request narrowing every over-cap term (#4006):
 * `{ query, searches }`. Each pair `{ term, with }` becomes one search of the
 * two quoted phrases side by side, aliased `nN` (`nN_g` when the
 * repositories are split, as in buildRequest).
 *
 * That GitHub ANDs the two phrases is recorded, not assumed (#4018):
 * tests/fixtures/issue-history-search/narrow-two-phrase.json holds real
 * `gh api graphql` output in which the two-phrase count is below both
 * single-phrase counts, which an OR cannot produce. It is also checked on
 * every sweep: narrowOverCap reports a narrowed count above either phrase's
 * own count as `failed`, never `ok`, so a changed search grammar surfaces
 * instead of passing an OR off as a narrowing.
 */
function buildNarrowRequest({ repos, pairs }) {
  const searches = [];
  pairs.forEach(({ term, with: partner }, i) => {
    const head = `${phrase(term)} ${phrase(partner)}`;
    const groups = groupRepos(head, repos);
    groups.forEach((group, g) => {
      const alias = groups.length === 1 ? `n${i}` : `n${i}_${g}`;
      searches.push({ alias, term, repos: group, q: `${head} ${group.map((r) => `repo:${r}`).join(' ')} is:issue` });
    });
  });
  const parts = ['rateLimit { cost remaining limit resetAt }'];
  for (const s of searches) parts.push(`${s.alias}: search(type: ISSUE, first: ${FIRST}, query: ${JSON.stringify(s.q)}) { issueCount nodes { ... on Issue { number } } }`);
  return { query: `query { ${parts.join(' ')} }`, searches };
}

/**
 * A response's GraphQL errors: `{ byAlias, unnamed }` — each error naming an
 * alias keyed by it, and the messages of those naming none (top-level errors).
 */
function errorsOf(response) {
  const byAlias = new Map();
  const unnamed = [];
  for (const err of (response && response.errors) || []) {
    const alias = Array.isArray(err.path) ? err.path[0] : null;
    if (alias) byAlias.set(alias, err.message || String(err.type || 'error'));
    else unnamed.push(err.message || JSON.stringify(err));
  }
  return { byAlias, unnamed };
}

/** The sweep's rate limit across its requests: the latest reading, with the costs summed. */
function combineRateLimit(first, followUp) {
  if (!followUp) return first || null;
  if (!first) return followUp;
  return { ...followUp, cost: (Number(first.cost) || 0) + (Number(followUp.cost) || 0) };
}

/** A term as a search compares it: normalized and case-folded, so variants of one phrase are one search. */
const searchKey = (term) => normalizeTerm(term).toLowerCase();

/**
 * Narrow every over-cap report in place with ONE follow-up request (#4006).
 * Each over-cap term is paired with the sweep's other successful term of the
 * smallest positive issueCount (the tightest AND) — never a case or
 * whitespace variant of itself, which searches the same phrase; a term with no
 * such partner is `unavailable` and sends nothing. Alias-less errors of the
 * follow-up are pushed to `warnings` and named in each failed pair's reason.
 * `remainingMs` is what is left of the sweep's time budget (#4020): the
 * follow-up is bounded by it, and skipped — each pair `failed` — when less
 * than MIN_FOLLOW_UP_MS remains.
 * Returns `{ requests (0 or 1), rateLimit }`.
 */
function narrowOverCap(reports, repos, run, warnings, remainingMs = SWEEP_BUDGET_MS) {
  const pairs = [];
  for (const report of reports.filter((r) => r.status === 'ok' && r.overCap)) {
    const key = searchKey(report.term);
    const partners = reports
      .filter((r) => searchKey(r.term) !== key && r.status === 'ok' && r.issueCount > 0)
      .sort((a, b) => a.issueCount - b.issueCount);
    if (partners.length) pairs.push({ term: report.term, with: partners[0].term, report, partner: partners[0] });
    else report.narrowed = { status: 'unavailable', reason: 'no other term in this sweep with results to combine with' };
  }
  if (!pairs.length) return { requests: 0, rateLimit: null };
  if (!(remainingMs >= MIN_FOLLOW_UP_MS)) {
    const left = Math.max(0, Math.round(remainingMs));
    for (const p of pairs) p.report.narrowed = { status: 'failed', with: p.with, reason: `sweep time budget exhausted: ${left} ms of ${SWEEP_BUDGET_MS} ms left, follow-up not sent` };
    return { requests: 0, rateLimit: null };
  }
  const request = buildNarrowRequest({ repos, pairs });
  let response;
  try {
    response = sendRequest(request.query, run, Math.min(GH_TIMEOUT_MS, remainingMs));
  } catch (e) {
    for (const p of pairs) p.report.narrowed = { status: 'failed', with: p.with, reason: `request failed: ${errMessage(e)}` };
    return { requests: 1, rateLimit: null };
  }
  const data = (response && response.data) || {};
  const { byAlias: errorsByAlias, unnamed } = errorsOf(response);
  for (const message of unnamed) warnings.push(`narrowing follow-up: ${message}`);
  const fallback = unnamed.length ? `search not returned: ${unnamed.join('; ')}` : 'search not returned';
  for (const p of pairs) {
    const own = request.searches.filter((s) => s.term === p.term);
    const failed = own.filter((s) => !data[s.alias]);
    if (failed.length) {
      p.report.narrowed = { status: 'failed', with: p.with, reason: failed.map((s) => errorsByAlias.get(s.alias) || fallback).join('; ') };
      continue;
    }
    let issueCount = 0;
    let read = 0;
    for (const s of own) {
      issueCount += Number(data[s.alias].issueCount) || 0;
      read += Array.isArray(data[s.alias].nodes) ? data[s.alias].nodes.length : 0;
    }
    // An AND of two phrases never counts more than either phrase alone (#4018).
    const bound = Math.min(p.report.issueCount, p.partner.issueCount);
    if (issueCount > bound) {
      p.report.narrowed = { status: 'failed', with: p.with, reason: `not narrowed: the two-phrase search counted ${issueCount} issues, more than ${JSON.stringify(p.term)} (${p.report.issueCount}) or ${JSON.stringify(p.with)} (${p.partner.issueCount}) alone, so GitHub did not AND the phrases` };
      continue;
    }
    p.report.narrowed = { status: 'ok', with: p.with, issueCount, read, overCap: issueCount > read };
  }
  return { requests: 1, rateLimit: data.rateLimit || null };
}

/**
 * Send one request by file and parse the response. gh exits 1 on a response
 * carrying `errors` even when it also carries data, so a partial result is
 * recovered from the failed call's stdout rather than lost.
 */
function sendRequest(query, run, timeout) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-history-search-'));
  const file = path.join(dir, 'request.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ query }));
    let raw;
    try {
      raw = run(['api', 'graphql', '--input', file], { timeout });
    } catch (e) {
      raw = e && typeof e.stdout === 'string' ? e.stdout : '';
      if (!raw.trim().startsWith('{')) throw e;
    }
    return JSON.parse(raw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Search issue history for every term over every repository in one request,
 * plus at most one narrowing follow-up when a term is over the cap (#4006).
 * Returns `{ ok, requests, rateLimit, terms, surfaces, warnings }`; with a
 * follow-up, `rateLimit` is its latest reading and `cost` sums both requests.
 */
function searchIssueHistory({ repos: requestedRepos = [], terms: requested = [], run = defaultRun, now = monotonicNow } = {}) {
  // A batch pools its members' terms, so the same term can arrive twice.
  const allTerms = [...new Set(requested)];
  // A term that normalizes to '' (quote-only, whitespace-only) would search
  // the empty phrase: it is failed here and never sent (#3701).
  const terms = allTerms.filter((term) => normalizeTerm(term));
  const emptyTermReport = (term) => ({ term, status: 'failed', reason: 'term is empty once quotes and whitespace are normalized; not searched' });
  // Repository names are case-insensitive: a repeat (or a case variant) would
  // probe twice and leave the first surface reporting zero hits (#3672).
  const seenRepos = new Set();
  const allRepos = requestedRepos.filter((repo) => {
    const key = String(repo).toLowerCase();
    if (seenRepos.has(key)) return false;
    seenRepos.add(key);
    return true;
  });
  // A library caller is validated here, not only by main(): a name that is not
  // owner/name would make the request invalid GraphQL and fail every surface (#3701).
  const isValidRepo = (repo) => typeof repo === 'string' && REPO_PATTERN.test(repo);
  const repos = allRepos.filter(isValidRepo);
  const invalidSurface = (repo) => ({ repo, status: 'skipped', reason: `invalid repository: must be owner/name; got ${JSON.stringify(repo)}` });
  // Surfaces and term reports in the order requested, invalid entries included.
  const orderSurfaces = (validSurfaces) => {
    const byName = new Map(repos.map((repo, i) => [repo, validSurfaces[i]]));
    return allRepos.map((repo) => (isValidRepo(repo) ? byName.get(repo) : invalidSurface(repo)));
  };
  const orderTerms = (reports) => {
    const byTerm = new Map(terms.map((term, i) => [term, reports[i]]));
    return allTerms.map((term) => byTerm.get(term) || emptyTermReport(term));
  };
  const request = buildRequest({ repos, terms });
  const warnings = [];
  // One time budget for the whole sweep, started before the first request (#4020).
  const startedAt = now();
  let response;
  try {
    response = sendRequest(request.query, run, Math.min(GH_TIMEOUT_MS, SWEEP_BUDGET_MS));
  } catch (e) {
    const reason = `unreachable: ${errMessage(e)}`;
    return {
      ok: true,
      requests: 1,
      rateLimit: null,
      terms: orderTerms(terms.map((term) => ({ term, status: 'failed', reason: `request failed: ${errMessage(e)}` }))),
      surfaces: orderSurfaces(repos.map((repo) => ({ repo, status: 'skipped', reason }))),
      warnings,
    };
  }
  const data = (response && response.data) || {};
  const { byAlias: errorsByAlias, unnamed } = errorsOf(response);
  warnings.push(...unnamed);

  const surfaces = request.probes.map(({ alias, repo }) => (data[alias]
    // No prototype: a `__proto__` term is an own key, not a prototype swap (#3701).
    ? { repo, status: 'ok', hits: Object.create(null) }
    : { repo, status: 'skipped', reason: `unreachable: ${errorsByAlias.get(alias) || 'repository not returned'}` }));
  // Keyed by the name as requested AND the canonical name the probe returned:
  // a renamed or transferred repository's probe follows the redirect, while
  // its search nodes carry the canonical name (#3701).
  const byRepo = new Map(surfaces.map((s) => [s.repo.toLowerCase(), s]));
  request.probes.forEach(({ alias }, i) => {
    const canonical = data[alias] && data[alias].nameWithOwner;
    if (typeof canonical === 'string' && canonical) byRepo.set(canonical.toLowerCase(), surfaces[i]);
  });

  const termReports = terms.map((term) => {
    const own = request.searches.filter((s) => s.term === term);
    const failed = own.filter((s) => !data[s.alias]);
    if (failed.length) {
      return { term, status: 'failed', reason: failed.map((s) => errorsByAlias.get(s.alias) || 'search not returned').join('; ') };
    }
    let issueCount = 0;
    let read = 0;
    for (const s of surfaces) if (s.status === 'ok') s.hits[term] = [];
    for (const s of own) {
      const result = data[s.alias];
      const nodes = Array.isArray(result.nodes) ? result.nodes.filter((n) => n && Number.isInteger(n.number)) : [];
      issueCount += Number(result.issueCount) || 0;
      read += nodes.length;
      for (const n of nodes) {
        const nodeRepo = String((n.repository && n.repository.nameWithOwner) || '');
        const surface = byRepo.get(nodeRepo.toLowerCase());
        if (!surface) {
          warnings.push(`term ${JSON.stringify(term)}: result #${n.number} belongs to ${nodeRepo || 'an unnamed repository'}, which matches no requested repository; not counted`);
          continue;
        }
        if (surface.status !== 'ok' || !matchIssue(n, term)) continue;
        surface.hits[term].push({ number: n.number, title: n.title || '', state: String(n.state || '').toUpperCase() });
      }
    }
    const report = { term, status: 'ok', issueCount, read, overCap: issueCount > read };
    if (report.overCap) report.note = `counted, not fully read: ${issueCount} issues match, the first ${read} were read`;
    return report;
  });

  for (const s of surfaces) if (s.status === 'ok') for (const term of Object.keys(s.hits)) s.hits[term].sort((a, b) => b.number - a.number);

  // At most one follow-up request per sweep, never one per term (#4006).
  // Clamped to [0, SWEEP_BUDGET_MS]: an injected clock stepping backward
  // (negative elapsed) must never lend the follow-up more than the budget.
  const elapsed = Math.max(0, now() - startedAt);
  const remaining = Math.min(SWEEP_BUDGET_MS, Math.max(0, SWEEP_BUDGET_MS - elapsed));
  const followUp = narrowOverCap(termReports, repos, run, warnings, remaining);

  return {
    ok: true,
    requests: 1 + followUp.requests,
    rateLimit: combineRateLimit(data.rateLimit || null, followUp.rateLimit),
    terms: orderTerms(termReports), surfaces: orderSurfaces(surfaces), warnings };
}

/** This repository, from .gh-pmu.json `repositories[0]`. */
function defaultRepo(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, '.gh-pmu.json'), 'utf8'));
    return Array.isArray(cfg.repositories) ? cfg.repositories[0] : null;
  } catch {
    return null;
  }
}

function main(argv = process.argv.slice(2), deps = {}) {
  const write = deps.write || ((s) => process.stdout.write(s));
  const emit = (obj) => write(`${JSON.stringify(obj, null, 2)}\n`);
  const fail = (message) => { emit({ ok: false, error: { code: 'INVALID_ARGUMENT', message } }); return 1; };
  const repos = [];
  const terms = [];
  let root = deps.root || process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo') repos.push(argv[++i]);
    else if (a === '--term') terms.push(argv[++i]);
    else if (a === '--root') root = argv[++i];
    else return fail(`unknown argument: ${a}`);
  }
  if (!terms.length || terms.some((t) => typeof t !== 'string' || !normalizeTerm(t))) return fail('pass at least one non-empty --term <text> (quotes and whitespace alone are empty)');
  if (!repos.length) {
    const own = defaultRepo(root);
    if (!own) return fail('no --repo given and .gh-pmu.json names no repository');
    repos.push(own);
  }
  const badAt = repos.findIndex((r) => typeof r !== 'string' || !REPO_PATTERN.test(r));
  if (badAt !== -1) return fail(`--repo must be owner/name; got ${JSON.stringify(repos[badAt] === undefined ? '' : repos[badAt])}`);
  try {
    emit(searchIssueHistory({ repos, terms, run: deps.run }));
    return 0;
  } catch (e) {
    emit({ ok: false, error: { code: 'SEARCH_FAILED', message: errMessage(e) } });
    return 1;
  }
}

module.exports = {
  FIRST,
  GH_TIMEOUT_MS,
  SWEEP_BUDGET_MS,
  MAX_SEARCH_QUERY,
  defaultRun,
  monotonicNow,
  matchIssue,
  buildRequest,
  searchIssueHistory,
  main,
};

if (require.main === module) {
  process.exitCode = main();
}
