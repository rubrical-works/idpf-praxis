#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Analyze interdependence between multiple issues.
 * Detects overlap, ordering dependencies, conflicts, and shared criteria
 * using config-driven evaluation dimensions.
 * @checksum sha256:placeholder
 */

const fs = require('fs');
const path = require('path');
const { scanCheckboxes } = require('./lib/checkbox-scan.js');
// Reused, not reimplemented (#2622). scope-drift-check.js holds the only
// declared-scope parser and glob matcher in the deployed tree, and both live
// under .claude/scripts/shared/, so the relative require satisfies the runtime
// dependency contract. A second path matcher here would drift from the one the
// Step 4c gate enforces, and the two disagreeing is worse than either being
// imperfect.
const { parseDeclaredScope, matchesAny } = require('./scope-drift-check.js');
const { loadConcurrency } = require('./lib/derived-artifacts.js');
const { resolveIssueType } = require('./lib/issue-type.js');
// The **Depends on:** parser /work orders by (#3128), reused for Step 3a (#4004).
const { parseDependsOn, orderingEdges, proseEdges, softEdge, addSoftEdges } = require('./lib/depends-on.js');

const CONFIG_PATH = path.resolve(__dirname, '../../metadata/review-interdependence.json');

// Per-call bound on fetchIssueFromGh's `gh issue view` (#4004), the 30 s the
// other shared gh readers use (ci-watch.js, push-ride-alongs.js).
const GH_FETCH_TIMEOUT_MS = 30000;

// Mirrors declaredScope.creationTerms in review-interdependence.json (#2622).
// Held in code as well as config because an empty term list does not fail — it
// silently degrades every declared-scope finding to "no directional signal",
// which reads exactly like a pair with no real dependency. A default that
// disappears when the config does is worse than no default at all.
const DEFAULT_CREATION_TERMS = [
  'create', 'creates', 'creating',
  'add', 'adds', 'adding',
  'new file',
  'introduce', 'introduces',
  'provide', 'provides',
  'export', 'exports'
];

/**
 * Load interdependence configuration.
 * @returns {object} Config object with dimensions
 */
function loadConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    // A file that parses but carries no dimensions is as unusable as one that
    // does not parse — treat it the same rather than letting callers reach into
    // `undefined.overlap`.
    if (parsed && parsed.dimensions) return parsed;
  } catch {
    // fall through to the built-in defaults
  }
  return {
    dimensions: {
      overlap: { enabled: true, severity: 'warning' },
      ordering: { enabled: true, severity: 'info', orderingPatterns: {} },
      conflicts: { enabled: true, severity: 'error', conflictPatterns: {} },
      sharedCriteria: { enabled: true, severity: 'info', similarityThreshold: 0.6 },
      declaredScope: { enabled: true, severity: 'warning', creationTerms: DEFAULT_CREATION_TERMS }
    }
  };
}

/**
 * A dotted version, with or without a leading `v` and a `-`/`+` suffix
 * (`0.110.0`, `v1.2.3-beta.1`) — never a file reference (#3256). Checked
 * without a nested-quantifier regex, which the security lint rejects.
 */
function isVersionLike(token) {
  const core = token.replace(/^v/, '').split(/[-+]/)[0];
  const parts = core.split('.');
  return parts.length >= 2 && parts.every((p) => /^\d+$/.test(p));
}

/**
 * Extract meaningful tokens from issue text for comparison.
 * Extracts file paths, component names, and significant words.
 */
function extractTokens(text) {
  if (!text) return { files: [], words: [], acs: [] };
  const lower = text.toLowerCase();

  // Extract file-like references (word.ext or path/word). The extension must
  // start with a letter, and a version-shaped token is dropped outright
  // (#3256): `0.110.0` and `v0.110.0` matched `\.\w{1,4}`, so every pair of
  // bugs filed on one release "shared a file" and add/remove keywords anywhere
  // escalated them to severity-error conflicts. Read from the original text so
  // a finding names the file as the issue spells it (#4358); one entry per
  // file regardless of case, the first spelling kept.
  const filePattern = /[\w./-]+\.[a-z]\w{0,3}/gi;
  const seenFiles = new Set();
  const files = (text.match(filePattern) || []).filter((f) => {
    const key = f.toLowerCase();
    if (key.startsWith('e.g') || key.startsWith('i.e') || f.length <= 3 || isVersionLike(key) || seenFiles.has(key)) return false;
    seenFiles.add(key);
    return true;
  });

  // Extract significant words (5+ chars, not common English)
  const stopWords = new Set(['about', 'above', 'after', 'again', 'being', 'below',
    'between', 'could', 'during', 'every', 'first', 'found', 'given', 'great',
    'having', 'issue', 'issues', 'might', 'never', 'other', 'quite', 'scope',
    'shall', 'should', 'since', 'still', 'their', 'there', 'these', 'thing',
    'think', 'those', 'three', 'under', 'until', 'using', 'value', 'where',
    'which', 'while', 'would', 'added', 'based', 'check', 'defined', 'ensure',
    'existing', 'format', 'proposed', 'solution', 'description', 'enhancement',
    'criteria', 'acceptance']);
  const wordPattern = /\b[a-z][a-z-]{4,}\b/g;
  const words = [...new Set((lower.match(wordPattern) || []).filter(w => !stopWords.has(w)))];

  // Extract acceptance criteria lines. #2600: reads through the shared
  // fence-aware scanner, so criteria a body merely *quotes* no longer enter
  // cross-issue overlap comparison and report two unrelated issues as
  // interdependent. The old pattern was not even line-anchored, so a `- [ ]`
  // appearing mid-sentence matched too.
  const acs = scanCheckboxes(text).map((box) => box.text.toLowerCase());

  return { files, words, acs };
}

/**
 * Compute Jaccard similarity between two sets.
 */
function jaccardSimilarity(setA, setB) {
  if (setA.length === 0 && setB.length === 0) return 0;
  const a = new Set(setA);
  const b = new Set(setB);
  const intersection = [...a].filter(x => b.has(x)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : intersection / union;
}

/**
 * The files two issues share, for the overlap and conflicts dimensions (#4358).
 *
 * When both issues declare Files to modify, only the paths both declare count,
 * as for ordering (#4199): a file one issue merely cites in its prose — the
 * location of a review finding, say — is not scope it changes. The file tokens
 * found anywhere in the title and body are the fallback for a pair where
 * either issue declares nothing, the only signal such a pair has.
 *
 * @returns {{ files: string[], declared: boolean }}
 */
function sharedFilesOf(i, j, tokens, declared) {
  if (declared[i].length > 0 && declared[j].length > 0) {
    return { files: sharedDeclaredPaths(declared[i], declared[j]), declared: true };
  }
  const lowerJ = new Set(tokens[j].files.map(f => f.toLowerCase()));
  return { files: tokens[i].files.filter(f => lowerJ.has(f.toLowerCase())), declared: false };
}

/**
 * Detect scope overlap between issue pairs.
 */
function detectOverlap(issues, tokens, config) {
  const findings = [];
  const severity = (config.dimensions.overlap && config.dimensions.overlap.severity) || 'warning';
  const declared = issues.map((iss) => declaredPathsOf(iss.body));

  for (let i = 0; i < issues.length; i++) {
    for (let j = i + 1; j < issues.length; j++) {
      const a = tokens[i];
      const b = tokens[j];

      // File overlap
      const shared = sharedFilesOf(i, j, tokens, declared);
      const sharedFiles = shared.files;
      if (sharedFiles.length > 0) {
        findings.push({
          dimension: 'overlap',
          issues: [issues[i].number, issues[j].number],
          severity,
          evidence: `Shared files/modules: ${sharedFiles.join(', ')}`
        });
      }

      // Significant word overlap (high Jaccard = similar scope). Two issues
      // that both declare their files and share none are disjoint by their own
      // declaration; common wording does not relate them (#4358).
      if (sharedFiles.length === 0 && !shared.declared) {
        const wordSim = jaccardSimilarity(a.words, b.words);
        if (wordSim > 0.3) {
          const shared = a.words.filter(w => b.words.includes(w)).slice(0, 5);
          findings.push({
            dimension: 'overlap',
            issues: [issues[i].number, issues[j].number],
            severity,
            evidence: `High scope similarity (${(wordSim * 100).toFixed(0)}%): shared terms — ${shared.join(', ')}`
          });
        }
      }
    }
  }
  return findings;
}

// Issue types that are never a fix, whatever their title or body says (#4003).
// An enhancement body routinely mentions "bug" or "fixed"; reading that as a
// fix made both sides of a bug/enhancement pair fixes, so no order was derived.
const NEVER_FIX_TYPES = new Set(['enhancement', 'story', 'epic', 'proposal', 'prd', 'test-plan']);

/**
 * Whether an issue counts as a fix for the fix-first ordering pattern (#4003).
 *
 * The type decides first: `bug` is a fix, a NEVER_FIX_TYPES type is not. Only
 * an issue whose type says nothing (`generic`, absent) falls back to the text,
 * and then a fixFirst term must match as a word, optionally inflected (`fixes`,
 * `crashed`, `errors` still count) — a word that merely contains a term
 * (`prefix`, `debug`, `fixture`) no longer does. refactorFirst, schemaFirst and
 * removeAfter keep their substring matching (out of scope for #4003).
 *
 * @param {{type?: string}} issue
 * @param {string} text - lowercased title + body
 * @param {string[]} terms - fixFirst terms
 * @returns {boolean}
 */
function isFixIssue(issue, text, terms) {
  const type = issue && issue.type;
  if (type === 'bug') return true;
  if (NEVER_FIX_TYPES.has(type)) return false;
  return terms.some(t => wholeWord(t).test(text));
}

/**
 * A case-insensitive matcher for one term as a word, regex-escaped, allowing
 * the regular inflections (s, es, d, ed, ing) so `fixes` and `crashed` match
 * while `fixture` and `prefix` do not.
 */
function wholeWord(term) {
  const escaped = String(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('\\b' + escaped + '(?:s|es|d|ed|ing)?\\b', 'i');
}

/**
 * An issue's authored Files to modify, forward slashes (#4199), in the case the
 * author wrote them: findings name them so (#4358), and every comparison
 * lowercases its own copies.
 */
function declaredPathsOf(body) {
  return (parseDeclaredScope(body || '').authoredPaths || []).map((p) => String(p).replace(/\\/g, '/'));
}

/**
 * Declared paths two issues share, as `a` spells them. A declared directory
 * (trailing `/`) covers the paths under it, and a declared glob covers the
 * paths it matches, read as scope-drift-check.js reads `**Files to modify:**`.
 * Compared case-insensitively.
 */
function sharedDeclaredPaths(a, b) {
  const covers = (x, y) => (x.endsWith('/') && y.startsWith(x)) || matchesAny(y, [x]);
  const lowerB = b.map((q) => q.toLowerCase());
  return [...new Set(a.filter((p) => {
    const lp = p.toLowerCase();
    return lowerB.some((q) => covers(lp, q) || covers(q, lp));
  }))];
}

/**
 * Detect ordering dependencies between issue pairs that share a declared file.
 */
function detectOrdering(issues, tokens, config) {
  const findings = [];
  const declared = issues.map((iss) => declaredPathsOf(iss.body));
  const severity = (config.dimensions.ordering && config.dimensions.ordering.severity) || 'info';
  const patterns = (config.dimensions.ordering && config.dimensions.ordering.orderingPatterns) || {};

  for (let i = 0; i < issues.length; i++) {
    for (let j = i + 1; j < issues.length; j++) {
      const bodyA = (issues[i].body || '').toLowerCase();
      const bodyB = (issues[j].body || '').toLowerCase();
      const titleA = (issues[i].title || '').toLowerCase();
      const titleB = (issues[j].title || '').toLowerCase();
      const textA = titleA + ' ' + bodyA;
      const textB = titleB + ' ' + bodyB;

      // Ordering only matters between related issues, and related means a
      // DECLARED file in common (#4199). Shared prose words and files merely
      // named in the text once qualified a pair: on /review-issue 4147 4104
      // 4091 4085 three common words plus refactor vocabulary ordered four
      // bugs that declare no file in common. A dependency from commits is
      // derived separately (depends-on.js commit-edges, rule 09 Step 2a-vii).
      const sharedDeclared = sharedDeclaredPaths(declared[i], declared[j]);
      if (sharedDeclared.length === 0) continue;

      // Refactor-first pattern: if one refactors and the other adds features
      const refactorTerms = patterns.refactorFirst || [];
      const aRefactors = refactorTerms.some(t => textA.includes(t));
      const bRefactors = refactorTerms.some(t => textB.includes(t));

      if (aRefactors && !bRefactors) {
        findings.push({
          dimension: 'ordering',
          issues: [issues[i].number, issues[j].number],
          severity,
          evidence: `#${issues[i].number} refactors shared scope — should precede #${issues[j].number}`
        });
      } else if (bRefactors && !aRefactors) {
        findings.push({
          dimension: 'ordering',
          issues: [issues[j].number, issues[i].number],
          severity,
          evidence: `#${issues[j].number} refactors shared scope — should precede #${issues[i].number}`
        });
      }

      // Fix-first pattern
      const fixTerms = patterns.fixFirst || [];
      const aFixes = isFixIssue(issues[i], textA, fixTerms);
      const bFixes = isFixIssue(issues[j], textB, fixTerms);

      if (aFixes && !bFixes) {
        findings.push({
          dimension: 'ordering',
          issues: [issues[i].number, issues[j].number],
          severity,
          evidence: `#${issues[i].number} fixes shared component — should precede #${issues[j].number}`
        });
      } else if (bFixes && !aFixes) {
        findings.push({
          dimension: 'ordering',
          issues: [issues[j].number, issues[i].number],
          severity,
          evidence: `#${issues[j].number} fixes shared component — should precede #${issues[i].number}`
        });
      }
    }
  }
  return findings;
}

/**
 * The project's declared accumulator paths, lowercased (#3326).
 *
 * Read through derived-artifacts.js, the one read path for the concurrency
 * block. An absent, unreadable or rejected block yields none, so every shared
 * path is compared exactly as before.
 *
 * @param {string} cwd - Project root
 * @returns {string[]}
 */
function loadAccumulatorPaths(cwd) {
  try {
    return loadConcurrency(cwd).accumulators.map((a) => String(a.path).replace(/\\/g, '/').toLowerCase());
  } catch {
    return [];
  }
}

/**
 * Whether an extracted file token names a declared accumulator — the full
 * path, or the bare filename a body often uses instead.
 */
function isAccumulatorToken(token, accumulatorPaths) {
  const t = token.toLowerCase().replace(/^\.\//, '');
  return accumulatorPaths.some((p) => p === t || p.endsWith('/' + t));
}

/**
 * Detect conflicts between issue pairs.
 *
 * A declared accumulator is SKIPPED, not downgraded (#3326): the json-merge
 * driver unions its records by key, so two issues that both add and remove
 * entries in it merge without a conflict. Every issue that minimizes a source
 * declares minimize-targets.json; even an info-level finding for each such pair
 * would bury the conflicts that are real.
 */
function detectConflicts(issues, tokens, config, accumulatorPaths = []) {
  const findings = [];
  const severity = (config.dimensions.conflicts && config.dimensions.conflicts.severity) || 'error';
  const addRemove = (config.dimensions.conflicts &&
    config.dimensions.conflicts.conflictPatterns &&
    config.dimensions.conflicts.conflictPatterns.addRemove) || { add: [], remove: [] };
  const declared = issues.map((iss) => declaredPathsOf(iss.body));

  for (let i = 0; i < issues.length; i++) {
    for (let j = i + 1; j < issues.length; j++) {
      const textA = ((issues[i].title || '') + ' ' + (issues[i].body || '')).toLowerCase();
      const textB = ((issues[j].title || '') + ' ' + (issues[j].body || '')).toLowerCase();

      // Check shared scope first: declared paths when both declare (#4358)
      const sharedFiles = sharedFilesOf(i, j, tokens, declared).files.filter(f =>
        !isAccumulatorToken(f, accumulatorPaths));
      if (sharedFiles.length === 0) continue;

      // Add/remove conflict: one adds to a file, the other removes it
      const aAdds = addRemove.add.some(t => textA.includes(t));
      const aRemoves = addRemove.remove.some(t => textA.includes(t));
      const bAdds = addRemove.add.some(t => textB.includes(t));
      const bRemoves = addRemove.remove.some(t => textB.includes(t));

      if ((aAdds && bRemoves) || (aRemoves && bAdds)) {
        findings.push({
          dimension: 'conflicts',
          issues: [issues[i].number, issues[j].number],
          severity,
          evidence: `Potential add/remove conflict on shared files: ${sharedFiles.join(', ')}`
        });
      }
    }
  }
  return findings;
}

/**
 * Detect shared acceptance criteria across issues.
 */
function detectSharedCriteria(issues, tokens, config) {
  const findings = [];
  const severity = (config.dimensions.sharedCriteria && config.dimensions.sharedCriteria.severity) || 'info';
  const threshold = (config.dimensions.sharedCriteria && config.dimensions.sharedCriteria.similarityThreshold) || 0.6;

  for (let i = 0; i < issues.length; i++) {
    for (let j = i + 1; j < issues.length; j++) {
      const acsA = tokens[i].acs;
      const acsB = tokens[j].acs;

      for (const acA of acsA) {
        for (const acB of acsB) {
          const wordsA = acA.split(/\s+/).filter(w => w.length > 3);
          const wordsB = acB.split(/\s+/).filter(w => w.length > 3);
          const sim = jaccardSimilarity(wordsA, wordsB);
          if (sim >= threshold) {
            findings.push({
              dimension: 'sharedCriteria',
              issues: [issues[i].number, issues[j].number],
              severity,
              evidence: `Similar AC: "${acA.slice(0, 60)}..." ↔ "${acB.slice(0, 60)}..."`
            });
            break; // One match per pair per AC is enough
          }
        }
      }
    }
  }
  return findings;
}

// ─── Declared-Scope Ordering (#2622) ───

/**
 * Test whether two declared scopes intersect.
 *
 * Checked in both directions because a glob may be declared by either side: an
 * issue declaring `CommandsSrc/*.md` collides with one declaring
 * `CommandsSrc/fw-gap-analysis.md` regardless of which is listed first. This is
 * the exact pair the engine missed when it compared body mentions instead —
 * `CommandsSrc/*.md` never appears as prose in the other issue.
 *
 * @param {string[]} pathsA
 * @param {string[]} pathsB
 * @returns {string[]} concrete paths on which the two scopes intersect
 */
function intersectDeclaredScopes(pathsA, pathsB) {
  const hits = new Set();
  for (const p of pathsA) {
    if (matchesAny(p, pathsB)) hits.add(p);
  }
  for (const p of pathsB) {
    if (matchesAny(p, pathsA)) hits.add(p);
  }
  return [...hits].sort();
}

/**
 * Test whether an issue's body claims to CREATE one of the shared paths.
 *
 * Line-scoped on purpose: a creation verb anywhere in a long body says nothing
 * about the shared file specifically. Requiring the verb and the path on the
 * same line keeps the signal deterministic and reviewable, at the cost of
 * missing creations phrased across a line break — the conservative direction,
 * since a missed provider yields "no directional signal" rather than a
 * confidently wrong order.
 *
 * @param {string} body
 * @param {string[]} sharedPaths
 * @param {string[]} creationTerms
 * @returns {boolean}
 */
function declaresCreationOf(body, sharedPaths, creationTerms) {
  if (!body || creationTerms.length === 0) return false;
  const lines = body.split('\n');
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (!creationTerms.some(t => lower.includes(t))) continue;
    for (const p of sharedPaths) {
      if (line.includes(p) || matchesAny(p, [line.trim()])) return true;
    }
  }
  return false;
}

/**
 * Whether a declared path can be one an issue creates (#4358): it resolves
 * inside the working tree and nothing exists there yet. The path comes from an
 * issue body, so one that escapes the tree (`..`, absolute) is never probed —
 * and never read as a creation.
 *
 * A glob (`*`, `?`, `[`, `{`) is never creatable either (#4380): it never
 * exists as a literal file, so the existence probe would always call it
 * creatable, and a creation verb on its line would assert a provider.
 *
 * @param {string} declaredPath
 * @param {string} cwd
 * @returns {boolean}
 */
function isCreatable(declaredPath, cwd) {
  if (/[*?[{]/.test(declaredPath)) return false;
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, declaredPath);
  const rel = path.relative(root, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return !fs.existsSync(resolved);
}

/**
 * Detect ordering dependencies from DECLARED scope rather than body mentions.
 *
 * Emits `dimension: 'ordering'` so the findings feed computeSuggestedOrder,
 * tagged `source: 'declared-scope'` so a report can tell them apart from the
 * prose-derived ones.
 *
 * Direction is derived only when one issue claims to create a shared path and
 * the other does not — provider before consumer. With no such signal the
 * collision is still reported, and the evidence says the direction was not
 * derivable rather than presenting the numeric tie-break as a dependency.
 * Given the measured miss rate of the surrounding engine, an ordering asserted
 * with more confidence than the evidence supports is worse than one that
 * declines to assert.
 *
 * A shared path that already exists in the working tree is never "created"
 * (#4358): a creation verb on its line is prose wording — "add a case to
 * `x.test.js`" — and reading it as a new file asserted a provider that is not
 * one.
 *
 * @param {Array<{number: number, body?: string}>} issues - sorted by number
 * @param {object} config
 * @param {string} [cwd] - working tree the shared paths are checked against
 * @returns {Array<object>} ordering findings
 */
function detectDeclaredScopeOrdering(issues, config, cwd = process.cwd()) {
  const dimension = (config && config.dimensions && config.dimensions.declaredScope) || {};
  if (dimension.enabled === false) return [];

  const severity = dimension.severity || 'warning';
  // Falls back to the built-in list rather than to []. An empty list does not
  // error; it turns every pair into "no directional signal", which is
  // indistinguishable from a genuine absence of dependency.
  const configured = Array.isArray(dimension.creationTerms) && dimension.creationTerms.length > 0
    ? dimension.creationTerms
    : DEFAULT_CREATION_TERMS;
  const creationTerms = configured.map(t => t.toLowerCase());

  // parseDeclaredScope reads `**Files to modify:**` / `**Files:**`, falling back
  // to a prior `### Files Changed` history. An issue that declares nothing
  // contributes nothing: absence of a declaration is not evidence of disjoint
  // scope, and inferring a collision from prose is what the other dimensions do.
  const scopes = issues.map(i => parseDeclaredScope(i.body || '').paths);

  const findings = [];
  for (let i = 0; i < issues.length; i++) {
    for (let j = i + 1; j < issues.length; j++) {
      if (scopes[i].length === 0 || scopes[j].length === 0) continue;

      const shared = intersectDeclaredScopes(scopes[i], scopes[j]);
      if (shared.length === 0) continue;

      const creatable = shared.filter(p => isCreatable(p, cwd));
      const aCreates = declaresCreationOf(issues[i].body, creatable, creationTerms);
      const bCreates = declaresCreationOf(issues[j].body, creatable, creationTerms);

      const pathList = shared.join(', ');
      if (aCreates && !bCreates) {
        findings.push({
          dimension: 'ordering',
          source: 'declared-scope',
          issues: [issues[i].number, issues[j].number],
          severity,
          evidence: `#${issues[i].number} creates declared scope ${pathList} that #${issues[j].number} also declares — provider should precede consumer`
        });
      } else if (bCreates && !aCreates) {
        findings.push({
          dimension: 'ordering',
          source: 'declared-scope',
          issues: [issues[j].number, issues[i].number],
          severity,
          evidence: `#${issues[j].number} creates declared scope ${pathList} that #${issues[i].number} also declares — provider should precede consumer`
        });
      } else {
        findings.push({
          dimension: 'ordering',
          source: 'declared-scope',
          // No derived direction: computeSuggestedOrder must not read the
          // numeric order of `issues` as a precedence (#4003).
          directional: false,
          issues: [issues[i].number, issues[j].number],
          severity,
          evidence: `#${issues[i].number} and #${issues[j].number} both declare ${pathList} — collision on declared scope, no directional signal (order shown is the numeric tie-break, not a derived dependency)`
        });
      }
    }
  }
  return findings;
}

// ─── Declared Dependencies (#4004) ───

/**
 * Read each member's `**Depends on:**` line and split its references into
 * dependencies on other members and dependencies outside the reviewed set.
 *
 * Parsed by depends-on.js — the parser `/work` orders by (#3128) — so the
 * review and the work order read the same line the same way. Parsed without a
 * member set, so an outside reference is an edge here rather than a
 * `non-member` rejection; the split against the set happens below.
 *
 * @param {Array<{number: number, body?: string}>} issues - sorted by number
 * @param {object} config
 * An entry that cannot be read — malformed (`#abc`, `Story 1.1`, a bare
 * number), an empty value or a self-reference — yields no edge and is carried
 * in `unreadable` (#4015): dropping it would make an unreadable dependency
 * look like none, the rule depends-on.js states. Such an entry still orders
 * when /work would order by it (#4278): one led by a member's number, or a
 * member named only in the prose after the list (unless that would close a
 * cycle), gives an ordering finding whose evidence says which it was.
 *
 * @returns {{ findings: Array<object>, external: Array<{issue: number, dependsOn: number}>, unreadable: Array<{issue: number, entry: string, reason: string}> }}
 */
function detectDeclaredDependencies(issues, config) {
  const severity = (config.dimensions.ordering && config.dimensions.ordering.severity) || 'info';
  const members = new Set(issues.map(i => i.number));
  const findings = [];
  const external = [];
  const unreadable = [];
  // #4278: ordering reads the edges /work orders by (topo-order.js): the
  // list's edges, a malformed entry led by a member (orderingEdges), and a
  // member named only in the prose after the list (proseEdges), in the
  // direction its sentence states, unless that would close a cycle
  // (addSoftEdges). The entries stay in `unreadable`.
  const edges = {};
  const listed = {};
  const soft = [];
  for (const issue of issues) {
    const parsed = parseDependsOn(issue.body || '', { self: issue.number });
    for (const bad of parsed.invalid) {
      unreadable.push({ issue: issue.number, entry: bad.entry, reason: bad.reason });
    }
    for (const dep of parsed.edges) {
      if (!members.has(dep)) external.push({ issue: issue.number, dependsOn: dep });
    }
    listed[issue.number] = parsed.edges;
    edges[issue.number] = orderingEdges(parsed, issue.number).filter(n => members.has(n));
    soft.push([issue.number, proseEdges(parsed).filter(([t]) => members.has(t))]);
  }
  const hard = Object.fromEntries(Object.entries(edges).map(([n, deps]) => [n, [...deps]]));
  // #4285: a prose edge runs the way its sentence states; a reverse one
  // (`#C depends on this issue`) has the named member wait on this one.
  const reverseFrom = new Set();
  for (const [n, targets] of soft) {
    for (const [t, direction] of targets) if (direction === 'reverse') reverseFrom.add(`${t}<${n}`);
  }
  // A prose edge skipped because it would close a cycle is said, as /work
  // warns it (addSoftEdges returns one warning per skip): its unreadable
  // entry names why it orders nothing.
  if (addSoftEdges(edges, soft).length > 0) {
    for (const [n, targets] of soft) {
      for (const [t, direction] of targets) {
        const [waiter, waitedOn] = softEdge(n, t, direction);
        if (edges[waiter].includes(waitedOn)) continue;
        const u = unreadable.find(x => x.issue === n && x.entry === `#${t}` && x.reason === 'named only in prose');
        if (u) u.reason = `named only in prose — ordering #${waiter} after #${waitedOn} would form a cycle, so it is not applied`;
      }
    }
  }
  for (const issue of issues) {
    for (const dep of edges[issue.number]) {
      const how = listed[issue.number].includes(dep)
        ? `declares **Depends on:** #${dep}`
        : hard[issue.number].includes(dep)
          ? `declares **Depends on:** #${dep} in an unreadable entry`
          : reverseFrom.has(`${issue.number}<${dep}`)
            ? `is named in #${dep}'s **Depends on:** prose as depending on it`
            : `names #${dep} in the prose of its **Depends on:** line`;
      findings.push({
        dimension: 'ordering',
        source: 'declared',
        issues: [dep, issue.number],
        severity,
        evidence: `#${issue.number} ${how} — #${dep} should precede #${issue.number}`
      });
    }
  }
  return { findings, external, unreadable };
}

/**
 * Compute suggested ordering from ordering findings.
 *
 * Declared dependencies (`source: 'declared'`, #4004) are hard constraints: the
 * order is a topological sort over them, so no inferred signal can put a member
 * ahead of an issue it declares it depends on. Among the members free to go
 * next, inferred signals rank them — more "precedes" entries first — with the
 * issue number breaking ties. A declared cycle leaves no member ready: the
 * inferred ranking picks one to break it, and the cycle's remaining edges are
 * honored after it, so every member is placed exactly once.
 */
function computeSuggestedOrder(issues, orderingFindings) {
  const issueNums = issues.map(i => i.number);
  if (orderingFindings.length === 0) return issueNums;

  // Inferred precedence map: precedes[a] = set of issues a should come before
  const precedes = {};
  // Declared constraints: blockers[b] = members that must precede b
  const blockers = {};
  for (const n of issueNums) blockers[n] = new Set();
  for (const f of orderingFindings) {
    // A collision with no derived direction lists its issues in numeric order;
    // counting that as a precedence ties it against a real one (#4003).
    if (f.directional === false) continue;
    if (f.issues.length < 2) continue;
    const [first, second] = f.issues;
    if (f.source === 'declared') {
      if (blockers[second] && first !== second) blockers[second].add(first);
      continue;
    }
    if (!precedes[first]) precedes[first] = new Set();
    precedes[first].add(second);
  }

  const rank = (a, b) => {
    const aScore = precedes[a] ? precedes[a].size : 0;
    const bScore = precedes[b] ? precedes[b].size : 0;
    return bScore - aScore || a - b; // Tie-break by issue number
  };

  const order = [];
  const placed = new Set();
  while (order.length < issueNums.length) {
    const ready = issueNums.filter(n => !placed.has(n) && [...blockers[n]].every(b => placed.has(b)));
    // A declared cycle leaves nothing ready: rank what remains instead.
    const pool = ready.length > 0 ? ready : issueNums.filter(n => !placed.has(n));
    const next = pool.sort(rank)[0];
    order.push(next);
    placed.add(next);
  }
  return order;
}

/**
 * Check whether an issue's labels make it eligible for interdependence analysis.
 * Reads typeFilter from config. Excluded labels take precedence over eligible.
 *
 * Eligibility is evaluated against the issue's OWN labels (#2622). That is what
 * lets an epic's sub-issues be analyzed while the epic itself stays out: a
 * sub-issue carries `story`/`bug`/`enhancement`, the tracker carries `epic`, and
 * `excluded` still wins. Admitting `story` therefore needs no change to
 * `excluded` — removing `epic` from it would make epics analyzable as SUBJECTS,
 * which is the one thing the sub-issue ordering path must not do.
 *
 * Accepts BOTH label shapes (#2682): plain strings (`['story']`) and the
 * `{name}` objects `review-preamble.js` emits (`[{name:'story'}]`). The object
 * shape is what `/review-issue` Step 3a's documented source actually produces,
 * and the original identity comparison silently returned `false` for it — a
 * value indistinguishable from a correct `proposal`/`epic` exclusion, so every
 * multi-issue review skipped Step 3a and reported nothing rather than erroring.
 *
 * @param {Array<string|{name: string}>} labels - Label names, or `{name}` objects
 * @returns {boolean} true if the issue is eligible
 */
function isEligibleForInterdependence(labels) {
  if (!labels || labels.length === 0) return false;
  const names = labels
    .map(l => (typeof l === 'string' ? l : l && typeof l.name === 'string' ? l.name : null))
    .filter(Boolean);
  if (names.length === 0) {
    // Unreadable input is NOT the same as "excluded", and a bare boolean cannot
    // carry that distinction. The warn is the side-channel that makes the
    // difference detectable; without it this reproduces the reported defect one
    // level down, with `false` again standing for two unrelated answers.
    // `[]` never reaches here — no labels is a question with a real answer.
    console.warn(
      '[review-interdependence] isEligibleForInterdependence: no readable label ' +
      'names in input; returning false. Expected string[] or {name:string}[].'
    );
    return false;
  }
  const config = loadConfig();
  // Keep this fallback in sync with review-interdependence.json — a config that
  // fails to load must not silently narrow the filter back.
  const typeFilter = config.typeFilter || { eligible: ['bug', 'enhancement', 'story', 'prd', 'test-plan'], excluded: ['proposal', 'epic'] };
  // Excluded takes precedence
  if (names.some(n => typeFilter.excluded.includes(n))) return false;
  // Must have at least one eligible label
  return names.some(n => typeFilter.eligible.includes(n));
}

/**
 * Analyze interdependence between multiple issues.
 * @param {Array<{number, title, type, labels, body}>} issues
 * @param {{cwd?: string}} [opts] - `cwd` locates framework-config.json, whose
 *   declared accumulators are exempt from the conflicts dimension, and is the
 *   working tree a declared-scope "creates" claim is checked against (#4358)
 * @returns {{ issues: number[], findings: Array, suggestedOrder: number[] }}
 */
function analyzeInterdependence(issues, opts = {}) {
  if (!issues || issues.length < 2) {
    return {
      issues: (issues || []).map(i => i.number),
      findings: [],
      suggestedOrder: (issues || []).map(i => i.number),
      externalDependencies: [],
      unreadableDependencies: []
    };
  }

  const config = loadConfig();

  // Normalize issue order for determinism (sort by number)
  const sorted = [...issues].sort((a, b) => a.number - b.number);

  // Extract tokens for all issues
  const tokens = sorted.map(issue => extractTokens(
    (issue.title || '') + '\n' + (issue.body || '')
  ));

  // Run each enabled dimension
  const findings = [];

  if (config.dimensions.overlap && config.dimensions.overlap.enabled !== false) {
    findings.push(...detectOverlap(sorted, tokens, config));
  }
  if (config.dimensions.ordering && config.dimensions.ordering.enabled !== false) {
    findings.push(...detectOrdering(sorted, tokens, config));
  }
  if (config.dimensions.conflicts && config.dimensions.conflicts.enabled !== false) {
    findings.push(...detectConflicts(sorted, tokens, config, loadAccumulatorPaths(opts.cwd || process.cwd())));
  }
  if (config.dimensions.sharedCriteria && config.dimensions.sharedCriteria.enabled !== false) {
    findings.push(...detectSharedCriteria(sorted, tokens, config));
  }
  // Declared scope (#2622). Runs unconditionally unless explicitly disabled —
  // unlike the four above, an absent config entry still enables it, so a
  // deployed project on an older config file gains the dimension rather than
  // silently losing the collision detection it was added for.
  findings.push(...detectDeclaredScopeOrdering(sorted, config, opts.cwd || process.cwd()));
  // Declared **Depends on:** (#4004). Always read: it is the author's own
  // statement of order, not an inference a project might tune off.
  const declared = detectDeclaredDependencies(sorted, config);
  findings.push(...declared.findings);

  // Compute suggested order
  const orderingFindings = findings.filter(f => f.dimension === 'ordering');
  const suggestedOrder = computeSuggestedOrder(sorted, orderingFindings);

  return {
    issues: sorted.map(i => i.number),
    findings,
    suggestedOrder,
    // Each member's dependency on an issue outside the reviewed set (#4004).
    // Not a finding — no pair inside the set is involved — and its state needs
    // a fetch, which runInterdependenceStep does.
    externalDependencies: declared.external,
    // Each member's **Depends on:** entry that could not be read (#4015): no
    // edge, but named, so the member never reads as having no dependency.
    unreadableDependencies: declared.unreadable
  };
}

// ─── Step 3a in the parent of a concurrent multi-issue review (#3809) ───

/**
 * Why a non-reviewed result stays out of Step 3a, keyed by its `outcome`.
 * The inline path never analyzes these members either: an errored or
 * redirected issue, or one that exited early, produced no review this run.
 */
function exclusionReason(result) {
  switch (result.outcome) {
    case 'error':
      return `error: ${result.error || 'unknown error'}`;
    case 'redirect':
      return result.redirect ? `redirected to ${result.redirect}` : 'redirected';
    case 'early-exit':
      return 'early exit (already reviewed)';
    case 'held':
    case 'skipped':
      return result.reason ? `${result.outcome} — ${result.reason}` : result.outcome;
    default:
      return `outcome ${JSON.stringify(result.outcome)}`;
  }
}

/**
 * Select Step 3a's input set from the members' review results.
 *
 * A member is analyzed when its result is `outcome: "reviewed"` (an
 * outcome-less result reads as reviewed, as the result schema does) with a
 * non-null `labelAssigned`. A null label means finalize's swap failed, so the
 * review did not land and the member is excluded, as are errored, malformed,
 * redirected, early-exit, held and skipped members. Each exclusion carries
 * its reason for the roster.
 *
 * @param {Array<object>} results - Member results in typed order
 * @returns {{ included: number[], excluded: Array<{issue: number|null, reason: string}> }}
 */
function selectInterdependenceInput(results) {
  const included = [];
  const excluded = [];
  for (const result of results || []) {
    if (!result || typeof result !== 'object' || !Number.isInteger(result.issue)) {
      excluded.push({ issue: null, reason: 'malformed result' });
      continue;
    }
    const outcome = result.outcome === undefined ? 'reviewed' : result.outcome;
    if (outcome !== 'reviewed') {
      excluded.push({ issue: result.issue, reason: exclusionReason(result) });
      continue;
    }
    if (result.labelAssigned === null || result.labelAssigned === undefined) {
      excluded.push({ issue: result.issue, reason: 'finalize failed (labelAssigned null)' });
      continue;
    }
    if (!included.includes(result.issue)) included.push(result.issue);
  }
  return { included, excluded };
}

/**
 * Fetch one issue's current `{number, title, type, labels, body}` with `gh`.
 * `labels` stays as gh returns it — `{name}` objects, which
 * isEligibleForInterdependence accepts. `type` is resolveIssueType's, the
 * same derivation the review and resolve preambles use.
 *
 * Bounded by GH_FETCH_TIMEOUT_MS (#4004): Step 3a calls it once per member and
 * once per outside dependency, so a hung `gh` must fail rather than stall the
 * run. A timed-out fetch throws; fetchFinalInputs excludes that member and
 * resolveExternalStates reports the dependency's state as `unknown`.
 *
 * @param {number} number
 * @param {{ run?: (cmd: string, args: string[], options: object) => string }} [opts] - test seam
 * @returns {{number: number, title: string, type: string, labels: Array, body: string, state: string}}
 */
function fetchIssueFromGh(number, opts = {}) {
  const run = opts.run || ((cmd, args, options) => require('child_process').execFileSync(cmd, args, options));
  const raw = JSON.parse(run('gh', ['issue', 'view', String(number), '--json', 'number,title,labels,body,state'],
    { encoding: 'utf8', timeout: GH_FETCH_TIMEOUT_MS }));
  return {
    number: raw.number,
    title: raw.title || '',
    type: resolveIssueType(raw),
    labels: raw.labels || [],
    body: raw.body || '',
    // gh reports OPEN / CLOSED; the outside-dependency report reads it (#4004).
    state: typeof raw.state === 'string' ? raw.state.toLowerCase() : 'unknown'
  };
}

/**
 * Attach each outside dependency's state (#4004). A failed fetch, or a fetch
 * with no state, reads `unknown` — the dependency is still named, since
 * dropping it would look like no dependency at all.
 *
 * @param {Array<{issue: number, dependsOn: number}>} external
 * @param {(n: number) => object|Promise<object>} fetchIssue
 * @returns {Promise<Array<{issue: number, dependsOn: number, state: string}>>}
 */
async function resolveExternalStates(external, fetchIssue) {
  const states = new Map();
  const out = [];
  for (const dep of external || []) {
    if (!states.has(dep.dependsOn)) {
      let state = 'unknown';
      try {
        const fetched = await fetchIssue(dep.dependsOn);
        if (fetched && typeof fetched.state === 'string' && fetched.state) state = fetched.state.toLowerCase();
      } catch {
        // stays unknown
      }
      states.set(dep.dependsOn, state);
    }
    out.push({ issue: dep.issue, dependsOn: dep.dependsOn, state: states.get(dep.dependsOn) });
  }
  return out;
}

/**
 * Re-fetch each selected member's final issue for Step 3a.
 *
 * The reviewer result schema carries no body, and a resolve pass may have
 * rewritten the body since the first-pass review, so the parent reads every
 * input fresh. A member whose fetch fails is excluded with the failure named;
 * analyzing it on a stale or absent body would report interdependence the
 * final issue may no longer have.
 *
 * @param {number[]} numbers - Step 3a's selected members
 * @param {(n: number) => object|Promise<object>} fetchIssue
 * @returns {Promise<{ inputs: Array<object>, excluded: Array<{issue: number, reason: string}> }>}
 */
async function fetchFinalInputs(numbers, fetchIssue = fetchIssueFromGh) {
  const inputs = [];
  const excluded = [];
  for (const n of numbers) {
    try {
      const issue = await fetchIssue(n);
      inputs.push({
        number: issue.number,
        title: issue.title,
        type: issue.type,
        labels: issue.labels,
        body: issue.body
      });
    } catch (err) {
      excluded.push({ issue: n, reason: `re-fetch failed: ${err && err.message ? err.message : String(err)}` });
    }
  }
  return { inputs, excluded };
}

/**
 * Run Step 3a once, in the parent, after the run's other phases.
 *
 * Order: the resolve phase settles first (skipped under `--step-wise`, where
 * there is none, so the analysis runs straight after the review phase); then
 * the input set is selected, each member is re-fetched and type-filtered, and
 * analyzeInterdependence is called once. With fewer than two members left the
 * analysis is not called and `skipped` names why.
 *
 * @param {object} args
 * @param {Array<object>} [args.results] - Member results in typed order
 * @param {number[]} [args.numbers] - The members by number instead of results
 *   (#4497): the sequential path's reviewed issues, typed on the CLI
 * @param {() => any} [args.resolvePhase] - Runs the deferred resolve phase
 * @param {boolean} [args.stepWise] - `--step-wise`: no resolve phase
 * @param {(n: number) => object|Promise<object>} [args.fetchIssue]
 * @param {(issues: Array<object>, opts: object) => object} [args.analyze]
 * @param {string} [args.cwd]
 * @returns {Promise<{ analyzed: number[], excluded: Array<{issue: number|null, reason: string}>, analysis: object|null, skipped: string|null, externalDependencies: Array<{issue: number, dependsOn: number, state: string}> }>}
 *   externalDependencies (#4004): each member's **Depends on:** an issue outside the set, its state read through fetchIssue
 *   unreadableDependencies (#4015): each member's **Depends on:** entry that could not be read, `{issue, entry, reason}`
 */
async function runInterdependenceStep({
  results,
  numbers,
  resolvePhase,
  stepWise = false,
  fetchIssue = fetchIssueFromGh,
  analyze = analyzeInterdependence,
  cwd
} = {}) {
  if (!stepWise && typeof resolvePhase === 'function') await resolvePhase();

  const selection = Array.isArray(numbers)
    ? { included: [...new Set(numbers)], excluded: [] }
    : selectInterdependenceInput(results);
  const fetched = await fetchFinalInputs(selection.included, fetchIssue);
  const excluded = [...selection.excluded, ...fetched.excluded];

  const inputs = [];
  for (const issue of fetched.inputs) {
    if (isEligibleForInterdependence(issue.labels)) inputs.push(issue);
    else excluded.push({ issue: issue.number, reason: `ineligible type (${issue.type})` });
  }

  const analyzed = inputs.map((i) => i.number);
  if (inputs.length < 2) {
    return { analyzed, excluded, analysis: null, skipped: 'fewer than 2 reviewed', externalDependencies: [], unreadableDependencies: [] };
  }
  const analysis = analyze(inputs, { cwd });
  const externalDependencies = await resolveExternalStates(analysis && analysis.externalDependencies, fetchIssue);
  const unreadableDependencies = (analysis && Array.isArray(analysis.unreadableDependencies)) ? analysis.unreadableDependencies : [];
  return { analyzed, excluded, analysis, skipped: null, externalDependencies, unreadableDependencies };
}

/**
 * Render the closing roster's interdependence line from a
 * runInterdependenceStep result: the analyzed set and its finding count, or
 * the skip reason, then every outside dependency, every unreadable
 * **Depends on:** entry (#4015) and every excluded member with its reason.
 *
 * @param {{ analyzed: number[], excluded: Array<{issue: number|null, reason: string}>, analysis: object|null, skipped: string|null }} step
 * @returns {string}
 */
function formatInterdependenceRosterLine(step) {
  let line;
  if (step.skipped) {
    line = `Interdependence: skipped — ${step.skipped}`;
  } else {
    const count = (step.analysis && Array.isArray(step.analysis.findings)) ? step.analysis.findings.length : 0;
    const verdict = count === 0 ? 'none detected' : `${count} finding${count === 1 ? '' : 's'}`;
    line = `Interdependence: analyzed ${step.analyzed.map((n) => `#${n}`).join(', ')} — ${verdict}`;
  }
  if (step.externalDependencies && step.externalDependencies.length > 0) {
    const named = step.externalDependencies.map((d) => `#${d.issue} on #${d.dependsOn} (${d.state})`);
    line += `; depends outside the set: ${named.join(', ')}`;
  }
  if (step.unreadableDependencies && step.unreadableDependencies.length > 0) {
    const named = step.unreadableDependencies.map((u) => `#${u.issue} ${JSON.stringify(u.entry)} (${u.reason})`);
    line += `; unreadable Depends on: ${named.join(', ')}`;
  }
  if (step.excluded && step.excluded.length > 0) {
    const named = step.excluded.map((e) => `${e.issue === null ? '(unnumbered)' : `#${e.issue}`} (${e.reason})`);
    line += `; excluded ${named.join(', ')}`;
  }
  return line;
}

/**
 * CLI (#4497): `node review-interdependence.js --issues <N,…>` runs Step 3a over
 * the reviewed issues on the sequential path — re-fetch, type filter, one
 * analysis, outside-dependency states — and prints the step result with its
 * roster line. Rule 09 runs this instead of building the input by hand.
 *
 * @param {string[]} [argv]
 * @param {{fetchIssue?: Function, analyze?: Function, out?: {write: Function}, cwd?: string}} [deps]
 * @returns {Promise<number>} 0 printed, 2 bad arguments
 */
async function main(argv = process.argv.slice(2), { fetchIssue = fetchIssueFromGh, analyze = analyzeInterdependence, out = process.stdout, cwd = process.cwd() } = {}) {
  const i = argv.indexOf('--issues');
  const raw = i >= 0 ? String(argv[i + 1] || '') : '';
  const numbers = raw.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean).map(Number);
  if (numbers.length === 0 || numbers.some((n) => !Number.isInteger(n) || n <= 0)) {
    out.write(`${JSON.stringify({ ok: false, error: { code: 'INVALID_ARGS', message: 'usage: review-interdependence.js --issues <N>[,<N>...]' } }, null, 2)}\n`);
    return 2;
  }
  const step = await runInterdependenceStep({ numbers, stepWise: true, fetchIssue, analyze, cwd });
  out.write(`${JSON.stringify({ ok: true, ...step, rosterLine: formatInterdependenceRosterLine(step) }, null, 2)}\n`);
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'UNEXPECTED', message: err && err.message ? err.message : String(err) } }, null, 2)}\n`);
    process.exitCode = 1;
  });
}

// extractTokens is exported for #2600 AC9: the criterion is that quoted
// criteria stop entering overlap comparison, and only the token extractor can
// show that directly. Asserting it through analyzeInterdependence would prove
// a similarity score changed, not which inputs produced it.
module.exports = {
  analyzeInterdependence,
  isEligibleForInterdependence,
  extractTokens,
  selectInterdependenceInput,
  fetchIssueFromGh,
  GH_FETCH_TIMEOUT_MS,
  fetchFinalInputs,
  runInterdependenceStep,
  formatInterdependenceRosterLine,
  main
};
