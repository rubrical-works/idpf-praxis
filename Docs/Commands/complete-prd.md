# /complete-prd

Verify all epics and stories derived from a PRD are complete, then close the PRD tracker issue.

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `<issue-number>` | Yes | PRD tracker issue number (e.g., `151` or `#151`) |
| `--help` | No | Open this page. Takes precedence over every other argument and performs no action. |

## Usage

```
/complete-prd 151
/complete-prd #151
```

## Key Behaviors

- Requires the issue to have the `prd` label; stops with an error if the label is missing.
- Checks every linked epic (matched by `**PRD Tracker:** #N` in epic body) and all their sub-issues (stories) — all must be closed before the PRD tracker is closed.
- Reports a detailed list of any open epics or stories if work is incomplete; does not close the PRD in that case.
- After successful closure, automatically attempts to move the original proposal file to `Proposal/Implemented/` and sets the PRD document's `**Status:**` to `Complete` — nothing else in the PRD lifecycle writes `Complete`, so without this a closed PRD would still read `Backlog Created`. Both changes are committed together as `Refs #N`; a missing PRD document, a failed move or a failed commit is a non-blocking warning, and nothing written to disk is rolled back.
- Posts a closing comment summarizing epic and story counts on the PRD tracker issue.
