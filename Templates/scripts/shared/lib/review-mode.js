// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * @description Filter review criteria based on project reviewMode configuration (solo, team, enterprise). Exports getReviewMode(), filterCriteria(), getEnabledCriteria(), and shouldEvaluate(). Used by review-preamble.js and code-review-preamble.js.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * Review Mode Helper Functions
 */

const fs = require('fs');
const path = require('path');

let _criteriaCache = null;

/**
 * Load criteria mapping from metadata
 * @returns {Object} Criteria mapping configuration
 */
function loadCriteriaMapping() {
  if (_criteriaCache) {
    return _criteriaCache;
  }

  const criteriaPath = path.join(__dirname, '..', '..', '..', 'metadata', 'review-mode-criteria.json');

  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  if (!fs.existsSync(criteriaPath)) {
    console.warn('Warning: review-mode-criteria.json not found. All criteria will be evaluated.');
    return { modes: {}, criteria: {} };
  }

  try {
    _criteriaCache = JSON.parse(fs.readFileSync(criteriaPath, 'utf8'));
  } catch (err) {
    // Not cached: a later call reads the file again once it is fixed
    console.warn(`Warning: review-mode-criteria.json could not be read (${err.message}). All criteria will be evaluated.`);
    return { modes: {}, criteria: {} };
  }
  return _criteriaCache;
}

/**
 * Load framework configuration
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @returns {Object} Framework configuration
 */
function loadFrameworkConfig(projectDir = process.cwd()) {
  const configPath = path.join(projectDir, 'framework-config.json');

  // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
  if (!fs.existsSync(configPath)) {
    return { reviewMode: 'solo' }; // Default
  }

  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.warn(`Warning: framework-config.json could not be read (${err.message}). Defaulting reviewMode to "solo".`);
    return { reviewMode: 'solo' };
  }
}

/**
 * Get the current review mode for the project
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @param {string|null} modeOverride - Transient mode override (does not modify config)
 * @returns {string} Review mode ('solo', 'team', or 'enterprise')
 */
function getReviewMode(projectDir = process.cwd(), modeOverride = null) {
  const validModes = ['solo', 'team', 'enterprise'];

  // If override provided, validate and return (transient — never touches config)
  if (modeOverride != null) {
    if (!validModes.includes(modeOverride)) {
      throw new Error(`Invalid mode "${modeOverride}". Valid options: ${validModes.join(', ')}`);
    }
    return modeOverride;
  }

  const config = loadFrameworkConfig(projectDir);
  const mode = config.reviewMode || 'solo';

  // Validate config mode (lenient — warn and default)
  if (!validModes.includes(mode)) {
    console.warn(`Warning: Invalid reviewMode "${mode}". Defaulting to "solo".`);
    return 'solo';
  }

  return mode;
}

/**
 * Check if a criterion should be evaluated for the current review mode
 * @param {string} criterionId - Criterion identifier (e.g., 'priority-set')
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @param {string|null} modeOverride - Transient mode override
 * @returns {boolean} True if criterion applies to current mode
 */
function shouldEvaluate(criterionId, projectDir = process.cwd(), modeOverride = null) {
  const criteria = loadCriteriaMapping();
  const currentMode = getReviewMode(projectDir, modeOverride);

  // If criterion not found in mapping, evaluate it (safer default)
  if (!criteria.criteria || !criteria.criteria[criterionId]) {
    return true;
  }

  const criterion = criteria.criteria[criterionId];
  return criterion.modes && criterion.modes.includes(currentMode);
}

/**
 * Get all criteria that apply to the current review mode
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @param {string|null} modeOverride - Transient mode override
 * @returns {Array<Object>} Array of applicable criteria
 */
function getApplicableCriteria(projectDir = process.cwd(), modeOverride = null) {
  const criteria = loadCriteriaMapping();
  const currentMode = getReviewMode(projectDir, modeOverride);

  if (!criteria.criteria) {
    return [];
  }

  const applicable = [];
  for (const [id, criterion] of Object.entries(criteria.criteria)) {
    if (criterion.modes && criterion.modes.includes(currentMode)) {
      applicable.push({ id, ...criterion });
    }
  }

  return applicable;
}

/**
 * Check if a criterion is classified as objective (auto-evaluable)
 * @param {string} criterionId - Criterion identifier (e.g., 'title-clear')
 * @returns {boolean} True if criterion is objective, false if subjective or unknown
 */
function isObjective(criterionId) {
  const criteria = loadCriteriaMapping();

  if (!criteria.criteria || !criteria.criteria[criterionId]) {
    return false; // Unknown criteria default to subjective (safer — asks user)
  }

  return criteria.criteria[criterionId].type === 'objective';
}

/**
 * Get all objective criteria applicable to the current review mode
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @param {string|null} modeOverride - Transient mode override
 * @returns {Array<Object>} Array of objective criteria with id, name, autoCheck
 */
function getObjectiveCriteria(projectDir = process.cwd(), modeOverride = null) {
  return getApplicableCriteria(projectDir, modeOverride).filter(c => c.type === 'objective');
}

/**
 * Get all subjective criteria applicable to the current review mode
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @param {string|null} modeOverride - Transient mode override
 * @returns {Array<Object>} Array of subjective criteria with id, name
 */
function getSubjectiveCriteria(projectDir = process.cwd(), modeOverride = null) {
  return getApplicableCriteria(projectDir, modeOverride).filter(c => c.type === 'subjective');
}

/**
 * Get criteria that are filtered out for the current mode
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @param {string|null} modeOverride - Transient mode override
 * @returns {Array<Object>} Array of filtered criteria
 */
function getFilteredCriteria(projectDir = process.cwd(), modeOverride = null) {
  const criteria = loadCriteriaMapping();
  const currentMode = getReviewMode(projectDir, modeOverride);

  if (!criteria.criteria) {
    return [];
  }

  const filtered = [];
  for (const [id, criterion] of Object.entries(criteria.criteria)) {
    if (criterion.modes && !criterion.modes.includes(currentMode)) {
      filtered.push({ id, ...criterion });
    }
  }

  return filtered;
}

module.exports = {
  getReviewMode,
  shouldEvaluate,
  isObjective,
  getApplicableCriteria,
  getObjectiveCriteria,
  getSubjectiveCriteria,
  getFilteredCriteria,
  loadCriteriaMapping,
  loadFrameworkConfig
};
