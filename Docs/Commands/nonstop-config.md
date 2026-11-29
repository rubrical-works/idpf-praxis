# /nonstop-config

Show or set how many automatic fix attempts `/work --nonstop` makes per failure before it halts.

The value is `nonstopFixes.attempts` in `framework-config.json`: an integer from 1 to 5. When it is absent, the limit is 2.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| *(none)* | | Report the limit in effect and where it came from. Writes nothing. |
| `--attempts N` | No | Set the limit to `N`, an integer from 1 to 5. `--attempts=N` also works. |
| `--reset` | No | Remove the stored limit, so the default (2) applies. |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/nonstop-config
/nonstop-config --attempts 3
/nonstop-config --reset
/nonstop-config --help
```

## Key Behaviors

- **A bare run only reads.** It reports the limit and its source: `project-config` when `framework-config.json` sets a valid value, `default` otherwise. A stored value that is not an integer from 1 to 5 is reported with a warning and treated as the default, exactly as `/work --nonstop` treats it.
- **Invalid values are refused.** `--attempts 0`, `--attempts 6`, `--attempts 2.5` or `--attempts two` is rejected with a message naming the valid range, and `framework-config.json` is left unchanged. `--attempts` with no value, `--attempts` together with `--reset`, or an unknown flag is refused the same way, writing nothing.
- **Writes are validated.** A valid value is written through the framework's schema-validating config helper; every other setting in `framework-config.json` is left as it was.
- **Commit offer after a change.** When a run changed `framework-config.json`, the command offers to commit that file alone (`git commit -- framework-config.json`). Accepting commits only that file, so changes other sessions made are never swept in. Declining commits nothing and names the file left uncommitted. If git does not track the file yet, the offered commit adds it first. If git ignores it, or the project is not a git repository, no commit is offered and the command says why. A commit that fails is reported with git's own error, and nothing else is committed.
- **No change, no question.** A bare run, a refused value, `--attempts N` equal to the stored value, or `--reset` when nothing is stored reports no change and asks nothing.
- **`--help` opens this page** through the framework's command-help helper and does nothing else, whatever other arguments are given.
- The new limit applies to the next `/work --nonstop` run. A run already in progress keeps the limit it read when it started.

## Requirements

- `framework-config.json` in the project root. The command never creates it.
