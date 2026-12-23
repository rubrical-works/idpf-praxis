---
name: ci-gate-before-merge
description: Block merge/tag until CI passes
extensionPoints:
  - post-pr-create
  - pre-tag
  - post-prepare
appliesTo:
  - prepare-release:post-pr-create
  - prepare-beta:post-prepare
  - prepare-beta:pre-tag
  - merge-branch:post-pr-create
prerequisites:
  - wait-for-ci.js (included with framework)
  - "GitHub Actions workflows configured (run /ci to check status)"
---

### Wait for CI

```bash
node .claude/scripts/shared/wait-for-ci.js --branch $(git branch --show-current) --timeout 900
```

**If CI fails, STOP and report the error.**
