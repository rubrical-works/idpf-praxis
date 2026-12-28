# /proposal

Create a proposal document (`Proposal/[Name].md`) and a tracking issue with the `proposal` label.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `<title>` | No | Proposal title (e.g., `Dark Mode Support`) |
| `--prior-art` | No | Run a prior-art sweep before composing the proposal. Absent means no sweep. |
| `--assignee <value>` | No | GitHub login to assign the new issue to. Omitted → `@me`. |
| `--target <owner/name>` | No | File the tracking issue into a registered companion repository instead of this one. |
| `--target-path <dir>` | No | With `--target`: a local checkout of that companion, where the proposal document is written. |
| `--update [changes]` | No | Revise an existing `Proposal/[Name].md` instead of creating one. Text after the flag is applied directly; the bare flag starts an interactive revision. The document must already exist. |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/proposal Dark Mode Support
/proposal Dark Mode Support - adds theme switching to the settings page
/proposal Dark Mode Support --prior-art
idea: Dark Mode Support
```

## Key Behaviors

- Also triggered by the `idea:` alias — identical workflow and output
- Supports two creation modes: **Quick** (single description prompt) and **Guided** (step-by-step prompts for Problem Statement, Proposed Solution, Implementation Criteria, Alternatives, Impact, Actors and Goals, and Screen Discovery); mode is auto-selected based on how much detail was provided in the command
- Proposal document must include `**File:** Proposal/[Name].md` — required for `/create-prd` integration
- **Actors and Goals.** The document has an `## Actors and Goals` section with one entry per actor: the actor, their goal, the trigger, the preconditions and the success outcome. Guided mode asks for it, and you can skip the question; Quick mode does not ask and writes a "To be documented" placeholder. `/create-prd` builds its user stories from a filled-in section. Step-by-step flows do not go here: `/paths` covers them. `--update` changes the section only when your instruction names it or you select it in the interactive revision
- Checks the title and problem statement against `CHARTER.md` scope and reports the result on one line: `Charter scope: <verdict> — "<charter bullet>" — <reason>`. Only when that verdict calls for a decision are you offered: expand the charter scope, defer to a future release, proceed anyway, or revise the proposal. Advisory only — it never blocks creation, and it is skipped with a one-line note when there is no charter, the charter is an unfilled template, or the project has opted out with `.no-charter-enforcement`
- **"Document updated" acceptance criterion.** When the proposal changes the project's architecture, constraints, test strategy or a key decision, you are asked whether to add an acceptance criterion naming the document it updates — `Project/Architecture.md`, `Project/Constraints.md`, `Project/Test-Strategy.md`, or a `Construction/Design-Decisions/` entry. `CHARTER.md` is named only when the work introduces a new kind of entity or adopts a new technology (a new Key Entities or Tech Stack row), never to update a count or a version. Declining adds nothing
- After creating the document, creates a GitHub issue with the `proposal` label (priority P2, status Backlog) and updates the document with the issue number
- **Commits the proposal document.** Only `Proposal/[Name].md` is staged, and the commit references the issue (`Refs #N`); closing keywords are refused, since the proposal issue stays open. No changes → no commit. If the commit fails, the error is reported and the document stays on disk uncommitted. Skipped with `--target`
- **STOP** after reporting — does not implement anything unless the user explicitly says "work" or "implement"
- Warns before overwriting an existing `Proposal/[Name].md`
- **Diagrams are Mermaid.** When you name a diagram for the proposal, its `**Diagrams:**` field points at `Proposal/Diagrams/[Name]-*.md` — a Markdown file holding a ```` ```mermaid ```` block, which renders on GitHub. When the `mermaid-uml` skill is installed it also writes an `.html` viewer beside it; the field names the `.md`. `Proposal/Diagrams/` is created only when a diagram is actually specified

## Filing Into a Companion Repository (`--target`)

`--target <owner/name>` files the tracking issue into a **companion** repository instead of this one. The repository must be registered in `CHARTER.md` as filable; if it is registered read-only, or not registered at all, the command says which and stops without creating anything.

**The issue goes onto the companion's board, not this project's,** exactly as with `/bug --target` and `/enhancement --target`. Status and Priority are set from the companion board's own fields; anything that does not resolve there is reported **unset** rather than guessed, and with no board registered no board is touched and the command says so.

**The proposal document belongs to the companion too.** The issue's `**File:** Proposal/[Name].md` line is what `/create-prd` reads, and it runs in the companion — so the document must live in the companion's tree, not here. Nothing is written to this repository's `Proposal/`:

- **With `--target-path <dir>`** — `<dir>` must be a local checkout of the target (its `origin` remote is checked). The document is written to `<dir>/Proposal/[Name].md`. It is **not committed**: commit it in the companion through that project's own workflow.
- **Without `--target-path`** — the document is printed in full after the issue is filed, for you to add to the companion as `Proposal/[Name].md`.

```
/proposal --target rubrical-worker/px-manager --target-path ../px-manager Hub Health Panel - shows hook status per project
```

**Before 0.109.0 this landed on the wrong board.** `/proposal --target` added the companion issue to this project's board and wrote the document here, where the companion's `/create-prd` could not find it.

## Prior-Art Sweep

With `--prior-art`, the command searches the codebase, other proposals' contents, and issue history (including closed issues) **before** the proposal document is composed, so findings shape what gets written.

This is distinct from — and additional to — the existing-file check. That check only tests whether `Proposal/[Name].md` already exists; it is a filename comparison and cannot detect a capability that already ships under a different name.

- The `--prior-art` token is stripped **before** the title is converted to a filename, so it never lands in the document name.
- If the sweep could search no code, because no search surface could be resolved or the only ones found were folders of decision records, it is reported as incomplete, with the reason, rather than as a clean result.
- Prior work that duplicates the proposal's scope is surfaced for a decision before the document is written.

### The `reviewSweep` setting can refuse the flag

Your project's `reviewSweep` setting in `framework-config.json` has four values — `full`, `recommend`, `flag-only` and `off`. The first three all honor an explicit `--prior-art`. **Only `off` refuses it.**

When refused, the command reports the refusal and names the setting responsible, then continues creating the proposal. No `**Prior Art:**` section is written, so the absence correctly reads as "no sweep ran" rather than "swept and found nothing".

If `reviewSweep` is absent from your config, it means `recommend`, and `--prior-art` works.

When you use the `proposal:` or `idea:` trigger phrase instead of the slash command, flag-shaped tokens are extracted automatically.
