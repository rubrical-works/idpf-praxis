# /done

Complete one or more issues — transitions from `in_review` to `done`, pushes, and monitors CI.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | No | Single issue number (e.g., `#42` or `42`) |
| `#issue #issue...` | No | Multiple issue numbers (e.g., `#42 #43 #44`) |
| `--all` | No | Complete all `in_review` issues on the current branch (with confirmation) |
| `--yes` | No | Auto-approve interactive prompts. With `--all`, runs unattended. `-y` is no longer accepted. |
| *(none)* | No | Query `in_review` issues for interactive selection |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/done #42
/done #42 #43 #44
/done --all
/done --all --yes
/done
```

## Key Behaviors

- Only handles the `in_review` → `done` transition; use `/work` first to get an issue to `in_review`.
- Runs a preamble script that validates issue state, verifies diffs, and moves the issue to done in one operation — stops with error details if validation fails.
- When completing an epic, automatically processes all `in_review` sub-issues first, then completes the epic; warns about sub-issues still `in_progress` or never started.
- **Checks GitHub's status first.** Before anything is moved or pushed, `/done` reads GitHub's public status page and prints any of the components it depends on (Git Operations, API Requests, Issues, Pull Requests) that are not fully operational, plus any active incidents with their latest update. If one of those components is degraded you are asked **Proceed** or **Stop**; *Stop* ends the run with nothing moved or pushed. Otherwise it continues without asking — including when the status page could not be reached, which the report notes is not the same as an all clear. The check is advisory and never blocks on its own.
- **Reports Done only when the issue actually closed.** Moving an issue to Done on the board does not close it — the project's auto-close workflow does, asynchronously and not always. After the move, `/done` reads the issue's GitHub state and reports `→ Done` only when it is closed. An issue still open after the first reads has its board Status cleared and set to Done again, once, to re-trigger the auto-close. If it still does not close, `/done` reports `Done on the board, but still <state> — NOT closed`, with a message naming the command to close it and saying whether the retry was made; when the message says the board Status may be empty, it also names the `gh pmu move` command to restore it. `/done` does not close the issue for you. A batch makes the same retry for every moved issue and lists every one that did not close in its closing summary (`Not closed: #N, #M`), even when the run otherwise succeeded. An epic is checked the same way after its own move: `Epic: Done` is reported only when the epic's state is closed.
- **A batch whose result cannot be read stops.** A large batched Done move can take longer than a single command is allowed to run, so it runs in the background and `/done` reads its result when it finishes. If no result comes back, `/done` stops and reports that the moves' outcome is unknown; check the board before re-running.
- For multiple issues (explicit list, `--all`, or batch selection), pushes only once after the last issue (batch push optimization).
- **Shows ride-alongs and gates every issue the push publishes before closing anything.** A push carries every unpushed commit on the branch, not only the ones for the issues you named, so `/done` completes every issue the push publishes or none of them. Before the first issue moves, it works out that set: the issues you named plus every issue with a `Refs #N` commit among the unpushed commits. It then checks each one, without changing anything. Each issue must be In review, have no unchecked acceptance criterion that a post-release gate does not account for, and have no open sub-issue outside In review and Done. It must also have no open `qa-required` issue filed under it, unless that issue's box is a post-release pointer. If any issue fails any check, `/done` lists every failure grouped by issue and stops: nothing is closed or pushed, and `--yes` does not override it.
  When every issue passes, `/done` lists the set (number, title, board status, commit count) and every commit with no `Refs #N`, by short SHA and subject. No check covers those commits, so they are pushed only if you proceed. It also lists anything still to confirm: diff-verification concerns and post-release checks to hand off to a QA issue. Then it asks once, for the whole set:
  - **Proceed** — confirm all of it, close every issue in the set and push the branch.
  - **Stop** — close nothing and push nothing.

  No subset is offered, because an issue left In review would still have its commits pushed. To keep an issue out, stop and deal with it first. With nothing else unpushed and nothing to confirm there is no prompt. Under `--yes` the set is reported and everything is pushed. A batch is checked once, before its first issue.
  Some issues in the set are listed but never checked or closed. The branch tracker is one: `/done` never completes it. A `proposal` or `prd` issue is another, because each closes through its own command. Their commits still ride in the push, and each keeps its status. A `prd` issue you name is excluded the same way, and `/done` points you to `/complete-prd #N`. An issue already closed or Done is listed as settled, since a fix commit can follow a close. If nothing is left to close, `/done` says so, and your answer still decides the push.
  The checks run in the background, because a large set can take longer than one command is allowed to run. If no result comes back, `/done` stops with nothing moved; run it again.
- **Warns about a failed `--nonstop` sweep before pushing.** If the last `/work --nonstop` end-of-run test sweep recorded on the branch tracker failed, `/done` prints a warning naming every failing test before any push — in the ride-along report and in the prompt, and under `--yes` too. The push is not blocked; you still decide. A passing sweep, or none recorded, adds nothing; if the verdict could not be checked, the reason is given in one line and never read as a pass.
- **Tests what it is about to push, locally, before closing anything.** `/done` runs your project's declared test suites over every file changed in the unpushed commits — narrowed by each suite's selector, as `/work` does — once for the whole batch, before the first issue moves. A failing test stops `/done`: nothing is closed or pushed, the failing tests are named, and `--yes` does not override it. No declared suite, declared suites none of which covers the changed files, or a selector that chose no test, is reported with the untested files and never counted as a pass. When the last `/work` end-of-run sweep recorded on the branch tracker passed, covers every issue in the set and ran over the same tree, a suite it ran unnarrowed with the identical command is not run again: `/done` names each such suite as skipped — trusted, not verified, because the recorded verdict is unsigned — and never reports it as tests passed. Every other suite still runs.
- **Syncs and re-tests before closing anything.** Before the first issue moves, `/done` fetches the upstream and, if another developer pushed meanwhile, rebases. If the branch head then differs from the one the tests ran on — a rebase, a commit from another session, a fix — the tests run again over the new range. A failure there stops `/done` with every issue still In review and nothing pushed; fix it and run `/done` again.
- **Pushes only the head it tested.** Immediately before the push, `/done` checks the branch head once more. Only a commit made while the issues were being moved can change it. In that case the tests run again, and a failure stops `/done` with nothing pushed: the issues are already Done and stay Done, and the commits remain local. Fix the failure, run the tests again until they pass, then push by hand.
- **Diverged before push.** If another developer pushed while the branch was being worked, `/done` rebases the local commits onto the upstream rather than merging, so each `Refs #N` commit stays intact. This uses the same rebase guard as `/sync-branch`. On a conflict the rebase is aborted and the conflicting paths are reported, and `/done` stops with the tree as it was and the commits still local. A conflict found before any issue moves leaves every issue In review. Resolve by hand, or run `/sync-branch`, then run `/done` again.
- After push, spawns background CI monitoring via `ci-watch.js` and reports results when they arrive (pass/fail/timeout per workflow). The timeout adapts to the project: it is one and a half times the longest job in recent completed CI runs, kept between 10 and 30 minutes, and 10 minutes when no run history can be read. A run still going at the deadline gets one extension, never past 30 minutes. A timeout report states how long it waited and whether that figure came from run history or the default.
- **Post-release criteria are handed off, not left open.** When every unchecked criterion is marked `→ GATE: release` (a check that can only run after the release deploys), `/done` moves nothing and asks: **Hand off** (recommended) files one standalone `qa-required` QA issue per criterion, rewrites each box as `- [x] <criterion> → GATE: release → QA: #N`, then completes the issue; **Already verified** checks the box and completes normally; **Leave In review** files and moves nothing. Close each QA issue with `/qa` once the post-release check holds. Under `--yes`, the hand-off is taken without asking. A hand-off requested while the issue's diff confirmation is still unanswered is refused with nothing filed or moved: answer the confirmation, then hand off. If the QA issues were filed but the issue's boxes could not be rewritten, `/done` says so and does not file them again on a re-run; check each handed-off box with its `→ QA: #N` pointer, then re-run without the hand-off.
- Posts a work summary comment on each closed issue listing changed files and the commit link.
- **Ends with a task audit.** Before clearing its task list, `/done` reports every step task it created that never ran as `Not executed: <step>`, so a skipped step is visible rather than silently pruned. A run that created no tasks says so.
- **Tells other sessions about the push.** It sends a push-started announcement, then one saying how CI resolved. These are routed like every other announcement: with `broadcast: false` and a live `/overwatch`, they go to the monitor alone. Otherwise they fall back to every peer, and the reason is named. Each announcement is recorded, so an `/overwatch` receipt can be matched to it.

## About `--yes`

`--yes` suppresses interactive prompts only. It does **not** bypass safety gates: acceptance-criteria verification, the force-move prohibition, and `gh pmu` errors all still halt the command exactly as they would without it.
