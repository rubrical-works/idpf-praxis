# /sweep

Consolidates the design decisions, tech debt, code reviews and test plans that pile up under `Construction/`. Each artifact is judged against the current state of your repository, recorded as an entry in a period file and moved to an archive, so you can see at a glance what is still live. On request, outstanding tech debt and review findings are filed as issues after your approval. No other `Construction/` directory is ever swept.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `--design-decisions` | One category flag or `--all` | Sweep `Construction/Design-Decisions/` |
| `--tech-debt` | One category flag or `--all` | Sweep `Construction/Tech-Debt/` |
| `--code-reviews` | One category flag or `--all` | Sweep `Construction/Code-Reviews/` |
| `--test-plans` | One category flag or `--all` | Sweep `Construction/Test-Plans/` |
| `--all` | No | Sweep all four categories; not combined with a category flag |
| `--count N\|all` | No | Budget per category: a positive integer, or `all` for no limit; 10 when not given. With `--create-issues`, also how many rows the filing preview shows |
| `--dry-run` | No | Preview the run: nothing is moved, written or filed |
| `--create-issues` | No | File outstanding items as issues, after your approval; with `--tech-debt` or `--code-reviews` alone |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/sweep --all --dry-run
/sweep --tech-debt
/sweep --tech-debt --code-reviews --count 5
/sweep --design-decisions --count all
/sweep --code-reviews --create-issues
```

Start with `--dry-run`: a run without it moves the files it sweeps.

## What a run does

Sources are the `.md` files directly in a category directory, `README.md` and dotfiles aside. A source that is untracked, ignored or has uncommitted changes is left where it is and reported, so commit it and run `/sweep` again. For each category, the run:

1. Judges each unswept source against the code, specs and records it speaks of. What the source says about itself is not the answer.
2. Writes an entry for it to a period file, then moves the source to `Swept/Archive/`. A source is swept once.
3. Judges live entries from earlier runs again, the longest-unjudged first. A terminal entry is never judged again.
4. Reports what it did, and how many sources and live entries are left for later runs.

The budget (`--count`) covers each category separately: unswept sources take it first, and what is left goes to live entries.

| Category | Live | Terminal |
|----------|------|----------|
| Design decisions | `In-Force` | `Superseded` (names the later decision), `Retired` |
| Tech debt, code reviews, test plans | `Active` | `Resolved`, `OBE` (overtaken by events) |

- **Code reviews are swept finding by finding.** Each finding of a report or work-review log gets its own entry and disposition. A finding the report records as filed keeps that issue number, and is never proposed for filing again.
- **Test plans are looked up, not judged by reading.** A release plan follows your release tags; a feature plan follows the state of the issues it references. A plan with no usable reference is judged, with the reason recorded. When the tags or `gh` cannot be read, the plan stays where it is and is reported.

## Where the results go

Everything a sweep writes is under `Swept/` in the category's directory:

```
Construction/<Category>/
├── <sources not yet swept>
└── Swept/
    ├── 2026-Q4.md            # period files: the entries, by the date of their source
    ├── Active.md             # one listing per disposition, rebuilt on every write
    ├── Resolved.md
    ├── OBE.md
    ├── INDEX.md              # entries that name a tracking issue, or were declined
    └── Archive/              # the swept sources, unchanged
```

Design decisions have `In-Force.md`, `Superseded.md` and `Retired.md` listings instead. The listings and `INDEX.md` are rebuilt from the period files, so edits to them are lost. Do not edit a period file's `## Source Manifest` or move files in or out of `Swept/Archive/`: each category checks the two against each other before it sweeps.

The command stages and commits nothing. Review its changes and commit them yourself.

## Filing issues (`--create-issues`)

`--create-issues` takes one category, `--tech-debt` or `--code-reviews`. It runs the sweep, then:

1. Shows one preview of the `Active` entries that no issue tracks and none was declined for, each with a proposed type, priority and title. You can change a type or a title, or drop a row, and you set any type shown as `(choose)`.
2. Waits for your approval. Without it, nothing is filed.
3. Checks the approved rows against your open bugs and enhancements and asks about each likely duplicate.
4. Files the rest, and stamps each entry with its issue number. A dropped row is stamped as declined and not proposed again.

Filing needs the GitHub workflow (`enableGitHubWorkflow` in `framework-config.json`); without it you get the preview only. The filing queue is `.sweep-manifest.json` at the project root, which a later run reads so that an interrupted run files nothing twice. With `--dry-run`, the preview covers entries already swept, and nothing is filed or stamped.

## When a category stops

A problem stops the category it is in, is reported with the file it concerns, and leaves the other categories to run. The command repairs none of these for you:

- The `## Source Manifest` rows and `Swept/Archive/` disagree.
- A period file can no longer be parsed.
- A source has the same name as a file already in `Swept/Archive/`.
- A source has no date in its name and no commit that added it.
- A `.tmp-lock` file in `Swept/` is left from an interrupted run. Delete it when no other `/sweep` is running.

## Settings

| Setting | Effect |
|---------|--------|
| `sweep.period` in `framework-config.json` | `month` or `quarter` period files; `quarter` when absent. Changing it leaves existing period files as they are |
| `sweep.suggest` in `framework-config.json` | `false` turns off the `Sweep:` row at session start |

Session startup shows a `Sweep:` row when a category holds enough unswept sources (10, or 50 for code reviews) or a source is more than 90 days old. It only suggests; it never runs a sweep.
