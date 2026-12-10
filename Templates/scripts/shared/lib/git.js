// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * @description Git command utilities for tag retrieval, commit analysis, and repository state queries. Exports exec(), getLatestTag(), getCommitsSince(), and related helpers. Used by prepare-release, analyze-commits, and validation scripts.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 *
 * lib/git.js - Git command utilities
 */

// Spawns bounded via lib/exec.js (#2469). git runs with an argument list and
// no shell (#4366): a tag name or a path reaches git as one argument, so a
// `$(`, a backtick, a quote or a `;` in it is never shell syntax.
const { execFileTimed } = require('./exec.js');

/**
 * Execute a git command and return the output
 * @param {string[]} args - Git arguments, one element each
 * @returns {string} Command output
 * @throws {Error} If git command fails
 */
function exec(args) {
    try {
        return execFileTimed('git', args, { encoding: 'utf8' }).trim();
    } catch (err) {
        throw new Error(`git ${args.join(' ')} failed: ${err.message}`);
    }
}

/**
 * Get the latest semver tag
 * @returns {string|null} Latest tag or null if no tags exist
 */
function getLatestTag() {
    try {
        const tag = exec(['tag', '--sort=-v:refname']);
        const tags = tag.split('\n').filter(t => t.trim());
        // Find first tag that looks like a version (v1.2.3 or 1.2.3)
        for (const t of tags) {
            if (/^v?\d+\.\d+\.\d+/.test(t)) {
                return t;
            }
        }
        return tags[0] || null;
    } catch {
        return null;
    }
}

/**
 * Get commits since a specific tag
 * @param {string} tag - The tag to start from
 * @returns {Array<{hash: string, message: string}>} Array of commits; [] only
 *   when git log succeeded and listed nothing
 * @throws {Error} For a tag starting with `-`, an unresolvable tag, or a git
 *   failure (git missing, timeout); the spawn error is kept as `cause` (#4385)
 */
function getCommitsSince(tag) {
    // A ref never starts with `-`; one that does would be read as an option.
    if (tag && String(tag).startsWith('-')) {
        throw new Error(`getCommitsSince: invalid tag "${tag}": a tag that starts with "-" would be read by git as an option`);
    }
    const range = tag ? `${tag}..HEAD` : 'HEAD';
    let output;
    try {
        output = exec(['log', range, '--format=%H|%s']);
    } catch (err) {
        const since = tag ? `since tag "${tag}"` : 'on HEAD';
        throw new Error(`getCommitsSince: cannot list commits ${since}: ${err.message}`, { cause: err });
    }
    if (!output) return [];

    return output.split('\n')
        .filter(line => line.trim())
        .map(line => {
            const [hash, ...messageParts] = line.split('|');
            return {
                hash: hash.substring(0, 7),
                message: messageParts.join('|')
            };
        });
}

/**
 * Parse a conventional commit message
 * @param {string} message - The commit message
 * @returns {{type: string, scope: string|null, message: string, breaking: boolean}}
 */
function parseConventionalCommit(message) {
    // Split into two patterns to avoid nested quantifiers flagged by safe-regex
    // Match: type(scope)!: message or type(scope): message
    const withScope = message.match(/^(\w+)\(([^)]+)\)(!)? *: *(.+)/);
    if (withScope) {
        const [, type, scope, bang, msg] = withScope;
        return {
            type: type.toLowerCase(),
            scope: scope || null,
            message: msg,
            breaking: !!bang || message.includes('BREAKING CHANGE')
        };
    }
    // Match: type!: message or type: message
    const match = message.match(/^(\w+)(!)? *: *(.+)/);

    if (!match) {
        return {
            type: 'other',
            scope: null,
            message: message,
            breaking: false
        };
    }

    const [, type, bang, msg] = match;
    const scope = null;
    const breaking = !!bang || message.includes('BREAKING CHANGE');

    return {
        type: type.toLowerCase(),
        scope: scope || null,
        message: msg,
        breaking
    };
}

/**
 * Check if a file has uncommitted changes
 * @param {string} file - Path to the file
 * @returns {boolean} True if file is dirty
 */
function isDirty(file) {
    try {
        const status = exec(['status', '--porcelain', '--', file]);
        return status.length > 0;
    } catch {
        return false;
    }
}

/**
 * Get the diff for a file
 * @param {string} file - Path to the file
 * @returns {string} Diff output
 */
function getDiff(file) {
    try {
        return exec(['diff', '--', file]);
    } catch {
        return '';
    }
}

/**
 * Checkout a file to restore it to committed state
 * @param {string} file - Path to the file
 */
function checkout(file) {
    exec(['checkout', '--', file]);
}

/**
 * Get the current branch name
 * @returns {string} Branch name
 */
function getCurrentBranch() {
    return exec(['rev-parse', '--abbrev-ref', 'HEAD']);
}

/**
 * Check if we're in a git repository
 * @returns {boolean}
 */
function isGitRepo() {
    try {
        exec(['rev-parse', '--git-dir']);
        return true;
    } catch {
        return false;
    }
}

module.exports = {
    getLatestTag,
    getCommitsSince,
    parseConventionalCommit,
    isDirty,
    getDiff,
    checkout,
    getCurrentBranch,
    isGitRepo
};
