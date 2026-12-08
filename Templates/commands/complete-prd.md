---
version: "v0.129.0"
description: Verify and close a PRD tracker, using the IDPF framework.
argument-hint: "<issue-number> (e.g., 151) [--help]"
copyright: "Rubrical Works (c) 2026"
---
<!-- MANAGED -->
# /complete-prd
Verify all epics/stories from a PRD are complete, then close the PRD tracker.
---
## Arguments
| Argument | Description |
|----------|-------------|
| `<prd-issue-number>` | PRD tracker (e.g., `151` or `#151`) |
| `--help` | Open this command's docs page. Takes precedence over every other argument and performs no action. |

**`--help` takes precedence over every other argument and performs no action:** run `node .claude/scripts/shared/command-help.js complete-prd`, report its output, and STOP.

---
## Usage
```bash
/complete-prd 151
/complete-prd #151
```
---
## Prerequisites
- PRD tracker exists with `prd` label
- Created via `/create-backlog` (has linked epics)
---
## Workflow
### Step 1: Validate PRD Issue
```bash
issue_num="${1#\#}"
gh issue view $issue_num --json labels -q '.labels[].name' | grep -q "prd"
```
**If not PRD:**
```
Error: Issue #$issue_num does not have the 'prd' label.
This command requires a PRD tracker issue.
```
### Step 2: Find Linked Epics
```bash
gh issue list --label "epic" --state all --json number,title,body,state
```
Filter epics whose body contains `**PRD Tracker:** #{issue_num}`.

**None found:**
```
Warning: No epics found linked to PRD #{issue_num}.
Check that epics have "PRD Tracker: #{issue_num}" in their body.
```
### Step 3: Check Epic Completion
```bash
gh issue view #{epic} --json state -q '.state'
```
**Collect:** total, closed, open list.
### Step 4: Check Story Completion
```bash
gh pmu sub list #{epic} --json
```
**Collect:** total, closed, open list.
### Step 5: Report Status
**All complete:**
```
✅ PRD #{issue_num} Verification Complete

## Summary

Epics: {closed_epics}/{total_epics} complete
Stories: {closed_stories}/{total_stories} complete

All work items are complete. Closing PRD tracker.
```
Close:
```bash
gh pmu move $issue_num --status done
gh issue comment $issue_num --body "## PRD Complete ✅

All epics and stories have been completed.

**Final Summary:**
- Epics: {closed_epics}
- Stories: {closed_stories}

PRD closed by \`/complete-prd\` on {date}."
```
**Incomplete:** report `⚠️ PRD #{issue_num} Not Ready for Closure` with `## Incomplete Work` listing Open Epics ({open_epic_count}) as `#{epic}: {title}` and Open Stories ({open_story_count}) as `#{story}: {title} (Epic: #{epic})`, then the same `## Summary` counts and `Complete the above items before running /complete-prd again.`
**Do NOT close** if incomplete.
### Step 6: Move Proposal to Implemented (After Closure)
**Only when Step 5 successfully closes PRD.** Move the proposal to `Proposal/Implemented/`, set the PRD document status to `Complete` (6d), commit both together (6e).

**6a: Find source proposal** — extract from PRD body: `**Source Proposal:** #NNN`. Read proposal issue:
```bash
gh issue view $proposal_issue --json body --jq '.body'
```
Extract file path: `**File:** Proposal/[Name].md`.

**6b: Move proposal file**
```bash
mkdir -p Proposal/Implemented
git ls-files --error-unmatch Proposal/{Name}.md 2>/dev/null
git add Proposal/{Name}.md
git mv Proposal/{Name}.md Proposal/Implemented/{Name}.md
```
**6c: Edge cases**
| Situation | Response |
|-----------|----------|
| Already in `Proposal/Implemented/` | Skip (by `/create-prd` Phase 7). Non-blocking. |
| File not found at path | Warn: `"Proposal file not found: {path}. Skipping proposal move."` Continue. |
| No `**Source Proposal:**` in PRD body | Warn: `"No source proposal reference found in PRD tracker."` Continue. |
| Proposal issue not found/closed | Use body from closed issue (`gh issue view` works on closed). |
| `git mv` fails | Warn and continue — non-blocking. |

**6d: Set PRD document status to Complete** — runs whether or not a proposal moved; nothing else writes `Complete` (`/create-backlog` leaves `Backlog Created`) (#4311).
Store the tracker body's `**File:** PRD/{name}/PRD-{name}.md` path as `$prd_file`; replace that document's `**Status:**` value, whatever it is, with:
```markdown
**Status:** Complete
```
| Situation | Response |
|-----------|----------|
| No `**File:**` line, or file not on disk | Warn: `"PRD document not found: {path}. Skipping status update."` Continue — non-blocking. Leave `$prd_file` out of 6e `--paths`. |
| No `**Status:**` line | Add `**Status:** Complete` after the other metadata fields. |
| Already `**Status:** Complete` | Leave it; helper reports nothing to commit for it. |

**6e: Commit status change and proposal move** — **one** commit via the helper, naming both sides of the `git mv` (old path carries the deletion):
```bash
node .claude/scripts/shared/commit-artifacts.js --issue $issue_num --paths "$prd_file" "Proposal/{Name}.md" "Proposal/Implemented/{Name}.md" --message "PRD complete: status Complete, proposal moved to Implemented"
```
Run it even when 6a–6c moved nothing: a proposal already in Implemented or not on disk yields no change or a `missing` entry; with no `**Source Proposal:**`, omit both proposal paths — the commit holds the status change alone. No path left to name (6d dropped `$prd_file`, no proposal path) → skip the helper call. The helper stages named paths only, commits as `Refs #$issue_num — …`, never writes a closing keyword. Read JSON `status`: `committed` → report the `sha`; `noop` → nothing changed, continue; `failed` or `refused` → report its `error`, continue — never roll back the status write or the move, they stay on disk uncommitted.
---
## Verification Logic
```
PRD Complete = (ALL epics CLOSED) AND (ALL stories CLOSED)
```
| Epics | Stories | Result |
|-------|---------|--------|
| All closed | All closed | ✅ Close PRD |
| Any open | Any | ❌ Incomplete |
| All closed | Any open | ❌ Incomplete |
---
## Error Handling
| Situation | Response |
|-----------|----------|
| PRD issue not found | "Issue #N not found. Check the issue number?" |
| Missing prd label | "Issue #N does not have 'prd' label." |
| No linked epics | Warning + suggest manual verification |
| PRD already closed | "PRD #{N} is already closed." |
---
## Related
| Command | Purpose |
|---------|---------|
| `/create-backlog` | Creates PRD tracker with epics/stories |
| `/add-story` | Adds stories (updates PRD tracker) |
| `/split-story` | Splits stories (updates PRD tracker) |
---
**End of /complete-prd Command**
