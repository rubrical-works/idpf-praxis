#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.131.0
 * @description Validate a framework subagent's returned result against its role's schema before the parent uses it (#3499)
 *
 * The role contract (`Reference/Agent-Architecture.md` § Role Contract,
 * Return) says every framework role returns JSON that the parent validates
 * before it enters a gate, roster or merge-back. This module is that check,
 * one implementation for every role:
 *
 *   idpf-implementer    → .claude/metadata/implementer-result-schema.json
 *   idpf-issue-reviewer → .claude/metadata/issue-reviewer-result-schema.json
 *   idpf-diff-reviewer  → .claude/skills/diff-review/output-schema.json
 *   idpf-code-reviewer  → .claude/scripts/shared/lib/code-review-findings-schema.json
 *   idpf-uml-verifier   → .claude/metadata/uml-verifier-result-schema.json
 *   idpf-mockup-generator → .claude/metadata/mockup-generator-result-schema.json
 *
 * A reply that is empty, not JSON, invalid against the schema, or the result
 * of an errored Agent call is that instance's error — `ok: false`, with the
 * brief it was spawned with kept (`respawnable: true`) — and never parsed into
 * a guessed verdict. `validateResults()` validates each instance on its own,
 * so one bad reply never affects a sibling's.
 *
 * An idpf-implementer result's `selfCheck` names each `criteria[]` id of
 * `.claude/skills/diff-review/review-criteria.json` exactly once. JSON Schema
 * cannot read that file, so the ids are checked here at run time (#4150): an
 * id missed, repeated or unknown to the file is that instance's error.
 *
 * The `validate` CLI also stages a valid implementer result's self-check
 * layer for the run's `### Verification layers` record (#4410), so no
 * separate step the parent could skip records it.
 *
 * Runtime dependencies: Node built-ins and `ajv` (declared in
 * framework-manifest.json runtimeNpmDependencies).
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** Role → schema path, relative to the project root. */
const ROLE_SCHEMAS = Object.freeze({
  'idpf-implementer': '.claude/metadata/implementer-result-schema.json',
  'idpf-issue-reviewer': '.claude/metadata/issue-reviewer-result-schema.json',
  'idpf-diff-reviewer': '.claude/skills/diff-review/output-schema.json',
  'idpf-code-reviewer': '.claude/scripts/shared/lib/code-review-findings-schema.json',
  'idpf-uml-verifier': '.claude/metadata/uml-verifier-result-schema.json',
  'idpf-mockup-generator': '.claude/metadata/mockup-generator-result-schema.json',
});

const compiled = new Map();

/** Compile a schema object with the Ajv dialect its `$schema` names. */
function compileObject(schema) {
  const is2020 = typeof schema.$schema === 'string' && schema.$schema.includes('2020-12');
  const AjvClass = is2020 ? require('ajv/dist/2020') : require('ajv');
  const ajv = new AjvClass({ allErrors: true, strict: false });
  const body = { ...schema };
  // Ajv uses its own meta-schema for its dialect; a named $schema would make
  // it look the meta-schema up instead.
  delete body.$schema;
  return ajv.compile(body);
}

/** Compile a schema file once per absolute path. */
function compileSchema(schemaPath) {
  if (!compiled.has(schemaPath)) compiled.set(schemaPath, compileObject(JSON.parse(fs.readFileSync(schemaPath, 'utf8'))));
  return compiled.get(schemaPath);
}

/**
 * Validate one instance's return.
 *
 * @param {object} input
 * @param {string} input.role         Agent type name (a key of ROLE_SCHEMAS)
 * @param {string} [input.text]       The reply text, when the result is the reply itself
 * @param {*}      [input.value]      An already-parsed result (e.g. read from the role's output file)
 * @param {string} [input.agentError] The Agent call's error, when the call itself failed
 * @param {string} [input.brief]      The prompt the instance was spawned with, kept for a re-spawn
 * @param {string} [input.instance]   A label for the instance (e.g. `#42`, `shard 2`)
 * @param {string} [input.root]       Project root (default: cwd)
 * @param {object} [input.schema]     A schema object that replaces the role default (tests, callers holding their own copy)
 * @returns {{ok: true, role: string, instance: string|null, result: object, warnings?: string[]}
 *         | {ok: false, role: string, instance: string|null, error: string, errors: string[], brief: string|null, respawnable: boolean}}
 */
function validateResult({ role, text, value, agentError, brief = null, instance = null, root = process.cwd(), schema } = {}) {
  // An instance's own failure can be re-spawned with its brief; a failure in
  // the parent's setup (unknown role, unreadable schema) cannot.
  const fail = (error, errors, respawnable = true) => ({ ok: false, role, instance, error, errors, brief, respawnable });

  const rel = ROLE_SCHEMAS[role];
  if (!rel) return fail('unknown-role', [`No result schema is declared for role "${role}".`], false);

  if (agentError) return fail('agent-error', [String(agentError)]);

  let doc = value;
  if (doc === undefined) {
    if (text === undefined || text === null || String(text).trim() === '') {
      return fail('empty', ['The instance returned nothing.']);
    }
    try {
      doc = JSON.parse(String(text).trim());
    } catch (e) {
      return fail('not-json', [`The reply is not one JSON document: ${e.message}`]);
    }
  }
  if (doc === null || doc === undefined) return fail('empty', ['The instance returned nothing.']);

  let validate;
  try {
    validate = schema ? compileObject(schema) : compileSchema(path.join(root, rel));
  } catch (e) {
    return fail('schema-unreadable', [`Cannot read the ${role} result schema ${rel}: ${e.message}`], false);
  }
  if (!validate(doc)) {
    return fail('schema', validate.errors.map((e) => `${e.instancePath || '(root)'} ${e.message}`));
  }
  // The implementer's selfCheck ids are checked against the criteria file at
  // run time (#4150); a caller-supplied schema replaces the role contract, so
  // the check is the role default's alone.
  const warnings = [];
  if (role === 'idpf-implementer' && !schema) {
    const criteria = readCriterionIds(root);
    // An unreadable criteria file is the parent's setup failing, not the instance's.
    if (criteria.error) return fail('criteria-unreadable', [criteria.error], false);
    if (criteria.missing) warnings.push(criteria.missing);
    else {
      const errors = selfCheckErrors(doc.selfCheck, criteria.ids, criteria.file);
      if (errors.length) return fail('self-check', errors);
    }
  }
  return { ok: true, role, instance, result: doc, ...(warnings.length ? { warnings } : {}) };
}

/** The diff-review criteria the implementer's selfCheck covers, relative to the project root. */
const REVIEW_CRITERIA = '.claude/skills/diff-review/review-criteria.json';

/**
 * Read the criteria[] ids from the project's review-criteria.json.
 * A file that does not exist (the diff-review skill is not installed) is
 * `missing`, a warning — Tier 3 degrades the same way. A file that cannot be
 * read, is not JSON or holds no criteria[] of string ids is an `error`.
 *
 * @returns {{file: string, ids: string[]} | {file: string, missing: string} | {file: string, error: string}}
 */
function readCriterionIds(root) {
  const file = path.join(root, REVIEW_CRITERIA);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { file, missing: `${file} not found: the selfCheck criterion ids were not checked (the diff-review skill is not installed).` };
    return { file, error: `Cannot read ${file}: ${e.message}` };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { file, error: `${file} is not valid JSON: ${e.message}` };
  }
  const criteria = doc && doc.criteria;
  if (!Array.isArray(criteria) || criteria.length === 0
    || !criteria.every((c) => c && typeof c.id === 'string' && c.id !== '')) {
    return { file, error: `${file} holds no criteria[] of entries with a non-empty string id.` };
  }
  return { file, ids: criteria.map((c) => c.id) };
}

/** Name each id the selfCheck misses, repeats, or names that the criteria file lacks. */
function selfCheckErrors(selfCheck, ids, file) {
  const counts = new Map();
  for (const entry of selfCheck) counts.set(entry.criterion, (counts.get(entry.criterion) || 0) + 1);
  const known = new Set(ids);
  const errors = [];
  for (const id of known) if (!counts.has(id)) errors.push(`/selfCheck misses criterion "${id}"`);
  for (const [id, n] of counts) {
    if (n > 1) errors.push(`/selfCheck names criterion "${id}" ${n} times`);
    if (!known.has(id)) errors.push(`/selfCheck names criterion "${id}", which ${file} lacks`);
  }
  return errors;
}

/**
 * Validate several instances independently. One instance's error never
 * changes another's result.
 *
 * @param {Array<object>} inputs  each as for validateResult
 * @param {{root?: string}} [opts]
 * @returns {{valid: object[], errored: object[]}}
 */
function validateResults(inputs, { root } = {}) {
  const valid = [];
  const errored = [];
  for (const input of inputs || []) {
    const r = validateResult({ root, ...input });
    (r.ok ? valid : errored).push(r);
  }
  return { valid, errored };
}

/** True when `file` resolves inside `root` and its name carries the `.tmp-` scratch prefix. */
function isProjectScratch(file, root) {
  const abs = path.resolve(root, file);
  const rel = path.relative(path.resolve(root), abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) && path.basename(abs).startsWith('.tmp-');
}

/**
 * Stage a validated idpf-implementer result's self-check layer (#4410) in the
 * issue's `.tmp-gate-<N>-layers.json`, through merge-back-gate.js
 * stageSelfCheckLayer — the path `record-layer --member-result` takes. That
 * module ships with the GitHub workflow only (constants.js gates it), so a
 * load failure is reported as `layerRecordWarning`, never dropped. A result
 * file named for another issue stages nothing and is reported.
 *
 * @returns {{layerRecord: object} | {layerRecordWarning: string}}
 */
function stageSelfCheck({ root, file, result, workRoot, seams = {} }) {
  const named = /^\.tmp-gate-(\d+)-member\.json$/.exec(path.basename(file));
  if (named && Number(named[1]) !== result.issue) {
    return { layerRecordWarning: `${file} names #${named[1]} but the result is #${result.issue}: the self-check layer was not staged` };
  }
  let gate;
  try {
    gate = (seams.loadGate || (() => require('./merge-back-gate.js')))();
  } catch (e) {
    return { layerRecordWarning: `the self-check layer was not staged: merge-back-gate.js could not be loaded (${e.code || e.message})` };
  }
  try {
    const staged = gate.stageSelfCheckLayer({ root, issue: result.issue, selfCheck: result.selfCheck, workRoot: workRoot === undefined ? result.issue : Number(workRoot), sessionPid: seams.sessionPid });
    const { warning, ...layerRecord } = staged;
    return { layerRecord, ...(warning ? { layerRecordWarning: warning } : {}) };
  } catch (e) {
    return { layerRecordWarning: `the self-check layer was not staged: ${e.message}` };
  }
}

/**
 * CLI: `validate --role <role> --file <.tmp- file at the root> [--work-root N]`
 * — the parent's check on a result an instance wrote (#3502). A missing file
 * is an empty result. A valid idpf-implementer result also stages its
 * self-check layer (#4410), stamped with the /work invocation of `--work-root`
 * (the issue /work was given; default the result's own issue).
 */
function cli(argv, root = process.cwd(), seams = {}) {
  const [cmd, ...rest] = argv;
  const opt = (name) => { const i = rest.indexOf(name); return i === -1 ? undefined : rest[i + 1]; };
  const role = opt('--role');
  const file = opt('--file');
  const workRoot = opt('--work-root');
  const { isIssueNumber } = require('./input-validation.js');
  if (cmd !== 'validate' || !role || !file || !isProjectScratch(file, root) || (workRoot !== undefined && !isIssueNumber(workRoot))) {
    return { ok: false, error: 'usage', errors: ['usage: subagent-result.js validate --role <role> --file <.tmp- file inside the project root> [--work-root <issue number /work was given>]'] };
  }
  const abs = path.resolve(root, file);
  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  const text = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
  const out = validateResult({ role, text, root, instance: file });
  if (!out.ok || role !== 'idpf-implementer') return out;
  return { ...out, ...stageSelfCheck({ root, file, result: out.result, workRoot, seams }) };
}

if (require.main === module) {
  const out = cli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(out.ok ? 0 : 1);
}

module.exports = { ROLE_SCHEMAS, validateResult, validateResults, cli };
