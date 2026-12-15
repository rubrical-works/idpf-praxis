# /uml

Creates, updates or verifies an ad-hoc UML diagram, asking one question at a time, and keeps it at `Construction/UML-Diagrams/<Type>/<short-description>.md`. Rendering is done by the `mermaid-uml` skill.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| *(none)* | — | Create a diagram: type, subject, source and content are asked one at a time |
| `--update <Type>/<short-description>` | No | Regenerate an existing diagram in place |
| `--verify` | No | With no value, verify the diagram you just created or updated |
| `--verify <Type>/<short-description>` | No | Verify an existing diagram without regenerating it |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/uml
/uml --verify
/uml --update Sequence/login
/uml --verify Class/orders
```

## Key Behaviors

- **One question per prompt.** Diagram type, then subject, then source (code paths, an issue, or this conversation), then content. The type question offers Sequence, Class and State, with all ten types numbered in the question text; for another type, choose Other and type its number.
- **One file per diagram, in its type directory.** `Construction/UML-Diagrams/Sequence/login.md`, with no folder per diagram. The ten type directories are `Sequence`, `Class`, `State`, `Activity`, `UseCase`, `Component`, `Deployment`, `Package`, `Object` and `InteractionOverview`; the one you need is created on first use. A diagram split for size is stored as `<short-description>--overview.md` plus one `<short-description>--<part>.md` per part, so a short description may not contain `--`.
- **Markdown only.** The skill's companion `.html` stays in a scratch directory; the store holds the `.md`, which Praxis Hub Manager's documents window draws. Every diagram declares `accTitle` and `accDescr`, which become its alt text there.
- **The source is recorded.** Frontmatter records `type`, `source-kind` (`code`, `issue` or `conversation`), `sources` (repo-relative file paths or `#N`) and, for a type Mermaid can only approximate, an `approximation` line naming the stand-in and what it cannot show.
- **Derived content is shown once.** For a code or issue source, `/uml` lists the participants, classes or states it found and you accept or edit the list. For a conversation source it asks for them.
- **Regenerated in place.** `--update` asks one question, regenerate from the recorded source or change it, and overwrites the earlier files, removing part files the new version no longer has. Naming an existing diagram in a plain `/uml` asks whether to update it or choose another subject; nothing is overwritten silently.
- **Staleness.** On a verified diagram, `--update` and `--verify` report `source changed since verified @ <sha>` when a recorded source file changed after that commit. An issue source reports `staleness not checked — issue source`.
- **Independent verification.** `--verify` hands the diagram files, the type and the source pointers to a fresh `idpf-uml-verifier` agent, which checks each element against the source and reports one result per element. A conversation-sourced diagram, or a session without the Agent tool, is reported as skipped, never as passed. Findings come with one offer to regenerate and verify again; there is no second cycle. The `mermaid-uml` skill's syntax result is relayed unchanged beside it, and a passing verification records `verified: <date> @ <sha>` in the frontmatter.
- **A verification must cover the whole diagram.** A verifier result that does not cover the same diagram, every file of a split diagram and every recorded source is reported as `verification failed — the verifier did not cover the diagram`, never as a pass, and nothing is recorded. The staleness line is reported whether or not verification was skipped.
- **Verified against committed sources only.** When a code source has uncommitted or untracked changes, the `verified` line is not recorded; commit the sources and verify again.

## See Also

- `mermaid-uml` skill — draws the diagram and checks its syntax
- `Construction/Design-Decisions/2026-12-10-uml-diagram-store.md` — why the store is laid out this way
