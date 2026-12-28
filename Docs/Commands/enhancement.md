# /enhancement

Create a properly labeled enhancement issue with a standard template and add it to the project board.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `<title>` | No | Enhancement title (prompted if not provided) |
| `--prior-art` | No | Run a prior-art sweep before composing the issue body. Absent means no sweep. |
| `--assignee <value>` | No | GitHub login to assign the new issue to. Omitted → `@me`. |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/enhancement add dark mode support
/enhancement improve search performance --prior-art
/enhancement
```

## Filing Into a Companion Repository (`--target`)

`--target <owner/name>` files the issue into a **companion** repository instead of this one. The repository must be registered in `CHARTER.md` as filable; if it is registered read-only, or not registered at all, the command says which and stops without creating anything.

**The issue goes onto the companion's board, not this project's.** If the charter row records a `Board` for that companion (`owner/number`), the issue is added to it and Status and Priority are set from the companion's own field names — never from this project's. If no board is registered, the issue is created and no board is touched at all, and the command says so rather than leaving you to assume fields were set.

Field values are read from the companion's board. Anything that does not resolve there — a status this project uses but that one does not, for instance — is reported **unset** rather than guessed, because a guess would file the issue into the wrong column silently.

**Before 0.102.0 this landed on the wrong board.** Cross-repo filings created the issue in the companion but added it to *this* project's board, and reported that board fields were not set — which was true, and hid the fact that the wrong board had been touched. Issues filed that way are still on the wrong board; this fix does not move them.

## Key Behaviors

- If no title is provided, prompts for one before proceeding.
- Creates the issue with label `enhancement`, status `Backlog`, and the enhancement default priority from the project's priority rubric (`P2` unless your rubric sets another level on the board's priority scale) through the shared filing script (the same path `/bug` and `/code-review` use), so it lands on the project board.
- Populates a standard template (Description, Motivation, Proposed Solution, Scope, Acceptance Criteria) using details inferred from your input; unfilled sections use "To be documented" placeholders.
- Acceptance criteria are checked for feasibility as they are authored: a criterion that can only be satisfied after this issue reaches review is annotated as a gate rather than left to deadlock, and work another command already owns (CHANGELOG entries, tagging, release publication) is dropped rather than duplicated. A criterion that only restates the project's test command passing ("`npm test` passes") is dropped too, because `/work` already runs the full verification sweep before review — kept when the project declares no verification commands. A criterion that can only be checked on the released hub is handed to a standalone QA issue filed once the enhancement exists, and written checked as `- [x] <criterion> → GATE: release → QA: #N`; it never blocks review or `/done`, and `/qa` verifies it after the release. The issue is not filed until both feasibility checks (can it be verified, can it close in this phase) have been applied, or a reason for skipping them is recorded with the filing result.
- Checks the title and description against `CHARTER.md` scope before creating the issue and reports the result on one line: `Charter scope: <verdict> — "<charter bullet>" — <reason>`. Only when that verdict calls for a decision are you offered: expand the charter scope, defer to a future release, proceed anyway, or revise the enhancement. Advisory only — it never blocks creation, and it is skipped with a one-line note when there is no charter, the charter is an unfilled template, or the project has opted out with `.no-charter-enforcement`.
- **"Document updated" acceptance criterion.** When the enhancement changes the project's architecture, constraints, test strategy or a key decision, you are asked whether to add an acceptance criterion naming the document it updates — `Project/Architecture.md`, `Project/Constraints.md`, `Project/Test-Strategy.md`, or a `Construction/Design-Decisions/` entry. `CHARTER.md` is named only when the work introduces a new kind of entity or adopts a new technology (a new Key Entities or Tech Stack row), never to update a count or a version. Declining adds nothing.
- **STOP after creation** — does not begin implementation until you explicitly say "work", "fix that", or "implement that".
- Suggests next steps: `/review-issue #N` → `/assign-branch #N` → `work #N`.

## Prior-Art Sweep

With `--prior-art`, the command searches the codebase, existing proposals, and issue history (including closed issues) **before** composing the body, so findings shape what gets written instead of annotating an already-wrong description.

- The `--prior-art` token is recognized anywhere in the argument text and is removed from the title, so it never becomes part of the issue's name.
- If the sweep could search no code, because no search surface could be resolved or the only ones found were folders of decision records, it is reported as incomplete, with the reason, rather than as a clean result.
- Findings that duplicate the request's scope are surfaced for a decision before the issue is created.

### The `reviewSweep` setting can refuse the flag

Your project's `reviewSweep` setting in `framework-config.json` has four values — `full`, `recommend`, `flag-only` and `off`. The first three all honor an explicit `--prior-art`. **Only `off` refuses it.**

When the flag is refused, the command tells you so and names the setting responsible, then continues creating the issue. No `**Prior Art:**` section is written, so the absence correctly reads as "no sweep ran" rather than "swept and found nothing". A refusal is always reported — you typed a flag, so you learn why nothing happened and what to change.

If `reviewSweep` is absent from your config, it means `recommend`, and `--prior-art` works.

When you use the `enhancement:` trigger phrase instead of the slash command, flag-shaped tokens are extracted automatically.
