// Rubrical Works (c) 2026
/**
 * @framework-script 0.131.0
 * @description DTCG token reader for integration with /mockups and /catalog-screens.
 *   Loads design tokens from Design-System/, supports theme merging,
 *   provides token value extraction by path, and returns structured palettes.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * lib/dtcg-token-reader.js - Token file reader and integration helper
 */

'use strict';

const fs = require('fs');
const path = require('path');
// Shared with dtcg-schema and dtcg-theme-manager so all three agree on what a
// token leaf is — they previously did not (#2466).
const { isTokenLeaf, validateTokens, generateSchema } = require('./dtcg-schema.js');
const { scaffoldDirectory, writeTokenFiles } = require('./dtcg-tokens.js');
const { applyCandidateSelection } = require('./screenshot-token-candidates.js');
const { applyPropagationDecision } = require('./token-propagation.js');

const THEME_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const TOKEN_FILE = 'idpf-design.tokens.json';
const DESIGN_DIR = 'Design-System';
const TOKEN_STATUS_APPLIED = `${DESIGN_DIR}/${TOKEN_FILE} (applied)`;
const TOKEN_STATUS_SKIPPED = 'skipped (--no-design-system)';

/**
 * Load design tokens from the project's Design-System directory.
 * Optionally merges a theme override file.
 *
 * @param {string} projectRoot - Project root directory
 * @param {object} [options] - Load options
 * @param {string} [options.theme] - Theme name to merge (e.g., 'dark')
 * @returns {{ found: boolean, tokens: object|null, theme: string|null, error?: string, errorKind?: 'read'|'parse'|'theme'|'theme-read'|'theme-parse' }}
 *   A token file that exists but cannot be read, or does not parse, returns
 *   `found: false` with `error` set to the message and `errorKind` naming which
 *   failed, so a caller can tell either from a missing file (#4420). A theme
 *   name that is not a plain name (`[A-Za-z0-9_-]+`) returns `errorKind: 'theme'`,
 *   and a theme file that cannot be read or parsed `'theme-read'` or
 *   `'theme-parse'`, so a failed theme is never mistaken for no theme (#4459).
 */
function loadDesignTokens(projectRoot, options = {}) {
  const tokenPath = path.join(projectRoot, DESIGN_DIR, TOKEN_FILE);

  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  if (!fs.existsSync(tokenPath)) {
    return { found: false, tokens: null, theme: null };
  }

  let raw;
  try {
    raw = fs.readFileSync(tokenPath, 'utf8');
  } catch (err) {
    return { found: false, tokens: null, theme: null, error: err.message, errorKind: 'read' };
  }
  let tokens;
  try {
    tokens = JSON.parse(raw);
  } catch (err) {
    return { found: false, tokens: null, theme: null, error: err.message, errorKind: 'parse' };
  }

  // Apply theme if requested
  if (options.theme) {
    // The name becomes a path segment: only a plain name may reach the file system (#4459).
    if (typeof options.theme !== 'string' || !THEME_NAME_PATTERN.test(options.theme)) {
      return { found: false, tokens: null, theme: null, error: `invalid theme name: ${JSON.stringify(options.theme)}`, errorKind: 'theme' };
    }
    const themePath = path.join(projectRoot, DESIGN_DIR, 'themes', `${options.theme}.tokens.json`);
    // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
    if (fs.existsSync(themePath)) {
      let themeRaw;
      try {
        themeRaw = fs.readFileSync(themePath, 'utf8');
      } catch (err) {
        return { found: false, tokens: null, theme: null, error: err.message, errorKind: 'theme-read' };
      }
      let themeTokens;
      try {
        themeTokens = JSON.parse(themeRaw);
      } catch (err) {
        return { found: false, tokens: null, theme: null, error: err.message, errorKind: 'theme-parse' };
      }
      return { found: true, tokens: deepMerge(tokens, themeTokens), theme: options.theme };
    }
  }

  return { found: true, tokens, theme: null };
}

/**
 * Decide how a /mockups run uses the design system (#4420). /mockups always
 * works from a design system: a missing token file is created inline before
 * any mockup is generated.
 *
 * A token file that is present but does not parse, or fails DTCG validation,
 * is never replaced or worked around: the run stops before writing anything
 * and names /design-system as the repair route.
 *
 * @param {string} projectRoot - Project root directory
 * @param {object} [options]
 * @param {string|null} [options.fromImage] - `--from-image` path; seeds the inline creation
 * @param {boolean} [options.noDesignSystem] - `--no-design-system`: skip tokens for this run, reading nothing
 * @returns {{ action: 'skip', designTokens: 'skipped', tokenStatus: string }
 *   | { action: 'create', source: 'init'|'from-image', image: string|null }
 *   | { action: 'stop', message: string, errors: Array<{ path: string, message: string }>, repair: '/design-system' }
 *   | { action: 'apply', designTokens: 'applied', tokenStatus: string }}
 */
function decideMockupTokens(projectRoot, options = {}) {
  if (options.noDesignSystem) {
    return { action: 'skip', designTokens: 'skipped', tokenStatus: TOKEN_STATUS_SKIPPED };
  }
  const fromImage = options.fromImage || null;
  const relPath = `${DESIGN_DIR}/${TOKEN_FILE}`;
  const { found, tokens, error, errorKind } = loadDesignTokens(projectRoot);
  if (error) {
    return {
      action: 'stop',
      message: errorKind === 'read'
        ? `${relPath} cannot be read: ${error}`
        : `${relPath} does not parse as JSON: ${error}`,
      errors: [{ path: '$', message: error }],
      repair: '/design-system'
    };
  }
  if (!found) {
    return { action: 'create', source: fromImage ? 'from-image' : 'init', image: fromImage };
  }
  const { valid, errors } = validateTokens(tokens);
  if (!valid) {
    return {
      action: 'stop',
      message: `${relPath} fails DTCG validation (${errors.length} error${errors.length === 1 ? '' : 's'})`,
      errors,
      repair: '/design-system'
    };
  }
  return { action: 'apply', designTokens: 'applied', tokenStatus: TOKEN_STATUS_APPLIED };
}

/**
 * Write the design system /mockups creates inline (#4420): validates the
 * tokens against DTCG rules first and writes nothing when they fail. Every
 * failure — validation, a token file that already exists, or a filesystem
 * error — is returned as `written: false` with `errors`, never thrown.
 *
 * @param {string} projectRoot - Project root directory
 * @param {object} tokens - DTCG token object from the --init walkthrough or accepted image candidates
 * @returns {{ written: boolean, tokenPath: string|null, errors: Array<{ path: string, message: string }> }}
 */
function writeInlineDesignSystem(projectRoot, tokens) {
  const { valid, errors } = validateTokens(tokens);
  if (!valid) {
    return { written: false, tokenPath: null, errors };
  }
  const designDir = path.join(projectRoot, DESIGN_DIR);
  const tokenPath = path.join(designDir, TOKEN_FILE);
  const writeFailure = (err) => ({
    written: false,
    tokenPath: null,
    errors: [{ path: '$', message: `${DESIGN_DIR}/${TOKEN_FILE} could not be written: ${err.message}` }]
  });
  try {
    scaffoldDirectory(designDir);
  } catch (err) {
    return writeFailure(err);
  }
  // Claim the token file with an exclusive create: the walkthrough or image
  // prompts ran between decideMockupTokens and here, and a design system
  // written meanwhile (another session, a concurrent /design-system) must
  // never be overwritten (#4420 review).
  try {
    fs.closeSync(fs.openSync(tokenPath, 'wx'));
  } catch (err) {
    if (err.code !== 'EEXIST') return writeFailure(err);
    return {
      written: false,
      tokenPath: null,
      errors: [{ path: '$', message: `${DESIGN_DIR}/${TOKEN_FILE} already exists (created after this run decided to create it); nothing was written — run /mockups again to use it` }]
    };
  }
  try {
    writeTokenFiles(designDir, tokens, generateSchema(), { keepExistingSchema: true });
  } catch (err) {
    const failure = writeFailure(err);
    try {
      fs.rmSync(tokenPath, { force: true });
    } catch (rmErr) {
      failure.errors.push({ path: '$', message: `${DESIGN_DIR}/${TOKEN_FILE} could not be removed after the failed write: ${rmErr.message}` });
    }
    return failure;
  }
  return { written: true, tokenPath, errors: [] };
}

/**
 * Create the design system inline from `--from-image` token candidates
 * (#4420) — the /design-system --from-screenshot path: the user's
 * accept / reject / partial decision is applied before anything is written, so
 * only accepted candidates reach the token file.
 *
 * @param {string} projectRoot - Project root directory
 * @param {object} candidates - Candidates extracted from the image, grouped (`{ color: { primary: {...} } }`)
 * @param {{ decision: 'accept'|'reject'|'partial', selected?: string[] }} choice - The user's decision
 * @returns {{ written: boolean, applied: number, tokenPath: string|null, errors: Array<{ path: string, message: string }> }}
 */
function createDesignSystemFromImage(projectRoot, candidates, choice) {
  const { tokens, applied } = applyCandidateSelection(candidates, choice);
  if (applied === 0) {
    return {
      written: false,
      applied: 0,
      tokenPath: null,
      errors: [{ path: '$', message: 'No token candidates were accepted' }]
    };
  }
  const result = writeInlineDesignSystem(projectRoot, { $schema: './idpf-design.schema.json', ...tokens });
  return { ...result, applied };
}

/**
 * Screens whose catalog entry is `designTokens: 'pending'` — mockups that
 * predate the design system /mockups has just created inline (#4420).
 *
 * @param {object} catalog - Screen catalog (Mockups/screen-catalog.json)
 * @returns {string[]} Screen names, in catalog order
 */
function findPendingMockups(catalog) {
  return Object.entries(catalog?.screens || {})
    .filter(([, entry]) => entry && entry.designTokens === 'pending')
    .map(([name]) => name);
}

/**
 * Apply the user's yes / no / select answer to the pending-mockup offer made
 * after an inline creation — the same decision /design-system Step 8 applies
 * to token-change propagation (`applyPropagationDecision`).
 *
 * @param {object} catalog - Screen catalog
 * @param {{ decision: 'yes'|'no'|'select', selected?: string[] }} choice
 * @returns {{ pending: string[], regenerate: string[] }}
 */
function pendingRegeneration(catalog, choice) {
  const pending = findPendingMockups(catalog);
  const { regenerate } = applyPropagationDecision(pending, choice);
  return { pending, regenerate };
}

/**
 * Get a token value by dot-separated path.
 * @param {object} tokens - Token object
 * @param {string} tokenPath - Dot-separated path (e.g., 'color.primary')
 * @returns {*} Token $value, or undefined if not found
 */
function getTokenValue(tokens, tokenPath) {
  const parts = tokenPath.split('.');
  let current = tokens;

  for (const part of parts) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[part];
  }

  if (current && typeof current === 'object' && '$value' in current) {
    return current.$value;
  }

  return undefined;
}

/**
 * Get a structured mockup palette from project tokens.
 * Falls back to generic defaults when no tokens are available.
 *
 * @param {string} projectRoot - Project root directory
 * @param {object} [options] - Options (passed to loadDesignTokens)
 * @param {boolean} [options.noDesignSystem] - `--no-design-system` run (#4420): read no token file, return the defaults
 * @returns {{ hasTokens: boolean, colors: object, fonts: object, spacing: object, gradients: object, themeError?: { errorKind: string, error: string } }}
 */
function getMockupPalette(projectRoot, options = {}) {
  let loaded = options.noDesignSystem
    ? { found: false, tokens: null }
    : loadDesignTokens(projectRoot, options);
  // An unusable theme is reported, never silent: the project's base tokens still
  // apply and the failure travels on the palette as `themeError` (#4459).
  let themeError = null;
  if (loaded.errorKind && loaded.errorKind.startsWith('theme')) {
    themeError = { errorKind: loaded.errorKind, error: loaded.error };
    loaded = loadDesignTokens(projectRoot, { ...options, theme: undefined });
  }
  const { found, tokens } = loaded;

  if (!found || !tokens) {
    let defaultGradients = {};
    try {
      const { getDefaultGradients } = require('./dtcg-gradients.js');
      defaultGradients = getDefaultGradients();
    } catch { /* helper optional */ }
    return {
      hasTokens: false,
      colors: { primary: '#3b82f6', secondary: '#6366f1', background: '#ffffff', text: '#111827' },
      fonts: { sans: 'system-ui, sans-serif', mono: 'monospace' },
      spacing: { sm: '8px', md: '16px', lg: '24px' },
      gradients: defaultGradients
    };
  }

  return {
    hasTokens: true,
    colors: extractGroup(tokens, 'color'),
    fonts: extractGroup(tokens, 'fontFamily'),
    spacing: extractGroup(tokens, 'dimension'),
    gradients: extractGroup(tokens, 'gradient'),
    ...(themeError ? { themeError } : {})
  };
}

/**
 * Extract all $value entries from a token group into a flat object.
 * @param {object} tokens - Full token object
 * @param {string} groupName - Top-level group name
 * @returns {object} Flat key-value map of token values
 */
function extractGroup(tokens, groupName) {
  const group = tokens[groupName];
  if (!group || typeof group !== 'object') return {};

  const result = {};

  function walk(node, prefix) {
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith('$')) continue;
      const fullKey = prefix ? `${prefix}.${key}` : key;

      if (isTokenLeaf(value)) {
        // Store under the full dotted path. Storing under the bare terminal
        // key made color.brand.500 and color.neutral.500 collide on '500',
        // with the later one silently winning (#2466).
        result[fullKey] = value.$value;
      } else if (value && typeof value === 'object') {
        walk(value, fullKey);
      }
    }
  }

  walk(group, '');
  return result;
}

/**
 * Deep merge source into target (for theme application).
 * @param {object} target
 * @param {object} source
 * @returns {object} Merged object
 */
function deepMerge(target, source) {
  const merged = JSON.parse(JSON.stringify(target));

  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith('$')) continue;

    if (isTokenLeaf(value)) {
      // Overlay onto the base leaf so a $value-only override inherits $type
      // and $description instead of dropping them (#2466).
      const base = merged[key] && typeof merged[key] === 'object' ? merged[key] : {};
      merged[key] = { ...base, ...value };
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!merged[key] || typeof merged[key] !== 'object') merged[key] = {};
      merged[key] = deepMerge(merged[key], value);
    }
  }

  return merged;
}

/**
 * Find all token values that match a CSS value (for /catalog-screens mapping).
 * @param {object} tokens - Token object
 * @param {string} cssValue - CSS value to match (e.g., '#3b82f6')
 * @returns {Array<{ path: string, alias: string }>} Matching token paths
 */
function findTokensByValue(tokens, cssValue) {
  const matches = [];

  function walk(node, prefix) {
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith('$')) continue;
      const currentPath = prefix ? `${prefix}.${key}` : key;

      if (value && typeof value === 'object' && '$value' in value) {
        if (String(value.$value) === String(cssValue)) {
          matches.push({ path: currentPath, alias: `{${currentPath}}` });
        }
      } else if (value && typeof value === 'object') {
        walk(value, currentPath);
      }
    }
  }

  walk(tokens, '');
  return matches;
}

/**
 * Resolve a DTCG alias reference to its final value.
 * Handles nested aliases (e.g., {color.semantic.info} → {color.primary} → #3b82f6).
 * @param {object} tokens - Token object
 * @param {string} alias - Alias reference (e.g., '{color.primary}')
 * @param {number} [maxDepth=10] - Maximum resolution depth
 * @returns {{ resolved: boolean, value: *, path: string[] }}
 */
function resolveAlias(tokens, alias, maxDepth = 10) {
  const aliasPath = [];
  let current = alias;

  for (let i = 0; i < maxDepth; i++) {
    const match = typeof current === 'string' && current.match(/^\{([^}]+)\}$/);
    if (!match) {
      return { resolved: true, value: current, path: aliasPath };
    }

    const tokenPath = match[1];
    aliasPath.push(tokenPath);
    const value = getTokenValue(tokens, tokenPath);

    if (value === undefined) {
      return { resolved: false, value: undefined, path: aliasPath };
    }

    current = value;
  }

  return { resolved: false, value: undefined, path: aliasPath };
}

module.exports = {
  TOKEN_STATUS_APPLIED,
  TOKEN_STATUS_SKIPPED,
  loadDesignTokens,
  decideMockupTokens,
  writeInlineDesignSystem,
  createDesignSystemFromImage,
  findPendingMockups,
  pendingRegeneration,
  getTokenValue,
  getMockupPalette,
  findTokensByValue,
  resolveAlias,
  deepMerge,
  extractGroup
};
