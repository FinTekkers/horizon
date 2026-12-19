## What could break
- `ui/e2e/14-board-empty.spec.js` line 22 asserts the old string. It will fail.
- The plan does not update that spec.

## What depends on it
- `docs/screens.md` quotes the old empty-state text.

## Verdict
**block** — the e2e assertion must change with the copy.
