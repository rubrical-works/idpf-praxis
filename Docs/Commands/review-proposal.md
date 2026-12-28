# /review-proposal

Review a proposal document linked from a GitHub issue, with tracked history.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes | Issue number linked to the proposal (e.g., `#42`, `42`, `owner/repo#42`, or an issue URL) |
| `--with` | No | Comma-separated domain extensions (e.g., `--with security,performance`) or `--with all` |
| `--mode` | No | Transient review mode override: `solo`, `team`, or `enterprise` |
| `--force` | No | Force re-review even if issue already has the `reviewed` label |
| `--prior-art` | No | Force the prior-art sweep whatever the project’s `reviewSweep` mode (except `off`). Boolean — takes no value. Typed directly, or passed through the `/review-issue` redirect |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/review-proposal #42
/review-proposal #42 --with security,performance
/review-proposal #42 --force
```

## Key Behaviors

- Requires the issue body to contain a `**File:** Proposal/[Name].md` field pointing to the proposal document
- **A closed issue is not reviewed.** The command stops and names the steps: reopen the issue, move it to Ready, then run `/review-proposal #N` again
- Searches `Construction/Design-Decisions/` and `Construction/Tech-Debt/` for related context and displays any matches before evaluation
- Includes a Path Analysis gate: if the `path-analysis-present` criterion fails, pauses and asks whether to run `/paths #N` first or continue without it
- Recommendations: "Ready for implementation", "Ready with minor revisions", "Needs revision", or "Needs major rework"
- Updates `**Reviews:** N` and appends a row to the `## Review Log` table in the proposal file; never edits existing rows
- **A re-review posts only what matters now.** Its comment lists the criteria that do not pass, are new or changed since the previous review, and counts the rest; earlier review comments of the same kind are collapsed as outdated on GitHub. A first review lists every criterion
- **Commits the proposal document after the review** — the review log update and any `**Prior Art:**` section the review wrote. Only the proposal file is staged, and the commit references the issue (`Refs #N`), never a closing keyword. The commit SHA appears in the closing report; when nothing changed, no commit is made. If the commit fails, the error is reported and the review stays on disk uncommitted
- Skips issues with the `reviewed` label unless `--force` is used; this command is also invoked automatically when `/review-issue` detects a proposal type
- Subjective criteria are skipped entirely in `solo` mode

## Prior-Art Sweep

Whether the review sweeps is governed by the `reviewSweep` setting in `framework-config.json`, which has four modes:

| Mode | Behavior when the proposal has no complete marker |
|------|--------------------------------------------------|
| `full` | Performs the sweep and writes findings into both the proposal document and the tracking issue body |
| `recommend` *(default)* | Does not sweep. Surfaces an advisory naming the command you can run |
| `flag-only` | Does not sweep and shows no advisory |
| `off` | Does not sweep, and additionally refuses an explicit `--prior-art` |

**An absent setting means `recommend`,** so sweeping is opt-in rather than automatic. Under `flag-only` and `off` the criterion is reported as skipped rather than failed, so an opted-out project does not see every review downgraded.

When a sweep does run, an incomplete marker is treated as absent and triggers a re-sweep. A sweep that could search no code, because no search surface could be resolved or the only ones found were folders of decision records, is itself recorded as incomplete (`PARTIAL`), never as "none found". Prior art that duplicates the proposal's scope is treated as blocking and lowers the recommendation to "Needs revision" or worse — a proposal for something that already exists should not reach implementation. The review reports the criterion as the sweep left it: a completed sweep passes unless it found the work already shipped.

If the sweep configuration cannot be read, the review warns and continues rather than failing.

If your project has no `reviewSweep` key yet, the first review writes one. A legacy `true`/`false` value keeps working and is not rewritten — `true` reads as `full`, `false` as `flag-only`.
