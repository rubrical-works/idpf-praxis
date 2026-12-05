#!/usr/bin/env node
// Rubrical Works (c) 2026
/**
 * @framework-script 0.127.0
 * implementer-gh-guard.js
 *
 * PreToolUse:Bash hook (#4090): an `idpf-implementer` run never mutates GitHub.
 * `.claude/agents/idpf/idpf-implementer.md` already says "Do not run `gh pmu
 * move`"; this makes it enforceable.
 *
 * The run is identified from the hook input, never from the brief: Claude Code
 * puts `agent_type` on PreToolUse input inside a subagent and omits it on the
 * main thread (confirmed by dumping live hook input, #4090). So the main
 * session's own `gh pmu move` — the Pre-Work Status Gate, Step 5 — is never
 * seen as an implementer's.
 *
 * Two things happen on an implementer's Bash call:
 *   1. its worktree is marked (`gh.js` markImplementerRun), so a `gh` a node
 *      script spawns is refused by `.claude/scripts/shared/lib/gh.js` — this
 *      hook sees only the command text, never what the script runs;
 *   2. a mutating `gh` / `gh pmu` in the command text is denied, and the
 *      refusal is logged for the Merge-Back Review Gate. Read-only queries
 *      (view, list, sub list) pass.
 *
 * The hook does NOT rewrite the command to carry an environment marker:
 * Claude Code checks permissions against a rewritten command, so every allow
 * rule stopped matching (verified hands-on, #4090).
 *
 * Fails open on any error, like every framework hook: recorded by the
 * heartbeat, never raised.
 */

'use strict';

/** The role this guard covers. A plugin-qualified name (`<ns>:idpf-implementer`) matches too. */
const IMPLEMENTER = /(^|:)idpf-implementer$/;

function isImplementer(agentType) {
  return typeof agentType === 'string' && IMPLEMENTER.test(agentType.trim());
}

/**
 * gh.js, or null where it is not deployed. It ships only with
 * enableGitHubWorkflow while this hook ships unconditionally; without it there
 * is no gh workflow to guard, so the hook allows everything. Any other load
 * error is raised, so a broken gh.js is recorded by the heartbeat, not hidden.
 */
function loadGh() {
  try {
    return require('../scripts/shared/lib/gh.js');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && /[\\/]gh\.js'?/.test(String(err.message).split('\n')[0])) return null;
    throw err;
  }
}

/**
 * The hook's decision for one input. Returns the JSON to print, or null to
 * allow silently. Side effects: marks the worktree and logs refusals.
 */
function decide(data, gh) {
  if (!data || data.tool_name !== 'Bash') return null;
  if (!isImplementer(data.agent_type)) return null;
  if (gh === undefined) gh = loadGh();
  if (!gh) return null;
  const command = data.tool_input && data.tool_input.command;
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  gh.markImplementerRun(cwd);
  if (typeof command !== 'string') return null;
  const refused = gh.mutatingGhCommands(command);
  if (refused.length === 0) return null;
  for (const c of refused) gh.recordGhRefusal({ cwd, command: c, source: 'hook' });
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: refused.map((c) => gh.refusalMessage(c)).join(' '),
    },
  };
}

// Heartbeat (#2917): installed only when run as the hook.
let heartbeat = { fail() {}, setCwd() {} };
if (require.main === module) {
  try { heartbeat = require('../scripts/shared/lib/hook-heartbeat.js').installHeartbeat('implementer-gh-guard'); } catch (_) { /* reported by the load check */ }
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  let data;
  try {
    data = JSON.parse(input);
  } catch (_) {
    return; // unparseable input — allow, silently
  }
  heartbeat.setCwd(data && data.cwd);
  const out = decide(data);
  if (out) process.stdout.write(JSON.stringify(out));
}

if (require.main === module) {
  main().catch((err) => {
    heartbeat.fail(err);
  });
}

module.exports = { decide, isImplementer, loadGh, IMPLEMENTER };
