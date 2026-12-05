#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.127.0
 * block-cd.js
 *
 * PreToolUse hook that blocks working-directory changes in the Bash and
 * PowerShell tools (#3017).
 *
 * Both tools persist cwd between calls. A `cd` (or `Set-Location`) into a
 * subdirectory silently corrupts all subsequent relative paths,
 * causing scripts and commands to fail with misleading errors.
 *
 * This hook reads tool_input.command, splits it into command segments
 * (at unquoted separators, skipping heredoc bodies), and returns a deny
 * decision when any segment's command word — past leading NAME=value
 * assignments, reserved words and the command / builtin prefixes — is a
 * cwd-changing command standing alone (not a substring) (#4119), directly
 * or as the command line a Bash `eval` re-reads (#4156).
 *
 * One exception (#4178): a leading plain `cd <path>` whose target is already
 * the session's cwd is stripped through `updatedInput` instead of denied —
 * with no permissionDecision, so the rest still meets the permission rules.
 */

const fs = require('fs');
const path = require('path');

const DENY_REASON =
  'The `cd` command is blocked because it silently changes the working directory for all subsequent shell calls, breaking relative paths. ' +
  'Use absolute paths instead (e.g., `ls /full/path/to/dir`), or pass the directory to the command directly (e.g., `git -C /path log`).';

const SEPARATORS = ['&&', '||', ';', '|', '&', '(', ')', '\n'];

/**
 * The index after the quoted text that opens at `q` (a `'` or `"`), never
 * past `limit`. In double quotes a `\` escapes the next character.
 * @param {string} s
 * @param {number} q
 * @param {number} limit
 * @returns {number}
 */
function skipQuoted(s, q, limit) {
  let j = q + 1;
  while (j < limit && s[j] !== s[q]) j += (s[q] === '"' && s[j] === '\\') ? 2 : 1;
  return Math.min(j + 1, limit);
}

/**
 * The index after the `)` matching the `(` at `open`, read before `limit`
 * with quoted text skipped (#4276), or -1 when it is not closed there.
 * @param {string} s
 * @param {number} open
 * @param {number} limit
 * @returns {number}
 */
function closeParen(s, open, limit) {
  let depth = 0;
  for (let j = open; j < limit;) {
    if (s[j] === "'" || s[j] === '"') { j = skipQuoted(s, j, limit); continue; }
    if (s[j] === '(') depth++;
    else if (s[j] === ')' && --depth === 0) return j + 1;
    j++;
  }
  return -1;
}

/**
 * Split a command line into the raw text of each command segment (#4119):
 * at unquoted `;`, `&&`, `||`, `|`, `&`, `(`, `)`, newlines, and `{` / `}`
 * standing as words. Quoted text, escapes and `${…}` stay inside their
 * segment; `#` comments are dropped. The shell decides the rest: Bash
 * escapes with `\`, and has heredocs (bodies dropped) and `(( … ))`
 * arithmetic; PowerShell escapes with a backtick and reads `\` as a path
 * character (`C:\; Set-Location x` is two commands). Vendored, not
 * `gh.js` `splitShell`: `gh.js` ships only where `enableGitHubWorkflow` is on,
 * and a hook requires only what every install has. Not a full shell parser.
 * @param {string} command
 * @param {'bash'|'powershell'} shell
 * @returns {string[]}
 */
function splitSegments(command, shell) {
  const s = String(command);
  const bash = shell !== 'powershell';
  const esc = bash ? '\\' : '`';
  const segments = [];
  let current = '';
  const heredocs = [];
  const atWordStart = () => current === '' || /\s/.test(current[current.length - 1]);
  const endSegment = () => { segments.push(current); current = ''; };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j += (c === '"' && s[j] === esc) ? 2 : 1;
      current += s.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === esc) { current += s.slice(i, i + 2); i += 2; continue; }
    if (c === '$' && s[i + 1] === '{') {
      const end = s.indexOf('}', i);
      const j = end === -1 ? s.length : end + 1;
      current += s.slice(i, j);
      i = j;
      continue;
    }
    if (c === '#' && atWordStart()) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    // Arithmetic `$(( … ))` / `(( … ))` is one word: its `<<` is a shift, never a heredoc.
    // As in gh.js `splitShell` (#4276), `((` is arithmetic only when the `)` matching its
    // second `(` is directly followed by `)`. Otherwise (`((cd x) )`, `$((cd x) )`) bash
    // runs nested subshells, so the form falls through to the `(` separator.
    if (bash && (s.startsWith('$((', i) || (s.startsWith('((', i) && atWordStart()))) {
      const second = i + (c === '$' ? 2 : 1);
      const j = closeParen(s, second, s.length);
      if (j !== -1 && s[j] === ')') {
        // Bash still runs a `$( … )` or backtick substitution inside the
        // arithmetic, as gh.js reads it: its commands are segments of their own.
        // Bash expands both inside double quotes, so only single-quoted text
        // is skipped; a `'` inside double quotes is literal.
        let inDouble = false;
        for (let k = second + 1; k < j - 1; k++) {
          if (s[k] === '\\') { k++; continue; }
          if (s[k] === '"') { inDouble = !inDouble; continue; }
          if (s[k] === "'" && !inDouble) {
            k = skipQuoted(s, k, j - 1) - 1;
            continue;
          }
          if (s[k] === '`') {
            const close = s.indexOf('`', k + 1);
            const end = close === -1 || close > j - 1 ? j - 1 : close;
            segments.push(...splitSegments(s.slice(k + 1, end), shell));
            k = end;
            continue;
          }
          if (s[k] !== '$' || s[k + 1] !== '(') continue;
          // The whole `$(…)` is split again, so a nested `$(( … ))` stays
          // arithmetic and a `$( … )` yields the commands it runs.
          const close = closeParen(s, k + 1, j - 1);
          const end = close === -1 ? j - 1 : close;
          segments.push(...splitSegments(s.slice(k, end), shell));
          k = end - 1;
        }
        current += s.slice(i, j + 1);
        i = j + 1;
        continue;
      }
    }
    // A `<<<` here-string is one operator: never let its last two `<` read as a heredoc.
    if (bash && s.startsWith('<<<', i)) { current += '<<<'; i += 3; continue; }
    if (bash && s.startsWith('<<', i)) {
      let j = i + 2;
      const strip = s[j] === '-';
      if (strip) j++;
      while (s[j] === ' ' || s[j] === '\t') j++;
      // Quote removal on the delimiter word: `<<\EOF`, `<<E"OF"` and `<<'E'OF` all end at `EOF`.
      // A quoted empty word (`<<''`, `<<""`) still opens a heredoc: bash ends it at the first empty line.
      let delim = '';
      let quoted = false;
      while (j < s.length && !/[\s;&|()<>]/.test(s[j])) {
        if (s[j] === "'") {
          quoted = true;
          const end = s.indexOf("'", j + 1);
          const k = end === -1 ? s.length : end;
          delim += s.slice(j + 1, k);
          j = k + 1;
        } else if (s[j] === '"') {
          // In double quotes `\` escapes only `$`, `` ` ``, `"` and `\`; backslash-newline is a line continuation, dropped.
          quoted = true;
          j++;
          while (j < s.length && s[j] !== '"') {
            if (s[j] === '\\' && s[j + 1] === '\n') { j += 2; continue; }
            if (s[j] === '\\' && /[$`"\\]/.test(s[j + 1] || '')) j++;
            delim += s[j++];
          }
          j++;
        } else if (s[j] === '\\' && j + 1 < s.length) {
          // Backslash-newline is a line continuation: it contributes nothing.
          quoted = true;
          if (s[j + 1] !== '\n') delim += s[j + 1];
          j += 2;
        } else {
          delim += s[j++];
        }
      }
      if (delim || quoted) heredocs.push({ delim, strip });
      current += ' ';
      i = j;
      continue;
    }
    if (c === '\n' && heredocs.length) {
      endSegment();
      i++;
      for (const { delim, strip } of heredocs.splice(0)) {
        while (i < s.length) {
          const nl = s.indexOf('\n', i);
          const end = nl === -1 ? s.length : nl;
          const line = s.slice(i, end).replace(/\r$/, '');
          i = end + 1;
          if ((strip ? line.replace(/^\t+/, '') : line) === delim) break;
        }
      }
      continue;
    }
    if ((c === '{' || c === '}') && atWordStart() && (i + 1 >= s.length || /[\s;]/.test(s[i + 1]))) {
      endSegment();
      i++;
      continue;
    }
    const op = SEPARATORS.find((o) => s.startsWith(o, i));
    if (op) { endSegment(); i += op.length; continue; }
    current += c;
    i++;
  }
  endSegment();
  return segments;
}

/**
 * Drop a segment's leading `NAME=value` words; a value may join quoted and
 * unquoted parts (`W=".tmp-x"`, `A='two words'b`).
 * @param {string} segment
 * @returns {string}
 */
function stripAssignments(segment) {
  let rest = segment;
  for (;;) {
    const name = /^\s*[A-Za-z_][A-Za-z0-9_]*=/.exec(rest);
    if (!name) return rest;
    let i = name[0].length;
    while (i < rest.length && !/\s/.test(rest[i])) {
      const c = rest[i];
      if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < rest.length && rest[j] !== c) j += (c === '"' && rest[j] === '\\') ? 2 : 1;
        i = j + 1;
      } else {
        i += c === '\\' ? 2 : 1;
      }
    }
    rest = rest.slice(i);
  }
}

/**
 * Check if a command line changes the working directory anywhere — at its
 * start, after a separator, or behind leading `NAME=value` words (#4119) —
 * in either shell the hook is registered for (#3017), or inside a Bash
 * `eval` (#4156).
 * Matched case-insensitively — PowerShell names are case-insensitive.
 * Must match: cd, cd /, cd .., cd "path", cd ~, Set-Location, sl, chdir,
 *   Push-Location, pushd, and the space-less built-ins cd.. and cd\
 * Must NOT match: abcd, lcd, cdir, echo cd, Get-Location, slack
 * `options.shell` picks how the line is read: `powershell` for the
 * PowerShell tool, otherwise `bash` (the Bash tool, and the default).
 * @param {string} command
 * @param {{shell?: 'bash'|'powershell'}} [options]
 * @returns {boolean}
 */
function isCdCommand(command, { shell = 'bash' } = {}) {
  return splitSegments(command, shell).some((segment) => {
    const rest = stripLeadingWords(segment);
    if (shell !== 'powershell') {
      // Bash `eval` re-reads its arguments as a command line in the current
      // shell, so `eval cd dir` / `eval "cd dir"` change its cwd (#4156); an
      // end-of-options `--` after it is not part of that command line.
      const evalWord = /^\s*eval(?=\s)/.exec(rest);
      if (evalWord) {
        const args = rest.slice(evalWord[0].length).replace(/^\s+--(?=\s)/, '');
        return isCdCommand(unquoteWords(args), { shell });
      }
    }
    return startsWithCd(rest);
  });
}

/**
 * Remove one level of Bash quoting from a segment's text, as the shell does
 * before `eval` sees its arguments: single-quoted text is literal, a
 * double-quoted `\` escapes only `$`, `` ` ``, `"` and `\`, an unquoted `\`
 * escapes the next character.
 * @param {string} text
 * @returns {string}
 */
function unquoteWords(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const j = end === -1 ? text.length : end;
      out += text.slice(i + 1, j);
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && '$`"\\'.includes(text[j + 1])) j++;
        out += text[j] ?? '';
        j++;
      }
      i = j + 1;
    } else if (c === '\\') {
      out += text[i + 1] ?? '';
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// The shell each registered tool runs; any other tool name reads as Bash.
const TOOL_SHELLS = { Bash: 'bash', PowerShell: 'powershell' };

// Words that can stand before a command in its segment without being the
// command: reserved words opening a body or condition, `!`, the `time`
// reserved word (with its `-p`), and the `command` / `builtin` prefixes,
// which still run the built-in `cd`.
const LEADING_WORD = /^\s*(?:do|then|else|elif|if|while|until|!|time(?: -p)?|command|builtin)(?=\s)/;

/**
 * Drop a segment's leading `NAME=value` words and the reserved words and
 * prefixes in LEADING_WORD, in any order, up to the command word.
 * @param {string} segment
 * @returns {string}
 */
function stripLeadingWords(segment) {
  let rest = segment;
  for (;;) {
    const next = stripAssignments(rest);
    const word = LEADING_WORD.exec(next);
    if (!word) return next;
    rest = next.slice(word[0].length);
  }
}

/**
 * Check if one command segment starts with a working-directory change as a
 * standalone command.
 * @param {string} segment
 * @returns {boolean}
 */
function startsWithCd(segment) {
  const trimmed = segment.trimStart();
  // A cwd-changing name at start, followed by end-of-string, whitespace, or shell operators
  if (/^(?:cd|chdir|sl|set-location|pushd|push-location)(?:\s|$|;|&|\|)/i.test(trimmed)) {
    return true;
  }
  // PowerShell's space-less built-ins: `cd..` and `cd\`
  return /^cd(?:\.\.|\\)/i.test(trimmed);
}

// A plain `cd <path>` alone in a segment, its target one literal word (#4178):
// single-quoted, double-quoted with no expansion, or unquoted with no shell
// metacharacter. Bash reads an unquoted `\` as an escape and a quoted `\$`,
// `\``, `\"`, `\\` as one; PowerShell reads `\` as a path character, expands
// `$` and escapes with a backtick inside double quotes.
const PLAIN_CD = {
  bash: /^\s*cd\s+('[^']*'|"(?:[^"$`\\]|\\(?![$`"\\\n]))*"|[^\s'"$`\\;&|<>(){}*?[\]~#-][^\s'"$`\\;&|<>(){}*?[\]~#]*)\s*$/,
  powershell: /^\s*cd\s+('[^']*'|"[^"$`]*"|[^\s'"$`;&|<>(){}*?[\]~#-][^\s'"$`;&|<>(){}*?[\]~#]*)\s*$/i,
};

// The separators after which the rest runs exactly as it would after a
// successful cd: `;`, `&&` and a newline. `||`, `|` and `&` change whether
// or where the rest runs, so they are never stripped.
const STRIPPABLE_SEPARATOR = /^(?:&&|;|\r?\n)\s*/;

function defaultRealpath(p) {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

/**
 * Resolve a cd target and the session cwd to comparable keys under the
 * platform's path rules: an MSYS `/e/…` drive path read as `E:/…` on win32,
 * realpath applied where both exist, case folded on win32.
 * The target follows the shell that will run the cd (#4184): only Bash reads
 * `/e/…` as a drive — PowerShell roots it on the current drive, as
 * `path.win32.resolve` does — and a Bash rooted non-drive target (`/tmp`)
 * depends on the MSYS mount table, which is not read here, so it is never
 * the cwd (fail closed).
 * @param {string} target
 * @param {string} cwd
 * @param {{shell?: 'bash'|'powershell', platform: string, realpath: (p: string) => string|null}} options
 * @returns {boolean} true when the target is the cwd
 */
function sameDirectory(target, cwd, { shell = 'bash', platform, realpath }) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const msysDrive = /^\/([A-Za-z])(?=\/|$)/;
  // `$1:/`, not `$1:`: a bare `E:` resolves drive-relative (to the cwd), but
  // MSYS `/e` is the drive root.
  const drive = (s) => (win ? s.replace(msysDrive, '$1:/') : s);
  const bash = shell !== 'powershell';
  if (win && bash && target.startsWith('/') && !msysDrive.test(target)) return false;
  const resolvedCwd = p.resolve(drive(cwd));
  const resolvedTarget = p.resolve(resolvedCwd, bash ? drive(target) : target);
  const realCwd = realpath(resolvedCwd);
  const realTarget = realpath(resolvedTarget);
  const [a, b] = realCwd && realTarget ? [realCwd, realTarget] : [resolvedCwd, resolvedTarget];
  return win ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The command with a leading no-op `cd` removed (#4178), or null when the
 * command must be denied as before. Rewritten only when the first segment is
 * a plain `cd <literal path>` resolving to `cwd`, the separator after it is
 * `;`, `&&` or a newline, something follows, and nothing after it changes
 * the working directory. Anything unresolvable — a missing cwd, an
 * expansion, a quote the pattern cannot close — yields null (fail closed).
 * @param {string} command
 * @param {string} cwd - the hook input's cwd
 * @param {{shell?: 'bash'|'powershell', platform?: string, realpath?: (p: string) => string|null}} [options]
 * @returns {string|null}
 */
function noOpCdRewrite(command, cwd, { shell = 'bash', platform = process.platform, realpath = defaultRealpath } = {}) {
  if (typeof command !== 'string' || typeof cwd !== 'string' || cwd === '') return null;
  const [first] = splitSegments(command, shell);
  if (!command.startsWith(first)) return null;
  const match = PLAIN_CD[shell === 'powershell' ? 'powershell' : 'bash'].exec(first);
  if (!match) return null;
  const word = match[1];
  const target = /^['"]/.test(word) ? word.slice(1, -1) : word;
  if (target === '' || target.startsWith('-')) return null;
  const separator = STRIPPABLE_SEPARATOR.exec(command.slice(first.length));
  if (!separator) return null;
  const rest = command.slice(first.length + separator[0].length);
  if (rest.trim() === '' || isCdCommand(rest, { shell })) return null;
  return sameDirectory(target, cwd, { shell, platform, realpath }) ? rest : null;
}

// Heartbeat (#2917): records this hook's outcome under the project root for the
// startup Hook Health row. Installed only when run as the hook — the test suite
// requires this module and must not write a heartbeat for its own process.
let heartbeat = { fail() {}, setCwd() {} };
if (require.main === module) {
  try { heartbeat = require('../scripts/shared/lib/hook-heartbeat.js').installHeartbeat('block-cd'); } catch (_) { /* reported by the load check */ }
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let data;
  try {
    data = JSON.parse(input);
  } catch {
    // Can't parse input — allow by default (silent)
    return;
  }

  heartbeat.setCwd(data?.cwd);
  const command = data.tool_input?.command;
  if (typeof command !== 'string') {
    return;
  }

  const shell = TOOL_SHELLS[data.tool_name];
  if (isCdCommand(command, { shell })) {
    const rewritten = noOpCdRewrite(command, data.cwd, { shell });
    if (rewritten !== null) {
      // No permissionDecision (#4178): `allow` would skip the permission
      // prompt for whatever follows the cd, so the rewritten command goes
      // through the session's permission rules and mode unchanged.
      const stripped = command.slice(0, command.length - rewritten.length).trim().replace(/\s*(?:&&|;)$/, '');
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          updatedInput: { ...data.tool_input, command: rewritten },
          additionalContext: `block-cd: removed the leading \`${stripped}\` — that directory is already the working directory, so the prefix is unnecessary; run the command without it.`,
        },
      }));
      return;
    }
    console.log(JSON.stringify({
      decision: 'block',
      reason: DENY_REASON
    }));
  }
  // Silent return = allow
}

main().catch((err) => {
  // Errors should not block the tool — fail open. Recorded, not raised (#2917).
  heartbeat.fail(err);
});

if (typeof module !== 'undefined') {
  module.exports = { isCdCommand, noOpCdRewrite, DENY_REASON };
}
