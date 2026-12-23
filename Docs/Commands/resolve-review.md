# /resolve-review

Parse the latest review findings on an issue and systematically resolve each one.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes | Issue number to resolve findings for (e.g., `#42` or `42`). `owner/repo#N` or an issue URL naming this repository is accepted as that issue; one naming another repository is refused (see below) |
| `--prior-art` | No | Forwarded verbatim to the re-review, which runs the sweep. `/resolve-review` performs no sweep itself |
| `--accept` | No | Apply each user-input suggestion the shared classifier accepts without asking, and ask only about the ones it holds, each with the reason it was held. Applies to this command's own resolution pass only — never forwarded to the re-review. Boolean — takes no value |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/resolve-review #42
/resolve-review #42 #43
/resolve-review #42 --accept
/resolve-review #42 --prior-art
```

## Key Behaviors

- **An issue in another repository is refused.** Given `owner/repo#N` or an issue URL naming a different repository (for example a companion), the command stops before reading any board and names the repository that owns the issue; run `/resolve-review` from a checkout of that repository
- Works with findings from `/review-issue`, `/review-proposal`, `/review-prd`, and `/review-test-plan`
- Multiple issues are resolved one at a time: each issue's cycle ends with its re-review verdict before the next begins
- Stops early with "Already ready — no action needed." if the issue recommendation already starts with "Ready for". If the latest review was Ready but the issue body has changed since, it says so and names the re-review to run instead — there are no findings to resolve
- Auto-fixable findings (missing priority, missing labels) are applied immediately
- Findings requiring user input are asked in groups of up to 4 per prompt, one tab per finding, each tab headed with the issue number and the criterion, with Accept / Provide alternative / Skip / Show more options. A finding answered Show more, Next page or Back to changes is asked again on its own with its next view once the rest of its group is applied. Accepted changes are applied in finding order; one whose original text an earlier change already altered is asked again on its own with a fresh preview. Body-modifying content repairs (a missing AC section, missing repro steps, a proposed solution, a format issue) are asked here, never auto-fixed
- **Every question shows the change.** It opens with the question itself (`For Issue: #N — <criterion>? How should this be resolved?`), then a two-line summary (`Changes:` and `Effect:`), then only the lines that change: each as `Change K of N`, with the text being replaced (BEFORE), the exact text that will be written (AFTER) and one unchanged line either side. **Show more** shows the full section, and a change too long for one question is split into pages (`Page P of T`) you step through with **Next page**; **Back to changes** returns to the first view. Accept is offered only where the change is shown whole or on the last page. In a group, each tab's question shows its own finding's change. Only the finding's Issue, Criterion and Detail lines are printed above the prompt, never the whole change, as a transcript record that can be read after the dialog closes
- **Flagged acceptance criteria are asked about too.** Each acceptance criterion the review marked as a warning or failure is its own finding: BEFORE is the criterion as written, AFTER its proposed rewrite
- **A suggestion that claims runtime behavior is run first.** When a suggestion asserts what a command does, the command is run and its output shown with the finding before you are asked; if it cannot be run, the finding is labeled unverified with the reason
- **Under `--accept`**, findings are sorted before the first prompt. A finding is held — and asked about as usual, with the hold reason shown — when it would rewrite an acceptance criterion, when its criterion is one that always asks, when it claims runtime behavior that could not be run, or when there is a specific judgment reason to ask (for example two plausible fixes with different intent, or a change that would discard text you wrote). Every other finding is applied without a prompt and reported as `✓ auto-accepted`. The closing report lists each auto-accepted finding and each held one with its reason. Without `--accept`, every user-input finding is asked
- Suggestions from the review that are not tied to a criterion are listed verbatim and left for you to act on
- **Pre-check before the re-review**: when any body edit was applied, a deterministic check runs over the edited body — paths, issues or slash commands it names that do not exist (a command named beside an open issue counts as proposed, not missing), declared-scope problems, acceptance criteria that depend on a still-open issue, and lines that still mention something the edit removed elsewhere. Hits with one obvious fix are offered for repair; the rest are left to the re-review. The closing report counts hits found and fixed
- After all findings are resolved, automatically triggers one re-review via `/review-issue #N --force --step-wise` — appending `--prior-art` when that flag was passed to this command — and reports the updated recommendation with the issue's URL. `--step-wise` keeps it to exactly one resolve cycle: if findings remain, run `/resolve-review` again
- If the user declines all fixes, reports "No changes made" and stops without re-reviewing
