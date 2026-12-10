#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.130.0
 * @description Extract CHANGELOG section and update GitHub Release page with formatted notes. Transforms raw CHANGELOG entries into standardized release page format with title, date, summary, and category sections. Used by /prepare-release post-tag phase.
 * @checksum sha256:placeholder
 *
 * This script is provided by the framework and may be updated.
 * Do not modify directly — changes will be overwritten on hub update.
 */

const fs = require('fs');
const path = require('path');
// Spawns bounded via lib/exec.js (#2469) — aliased to the original names
// so call sites are unchanged.
const { execTimed: execSync, execFileTimed: execFileSync } = require('./lib/exec.js');
// #4090: a mutating gh inside an idpf-implementer run is refused before it spawns.
const { guardGhArgs } = require('./lib/gh.js');

/** Every gh call this script makes, behind the #4090 implementer guard. */
function ghSync(args) {
    guardGhArgs(args, { spawnFns: [execFileSync], source: 'update-release-notes.js' });
    return execFileSync('gh', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}
const { validateVersion } = require('./lib/input-validation.js');

/**
 * Escape special regex characters in a string so it can be safely
 * interpolated into a RegExp pattern as a literal match.
 * @param {string} str - The string to escape
 * @returns {string} - The escaped string
 */
function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find a version's section in CHANGELOG text: `## [X.Y.Z] - YYYY-MM-DD`, then
 * everything up to the next `## [` heading or the end. LF or CRLF.
 *
 * The section ends only at a `## [` that begins a line (#3968): an unanchored
 * lookahead ended it at a heading quoted inline, truncating the release notes.
 * With the `m` flag `$` would match every line end, so end of input is
 * `(?![\s\S])`.
 * @param {string} changelog - CHANGELOG.md content
 * @param {string} version - Version, with or without a leading 'v'
 * @returns {RegExpMatchArray|null} match[1] is the date, match[2] the raw section
 */
function extractChangelogSection(changelog, version) {
    const escapedVersion = escapeRegex(version.replace('v', ''));
    const versionPattern = new RegExp(
        `## \\[${escapedVersion}\\]\\s*-\\s*(\\d{4}-\\d{2}-\\d{2})\\r?\\n([\\s\\S]*?)(?=^## \\[|(?![\\s\\S]))`,
        'm'
    );
    return changelog.match(versionPattern);
}

/**
 * Pre-tag check (#3877): can extractChangelogSection find this version's
 * section? /prepare-release runs it before the Step 3.2 commit, so a heading
 * Step 4.8 cannot read stops the release before the irreversible tag push.
 * @param {string} changelog - CHANGELOG.md content
 * @param {string} version - Version, with or without a leading 'v'
 * The result carries the section's category counts (#3968), so the check shows
 * where the section ended: a truncated section reads as missing categories.
 * @returns {{ok: boolean, expectedHeading: string, date?: string, counts?: Object<string, number>, message: string}}
 */
function checkChangelogSection(changelog, version) {
    const bare = String(version).replace(/^v/, '');
    const expectedHeading = `## [${bare}] - YYYY-MM-DD`;
    const match = extractChangelogSection(changelog, bare);
    if (match) {
        const counts = countCategoryItems(match[2]);
        const countText = Object.keys(counts).length
            ? Object.entries(counts).map(([category, n]) => `${category} ${n}`).join(', ')
            : 'no ### categories';
        return {
            ok: true,
            expectedHeading,
            date: match[1],
            counts,
            message: `CHANGELOG section found for ${bare} (${match[1]}): ${countText}`
        };
    }
    const vHeading = `## [v${bare}]`;
    const found = changelog.includes(vHeading) ? ` Found \`${vHeading}\` — remove the leading \`v\`.` : '';
    return {
        ok: false,
        expectedHeading,
        message: `No CHANGELOG section that update-release-notes.js can read for ${bare}: the heading must be \`${expectedHeading}\`.${found}`
    };
}

/**
 * Determine whether a version string carries a semver prerelease segment.
 *
 * Anchored on the version itself so the hyphen must directly follow
 * MAJOR.MINOR.PATCH. An unanchored alternation over the identifier names
 * (alpha|beta|rc) was rejected: it matches the identifier anywhere in the
 * string and misses prerelease segments outside that alternation.
 *
 * Detection is on the version, not on the caller — `/prepare-beta` and
 * `/prepare-release` both route through this script, and keying on the command
 * would leave the same hole open for any third caller added later (#2584).
 *
 * @param {string} version - Version tag, with or without the `v` prefix
 * @returns {boolean} - True when the version is a prerelease
 */
function isPrereleaseVersion(version) {
    return /^v?\d+\.\d+\.\d+-/.test(String(version));
}

/**
 * Check if a GitHub release exists for the given version
 * @param {string} version - The version tag (e.g., v1.0.0)
 * @returns {boolean} - True if release exists, false otherwise
 */
function releaseExists(version) {
    try {
        ghSync(['release', 'view', version, '--json', 'tagName']);
        return true;
    } catch {
        return false;
    }
}

/**
 * Sleep for specified milliseconds
 * @param {number} ms - Milliseconds to sleep
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * gh error substrings that mark a retryable race (#4032). Each phrase is
 * cited to its source (#4053), checked against gh 2.82.0 (2025-10-15):
 *
 * - 'already exists' — `gh release create` on a tag that already has a
 *   release. gh returns `api.HandleHTTPError(resp)` (cli/cli v2.82.0
 *   `pkg/cmd/release/create/http.go` createRelease), formatted by go-gh v2.12.2
 *   `pkg/api/errors.go`: an error item with code `already_exists` becomes
 *   `<Resource>.<Field> already exists` (errorCodeToMessage), appended to
 *   `HTTP 422: Validation Failed (<url>)`. The phrase comes from go-gh, not
 *   from the resource or field names, which GitHub's API supplies.
 * - 'release not found' — `shared.ErrReleaseNotFound`
 *   (cli/cli v2.82.0 `pkg/cmd/release/shared/fetch.go`), returned by
 *   FetchRelease, which `gh release edit` and `gh release view` call. Recorded:
 *   `gh release view v0.0.0-nonexistent-4053 --repo cli/cli --json tagName`
 *   with gh 2.82.0 printed `release not found` and exited 1.
 *
 * A create race reported in any other wording is still caught: a failed
 * create re-checks releaseExists() before deciding to throw (#4053).
 */
const RETRYABLE_RELEASE_ERRORS = ['already exists', 'release not found'];

/**
 * Update or create a GitHub release with retry logic
 * Handles race conditions where GitHub Actions may create the release
 * @param {string} version - The version tag
 * @param {string} notesFile - Path to the release notes file
 * @param {number} maxRetries - Maximum number of retries (default: 3)
 * @param {number} retryDelayMs - Delay between retries in ms (default: 2000)
 */
async function updateOrCreateRelease(version, notesFile, maxRetries = 3, retryDelayMs = 2000) {
    // A loop that never runs would return undefined, and main() would then
    // crash reading result.action (#4032).
    if (!Number.isInteger(maxRetries) || maxRetries < 1) {
        throw new Error(`maxRetries must be an integer >= 1, got ${maxRetries}`);
    }
    const prerelease = isPrereleaseVersion(version);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        let createAttempted = false;
        try {
            if (releaseExists(version)) {
                // Release exists - update it. The flag is passed in both
                // directions so a re-run converges on the correct state rather
                // than leaving a wrong flag in place (#2584).
                ghSync(['release', 'edit', version, '--notes-file', notesFile,
                    prerelease ? '--prerelease' : '--prerelease=false']);
                return { action: 'updated' };
            } else {
                // Release doesn't exist - create it. Stable versions pass no
                // flag at all, so GitHub's default "latest" handling applies.
                createAttempted = true;
                ghSync(['release', 'create', version, '--title', `Release ${version}`, '--notes-file', notesFile,
                    ...(prerelease ? ['--prerelease'] : [])]);
                return { action: 'created' };
            }
        } catch (err) {
            const errorMsg = err.message || '';
            // Only the two races are retried (#4032): "already exists" (the
            // release was created between our check and create — retry takes
            // the edit path) and "release not found" (not propagated yet).
            // Anything else — auth, network, a bad argument — will not heal
            // on a back-to-back retry, so it is thrown after one attempt.
            // A failed create re-checks releaseExists() first (#4053): when
            // the release now exists the race happened whatever gh's wording,
            // and the next attempt takes the edit path.
            const retryable = RETRYABLE_RELEASE_ERRORS.some(m => errorMsg.includes(m))
                || (createAttempted && releaseExists(version));
            if (!retryable) {
                throw err;
            }
            if (attempt >= maxRetries) {
                throw new Error(`Failed after ${maxRetries} attempts: ${errorMsg}`);
            }
            await sleep(retryDelayMs);
        }
    }
}

/**
 * Warn when the repository's GitHub Latest release is a prerelease-shaped tag.
 *
 * GitHub's Latest is "the most recent non-prerelease, non-draft release", and a
 * prerelease can never be set as Latest. A beta published before #2584 carries
 * `prerelease: false`, so it holds the Latest pointer indefinitely while every
 * later beta — correctly flagged — never appears as current (#2950).
 *
 * Detection and a pointer only: the re-flag is each project's own call (#2584),
 * so nothing here edits a release. Advisory — a 404 (no Latest yet), a stable
 * tag, an unexpected shape and any lookup failure all return no warning, and
 * this function never throws, so a lookup that cannot run cannot block a release.
 *
 * @returns {string[]} - Zero or one warning messages
 */
function checkLatestRelease() {
    let tag;
    try {
        tag = String(ghSync(['api', 'repos/{owner}/{repo}/releases/latest', '--jq', '.tag_name'])).trim();
    } catch {
        return [];
    }

    if (!isPrereleaseVersion(tag)) {
        return [];
    }

    return [
        `GitHub's Latest release is ${tag}, a prerelease-shaped tag published as a full release — ` +
        `it predates prerelease flagging (#2584). New prereleases cannot become Latest while it holds the pointer, ` +
        `so the repository page keeps advertising ${tag}. Remedy (one-time, per project, not run by this script): ` +
        `re-flag the mis-flagged prereleases with \`gh release edit <tag> --prerelease\`, taking the list from the API ` +
        `(\`gh release list\` / \`gh api repos/{owner}/{repo}/releases\`) rather than typing it. Before re-flagging, ` +
        `check for stable releases beneath the betas: Latest falls back to the newest of those.`
    ];
}

/**
 * Normalize a git remote to a public `https://github.com/<owner>/<repo>` URL.
 *
 * The result is published in the release notes' Full Changelog link, so it
 * never carries userinfo: a CI remote such as
 * `https://x-access-token:<TOKEN>@github.com/o/r.git` would otherwise publish
 * the token (#4033). scp-style (`git@github.com:o/r.git`) and `ssh://` GitHub
 * remotes are rewritten to https. Anything that is not github.com over
 * https or ssh returns null, so no broken compare link is written.
 *
 * @param {string} remote - Raw `git remote get-url origin` output
 * @returns {string|null} `https://github.com/<owner>/<repo>`, or null
 */
function normalizeRepoUrl(remote) {
    let candidate = String(remote || '').trim();
    // scp-style `[user@]host:path` has no scheme; give it one so URL parses it
    const colon = candidate.indexOf(':');
    if (colon > 0 && !candidate.includes('://')) {
        const authority = candidate.slice(0, colon);
        const host = authority.slice(authority.lastIndexOf('@') + 1);
        if (host && !host.includes('/')) {
            candidate = `ssh://${host}/${candidate.slice(colon + 1)}`;
        }
    }
    let parsed;
    try {
        parsed = new URL(candidate);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') return null;
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    // Split before stripping `.git`: a trailing slash (`/o/r.git/`) would
    // otherwise hide the suffix from an end-anchored match (#4085)
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length !== 2) return null;
    const repo = segments[1].replace(/\.git$/, '');
    if (!repo) return null;
    return `https://github.com/${segments[0]}/${repo}`;
}

/**
 * Get repository URL from git remote — credential-free, or null (#4033)
 */
function getRepoUrl() {
    try {
        const remote = execSync('git remote get-url origin', { encoding: 'utf8' }).trim();
        return normalizeRepoUrl(remote);
    } catch {
        return null;
    }
}

/**
 * Get previous tag before the current one
 *
 * The filter admits an optional semver prerelease segment. Excluding it meant
 * a beta tag was never found in the list, so `getPreviousTag` returned null and
 * every beta release page shipped without a Full Changelog link (#2584). Still
 * anchored on `v<major>.<minor>.<patch>`, so non-version tags — `skill/<name>/v*`
 * among them — remain excluded.
 */
function getPreviousTag(currentTag) {
    try {
        // Get all tags sorted by version, find the one before current
        const tags = execSync('git tag --sort=-v:refname', { encoding: 'utf8' })
            .trim()
            .split('\n')
            // Two flat patterns rather than `(?:-…+)?`: a `?` wrapping a `+` is
            // star height 2 and `security/detect-unsafe-regex` errors on it.
            .filter(t => /^v\d+\.\d+\.\d+$/.test(t) || /^v\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(t));

        const currentIndex = tags.indexOf(currentTag);
        if (currentIndex >= 0 && currentIndex < tags.length - 1) {
            return tags[currentIndex + 1];
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Count items in each category for summary generation
 */
function countCategoryItems(content) {
    const counts = {};
    const categoryRegex = /^### (\w+)/gm;
    let match;

    while ((match = categoryRegex.exec(content)) !== null) {
        const category = match[1];
        // Find the section content and count bullet points
        const sectionStart = match.index + match[0].length;
        const nextSection = content.slice(sectionStart).search(/^### \w+/m);
        const sectionContent = nextSection >= 0
            ? content.slice(sectionStart, sectionStart + nextSection)
            : content.slice(sectionStart);

        // Count top-level bullet points (lines starting with "- ")
        const items = sectionContent.match(/^- /gm) || [];
        counts[category] = items.length;
    }

    return counts;
}

/**
 * Generate summary based on category counts
 */
function generateSummary(counts) {
    const parts = [];

    if (counts.Added) {
        parts.push(`${counts.Added} new feature${counts.Added > 1 ? 's' : ''}`);
    }
    if (counts.Changed) {
        parts.push(`${counts.Changed} change${counts.Changed > 1 ? 's' : ''}`);
    }
    if (counts.Fixed) {
        parts.push(`${counts.Fixed} fix${counts.Fixed > 1 ? 'es' : ''}`);
    }
    if (counts.Removed) {
        parts.push(`${counts.Removed} removal${counts.Removed > 1 ? 's' : ''}`);
    }
    if (counts.Security) {
        parts.push(`${counts.Security} security update${counts.Security > 1 ? 's' : ''}`);
    }
    if (counts.Deprecated) {
        parts.push(`${counts.Deprecated} deprecation${counts.Deprecated > 1 ? 's' : ''}`);
    }
    if (counts.Documentation) {
        parts.push(`documentation updates`);
    }

    if (parts.length === 0) {
        return 'Maintenance release.';
    }

    // Determine release type
    const hasFeatures = counts.Added > 0;
    const hasOnlyFixes = !hasFeatures && counts.Fixed > 0;

    let prefix = '';
    if (hasOnlyFixes && Object.keys(counts).length <= 2) {
        prefix = 'Patch release with ';
    } else if (hasFeatures) {
        prefix = 'Feature release with ';
    } else {
        prefix = 'Release with ';
    }

    // Join parts with proper grammar
    if (parts.length === 1) {
        return prefix + parts[0] + '.';
    } else if (parts.length === 2) {
        return prefix + parts.join(' and ') + '.';
    } else {
        const last = parts.pop();
        return prefix + parts.join(', ') + ', and ' + last + '.';
    }
}

/**
 * Extract project name from CHARTER.md content
 * @param {string|null|undefined} charterContent - Raw content of CHARTER.md
 * @returns {string|null} - Project name or null if not found
 */
function getProjectName(charterContent) {
    if (!charterContent) return null;
    const match = charterContent.match(/^# Project Charter:\s*(.+)/m);
    if (!match) return null;
    return match[1].trim();
}

/**
 * Transform CHANGELOG content to release page format
 * @param {string} version - Version tag (e.g., v1.0.0)
 * @param {string} date - Release date (YYYY-MM-DD)
 * @param {string} rawContent - Raw CHANGELOG section content
 * @param {string|null} repoUrl - Repository URL for comparison link
 * @param {string|null} previousTag - Previous version tag for comparison link
 * @param {string|null} projectName - Project name from CHARTER.md (null = fallback)
 */
function transformToReleaseFormat(version, date, rawContent, repoUrl, previousTag, projectName) {
    // Promote heading levels: ### Category -> ## Category
    let content = rawContent.replace(/^### /gm, '## ');

    // Remove trailing horizontal rules
    content = content.replace(/\n---\s*$/, '');

    // Generate summary
    const counts = countCategoryItems(rawContent);
    const summary = generateSummary(counts);

    // Build formatted release notes (no # heading — GitHub displays release title)
    let notes = `**Release Date:** ${date}\n\n`;
    notes += `## Summary\n\n${summary}\n\n`;
    notes += content.trim();

    // Add comparison link if we have repo URL and previous tag
    if (repoUrl && previousTag) {
        notes += `\n\n---\n\n`;
        notes += `**Full Changelog:** [${previousTag}...${version}](${repoUrl}/compare/${previousTag}...${version})`;
    }

    return notes;
}

/**
 * `--check <version>`: run checkChangelogSection against ./CHANGELOG.md and
 * exit 1 when the section cannot be found. Reads only; publishes nothing.
 */
function runCheck(rawVersion) {
    let version;
    try {
        version = validateVersion(rawVersion || '');
    } catch (err) {
        console.log(JSON.stringify({ success: false, message: `--check needs a version: ${err.message}` }));
        process.exit(1);
    }
    const changelogPath = path.join(process.cwd(), 'CHANGELOG.md');
    if (!fs.existsSync(changelogPath)) {
        console.log(JSON.stringify({ success: false, message: 'CHANGELOG.md not found' }));
        process.exit(1);
    }
    const result = checkChangelogSection(fs.readFileSync(changelogPath, 'utf8'), version);
    console.log(JSON.stringify({
        success: result.ok,
        message: result.message,
        expectedHeading: result.expectedHeading,
        ...(result.date ? { date: result.date } : {}),
        ...(result.counts ? { counts: result.counts } : {})
    }));
    process.exit(result.ok ? 0 : 1);
}

/**
 * The latest version tag, for a run given no version argument (#4032).
 *
 * `--match 'v[0-9]*'` keeps `git describe` to version tags, so a nearer
 * `skill/<name>/vX` tag is never picked, and execFile passes the pattern with
 * no shell to expand it. The result is still validated: a `v1-foo` tag passes
 * the glob, and an unvalidated tag would reach the CHANGELOG lookup and
 * `gh release create`.
 * @returns {string} The tag, e.g. `v1.2.3`
 * @throws {Error} When no tag matches, or the tag is not a version
 */
function detectLatestVersionTag() {
    let tag;
    try {
        tag = String(execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe']
        })).trim();
    } catch {
        throw new Error('Version not provided and no tags found');
    }
    try {
        return validateVersion(tag);
    } catch (err) {
        throw new Error(`Version not provided, and the latest tag '${tag}' from git describe is not a version: ${err.message}`);
    }
}

/**
 * Last line of defense for the CLI (#4032): an error escaping main() is
 * printed as the same JSON failure the script's callers parse, with exit 1,
 * rather than surfacing as an unhandled promise rejection.
 * @param {Error} err
 */
function reportFatal(err) {
    console.log(JSON.stringify({
        success: false,
        message: `Failed to update release notes: ${err && err.message ? err.message : String(err)}`
    }));
    process.exit(1);
}

async function main() {
    if (process.argv[2] === '--check') {
        return runCheck(process.argv[3]);
    }

    // Get version from args or try to detect from latest tag. A bad argument
    // is reported through the JSON contract, never thrown out of main() (#4032).
    let version;
    if (process.argv[2]) {
        try {
            version = validateVersion(process.argv[2]);
        } catch (err) {
            console.log(JSON.stringify({ success: false, message: err.message }));
            process.exit(1);
            return;
        }
    }

    if (!version) {
        try {
            version = detectLatestVersionTag();
        } catch (err) {
            console.log(JSON.stringify({ success: false, message: err.message }));
            process.exit(1);
            return;
        }
    }

    // Ensure version has 'v' prefix for consistency
    if (!version.startsWith('v')) {
        version = 'v' + version;
    }

    // Set when the notes-file unlink fails; reported on success and failure alike.
    let cleanupWarning = null;

    try {
        // Read CHANGELOG.md
        const changelogPath = path.join(process.cwd(), 'CHANGELOG.md');
        if (!fs.existsSync(changelogPath)) {
            console.log(JSON.stringify({
                success: false,
                message: 'CHANGELOG.md not found'
            }));
            process.exit(1);
        }

        const changelog = fs.readFileSync(changelogPath, 'utf8');
        const match = extractChangelogSection(changelog, version);

        if (!match) {
            console.log(JSON.stringify({
                success: false,
                message: `No changelog section found for ${version}`
            }));
            process.exit(1);
        }

        const date = match[1];
        const rawContent = match[2].trim();

        // Get repo URL and previous tag for comparison link
        const repoUrl = getRepoUrl();
        const previousTag = getPreviousTag(version);

        // Read project name from CHARTER.md
        const charterPath = path.join(process.cwd(), 'CHARTER.md');
        let projectName = null;
        // nosemgrep: fs-exists-then-use -- existence only selects the missing-file branch; nothing is trusted on it, and a file removed in between makes the read fail (#4366 triage)
        if (fs.existsSync(charterPath)) {
            const charterContent = fs.readFileSync(charterPath, 'utf8');
            projectName = getProjectName(charterContent);
        }

        // Transform to release format
        const notes = transformToReleaseFormat(version, date, rawContent, repoUrl, previousTag, projectName);

        // Update GitHub release
        const notesFile = path.join(process.cwd(), `.tmp-release-notes.${process.pid}.${Date.now()}.md`);
        fs.writeFileSync(notesFile, notes);

        let result;
        try {
            result = await updateOrCreateRelease(version, notesFile);
        } finally {
            // A throw here would replace the publish result or its error
            // (#4032); a leftover .tmp- file is reported, and the startup
            // stale-scratch sweep collects it.
            try {
                fs.unlinkSync(notesFile);
            } catch (err) {
                cleanupWarning = `Could not remove the release notes file ${notesFile}: ${err.message}`;
            }
        }

        // Post-publish, advisory: never alters success or the exit code (#2950).
        const warnings = checkLatestRelease();
        if (cleanupWarning) warnings.push(cleanupWarning);

        console.log(JSON.stringify({
            success: true,
            message: `${result.action === 'created' ? 'Created' : 'Updated'} release notes for ${version}`,
            data: {
                version,
                date,
                previousTag,
                action: result.action,
                summary: generateSummary(countCategoryItems(rawContent))
            },
            warnings
        }));

    } catch (err) {
        console.log(JSON.stringify({
            success: false,
            message: `Failed to update release notes: ${err.message}`,
            ...(cleanupWarning ? { warnings: [cleanupWarning] } : {})
        }));
        process.exit(1);
    }
}

// Export for testing
module.exports = {
    isPrereleaseVersion,
    releaseExists,
    RETRYABLE_RELEASE_ERRORS,
    getPreviousTag,
    countCategoryItems,
    generateSummary,
    getProjectName,
    transformToReleaseFormat,
    updateOrCreateRelease,
    checkLatestRelease,
    getRepoUrl,
    normalizeRepoUrl,
    escapeRegex,
    extractChangelogSection,
    checkChangelogSection,
    detectLatestVersionTag,
    reportFatal,
    main
};

if (require.main === module) {
    main().catch(reportFatal);
}
