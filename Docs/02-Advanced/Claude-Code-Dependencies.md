# Claude Code Dependencies

**Date:** 2026-02-23
**Topic:** What IDPF depends on from Anthropic's Claude Code CLI, and what would break if it changed

---

## Overview

IDPF is built entirely on top of [Claude Code](https://claude.ai/code), Anthropic's CLI tool for working with Claude. Every slash command, every hook, every rule, and every skill flows through Claude Code's architecture. This document catalogs those dependencies so the project can track Claude Code changes and plan accordingly.

IDPF does not pin a minimum Claude Code version. There is no compatibility check at install time or session startup. If Claude Code changes its directory conventions, hook system, or command spec format, IDPF will break silently.

---

## The `.claude/` Directory Contract

Claude Code expects a `.claude/` directory at the project root. IDPF uses every supported subdirectory:

```
.claude/
├── commands/          Markdown files → slash commands (/work, /done, /bug, etc.)
├── rules/             Markdown files → auto-loaded at session start
├── hooks/             JavaScript files → event-driven automation
├── scripts/shared/    JavaScript files → utility scripts called by commands
├── scripts/shared/lib/ shared libraries
├── metadata/          JSON registries → skill, extension, review config
├── skills/             Extracted skill packages (on-demand)
├── extensions/         Project-specific extension code
└── settings.local.json Hook registration and permissions
```

If Claude Code stops recognizing `.claude/` as a special directory, or renames any subdirectory, all of IDPF stops working.

---

## Feature-by-Feature Dependencies

### 1. Slash Commands (60 commands, 48 deployed to users)

**How it works:** Claude Code discovers `.md` files in `.claude/commands/` and exposes them as `/command-name`. IDPF's entire user interface is built on this.

**What we depend on:**
- Claude Code scans `.claude/commands/` for markdown files
- File name becomes the command name (`work.md` → `/work`)
- The full markdown content is loaded as the command's instruction set
- Claude follows the instructions in the file (workflow steps, STOP boundaries, tool calls)

**Examples:** `/work`, `/done`, `/bug`, `/enhancement`, `/proposal`, `/review-issue`, `/prepare-release`, `/create-branch`, `/assign-branch`, `/merge-branch`

**What would break:** If Claude Code changed its command discovery path, stopped parsing markdown command files, or altered how command instructions are interpreted, every command becomes inaccessible.

### 2. Auto-Loading Rules (9 rules)

**How it works:** Claude Code automatically reads all `.md` files from `.claude/rules/` at session start and after context compaction. These files act as persistent instructions that survive the conversation lifecycle.

**What we depend on:**
- Files in `.claude/rules/` are read automatically — no explicit load needed
- Rules persist after context compaction — **measured, not assumed** (#2736; see below)
- Rules are treated as system-level instructions that guide assistant behavior

**Our rules:**
| File | Purpose |
|------|---------|
| `01-anti-hallucination.md` | Prevents the assistant from inventing versions, counts, or file paths. **Variant pair** — deployed projects get the Software-Development text, this repo the Framework-Development one |
| `02-github-workflow.md` | GitHub issue/project board integration (gh pmu commands) |
| `03-startup.md` | Session initialization procedure |
| `04-charter-enforcement.md` | Charter compliance. **Variant pair** — this is what a deployed project gets; `04-deployment-awareness.md` (dev → distribution chain) is dev-only and never materializes in a user project |
| `05-windows-shell.md` | Windows Git Bash safety patterns |
| `06-runtime-triggers.md` | Runtime artifact triggers (design decisions, tech debt, runbook) |
| `07-task-creation-timing.md` | Two-phase task creation for routed commands |
| `08-work-execution.md` | The `/work` execution rule — gates, TDD dispatch, STOP boundary |
| `09-review-execution.md` | The `/review-issue` and `/resolve-review` execution rule — criteria, finalize, resolve pass |

Slots `01` and `04` are variant pairs: the same filename carries different content for dev and deployed audiences, so eleven registry entries in `framework-manifest.json` produce at most nine files in any one project.

#### Compaction Survival — Measured 2026-09-02 (#2736)

This line previously asserted the behavior with nothing having checked it. Measured on Claude Code **2.1.258**, Windows 11, this repo, real (non-junctioned) `.claude/rules/`.

**Probe design.** Three questions whose answers appear only in `06-runtime-triggers.md` — the one auto-loaded rule never read, grepped, or discussed anywhere in the session, so its content was present *solely* via auto-load injection. Any rule read from disk could have survived in the compaction summary and produced a false pass. Answers were committed to the transcript **before** the file was reopened. Result: **3/3 correct**, scored against the rule on disk (sha256 `69d8618…`, 8,163 bytes, unchanged across the probe).

**The mechanism is re-injection, not retention.** After compaction the rule text arrived in a fresh `claudeMd` system-reminder block; the compaction summary itself contained none of it. Claude Code re-runs project-instruction discovery and re-injects. Claude issues no `Read` calls of its own — but the content is not "carried in the window" either.

**Consequence for the junction defect — the reason this was worth measuring.** Re-injection travels the *same* auto-discovery path a directory junction defeats. So in a project where rules never reached context at startup, there is nothing to re-inject at compaction either: the failure is total, not first-turn-only.

**Reconciling `03-startup.md`.** That rule states "No re-reading required … Claude resumes from **in-memory context**." Both of its operative claims hold — no re-read is required *of Claude*, and the startup hook genuinely does not re-run (it is registered on `SessionStart` matcher `startup` only). Only the phrase "in-memory" misattributes the agent: the harness re-injects each time. The observable behavior the rule describes is correct.

**What would break:** If rules stopped auto-loading, the assistant would lose its quality guardrails mid-session. Anti-hallucination rules prevent version number invention during releases. GitHub workflow rules enforce STOP boundaries. Without these, the assistant becomes unreliable for framework development.

### 3. Hooks (17 hook registrations, 8 event types)

**How it works:** Claude Code fires JavaScript hooks in response to events. Hooks are registered in `.claude/settings.local.json` under the `hooks` key. Each hook specifies an event type, a matcher pattern (for the events that support one), and a command to execute.

**The count is of PERMANENT registrations. One hook is deliberately excluded: `/idpf-measure`'s `measure-tap.js` (#2803).** The tap exists only between `--start` and `--stop`, so counting it would make this heading correct only while nobody is measuring. Because `.claude/settings.local.json` is git-tracked in this repository, arming took the registration count from 9 to 10 and turned the guard that derives this heading red for **every** session sharing the working directory — a hard gate under `/work` Step 4f, so one developer's measurement blocked everyone else's unrelated work.

The exclusion is exactly one command string, taken from `measure-wiring.js` `TAP_COMMAND` rather than a filename match, and it is **not** a general license to omit hooks from this section: every permanent hook is still derived from disk, and adding or removing one without updating this heading still fails.

**Counting basis: registrations in this repository's `.claude/settings.local.json`.** Three defensible counts exist here and they disagree, so the number above says which one it is:

| Basis | Count | What it counts |
|-------|-------|----------------|
| **Registrations** (used above) | **17** | Entries in this repo's `settings.local.json`, across 8 event types |
| Files in `.claude/hooks/` | 18 | A *different* set — `guard-commands-src.js` is registered but lives under `.claude/scripts/framework/`, while `pre-push`, the two dev-only hooks below and `hook-text-sanitizer.js` (a module the hooks require, not a hook) are files without a `settings.local.json` registration of this shape |
| Deployed to user projects | 16 | `framework-manifest.json` `deploymentFiles.scripts.hooks` — 14 `.js` hooks, the `hook-text-sanitizer.js` module `startup-hook.js` and `workflow-trigger.js` require (#4390), and the non-`.js` `pre-push` script |

**This section describes this repository's wiring, not a deployed project's.** `precompact-hook.js` and `test-on-change.js` are in `excludedFromDeployment` and never reach user projects; `block-cd.js`, `shell-safety-hook.js`, `implementer-gh-guard.js`, `ask-question-shape-hook.js`, `task-phase-hook.js`, `worktree-create-hook.js`, `worktree-remove-hook.js` and `session-end-hook.js` are deployed but registered by the hub installer (from `deploymentFiles.hooksConfig`), not by this file. `implementer-gh-guard.js` (#4090) ships ungated and allows everything where the gated `gh.js` is absent.

**Event types we use:**

| Event | Matcher | Hook | Purpose |
|-------|---------|------|---------|
| `PreToolUse` | `Edit\|Write` | `guard-commands-src.js` | Guards direct edits to generated command specs |
| `PreToolUse` | `Bash\|PowerShell` | `block-cd.js` | Denies working-directory changes (`cd`, `pushd`, `chdir`, and in PowerShell `Set-Location`, `sl`, `Push-Location`), whose persisted cwd silently breaks later relative paths (#3017). It checks every command segment — after `;`, `&&`, `\|\|`, `\|`, `&`, a subshell or a newline, past leading `NAME=value` assignments, reserved words and the `command` / `builtin` prefixes — and the command line a Bash `eval` re-reads, skipping quoted text, word-start comments and heredoc bodies (`<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`). Its scope is an accidental `cd`: since #4343 it works at segment level only, and a command crafted to evade it (nested substitutions, rare heredoc spellings, comments or quotes placed to hide a separator) is out of scope — a guard rail, not a sandbox. One exception: a leading plain `cd` to the session's current directory is stripped from the command (through `updatedInput`) instead of denied |
| `PreToolUse` | `Bash` | `shell-safety-hook.js` | Emits the Git Bash correction for a matching command shape; blocks `date /t` and `taskkill /F` (#2997), and `git worktree remove` on a `.tmp-wt-*` target, naming `worktree-teardown.js` instead (#3186) |
| `PreToolUse` | `Bash` | `implementer-gh-guard.js` | Inside an `idpf-implementer` run (`agent_type` on the hook input, absent on the main thread) denies a mutating `gh` / `gh pmu` command and marks the worktree so `.claude/scripts/shared/lib/gh.js` refuses one a script spawns; each refusal is logged for the Merge-Back Review Gate (#4090) |
| `PreToolUse` | `AskUserQuestion` | `ask-question-shape-hook.js` | Acts on the tool's own limits (#3233, #3463) and on two option shapes (#4498). A header over 12 characters is trimmed and the call goes through, returned as `permissionDecision: "ask"` with `updatedInput` (#3638). More than 4 options blocks, returning the remedy, and so does an option carrying `preview` or a multi-line option `description`. Question length and block content are convention (`Reference/AskUserQuestion-Shape.md`) and are not checked |
| `PreToolUse` | `Bash` | `task-phase-hook.js` | When a routed preamble script runs, names the Phase 1 task subject rule 07 requires; silent for every other command (#3610) |
| `PostToolUse` | `Edit\|Write` | `test-on-change.js` | Runs tests automatically when files are edited/written |
| `PostToolUse` | `Bash` | `task-phase-hook.js` | Names the Phase 2 task list for the path the preamble chose, and nothing on a failure, redirect or early exit; reminds, never blocks (#3610) |
| `UserPromptSubmit` | — | `workflow-trigger.js` | Detects `bug:`, `work #N`, `done`, `review #N` and routes to commands |
| `SessionStart` | `startup` | `startup-hook.js` | Initializes session state |
| `SessionStart` | `clear` | `clear-hook.js` | Clears state on `/clear` |
| `SessionStart` | `resume` | `resume-hook.js` | Restores state when resuming a session (`--resume` / `--continue`) |
| `SessionStart` | `compact` | `compact-hook.js` | Fires **after context compaction** |
| `PreCompact` | — | `precompact-hook.js` | Fires **before** compaction begins |
| `WorktreeCreate` | — (the event supports no matcher) | `worktree-create-hook.js` | Replaces Claude Code's default worktree creation: every worktree — a subagent's `isolation: "worktree"`, `claude --worktree`, `EnterWorktree` — is created from the **caller's branch tip** under `<root>/.tmp-wt-<name>`, with hub links and the merge-driver entry recreated inside before the path is printed (#3122, #3123, #3125) |
| `WorktreeRemove` | — (the event supports no matcher) | `worktree-remove-hook.js` | Replaces Claude Code's fallback removal at session exit and `ExitWorktree` — a git removal that would delete through the worktree's hub links — with `worktree-teardown.js`: refuse anything not a `.tmp-wt-*` directly under the root, unlink and verify the links, `git worktree remove` without `--force`, then `git branch -d wt/<name>` (#3187) |
| `SessionEnd` | — (registered without one, so every exit reason fires it) | `session-end-hook.js` | Records the session's exit announcement — addressed to a live `/overwatch` alone, else to every addressable sibling — as its own file in `.claude/.overwatch/session-exits/` (so exits at the same moment cannot drop each other), read by `/overwatch` each tick and by a sibling's next peer discovery. Recorded, not pushed: no turn follows SessionEnd. Bounded child, 5 s timeout, exits 0 on any internal failure; best-effort, as a hard kill fires nothing (#3912) |

#### WorktreeCreate in deployed projects (#3125)

The framework ships the hook and declares it in `framework-manifest.json` `deploymentFiles.hooksConfig`, but a deployed project cannot receive the registration from the framework: only Praxis Hub Manager writes a deployed project's `settings.json`. Two companion items, both now closed, cover it:

- **px-manager#1414** — hook commands written in the `${CLAUDE_PROJECT_DIR}` form. A hook invoked inside a worktree runs with the **worktree** as cwd while `CLAUDE_PROJECT_DIR` stays the project root (verified on Claude Code 2.1.302), so a relative command path breaks there.
- **px-manager#1415** — installing the `WorktreeCreate` entry itself at project setup and upgrade.

**WorktreeRemove must ship with it (#3187).** Once a project has a `WorktreeCreate` hook, Claude Code hands removal to the project: with no `WorktreeRemove` hook it removes a hook-made worktree at exit or `ExitWorktree` as `git worktree remove --force` would, which in a Praxis Hub Manager project deletes through the hub links. Praxis Hub Manager must install the two entries together (px-manager#1427, also closed). Subagent and workflow-agent worktrees are a separate case: Claude Code keeps them and runs no `WorktreeRemove` hook, so the startup block's `Worktrees:` row names any `.tmp-wt-*` left under the root, with the `worktree-teardown.js` command to remove it.

Before those items closed, the hook, link recreation and teardown worked in the dev repo only. A deployed project whose settings still lack the entry has its `/work` runs refused with `WORKTREE_HOOK_MISSING`. This repository registers the entry in its own tracked `.claude/settings.local.json`, in the same `${CLAUDE_PROJECT_DIR}` form, and `tests/hooks/worktree-create-settings.test.js` guards it.

**`resume` and `compact` are different matchers and different hooks.** This section previously credited compaction to `resume-hook.js`, which fires on `--resume`/`--continue` and never on compaction — leaving a reader to conclude no compaction hook existed. `SessionStart` firing with matcher `compact` is the fact #2736 AC8 turned on, and §3 is where a reader would come to check it.

**What we depend on:**
- `settings.local.json` format is stable (JSON with `hooks` key)
- Eight event types exist: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `PreCompact`, `WorktreeCreate`, `WorktreeRemove`, `SessionEnd`
- Matcher patterns work — `Edit|Write` and `Bash` for `PreToolUse`, `Edit|Write` for `PostToolUse`, and `startup`/`clear`/`resume`/`compact` for `SessionStart`; `WorktreeCreate` accepts none and fires on every creation; `SessionEnd` is registered without one, so it fires for every exit reason
- `SessionStart` distinguishes its four matchers, so `compact` fires only after compaction
- `WorktreeCreate` reads the worktree `name` from the hook's stdin and takes the **last non-empty stdout line** as the created worktree's absolute path; a non-zero exit fails the creation with no fallback to the default
- `WorktreeRemove` reads `worktree_path` from stdin; exit 0 means the worktree counts as removed (nothing else is read), and a non-zero exit fails the removal while the directory exists, with no git fallback. `worktree-remove-hook.js` uses two non-zero codes: exit 2 when it refused, kept or halted the removal (the hook doing its job), exit 1 only for an unexpected failure or unparseable input; its heartbeat is installed with okCodes `[0, 2]`, so only exit 1 counts toward the Hook Health row (#3190). It fires at session exit and `ExitWorktree`, **not** when a subagent finishes — Claude Code keeps a subagent's hook-made worktree and its branch
- Hooks execute as `node <script>` with a configurable timeout
- Hook output is treated as feedback to the assistant

**What would break:** If the hook API changed (renamed events, different registration format, removed matcher support), all automation stops. The `workflow-trigger.js` hook is particularly critical — it's what lets users type `work #42` instead of `/work 42`. Without it, the natural-language interface degrades to explicit slash commands only.

### 4. CLAUDE.md (Project Instructions)

**How it works:** Claude Code reads `CLAUDE.md` from the project root as persistent project-level instructions.

**What we depend on:**
- `CLAUDE.md` is read automatically at session start
- Content is treated as instructions that persist across the conversation
- This is where IDPF declares itself as a self-hosted framework and points to the process framework file

**What would break:** If `CLAUDE.md` stopped being recognized, the assistant would not know this is an IDPF project, which process framework to use, or where to find on-demand documentation.

### 5. Tools (Read, Write, Edit, Bash, Glob, Grep, Skill, TodoWrite)

**How it works:** Claude Code provides built-in tools that the assistant uses to interact with the filesystem, run commands, and manage tasks. IDPF's command specs reference these tools by name.

**Tools we depend on:**

| Tool | Usage in IDPF |
|------|---------------|
| `Read` | Load files (command specs, config, issue bodies) |
| `Write` | Create files (temp files for gh commands, test plans, docs) |
| `Edit` | Modify files (update issue bodies, edit code) |
| `Bash` | Run git, gh, node scripts, CI checks |
| `Glob` | Find files by pattern (skill directories, test files) |
| `Grep` | Search file contents (version tokens, references) |
| `Skill` | Invoke slash commands from within other commands |
| `TodoWrite` | Track progress during multi-step workflows |

**What would break:** Command specs literally say things like "Use `TodoWrite` to create todos" and "Read each source file." If these tool names changed or tools were removed, commands would reference nonexistent capabilities.

### 6. Skills System

**How it works:** IDPF packages reusable capabilities as skills — zip files containing a `SKILL.md` and optional resources. Praxis Hub Manager extracts the ones a project selects to `.claude/skills/`.

**What we depend on:**
- `.claude/skills/` directory is recognized by Claude Code
- Skill metadata (`SKILL.md` frontmatter) is parseable
- The assistant can load skill instructions on demand

**Scope:** skills covering TDD phases, framework setup, testing patterns, architecture, analysis, and tooling.

**What would break:** If Claude Code changed how skills are discovered or loaded, every packaged skill becomes unusable.

### 7. Settings and Permissions

**How it works:** `.claude/settings.local.json` configures hook registration, tool permissions (allow/deny lists), and output style.

**What we depend on:**
- `permissions.allow` — whitelists specific Bash commands (git add, git commit, gh commands)
- `permissions.deny` — blocks destructive commands (rm -rf /, git push --force, sudo)
- `hooks` — event registration (covered above)
- `outputStyle` — configures assistant response style

**What would break:** If the settings format changed, both the safety guardrails (deny list) and the automation (hooks) would need migration.

---

## The Hub/Symlink Model

IDPF's central hub architecture depends on filesystem symlinks — a capability that Claude Code must not interfere with.

```
Hub (central)                        Project
────────────                         ───────
.claude/rules/      ──── COPIED ───  .claude/rules/     (not symlinked)
.claude/hooks/      ←── symlink ───  .claude/hooks/
.claude/scripts/    ←── symlink ───  .claude/scripts/
.claude/metadata/   ←── symlink ───  .claude/metadata/
.claude/skills/     ──── COPIED ───  .claude/skills/    (not symlinked)
.claude/commands/   ──── COPIED ───  .claude/commands/  (not symlinked)
```

Claude Code must follow symlinks when reading hooks, scripts, and metadata. If it resolved only files physically present in the project directory, the hub model would break for every connected project.

**Known issue:** Claude Code's Glob tool does not follow symlinks (anthropics/claude-code#27254). IDPF works around this by using `Read` for known paths and `Bash ls` for discovery in symlinked directories.

---

## What Has No Claude Code Dependency

These parts of IDPF are Claude Code-agnostic:

| Component | Why |
|-----------|-----|
| `gh pmu` CLI extension | Pure GitHub CLI extension — works independently |
| `framework-manifest.json` | Standard JSON config — read by Node.js scripts |
| `framework-config.json` | Standard JSON config |
| Node.js scripts (`.claude/scripts/shared/`) | Plain Node.js — could run outside Claude Code |
| Test suite (`tests/`) | Jest tests — run via `npx jest` |
| Markdown source files (IDPF-*, Overview/, Reference/) | Documentation — Claude Code just reads them |
| GitHub Actions workflows | CI/CD — runs on GitHub, not in Claude Code |

These components would survive a Claude Code migration, though the scripts would need a new execution context.

---

## Risk Summary

| Dependency | Severity | Mitigation |
|-----------|----------|------------|
| `.claude/commands/` discovery | Critical | None — this is the primary interface |
| `.claude/rules/` auto-loading **via a traversable path** | Critical | Could fall back to explicit reads, but loses compaction persistence. **Auto-loading and path traversal are one dependency, not two (#2736)** — in a deployed project, traversal *is* the delivery mechanism for auto-loading, so a traversal failure removes this row outright rather than degrading it |
| Hook event system | High | Natural-language triggers would break; slash commands still work |
| Tool names (Read, Write, etc.) | High | Command specs hardcode tool names |
| `CLAUDE.md` recognition | Medium | Could embed instructions in rules instead |
| Settings format | Medium | One-time migration script |
| Symlink/junction traversal — **explicit reads only** | Medium | Workaround exists (direct Read, Bash `ls`) for `metadata`, `hooks`, `recipes`, `scripts/shared`, which are consumed by explicit reads. **This rating never covered auto-discovery**, and rating it Medium with "workaround exists" is how #2736 stayed hidden: there is no workaround when the consumer is discovery |
| Skills system | Low | Skills are rarely loaded mid-session |

**No version pinning exists.** IDPF has no mechanism to detect which Claude Code version is installed or whether the current version supports the features IDPF requires. A breaking Claude Code update would affect all users with no warning.

---

## Recommendations

1. **Monitor Claude Code releases.** Subscribe to the [Claude Code changelog](https://github.com/anthropics/claude-code) for breaking changes to commands, rules, hooks, or settings.
2. **Consider a version check.** The `/charter` or startup hook could verify Claude Code version and warn if untested.
3. **Keep the agnostic layer thick.** Business logic should live in Node.js scripts (`.claude/scripts/`), not in command spec markdown. Scripts survive migration; command specs don't.
4. **Test after Claude Code updates.** Run the full test suite (`npx jest`) after updating Claude Code. The structural tests verify command specs reference real tools and follow expected patterns.

---

**End of Claude Code Dependencies**
