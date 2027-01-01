// Rubrical Works (c) 2026
/**
 * @framework-script 0.134.0
 * @description Dispositions of Construction/Test-Plans/ sources by lookup, for
 *   the ingest pass of construction-sweep.js (#4751). The file name tells a
 *   release plan, judged from the release tags, from a feature plan, judged from
 *   the issues it references.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

'use strict';

const { execFileSync } = require('child_process');
const { fencedLines } = require('./charter-template.js');
const { normalizeEol } = require('./normalize-eol.js');

const TIMEOUT_MS = 30000;
// A beta or other prerelease tag is not a release tag.
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
// The close reasons of an issue whose work was dropped, not done.
const DROPPED = Object.freeze(['NOT_PLANNED', 'DUPLICATE']);
// Issues per query: one command line holds the query.
const QUERY_BATCH = 200;
// `#N` with what is written against it. Nine digits stay within a GraphQL Int.
const REFERENCE = /([\w./&-]*)#([1-9]\d{0,8})(?!\w)/g;
// What leaves a reference on its own: nothing, punctuation or a word and its
// hyphen, as in `post-#3`.
const STANDS_ALONE = /^[./-]*$|-$/;
const REPOSITORY = /^[\w-]+\/[\w.-]+$/;
// Where an in-page anchor sits: a link destination, a reference definition or an
// href. It is told by that place, whatever follows its `#`.
const ANCHOR_PLACES = Object.freeze([
  /(\]\([ \t]*<?)[^)\s>]*#[^)\s>]*/g,
  /^( {0,3}\[[^\]\n]+\]:[ \t]*<?)[^\s>]*#[^\s>]*(?=>?[ \t]*(?:$|["'(]))/gm,
  /(\bhref[ \t]*=[ \t]*["'])[^"'\n]*#[^"'\n]*/gi,
]);
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)\]>]*/gi;
// The three name forms of a release plan; any other test plan is a feature plan.
const RELEASE_PLAN = /^(?:(v\d+\.\d+\.\d+)-(?:release-)?test-plan|test-plan-(v\d+\.\d+\.\d+))\.md$/;

/**
 * @param {string} source  A Test-Plans/ file name, without a directory.
 * @returns {string|null}  The version a release plan names, as `vX.Y.Z`; null for
 *   a feature plan.
 */
function releaseVersion(source) {
  const found = RELEASE_PLAN.exec(source);
  return found ? found[1] || found[2] : null;
}

/** The default runners: `command` in `root`, its output returned; a failure throws. */
const runner = (command) => (root, args) => execFileSync(command, args, {
  cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: TIMEOUT_MS,
});

/** What a failed command said first. */
const firstLine = (error) => String(error.stderr || error.message).trim().split(/\r?\n/)[0];

/**
 * The release tags of the repository in `root`, or why none could be read. A
 * clone that fetched no tags answers like a repository that has none, so an
 * empty answer is not judged either.
 */
function releaseTags(root, git) {
  let tags;
  try {
    tags = git(root, ['tag', '--list']).split(/\r?\n/).filter(Boolean);
  } catch (error) {
    return { notJudged: `git tag cannot be read: ${firstLine(error)}` };
  }
  if (tags.length === 0) return { notJudged: 'No git tags to read; a clone may not have fetched them.' };
  return { releases: tags.filter((tag) => RELEASE_TAG.test(tag)) };
}

const parts = (version) => version.slice(1).split('.').map(Number);

/** Whether `version` is a later release than `than`, both `vX.Y.Z`. */
function isLater(version, than) {
  const [a, b] = [parts(version), parts(than)];
  const at = a.findIndex((n, i) => n !== b[i]);
  return at >= 0 && a[at] > b[at];
}

function releaseDisposition(version, releases) {
  if (releases.includes(version)) return 'Resolved';
  return releases.some((tag) => isLater(tag, version)) ? 'OBE' : 'Active';
}

/**
 * The `#N` references of a plan's text, outside its code blocks, link targets and
 * URLs; `repo` is the `owner/repo` one is written against, lower case.
 */
function issueReferences(text) {
  const lines = normalizeEol(text).split('\n');
  const fenced = fencedLines(lines);
  const shown = lines.filter((_line, i) => !fenced[i]).join('\n');
  const prose = ANCHOR_PLACES.reduce((left, place) => left.replace(place, '$1'), shown).replace(URL_TEXT, ' ');
  return [...prose.matchAll(REFERENCE)].flatMap(([, before, digits]) => {
    const number = Number(digits);
    if (STANDS_ALONE.test(before)) return [{ number }];
    // Anything else against it, as in `C#3`, is no reference.
    return REPOSITORY.test(before) ? [{ number, repo: before.toLowerCase() }] : [];
  });
}

/** The `repository` object of one query; throws when gh did not answer all of it. */
function queryRepository(root, query, gh) {
  let stdout;
  let failure;
  try {
    stdout = gh(root, ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `query=${query}`]);
  } catch (error) {
    // gh exits 1 when one number is no issue, with the others on stdout.
    failure = error;
    ({ stdout } = error);
  }
  let body;
  try {
    body = JSON.parse(stdout);
  } catch {
    throw failure ?? new Error('gh answered with something other than JSON');
  }
  // Only NOT_FOUND says an issue is missing; any other error leaves it unknown.
  const withheld = body?.errors?.find((error) => error.type !== 'NOT_FOUND');
  const repository = body?.data?.repository;
  if (withheld || !repository) {
    throw new Error((withheld ?? body?.errors?.[0])?.message || body?.message || 'gh answered with no repository');
  }
  return repository;
}

/**
 * The state and close reason of each of `numbers` that is an issue of the
 * repository in `root`, and that repository's own `owner/repo`, lower case; or
 * why gh could not say.
 */
function lookupIssues(root, numbers, gh) {
  const issues = new Map();
  let repo;
  for (let at = 0; at < numbers.length; at += QUERY_BATCH) {
    const batch = numbers.slice(at, at + QUERY_BATCH);
    const fields = batch.map((n) => `i${n}: issue(number: ${n}) { state stateReason(enableDuplicate: true) }`).join(' ');
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { nameWithOwner ${fields} } }`;
    try {
      const repository = queryRepository(root, query, gh);
      repo = repository.nameWithOwner.toLowerCase();
      for (const n of batch) if (repository[`i${n}`]) issues.set(n, repository[`i${n}`]);
    } catch (error) {
      return { notJudged: `gh is unavailable: ${firstLine(error)}` };
    }
  }
  return { repo, issues };
}

/** The disposition the referenced issues give; with none, the model judges the plan. */
function featureDisposition(issues) {
  if (issues.length === 0) return { judge: true };
  if (issues.some((issue) => issue.state === 'OPEN')) return { disposition: 'Active' };
  return { disposition: issues.some((issue) => DROPPED.includes(issue.stateReason)) ? 'OBE' : 'Resolved' };
}

/**
 * Look up the dispositions of test plans. The release tags are read once, and
 * the issues all the feature plans reference are asked for in one batched query.
 *
 * @param {{source: string, text: string}[]} plans  The plans of a run: file name and content.
 * @param {object} options
 * @param {string} options.root  The project root.
 * @param {(root: string, args: string[]) => string} [options.git]  Runs git.
 * @param {(root: string, args: string[]) => string} [options.gh]  Runs gh.
 * @returns {object[]}  One `{ source, kind, version? }` per plan, in order, with
 *   one of: `disposition`; `judge: true`, a plan with no usable reference, which
 *   the model judges; or `notJudged`, why nothing could be read for it.
 */
function lookupTestPlans(plans, { root, git = runner('git'), gh = runner('gh') }) {
  const read = plans.map(({ source, text }) => {
    const version = releaseVersion(source);
    return { source, version, references: version ? [] : issueReferences(text) };
  });
  const tags = read.some((plan) => plan.version) ? releaseTags(root, git) : null;
  const numbers = [...new Set(read.flatMap((plan) => plan.references.map((r) => r.number)))];
  const found = numbers.length > 0 ? lookupIssues(root, numbers, gh) : null;
  return read.map(({ source, version, references }) => {
    if (version) {
      const result = { source, kind: 'release', version };
      return tags.notJudged
        ? { ...result, notJudged: tags.notJudged }
        : { ...result, disposition: releaseDisposition(version, tags.releases) };
    }
    if (references.length > 0 && found.notJudged) return { source, kind: 'feature', notJudged: found.notJudged };
    // A reference to another repository or to no issue of this one says nothing.
    const issues = references
      .filter((r) => !r.repo || r.repo === found.repo)
      .flatMap((r) => found.issues.get(r.number) ?? []);
    return { source, kind: 'feature', ...featureDisposition(issues) };
  });
}

module.exports = { releaseVersion, lookupTestPlans };
