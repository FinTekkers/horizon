## What could break
- Nothing found. The edit changes two copy strings in `ui/src/components/EmptyState.jsx`.
- No test asserts the old wording. I searched `ui/src` and `ui/e2e` for both strings.

## What depends on it
- Only `EmptyState.jsx` renders the strings.
- No doc, config or other item reads them.

## Verdict
**pass**
