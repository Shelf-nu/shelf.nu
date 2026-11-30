---
description: Every third-party GitHub Action is pinned to a full commit SHA
paths:
  - ".github/workflows/**"
---

# Pin Actions To Commit SHAs

A tag such as `v4` can be moved to different code by whoever controls the
action's repository. A commit SHA cannot. Every `uses:` reference to an action
outside this repo is a full 40-character SHA, with the exact version in a
trailing comment.

```yaml
# ❌ Bad: runs whatever the tag points to at the time
- uses: actions/checkout@v4

# ✅ Good: runs exactly this commit
- uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
```

Look the SHA up, never copy it from a PR comment or a web page:

```bash
gh api repos/actions/checkout/commits/v4.4.0 -q .sha
```

Dependabot (`.github/dependabot.yml`, `github-actions`) updates the SHA and
the comment together: one weekly PR for minor and patch bumps, a separate PR
per major bump. Keep the comment in the `# vX.Y.Z` form
so it can. A reference to a workflow in this repo (`./.github/workflows/...`)
needs no pin.
