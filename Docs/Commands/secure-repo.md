# /secure-repo

Audits the security settings of one GitHub repository you administer, then offers to fix each finding that one API call can fix. Every check ends as `pass`, `finding`, `unverifiable` (with the reason) or `not-applicable`, so you learn what is weak, what is fine and what could not be seen. No setting changes unless you answer **Apply** to an offer. Each run writes a findings document into your project, unless you pass `--no-save`.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| *(none)* | — | Analyze the repository in `.gh-pmu.json` `repositories[0]` |
| `<owner/name>` | No | Analyze that repository |
| `--report-only` | No | Change no setting and offer no remedy; the findings document is still written |
| `--no-save` | No | Write no findings document or envelope and keep no run record; the run is still compared with the saved one, and `--threats` still writes the threat-checks file |
| `--threats` | No | Before the audit, search named sources for newly discovered threats, at most once in 24 hours |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/secure-repo
/secure-repo octocat/Hello-World
/secure-repo --report-only
/secure-repo octocat/Hello-World --no-save
/secure-repo --threats
```

## Key Behaviors

- **The audit is read-only.** It sends GET requests only. A setting changes only when you apply an offered remedy; with `--report-only` no remedy is offered and no setting changes.
- **Admin permission is required.** A target on which your account holds less than admin is refused, and the message names the permission you do hold. Many of the settings the audit reads are visible to administrators only, so a run without admin could not be complete.
- **A run that cannot be complete is refused before any check.** `gh` missing, `gh` unauthenticated, an argument that is not `<owner/name>`, and a repository that is not found or not visible each stop the run with the cause and the fix. Nothing is written and no check runs.
- **A setting that cannot be read is never reported as fine.** A refused read, a missing token scope, a plan without the feature, a list that could not be read to its last page and a reached API rate limit all give `unverifiable` with the reason.
- **Checks that do not apply say so.** Organization checks on a user-owned repository, and workflow-file checks on a repository with no workflow files, are `not-applicable`.
- **Each run is compared with the last one.** The report opens with `Since <prior date>: N new, M resolved, K persisting`, or `First review of this target`. The comparison reads the envelope the previous run saved beside its findings document, a `.json` file of the same name.
- **The report comes first.** After the comparison, it lists the findings by severity with each one's remediation, then the count per status, then every `unverifiable` check with its reason. Secrets, deploy keys and webhooks appear by name or id only.
- **Each remedy is offered on its own.** After the report, every finding with an automated remediation is asked about in a separate question, most severe first, showing the current value, the new value and the API call. A finding that lists several offending items (collaborators, deploy keys, webhooks, invitations) is asked about once per item. The answers are **Apply**, **Skip** and **Skip all remaining**; no answer applies more than one remedy, and a question says so when its call removes something.
- **A remedy is one call, never retried.** On **Apply** the command reads the check again, makes that finding's one registered call, reads the setting once more and reports `fixed` or `failed` with the API error. A failed remedy is not run again, and the remaining offers continue. A check that is no longer a finding when you apply is refused and nothing is changed.
- **Manual findings are listed, never offered.** A finding only a person can fix appears in the report with its steps.
- **The offers close with counts** of findings fixed, skipped, failed and manual. A finding offered once per item counts once for each item.
- **Each run writes a findings document.** After the last offer, the command writes `Construction/Security-Reviews/YYYY-MM-DD-<owner>-<repo>.md` in the project you run it in, never in the target repository, and reports its path. The owner and repository are written in lowercase in the file name. It holds the target, the date, your account permission, the count per status, each finding with its remediation and outcome (`fixed`, `skipped`, `failed`, `manual` or `not offered`), each `unverifiable` check with its reason and the ids of the checks that passed. Like the report, it names secrets, deploy keys and webhooks by name or id only. A second run for the same target on the same day replaces the file, whatever case you type the target in. The command neither stages nor commits it.
- **A public project repository is asked about first.** Committing the document to a public repository would publish open findings. Before it writes, the command reads the repository `gh` resolves for the directory you run it in and every push address of `git remote -v`. If one of them is public, the command says which and asks before it writes. It also asks when a visibility cannot be read, which includes a remote that is not a github.com repository address. If you decline, no document is written. When every one is private or internal, or the project has no repository, you are not asked.
- **A run record holds the results until the document is written.** It is `.tmp-secure-repo-<id>.json` in the project directory, and it is removed when the document is written or declined. An interrupted run leaves it behind, and you can delete it. With `--no-save` there is no record and no document.
- **The checks live in one registry.** `.claude/metadata/secure-repo-checks.json` holds every check, its finding condition and its remediation. The command and this page restate none of them.

## Threat checks of your own (`--threats`)

With `--threats`, the command first searches a fixed list of named sources for threats published since each source was last read. It searches at most once in 24 hours and needs a session with a web tool; without one it says so, searches nothing and runs the audit.

Each threat found is offered to you in its own question, with **Add**, **Skip** and **Skip all remaining**. Nothing is added without **Add**. There are two kinds:

- **A check** reads one repository setting and is evaluated by every later audit, beside the shipped checks.
- **An advisory** describes a threat no setting can show. It is listed in the report and the findings document with what to look at, and has no status.

When a source returns only part of a long list, the command asks whether to keep that source's date, so the next search reads it again, or to count it as read.

Accepted threats are kept in `Construction/Security-Reviews/threat-checks.json`, which the command neither stages nor commits. When a shipped check later covers the same source, the audit stops evaluating yours and asks whether to **Remove** or **Keep** it.

## When a workflow check reports `unverifiable`

Three checks judge what your workflows check out or run: `workflow-pull-request-target-checkout`, `workflow-run-checkout` and `workflow-script-injection`. Each one reports a workflow `unverifiable` when it did not judge it: the workflow is not one the check recognizes as safe or as unsafe, or it could not be read. `unverifiable` is not `pass`, and it is not a finding either: the workflow may be safe or unsafe, and finding out is left to you. The recognized shapes are listed in `.claude/metadata/secure-repo-workflow-shapes.json`.

Each check has one status for the whole repository. With no finding, one workflow not judged makes the check `unverifiable`, and its reason lists each such workflow. With a finding, the report lists the workflows not judged under it, on `not judged` lines. Under `Workflow files` the report counts, for each of the three checks, the workflow files recognized as safe and those not judged.

**A `run:` step under `pull_request_target`.** In this version `workflow-pull-request-target-checkout` does not judge what a `run:` script does, so a `pull_request_target` workflow with any `run:` step is reported `unverifiable`, whatever the script does, unless a step of the workflow matches a recognized-unsafe shape, which makes it a finding. A build or test step is enough. `workflow-script-injection` judges the same workflow by the expressions in its scripts, so it can report `pass` for it.

### Checking a result by hand

Each workflow a check did not judge is given with its file, one reason, and the place the reason applies to:

- `ci.yml (job "build", step "test")` is a step, named by its job and by its `id`, else its `name`, else its position in the job, counted from 1.
- `ci.yml (job "build")` is a whole job.
- `ci.yml` alone is the whole file.

1. Open `.github/workflows/<file>` on the default branch and go to the job and step named.
2. Find the reason in the table and answer its question. There, checkout is `workflow-pull-request-target-checkout`, follow-up is `workflow-run-checkout` and injection is `workflow-script-injection`.

| Check | The reason says | What to find out |
|-------|-----------------|------------------|
| checkout | `is not a recognized-safe step` | Does the step check out or apply the pull request head, so that code from the pull request runs? In a `run:` script, look for commands that fetch or apply it, such as `git fetch`, `gh pr checkout` or a download of its diff. For an action, read whether it fetches or runs pull request code, on its own or from an input. |
| checkout | `calls the reusable workflow`, `which is not followed` | Open the called workflow and ask the same of each of its steps. |
| checkout | `has no step list to recognize`, or a trigger `and no job` | Read the job, or the file: does anything there check out the pull request head? |
| follow-up | `is not a recognized-safe step` | Does the step run code from the triggering run? Look for a checkout of its head, for a download of its artifacts (`actions/download-artifact`, another download action, `gh run download` or an API call), and for whatever then runs or reads what was downloaded. |
| follow-up | `calls the reusable workflow`, `which is not followed` | Open the called workflow and ask the same of each of its steps. |
| follow-up | `has no step list to recognize`, or a trigger `and no job` | Read the job, or the file: does anything there fetch code or files from the triggering run? |
| injection | `is not a recognized-safe context` | For each `${{ }}` in the script (a `run:` script, or the `script` input of `actions/github-script`), can someone without write access choose the value? Follow an output, `env`, `inputs` or `matrix` value back to where it is set. |
| injection | `GITHUB_EVENT_PATH` | Does the script treat what it reads from the event file only as data, never as a command? |
| injection | `hands an untrusted value to an action` | Does the action run that input as code? |
| injection | `calls the reusable workflow`, ``with an untrusted value in `with:` `` | Does the called workflow write that input into a script, or run it? |
| either | `could not be read`, or `could not be evaluated` | Read the whole file, and fix what the message names. |

3. A reason can end by naming a route the reader does not follow. That is one more place to look.
4. The result names one place only, for each workflow and check. Check the other steps and jobs the same way before you call the workflow safe.

An answer that shows a problem is fixed as that check's finding would be: change the trigger to `pull_request` or remove the checkout of the head, stop running what the triggering run produced, or pass the value through `env:` and read it as a quoted shell variable. A reason that names no workflow file, because the workflow listing or the shapes file could not be used, means no workflow was judged: check every workflow file.

## Workflows triggered by `workflow_run`

A workflow triggered by `workflow_run` starts after another workflow and runs with the repository's own token and secrets, even when that other workflow ran for an outsider's pull request. `workflow-run-checkout` judges each such workflow. A workflow without the `workflow_run` trigger passes, a repository with no workflow files is `not-applicable`, and a workflow file that cannot be read is `unverifiable`, since it cannot be shown to lack the trigger.

- **`finding`** — an `actions/checkout` step sets `ref` or `repository` to an expression that names `github.event.workflow_run.head_sha`, `head_branch` or `head_repository`.
- **`pass`** — every `actions/checkout` step sets no `ref` and no `repository`, and no step downloads an artifact. To know the second, every step has to be one the check recognizes: that checkout, `actions/labeler`, `actions/first-interaction` or `actions/add-to-project`, none with a `with` value that holds an `env` expression, and none of the last three with one that names the triggering head.
- **`unverifiable`** — any other workflow. One that downloads an artifact of the triggering run is one of these, because whether the artifact is run cannot be read from the YAML. So is one with any `run:` step, whatever the script does, because a script can download an artifact.

The recognized shapes are in the same file as those of the other two checks.

## Limits

The checks that read workflow files judge them as text. `workflow-pull-request-target-checkout` and `workflow-script-injection` follow no step or job output, and open no reusable workflow, local action or third-party action. A `pull_request_target` workflow that depends on one is reported `unverifiable` by the checkout check, unless a step makes it a finding. `workflow-script-injection` reports it `unverifiable` when a script takes an output through `${{ }}`, or `with:` hands an untrusted value to an action or a called workflow. What an action or a called workflow does is not read: one that is handed no such value does not stop a `pass` on that check, even when it is handed an output. Neither does a script that runs a value it reads from an environment variable or a command, such as `eval "$TITLE"`. The checkout check judges only workflows triggered by `pull_request_target`, and passes every other workflow it can read. `workflow-run-checkout` likewise judges only workflows triggered by `workflow_run`, and judges their steps: a job `container` or `services` image that names the triggering head does not stop a `pass`.

A remedy reads the setting and then makes its call, and GitHub offers no way to make the call conditional on what was read. A change someone else makes between the two is not seen: where the remedy protects an unprotected default branch, protection added in that moment would be replaced.

The question about a public repository knows the remotes the project has at that moment. A remote added later, or a push to an address that is no remote, is not seen. An SSH host alias in a remote address is not recognized as github.com, so such a remote is always asked about.

The file name joins the owner and the repository name with a hyphen, so two targets such as `a-b/c` and `a/b-c` share it. The second one of the day is not written over the first: the command says whose review the file holds, and writes the document once you have moved that file elsewhere.

## See Also

- `/ci` — manages the GitHub Actions workflows the workflow-file checks read
