---
version: "v0.131.0"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion, Agent
description: Create, update or verify a UML diagram under Construction/UML-Diagrams/, asking one question at a time, using the IDPF framework.
argument-hint: "[--update <Type>/<short-description>] [--verify [<Type>/<short-description>]] [--help]"
copyright: "Rubrical Works (c) 2026"
---

<!-- MANAGED -->
# /uml
Ad-hoc UML diagram, one question per prompt, stored at `Construction/UML-Diagrams/<Type>/<short-description>.md`; drawn by the `mermaid-uml` skill, regenerated in place (never a dated copy). Design record: `Construction/Design-Decisions/2026-12-10-uml-diagram-store.md` (#4310).
## Prerequisites
- `mermaid-uml` skill installed (`.claude/skills/mermaid-uml/SKILL.md`). Absent: report `mermaid-uml skill not installed — /uml draws through it` and **STOP**.
- `--verify` on a code- or issue-sourced diagram: the Agent tool, to spawn `idpf-uml-verifier`.
## Arguments
| Argument | Required | Description |
|----------|----------|-------------|
| *(none)* | — | Create a diagram: type, subject, source and content asked one at a time |
| `--update <Type>/<short-description>` | No | Regenerate an existing diagram in place, replacing its files |
| `--verify` | No | No value: after creating or updating, verify the diagram against its source |
| `--verify <Type>/<short-description>` | No | Verify an existing diagram without regenerating it |
| `--help` | No | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js uml`, report its output, and STOP.

A `<Type>/<short-description>` value names **one** diagram. A bare `<Type>` (`--verify Sequence`) is rejected: report the helper's error and **STOP**. `--update` plus a valued `--verify` = verify after the update.
## Execution Instructions
- **No task list** (short question sequence, one write).
- **One question per prompt:** every question below is its own `AskUserQuestion` call holding one question, asked after the previous answer. Never batch. No option `preview` (Claude Code 2.1.339 refuses one).
- **Store helper:** every read of a stored diagram (files, frontmatter, staleness) goes through `node .claude/scripts/shared/lib/uml-verifier-brief.js <subcommand> --diagram <Type>/<short-description>` (`resolve`, `exists`, `brief`, `staleness`, `check-result`, `record-verified`). One JSON document; `ok: false` → report `error` and **STOP**. Never parse frontmatter by hand.
## The Store
- **One file per diagram directly in its type directory**, **no per-diagram directory** (Praxis Hub Manager's documents window: one sidebar header per folder).
- **`<Type>`**: one of ten PascalCase names matching the skill's drawable types — `Sequence`, `Class`, `State`, `Activity`, `UseCase`, `Component`, `Deployment`, `Package`, `Object`, `InteractionOverview`. No other directory name is written.
- **`<short-description>`**: kebab-case slug (lowercase, digits, single hyphens); never contains `--` (reserved for split parts).
- **Created on demand** (`mkdir -p`) on first use. **`.md` only** — no `.html`/`.svg` (Step 6).

**Frontmatter** (outside the mermaid block, keys in table order):
| Key | Value |
|---|---|
| `type` | The `<Type>` directory name |
| `source-kind` | `code`, `issue` or `conversation` |
| `sources` | `code`: repo-relative file paths (forward slashes, no leading `./`, never absolute). `issue`: `"#N"`, quoted (unquoted `#` starts a YAML comment). `conversation`: `[]` |
| `approximation` | Approximated types only — `<Mermaid form> — <what it cannot show>`, from the helper's `APPROXIMATIONS` (skill `resources/uml-type-map.md`). Absent for `Sequence`, `Class`, `State`, `UseCase` |
| `verified` | Written only by a passing verification (Step V5): `<date> @ <sha>` |

Then the skill's heading and ```` ```mermaid ```` block. **Every mermaid block declares `accTitle`** (the subject) **and `accDescr`** (one sentence on what it shows) after the diagram keyword: Praxis Hub Manager's alt text (WCAG 1.1.1).

**Split diagrams:** over the skill's size budget, every part goes in the same type directory as `<short-description>--overview.md` plus `<short-description>--<part>.md` (`<part>` kebab-case), with **no** unsplit `<short-description>.md`; each part carries the same frontmatter. (`login--flow.md` is a part of `login`; `login-flow.md` is its own diagram.)
## Workflow
### Step 0: Route
| Arguments | Run |
|---|---|
| none, or `--verify` with no value | Steps 1–7 (create); then V1–V6 when `--verify` passed |
| `--update <Type>/<short-description>` | Step U, then Steps 4–7; then V1–V6 when `--verify` passed |
| `--verify <Type>/<short-description>` | Steps V1–V6 alone — nothing regenerated |
### Step 1: Type
One `AskUserQuestion`, header `Diagram type`; the question text carries the numbered list **above** the sentence (ten types exceed four options):
```
1. Sequence
2. Class
3. State
4. Use case
5. Activity (approximation — flowchart)
6. Component (approximation — C4 Component)
7. Deployment (approximation — C4 Deployment)
8. Package (approximation — class diagram namespaces)
9. Object (approximation — class diagram)
10. Interaction overview (approximation — flowchart)

Which UML diagram type? For a type not offered below, choose Other and type its number (1–10).
```
Options: **Sequence** (messages between participants over time), **Class** (classes, members and relationships), **State** (states and transitions), **Another type** (type its number from the list in Other).

Map to `<Type>`: `1` Sequence, `2` Class, `3` State, `4` UseCase, `5` Activity, `6` Component, `7` Deployment, `8` Package, `9` Object, `10` InteractionOverview. A number outside 1–10, or "Another type" without a number, re-asks once with the list; a second invalid answer **STOPs** with `no diagram type chosen`. Timing, communication, composite structure and profile are not offered (the skill cannot draw them).
### Step 2: Subject
One `AskUserQuestion`, header `Subject`: "What does the diagram show? Answer with a short description — it names the file." Offer two or three kebab-case slugs from the conversation; the user may type one in Other. Normalize to a kebab-case slug (lowercase, spaces/underscores → single hyphens, other punctuation dropped). A subject containing `--` is **rejected** and asked again.
### Step 3: Existing diagram
```bash
node .claude/scripts/shared/lib/uml-verifier-brief.js exists --diagram <Type>/<short-description>
```
`files` empty → Step 4. Otherwise (`<short-description>.md` or `--overview.md` exists): one `AskUserQuestion`, header `Existing`, "A <Type> diagram named <short-description> already exists. Update it, or choose another subject?" — **Update it** (Step U, as `--update <Type>/<short-description>`) or **Choose another subject** (Step 2). **Never overwrite without this answer.**
### Step U: Update (from `--update`, or "Update it")
```bash
node .claude/scripts/shared/lib/uml-verifier-brief.js resolve --diagram <Type>/<short-description>
node .claude/scripts/shared/lib/uml-verifier-brief.js staleness --diagram <Type>/<short-description>
```
Relay the `staleness` line unchanged (e.g. `source changed since verified @ <sha>`, `staleness not checked — issue source`); an issue-sourced diagram is never reported unchanged.
Then **one** `AskUserQuestion`, header `Update`: "Regenerate <Type>/<short-description> from its recorded source, or change the source?" — the question text lists the recorded `source-kind` and `sources`.
- **Regenerate as recorded:** keep the recorded source; derive content from it (Step 5, code or issue) or reuse the current diagram's elements (conversation). Go to Step 6.
- **Change the source:** ask Steps 4 and 5 again.

Type and subject are never re-asked: the diagram keeps its path.
### Step 4: Source
One `AskUserQuestion`, header `Source`: "What should the diagram be drawn from?"
- **Code:** ask the paths in a follow-up question; record each as a **repo-relative file path** (forward slashes, no leading `./`). A directory expands to the files actually read; a missing path is named and asked again.
- **An issue:** ask the number in a follow-up question; record `"#N"`.
- **This conversation:** `sources: []`.
### Step 5: Content
One question, header `Content`, for the elements to include:
- **Code or issue source:** read it, derive the element list, show it **once**: "These are the <participants / classes / states> found in <sources>. Use them, or edit the list?" — **Use these** / **Edit the list** (edited list typed in Other). Never ask outright when a source can supply them.
- **Conversation source:** ask outright: "Which <participants / classes / states> should the diagram include?"
### Step 6: Generate and store
1. **Render through the skill:** read `.claude/skills/mermaid-uml/SKILL.md`, follow its Workflow for the type with Step 5's elements, writing to scratch `.tmp-uml-<random suffix>/` at the project root (shell out for the suffix), never into `Construction/UML-Diagrams/`. The skill's companion `.html` (and `.svg` when its syntax check passes) stay in scratch.
2. **Accessible title and description:** every mermaid block declares `accTitle: <subject in words>` and `accDescr: <one sentence on what it shows>`; add them when missing.
3. **Frontmatter:** prepend (§ The Store) to each `.md` — `type`, `source-kind`, `sources`, and `approximation` for an approximated type. A regeneration drops any earlier `verified`.
4. **Move only the `.md`:** create `Construction/UML-Diagrams/<Type>/` if missing, move each `.md` in (`<short-description>.md`, or `--overview.md` plus one `--<part>.md` per detail diagram). On update, **overwrite** in place, then **remove every earlier file of this diagram the regeneration did not produce** (stale `--<part>.md` files, or `<short-description>.md` when it now splits — list them first with `resolve`). Never a second copy, never a dated one.
5. **Delete the scratch directory** with its `.html`/`.svg` (Praxis Hub Manager lists any non-`.md` file as not viewable).

An approximated type is stored under its own UML type directory (Activity drawn as a flowchart → `Activity/<short-description>.md`) with `approximation` naming the stand-in and what it cannot show; say so in the reply, as the skill requires.
### Step 7: Report
Report the stored path(s), the skill's syntax result for each diagram **verbatim** (`syntax check passed`, `syntax check failed` with `mmdc`'s error, or `syntax check skipped — mmdc not found`), and the approximation line for an approximated type. Do not commit: the files are left for the user's own commit.
## Verification (`--verify`)
An independent check by a fresh `idpf-uml-verifier` subagent that never sees this session's reasoning.
### Step V1: Resolve and plan
```bash
node .claude/scripts/shared/lib/uml-verifier-brief.js brief --diagram <Type>/<short-description>
```
Pass `--no-agent` when this session has no Agent tool. The helper decides; relay `staleness` unchanged in every case, skipped or not:
- `skipped` (`skipped — no independent source` for a conversation source, `skipped — no Agent tool`): report verification as that skip, **never as passed**.
- `request`: Step V2.

A split diagram resolves to its overview and every `--<part>` file as **one set**: one verifier checks them all.
### Step V2: Spawn the verifier
Spawn `request` as-is with the Agent tool (`subagent_type: idpf-uml-verifier`, `prompt` unchanged). **Never add to the prompt** — no reasoning, no Step 5 element list, no source summary: pointers only keep the check independent. Follow `onNotFound` when the type is not registered.
### Step V3: Validate
Write the reply to `.tmp-uml-verify-<random suffix>.json` at the project root and validate:
```bash
node .claude/scripts/shared/lib/subagent-result.js validate --role idpf-uml-verifier --file .tmp-uml-verify-<suffix>.json
```
`ok: false` → report **verification failed — the verifier's result did not validate** with its `errors`; never a pass. `outcome: "error"` → report its `error`; never a pass. Then check the reply covers the brief (same diagram, every file incl. each `--<part>`, every source):
```bash
node .claude/scripts/shared/lib/uml-verifier-brief.js check-result --diagram <Type>/<short-description> --file .tmp-uml-verify-<suffix>.json
```
`ok: false` → report **verification failed — the verifier did not cover the diagram** with each `problems` line; never a pass, and Step V5 records nothing. Delete the scratch file.
### Step V4: Report
Relay alongside the verifier's result, unchanged:
- **Syntax:** the skill's syntax result per file (`syntax check passed` / `syntax check failed` / `syntax check skipped — mmdc not found`). After a generation, relay Step 7's; for a standalone `--verify`, run the skill's Syntax Check on each stored `.md` in a scratch directory and relay its words. `/uml` never judges whether Mermaid parses.
- **Source:** one line per `elements[]` entry: `<file> — <element> — <status> — <evidence>`. Any element not `confirmed` is a **finding**.
### Step V5: Record
Every element `confirmed` → passed. Record on every file of the diagram:
```bash
git rev-parse --short HEAD
node .claude/scripts/shared/lib/uml-verifier-brief.js record-verified --diagram <Type>/<short-description> --sha <that sha>
```
The sha is the commit the source was verified at, so `record-verified` refuses when a code source has uncommitted or untracked changes — report its `error`, record nothing; commit the sources and verify again. Writes `verified: <date> @ <sha>` into each `.md`, replacing any earlier value. A skipped or failed verification writes nothing.
### Step V6: One fix cycle
On findings, list them per element (Step V4), then **one** `AskUserQuestion`, header `Findings`: "The verifier found <n> element(s) that do not match the source. Regenerate the diagram from its source and verify again?" — **Regenerate and re-verify** / **Keep as is**.
- **Regenerate and re-verify:** Step U's "Regenerate as recorded" path (Steps 5–7, findings in hand), then V1–V5 once more. Report what that finds; **no second cycle runs** — the question is not asked again.
- **Keep as is:** stop; the diagram stays unverified.
## Error Handling
| Situation | Response |
|---|---|
| Bare `<Type>`; `<Type>` outside the ten; no diagram at the path | The helper's error; **STOP** |
| Frontmatter missing `type`, `source-kind` or `sources` | The helper's error; **STOP** — fix by hand, then `--update` |
| A subject containing `--` | Rejected; Step 2 asks again |
| `mermaid-uml` skill missing | Prerequisites; **STOP** |

**End of /uml Command**
