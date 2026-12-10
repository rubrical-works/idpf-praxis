// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * Screen Catalog Registry helper.
 *
 * Reads/writes Mockups/screen-catalog.json — the master inventory of
 * screens shared across /catalog-screens, /mockups, and /design-system.
 * Schema lives in .claude/metadata/screen-catalog-schema.json.
 *
 * saveCatalog() writes through shell-safe's atomicWriteSync (#2470): the
 * catalog is replaced by rename or not touched at all, so a failed write
 * cannot leave a torn file that breaks loadCatalog for all three consumers.
 * Guards against process interruption and ENOSPC — not power loss, which
 * would need an fsync of the temp file and its parent directory.
 *
 * Refs #2339 (PRD #2333 — Screen Design Pipeline)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { atomicWriteSync } = require('./shell-safe');

const DEFAULT_CATALOG_PATH = path.join('Mockups', 'screen-catalog.json');
const SCHEMA_PATH = path.join(__dirname, '..', '..', '..', 'metadata', 'screen-catalog-schema.json');

let _validator = null;
function getValidator() {
  if (_validator) return _validator;
  const raw = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const schema = JSON.parse(raw);
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  _validator = ajv.compile(schema);
  return _validator;
}

function describeAjvError(err) {
  // Field reference (e.g., '/screens/Home/status') first; surface keyword for context.
  const where = err.instancePath || err.dataPath || '';
  return `${where} ${err.keyword}: ${err.message}`.trim();
}

// Per AC5 + schema: planned/active/deprecated/removed.
// removed is terminal; everything else can transition to anything except going back to planned.
const STATUS_TRANSITIONS = {
  planned: ['active', 'deprecated', 'removed'],
  active: ['deprecated', 'removed'],
  deprecated: ['active', 'removed'],
  removed: []
};

/**
 * Read the screen catalog from disk.
 *
 * A missing file is not an error: it yields an empty catalog. The result is
 * parsed but not schema-validated — validation happens on saveCatalog().
 *
 * @param {string} [catalogPath=DEFAULT_CATALOG_PATH] Path to screen-catalog.json.
 * @returns {{version: number, screens: Object<string, Object>}} The parsed
 *   catalog, or `{ version: 1, screens: {} }` when the file does not exist.
 * @throws {Error} When the file exists but is not valid JSON (the message names
 *   the path); an error from reading the file propagates unchanged.
 */
function loadCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  if (!fs.existsSync(catalogPath)) {
    return { version: 1, screens: {} };
  }
  const raw = fs.readFileSync(catalogPath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`Failed to parse catalog at ${catalogPath}: ${e.message}`);
  }
}

/**
 * Validate the catalog against screen-catalog-schema.json and write it atomically.
 *
 * Stamps `lastModified` with the current ISO time on a copy; the argument is
 * not mutated. Nothing is written when validation fails.
 *
 * @param {Object} catalog The catalog to write.
 * @param {string} [catalogPath=DEFAULT_CATALOG_PATH] Destination path.
 * @returns {void}
 * @throws {Error} `Invalid catalog — refusing to write: <detail>` when the
 *   catalog fails schema validation, `<detail>` listing each failing field
 *   and keyword. Errors from reading the schema or from the atomic write
 *   propagate unchanged.
 */
function saveCatalog(catalog, catalogPath = DEFAULT_CATALOG_PATH) {
  const out = { ...catalog, lastModified: new Date().toISOString() };
  const validate = getValidator();
  if (!validate(out)) {
    const detail = (validate.errors || []).map(describeAjvError).join('; ');
    throw new Error(`Invalid catalog — refusing to write: ${detail}`);
  }
  atomicWriteSync(catalogPath, JSON.stringify(out, null, 2) + '\n');
}

/**
 * Insert a screen or merge fields into an existing one.
 *
 * Pure: returns a new catalog and leaves the argument untouched. Fields are
 * shallow-merged over the existing entry; no validation or status-transition
 * check is applied (use setStatus() for status changes).
 *
 * @param {Object} catalog The current catalog.
 * @param {string} name Screen name (key under `catalog.screens`).
 * @param {Object} fields Fields to set on the entry.
 * @returns {Object} A new catalog with the merged entry.
 */
function upsertScreen(catalog, name, fields) {
  const next = { ...catalog, screens: { ...catalog.screens } };
  const existing = next.screens[name] || {};
  next.screens[name] = { ...existing, ...fields };
  return next;
}

/**
 * Change a screen's status, enforcing STATUS_TRANSITIONS.
 *
 * Pure: returns a new catalog and leaves the argument untouched.
 *
 * @param {Object} catalog The current catalog.
 * @param {string} name Screen name (key under `catalog.screens`).
 * @param {('planned'|'active'|'deprecated'|'removed')} newStatus Target status.
 * @returns {Object} A new catalog with the entry's status updated.
 * @throws {Error} `Screen not found: <name>` when no entry has that name.
 * @throws {Error} `Invalid status transition for <name>: <from> → <to>` when
 *   STATUS_TRANSITIONS does not allow the move — including a same-status
 *   "transition", any move back to `planned`, any move out of the terminal
 *   `removed`, and any move from a status the table does not list.
 */
function setStatus(catalog, name, newStatus) {
  const entry = catalog.screens[name];
  if (!entry) {
    throw new Error(`Screen not found: ${name}`);
  }
  const allowed = STATUS_TRANSITIONS[entry.status] || [];
  if (!allowed.includes(newStatus)) {
    throw new Error(
      `Invalid status transition for ${name}: ${entry.status} → ${newStatus}`
    );
  }
  return upsertScreen(catalog, name, { status: newStatus });
}

/**
 * Build the screen navigation adjacency list from each entry's `navigatesTo`.
 *
 * @param {Object} catalog The catalog to read.
 * @returns {Object<string, string[]>} Map of screen name to a copy of its
 *   `navigatesTo` array; `[]` when the entry has none or it is not an array.
 */
function getNavigationGraph(catalog) {
  const graph = {};
  for (const [name, entry] of Object.entries(catalog.screens)) {
    graph[name] = Array.isArray(entry.navigatesTo) ? [...entry.navigatesTo] : [];
  }
  return graph;
}

/**
 * Compare the catalog's `source` paths with the source files found on disk.
 *
 * Only entries with a `source` take part. Not yet implemented: `changed` is
 * always `[]` — no navigation or source-path difference is computed, even
 * though formatDriftReport() renders a Changed section for it.
 *
 * @param {Object} catalog The catalog to check.
 * @param {string[]} [sourcesOnDisk=[]] Source paths present on disk, in the
 *   same form as the entries' `source` values.
 * @returns {{missing: string[], new: string[], changed: string[]}}
 *   `missing` — screen names whose `source` is absent from disk;
 *   `new` — disk paths no entry claims; `changed` — always `[]`.
 */
function detectDrift(catalog, sourcesOnDisk = []) {
  const registrySources = new Set();
  const sourceToName = new Map();
  for (const [name, entry] of Object.entries(catalog.screens)) {
    if (entry.source) {
      registrySources.add(entry.source);
      sourceToName.set(entry.source, name);
    }
  }
  const diskSet = new Set(sourcesOnDisk);
  const missing = [];
  for (const src of registrySources) {
    if (!diskSet.has(src)) {
      missing.push(sourceToName.get(src));
    }
  }
  const fresh = sourcesOnDisk.filter(src => !registrySources.has(src));
  return { missing, new: fresh, changed: [] };
}

/**
 * Render a detectDrift() result as a Markdown report.
 *
 * @param {{missing?: string[], new?: string[], changed?: string[]}} [drift]
 *   The drift result; absent or missing keys count as empty.
 * @returns {string} A one-line in-sync message when every list is empty,
 *   otherwise a `## Drift Report` with Missing, New and Changed sections.
 */
function formatDriftReport(drift) {
  const { missing = [], new: fresh = [], changed = [] } = drift || {};
  if (missing.length === 0 && fresh.length === 0 && changed.length === 0) {
    return 'Registry in sync with source — no drift detected.\n';
  }
  const lines = ['## Drift Report', ''];
  lines.push('### Missing (in registry, source removed)');
  lines.push(missing.length ? missing.map(n => `- ${n}`).join('\n') : '- (none)');
  lines.push('', '### New (in source, not in registry)');
  lines.push(fresh.length ? fresh.map(s => `- ${s}`).join('\n') : '- (none)');
  lines.push('', '### Changed (navigation or source path differs)');
  lines.push(changed.length ? changed.map(c => `- ${c}`).join('\n') : '- (none)');
  return lines.join('\n') + '\n';
}

module.exports = {
  loadCatalog,
  saveCatalog,
  upsertScreen,
  setStatus,
  getNavigationGraph,
  detectDrift,
  formatDriftReport,
  DEFAULT_CATALOG_PATH,
  STATUS_TRANSITIONS
};
