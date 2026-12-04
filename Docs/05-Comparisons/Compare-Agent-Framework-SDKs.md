# Code-First Agent SDKs vs. the IDPF Ecosystem

**Date:** 2026-12-03
**Compared against:** the nine code-first SDKs in Sivasankar Natarajan's infographic *How to Choose The Right AI Agent Framework*, each checked against its GitHub repository on 2026-12-03 (description, license and latest release, pinned below); IDPF 0.125.0 together with gh-pmu 1.8.0, Praxis Hub Manager, `idpf-skills-dev` and `idpf-phm-project-templates`
**Topic:** Whether the IDPF ecosystem is an "agent framework" in the sense these SDKs are, where they overlap, and what would transfer

---

## The Short Answer

They sit at different layers. Each SDK is a **library you build an agent with**: your code holds the model client, the loop, the tools and the state, and you host the result. The IDPF ecosystem is a **process layer on top of an agent that already exists**, Claude Code. It ships no model client and no agent loop (its runtime dependencies are `ajv`, `ajv-formats`, `http-server` and `yaml`). What it adds is the part the SDKs leave to you: what the agent works on, in what order, behind which gates, with its state kept in GitHub so it survives the session.

So none of the SDKs is a substitute for IDPF, and IDPF is no substitute for them. An SDK is the right tool for **shipping an agent as part of a product**. IDPF is the right tool for **governing an AI coding agent that builds a product**. The infographic's decision flow has no row for that second need.

---

## What the IDPF Ecosystem Is, as One System

| Part | Role in the system | Agent-framework analogue |
|---|---|---|
| **IDPF** (this repository, distributed as `idpf-praxis`) | Process (IDPF-Agile), 59 slash commands, 9 auto-loaded rules, hooks, 269 deterministic Node scripts, 102 metadata registries, 11 domain knowledge libraries, 17 domain specialists, 5 subagent definitions | Orchestration, prompts, tool definitions, guardrails |
| **gh-pmu** (GitHub CLI extension) | Board status, sub-issue hierarchy, branch trackers, batch moves | The state store and checkpointer |
| **Praxis Hub Manager** (desktop app) | Installs the framework once into a hub and links each project to it | Packaging and deployment |
| **idpf-skills-dev** → `idpf-praxis-skills` | Skills authored and published separately, imported with `/fw-import-skills` | A tool and plugin registry |
| **idpf-phm-project-templates** → `idpf-templates` | Templates are developed here and published to `rubrical-works/idpf-templates`, which Praxis Hub Manager reads. Each supplies a pre-filled charter, skill assignments and configuration for a new project | Project starters and templates |
| **Claude Code** (not part of the ecosystem) | The model, the agent loop, tool execution, subagents, worktrees | The SDK itself |

The counts come from the derived entity summary for this session, not from stored numbers. Praxis Hub Manager is described from the charter's companion table and its GitHub repository listing, and the templates repository from its README; neither one's source code was read for this comparison.

---

## The SDKs, Checked Against Their Repositories

The infographic's tags date quickly. This table puts its claim beside the repository's state on the comparison date.

| SDK | Infographic says | Repository on 2026-12-03 |
|---|---|---|
| LangGraph | 1.0 · Oct 2025; stateful, graph-based flows | `1.2.25`; "Build resilient agents." |
| CrewAI | Python · OSS; role-based teams | `1.15.48`; role-playing autonomous agents working together |
| Microsoft Agent Framework | 1.0 · Apr 2026; .NET or Python on Azure | `python-1.26.0`; Python and .NET, agents and multi-agent workflows |
| Mastra | 1.0 · Jan 2026; TypeScript | `@mastra/core@1.87.0`; TypeScript framework for AI apps and agents |
| OpenAI Agents SDK | Mar 2025; light SDK with handoffs | `v0.26.2`, still pre-1.0; "lightweight … multi-agent workflows" |
| Google ADK | Apr 2025; Gemini and Google Cloud | `v2.16.0`; code-first toolkit for building, evaluating and deploying agents |
| Pydantic AI | 1.0 · Sep 2025; type-safe, validated outputs | `v2.78.0`; "typed end to end" |
| LlamaIndex Agents | Workflows; agents over documents | `v0.14.26`; now describes itself as a document processing platform |
| Strands Agents | AWS · May 2025; model-driven SDK on AWS | Repository renamed to `strands-agents/harness-sdk` (`harness-python/v0.7.0`); Python and TypeScript, "any model, any cloud" |

Two of the infographic's claims no longer match the source. Pydantic AI is on major version 2, not 1. Strands no longer presents itself as AWS-only, and its old repository URL redirects.

---

## Side by Side, by Each SDK's "Use When"

| The SDK's reason to choose it | Closest IDPF mechanism | Where they differ |
|---|---|---|
| **LangGraph**: stateful, graph-based flows | Issue status is a state machine on the board (`backlog → ready → in_progress → in_review → done`); a run's steps live in Claude Code's task list | LangGraph's graph is code you write and its state is a checkpoint. IDPF's "graph" is a fixed process in command specs, and its state is GitHub issues, bodies and commits. It survives compaction, new sessions and new machines, and a person can read it. It can't be reshaped per run. |
| **CrewAI**: role-based teams, fast | 17 selectable domain specialists; subagent roles (`idpf-implementer`, `idpf-issue-reviewer`, `idpf-diff-reviewer`, `idpf-code-reviewer`) | A crew's agents converse to reach a result. IDPF's roles never converse: each gets a brief, returns schema-checked JSON, and the main session owns every gate and state change. |
| **Microsoft Agent Framework**: .NET or Python on Azure | None | IDPF is tied to Claude Code and GitHub, not to a cloud. |
| **Mastra**: agents in TypeScript | The scripts are JavaScript, but they are deterministic helpers (preambles, gates, finalizers), not agents | Mastra puts the model inside your code. IDPF takes mechanical work out of the model and into code (see [Code vs Commands](../03-Philosophy/Code-vs-Commands.md)). |
| **OpenAI Agents SDK**: light, with handoffs | `/work` hands each issue to an implementer with a brief and acts on its result; a review hands off to `/resolve-review`; sessions announce work to each other through a ledger | An SDK handoff passes control inside one process. An IDPF handoff goes through a durable artifact (the issue body, a findings file, a ledger entry) that the next step reads, possibly in another session. |
| **Google ADK**: Gemini and Google Cloud | None for the platform; ADK's evaluation tooling has a partial analogue in the review gates | — |
| **Pydantic AI**: type-safe, validated outputs | JSON Schema contracts validated with `ajv`: `implementer-result-schema.json`, `issue-reviewer-result-schema.json`, the review `findings-schema.json`, and the `--schema` envelopes some scripts expose | Pydantic AI validates a model response inside the call. IDPF validates at step boundaries, when a script reads what an agent wrote. A script without `--schema` has no machine-readable contract (see [cli-for-agents](Compare-Cli-For-Agent.md)). |
| **LlamaIndex Agents**: agents over documents | 11 domain knowledge libraries and on-demand reference files, read by explicit path when a step needs them | No index and no retrieval. IDPF loads the file a step names, which avoids retrieval misses but only reaches knowledge someone wired into a step. |
| **Strands Agents**: model-driven | Claude Code itself is model-driven. IDPF constrains it with STOP boundaries, review and status gates, scope-drift checks and anti-hallucination rules | Strands gives the model more room. IDPF deliberately gives it less (see [Intentional Friction](../03-Philosophy/Intentional-Friction.md)). |

---

## What the SDKs Have That IDPF Does Not

- **A product runtime.** Every SDK above produces something you can deploy and call. IDPF produces commits and issues; there is nothing to host.
- **Model choice.** Most of these SDKs support several model providers. IDPF inherits whatever Claude Code runs.
- **Programmable flows.** A LangGraph or Agent Framework workflow is defined per application. IDPF's flow is the framework's, varied through arguments, configuration and extension points, not by writing a new graph.
- **Conversational multi-agent patterns.** Group chat, debate and agent-to-agent negotiation are not in IDPF, on purpose. See [Sequential vs Swarm](../03-Philosophy/Sequential-vs-Swarm.md).

## What IDPF Has That the SDKs Leave to You

- **A development process**: charter scope, proposals, PRDs, backlog, reviews, TDD, release.
- **State a person can audit**: every decision lands in an issue, a commit or a registry, never only in a context window.
- **Hard stops**: issues close only when the user says so; analysis keywords stop before implementation; STOP boundaries in specs.
- **Distribution across many projects**: one hub, many linked projects, one update path.
- **Accumulated rules**: anti-hallucination, shell safety and peer-session etiquette, each learned from a recorded failure.

---

## What Would Transfer

| Idea | Seen in | Where it would land in IDPF | Effort |
|---|---|---|---|
| Typed contracts at every agent boundary, not only the two subagent results | Pydantic AI | Extend `--schema` coverage across `.claude/scripts/shared/` | M |
| An evaluation harness that runs a command spec against recorded fixtures and scores the outcome | Google ADK (evaluation is part of its stated scope) | `/idpf-measure` measures timing; scoring outcomes would be new | L |
| One traced timeline per run (steps, tool calls, gate verdicts) | Common to several of these SDKs | `/idpf-measure` and the `measure-tap` hook are the nearest starting point | M |

Each row is a direction, not a plan. None is filed.

## What Would Not Transfer

- **An in-process agent loop or model client.** Adding one would duplicate Claude Code and break IDPF's premise that the host agent runs the loop.
- **Conversation between agents as the coordination channel.** It conflicts with keeping state on disk, which compaction recovery and cross-session handoff depend on.
- **Per-application flow graphs.** IDPF's value is the same gated process in every project. Graphs you can reshape per project would turn it into an SDK.

---

## Running Both

The layers stack. A team building an agent product with, say, LangGraph or Pydantic AI can develop that product under IDPF: the SDK is the project's tech stack, recorded in its charter, and IDPF governs how Claude Code builds it. Nothing in IDPF depends on which agent SDK a project uses.

**Found along the way:** [Hub and Project Architecture](../02-Advanced/Hub-and-Project-Architecture.md) says the hub symlinks `.claude/skills/` and holds "25 domain specialists, 38 skills". Rule `05-windows-shell.md` says skills are copied into projects, and this session's derived counts are 17 specialists and 17 skills.

---

**End of Comparison**
