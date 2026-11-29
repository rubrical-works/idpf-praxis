# Organizational Expectations
**Version:** 1.1
**Source:** Reference/Organizational-Expectations.md
**Purpose:** Define the convention for `.claude/Organizational-Expectations.md` — a small, project-owned file carrying team-local rules no model can infer. Addresses #2506 (PRD #2488).
## Why This Channel Exists
Three channels shape how Claude works in a project; only the third carries team-local rules:
- **Base model** (Anthropic) — general engineering competence
- **Domain specialist** (framework maintainer, `System-Instructions/Domain/`) — enumerable domain payload: WCAG SC numbers, cipher allow-lists, platform policy
- **Organizational expectations** (project owner) — **team-local rules true only here**
A specialist can tell Claude what WCAG 1.4.3 requires. It cannot know that *your* team blocks merges under 80% branch coverage or requires two approvals on anything touching billing.
## The Convention
| Property | Value |
|----------|-------|
| Path | `.claude/Organizational-Expectations.md` — in the project, not the hub |
| Writer | Project owner / tech lead — hand-authored |
| Format | Plain Markdown; short sections or a table |
| Size | **1–2 KB** (see Size Budget) |
| Git | **Commit it.** Teammates must get it on clone — see `Reference/Project-Artifact-Lifecycle.md` |
Write rules, not rationale. The file is read into a working session, so every sentence competes for context with the work itself.
### What Belongs
Review depth; test-pyramid expectations; blessed/forbidden tech; deploy gates; naming and branching deviations. Written as rules, e.g. *"Two approvals on anything under `billing/`; one elsewhere."* / *"Blessed: `date-fns`, `zod`, Postgres. Forbidden: `moment`, `lodash`."*
The test: **would a competent engineer new to this team get it wrong by default?** If yes it belongs; if the base model already does it unprompted, it does not.
### What Does Not Belong
Domain knowledge (specialist channel, or a domain library under `Domains/`); process framework rules (IDPF-Agile/Vibe ship those); architecture narrative, ADRs, onboarding docs (link, do not inline); secrets, credentials, or internal URLs that should not sit in a context window.
### Size Budget
Keep to **1–2 KB**. It is injected into the startup hook's `additionalContext`, which shares Claude Code's 10,000-character hook output limit with the startup block, row explanations and the specialist (~10–18 KB); placed before both, an oversized file pushes row explanations out and turns the specialist into a Read directive. A file too large to fit beside the startup block at all is not injected: the hook gives a Read directive instead and the row names the overage. The PRD's combined-load ceiling assumes it stays small. Exceeding 2 KB signals it has absorbed something belonging in a linked document.
## Delivery — Startup Hook Injection
**Tier 1 (hook delivery, #4041):** `.claude/hooks/startup-hook.js` reads `.claude/Organizational-Expectations.md` from the project root at session start and injects it into `additionalContext`, fenced between `--- BEGIN ORGANIZATIONAL EXPECTATIONS (.claude/Organizational-Expectations.md) ---` and `--- END ORGANIZATIONAL EXPECTATIONS ---` so its imperative prose is not read as a hook directive. Clearing the session delivers it again (matcher `clear`: `clear-hook.js` runs the startup routine).
| File state | Hook behavior |
|------------|---------------|
| Absent | Nothing: no context section, no row, no error |
| Present but unreadable (EACCES, EISDIR, locked) | Not injected; a row names the error and the context says the rules are not loaded. Only absence is silent |
| Within 2 KB | Injected in full; no row |
| Over 2 KB, still fits | Injected in full, never truncated; an `Organizational Expectations:` row names the byte count and the budget |
| Too large for the hook output limit | Not injected: a Read directive instead, and the row says so (past 10,000 characters the model sees only a preview) |
**Why not a CLAUDE.md directive:** the original design (#2506) had PHM emit a conditional Read directive; that half, `rubrical-worker/px-manager#988`, never shipped, so no deployed project read the file. The hook already ships everywhere, and injected content cannot be skipped the way a directive can (as with the specialist, #2503).
**Compaction — stated explicitly so it is not rediscovered as a bug:** hook delivery fixes reach, not compaction; the content is **not guaranteed to survive compaction**. `startup-hook.js` is registered on `SessionStart` matcher `startup` only (`framework-manifest.json` `deploymentFiles.hooksConfig`); `compact` runs `compact-hook.js`, which does not run the startup routine, so per `.claude/rules/03-startup.md` §Post-Compact Behavior the hook does not re-run and nothing re-injects the file. Measured on Claude Code 2.1.258 (#2736, `Docs/02-Advanced/Claude-Code-Dependencies.md` §Compaction Survival): rules came back in a fresh system-reminder and the summary contained none of them; one-time hook context has no such path back.
| Channel | Survives compaction |
|---------|--------------------|
| `.claude/rules/*.md` | Yes: re-injected (measured, #2736) |
| **Startup-hook `additionalContext` (this convention)** | **No guarantee: hook does not re-run on `compact`** |
| CLAUDE.md Read directive (retired design) | No: ordinary conversation content |
**Practical effect:** expectations can drop mid-session after a compaction and nothing announces it. Re-state the rule or start a fresh session.
**Tier 2 (deferred, out of scope):** re-inject on matcher `compact` too. Deferred per PRD #2488 until the gap proves a practical problem; first measure that `additionalContext` is honored on `compact` (only a hook's plain stdout has been observed reaching context there). Accepted cost, not an open defect.
## PHM-1 Contract (Praxis Hub Manager)
Re-scoped by #4041: **PHM needs no CLAUDE.md directive** — the startup hook delivers the file and ships with the hub. The former ask (a conditional Read directive in the bootstrap CLAUDE.md, and adding it to existing projects) is withdrawn. PHM still owns only what it already does: installing the `SessionStart` `startup` registration for `startup-hook.js` from `deploymentFiles.hooksConfig`. The file is project-owned and committed; PHM never writes it.
**Companion issue:** `rubrical-worker/px-manager#988` (PHM-1), to be re-scoped or closed.
## Related
- `Reference/Project-Artifact-Lifecycle.md` — classification row: commit-vs-ignore for this file
- `Overview/Framework-Overview.md` §System Instructions — where the channel sits relative to domain specialists
- `.claude/hooks/startup-hook.js` — the delivery: reads, injects and budgets the file
- `Docs/02-Advanced/Claude-Code-Dependencies.md` §Compaction Survival — the #2736 measurement behind the compaction table
**End of Organizational Expectations**
