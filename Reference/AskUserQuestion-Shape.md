# AskUserQuestion Shape
**Version:** v0.131.0
**Source:** Reference/AskUserQuestion-Shape.md
**Purpose:** How a prompt sent through `AskUserQuestion` is laid out. On demand; rule `06-runtime-triggers.md` points here, and every `.claude/hooks/ask-question-shape-hook.js` correction closes with a pointer here (#3233, #3440).
## Why
Context packed into `question` as one paragraph becomes a wall of text (plain, not bold, in the 2026-12-08 tests); supporting context is printed as markdown before the call. What the user decides on must be on screen while the prompt is open, and only the `question` field reliably is. Tested hands-on 2026-12-08 (Windows 11; anthropics/claude-code#115029, #4353):
| Surface | Terminal, 2.1.339 (`CLAUDE_CODE_ENTRYPOINT=cli`) | Desktop app, Code tab (Claude Code 2.1.335) |
|---|---|---|
| Option `preview` | Refused (InputValidationError) | Accepted on 2.1.335, which predates the 2.1.339 change, also after tool calls (full markdown, task lists as checkboxes); unverified on 2.1.339 or later |
| Markdown printed before the call | Shown only when **no tool call** precedes it in the turn; otherwise collapsed to a one-line `· summary` (both renderers; `Ctrl+O` shows the summary too) | Not tested |
| Line breaks in an option `description` | Shown as a control character, on one line | Not tested |
| Line breaks in the `question` field | Rendered line by line, never collapsed, also after tool calls; 44 lines shown in full, scrollable on a short window; two successive ~20-line AC checklists clean; markdown literal | Rendered; bold and code spans rendered, lists not (`- [ ]` shows as `- []`); narrow card (anthropics/claude-code#115133) |
This table replaces the earlier, conflicting visibility statements — #3233 (printed prose stayed on screen), #3361 (longer markdown scrolled away), #3788 (recorded unresolved); the deciding condition is whether a tool call precedes the printed text in the turn. So printed markdown fails in every real flow (`/resolve-review` Pass 2 runs `change-preview.js` before each prompt); the `question` field works on both clients, so decision content goes there (§ Changes shown in the question). Mobile and Remote Control are untested (#4354); a terminal session answered from a phone still gets the question-field shape.
## Rules
1. **Context first, as ordinary markdown; decision content in the `question` text** — a table for several results, a bold-label list for one item; what the user decides on (a change's summary, BEFORE and AFTER, an option's condition and steps) also goes in the `question` text (rule 3). The printed copy is the transcript record, never what the user decides from.
2. **The question sentence is one sentence; first over a proposed change, last everywhere else**, naming the decision, not the evidence: `QA #3145: record the verdict?`. Over a proposed change it is the question text's first line, then a blank line and the change (#4372); every other prompt with decision content keeps it last, after a blank line.
3. **Decision content goes in the `question` text with line breaks; each option's `description` is one line; no option carries `preview`.** For a change: the question sentence, then summary (`Changes:` / `Effect:`), BEFORE, AFTER. Each `description` carries its one-line difference (a line break in it shows as a control character). Content for an option other than the accepting one (a reviewer's alternative, a verdict's steps) goes in the question text under that option's label. Claude Code 2.1.339 refuses any `preview` (§ Suspended: the preview shape). Single- and multi-select alike. The `question` text carries **no markdown table** — it renders markdown literally, so pipes show raw; results go there as plain lines (§ Plain lines, not a table, #4359).
4. **Tool limits:** at most **4 options** per question, `header` at most **12 characters** — over either is rejected as "Invalid tool parameters" without saying which (#3198).
The hook acts only on those two hard limits: a `header` over the limit is trimmed and the call goes through (#3638); more than 4 options blocks, naming the fix. Limits in `.claude/metadata/ask-question-shape.json`. Its correction names each violation, the remedy and this document, nothing more (#3440). It does not check question length or block content (#3463): the tool accepts both, and each block reached the user as a hook error. Rules 1–3 and the rest are convention, pointed to not enforced.
## Plain lines, not a table
A pipe table in the `question` field shows as raw `|` characters and a broken `├──┼──┤` rule (2026-12-08, `/prepare-release` Docs question, #4359). Results go there as plain lines, label then value, then a blank line and the question sentence:
```
Validation: passed
Coverage: 91.4%
Review gate: 0 introduced findings

Validation for v0.130.0 passed: continue to Phase 3?
```
Never list the options in the question text as a menu, a table or a list of labels: Claude Code numbers each option itself and shows its label and `description` below the question; decision content under an option's label (rule 3) is not such a list and stays — so no separate options table is printed before the call either. A context table is printed context, never copied into the question text.
## What the hook rewrites and what it blocks
**An over-long `header` is rewritten (#3638).** It is only the chip label, so the hook trims it and lets the call through — no hook error, no retry: cut at the last word boundary within the limit (`Advisory path` → `Advisory`), hard cut when the first word alone is over it (`Thirteen-char` → `Thirteen-cha`); every other field unchanged. Write the header to fit anyway: the trim is mechanical and can drop the word that mattered.
**Everything else over a limit blocks:** more than 4 options (the hook cannot choose which to merge or drop), a call with both problems (naming both), and an over-long header that is whitespace throughout.
**The output shape decides whether the user sees the prompt.** Tested hands-on, user watching, each returning `hookSpecificOutput` with an `updatedInput`:
| Paired with | Result | Tested |
|---|---|---|
| `permissionDecision: "allow"` | **No prompt.** The call returned `The user did not answer the questions.` at once | 2026-10-28 (Claude Code 2.1.312, #3447), twice, rewriting the question; 2026-11-12 (2.1.323, #3638), rewriting the header |
| `permissionDecision: "ask"` | **Prompt shown with the rewritten header**; the answer came back normally | 2026-11-12 (2.1.323, #3638) |
| `permissionDecision: "ask"`, one call with two questions (one single-select, one multi-select question), both headers over the limit | **Prompt shown, both headers rewritten, nothing shown before the questions**; both answers came back normally | 2026-11-13 (2.1.323, #3638), through the shipped hook |
The hook returns `hookEventName: "PreToolUse"`, `permissionDecision: "ask"` and an `updatedInput` carrying the whole tool input. The hooks docs (https://code.claude.com/docs/en/hooks) pair `updatedInput` with `"allow"` for a hook that supplies `answers`, and do not describe the `ask` pairing — the test is the evidence. With `allow` a rewrite drops the prompt silently, worse than a visible block.
Neither test checked: a deployed project (hook run from the hub junction); `updatedInput` with no `permissionDecision`.
## Templates
A `/bluf`-shaped brief (#3440): **the question is the conclusion; support goes above it.** Fixed bold-label fields, one clause each; no honest answer → `not stated`, never inferred. `Question:` is the question sentence, the `question` string's last line, or its first over a proposed change (rule 2) — one sentence naming the decision, under 200 chars (convention; no hook checks it, #3463); if it will not fit, move a clause up into a field. A hook-owned offer (startup hook) supplies `Question:` verbatim; the model writes only the fields.
### Offer
An action taken on request (reinstall dependencies, fast-forward).
```
**Found:** <the state that prompted the offer>
**If yes:** <what runs>
**If no:** <what stays as it is, and what it costs>
Question: Run <action> now?
```
### Finding resolution
One finding needing a decision; the proposed change goes in the question text below the question sentence, as summary, BEFORE, AFTER (§ Changes shown in the question). `<criterion>` is its human-readable question (`Scope boundaries defined?`), never its id.
```
**Issue:** #<n>
**Criterion:** <what was checked>
**Detail:** <what was found>
Question: For Issue: #<n> — <criterion>? How should this be resolved?
```
The three fields are `change-preview.js` `printedContext`, printed verbatim in the same message as the call, ahead of the complete BEFORE and AFTER; the script is their only builder — never hand-written, never a bold heading and prose sentence (#4409). Detail is one clause via `--detail-file`; none → `not stated`; more than one line → `DETAIL_NOT_ONE_CLAUSE`, nothing printed.
### Choice
Candidates, one (multi-select: several) proceeds; listed as a context table.
```
**Deciding:** <what the choice settles>
**Default:** <the recommended option and why, or `not stated`>
Question: Which <thing> should proceed?
```
## Context table
A table of candidates or findings printed before a prompt has **first column `{n}.{label}`, no space after the dot**: `{n}` is the number Claude Code shows beside the option, `{label}` its `options[].label` exactly.
| Option | Meaning |
|---|---|
| `1.Threshold boundary` | Test the value at the configured cap |
| `2.Off by one` | Test the cap plus one |
…paired with options `Threshold boundary` and `Off by one`. **Option labels carry no number prefix** — Claude Code numbers options in single- and multi-select prompts alike, so `1.Threshold boundary` renders `1. 1.Threshold boundary` (observed 2026-10-22). Printed context only, never copied into the `question` text.
## Single item: bold-label list, not a table
**Criterion:** files-to-modify-declared
**Detail:** the body names no Files to modify section
Tables are for rows that map to options; Claude Code draws every row with box borders and a rule.
## Changes shown in the question
**The question sentence, then the summary, then BEFORE, then AFTER** (#3909, #4353, #4372), never diff `-`/`+` markers, which collide with `- [ ]` checkboxes (the desktop card renders `- [ ]` as `- []`):
```
For Issue: #42 — References resolve (paths, #N, /commands)? How should this be resolved?

Changes: renames the path the AC names
Effect: the AC matches the moved file

BEFORE
- [ ] AC names the old path

AFTER
- [ ] AC names the new path
```
The sentence comes first so the user learns what is decided before a long change; BEFORE then AFTER follows the order the edit happens. #3909 led with AFTER because the fixed-height preview pane clipped a long BEFORE over it; the question field shows a long change in full up to its 2,000-character cut, so AFTER no longer needs the top slot (#4372). The summary is two `/bluf`-style one-clause lines, `Changes:` and `Effect:`; `not stated` for a clause with no honest answer, never invented. Claude writes it; `change-preview.js` builds the rest, never by hand — its `questionText` is the whole question, sentence first, from the criterion's human-readable question; the caller never adds a sentence. Each `description` is one line; the accepting option takes `change-preview.js`'s `description` verbatim. Another option's content goes in the question text under that option's label (`Provide alternative:` then the reviewer's alternative), after AFTER and before the trailing blank line that ends `questionText` (§ Line budget) — inserted ahead of it, never appended after, or its last line runs into `1. Accept` (#4391).
### Line budget (#3788, #3820, #3848, #3909, #4396)
Each surface has its own budget: the question text in characters, the option `preview` in lines (#4396).
**The `question` field is cut at 2,000 characters.** Claude Code draws the first 2,000 characters, then `…`, and silently drops the rest — remaining lines and trailing blank line gone, the last drawn line on the first option. No fixed height: a dialog taller than the window scrolls (`↑ N more lines`), not truncated. Measured 2026-12-09 (Claude Code 2.1.340 on the PATH, Windows Terminal, Windows 11, #4396), sentence, blank line, 40 numbered lines, trailing blank line: full-height window, one-line sentence, 2,000 of 2,501 characters kept (35 lines); short window, sentence one character longer, 2,000 of 2,502 (35 lines); full height, three-line sentence, 2,000 of 2,559 (37 lines). The cut landed on the same character every time, moving only with the sentence's length; window height and line count did not move it. The 44-line question shown in full on 2026-12-08 was most likely under 2,000 characters (inferred; payload not kept).
**Question budget: 1,900 characters** for the whole question text — sentence, blank line, change, trailing blank line — counted as JavaScript string length (UTF-16 code units, never fewer than a terminal's characters). The 100-character margin is not measured: the counting unit was inferred from the payloads, on one build. `change-preview.js` `QUESTION_CHAR_LIMIT` and `QUESTION_CHAR_BUDGET` carry these; re-measure and change both together. It replaces #4353's rule that the question text keep the preview's line budget: 14 lines clipped a short-line change the field could show whole, and passed a few long lines to Claude Code's silent cut (`Construction/Design-Decisions/2026-12-09-question-field-character-budget.md`).
The line budget was measured on the option preview pane (§ Suspended), which has a fixed height; Claude Code clipped overflow behind a `✂ N lines hidden` marker, so when BEFORE came first a long BEFORE pushed AFTER — the text being accepted — below the cut (observed: full BEFORE, then `AFTER:` and `✂ 18 lines hidden`). The budgets now clip every change first and the question field has no fixed height, so BEFORE comes first again (#4372).
**Budget: 14 lines** of change content in a `preview` — the figure that always fits the smaller window; unchanged, so restoring the preview shape clips as measured on that pane. Measured 2026-11-23 (Windows 11, #3909): larger window, a 40-line preview showed through line 32, a 20-line one in full; smaller window, through line 14, then `✂` (resizing reveals more). The earlier 8-line single observation is withdrawn. `change-preview.js` `DEFAULT_BUDGET` carries it; re-measure and change both together.
The line budget counts the change alone; the question budget counts the whole question text, the sentence and its blank line included, and the trailing blank line ending it: the terminal draws the first option on the next line, so without it AFTER ran into `1. Accept` (#4391). That line holds U+2800 BRAILLE PATTERN BLANK (`TRAILING_BLANK_LINE`), an empty cell that survives a trim where a bare newline might not (whether the terminal keeps one is unverified); it stays the last line of the question text. `preview` carries none.
**Within budget:** summary, then the whole BEFORE, then the whole AFTER, as above — the sentence and the whole change, on screen while deciding, whatever its line count.
**Over budget:** the same shape clipped to the budget — summary, a blank line, BEFORE as exactly one clipped line under a `BEFORE (clipped)` heading, a blank line, then AFTER clipped with a `… (+N more lines)` marker. In the question text AFTER lines are added while the whole stays within the question budget; a line too long for the room left is cut with `…` and counted in the marker, so the marker and trailing blank line always survive. The blank lines match the within-budget shape; in a `preview` they count against the line budget (#4392). The marker and heading say what was cut, and no label points elsewhere.
**Over budget, also a scratch file:** write the complete summary, BEFORE and AFTER to `.tmp-<issue>-change-<random>.md` and name its full path in the option's `description` only, never the question text (e.g. `Change clipped — complete change in <path>`; `change-preview.js` writes it when either form is clipped, returning `description` for the question text and `previewDescription` for a `preview`) — on a multi-issue run earlier assistant text may be collapsed; the file stays reachable. Write it to the session scratchpad, never the repository root, whenever a reviewer agent may still be running.
### The printed copy is the record
The complete BEFORE and AFTER are always printed as markdown before the call (rule 1), in the same message as the call with no other output between them (#3848) — a transcript record, readable after the dialog closes (an answered question's line breaks are flattened in the transcript), never what the user decides from: once a tool call precedes it in the turn it collapses to one line. #3820's no-preview form had the user accept a change they could not see — on #3830, "cannot see change printed above" (#3848); a label pointing at printed text always fails (#3909). The clipping marker and `BEFORE (clipped)` heading meet #3820's concern.
## Suspended: the preview shape
**Suspended since Claude Code 2.1.339 (#4353).** The terminal refuses every call that sets `preview` on any option:
```
InputValidationError: Only an option's label and description are shown here, not previews. Write what the user needs to compare in your reply or in the descriptions, then ask again with those two fields alone.
```
The 2.1.339 changelog records the removal as intended; anthropics/claude-code#115029 is not expected to restore it soon. The desktop app accepted previews on 2.1.335, unverified on 2.1.339 or later. No setting and no client detection choose between the shapes: a `framework-config.json` key is per project, so terminal and desktop on one project could never differ, and `CLAUDE_CODE_ENTRYPOINT` is undocumented; detection can be layered on later.
**What restores it:** a framework release, once the terminal renders previews again. `change-preview.js` still returns `preview` beside `questionText` from its own 14-line budget and the same clip and scratch-file rules, still tested; the release is a spec change moving the change back to the accepting option's `preview`. Until then nothing here is used.
### Previews showing a change (suspended)
Long per-option content went in that option's `preview` — single-select only (`preview` renders only when `multiSelect` is false); for a finding, the change in the `Accept` `preview` as BEFORE / AFTER, the question one sentence. A change `preview` is **summary, then BEFORE, then AFTER**, no question sentence (#3909, #4372) — `change-preview.js` `preview`:
```
Changes: renames the path the AC names
Effect: the AC matches the moved file
BEFORE
- [ ] AC names the old path
AFTER
- [ ] AC names the new path
```
Everything else follows § Changes shown in the question: summary, line budget, clipping, scratch file named in the `description` (`previewDescription`), never the preview. The user decided from the pane alone.
## Several questions in one call
Context **per question**, under a bold heading matching its `header`; a context table's numbering restarts at 1 per question.
## Where
Every `AskUserQuestion` call; `/resolve-review` Step 3, `/prepare-release`, `/prepare-beta` and § Release Review Gate also state it; `/qa` carries steps and PASS/FAIL in the question text under each option's label (#4353, superseding #3233's previews).
**End of AskUserQuestion Shape**
