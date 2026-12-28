---
name: semgrep-sast
description: SAST scanning via Semgrep (OWASP, injection, regex issues) — free for private repos
extensionPoints:
  - post-pr-create
  - post-recommend
appliesTo:
  - prepare-release:post-pr-create
  - ci:post-recommend
  - merge-branch:post-pr-create
prerequisites:
  - GitHub Actions workflow that runs Semgrep (sample in the recipe)
  - gh CLI (GitHub CLI)
  - wait-for-ci.js (included with framework)
  - No account required for basic rulesets
---

### Semgrep SAST Scan

Check that a Semgrep workflow exists and that its run on the pull request head passed. Run this once the pull request into `main` is open, before it is merged.

**1. Find the workflows that run Semgrep.** First list the candidates, from the repository root:

```bash
if [ -d .github/workflows ]; then
  grep -rliE --include='*.yml' --include='*.yaml' "^([^#]|[^#[:space:]]#+|\"[^\"]*\"|'[^']*')*semgrep" .github/workflows
  echo "search status: $?"
else
  echo "search status: 1"
fi
```

The last line decides:

- `search status: 0` → the paths above it are the candidates: each mentions Semgrep, which does not show that it runs a scan.
- `search status: 1` → report `No Semgrep workflow found in .github/workflows/: this change is not scanned.`, show the sample below, and continue. Never report a scan as passed. Add the workflow only if the user asks.
- Any other status, or no status line → **STOP**: the search failed, so whether a workflow exists is unknown. Report the error.

The search reads this repository's workflow files only: a scan run by a reusable workflow, composite action, script or Makefile target is found only when the workflow that calls it mentions Semgrep. A project that scans through one that does not adds the calling workflow to the list.

**Then read each candidate** and decide whether it runs a scan. Read what it calls too: a reusable workflow, a composite action, a script or a Makefile target.

A step runs a scan when it runs `semgrep ci`, `semgrep scan` or `semgrep --config` on the repository's code, however the command is written: continued over lines, in a folded block, as `semgrep . --config`, or through `pipx run semgrep` or `docker run`. These run no scan:

- `semgrep --version` or `semgrep --help`: prints and exits.
- `semgrep --test`: checks rules against their test fixtures, not the repository's code.
- `semgrep --validate`: checks that the rule files are well formed.
- Installing Semgrep (`pip install semgrep`): no scan unless a command runs one.
- Checking out Semgrep's rules (`repository: semgrep/semgrep-rules`): fetches rules and scans nothing by itself.
- A name (a job, step, artifact or SARIF upload) or the Semgrep image alone: scans only when a step runs a scan command.

Decide each candidate:

- It has a scan command, or a `uses:` step whose action scans with Semgrep → it runs a scan.
- Every line that mentions Semgrep is one of those above, and nothing it calls scans → it runs no scan: name it and why, and leave it out.
- Anything else, such as a command held in a variable or a called file you cannot read → it cannot be decided → **STOP**: report `Cannot tell whether <file name> runs a Semgrep scan` with the line.

No candidate runs a scan → report `No Semgrep workflow found in .github/workflows/: this change is not scanned.` and continue as for `search status: 1`.

**A passed scan needs the trusted shape.** A green run alone does not show that the change was scanned. Judge each workflow that runs a scan by these properties, taken from the sample workflow below. A property you cannot establish is missing. Judge each file as the head commit holds it, not a later local edit. The properties are an allowlist: a workflow with anything else where a property limits it falls outside, whether or not that could hide a finding.

- **Trigger:** `on:` runs the workflow on the pull request head, through a `pull_request` trigger into `main` or a `push` trigger for this branch. It has no `pull_request_target` trigger, whose run checks out the base branch.
- **Workflow keys:** the workflow sets no top-level `env` or `defaults`.
- **Image:** a job written in this file runs in `semgrep/semgrep` pinned by a sha256 digest (`container:`, with or without a tag before the `@sha256:`). Any digest counts, not only the sample's. GitHub runs a job container only on a Linux runner, so no Windows shell runs the scan.
- **Rulesets:** that job's `env` holds `SEMGREP_RULES`, written out in the file, naming at least one ruleset.
- **Command:** one step of that job, the scan step, has as its `run` the command `semgrep scan --strict --error`, optionally with `--verbose`, and nothing else.
- **Steps before the scan:** one `actions/checkout` step and no other, with no `with:` input but `fetch-depth` or `persist-credentials`.
- **Job and step keys:** the job has no key but `runs-on`, `container`, `env`, `steps`, `name`, `permissions` and `timeout-minutes`, its `env` holds only `SEMGREP_RULES`, and its `container` only `image`. The checkout and scan steps have no key but `uses`, `run`, `name` and `timeout-minutes`, and `with` on the checkout. That rules out `if:`, `needs:`, `continue-on-error:`, `shell:` and `working-directory:`.

Steps after the scan step, such as the sample's `semgrep ci`, and the workflow's other jobs are not judged: the strict scan decides, and the report names that job's rulesets only.

In `/ci --recommend` no pull request is being merged: stop after step 1, and report each workflow that falls outside the trusted shape, naming the property and its line. Report no scan as passed.

**2. Read the pull request head:**

```bash
gh pr view --json headRefOid --jq .headRefOid
```

The command fails or prints nothing → **STOP**: the scan result cannot be checked.

**3. For each workflow from step 1 that runs a scan, wait on its run for that commit** (`<file name>` is the path without its directory). Settle the list first.

A listed workflow with a `workflow_call` trigger runs inside its caller: add each workflow that calls it. This command exits 1 when none does; any other failure → **STOP**.

```bash
grep -rlE --include='*.yml' --include='*.yaml' '^[^#]*uses: *[^ #]*\.github/workflows/<file name>' .github/workflows
```

Leave out, and name, a workflow that cannot run on this commit: one with no `pull_request` trigger into `main` and no `push` trigger for this branch. When none is left → **STOP**: the PR head was not scanned.

```bash
node .claude/scripts/shared/wait-for-ci.js --sha <head sha> --workflow "<file name>" --timeout 900
```

- **Exit 0, and the workflow has the trusted shape** → report `<file name>: Semgrep scan passed`, with the rulesets `SEMGREP_RULES` names and what was not scanned: files `.semgrepignore` lists, and files over `--max-target-bytes` (1,000,000 bytes). A repository with no `.semgrepignore` gets Semgrep's default one, which skips paths such as `tests/`, `test/`, `vendor/`, `node_modules/`, `build/`, `dist/` and `*.min.js`: name those. A committed `.semgrepignore`, even an empty one, replaces the default.
- **Exit 0, and the workflow falls outside the trusted shape** → do not report the scan as passed. **STOP**: for each property it lacks, report `<file name> is not a trusted scan: <property> (line <n>)`, giving the line that breaks it or, for something absent, the line of the job or `on:` that should carry it. Ask the user to read what was scanned and found in `gh run view <runId> --log` (`runId` is in the script's output), and continue only when the user confirms. Report it as `confirmed by the user, not verified`, never as a verified pass. To end the question, give the workflow the sample's `semgrep` job and `pull_request` trigger, remove any top-level `env` or `defaults` and any `pull_request_target` trigger, push, and run this check again.
- **Exit 3** (no run on the pull request head, or only a skipped one) → compare the workflow's `paths` or `paths-ignore` filter under `pull_request` with `gh pr diff --name-only`. The filter excludes every changed file → report `Semgrep did not run: its path filter excludes every changed file. Nothing was scanned.` and continue. Otherwise **STOP**: the PR head was not scanned.
- **Any other exit** → **STOP**: report the script's message and the run URL. Fix each finding, or suppress a reviewed false positive, push, and run this check again. A `--strict` scan also fails, with no finding, on a file it could not scan in full (`--verbose` names it in the log): fix the file, raise `--timeout` (which takes the scan step outside the trusted shape, so each release and merge asks), or list it in `.semgrepignore` with a comment saying why, which leaves it unscanned (a first `.semgrepignore` replaces Semgrep's default one).

**A confirmation is not recorded.** It holds for this head commit only, and the next release or merge asks again. A record tied to the workflow file would stay valid while what was confirmed changed: a script or action it calls, a platform policy, or the findings of a run.

Sample workflow. It has the trusted shape. It scans the repository with `--strict --error`, which fails on a finding and on a file Semgrep cannot parse, then runs `semgrep ci`. With no `.semgrepignore` in the repository, Semgrep's default one leaves `tests/`, `vendor/` and such unscanned; commit a `.semgrepignore`, even an empty one, to choose what is skipped. The full scan also fails on findings that were there before the pull request. Both run in the Semgrep image, pinned by digest so a re-pointed tag cannot change what runs:

```yaml
# .github/workflows/semgrep.yml
name: Semgrep

# No push trigger: a branch push starts no run. No path filter either, so
# every pull request into main has a run on its head commit.
on:
  pull_request:
    branches: [main]
  schedule:
    - cron: '0 6 * * 1'
  workflow_dispatch:

jobs:
  semgrep:
    runs-on: ubuntu-latest
    container:
      image: semgrep/semgrep:1.187.0@sha256:0c8dfa7aa1ca8c50233ec9110e8cd88d139dedd603d56507493f74c6f4b3e062
    env:
      SEMGREP_RULES: >-
        p/javascript
        p/nodejs
        p/owasp-top-ten
        p/security-audit
    steps:
      - uses: actions/checkout@v7 # nosemgrep: github-actions-mutable-action-tag -- first-party actions/* stay on major tags
      # semgrep ci exits 0 on a file it could not parse. This scan fails on
      # one, and --verbose names it. With no .semgrepignore, Semgrep's default
      # one skips tests/, vendor/ and such.
      - name: Scan the repository
        run: semgrep scan --strict --error --verbose
      - name: Run Semgrep
        run: semgrep ci
```

**Available rulesets:** `p/javascript`, `p/nodejs`, `p/typescript`, `p/python`, `p/golang`, `p/owasp-top-ten`, `p/security-audit`

**Suppressing a false positive:** put `nosemgrep: <rule-id> -- <reason>` in a comment on the flagged line (`//` in JavaScript, `#` in YAML or Python). Name the rule and say why: a bare `nosemgrep` silences every rule on that line and records no reason.

**New install beside other content.** (Setup note, not a step of the running command.) `/charter` skips an extension point that already has content, so it does not add this check where another recipe, such as `ci-gate-before-merge`, already fills `post-pr-create`. Add it by hand: copy the text of `.claude/recipes/security/semgrep-sast.md` below its frontmatter into `prepare-release:post-pr-create` and `merge-branch:post-pr-create` in `.claude/commands/`, after what is already there. A block without this text does not check the scan.

**Replacing an earlier install.** (Setup note, not a step of the running command.) This text is copied into your commands, so a hub update does not change a copy you already have, and `/charter` skips an extension point that already has content. To pick up this text, edit your files in `.claude/commands/` by hand:

1. Delete the earlier `### Semgrep SAST Scan` section from `prepare-release:pre-validation`, `prepare-release:checklist-before-tag`, `merge-branch:pre-gate` and `ci:post-recommend`. Keep anything else in those blocks.
2. Copy the text of `.claude/recipes/security/semgrep-sast.md` below its frontmatter into `prepare-release:post-pr-create`, `merge-branch:post-pr-create` and `ci:post-recommend`, after anything already there.
3. If `.github/workflows/semgrep.yml` came from an earlier sample, which ran on branch pushes or scanned only with `semgrep ci`, replace it with the sample above, keeping your own changes.