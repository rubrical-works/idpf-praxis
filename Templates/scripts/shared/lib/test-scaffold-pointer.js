#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.132.0
 * @description Which active testing domains can `/test-scaffold` generate
 *   configs, specs and CI jobs for? (#4419). Reads `framework-config.json`
 *   `activeDomains` and `projectSkills`, counts `test-scaffold` installed only
 *   when `project-skills-check.js` `checkProjectSkills` finds it on disk, and
 *   formats the one-line pointer /charter, /ci and /domain-config print. The
 *   CLI prints the line, or nothing. Read-only.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * ONLY `activeDomains` AND THE INSTALLED SKILLS. Detecting tooling a project
 * already has (an axe-core dependency, an existing a11y CI job) is a separate
 * follow-up; the pointer does not guess at it.
 *
 * SELF-HOSTED IS NOT EXEMPT HERE. `checkProjectSkills` exempts a self-hosted
 * repo because its startup row names Praxis Hub Manager's Repair. This check
 * names no remedy: it asks only whether the skill directory is there, so the
 * disk check runs for every project.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { checkProjectSkills } = require('./project-skills-check.js');

const SKILL = 'test-scaffold';

/**
 * The testing domains `test-scaffold` has a domain module for: the six
 * framework-backed testing domains, as `activeDomains` ids. SEO and privacy
 * have no parent testing framework and are not covered (PRD
 * Testing-Scaffold-Skill-Family).
 */
const TEST_SCAFFOLD_DOMAINS = Object.freeze([
  'accessibility', 'security', 'performance', 'chaos', 'contract', 'qa',
]);

/**
 * @param {object} args
 * @param {string} args.cwd - project root
 * @param {unknown} [args.activeDomains] - the config's `activeDomains`
 * @param {unknown} [args.projectSkills] - the config's `projectSkills`
 * @returns {string[]} the active domains test-scaffold covers, in
 *   `activeDomains` order; [] when the skill is not installed
 */
function coveredTestingDomains({ cwd, activeDomains, projectSkills }) {
  if (!Array.isArray(activeDomains)) return [];
  const covered = activeDomains.filter((d) => TEST_SCAFFOLD_DOMAINS.includes(d));
  if (covered.length === 0) return [];
  const { present } = checkProjectSkills({ cwd, projectSkills, selfHosted: false });
  return present.includes(SKILL) ? [...new Set(covered)] : [];
}

/**
 * @param {string[]} domains - covered domains
 * @returns {string} the one-line pointer, or '' when there is none
 */
function formatTestScaffoldPointer(domains) {
  if (!Array.isArray(domains) || domains.length === 0) return '';
  return `Testing domains active: ${domains.join(', ')}. /test-scaffold can generate their configs, specs and CI jobs.`;
}

/**
 * The pointer for the project at `cwd`, read from its framework-config.json.
 * A missing or unparseable config yields '' — the pointer is advice, never a
 * reason for the calling command to fail.
 * @param {string} [cwd]
 * @returns {string}
 */
function testScaffoldPointer(cwd = process.cwd()) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(cwd, 'framework-config.json'), 'utf8'));
  } catch {
    return '';
  }
  if (!config || typeof config !== 'object') return '';
  return formatTestScaffoldPointer(coveredTestingDomains({
    cwd, activeDomains: config.activeDomains, projectSkills: config.projectSkills,
  }));
}

if (require.main === module) {
  const line = testScaffoldPointer(process.argv[2] || process.cwd());
  if (line) console.log(line);
}

module.exports = {
  TEST_SCAFFOLD_DOMAINS,
  coveredTestingDomains,
  formatTestScaffoldPointer,
  testScaffoldPointer,
};
