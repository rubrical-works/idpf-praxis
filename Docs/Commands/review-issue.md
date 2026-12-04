# /review-issue

Review one or more GitHub issues with type-specific criteria and tracked history.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes, unless `--status` | One or more issue numbers (e.g., `#42` or `42 43 44`). `owner/repo#N` or an issue URL naming this repository is accepted as that issue; one naming another repository is refused (see below) |
| `--status <status>` | No | Review every open issue in that board status (a status configured in `.gh-pmu.json`), exactly as if the issues had been typed. Typed numbers given beside it are deduplicated against the status members. An unconfigured status is rejected, naming the configured ones; an empty status reviews nothing and says so |
| `--agents N` | No | For a multi-issue run, at most N reviewers at once. Resolved as `--agents N`, then the project default in `framework-config.json`, then 3, and the source is reported. N must be a positive integer; `--agents 1` reviews one issue at a time. Ignored, and reported so, on a single issue |
| `--sequential` | No | Review a multi-issue selection one issue at a time, in typed order, instead of concurrently. Boolean — takes no value |
| `--with` | No | Comma-separated domain extensions (e.g., `--with security,performance`) or `--with all` |
| `--without` | No | Domain extensions to exclude, applied after `--with` (e.g., `--with all --without seo`) |
| `--mode` | No | Transient review mode override: `solo`, `team`, or `enterprise` |
| `--force` | No | Force re-review even if issue already has the `reviewed` label |
| `--prior-art` | No | Force the prior-art sweep whatever the project’s `reviewSweep` mode (except `off`), and whatever the issue type. Boolean — takes no value |
| `--accept` | No | In the resolve pass that follows a review with findings, apply each suggestion the shared classifier accepts without asking, and ask only about the held ones (always-ask criteria, runtime claims that could not be run, judgment holds), each with its reason. Has no effect when the resolve pass does not run, and the run report says so. Boolean — takes no value |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/review-issue #42
/review-issue #42 #43 #44
/review-issue #42 #43 #44 --sequential
/review-issue --status ready --agents 2
/review-issue #42 --with security,performance
/review-issue #42 --force --mode team
/review-issue #42 --with all --without seo
/review-issue #42 --accept
```

## Key Behaviors

- Two or more issues are reviewed concurrently by default when the Agent tool is available, and one at a time under `--sequential` or `--agents 1`. Without the Agent tool the run falls back to one at a time and says so once
- **An issue in another repository is refused.** Given `owner/repo#N` or an issue URL naming a different repository (for example a companion), the review stops before reading any board and names the repository that owns the issue; run `/review-issue` from a checkout of that repository
- Automatically redirects to `/review-proposal`, `/review-prd`, or `/review-test-plan` when the issue type is detected (e.g., proposal or PRD tracker); original flags are passed through
- Skips issues that already have the `reviewed` label unless `--force` is used; reports existing review count
- For bugs and enhancements, auto-generates a proposed solution or fix when that section is missing or contains a placeholder
- Subjective criteria are asked via interactive prompts in `team`/`enterprise` mode; skipped entirely in `solo` mode
- Applies the `security-finding` label automatically when `--with security` (or `--with all`) surfaces a warning or failure
- After review, posts a structured comment, updates the `**Reviews:** N` count on the issue, and swaps `reviewed`/`pending` labels
- **One resolve pass on findings.** When an interactive review ends `pending`, the review runs one `/resolve-review` pass inline, then a single re-review, and reports `Resolve pass: N resolved, M skipped — outcome <outcome>`. If findings still remain, it names `/resolve-review #N` for another cycle; if you decline every change, the body is left unchanged and no re-review runs. A review that ends `reviewed` runs no pass. Under `--accept`, that pass applies the classifier's accepted suggestions without prompting and asks only the held ones
- Available domain extensions: `security`, `accessibility`, `performance`, `chaos`, `contract`, `qa`, `seo`, `privacy`

## Files-to-Modify Is Always Written

For every bug, enhancement and story, the review derives a **Files to modify** list and writes it into the issue body — not just into the review output, which later scope checks cannot see.

This runs whether or not the Proposed Solution needed repair. Previously the list was produced only as a side effect of *fixing* a deficient Proposed Solution, which meant a carefully written issue never received one and was guaranteed to halt later during implementation.

Re-reviewing an unchanged issue produces no body diff: the section is replaced in place rather than appended.

Declaring the files an issue touches has a direct payoff — a declared path is exempt from the protected-path halt during implementation, so the issue can proceed without a scope override.

## Prior-Art Sweep

Whether the review sweeps for prior art is governed by the `reviewSweep` setting in `framework-config.json`. It has four modes:

| Mode | Behavior when the issue has no complete marker |
|------|-----------------------------------------------|
| `full` | Performs the sweep and writes the findings into the issue body |
| `recommend` *(default)* | Does not sweep. Surfaces an advisory naming the command you can run |
| `flag-only` | Does not sweep and shows no advisory |
| `off` | Does not sweep, and additionally refuses an explicit `--prior-art` |

**`recommend` is the default, and it does not sweep automatically.** An absent setting means `recommend`. Automatic sweeping is opt-in: you get an advisory pointing at the command rather than a silent no-op, and the criterion does not drag the review verdict down.

Under `flag-only` and `off` the criterion is reported as skipped rather than failed — reporting it as a failure would downgrade every review in a project that has deliberately opted out.

When a sweep does run, an incomplete marker is treated the same as an absent one and triggers a re-sweep. Prior work that duplicates the issue's scope is treated as blocking and lowers the review verdict.

Issues predating the feature are exempt: marker absence carries no meaning for an issue that could never have been swept.

If your project has no `reviewSweep` key yet, the first review writes one for you, so projects created before the setting existed converge without waiting to be reinstalled. A legacy `true`/`false` value keeps working and is not rewritten — `true` reads as `full`, `false` as `flag-only`.
