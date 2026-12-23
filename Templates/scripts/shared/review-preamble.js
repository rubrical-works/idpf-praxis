#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Consolidate /review-issue setup into a single JSON response. Fetches issue metadata, detects type for routing (redirects to /review-proposal, /review-prd, /review-test-plan as needed), loads review mode and criteria (common + type-specific + domain extensions), and computes review sequence number. Pass --no-redirect to suppress redirect and load criteria directly (used by redirected review commands to avoid infinite loops).
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

// Spawns bounded via lib/exec.js (#2469) — aliased to the original name
// so call sites are unchanged.
const { execTimedAsync } = require('./lib/exec.js');
const { computeReviewHash, readReviewHash } = require('./lib/review-body-hash.js');
// Shared with resolve-preamble.js (#3605): every success envelope main() writes
// carries `unrecognizedFlags`, always an array (#3555).
const { reportUnrecognizedFlags } = require('./lib/command-args.js');
// One definition of a review comment, shared with resolve-preamble.js (#2837),
// and one of the body marker, shared with every reader and locator (#2880).
// Required with the other lib imports (#3627) so no function reads it in its TDZ.
const { REVIEW_HEADER_PATTERN, findReviewsMarker } = require('./lib/review-format.js');
// #3811: --status resolves through the function /work --status uses — one
// definition in the shared module, never a copy here.
const { resolveStatusIssues } = require('./lib/status-selection.js');
const { parseIssueArgument, companionIssueError } = require('./lib/issue-ref-match.js');
const fs = require('fs');
const path = require('path');

const execAsync = execTimedAsync;
const SCHEMA_VERSION = 1;
const EXEC_OPTS = { encoding: 'utf-8' };

const VALID_MODES = ['solo', 'team', 'enterprise'];

// ─── Error Classification ───

function classifyError(errorMessage, defaultCode) {
  if (!errorMessage) return defaultCode;
  const msg = errorMessage.toLowerCase();
  if (msg.includes('etimedout') || msg.includes('timed out') || msg.includes('timeout')) return 'TIMEOUT';
  if (msg.includes('rate limit')) return 'RATE_LIMIT';
  if (msg.includes('authentication required') || msg.includes('auth login') || msg.includes('not logged')) return 'AUTH_FAILED';
  if (msg.includes('unknown command') && msg.includes('pmu')) return 'PMU_MISSING';
  return defaultCode;
}

// ─── Execution Safety ───

async function execJSON(cmd, errorCode, errorMsg) {
  let output;
  try {
    const { stdout } = await execAsync(cmd, EXEC_OPTS);
    output = stdout.trim();
  } catch (e) {
    const msg = e.stderr ? e.stderr.toString().trim() : e.message;
    const code = classifyError(msg, errorCode);
    return { error: { code, message: `${errorMsg}: ${msg}` } };
  }
  try {
    return { data: JSON.parse(output) };
  } catch (_e) {
    return { error: { code: 'INVALID_RESPONSE', message: `${errorMsg}: could not parse JSON` } };
  }
}

async function execSafe(cmd) {
  try {
    const { stdout } = await execAsync(cmd, EXEC_OPTS);
    return stdout.trim();
  } catch (_e) {
    return null;
  }
}

// ─── Argument Parsing ───

function parseArgs(args) {
  if (args.length === 0) {
    return { error: { code: 'MISSING_ARGUMENT', message: 'No arguments provided. Usage: node review-preamble.js <issue-number> [--with extensions] [--mode mode] [--force]' } };
  }

  // First non-flag argument is issue number
  let issue = null;
  let withExtensions = null;
  let withoutExtensions = null;
  let modeOverride = null;
  let force = false;
  let noRedirect = false;
  let priorArt = false;
  let stepWise = false;
  let accept = false;
  let status = null;
  let agents = null;
  const typedIssues = [];
  const unrecognizedFlags = [];

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--status' || arg.startsWith('--status=')) {
      // #3811: select every open issue in a board status. Validated against
      // .gh-pmu.json in selectByStatus(), not here — parsing reads no files.
      const val = arg === '--status' ? args[i + 1] : arg.slice('--status='.length);
      if (!val || val.startsWith('--')) {
        return { error: { code: 'MISSING_ARGUMENT', message: '--status requires a value.' } };
      }
      status = val;
      i += arg === '--status' ? 2 : 1;
    } else if (arg === '--agents' || arg.startsWith('--agents=')) {
      // #3849: the multi-issue concurrency cap, read by
      // resolveReviewConcurrency(). Declared so it claims its value — left
      // to the unrecognized-flag branch, `N` was parsed as an issue number.
      const val = arg === '--agents' ? args[i + 1] : arg.slice('--agents='.length);
      if (!val || val.startsWith('--')) {
        return { error: { code: 'MISSING_ARGUMENT', message: '--agents requires a value.' } };
      }
      if (!/^[1-9]\d*$/.test(val)) {
        return { error: { code: 'INVALID_ARGUMENT', message: `Invalid --agents value: "${val}". Must be a positive integer.` } };
      }
      agents = parseInt(val, 10);
      i += arg === '--agents' ? 2 : 1;
    } else if (arg === '--with' || arg === '--without') {
      // #4599: unchecked, `--with --force` took --force as the extension list
      // and dropped the flag, and a trailing --with was silently ignored.
      const val = args[i + 1];
      if (!val || val.startsWith('--')) {
        return { error: { code: 'MISSING_ARGUMENT', message: `${arg} requires a value.` } };
      }
      if (arg === '--with') withExtensions = val;
      else withoutExtensions = val;
      i += 2;
    } else if (arg === '--mode') {
      const val = args[i + 1];
      if (!val || !VALID_MODES.includes(val)) {
        return { error: { code: 'INVALID_MODE', message: `Invalid mode: "${val || ''}". Must be one of: ${VALID_MODES.join(', ')}` } };
      }
      modeOverride = val;
      i += 2;
    } else if (arg === '--force') {
      force = true;
      i += 1;
    } else if (arg === '--no-redirect') {
      noRedirect = true;
      i += 1;
    } else if (arg === '--step-wise') {
      // #3545: stop at `pending` and name /resolve-review instead of running
      // the single inline resolve pass. Passed by every non-interactive caller
      // and by the pass's own --force re-review, so a pass never nests.
      stepWise = true;
      i += 1;
    } else if (arg === '--accept') {
      // #3879: the Step 3c resolve pass applies each Pass 2 suggestion the
      // shared accept-classifier marks `accept`, and asks only the held ones.
      // Takes no value. Under --step-wise Step 3c does not run — flagWarnings
      // reports that, so the flag is never silently dropped.
      accept = true;
      i += 1;
    } else if (arg === '--prior-art') {
      // Documented in /review-issue's Arguments table. Recorded here but
      // CONSUMED AT 2a-iv by decideFlagSweep — the preamble makes no sweep
      // decision, it only stops rejecting the flag (#2752).
      priorArt = true;
      i += 1;
    } else if (/^--[A-Za-z]/.test(arg)) {
      // Unrecognized but flag-shaped: collect and report, never fatal.
      //
      // Before #2752 this fell through to the positional branch and was
      // rejected as an issue number, so any documented-but-unparsed flag
      // halted the review with an error blaming the user's flag for not being
      // an integer. `02-github-workflow.md` already prescribes the rule this
      // implements: no flag-shaped token is ever discarded; unrecognized flags
      // pass through and the command reports them.
      //
      // `i += 1`, not 2, is deliberate. Declaration governs value attachment:
      // a recognized flag may claim the next token (`--with security`); an
      // unrecognized one may not, so a following issue number is not swallowed.
      //
      // Shape is `--` followed by a letter, so a bare `--` or `---` is not a
      // flag and still falls through to the positional branch.
      unrecognizedFlags.push(arg);
      i += 1;
    } else {
      // Positional: an issue number, or owner/repo#N or an issue URL (#4217):
      // one naming another repository is a companion issue, refused here,
      // before anything reads the board.
      const parsed = parseIssueArgument(arg);
      if (parsed && parsed.companion) {
        return { error: companionIssueError(parsed.companion, '/review-issue') };
      }
      if (!parsed) {
        return { error: { code: 'INVALID_ARGUMENT', message: `Invalid issue number: "${arg}". Must be a positive integer.` } };
      }
      const num = parsed.issue;
      issue = num;
      typedIssues.push(num);
      i += 1;
    }
  }

  if (issue === null && status === null) {
    return { error: { code: 'MISSING_ARGUMENT', message: 'No issue number provided.' } };
  }

  // #3900: without --status this preamble reviews one issue, and each
  // positional above overwrote `issue` — `12 13` silently reviewed only #13.
  // Refuse by name instead; a multi-issue review calls this once per issue.
  if (status === null && typedIssues.length > 1) {
    return { error: { code: 'EXTRA_ARGUMENTS', message: `review-preamble.js takes one issue number without --status; got ${typedIssues.join(', ')}. Run it once per issue.` } };
  }

  const result = status === null ? { issue } : { status, typedIssues };
  if (withExtensions !== null) result.withExtensions = withExtensions;
  if (withoutExtensions !== null) result.withoutExtensions = withoutExtensions;
  if (modeOverride !== null) result.modeOverride = modeOverride;
  if (force) result.force = true;
  if (noRedirect) result.noRedirect = true;
  if (priorArt) result.priorArt = true;
  if (stepWise) result.stepWise = true;
  if (accept) result.accept = true;
  if (agents !== null) result.agents = agents;
  if (unrecognizedFlags.length > 0) result.unrecognizedFlags = unrecognizedFlags;
  return result;
}

// ─── Review Number Computation ───

// Standalone marker line only (#2880), outside every code fence (#4612): a
// marker quoted in the body is not a recorded review and must not advance the
// number.
function computeReviewNumber(body) {
  if (!body) return 1;
  const match = findReviewsMarker(body);
  return match ? parseInt(match[1], 10) + 1 : 1;
}

// ─── Early Exit Detection ───

function checkEarlyExit(issue, force) {
  const labels = (issue.labels || []).map(l => typeof l === 'string' ? l : l.name);
  const hasReviewedLabel = labels.includes('reviewed');

  if (hasReviewedLabel && !force) {
    const reviewMatch = findReviewsMarker(issue.body);
    const reviewCount = reviewMatch ? parseInt(reviewMatch[1], 10) : 0;
    // #3554: a recorded hash that no longer matches is stale-reviewed (#3543),
    // the state review-state.js and the /work gate re-review — so the label
    // alone must not refuse it. No recorded hash predates #3543: still exits.
    // #4568: the one compare review-state.js makes, over computeReviewHash's
    // normalization, so it already excludes the work-record lines #4549 added.
    // Since #4582 it also reads the two workflow rewrites of a Documentation
    // box (#4535: `No design decisions…`, `No tech debt…`) as work records.
    // Any other rewritten box text is author content and reads stale, and this
    // re-review is the cure.
    const recorded = readReviewHash(issue.body);
    if (recorded !== null && recorded !== computeReviewHash(issue.body)) {
      // #3572: say whether the Reviews marker exists, so the warning never
      // cites a "Review #0" the body never recorded.
      return { earlyExit: false, stale: true, reviewCount, hasReviewsMarker: Boolean(reviewMatch) };
    }
    return { earlyExit: true, reviewCount };
  }

  return { earlyExit: false };
}

// ─── Criteria Loading ───

/**
 * Determine which environment review criteria are being loaded for (#2516).
 *
 * **A missing `selfHosted` key means `deployed`.** It is absent from
 * `framework-config.schema.json` `required`, so every real user project reads
 * `undefined` rather than `false`. Treating unknown as `dev` would surface
 * framework-only criteria in exactly the projects the filter exists to
 * protect — the pre-fix behavior under a new name.
 *
 * @param {object|null|undefined} config - Parsed framework-config.json, if readable
 * @returns {'dev'|'deployed'}
 */
function resolveEnvironment(config) {
  return config && config.selfHosted === true ? 'dev' : 'deployed';
}

/**
 * Whether a criterion applies in the given environment.
 * A criterion with no `env` applies everywhere — that is the default and
 * covers every criterion authored before #2516.
 */
function criterionAppliesTo(criterion, environment) {
  const env = criterion.env;
  return !env || env === 'both' || env === environment;
}

function loadCriteria(issueType, projectDir, modeOverride) {
  const metadataDir = path.join(projectDir, '.claude', 'metadata');

  // Read project config once — it drives both review mode and environment.
  // Unreadable or absent leaves it null, which resolveEnvironment treats as
  // deployed (the safe direction).
  const projectConfig = readProjectConfig(projectDir);
  const environment = resolveEnvironment(projectConfig);

  // Load common (cross-cutting) criteria filtered by review mode
  let common = {};
  try {
    const raw = fs.readFileSync(path.join(metadataDir, 'review-mode-criteria.json'), 'utf-8');
    const parsed = JSON.parse(raw);

    // Determine active mode
    const mode = modeOverride || (projectConfig && projectConfig.reviewMode) || 'solo';

    // Filter criteria by mode
    const criteria = parsed.criteria || {};
    for (const [id, criterion] of Object.entries(criteria)) {
      if (criterion.modes && criterion.modes.includes(mode)) {
        common[id] = criterion;
      }
    }
  } catch (_e) {
    // Non-blocking: return empty common criteria
  }

  // Load type-specific criteria
  let typeSpecific = [];
  try {
    const raw = fs.readFileSync(path.join(metadataDir, 'review-criteria.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    const typeData = parsed.typeSpecific && parsed.typeSpecific[issueType];
    if (typeData && typeData.criteria) {
      typeSpecific = typeData.criteria;
    }
  } catch (_e) {
    // Non-blocking: return empty type-specific criteria
  }

  // Filter by environment (#2516). Framework-only criteria must not reach
  // user projects. Done here rather than in the /review-issue spec because
  // this is where criteria are assembled — the command evaluates whatever
  // this envelope hands it, so a filter in the spec would be a silent no-op.
  const filteredIds = typeSpecific
    .filter(c => !criterionAppliesTo(c, environment))
    .map(c => c.id);
  typeSpecific = typeSpecific.filter(c => criterionAppliesTo(c, environment));

  for (const [id, criterion] of Object.entries(common)) {
    if (!criterionAppliesTo(criterion, environment)) {
      filteredIds.push(id);
      delete common[id];
    }
  }

  // Deduplicate: if a type-specific criterion declares `overrides`, remove the corresponding common criterion
  const overriddenIds = new Set();
  for (const criterion of typeSpecific) {
    if (criterion.overrides) {
      overriddenIds.add(criterion.overrides);
    }
  }
  for (const id of overriddenIds) {
    delete common[id];
  }

  // Make filtering observable. Absence alone cannot distinguish "filtered
  // correctly" from "filter never ran".
  const envFilter = { environment, filtered: filteredIds.length, filteredIds };
  const warnings = filteredIds.length
    ? [{
        code: 'CRITERIA_ENV_FILTERED',
        message: `Omitted ${filteredIds.length} criterion/criteria not applicable to the ${environment} environment: ${filteredIds.join(', ')}`
      }]
    : [];

  return { common, typeSpecific, envFilter, warnings };
}

// ─── Extension Loading ───

// Which question section each review type consumes (#2812). The same
// `Domains/*/review-criteria.md` file serves several reviewers; the type
// decides which of its sections is the relevant one.
//
// `test-plan` maps to null deliberately: the domain files declare no
// test-plan section, so there is nothing to parse and nothing to warn about.
// Mapping it to a section that does not exist would warn on all 11 domains
// for an absence that is correct.
const SECTION_BY_REVIEW_TYPE = {
  proposal: 'Proposal Review Questions',
  prd: 'PRD Review Questions',
  'test-plan': null
};

const DEFAULT_QUESTION_SECTION = 'Issue Review Questions';

/**
 * Resolve the criteria section a review type consumes.
 *
 * @param {string} [reviewType] - `context.type` from the envelope
 * @returns {string|null} Section name, or null when the type consumes none
 */
function sectionForReviewType(reviewType) {
  return Object.prototype.hasOwnProperty.call(SECTION_BY_REVIEW_TYPE, reviewType)
    ? SECTION_BY_REVIEW_TYPE[reviewType]
    : DEFAULT_QUESTION_SECTION;
}

/**
 * Compose the `--with` discoverability tip from the registered ids (#2812).
 *
 * Three prose copies of this tip lived in the specs, each listing 8 domains
 * against a registry of 11: observability, i18n and api-design were accepted
 * if typed and advertised nowhere. The worked example is taken from the
 * registry too, so no domain id is written down anywhere but the registry.
 *
 * @param {string[]} ids - Registered domain ids
 * @returns {string|null} Tip text, or null when nothing is registered
 */
function buildAvailableTip(ids) {
  if (!ids.length) return null;
  const example = ids.slice(0, 2).join(',');
  return `Tip: Use --with ${example} to add domain-specific review criteria.\n`
    + `Available: ${ids.join(', ')} (or --with all)`;
}

/**
 * @param {string|null} withArg - `--with` value: a domain list, 'all', or 'none'
 * @param {string} projectDir
 * @param {string|null} [withoutArg] - `--without` value
 * @param {string} [reviewType] - `context.type`; decides which section is parsed
 * @returns {{extensions: object[], warnings: object[], availableTip: string|null}}
 */
function loadExtensions(withArg, projectDir, withoutArg, reviewType) {
  const metadataDir = path.join(projectDir, '.claude', 'metadata');
  let registry;
  try {
    const raw = fs.readFileSync(path.join(metadataDir, 'review-extensions.json'), 'utf-8');
    registry = JSON.parse(raw);
  } catch (_e) {
    // No registry means no tip. An empty tip would advertise an empty set as
    // though it were the complete one.
    return {
      extensions: [],
      availableTip: null,
      warnings: [{ code: 'EXTENSIONS_LOAD_FAILED', message: 'Could not load review-extensions.json' }]
    };
  }

  const available = registry.extensions || {};
  const extensions = [];
  const warnings = [];
  const withNone = withArg === 'none';
  const availableTip = buildAvailableTip(Object.keys(available));

  // Auto-inclusion: resolve activeDomains + relevantSpecialists
  const { resolveAutoInclusion } = require('./lib/load-review-extensions');
  const withoutList = withoutArg ? withoutArg.split(',').map(s => s.trim()) : [];
  const explicitDomains = (withArg && withArg !== 'all' && withArg !== 'none')
    ? withArg.split(',').map(s => s.trim())
    : [];

  const autoResult = resolveAutoInclusion(projectDir, explicitDomains, { withNone, without: withoutList });
  const allDomainIds = new Set(autoResult.domains);

  // If --with all, add all registered
  if (withArg === 'all') {
    for (const id of Object.keys(available)) {
      allDomainIds.add(id);
    }
  }

  // If no explicit --with and no auto-included domains, return empty.
  // The tip still goes out — a run with no extensions is exactly the run that
  // needs to be told which ones exist.
  if (allDomainIds.size === 0) {
    return { extensions: [], availableTip, warnings };
  }

  // Parse the criteria files rather than returning only their paths (#2812).
  // Returning a path made Claude load all 11 files under `--with all` and
  // self-select the right section by eye; /code-review had parsed the same
  // files into questions since #1767.
  const { resolveFrameworkRoot, extractSectionQuestions } = require('./lib/load-review-extensions');
  const section = sectionForReviewType(reviewType);
  const frameworkRoot = section ? resolveFrameworkRoot(projectDir) : null;

  for (const id of allDomainIds) {
    if (available[id]) {
      const ext = available[id];
      const source = autoResult.sources.get(id) || '--with';
      const entry = { id, ...ext, autoSource: source, section, questions: null };

      if (section) {
        try {
          const content = fs.readFileSync(path.join(frameworkRoot, ext.source), 'utf-8');
          entry.questions = extractSectionQuestions(content, section);

          // An empty section is named, never silently omitted. A reviewer
          // handed no questions for a domain cannot otherwise tell whether the
          // domain had nothing to say or was never read.
          if (entry.questions.length === 0) {
            warnings.push({
              code: 'EXTENSION_SECTION_EMPTY',
              message: `No "${section}" found in ${ext.source}. Domain "${id}" contributes no criteria to this review.`
            });
          }
        } catch (_e) {
          entry.questions = [];
          warnings.push({
            code: 'EXTENSION_CRITERIA_UNREADABLE',
            message: `Could not read ${ext.source} for domain "${id}". Domain contributes no criteria to this review.`
          });
        }
      }

      extensions.push(entry);
    } else {
      warnings.push({
        code: 'EXTENSION_NOT_FOUND',
        message: `Extension "${id}" not found in registry. Available: ${Object.keys(available).join(', ')}`
      });
    }
  }

  return { extensions, availableTip, warnings };
}

// ─── Envelope Builders ───

function buildSuccessEnvelope(context, criteria, warnings) {
  return {
    ok: true,
    version: SCHEMA_VERSION,
    context,
    criteria,
    errors: [],
    warnings: warnings || []
  };
}

function buildErrorEnvelope(errors) {
  return {
    ok: false,
    version: SCHEMA_VERSION,
    context: null,
    criteria: null,
    errors,
    warnings: []
  };
}

// ─── Data Gathering ───

/**
 * Fetch the issue fields the review preamble exposes on `context.issue`.
 *
 * @param {number} issueNum
 * @param {object} [deps] - `execJSON` / `execSafe` overrides for tests
 * @returns {Promise<{issue?: object, warnings?: Array, error?: object}>}
 */
async function gatherIssueData(issueNum, deps = {}) {
  const runJSON = deps.execJSON || execJSON;
  const runSafe = deps.execSafe || execSafe;

  const result = await runJSON(
    `gh pmu view ${issueNum} --json=number,title,labels,body,state`,
    'NOT_FOUND',
    `Issue #${issueNum} not found`
  );
  if (result.error) return result;

  if (result.data.state === 'CLOSED') {
    return { error: { code: 'CLOSED', message: `Issue #${issueNum} is closed.` } };
  }

  // Normalize labels
  const rawLabels = result.data.labels || [];
  const labels = rawLabels.map(l => typeof l === 'string' ? { name: l } : l);

  // Second round trip, deliberately (#2539). `gh pmu view` exposes no
  // creation-timestamp field, and it drops an unknown `--json` field silently
  // at exit 0 — so appending `,createdAt` to the call above looks like a
  // one-word fix, passes review, and changes nothing. `gh issue view` does
  // return it. Repo resolution matches countReviewComments below: inherited
  // from the working directory, not read from config.
  const createdAt = await runSafe(
    `gh issue view ${issueNum} --json createdAt --jq=.createdAt`
  );

  const warnings = [];
  if (!createdAt) {
    warnings.push({
      code: 'CREATED_AT_UNAVAILABLE',
      message: `Could not establish a creation timestamp for issue #${issueNum}. `
        + 'The prior-art criterion treats an unknown creation date as exempt, so it '
        + 'will report not-applicable and no sweep will run — which reads as a '
        + 'correct skip rather than a missing check.'
    });
  }

  return {
    issue: {
      number: result.data.number,
      title: result.data.title,
      labels,
      body: result.data.body,
      state: result.data.state,
      createdAt: createdAt || undefined
    },
    warnings
  };
}

/**
 * Count the review comments already posted on an issue (#2837).
 *
 * Only comments carrying the heading finalize emits count — REVIEW_HEADER_PATTERN,
 * `## (Issue|Proposal|PRD|Test Plan) Review #N — YYYY-MM-DD`, the definition
 * resolve-preamble.js already selects reviews by. The jq predicate this
 * replaced, `^## .*Review #`, also counted `## Correction to Review #1` and any
 * other heading that mentioned a review, and resolveReviewNumber carried that
 * over-count into the permanent record as a skipped review number.
 *
 * Bodies are fetched and matched here rather than by a tighter jq regex, so the
 * two scripts cannot drift into two spellings of one pattern. `--paginate`
 * because the API returns 30 comments a page; with it `--jq` runs once per
 * page, so the filter emits one JSON-encoded body per line rather than an
 * array expression that would only ever see a single page.
 *
 * A failed fetch still counts 0 and an unparseable line is skipped: the count
 * only ever raises the review number, so an undercount falls back to the body
 * marker, which is what a failed fetch did before.
 *
 * @param {number} issueNum
 * @returns {Promise<number>}
 */
async function countReviewComments(issueNum) {
  const raw = await execSafe(
    `gh api repos/{owner}/{repo}/issues/${issueNum}/comments --paginate --jq=".[] | .body | @json"`
  );
  if (!raw) return 0;
  let count = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let body;
    try {
      body = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    if (typeof body === 'string' && REVIEW_HEADER_PATTERN.test(body)) count++;
  }
  return count;
}

/**
 * The next review number: the body marker's next value, unless more review
 * comments exist than the marker records — then one past the comment count.
 * Lifted out of main() (#2837) so the number a count produces is testable.
 *
 * @param {number} markerNext - computeReviewNumber(body)
 * @param {number} commentCount - countReviewComments(issue)
 * @returns {number}
 */
function resolveReviewNumber(markerNext, commentCount) {
  return Math.max(markerNext, commentCount + 1);
}

// ─── Status Selection (#3811) ───

/**
 * The board statuses `.gh-pmu.json` configures: `fields.status.values`, alias
 * to board name, in file order.
 *
 * @param {string} projectDir
 * @returns {Array<{alias: string, name: string}>|null} null when unreadable
 */
function configuredStatuses(projectDir) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(projectDir, '.gh-pmu.json'), 'utf-8'));
  } catch (_e) {
    return null;
  }
  const values = config && config.fields && config.fields.status && config.fields.status.values;
  if (!values || typeof values !== 'object') return null;
  return Object.entries(values).map(([alias, name]) => ({ alias, name: String(name) }));
}

/**
 * `--status <status>`: validate the status against `.gh-pmu.json`, resolve its
 * open issues through the shared `resolveStatusIssues` (the function
 * `/work --status` uses), then merge any typed numbers after the status
 * members, each issue once. The status may be given as its alias
 * (`in_review`) or its board name (`In review`, any case); the query always
 * uses the alias.
 *
 * Nothing is queried for an unknown status or an unreadable config.
 *
 * @param {object} input
 * @param {string} input.status
 * @param {number[]} [input.typedIssues] - typed numbers, typed order
 * @param {string} [input.projectDir]
 * @param {Function} [input.resolve] - resolveStatusIssues override for tests
 * @returns {Promise<object>} `{ error }`, or the selection:
 *   `{ source, status, statusName, issues, statusIssues, typedIssues, duplicates, empty }`
 */
async function selectByStatus(input) {
  const projectDir = input.projectDir || process.cwd();
  const resolve = input.resolve || resolveStatusIssues;
  const typed = Array.isArray(input.typedIssues) ? input.typedIssues : [];

  const statuses = configuredStatuses(projectDir);
  if (!statuses) {
    return { error: { code: 'STATUS_CONFIG_UNREADABLE', message: 'Cannot validate --status: .gh-pmu.json is missing, unreadable or has no fields.status.values.' } };
  }
  const wanted = String(input.status).trim().toLowerCase();
  const match = statuses.find(s => s.alias.toLowerCase() === wanted || s.name.toLowerCase() === wanted);
  if (!match) {
    const named = statuses.map(s => `${s.alias} ("${s.name}")`).join(', ');
    return { error: { code: 'STATUS_NOT_CONFIGURED', message: `Status "${input.status}" is not configured in .gh-pmu.json. Configured statuses: ${named}.` } };
  }

  const result = await resolve(match.alias);
  if (result.error) return { error: result.error };

  const statusIssues = result.issues;
  const seen = new Set();
  const issues = [];
  const duplicates = [];
  for (const n of [...statusIssues, ...typed]) {
    if (seen.has(n)) {
      if (!duplicates.includes(n)) duplicates.push(n);
      continue;
    }
    seen.add(n);
    issues.push(n);
  }
  return {
    source: 'status',
    status: match.alias,
    statusName: match.name,
    issues,
    statusIssues,
    typedIssues: typed,
    duplicates,
    empty: issues.length === 0,
  };
}

/**
 * The envelope a `--status` run writes: the selection, no criteria — the parent
 * runs the preamble once per member, as for typed numbers. An empty selection
 * is an early exit: reported, nothing reviewed.
 *
 * #3987: the context also echoes the parsed `--agents` (or null) and
 * `--accept` (boolean), and carries `concurrency` — the
 * `resolveReviewConcurrency()` result for this selection — so the parent reads
 * the cap here instead of re-parsing the command line and calling the resolver.
 *
 * @param {object} selection - selectByStatus() result
 * @param {object} [opts]
 * @param {number|null} [opts.agents] - parsed `--agents`, null when not passed
 * @param {boolean} [opts.accept] - `--accept` passed
 * @param {object|null} [opts.config] - parsed framework-config.json
 * @returns {object}
 */
function buildSelectionEnvelope(selection, opts = {}) {
  const { resolveReviewConcurrency } = require('./lib/framework-config.js');
  const agents = Number.isInteger(opts.agents) ? opts.agents : null;
  const concurrency = resolveReviewConcurrency({
    agents: agents === null ? undefined : agents,
    config: opts.config || null,
    issueCount: selection.issues.length,
  });
  const context = { selection, agents, accept: opts.accept === true, concurrency };
  if (selection.empty) {
    context.earlyExit = true;
    context.message = `No open issues in status "${selection.statusName}" (${selection.status}); nothing to review.`;
  }
  return buildSuccessEnvelope(context, null, []);
}

/**
 * The roster's source line for a status selection: the status by board name
 * and alias, the members, and any typed numbers merged in.
 *
 * @param {object} selection - selectByStatus() result
 * @returns {string}
 */
function formatSelectionSource(selection) {
  const refs = (list) => list.map(n => `#${n}`).join(', ');
  const count = `${selection.issues.length} issue${selection.issues.length === 1 ? '' : 's'}`;
  let line = `Selected by status "${selection.statusName}" (${selection.status}): ${count}`;
  if (selection.issues.length > 0) line += ` — ${refs(selection.issues)}`;
  const typed = [...new Set(selection.typedIssues || [])];
  if (typed.length > 0) {
    const notes = [`typed ${refs(typed)} merged`];
    if ((selection.duplicates || []).length > 0) notes.push(`duplicates ${refs(selection.duplicates)} reviewed once`);
    line += ` (${notes.join('; ')})`;
  }
  return line;
}

/**
 * Plan a status selection exactly as a typed multi-issue selection: the
 * members, in selection order, go through review-dispatch-plan.js
 * `planDispatch` (#3804) with the envelope the parent's per-member preamble
 * returned — redirects and early exits are parent-handled and take no slot.
 * The plan adds `source` and `rosterSource` so the roster names the status.
 *
 * @param {object} input
 * @param {object} input.selection - selectByStatus() result
 * @param {Object<number, object>} input.envelopes - each member's review-preamble envelope
 * @param {Object<number, object>} [input.memberExtras] - per-member planDispatch fields
 *   (`prdTracker`, `children`, `childEnvelopes`)
 * @param {number} input.cap
 * @param {boolean} [input.agentAvailable]
 * @param {boolean} [input.sequential]
 * @param {number} [input.expansionCap]
 * @returns {object} planDispatch() result plus `source` and `rosterSource`
 */
function planStatusSelection(input) {
  const { planDispatch } = require('./lib/review-dispatch-plan.js');
  const { selection } = input;
  const envelopes = input.envelopes || {};
  const extras = input.memberExtras || {};
  const members = selection.issues.map(issue => ({ ...(extras[issue] || {}), issue, envelope: envelopes[issue] }));
  const plan = planDispatch({
    members,
    cap: input.cap,
    agentAvailable: input.agentAvailable,
    sequential: input.sequential,
    expansionCap: input.expansionCap,
  });
  plan.source = {
    kind: 'status',
    status: selection.status,
    statusName: selection.statusName,
    statusIssues: selection.statusIssues,
    typedIssues: selection.typedIssues,
    duplicates: selection.duplicates,
  };
  plan.rosterSource = formatSelectionSource(selection);
  return plan;
}

/**
 * framework-config.json parsed, or null when absent or unreadable — the
 * resolver then applies its default.
 *
 * @param {string} projectDir
 * @returns {object|null}
 */
function readProjectConfig(projectDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectDir, 'framework-config.json'), 'utf-8'));
  } catch (_e) {
    return null;
  }
}

/**
 * The `--status` run main() takes: the envelope and the exit code.
 *
 * @param {object} args - parseArgs() result carrying `status`
 * @param {object} [deps] - `{ projectDir, resolve }` overrides for tests
 * @returns {Promise<{envelope: object, exitCode: number}>}
 */
async function runStatusSelection(args, deps = {}) {
  const selection = await selectByStatus({ status: args.status, typedIssues: args.typedIssues, ...deps });
  if (selection.error) return { envelope: buildErrorEnvelope([selection.error]), exitCode: 1 };
  const envelope = buildSelectionEnvelope(selection, {
    agents: args.agents,
    accept: args.accept,
    config: readProjectConfig(deps.projectDir || process.cwd()),
  });
  reportUnrecognizedFlags(envelope, args);
  return { envelope, exitCode: 0 };
}

// ─── Main ───

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    const envelope = buildErrorEnvelope([args.error]);
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    process.exit(1);
  }

  if (args.status) {
    const { envelope, exitCode } = await runStatusSelection(args);
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    if (exitCode !== 0) process.exit(exitCode);
    return;
  }

  let roundTrips = 0;

  // Fetch issue data
  const issueResult = await gatherIssueData(args.issue);
  roundTrips++;
  if (issueResult.error) {
    const envelope = buildErrorEnvelope([issueResult.error]);
    envelope.roundTrips = roundTrips;
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    process.exit(1);
  }

  const { issue } = issueResult;
  // Carried onto every exit path below (#2539): an unestablished creation
  // timestamp silently exempts the issue from the prior-art sweep, so the
  // warning has to survive whichever envelope the caller receives.
  const issueWarnings = issueResult.warnings || [];

  // Early exit check
  const earlyExit = checkEarlyExit(issue, args.force || false);
  if (earlyExit.stale) {
    issueWarnings.push({
      code: 'REVIEW_BODY_CHANGED',
      message: earlyExit.hasReviewsMarker
        ? `Issue #${args.issue} is labeled reviewed (Review #${earlyExit.reviewCount}), but its body changed since that review — re-reviewing.`
        : `Issue #${args.issue} is labeled reviewed, but its body changed since the recorded review — re-reviewing.`
    });
  }
  if (earlyExit.earlyExit) {
    const envelope = buildSuccessEnvelope(
      {
        issue,
        earlyExit: true,
        reviewCount: earlyExit.reviewCount,
        message: `Issue #${args.issue} already reviewed (Review #${earlyExit.reviewCount}). Use --force to re-review.`
      },
      null,
      issueWarnings
    );
    envelope.roundTrips = roundTrips;
    reportUnrecognizedFlags(envelope, args);
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    return;
  }

  // Type detection (uses shared issue-type.js)
  const { getIssueType, resolveIssueType } = require('./lib/issue-type.js');
  const { type: issueType, redirect } = getIssueType(issue);

  // If redirect and not suppressed, return immediately with redirect info
  if (redirect && !args.noRedirect) {
    const envelope = buildSuccessEnvelope(
      {
        issue,
        type: null,
        redirect,
        redirectInvocation: buildRedirectInvocation(redirect, args),
        reviewNumber: computeReviewNumber(issue.body)
      },
      null,
      issueWarnings
    );
    envelope.roundTrips = roundTrips;
    reportUnrecognizedFlags(envelope, args);
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    return;
  }

  // When redirect was suppressed (--no-redirect), the type is the redirect
  // label's own name (proposal -> 'proposal'). resolveIssueType derives that
  // from REDIRECT_LABELS, as resolve-preamble.js does (#3605); `issueType`
  // short-circuits it whenever getIssueType already answered.
  const resolvedType = issueType || resolveIssueType(issue);

  // Load review mode
  const { getReviewMode } = require('./lib/review-mode.js');
  const reviewMode = getReviewMode(process.cwd(), args.modeOverride || null);

  // Compute review number from body
  const reviewNumber = computeReviewNumber(issue.body);

  // Count review comments for more accurate tracking
  const commentCount = await countReviewComments(args.issue);
  roundTrips++;

  // Load criteria
  const criteria = loadCriteria(resolvedType, process.cwd(), args.modeOverride || null);

  // Load extensions
  const extensionResult = loadExtensions(args.withExtensions || null, process.cwd(), args.withoutExtensions || null, resolvedType);
  criteria.extensions = extensionResult.extensions;
  // The discoverability tip travels in the envelope so the specs name no
  // domain ids at all (#2812).
  criteria.availableTip = extensionResult.availableTip;

  // Surface env-filter warnings in the envelope too (#2516) — the filter has
  // to be observable to a caller reading stdout, not only to a direct
  // loadCriteria() caller.
  const allWarnings = [...issueWarnings, ...extensionResult.warnings, ...(criteria.warnings || []), ...flagWarnings(args)];

  // Build context
  const context = {
    issue,
    type: resolvedType,
    redirect: null,
    reviewMode,
    reviewNumber: resolveReviewNumber(reviewNumber, commentCount),
    hasReviewedLabel: (issue.labels || []).some(l => l.name === 'reviewed'),
    // 2a-iv's verdict (#4497); null for a type with no prior-art-checked criterion and no --prior-art.
    priorArtSweep: priorArtSweepVerdict({ criteria, issue, warnings: issueWarnings, root: process.cwd(), priorArt: Boolean(args.priorArt) }),
    ...contextFlags(args)
  };

  const envelope = buildSuccessEnvelope(context, criteria, allWarnings);
  envelope.roundTrips = roundTrips;
  reportUnrecognizedFlags(envelope, args);
  process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
}

/**
 * Whether `.claude/metadata/prior-art-sweep.json` can be read and parsed in a
 * project root — the config a 2a-iv sweep follows.
 *
 * @param {string} root
 * @returns {boolean}
 */
function sweepConfigReadable(root) {
  try {
    JSON.parse(fs.readFileSync(path.join(root, '.claude', 'metadata', 'prior-art-sweep.json'), 'utf-8'));
    return true;
  } catch (_e) {
    return false;
  }
}

/**
 * The 2a-iv prior-art verdict for the envelope (#4497), or null when the
 * type carries no `prior-art-checked` criterion and `--prior-art` was not
 * passed (its `mode` is the `reviewSweep` the explicit path decides with). Materializes an absent
 * `reviewSweep` first (#2564) — one of its two writers — and decides with the
 * mode that returns, the body, `createdAt` and whether CREATED_AT_UNAVAILABLE
 * fired, so the rule substitutes nothing by hand.
 *
 * @param {{criteria: object, issue: object, warnings: object[], root: string, priorArt?: boolean}} input
 * @param {{ensureReviewSweep?: Function, sweepConfigReadable?: Function}} [deps]
 * @returns {object|null} decideReviewSweep()'s verdict plus `materialized`
 */
function priorArtSweepVerdict({ criteria, issue, warnings, root, priorArt = false }, deps = {}) {
  const typeSpecific = (criteria && criteria.typeSpecific) || [];
  if (!priorArt && !typeSpecific.some((c) => c && c.id === 'prior-art-checked')) return null;
  const ensure = deps.ensureReviewSweep || ((cwd) => require('./lib/framework-config.js').ensureReviewSweep(cwd));
  const readable = deps.sweepConfigReadable || sweepConfigReadable;
  let materialized = false;
  let reviewSweep;
  let configError = null;
  try {
    const ensured = ensure(root);
    materialized = Boolean(ensured.written);
    reviewSweep = ensured.mode;
  } catch (e) {
    configError = `reviewSweep could not be materialized (${e.message}); the default mode applies`;
  }
  const { decideReviewSweep } = require('./lib/prior-art-marker.js');
  const verdict = decideReviewSweep({
    body: issue && issue.body,
    createdAt: issue && issue.createdAt,
    createdAtUnavailable: (warnings || []).some((w) => w && w.code === 'CREATED_AT_UNAVAILABLE'),
    reviewSweep,
    sweepConfigReadable: readable(root),
  });
  const warning = [configError, verdict.warning].filter(Boolean).join('; ') || null;
  return { ...verdict, materialized, warning };
}

/**
 * The skill call a redirect makes (#4497): the redirect target without its
 * leading `/`, and the issue with the `--with`, `--mode`, `--force` and
 * `--prior-art` flags this run was given — the flags the redirected review
 * accepts. `--prior-art` must survive the redirect (#2725).
 *
 * @param {string|null} redirect - `context.redirect`, e.g. `/review-prd`
 * @param {{issue: number, withExtensions?: string, modeOverride?: string, force?: boolean, priorArt?: boolean}} args - parsed CLI arguments
 * @returns {{skill: string, args: string}|null} null when there is no redirect
 */
function buildRedirectInvocation(redirect, args) {
  if (typeof redirect !== 'string' || !redirect) return null;
  const parts = [`#${args.issue}`];
  if (args.withExtensions) parts.push(`--with ${args.withExtensions}`);
  if (args.modeOverride) parts.push(`--mode ${args.modeOverride}`);
  if (args.force) parts.push('--force');
  if (args.priorArt) parts.push('--prior-art');
  return { skill: redirect.replace(/^\//, ''), args: parts.join(' ') };
}

/**
 * The run flags the envelope's `context` carries: `force` always; `stepWise`
 * (#3545), `priorArt` (#3555) and `accept` (#3879) only when passed — absent,
 * never false.
 *
 * @param {{force?: boolean, stepWise?: boolean, priorArt?: boolean, accept?: boolean}} [args] - parsed CLI arguments from parseArgs
 * @returns {{force: boolean, stepWise?: true, priorArt?: true, accept?: true}} the flags to spread into `context`
 */
function contextFlags(args) {
  const flags = { force: Boolean(args && args.force) };
  if (args && args.stepWise) flags.stepWise = true;
  // #3555: recorded here, consumed at 2a-iv (rule 09) — absent when not passed.
  if (args && args.priorArt) flags.priorArt = true;
  // #3879: consumed by the Step 3c resolve pass (rule 09).
  if (args && args.accept) flags.accept = true;
  return flags;
}

/**
 * Warnings about how this run's flags combine (#3879). `--accept` acts only
 * in the Step 3c resolve pass, which `--step-wise` skips — so the pair is
 * reported as having no effect on this run, never dropped without a word.
 *
 * @param {{accept?: boolean, stepWise?: boolean}} [args] - parsed CLI arguments from parseArgs
 * @returns {Array<{code: string, message: string}>}
 */
function flagWarnings(args) {
  const warnings = [];
  if (args && args.accept && args.stepWise) {
    warnings.push({
      code: 'ACCEPT_NO_EFFECT',
      message: '--accept has no effect on this run: --step-wise stops at a pending verdict, so the Step 3c resolve pass it applies to does not run.',
    });
  }
  return warnings;
}

// ─── Module Guard ───

if (require.main === module) {
  main().catch(err => {
    const envelope = buildErrorEnvelope([{
      code: 'UNEXPECTED',
      message: err.message
    }]);
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  buildRedirectInvocation,
  priorArtSweepVerdict,
  sweepConfigReadable,
  contextFlags,
  flagWarnings,
  reportUnrecognizedFlags,
  computeReviewNumber,
  resolveReviewNumber,
  countReviewComments,
  checkEarlyExit,
  gatherIssueData,
  loadCriteria,
  resolveEnvironment,
  loadExtensions,
  sectionForReviewType,
  buildSuccessEnvelope,
  buildErrorEnvelope,
  resolveStatusIssues,
  configuredStatuses,
  selectByStatus,
  buildSelectionEnvelope,
  runStatusSelection,
  formatSelectionSource,
  planStatusSelection
};
