---
version: "v0.129.0"
description: Resolve an issue's review findings, using the IDPF framework.
argument-hint: "#issue [--prior-art] [--accept] [--help]"
copyright: "Rubrical Works (c) 2026"
---
<!-- MANAGED -->
# /resolve-review
Parse the latest review findings and resolve each one. Delegates parsing/classification to `resolve-preamble.js`. Works with findings from `/review-issue`, `/review-proposal`, `/review-prd`, `/review-test-plan`.
---
## Prerequisites
- `gh pmu` installed
- `.gh-pmu.json` configured
- Issue has ≥1 review comment
---
## Arguments
| Argument | Description |
|----------|-------------|
| `#issue` | Issue number (e.g., `#42`). `owner/repo#N` or an issue URL naming this repo is that issue; another repo → refused (`COMPANION_ISSUE`) |
| `--prior-art` | Forwarded verbatim to the Step 4 re-review, which runs the sweep. No sweep is performed here (#2725) |
| `--accept` | In Pass 2, apply each suggestion the shared classifier accepts and ask only the held ones, each with its hold reason. This command's Pass 2 only — never forwarded to the Step 4 re-review (#3879). Boolean, takes no value |
| `--help` | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js resolve-review`, report its output, and STOP.

---
## Execution
**REQUIRED — routed command, two-phase task creation:**
1. **Phase 1 — Preamble task only:** `TaskCreate` single preamble/setup task. Do NOT create subsequent tasks yet.
2. **Phase 2 — Bulk after routing:** After preamble confirms path (no redirect, no early exit), bulk-create remaining workflow tasks, **emitted in one message as parallel tool calls** — not one call per message (`07-task-creation-timing.md` § Emission).
3. **Redirect or early exit:** Mark preamble done, stop. Do NOT create remaining tasks.
4. **Include Extensions:** Active `USER-EXTENSION` block → Phase 2 task
5. Mark `in_progress` → `completed`
6. **Post-Compaction:** Re-read, resume from first incomplete — no re-routing.
---
## Execution Logic
Follow `.claude/rules/09-review-execution.md` (auto-loaded at session start). It defines the Workflow for this command and for `/review-issue`:
- Step 1 setup and early-exit check, Step 1a `review-resolved` announcement
- Step 1b AC feasibility on authored ACs
- Step 2 Pass 1 auto-fix, Step 3 Pass 2 user input, Step 3a suggestion reporting
- Step 4 re-review via `Skill("review-issue", "#$ISSUE --force --step-wise")` (`--prior-art` appended when passed)
`/resolve-review` is `<!-- MANAGED -->` with no `USER-EXTENSION` blocks, so nothing is retained here for extensibility.
---
## Error Handling
| Situation | Response |
|-----------|----------|
| Preamble `ok: false` | Report error → STOP |
| No review comment | Preamble errors → STOP |
| Companion issue (`owner/repo#N` or URL naming another repo) | Preamble returns `COMPANION_ISSUE` naming the owning repo, before any board read → report → STOP; run the command from a checkout of that repo |
| Already ready | "Already ready — no action needed." → STOP |
| `gh pmu` fails | Report error → STOP |
| User declines all | "No changes made." → STOP |
| Re-review finds new issues | Report — user can re-run |
---
**End of /resolve-review Command**
