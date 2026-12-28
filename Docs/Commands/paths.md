# /paths

Perform turn-based collaborative scenario path discovery on a proposal or enhancement issue.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#issue` | Yes | Issue number — proposal or enhancement (e.g., `#42` or `42`) |
| `--quick` | No | Run only the first 3 categories (Nominal, Alternative, Exception) |
| `--dry-run` | No | Generate all candidates as a non-interactive summary; no file changes |
| `--auto` | No | Generate paths for every active category with no per-category prompts, score each one, and confirm the whole list once. Combines with `--quick`, `--categories` and `--dry-run` |
| `--categories IDs` | No | Comma-separated category IDs for selective re-run (e.g., `nominal,edge`) |
| `--from-code [path]` | No | Delegate to `code-path-discovery` skill for code-based discovery |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/paths #42
/paths #42 --quick
/paths #42 --dry-run
/paths #42 --categories nominal,exception
/paths #42 --auto
/paths #42 --auto --dry-run
```

## Key Behaviors

- Works through up to 6 scenario categories (Nominal, Alternative, Exception, Edge Cases, Corner Cases, Negative Test Scenarios) one at a time, presenting AI-generated candidates per category for the user to confirm via multi-select — at most 3 per prompt plus "Skip this category", in further rounds of 3 when more remain (existing paths on a re-run count toward those slots)
- **Automatic pass** (`--auto`): generates every path the content supports for each active category in one pass, with no per-category prompts, and scores each path from 1 to 5 on feasibility, complexity and value (the scale and dimension meanings are in `.claude/metadata/paths-config.json`). A score the issue content cannot justify is written as `unscored` rather than guessed. You confirm once: write all, drop paths by number (nothing is dropped unless you name it), or discard. Written paths carry their scores (for example `F:4 C:2 V:5`), the footer and the issue's Path Analysis marker say `Automatic pass`, and the scores are stripped before any path becomes an acceptance criterion. Each category heading is followed by that category's description as one italic line, in both the proposal file and the issue comment; it is not a path, so it never becomes an acceptance criterion or counts toward the path total, and a re-run writes it once rather than adding a second line. With `--dry-run`, the scored list is printed and nothing is written
- Loads associated screen specs from `Mockups/{Name}/Specs/` to generate more precise candidates (boundary values, required field violations, dependency chains). The scan leaves out deprecated sets (marked with `Mockups/{Name}/.deprecated`, or inside `Mockups/Deprecated/`); a spec the proposal or issue names under `## Screen Specs` is loaded even from a deprecated set
- Supports resuming a partial analysis if interrupted — detects `(Partial)` marker in the document
- Results are appended or updated in the proposal file under `## Path Analysis`; if no proposal file exists, posts as an issue comment
- On an enhancement, confirmed paths also become acceptance criteria on the issue. A path is skipped as a duplicate when most of its significant words (about 60%, compared as whole words) appear in one existing AC. The report lists every skipped path with the AC it matched, not just a count, so a wrong match can be contested:
  ```
  Added 12 acceptance criteria from 23 paths (2 duplicates skipped)
    Path 4 "<path>" matches: <existing AC>
    Path 9 "<path>" matches: <existing AC>
  ```
- **STOP** after reporting — does not proceed without user instruction
