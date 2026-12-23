---
version: "v0.132.0"
description: Show or set this project's IDPF /work fix-attempt limit and /work review fix-cycle limit.
argument-hint: "[--attempts N] [--review-cycles N] [--reset] [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
# /nonstop-config
Show or set `framework-config.json` → `nonstopFixes`:
- `attempts`: automatic fix attempts a `/work` run makes per failure (Step 4f sweep fixes) before halting. Integer 1–5; absent → 2.
- top-level `reviewCycles`: review fix cycles a review asks for (Step 4g and the Merge-Back Review Gate) before a `fail` halts and a still-flagged correctness finding is filed or logged. Integer 1–5; absent → 2. **Applies in every `/work` mode alike** (`/work` has one run shape, #4527: one issue or many, the same limit). A retired `nonstopFixes.reviewCycles` is honored with a warning (top-level wins when both set); any write moves it out, never writes it.
MANAGED — no `USER-EXTENSION` blocks; a project changes the value, not the command.
## Arguments
| Argument | Required | Description |
|---|---|---|
| *(none)* | — | Report both resolved limits with sources. **Writes nothing.** |
| `--attempts N` | No | Set `attempts` to `N`, integer 1–5 (`--attempts=N` too) |
| `--review-cycles N` | No | Set the top-level `reviewCycles` to `N`, integer 1–5 (`--review-cycles=N` too); may sit beside `--attempts N` — one validated write |
| `--reset` | No | Remove `nonstopFixes.attempts` and the top-level `reviewCycles` (and a retired `nonstopFixes.reviewCycles`); defaults (2, 2) apply. Takes no value |
| `--help` | No | Open this command's docs page. Takes precedence over every other argument, performs no action and writes nothing. |
**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js nonstop-config`, report its output, and STOP.
`--reset` with `--attempts` or `--review-cycles` is refused (opposite intents); nothing written.
## Workflow
No task list.
### Step 1: Run the script
```bash
node .claude/scripts/shared/nonstop-config.js [--attempts N] [--review-cycles N] [--reset]
```
- `help: true` → relay `message`, run `run`, **STOP**.
- `ok: false` → report every `errors` entry verbatim, **STOP**. Nothing was written; a refused value names the range (1–5). Do **not** retry or edit the file by hand.
- `ok: true` → report `attempts` and `source` (`project-config`/`default`), `warning` verbatim if present; `reviewCycles` and `reviewCyclesSource` likewise, `reviewCyclesWarning` verbatim if present; then `changed`.
**Read via `resolveNonstopFixes()` / `resolveReviewCycles()`, write via `write()`** (`.claude/scripts/shared/lib/framework-config.js`) — the resolvers `/work` and `merge-back-gate.js` `outcome` / `review-outcome` read; `write()` schema-validates and leaves other keys untouched. NEVER write `framework-config.json` with `fs.writeFileSync` or an editor. Limits apply from the next `/work` run: a running one resolved `attempts` at its start; the gate reads `reviewCycles` at each review decision.
### Step 2: Commit offer
- **`changed: false` → no commit offer; ask nothing** (a read, refused value, `--attempts N` or `--review-cycles N` equal to stored, `--reset` with no key). Report `No change to framework-config.json.`, **STOP**.
- **`changed: true`, `commitOffer: null`** → no question; report `commitSkipped` verbatim (ignored by git, or not a work tree) and that the file was written but not committed. **STOP**.
- **`changed: true` → ASK USER** via `AskUserQuestion` (header `Commit`): commit `framework-config.json` alone with `commitOffer.message`?
  - **Accept** → run `commitOffer.command` exactly (`tracked`: `git commit -m "<message>" -- framework-config.json`; `untracked`: `git add -- framework-config.json &&` first). Never `git add -A` or `git add .` — a peer's edits must not be swept in.
  - **Commit fails** → report git's error verbatim and `framework-config.json left uncommitted.` Do not retry another form or stage other paths.
  - **Decline** → commit nothing; report `framework-config.json left uncommitted.`
Then **STOP**.
## Error Handling
The script validates before writing; `ok: false` means the config was **not touched**. Report `errors` verbatim, STOP.
| Situation | Reported as |
|---|---|
| `--attempts` out of range / non-integer (`0`, `6`, `2.5`, `two`) | `--attempts must be an integer from 1 to 5; got "<value>". Nothing was written.` |
| `--review-cycles` out of range / non-integer | `--review-cycles must be an integer from 1 to 5; got "<value>". Nothing was written.` |
| A flag without value | `--attempts was given without a value.` (`--review-cycles` likewise) |
| `--reset` + `--attempts` or `--review-cycles` | Names both as opposite intents |
| Unknown flag | Named, never ignored |
| No `framework-config.json` | `No framework-config.json at <path>.` — never created |
| Schema-invalid result | `Write refused: …` with the validator's message |
**End of /nonstop-config Command**
