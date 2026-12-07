# /nonstop-config

Show or set the two limits `/work` works within before it halts:

- **Fix attempts** — `nonstopFixes.attempts` in `framework-config.json`: how many automatic fix attempts a `--nonstop` run makes per failure (a failing end-of-run sweep test, a scoped test after GREEN). An integer from 1 to 5; when it is absent, the limit is 2.
- **Review fix cycles** — the top-level `reviewCycles` in `framework-config.json`: how many fix cycles a review asks for, at Step 4g and at the Merge-Back Review Gate, before a `fail` halts the run and a still-flagged finding is filed or logged. An integer from 1 to 5; when it is absent, the limit is 2. It applies the same way in every `/work` mode: no flag, `--nonstop`, `--concurrent` or both. An older config that still sets the retired `nonstopFixes.reviewCycles` keeps working, with a warning naming it retired; the top-level `reviewCycles` wins when both are set, and any write by this command moves the old key out.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| *(none)* | | Report both limits in effect and where each came from. Writes nothing. |
| `--attempts N` | No | Set the fix-attempt limit to `N`, an integer from 1 to 5. `--attempts=N` also works. |
| `--review-cycles N` | No | Set the review fix-cycle limit to `N`, an integer from 1 to 5. `--review-cycles=N` also works. It can be given together with `--attempts N`; both are written in one validated write. |
| `--reset` | No | Remove both stored limits (and the retired `nonstopFixes.reviewCycles`, if still present), so the defaults (2 and 2) apply. |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/nonstop-config
/nonstop-config --attempts 3
/nonstop-config --review-cycles 2
/nonstop-config --attempts 3 --review-cycles 2
/nonstop-config --reset
/nonstop-config --help
```

## Key Behaviors

- **A bare run only reads.** It reports each limit and its source: `project-config` when `framework-config.json` sets a valid value, `default` otherwise. A stored value that is not an integer from 1 to 5 is reported with a warning and treated as the default, exactly as `/work` treats it.
- **Invalid values are refused.** `--attempts 0`, `--review-cycles 6`, `--attempts 2.5` or `--review-cycles two` is rejected with a message naming the valid range, and `framework-config.json` is left unchanged. A flag with no value, `--reset` together with `--attempts` or `--review-cycles`, or an unknown flag is refused the same way, writing nothing.
- **Writes are validated.** A valid value is written through the framework's schema-validating config helper; every other setting in `framework-config.json` is left as it was.
- **Commit offer after a change.** When a run changed `framework-config.json`, the command offers to commit that file alone (`git commit -- framework-config.json`). Accepting commits only that file, so changes other sessions made are never swept in. Declining commits nothing and names the file left uncommitted. If git does not track the file yet, the offered commit adds it first. If git ignores it, or the project is not a git repository, no commit is offered and the command says why. A commit that fails is reported with git's own error, and nothing else is committed.
- **No change, no question.** A bare run, a refused value, a value equal to the one stored, or `--reset` when nothing is stored reports no change and asks nothing.
- **`--help` opens this page** through the framework's command-help helper and does nothing else, whatever other arguments are given.
- **When a new limit applies.** The fix-attempt limit applies to the next `/work --nonstop` run; a run already in progress keeps the limit it read when it started. The review fix-cycle limit is read at each review decision.

## Requirements

- `framework-config.json` in the project root. The command never creates it.
