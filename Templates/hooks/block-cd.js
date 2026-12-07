#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.128.0
 * block-cd.js
 *
 * PreToolUse hook that blocks working-directory changes in the Bash and
 * PowerShell tools (#3017).
 *
 * Both tools persist cwd between calls. A `cd` (or `Set-Location`) into a
 * subdirectory silently corrupts all subsequent relative paths,
 * causing scripts and commands to fail with misleading errors.
 *
 * Threat model (#4343): an accidental working-directory change — a `cd` an
 * agent or user types as part of an ordinary command line. Inputs crafted to
 * evade the hook (rare heredoc delimiter spellings, comments or quotes placed
 * to hide a separator, nested substitutions) are out of scope: the hook is a
 * guard rail, not a sandbox, and a command built to slip past it can change
 * the cwd by other means anyway.
 *
 * This hook reads tool_input.command, splits it into command segments
 * (at unquoted separators, skipping quoted text and heredoc bodies), and
 * returns a deny decision when any segment's command word — past leading
 * NAME=value assignments, reserved words and the command / builtin
 * prefixes — is a cwd-changing command standing alone (not a substring)
 * (#4119), directly or as the command line a Bash `eval` re-reads (#4156).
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

// A Bash heredoc opener: `<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`. Rarer spellings
// (`<<\EOF`, `<<E"OF"`, `<<''`) open none, so their bodies are checked as lines.
const HEREDOC = /^<<(-?)[ \t]*(['"]?)([A-Za-z_][\w.-]*)\2/;

/**
 * Split a command line into the raw text of each command segment (#4119) at
 * unquoted `;`, `&&`, `||`, `|`, `&`, `(`, `)`, newlines and a word-start `{`
 * or `}`. Quoted text and escaped characters are never split; a word-start
 * `#` comments out the rest of its line. Bash escapes with `\` and drops
 * heredoc bodies; PowerShell escapes with a backtick, so `\` is a path
 * character. Not a shell parser (see the threat model).
 * @param {string} command
 * @param {'bash'|'powershell'} shell
 * @returns {string[]}
 */
function splitSegments(command, shell) {
  const s = String(command);
  const bash = shell !== 'powershell';
  const esc = bash ? '\\' : '`';
  const segments = [];
  const heredocs = [];
  let current = '';
  const atWordStart = () => current === '' || /\s/.test(current[current.length - 1]);
  const endSegment = () => { segments.push(current); current = ''; };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === esc) { current += s.slice(i, i + 2); i += 2; continue; }
    if (c === "'" || c === '"') {
      // Single-quoted text is verbatim; in double quotes the escape still applies.
      let j = i + 1;
      while (j < s.length && s[j] !== c) j += c === '"' && s[j] === esc ? 2 : 1;
      current += s.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === '#' && atWordStart()) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    // A `<<<` here-string is one operator: never let its last two `<` read as a heredoc.
    if (bash && s.startsWith('<<<', i)) { current += '<<<'; i += 3; continue; }
    const heredoc = bash && s.startsWith('<<', i) ? HEREDOC.exec(s.slice(i)) : null;
    if (heredoc) {
      heredocs.push({ delim: heredoc[3], strip: heredoc[1] === '-' });
      current += heredoc[0]; i += heredoc[0].length; continue;
    }
    if (c === '\n' && heredocs.length) {
      endSegment();
      i++;
      for (const { delim, strip } of heredocs.splice(0)) {
        // No closing line means it opened no heredoc (`(( 1 << n ))`): read its lines as commands.
        const start = i; let closed = false;
        while (!closed && i < s.length) {
          const nl = s.indexOf('\n', i);
          const end = nl === -1 ? s.length : nl;
          const line = s.slice(i, end).replace(/\r$/, '');
          i = end + 1;
          closed = (strip ? line.replace(/^\t+/, '') : line) === delim;
        }
        if (!closed) { i = start; break; }
      }
      continue;
    }
    if ((c === '{' || c === '}') && atWordStart()) { endSegment(); i++; continue; }
    const op = SEPARATORS.find((o) => s.startsWith(o, i));
    if (op) { endSegment(); i += op.length; continue; }
    current += c;
    i++;
  }
  endSegment();
  return segments;
}

// A leading `NAME=value` word, its value joining quoted and unquoted parts (`A='two words'b`).
// eslint-disable-next-line security/detect-unsafe-regex -- each alternative starts with a distinct character, so no backtracking blowup
const ASSIGNMENT = /^\s*[A-Za-z_]\w*=(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])*/;

// Words that can stand before a command in its segment without being the
// command: reserved words opening a body or condition, `!`, the `time`
// reserved word (with its `-p`), and the `command` / `builtin` prefixes,
// which still run the built-in `cd`.
const LEADING_WORD = /^\s*(?:do|then|else|elif|if|while|until|!|time(?: -p)?|command|builtin)(?=\s)/;

// Bash `eval` re-reads its arguments as a command line in the current shell
// (#4156); an end-of-options `--` after it is not part of that line.
const EVAL = /^\s*eval\s+(?:--\s)?/;

/** A segment from its command word on: ASSIGNMENT and LEADING_WORD words dropped, in any order. */
function stripLeadingWords(segment) {
  let rest = segment;
  for (let m; (m = ASSIGNMENT.exec(rest) || LEADING_WORD.exec(rest));) rest = rest.slice(m[0].length);
  return rest;
}

/** Whether a segment's command word is a standalone working-directory change. */
function startsWithCd(segment) {
  const trimmed = segment.trimStart();
  // A cwd-changing name at start, followed by end-of-string, whitespace, or shell operators
  if (/^(?:cd|chdir|sl|set-location|pushd|push-location)(?:\s|$|;|&|\|)/i.test(trimmed)) {
    return true;
  }
  // PowerShell's space-less built-ins: `cd..` and `cd\`
  return /^cd(?:\.\.|\\)/i.test(trimmed);
}

/**
 * Whether any segment of a command line changes the working directory, in
 * either shell (#3017) or inside a Bash `eval`, whose arguments are re-read
 * with their quotes removed (#4156). Names match case-insensitively, as
 * PowerShell reads them. `options.shell` is `powershell` for the PowerShell
 * tool, otherwise `bash` (the default).
 * @param {string} command
 * @param {{shell?: 'bash'|'powershell'}} [options]
 * @returns {boolean}
 */
function isCdCommand(command, { shell = 'bash' } = {}) {
  return splitSegments(command, shell).some((segment) => {
    const rest = stripLeadingWords(segment);
    const evalWord = shell !== 'powershell' && EVAL.exec(rest);
    if (evalWord) return isCdCommand(rest.slice(evalWord[0].length).replace(/['"\\]/g, ''), { shell });
    return startsWithCd(rest);
  });
}

// The shell each registered tool runs; any other tool name reads as Bash.
const TOOL_SHELLS = { Bash: 'bash', PowerShell: 'powershell' };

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
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
  } catch {
    // Can't parse input — allow by default (silent)
    return;
  }

  heartbeat.setCwd(data?.cwd);
  const command = data.tool_input?.command;
  if (typeof command !== 'string') return;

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
    console.log(JSON.stringify({ decision: 'block', reason: DENY_REASON }));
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
