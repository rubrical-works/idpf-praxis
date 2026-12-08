# AskUserQuestion Shape
**Version:** v0.129.0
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
1. **Context first, as ordinary markdown; decision content in the `question` text** — a table for several results, a bold-label list for one item; what the user decides on (a change's summary, AFTER and BEFORE, an option's condition and steps) also goes in the `question` text (rule 3). The printed copy is the transcript record, never what the user decides from.
2. **The question sentence is one sentence, and it comes last**, naming the decision, not the evidence: `QA #3145: record the verdict?`. With decision content, it is the question text's last line, after a blank line.
3. **Decision content goes in the `question` text with line breaks; each option's `description` is one line; no option carries `preview`.** For a change: summary (`Changes:` / `Effect:`), AFTER, BEFORE, then the question sentence. Each `description` carries its one-line difference (a line break in it shows as a control character). Content for an option other than the accepting one (a reviewer's alternative, a verdict's steps) goes in the question text under that option's label. Claude Code 2.1.339 refuses any `preview` (§ Suspended: the preview shape). Single- and multi-select alike.
4. **Tool limits:** at most **4 options** per question, `header` at most **12 characters** — over either is rejected as "Invalid tool parameters" without saying which (#3198).
The hook acts only on those two hard limits: a `header` over the limit is trimmed and the call goes through (#3638); more than 4 options blocks, naming the fix. Limits in `.claude/metadata/ask-question-shape.json`. Its correction names each violation, the remedy and this document, nothing more (#3440). It does not check question length or block content (#3463): the tool accepts both, and each block reached the user as a hook error. Rules 1–3 and the rest are convention, pointed to not enforced.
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
A `/bluf`-shaped brief (#3440): **the question is the conclusion; support goes above it.** Fixed bold-label fields, one clause each; no honest answer → `not stated`, never inferred. `Question:` is the question sentence, the `question` string's last line (rule 2) — one sentence naming the decision, under 200 chars (convention; no hook checks it, #3463); if it will not fit, move a clause up into a field. A hook-owned offer (startup hook) supplies `Question:` verbatim; the model writes only the fields.
### Offer
An action taken on request (reinstall dependencies, fast-forward).
```
**Found:** <the state that prompted the offer>
**If yes:** <what runs>
**If no:** <what stays as it is, and what it costs>
Question: Run <action> now?
```
### Finding resolution
One finding needing a decision; the proposed change goes in the question text above the question sentence, as summary, AFTER, BEFORE (§ Changes shown in the question).
```
**Issue:** #<n>
**Criterion:** <what was checked>
**Detail:** <what was found>
Question: For Issue: #<n> — <criterion>. How should this be resolved?
```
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
…paired with options `Threshold boundary` and `Off by one`. **Option labels carry no number prefix** — Claude Code numbers options in single- and multi-select prompts alike, so `1.Threshold boundary` renders `1. 1.Threshold boundary` (observed 2026-10-22).
## Single item: bold-label list, not a table
**Criterion:** files-to-modify-declared
**Detail:** the body names no Files to modify section
Tables are for rows that map to options; Claude Code draws every row with box borders and a rule.
## Changes shown in the question
**Summary, then AFTER, then BEFORE, then the question sentence** (#3909, #4353), never diff `-`/`+` markers, which collide with `- [ ]` checkboxes (the desktop card renders `- [ ]` as `- []`):
```
Changes: renames the path the AC names
Effect: the AC matches the moved file
AFTER
- [ ] AC names the new path
BEFORE
- [ ] AC names the old path
For Issue: #42 — ac-path-current. How should this be resolved?
```
The summary is two `/bluf`-style one-clause lines, `Changes:` and `Effect:`; `not stated` for a clause with no honest answer, never invented. Claude writes it; `change-preview.js` builds the verbatim AFTER and BEFORE, never by hand — its `questionText` is everything above the question sentence, which the caller appends after a blank line. AFTER — the text being accepted — precedes BEFORE. Each `description` is one line; the accepting option takes `change-preview.js`'s `description` verbatim. Another option's content goes in the question text under that option's label (`Provide alternative:` then the reviewer's alternative), between BEFORE and the question sentence.
### Line budget (#3788, #3820, #3848, #3909)
Measured on the option preview pane (§ Suspended), which has a fixed height; Claude Code clipped overflow behind a `✂ N lines hidden` marker, so when BEFORE came first a long BEFORE pushed AFTER — the text being accepted — below the cut (observed: full BEFORE, then `AFTER:` and `✂ 18 lines hidden`).
**Budget: 14 lines** of change content — the figure that always fits the smaller window. Measured 2026-11-23 (Windows 11, #3909): larger window, a 40-line preview showed through line 32, a 20-line one in full; smaller window, through line 14, then `✂` (resizing reveals more). The earlier 8-line single observation is withdrawn. The `question` field showed 44 lines in full on 2026-12-08, but the shape keeps the same budget: `questionText` and `preview` come from one rule, so restoring the preview shape changes no clipping (#4353). `change-preview.js` `DEFAULT_BUDGET` carries it; re-measure and change both together.
**Within budget:** summary, then the whole AFTER, then the whole BEFORE, as above — the whole change, on screen while deciding.
**Over budget:** the same shape clipped to the budget — summary, AFTER clipped with a `… (+N more lines)` marker, then BEFORE as exactly one clipped line under a `BEFORE (clipped)` heading; the marker and heading say what was cut, and no label points elsewhere.
**Over budget, also a scratch file:** write the complete summary, AFTER and BEFORE to `.tmp-<issue>-change-<random>.md` and name its full path in the option's `description` only, never the question text (e.g. `Change clipped — complete change in <path>`) — on a multi-issue run earlier assistant text may be collapsed; the file stays reachable. Write it to the session scratchpad, never the repository root, whenever a reviewer agent may still be running.
### The printed copy is the record
The complete BEFORE and AFTER are always printed as markdown before the call (rule 1), in the same message as the call with no other output between them (#3848) — a transcript record, readable after the dialog closes (an answered question's line breaks are flattened in the transcript), never what the user decides from: once a tool call precedes it in the turn it collapses to one line. #3820's no-preview form had the user accept a change they could not see — on #3830, "cannot see change printed above" (#3848); a label pointing at printed text always fails (#3909). The clipping marker and `BEFORE (clipped)` heading meet #3820's concern.
## Suspended: the preview shape
**Suspended since Claude Code 2.1.339 (#4353).** The terminal refuses every call that sets `preview` on any option:
```
InputValidationError: Only an option's label and description are shown here, not previews. Write what the user needs to compare in your reply or in the descriptions, then ask again with those two fields alone.
```
The 2.1.339 changelog records the removal as intended; anthropics/claude-code#115029 is not expected to restore it soon. The desktop app accepted previews on 2.1.335, unverified on 2.1.339 or later. No setting and no client detection choose between the shapes: a `framework-config.json` key is per project, so terminal and desktop on one project could never differ, and `CLAUDE_CODE_ENTRYPOINT` is undocumented; detection can be layered on later.
**What restores it:** a framework release, once the terminal renders previews again. `change-preview.js` still returns `preview` beside `questionText` from the same budget, clip and scratch-file rules, still tested; the release is a spec change moving the change back to the accepting option's `preview`. Until then nothing here is used.
### Previews showing a change (suspended)
Long per-option content went in that option's `preview` — single-select only (`preview` renders only when `multiSelect` is false); for a finding, the change in the `Accept` `preview` as BEFORE / AFTER, the question one sentence. A change `preview` is **summary, then AFTER, then BEFORE**, no question sentence (#3909):
```
Changes: renames the path the AC names
Effect: the AC matches the moved file
AFTER
- [ ] AC names the new path
BEFORE
- [ ] AC names the old path
```
Everything else follows § Changes shown in the question: summary, line budget, clipping, scratch file named in the `description`, never the preview. The user decided from the pane alone.
## Several questions in one call
**One option table per question**, under a bold heading matching its `header`, numbering restarting at 1.
## Where
Every `AskUserQuestion` call; `/resolve-review` Step 3, `/prepare-release`, `/prepare-beta` and § Release Review Gate also state it; `/qa` carries steps and PASS/FAIL in the question text under each option's label (#4353, superseding #3233's previews).
**End of AskUserQuestion Shape**
