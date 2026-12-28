# /mockups

Create or modify text-based or interactive UI screen mockups, driven by the screen catalog and the design token set.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `#NN` | No | Issue number (bug, enhancement, proposal, or PRD) to pre-populate context |
| `--from-image <path>` | No | Use a reference image (png/jpeg/webp) as the visual baseline for mockup generation. Bypasses the source-selection question. With no design system yet, the design tokens are also bootstrapped from this image. |
| `--no-design-system` | No | Opt a single run out of the design system, for a throwaway mockup: no design system is created or read, and the mockup uses built-in fallback styling. The report says `Tokens: skipped (--no-design-system)` and the screen-catalog entry records `designTokens: "skipped"`. |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/mockups
/mockups #42
/mockups --from-image ./design/home.png
/mockups --no-design-system
```

## Key Behaviors

- Fully interactive — uses `AskUserQuestion` to guide through: action (create/modify/browse), mockup set, output type (interactive HTML, ASCII, or both ASCII + HTML), and content source (specs, source code, manual, issue, or catalog).
- **Deprecated mark**: a mockup set that is superseded or overtaken by events is marked by an empty regular file `Mockups/{Name}/.deprecated`. Its content is never read. A directory or link of that name, or one whose existence cannot be determined, leaves the set current. A set inside `Mockups/Deprecated/` is deprecated with or without it, and `Mockups/Deprecated/` itself, in any letter case, is not a set. Praxis Hub Manager reads and writes the same mark, and when two writers make opposite changes the last write wins.
- **Marking and unmarking**: choose "View/browse existing mockup sets". Every set is listed, deprecated ones labeled `Deprecated`, and from there a current set can be marked or a marked set unmarked. Only the mark file is written. A set inside `Mockups/Deprecated/` cannot be unmarked: move it out of that folder to make it current.
- **A deprecated set is not offered as current**: it is left out of the mockup set list (both when creating and when modifying), its `Specs/` are not scanned for matching screen specs, its screens are not offered from the screen catalog, and they are not offered for regeneration onto a newly created design system. A new set cannot be named `Deprecated` or take the name of a marked set, in any letter case.
- **Catalog-driven input**: offers `Mockups/screen-catalog.json` as a content source so mockup generation stays aligned with the registered screen set.
- **Image input** (`--from-image`): multimodal extraction uses the reference image as the visual baseline.
- **Always works from a design system**: mockups are styled from `Design-System/idpf-design.tokens.json`, and nothing is generated from built-in defaults while it is missing — unless `--no-design-system` is passed. Each mockup records `tokenDependencies` (the design-token keys it actually consumes) so `/design-system --diff` can propagate changes downstream. The closing report has a `Tokens:` line saying whether tokens were applied or skipped.
- **Missing design system is created inline**: when no token file exists, `/mockups` runs the `/design-system --init` walkthrough in the same run before any mockup is generated. With `--from-image`, it instead extracts token candidates from the image and asks you to accept all, reject all or select some; only accepted candidates are written, and if none is accepted it falls back to the walkthrough.
- **Pending mockups after an inline creation**: once a design system has just been created, existing mockups whose catalog entry is `designTokens: pending` are listed and you choose **Yes** (regenerate all), **No** (regenerate none; they stay pending) or **Select**. Regeneration changes only their styling, moving it to the new tokens.
- **Broken token file stops the run**: when `Design-System/idpf-design.tokens.json` does not parse or fails DTCG validation, nothing is written, the errors are reported, and you are pointed at `/design-system` to repair it.
- **Token CSS custom properties**: token values are emitted as CSS custom properties named `--color-*`, `--font-*`, `--spacing-*` and `--gradient-*`. Any character in a token path outside letters, digits, `_` and `-` becomes `-` — a dotted name is not valid CSS — so `semantic.background` is referenced as `var(--color-semantic-background)` and `fontSize.xs` as `var(--spacing-fontSize-xs)`. If two token paths map to the same name (for example `a.b` and `a-b`), the first is kept and a warning names both.
- **Registry upsert**: every mockup write updates `Mockups/screen-catalog.json` (`status`, `kind`, `canonicalSpec`, `designTokens`, `tokenDependencies`); `designTokens` is `applied`, or `skipped` on a `--no-design-system` run.
- **One generator per screen**: when the Agent tool is available, each screen's mockup and spec are written by its own `idpf-mockup-generator` agent (up to 4 at once), while the questions, collision prompts, catalog, navigation, README, writeback and report stay in your session. The agent's model and effort can be set under `agents` in `framework-config.json`. Without the Agent tool, every screen is generated inline and the run says so once. A generator reply that does not check out is reported for that screen, never counted as written, and its files are returned to their state before that screen was first generated; skipping a screen at review does the same.
- **Navigation graph regeneration**: after upsert, regenerates `Mockups/NAVIGATION.md` (Pages, Wizards with steps, Unreachable) — paginated for 200+ screen catalogs.
- ASCII mockups are written to `Mockups/{Name}/AsciiScreens/`; interactive mockups to `Mockups/{Name}/Screens/`.
- Detects ASCII-only sets (no `.html` mockups in `Screens/`) and offers to convert them to interactive `.html` mockups, styled with the design tokens, plus screen specs.
- Checks for existing screen specs and path analysis from the linked issue to inform candidate generation.
- **Framework-native component generation is NOT produced** — `/mockups` output stays at the mockup layer; hand-off to implementation is deliberate.
- Protects against file collisions — asks to overwrite, save with an alternative name, or skip when a target already exists. With the Agent tool, the question is asked once per screen and covers all of its existing files: overwriting replaces the content with the newly gathered elements, and skipping skips the screen's other mockup and spec too.
- After completion, auto-generates/updates `Mockups/{Name}/README.md` and writes mockup references back to the source issue or proposal; offers to stage and commit all changes.
- **STOP** after reporting — does not proceed without user instruction.
- **Viewing mockups**: open this project in Praxis Hub Manager to view `Mockups/`. The command writes the files and starts no server of its own; the closing report repeats this pointer.
- **Removed flags**: the options that served or showcased mockups were removed. Passing one is never silently ignored: the command reports `{flag} was removed. Open this project in Praxis Hub Manager to view Mockups/.` and stops without running any step.
