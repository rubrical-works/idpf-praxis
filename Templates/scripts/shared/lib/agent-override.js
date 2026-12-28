// Rubrical Works (c) 2026
/**
 * @framework-script 0.133.0
 * @description Read the project's per-agent model and effort override and apply it to an idpf-* spawn request (#4553)
 *
 * Each `.claude/agents/idpf/*.md` definition declares a role default `model`
 * and `effort`. A user project holds its own copy of each (#4633), which an
 * upgrade replaces, so a project never edits them by hand: it sets
 * framework-config.json `agents.<name>.{ model, effort }` (schema:
 * framework-config.schema.json `properties.agents`, `$defs.agentOverride`),
 * which Praxis Hub Manager also re-applies to the copy's frontmatter at
 * upgrade, and every idpf-* spawn-request builder passes the request through
 * `withAgentOverride()`. A request's
 * `model` and `effort` take precedence over the definition's frontmatter, so a
 * set value wins; an unset one is left off the request and the definition
 * decides. `model: inherit` (#4632) is the one set value that is never put on
 * a request: the frontmatter, which Hub Manager also sets to `inherit`, gives
 * the session model. This is the one sanctioned route for a `model` on an idpf-* request
 * (#4044, narrowed by #4553; tests/agents/spawn-request-model.test.js). Under
 * CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1 a set `model` is left off too (#4593).
 *
 * A value the schema rejects (a full model ID, an unknown level) is
 * ignored here rather than passed to the Agent call, which would refuse it:
 * framework-config.js validates the file against the schema when it writes.
 *
 * `spawnLabel()` (#4560) names the resolved pair — the override, else the
 * definition's frontmatter, then the run-time environment variables that beat
 * both (#4566) — for every spawner's request `description`, the /review-issue
 * roster and the review comment's Reviewer line.
 *
 * Runtime dependencies: Node built-ins only.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Kept equal to framework-config.schema.json by tests/scripts/shared/lib/agent-override.test.js.
const AGENT_NAMES = Object.freeze([
  'idpf-implementer',
  'idpf-diff-reviewer',
  'idpf-issue-reviewer',
  'idpf-code-reviewer',
  'idpf-mockup-generator',
  'idpf-uml-verifier',
]);
const MODELS = Object.freeze(['sonnet', 'opus', 'haiku', 'fable', 'inherit']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * The project's override for one agent type: `{ model?, effort? }`, holding
 * only values the schema accepts. Empty when the type is not an overridable
 * agent, nothing is set, or framework-config.json is missing or unreadable.
 *
 * @param {string} agentType  the request's subagent_type
 * @param {string} root       the project root
 * @returns {{model?: string, effort?: string}}
 */
function readAgentOverride(agentType, root) {
  if (!AGENT_NAMES.includes(agentType) || typeof root !== 'string' || !root) return {};
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(root, 'framework-config.json'), 'utf8'));
  } catch {
    return {};
  }
  const entry = config && config.agents && config.agents[agentType];
  if (!entry || typeof entry !== 'object') return {};
  const out = {};
  if (MODELS.includes(entry.model)) out.model = entry.model;
  if (EFFORTS.includes(entry.effort)) out.effort = entry.effort;
  return out;
}

// Under this flag Claude Code takes no model from the frontmatter or the Agent call (#4566, #4593).
const isModelForced = (env) => Boolean(env) && env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE === '1';

/**
 * The request with the project's override for its `subagent_type` added; the
 * request unchanged — no `model` or `effort` key — when none applies. Under
 * `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` Claude Code refuses a model on the
 * Agent call, so the override's `model` is left off and its `effort` still
 * travels (#4593). An `inherit` model is left off the same way, because the
 * Agent call refuses the value (#4632). If the definition's frontmatter then
 * names another model, the request warns: `overrideWarning`, the same text
 * placed in `description` before its label. Nothing warns under the force flag,
 * or when the definition declares no readable model.
 *
 * @param {object} request  a spawn request naming its subagent_type
 * @param {string} root     the project root
 * @param {{env?: object}} [options]  `env` is the environment to read (default `process.env`)
 * @returns {object}
 */
function withAgentOverride(request, root, { env = process.env } = {}) {
  const override = readAgentOverride(request && request.subagent_type, root);
  const inherit = override.model === 'inherit';
  const forced = isModelForced(env);
  // The Agent call refuses `inherit`: the frontmatter gives the session model (#4632).
  if (forced || inherit) delete override.model;
  const out = Object.keys(override).length ? { ...request, ...override } : request;
  // Under force the frontmatter model is not used, so there is nothing to warn of.
  return inherit && !forced ? withInheritWarning(out, root) : out;
}

/** Where an agent's definition lives under the project root (a per-project copy in a user project). */
const DEFINITION_DIR = path.join('.claude', 'agents', 'idpf');
// A frontmatter model: an alias, `inherit`, or a full model ID — one token, nothing else.
const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The `model` and `effort` the agent's definition frontmatter declares
 * (`.claude/agents/idpf/<name>.md`): `{ model?, effort? }`. Empty when the
 * type is not an overridable agent, the file is missing or unreadable, or it
 * opens with no frontmatter. Only the frontmatter is read, never the body.
 *
 * @param {string} agentType
 * @param {string} root  the project root
 * @returns {{model?: string, effort?: string}}
 */
function readDefinitionDefaults(agentType, root) {
  if (!AGENT_NAMES.includes(agentType) || typeof root !== 'string' || !root) return {};
  let text;
  try {
    text = fs.readFileSync(path.join(root, DEFINITION_DIR, `${agentType}.md`), 'utf8');
  } catch {
    return {};
  }
  // A read that yields no text (a stubbed fs, an empty file) declares nothing.
  if (typeof text !== 'string') return {};
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== '---') return {};
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  const front = end === -1 ? [] : lines.slice(1, end);
  const value = (key) => {
    const line = front.find((l) => l.startsWith(`${key}:`));
    if (line === undefined) return undefined;
    const raw = line.slice(key.length + 1).trim();
    // YAML: a quoted scalar keeps any `#` inside it, and a comment may follow
    // the closing quote; an unquoted scalar ends where ` #` starts a comment.
    if (raw[0] === '"' || raw[0] === "'") {
      const close = raw.indexOf(raw[0], 1);
      const after = close === -1 ? null : raw.slice(close + 1);
      if (after !== null && (after.trim() === '' || /^\s+#/.test(after))) return raw.slice(1, close);
    }
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i).trim();
    }
    return raw;
  };
  const out = {};
  const model = value('model');
  const effort = value('effort');
  if (model && MODEL_TOKEN.test(model)) out.model = model;
  if (EFFORTS.includes(effort)) out.effort = effort;
  return out;
}

/**
 * The spawn-description label for an agent (#4560): `(<model>, <effort>)`,
 * from the value #4553 resolves — the project's framework-config.json
 * `agents.<name>` entry when set, otherwise the definition's frontmatter — then
 * the two environment variables Claude Code reads over both (#4566). A model
 * neither supplies reads `inherit` (the session model) and an effort `default`
 * (the session effort): never a guessed value. An `inherit` override is not
 * the model that runs — no request carries it — so the frontmatter's model is
 * named: `inherit` when it says so, otherwise the model it declares (#4632).
 *
 * `CLAUDE_CODE_EFFORT_LEVEL` beats the override and the frontmatter effort; a
 * value outside the levels is ignored. `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`
 * makes Claude Code ignore the frontmatter model and refuse a model on the
 * Agent call, so the model is `CLAUDE_CODE_SUBAGENT_MODEL` (one token) or, with
 * none, the session's (`inherit`). Without the force flag
 * `CLAUDE_CODE_SUBAGENT_MODEL` does not beat a definition's model and is not
 * read. The label is resolved where the spawner runs: a variable set only in
 * the host's environment is read only if the script inherits it.
 *
 * @param {string} agentType  the idpf-* role
 * @param {string} root       the project root
 * @param {{definition?: boolean, env?: object}} [options]  `definition: false`
 *   for a general-purpose run, which has no definition to supply a default;
 *   `env` is the environment to read (default `process.env`)
 * @returns {string}
 */
function spawnLabel(agentType, root, { definition = true, env = process.env } = {}) {
  const override = readAgentOverride(agentType, root);
  // An inherit override puts nothing on the request, so the definition's model runs (#4632).
  if (override.model === 'inherit') delete override.model;
  const resolved = { ...(definition ? readDefinitionDefaults(agentType, root) : {}), ...override };
  if (isModelForced(env)) {
    const forcedModel = env.CLAUDE_CODE_SUBAGENT_MODEL;
    if (typeof forcedModel === 'string' && MODEL_TOKEN.test(forcedModel)) resolved.model = forcedModel;
    else delete resolved.model;
  }
  if (env && EFFORTS.includes(env.CLAUDE_CODE_EFFORT_LEVEL)) resolved.effort = env.CLAUDE_CODE_EFFORT_LEVEL;
  return `(${resolved.model || 'inherit'}, ${resolved.effort || 'default'})`;
}

// A `(model, effort)` pair as spawnLabel() writes it; the pattern is the one every reader of a label shares (#4566).
const SPAWN_LABEL = /^\([^(),\n]+, [^(),\n]+\)$/;
const TRAILING_SPAWN_LABEL = / \([^(),\n]+, [^(),\n]+\)$/;

/**
 * `description` with its trailing `(model, effort)` label replaced by `label`,
 * for a request whose run differs from the one the label was built for (a
 * not-found re-spawn as general-purpose, #4566). A description with no trailing
 * label, or none at all, is returned unchanged: nothing is appended to text a
 * spawner did not label.
 *
 * @param {string|undefined} description
 * @param {string} label  a `(model, effort)` pair
 * @returns {string|undefined}
 */
function withSpawnLabel(description, label) {
  if (typeof description !== 'string' || !TRAILING_SPAWN_LABEL.test(description)) return description;
  return description.replace(TRAILING_SPAWN_LABEL, ` ${label}`);
}

// The request unchanged unless its definition names a model other than the
// `inherit` the override asks for (#4632). The text states the two configured
// values, so it stays true on a general-purpose re-spawn.
function withInheritWarning(request, root) {
  const { model } = readDefinitionDefaults(request.subagent_type, root);
  if (!model || model === 'inherit') return request;
  const warning = `[warning: agents.${request.subagent_type}.model is inherit, but its definition says ${model}]`;
  const out = { ...request, overrideWarning: warning };
  if (typeof out.description === 'string') {
    // The label stays last: every label reader and withSpawnLabel() match it at the end.
    const label = out.description.match(TRAILING_SPAWN_LABEL);
    out.description = label
      ? `${out.description.slice(0, label.index)} ${warning}${label[0]}`
      : `${out.description} ${warning}`;
  }
  return out;
}

module.exports = { AGENT_NAMES, MODELS, EFFORTS, readAgentOverride, withAgentOverride, readDefinitionDefaults, spawnLabel, withSpawnLabel, SPAWN_LABEL };
