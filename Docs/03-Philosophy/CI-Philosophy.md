# IDPF CI Philosophy

**Date:** 2026-11-26
**Status:** Draft — nothing here is settled; every position below is open to change
**Topic:** What continuous integration is for in an IDPF project, when it runs, how the framework's commands wait on it, and what `/ci` should recommend to downstream projects

---

## Why This Document Exists

IDPF has no stated position on CI. It has a large amount of CI *behavior*: five workflows in this repository, a `/ci` command with 21 features, and CI waits wired into `/done`, `/work --wait`, `/prepare-release` and `/prepare-beta`. What it lacks is the reasoning that ties those together.

The cost of that gap shows on the project board. 156 issues mention CI in their title: 20 open and 136 closed. Most of the closed ones fall into two families: about 44 against the `/ci` workflow-editing helpers and about 30 against the CI wait and watch scripts (`wait-for-ci.js`, `ci-watch.js`). In the five weeks before this draft, the question *"when does a push start CI?"* was answered differently about five times:

| Issue | Date | Decision |
|---|---|---|
| #3317 | 2026-10-24 | Skip the Windows test job on branch pushes |
| #3364 | 2026-10-26 | Keep push runs and deduplicate push/PR runs; narrowing push triggers was **considered and rejected** |
| #3424 | 2026-10-27 | `/ci --recommend` reports the CI cost of each push and adds `trigger-scope` |
| #3676 | 2026-11-15 | No test run on a push to `main`; dispatch only when the merge commit's tree was never tested |
| #3776 | 2026-11-20 | Add `pr-guard` jobs to the workflows |
| #3970 | 2026-11-25 | No CI on any branch push; `pr-guard` removed |

Each of these was reasonable on its own evidence. Taken together, #3970 reverses what #3364 rejected a month earlier, and there was no written principle to weigh either against. This document is meant to become that principle: first as a list of open questions, then as decisions.

Its scope is deliberately both **this repository** and **every downstream project** installed through Praxis Hub Manager. The charter already claims that ground: *"CI workflow tooling and CI-run economy for consuming projects (`/ci` recommendations; CI events triggered by the release and done workflows)."*

---

## Where Things Stand Today

### In this repository (as of #3970 and #3973)

Code is tested on the developer's machine before it is pushed, and CI runs at the pull request into `main`.

| Moment | What runs | What it blocks |
|---|---|---|
| Each acceptance criterion (`/work` Step 3) | The project's suites, scoped to the files the criterion changed | That criterion's commit |
| Before In review (`/work` Step 4f) | Every declared suite over the issue's changed files | The `in_review` move |
| Before a push (`/done` Step 0, `/prepare-release` Step 3.2) | `pre-push-tests.js` over the unpushed commits | The push |
| Pull request into `main` | `test.yml` (lint, full Jest with coverage as a matrix of shards whose merged coverage is checked against `jest.config.js` thresholds (#4367), the `node --test` set, Windows worktree tests), Semgrep, Gitleaks | The merge |
| After the merge | `test.yml` dispatched on `main`, only when the PR never tested that exact tree (`/prepare-release` Step 4.4a) | The tag |
| Weekly | Semgrep and Gitleaks on the default branch | Nothing |

The record of this policy is spread across workflow comments (`test.yml`, `gitleaks.yml`, `semgrep.yml`), `Project/Test-Strategy.md` § When Tests Run, about eight decision records in `Construction/Design-Decisions/`, and rule 04's *Audit Gate Asymmetry* section.

### The local test layers: `/work` and `/done`

The policy above moves testing off CI and onto two commands. Both read the project's declared suites from `framework-config.json` (`testing.suites[]`, else `verificationCommands`, else `testCommand`, resolved once by `test-runner.js` `resolveSuites()`), so they ship to every downstream project unchanged. What they run is what the project declares; the framework names no runner.

**`/work` — tests while the code is being written**

| Step | What runs | Blocks | Notes |
|---|---|---|---|
| 1a (`--wait` only) | `wait-for-ci.js` on the current branch, keyed to its head commit, before any work | Starting work, on fail or timeout | Only a run on the head commit decides the gate; a finished run on an older commit never does. Exit 3 (no runs) continues — which, with no branch-push CI, is now the usual result |
| 2a | Loads the TDD checklist and resolves the verification mode once | — | `automated-tests` (default) or `host-process` |
| 3 (each acceptance criterion) | RED → GREEN → REFACTOR, then `test-runner.js scoped --files <changed files>`: each suite narrowed by its own selector (`scopedSelect`, else `sweepSelect`) | That criterion's commit; the next criterion waits for it | A suite whose selector picks nothing ran nothing and is reported, never counted as a pass. `/charter --ac-scope paired` sets the built-in `paired` selector on supporting unit suites (Jest, Vitest, `node --test`, pytest): only the tests paired with the changed source files, plus any changed test file. The sweep never reads it |
| 4 | Acceptance criteria checked against file state | The `in_review` move | A criterion that restates "the test command passes" is checked from the Step 4f result, never run a second time |
| 4f | The full sweep: every declared suite, narrowed by `sweepSelect` where declared, else whole. For a Jest suite the framework ships a selector, offered by `/charter`, that picks the tests Jest's import graph relates to the changed files and falls back to the full run when it cannot decide | The `in_review` move; a failure needs a fix commit and a re-sweep | Every command runs even after one fails, each reported separately. `manual-only` and `sweep: false` suites are listed as not run. **No suite declared → the gap is reported and the issue moves to In review unverified.** An unreadable config blocks |
| 4g | An independent review of the issue's diff against its acceptance criteria. For an issue worked by an agent, the merge-back review gate has already done it, and this step reviews only commits that review did not cover | The `in_review` move, on a `fail` after its fix cycles (the `/nonstop-config --review-cycles` limit, default 2, in every mode) | Verification, not testing — but the only check that reads the change rather than running it |

A run of two or more issues — an epic, a branch tracker or a selection — changes the cadence. One sweep runs after the last member instead of one per member; `parallel` suites run in each member's worktree and `exclusive` suites once on the tracker, and each member passes a merge-back review gate. Each batch's post-merge pass runs no suite unless the batch changed that suite's declaration or a runner configuration its commands name; the end-of-run sweep tests the merged tree instead (#4315).

**Host-process projects** (`verificationMode: "host-process"`: Unity, Unreal, Godot, firmware, plugins inside a host they do not own) cannot run their code outside a live process. RED is the expected behavior described in writing; GREEN is a verification in the live runtime, with the channel named and its output quoted. Such a project has no automated suite for either local runs or CI to execute.

**`/done` — tests before code is shared**

| Step | What runs | Blocks | Notes |
|---|---|---|---|
| 0 | The last `/work` end-of-run sweep verdict on the branch tracker | Nothing | A failed sweep is printed before the push; the user still decides |
| 0 | The set gate (`done-preamble.js --check`, #4295): every gate for every issue the push publishes — the named issues plus every issue with a `Refs #N` commit in the range — read-only | The push and every Done move, when any gate fails for any issue; `--yes` does not override | All or nothing: every failure is reported grouped by issue. One *Proceed*/*Stop* decision follows; no subset of the set is offered |
| 0 | `pre-push-tests.js`: every declared suite over every file in the unpushed range (`@{u}..HEAD`, or the merge-base with the default branch), selected as Step 4f selects. Once per push, after the *Proceed*/*Stop* decision, before the first Done move | The push and every Done move, on `fail` or `stop`; `--yes` does not override | `untested` (no suite declared, or no declared suite swept these files — the unswept suites are named) and `partial` (a swept suite's selector chose no test, even when it was the only one, #3980) are reported with the untested files, never counted as a pass, and do not block — the release pull request is then those files' first test. A passing `/work` end-of-run sweep is reused (#4316): when it covers every issue in the set and was taken over the tree being pushed, a suite it ran unnarrowed with the identical command is not run again. Such a suite is reported as skipped, trusted and not verified (the verdict is an unsigned tracker comment), never as passed; verdict `reused` when no suite ran at all |
| 0 | The sync (Step 2.2–2.3, #4295): a fetch, and a rebase when the branch has diverged; if HEAD then differs from the tested head, the pre-push test runs again over the new range | The push and every Done move, on `fail` or `stop` | Runs before Step 1, so a failure leaves every issue In review with nothing pushed |
| 2.3 | The fetch again, and a rebase if a push landed since Step 0 | — | Changes the tree after Step 0 tested it |
| 2.4 | Before `git push`, a head check: if HEAD moved since Step 0's last run (a commit during Step 1's moves, or a rebase at 2.3), the pre-push test runs again over the new range | The push — but not the Done moves, which Step 1 has already made | A `fail` or `stop` here leaves every issue Done with its commits unpushed; recovery is by hand (#3984). The push publishes only the head that was tested |
| 3 | A background CI watch, only when a push-triggered workflow exists and not every pushed file is in `paths-ignore` | Nothing — the result arrives later | In this repository it now always reports "CI skipped (no push-triggered workflows)" |

The pre-push run exists to cover what `/work`'s sweep never saw: review fixes, ride-along commits from other issues, a peer session's commits, and a rebased tree.

**What these layers do not cover**

- **Only the developer's operating system.** Every local layer runs where the developer works — Windows, for this repository. A Linux- or macOS-only failure surfaces at the pull request, or not at all for macOS.
- **No declared suite means no gate.** `/work` reports the gap and proceeds; `/done` reports `untested` and pushes. In a project with no suites and no pull-request CI, nothing tests the code.
- **Selection can narrow to nothing.** Both commands report an empty selection rather than passing it, but neither blocks on it.
- **The same tree can still be tested twice.** Since #4316 the pre-push run reuses a passing `/work` end-of-run sweep over the same tree, for suites that sweep ran unnarrowed with the identical command. Only the end-of-run sweep of a run of two or more issues records a verdict on the tracker, so after the Step 4f sweep of an issue worked alone, or for a suite the sweep narrowed by selection, the pre-push run still repeats the work over the same files.

### What downstream projects get

- **`/ci --add` scaffolds `on: push`.** When no workflow exists, `ci-add.js` writes a minimal workflow that runs on every push to every branch — the trigger this repository removed.
- **`/ci --recommend` has no target.** It offers 21 features and prints a `Gives up:` line for each change, but nothing states what a project's CI is supposed to achieve, so a recommendation cannot be judged against a goal.
- **No feature turns branch-push CI off.** `push-pr-dedup` keeps push runs and cancels the duplicate; #3974 proposes the missing option.
- **`/done` watches CI after every push.** In this repository it now always reports *"CI skipped (no push-triggered workflows)"*. Downstream, the same command behaves differently depending on a project's triggers, and nothing records whether that is intended.
- **`/work --wait` waits for branch CI** that, under this repository's policy, never runs.
- **Workflow YAML changes command behavior.** `ci-watch.js` reads `test.yml`'s `paths-ignore` list at runtime, so editing that list changes when `/done` waits.
- **The `ci-cd-pipeline-design` skill's concurrency example** keys on `github.ref` with `cancel-in-progress: true` — the pattern `test.yml`'s comments explain this repository deliberately does not use.

---

## How IDPF Compares With Industry Practice

Compared on 2026-11-26 against Martin Fowler's *Continuous Integration* (rewritten 2023), DORA's capability research, GitHub's secure-use reference for Actions, and OpenSSF Scorecard. Sources are listed at the end.

**In one line:** IDPF is strong on local testing and scanning, but it integrates once per release rather than continuously, its pull-request run is slower than the usual budget, and several workflow security settings fall short.

### The CI practice itself

| Practice | Industry position | IDPF today | Verdict |
|---|---|---|---|
| Integrate to the mainline often | Everyone pushes to the mainline at least daily (Fowler); trunk-based development or short-lived branches (DORA, Thoughtworks) | Work collects on a release branch and reaches `main` once per release | **Diverges.** By Fowler's definition this is feature-branch development with a CI server, not continuous integration |
| Every push to the mainline is built | A build runs on every mainline commit | No push run on `main`; a run is dispatched only when the PR never tested the merge commit's tree (#3676) | Partly. Defensible: a merge commit whose tree matches the PR head adds no information |
| Self-testing build | A high level of automated tests | Tests per acceptance criterion, a full sweep before In review, a pre-push run, then the PR run | **Strong.** Testing before every push matches Fowler's advice to run a private build before committing, and goes further than most teams |
| Keep the build fast | The XP guideline of about a 10-minute commit build (Fowler) | PR `Tests` runs took 13–15 min in the last ten runs, and up to about 22 min on earlier releases (#3969); the local sweep is about 2¼ min (#3149) | **Over budget in CI**, fine locally |
| Fix broken builds immediately | Fix fast or revert to the last green build | A failure stops `/work`, `/done`, and a release before its merge | **Aligned** |
| Test in a production-like environment | CI mirrors where the code runs | Local runs on Windows; CI on Linux plus a Windows worktree job; macOS untested by decision | Partly. A Linux-only failure surfaces at the pull request (#3149) |

The central question this raises is whether IDPF wants **continuous integration** or a **release-gated integration model backed by strong local testing**. Today it is the second. That is a legitimate choice, but this document should name it rather than call it continuous integration in Fowler's sense.

### Workflow security

| Practice | IDPF today | Verdict |
|---|---|---|
| Pin actions to a full commit SHA (GitHub; Scorecard *Pinned-Dependencies*) | Third-party actions (Gitleaks, Semgrep) are SHA-pinned with a version comment; first-party ones (`actions/checkout@v7`, `actions/setup-node@v7`, `actions/github-script@v9`) use version tags | Partial |
| Keep pinned actions updated | Dependabot covers both `npm` and `github-actions` | **Aligned** |
| Least-privilege `GITHUB_TOKEN` (GitHub; Scorecard *Token-Permissions*, high risk) | `test.yml` and `semgrep.yml` declare no `permissions:` block. GitHub documents that a workflow with no block gets broad read-write access; whether this repository's default token setting narrows it is *unverified* | **Gap** |
| Branch protection and required checks (Scorecard *Branch-Protection*, high risk) | Unavailable: the GitHub API answers HTTP 403, "Upgrade to GitHub Pro or make this repository public" | **Gap with an external cause.** No GitHub setting stops a merge with failing checks; `/prepare-release` and rule 02 enforce the gate by process alone |
| Static analysis (Scorecard *SAST*) | Semgrep on every pull request and weekly | **Aligned** |
| Secret scanning | Gitleaks on every pull request and weekly | **Aligned**, though #3970 names a local pre-commit hook as the control before a push, and none was found |
| Dependency audit | Dev: an audit with a cooldown; dist: plain `npm audit` | **Aligned**; the difference is recorded |
| Job timeouts | No `timeout-minutes` in any workflow, so a hung job runs to GitHub's default limit | Gap; common hardening advice in third-party guides |

### What `/ci` gives downstream projects

`/ci` covers many practices — caching, concurrency, Dependabot, CodeQL, the dependency audit, `paths-ignore` — and misses the security ones:

- `/ci --validate` flags token permissions only when they are `write-all`. It does not report a missing `permissions:` block, an action pinned to a tag, or a missing timeout.
- No feature adds SHA pinning, least-privilege permissions, job timeouts, or guidance on required status checks.
- The scaffold `/ci --add` writes runs on every push: classic CI, but not IDPF's own model.

*Not checked:* this repository's default token permission setting; Fowler's exact 2023 wording on pull requests (seen only in search excerpts); the full text of DORA's CI and trunk-based development pages.

---

## Cost

Full test runs on GitHub-hosted runners are expensive when they are frequent. For this repository the frequency problem is largely solved; the risk that remains is the opposite one — running too few tests in CI.

### Where the cost comes from

| Driver | Evidence |
|---|---|
| **How often runs start** | 408 runs in 30 days before #3970, about 74% of them from branch pushes; every `/done` push started three workflows |
| **How long a run lasts** | PR `Tests` took 13–15 min, against about 2¼ min for the local sweep (#3149). Coverage alone added about 40% locally (62 s → 88 s). By the release PR of run 48133958625 the Jest-with-coverage step alone took 19 of the job's 21 minutes, which #4367 split into shards |
| **Runner type** | Windows and macOS minutes are billed at a multiple of Linux minutes on private repositories (GitHub's published pricing; not re-checked for this draft). #3317 removed the Windows job from branch pushes for that reason, and #3149's matrix must stay narrow for the same one |
| **Duplicate runs** | The push/pull-request double run (#2571), the release suite running twice (#3971) and the re-run on `main` (#3972) each paid for a result already known |

### Levers, roughly by value

1. **Choose when the expensive tier runs.** The largest lever, and the one IDPF already uses: the full run happens only at the pull request into `main`, which here means a handful of release PRs a month.
2. **Tier the tests.** A fast gate — lint and unit tests on Linux, under about 10 minutes — with slower stages run less often. Fowler calls this a deployment pipeline: a fast commit build followed by secondary builds. Integration, end-to-end, the platform matrix and coverage run at the release PR, nightly on `main`, or on request (`workflow_dispatch`, or a PR label such as `run-e2e`).
3. **Schedule a safety net.** A nightly or weekly full run on the default branch catches what selective or skipped runs missed, at a fixed cost rather than a cost per push. Semgrep and Gitleaks already run weekly.
4. **Select tests in CI too.** This repository's push runs selected tests (`select-tests.js`) and dropped selection with them. When selection fell back to the full suite, those runs took over half the push minutes (#3970), so a selector must be trusted before it saves anything.
5. **Do not pay twice for one result.** Cancel superseded runs, skip when the tree is unchanged (#3676), and leave coverage out of gate runs if only the release needs it.
6. **Mostly not worth it here.** Self-hosted runners move the cost to your own machine and are risky on public repositories. Sharding shortens the wait but not the billed minutes, since each extra job repeats setup; #4367 adopted it anyway for the one run that gates every merge, once no other change could shorten that run, merging the shards' coverage in a final job so the threshold still applies to the whole suite. Merge queues pay off for teams with many concurrent PRs, not for a solo flow that merges at release.

### A candidate position

- **Local runs are the integration test for logic.** CI covers only what local runs cannot: other operating systems, a clean install, scanning.
- **The pull-request gate has a budget,** for example under 10 minutes on Linux without coverage. Coverage and the platform matrix (#3149) move to a release-only or nightly tier, selected by a test marker rather than the full suite on every OS.
- **Cost is measured per merged change, not per run,** next to the defects that reached or passed the pull request. Without both numbers the policy keeps swinging, as it did five times in five weeks.
- **Downstream projects choose a named cost profile** in `/ci --recommend` — for example *push CI*, *PR gate*, *PR gate + nightly full* — each with its `Gives up:` line. `/ci` already prints a per-push cost report (#3424), so the numbers for that choice exist.

**The risk to watch.** With branch-push runs gone, CI in this repository runs a few times a month. A Linux- or macOS-only defect can sit on a release branch for weeks before the release PR finds it. A cheap scheduled run on the active release branch, or an opt-in fast Linux gate on push, would close that window at little cost.

---

## Collaboration Modes

The policy swings in *Why This Document Exists* were each right for a solo developer and would each be wrong for a team. That suggests CI policy depends on how a project collaborates, not on one rule for everyone. What decides the mode is not team size but **who integrates, and whose test runs others can trust**.

### Solo: deferring CI is reasonable

With one developer, the local machine is the only place integration happens. CI's classic job — merging many people's changes and proving the result works — has nothing to do. What is left for CI is the signal a laptop cannot give: other operating systems, a clean install, scanning. Running that once per release, as this repository now does, is a reasonable trade.

### Team and enterprise: CI is the authority

- **A local run is invisible to everyone else.** A reviewer cannot see that someone's `/work` sweep passed. CI becomes the neutral referee: one record everyone accepts, attached to the pull request.
- **Integration risk grows with team size and branch lifetime.** Several people on long-lived branches is the merge pain trunk-based development exists to avoid, so integrating often and keeping the default branch green matter far more.
- **A pull request per issue changes the run count, not the trigger.** `test.yml` already runs on every push to an open pull request. Solo, the only pull request is the release PR, so runs are rare. On a team each issue has its own pull request, and the same configuration runs many times; cost then has to come from tiering (see *Cost*), not from deferral.
- **The gate must be enforced, not trusted.** Teams need branch protection with required checks, and often a merge queue. On a private repository that needs a paid GitHub plan; this repository's API call for it returned HTTP 403.
- **Security becomes mandatory:** least-privilege tokens, SHA-pinned actions, care with pull requests from forks, secrets handling.
- **Enterprise adds evidence.** Compliance audits such as SOC 2 ask for a record that tests ran before a change shipped. CI logs are that record; local runs are not.

### The mode is a spectrum

A solo maintainer of a **public** repository that accepts outside contributions is in team mode for CI: a contributor's local run cannot be trusted, and public repositories get standard GitHub-hosted runners free, which removes the cost argument.

### IDPF already has the switch

`framework-config.json` carries `reviewMode`, and `.claude/metadata/review-mode-criteria.json` defines three modes: **Solo Developer** (single developer working alone), **Team** (2–10 developers collaborating) and **Enterprise** (large teams with formal processes). This repository is `solo`. A CI mode could follow the same three steps:

| | Solo | Team | Enterprise |
|---|---|---|---|
| Authoritative test | Local runs (`/work`, `/done` pre-push) | CI on the pull request; local runs give early feedback | CI, with retained logs as evidence |
| Pull-request shape | One per release | One per issue or short-lived branch | Same, plus required reviews |
| When CI runs | At the release PR, plus a scheduled safety net | Every pull-request push: a fast gate, slower tiers | Same, plus a merge queue |
| Gate enforcement | Process (`/prepare-release`, rule 02) | Branch protection and required checks | Same, plus audit retention |
| `/done` | Pushes; does not wait for CI | Opens or updates the pull request; Done when CI passes and it merges? | Same |
| Security baseline | Recommended | Required | Required and audited |

`/done` already anticipates part of team mode: its sync guard (#2635) exists for "when two developers share this branch".

This framing would let the document answer question 43 without choosing one model for everyone: **release-gated integration in solo mode, continuous integration in team and enterprise mode.** It is a candidate, not a decision.

---

## Candidate Principles

These are positions the current evidence points toward. None is adopted. Each names what it gives up, in the same spirit as `/ci --recommend`'s `Gives up:` line.

1. **CI adds signal the local run cannot.** Its value is other operating systems, a clean install, a neutral machine and supply-chain scanning — not a second run of the suite the developer already ran. *Gives up:* a check that catches a developer who skipped the local run.
2. **One gate per change.** A change is tested once by CI, at the point it is about to become shared (the pull request into the default branch). *Gives up:* early feedback on the CI platform while a branch is in progress.
3. **The local run is a real gate, not a courtesy.** If CI does not run on push, the pre-push check carries that weight and must be as reliable as CI. *Gives up:* simplicity — the framework owns a test runner, selectors and their failure modes.
4. **A verdict is never inferred from absence.** No run, a skipped job, a cancelled run or a failed lookup is reported as what it is, never as a pass. *Gives up:* some waits that end with a human checking.
5. **Cost is a design input.** Runner minutes, Windows and macOS multipliers, and release wait time are measured and stated when a trigger changes. *Gives up:* nothing directly; it adds measurement work.
6. **Downstream projects choose, the framework explains.** `/ci` never changes a project's CI without a confirmed choice and a stated trade-off. *Gives up:* a uniform CI shape across IDPF projects.
7. **This repository is the reference, not the rule.** Where this repository differs from what downstream projects get, the difference is written down with its reason, as the audit gate asymmetry already is. *Gives up:* the assumption that dogfooding proves a default.

---

## Open Questions

Every question below is open. Related issues are listed where they exist; an issue listed here is evidence, not an answer.

### A. Purpose — what is CI for?

1. **What is CI's job in an IDPF project?** Platform coverage, the merge gate, supply-chain scanning, a second run of the local suite — which of these, and in what priority?
2. **Is the local test run the primary gate?** If yes, what happens when a project declares no suites, or a selector chooses no test (`untested`, `partial` from `pre-push-tests.js`)? Today the pull request becomes those files' first test.
3. **Which platforms must CI cover?** Linux only, Linux and Windows, or all three? `test.yml` records "macOS is UNTESTED by decision (no Mac access, 2026-10-18)". (#3149, #3151, #3150, #3148)
4. **Should CI ever run the same suite the local sweep runs, on the same OS?** `/ci --recommend` already labels jobs as "duplicating" or "adding signal"; should duplication be a finding, or acceptable?
5. **How should end-to-end and `manual-only` suites be covered?** A suite that runs neither in `/work` nor in CI runs nowhere. (#3027)

### B. Triggers — when does CI run?

6. **Should a push to a working branch start CI?** This repository says no (#3970). Should downstream projects default to the same? (#3974)
7. **Should a push or merge to the default branch start CI?** This repository dispatches only when the merged tree was never tested (#3676, #3972). Is that the default, or a refinement for projects with long suites?
8. **Is the pull request into the default branch the only merge gate?** What about solo projects that push straight to `main`, or projects without branch protection? Rule 02 requires pull requests for this repository; does that requirement extend downstream?
9. **When do security scanners run?** On every pull request, weekly, on push, or only when their inputs change (`trigger-scope`)? A push scan of secrets reports a secret already on GitHub; is a local pre-commit hook the real control, and who installs it downstream?
10. **Which changes skip CI (`paths-ignore`)?** This repository no longer ignores `**/*.md` because spec markdown is what contract tests read (#2959). Is that a general rule for projects whose markdown is executable?
11. **What should the concurrency group key on?** Per commit, per pull request, or per branch — and should a new head cancel a superseded one? (#3800; #3971, now closed, removed one cause by pushing the release prep commit before the PR opens, so the PR's first run is already on the release head)
12. **Are tag, release and deploy workflows in scope of this philosophy?** `deploy-on-tag` and four hosting-provider deploy features exist in `/ci` with no stated position on how they relate to the test gate.
13. **Should every workflow be runnable on demand (`workflow_dispatch`)?** This repository keeps it as the escape hatch for branch-push CI.

### C. Waiting and verdicts — how do commands consume CI?

14. **Which commands should wait on CI at all?** Today: `/done` (background watch), `/work --wait`, `/prepare-release` (pull request, merge commit, tag) and `/prepare-beta`. Under a pull-request-gate model, do `/done` and `/work --wait` still have a job?
15. **What is a CI verdict?** One run, or every required workflow on the commit? How are skipped jobs, cancelled superseded runs and checks that are not Actions runs counted? (#3969, #3079; history in #3020, #3046, #3242. #3972, now closed, settles one case: a pull-request run's job skipped because its `if:` limits it to push events is ignored, and any other skipped job still means wait)
16. **How long should a wait last?** A fixed cap stopped a healthy release when `Tests` took 15m42s. Should waits size themselves from history, as `/done`'s `--timeout auto` does? (#3969, #3321)
17. **What happens to a stalled or flaky wait?** A job stuck in the queue, or a transient `gh` error, currently ends the wait or reads as failure. (#3916, #3403)
18. **What does "no run found" mean?** Expected (the project runs CI on pull requests only) or a failure (a gate examined nothing)? `/prepare-release` already answers differently at Step 4.4a and Step 4.7.
19. **Should waits block or run in the background?** `/done` watches in the background and reports later; `/prepare-release` blocks. Is that split deliberate?

### D. Downstream defaults — what does `/ci` give a project?

20. **Is there one recommended CI model, or several named profiles?** For example *local-first with a pull-request gate*, *CI on every push*, and *no hosted CI*. Should a project declare its profile in `framework-config.json` so commands read it instead of inferring it from YAML?
21. **What should `/ci --add` scaffold when no workflow exists?** Today it writes `on: push`.
22. **Should `/ci --recommend` steer toward the chosen profile?** And does every change stay opt-in with confirmation, as it is today?
23. **How do framework scripts reach a CI runner?** `/ci` copies a script into `.github/scripts/` at add time (decision record 2026-10-13), so the copy drifts from the framework. Who reports that drift, and when?
24. **Should Praxis Hub Manager or the project templates ship a starter workflow?** *Unverified:* whether `idpf-phm-project-templates` ships any workflow today was not checked.
25. **How does the framework behave in a project with no GitHub Actions, or none at all?** Every CI wait needs a defined "no CI" path.
26. **Is CI cost a first-class goal downstream?** If so, how is it measured — runs per release, minutes per merged issue — and does `/ci` report it beyond the per-push report #3424 added?

### E. This repository versus downstream

27. **Where may this repository differ from what downstream projects get?** The audit gate asymmetry is the one written example. Which other differences are intended?
28. **Should this repository's workflows be produced by `/ci` itself?** Dogfooding would surface the scaffold and recommendation gaps above directly.
29. **How much of this repository's CI history is general?** `pr-guard`, the push/PR double-run and the release-head waits came from this repository's release flow. Which lessons belong in the downstream defaults?

### F. Where the policy lives and how it changes

30. **Which document is authoritative?** This one, `Project/Test-Strategy.md`, the workflow comments or the decision records — and which wins when they disagree?
31. **Should this become a deployed reference?** `Docs/` is an explainer; a policy that commands follow may belong in `Reference/` (minimized and shipped), or in an auto-loaded rule.
32. **What does it take to change the policy?** A decision record? A measured run count? Which tests pin it today (for example `tests/ci/workflow-triggers.test.js`)?
33. **Who owns the CI parts of `/done` and `/prepare-release`?** Their CI steps are written inside the commands; should they read a shared CI contract instead?

### G. Local testing in `/work` and `/done`

34. **Should a project with no declared suite be allowed through?** `/work` Step 4f proceeds "unverified" and `/done` pushes `untested`. Under a no-push-CI model, should either block, or should `/charter` refuse to leave the suite list empty?
35. **Should an empty selection block?** A selector that picks no test is reported as "not a pass" in both commands, yet both continue.
36. **Should `/done` repeat `/work`'s sweep?** When the tree is unchanged since Step 4f, the pre-push run tests the same files again. Should it skip on a recorded sweep of the same head, as `/prepare-release` Step 4.4a skips a PR-tested tree? (#4316, now closed, answers it for a run of two or more issues: a passing end-of-run sweep over the pushed tree is reused, per suite, for suites it ran unnarrowed with the identical command. The sweep of an issue worked alone records no verdict and is still repeated.)
37. **Should the pre-push test run where it does?** It runs in Step 0, before Step 1 moves the issues to Done. A rebase in Step 2.3 then forces a second run at the head check, and if that run fails, the issues are already Done with their commits unpushed (#3984 made the wording and recovery explicit; it kept the order). Should the whole run move after the rebase, or the Done moves after the push?
38. **Should a failed `/work` end-of-run sweep block the push?** Today `/done` only prints it.
39. **Is `/work --wait` still needed?** It waits for branch CI that no longer runs in this repository.
40. **What is CI for in a host-process project?** With no automated suite, CI can at most build, lint and scan. Should `/ci --recommend` treat those projects differently?
41. **Should local runs cover more than the developer's OS?** For example, an opt-in WSL or container leg, so a Linux-only failure surfaces before the pull request.
42. **Who maintains the local test machinery?** `pre-push-tests.js`, the selectors and `test-runner.js` now carry the weight CI used to. Soon after it landed (#3973), five bugs were filed against the pre-push runner alone (#3979, #3980, #3983, #3984, #3985): failure lines dropped from the report, empty selections misnamed, selector timeouts bounded at the suite limit, and the step order above. All five had fixes committed by 2026-11-26 and are now closed. Does the framework accept owning a test runner, or should it hand that back to CI?

### H. Industry alignment

43. **Is IDPF's model continuous integration at all?** Should IDPF adopt trunk-based development or short-lived branches that reach the default branch daily, or state plainly that it integrates at release and argue why local testing makes up for it? *Collaboration Modes* offers a candidate answer: both, by mode.
44. **Is there a time budget for the pull-request run?** For example Fowler's 10 minutes, with a fast gating stage and slower checks split off.
45. **Should a security baseline ship with `/ci`?** SHA-pinned actions, least-privilege `permissions:` and job timeouts as `/ci --add` defaults, `/ci --validate` findings, or both — and should OpenSSF Scorecard be the measure?
46. **What happens when GitHub cannot enforce the gate?** Private repositories on free plans cannot require status checks. Should the framework say that the merge gate is then enforced by process only, and should `/charter` or `/ci` report it?
47. **Should this repository meet the baseline it recommends?** `test.yml` and `semgrep.yml` declare no token permissions and the first-party actions are pinned to tags.

### I. Cost

48. **What is the cost metric?** CI minutes per merged change, per release, or per month — and which defect measure sits beside it, so a cut in runs is not mistaken for a gain when defects escape later?
49. **What runs in the fast gate and what runs in slower tiers?** Which suites, which operating systems, and is coverage needed at every pull request or only at release?
50. **Should there be a scheduled full run, and on which branch?** Nightly or weekly; on the default branch, the active release branch, or both?
51. **Should expensive tiers be triggered on request?** A `workflow_dispatch` input or a PR label such as `run-e2e` — and who decides to pull it?
52. **Should CI select tests again?** Selection was removed with push runs; is it worth reviving for the pull-request gate, given how often it fell back to the full suite?
53. **Should downstream projects pick a named cost profile?** If so, which profiles, which is the default, and is the profile recorded in `framework-config.json` so commands such as `/done` know whether to wait for CI?
54. **How is a late-surfacing defect bounded?** With CI only at the release PR, what keeps a platform-only failure from sitting on a release branch for weeks?

### J. Collaboration modes

55. **Should CI policy vary by collaboration mode at all,** or should one model serve every project with tiers doing the rest?
56. **Does the CI mode reuse `reviewMode`, or is it a separate setting?** The two can diverge: a solo maintainer of a public repository with outside contributors is solo for reviews and team for CI.
57. **In team mode, what does Done mean for `/done`?** "Pushed", as today, or "merged with CI green"? That changes the Done contract, not only CI.
58. **Should `/ci --recommend` pick its profile from the mode?** That would answer questions 20 and 53.
59. **What is the minimum gate when branch protection is not available?** A private repository on a free plan cannot require status checks.
60. **Does team mode change the branch model?** One pull request per issue or short-lived branch, against today's release branch with one pull request per release — and what happens to `/assign-branch`, branch trackers and `/prepare-release` then?
61. **How does a project move between modes?** When a solo project gains a second developer or goes public, which commands notice, and what do they recommend?

---

## Known Inconsistencies (fixable independent of the answers above)

- `CommandsSrc/ci.md` Step 2 tells users to run `/install-skill ci-cd-pipeline-design`. No such command exists, and the CI scripts ship as shared scripts, not with that skill.
- `CommandsSrc/ci.md` states the feature count ("21 in `ci-features.json`"), a stored number that goes stale.
- The `ci-cd-pipeline-design` skill's concurrency example conflicts with the reasoning in `test.yml`.

Resolved since the first draft (both issues now closed):
- `CommandsSrc/done.md` Step 2's *Why rebase, not merge* note named Step 3's CI monitor as the rebased tree's test; it now names the head check's pre-push re-run (#3984).
- `wait-for-ci.js --pr-tested` read a push-only job skipped on a pull-request run as missing evidence, so every release re-ran `Tests` on `main`; it now ignores that case (#3972).

---

## Related Issues

Board status as of 2026-11-26. All are open; "In review" means the work is done and awaiting closure.

| Group | Backlog | In review | Other |
|---|---|---|---|
| Trigger policy | #3974, #3800 | #3970, #3971 | |
| Platform coverage | #3149, #3151, #3027 | | |
| CI waits and verdicts | #3969, #3916, #3403, #3079 | #3972 | |
| Pre-push test run | | #3979, #3980, #3983, #3984, #3985 | |
| `/ci` helper quality | #3871, #3898, #3894, #3433 | | |
| Release QA | | | #3813 (QA required) |

## Sources

- `.github/workflows/test.yml`, `gitleaks.yml`, `semgrep.yml`, `deploy-dist.yml`
- `Project/Test-Strategy.md` § When Tests Run
- `CommandsSrc/ci.md`, `CommandsSrc/done.md`, `CommandsSrc/prepare-release.md`, `CommandsSrc/work.md`
- `.claude/rules/08-work-execution.md` (Steps 1a, 2a, 3, 4, 4f, 4g)
- `.claude/metadata/ci-features.json`; `.claude/scripts/shared/ci-add.js`
- `Construction/Design-Decisions/`: 2026-08-05 dev-dist audit gate asymmetry, 2026-08-05 dist CI run enumeration policy, 2026-08-09 CI push/PR double-fire concurrency, 2026-10-13 `/ci` features copy scripts into the project, 2026-10-28 post-merge CI skip on PR-tested tree, 2026-11-15 no push test run on main, 2026-11-20 PR guard skips release push runs, 2026-11-20 release coverage single run
- `.claude/skills/ci-cd-pipeline-design/SKILL.md`
- The project board's CI issues, counted by title on 2026-11-26

External sources for the industry comparison:

- [Martin Fowler — Continuous Integration](https://martinfowler.com/articles/continuousIntegration.html)
- [Martin Fowler — Continuous Integration (original version)](https://martinfowler.com/articles/originalContinuousIntegration.html)
- [continuousdelivery.com — Continuous Integration](https://continuousdelivery.com/foundations/continuous-integration/)
- [Thoughtworks — Five ways to go wrong with continuous integration](https://www.thoughtworks.com/en-ca/insights/blog/continuous-delivery/five-ways-go-wrong-with-continuous-integration)
- [Google Cloud — DORA capabilities: process](https://docs.cloud.google.com/architecture/devops/process)
- [GitHub Docs — Secure use reference](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitHub Well-Architected — Securing GitHub Actions workflows](https://wellarchitected.github.com/library/application-security/recommendations/actions-security/)
- [GitHub Changelog — Actions policy supports blocking and SHA pinning (2025-08-15)](https://github.blog/changelog/2025-08-15-github-actions-policy-now-supports-blocking-and-sha-pinning-actions/)
- [OpenSSF Scorecard](https://scorecard.dev/) and its [checks documentation](https://github.com/ossf/scorecard/blob/main/docs/checks.md)

---

**End of IDPF CI Philosophy**
