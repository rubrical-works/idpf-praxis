---
version: "v0.124.0"
description: Show or set this project's IDPF --nonstop fix-attempt limit.
argument-hint: "[--attempts N] [--reset] [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
# /nonstop-config
Show or set `framework-config.json` → `nonstopFixes.attempts`: automatic fix attempts `/work --nonstop` makes per failure before it halts. Integer 1–5; absent → 2. MANAGED — no `USER-EXTENSION` blocks.
## Arguments
| Argument | Required | Description |
|---|---|---|
| *(none)* | — | Report resolved limit and `source`. **Writes nothing.** |
| `--attempts N` | No | Set to `N`, integer 1–5 (`--attempts=N` too) |
| `--reset` | No | Remove the key; default (2) applies |
| `--help` | No | Open this command's docs page. Takes precedence over every other argument, performs no action and writes nothing. |
**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js nonstop-config`, report its output, and STOP.
`--attempts` with `--reset` is refused (opposite intents); nothing written.
## Workflow
No task list.
### Step 1: Run the script
```bash
node .claude/scripts/shared/nonstop-config.js [--attempts N] [--reset]
```
- `help: true` → relay `message`, run `run`, **STOP**.
- `ok: false` → report every `errors` entry verbatim, **STOP**. Nothing was written; a refused value names the range (1–5). Do **not** retry or hand-edit the file.
- `ok: true` → report `attempts`, `source` (`project-config`/`default`), `warning` verbatim if present, and `changed`.
**Read via `resolveNonstopFixes()`, write via `write()`** (`.claude/scripts/shared/lib/framework-config.js`) — the resolver `/work --nonstop` reads; `write()` schema-validates and leaves other keys untouched. NEVER write `framework-config.json` with `fs.writeFileSync` or an editor. A new limit applies from the next `/work --nonstop` run.
### Step 2: Commit offer
- **`changed: false` → no change, no commit offer; ask nothing** (read, refused value, `--attempts N` equal to stored, `--reset` with no key). Report `No change to framework-config.json.`, **STOP**.
- **`changed: true`, `commitOffer: null`** → no question; report `commitSkipped` verbatim and that the file was written but not committed. **STOP**.
- **`changed: true` → ASK USER** via `AskUserQuestion` (header `Commit`): commit `framework-config.json` alone with `commitOffer.message`?
  - **Accept** → run `commitOffer.command` exactly (`tracked`: `git commit -m "<message>" -- framework-config.json`; `untracked`: `git add -- framework-config.json &&` first). Never `git add -A` or `git add .` — a peer's edits must not be swept in.
  - **Commit fails** → report git's error verbatim and `framework-config.json left uncommitted.` Do not retry another form or stage other paths.
  - **Decline** → commit nothing; report `framework-config.json left uncommitted.`
Then **STOP**.
## Error Handling
Script validates before writing; `ok: false` means the config was **not touched**. Report `errors` verbatim, STOP.
| Situation | Reported as |
|---|---|
| Out of range / non-integer (`0`, `6`, `2.5`, `two`) | `--attempts must be an integer from 1 to 5; got "<value>". Nothing was written.` |
| `--attempts` without value | `--attempts was given without a value.` |
| `--attempts` + `--reset` | Names both as opposite intents |
| Unknown flag | Named, never ignored |
| No `framework-config.json` | `No framework-config.json at <path>.` — never created |
| Schema-invalid result | `Write refused: …` |
**End of /nonstop-config Command**
