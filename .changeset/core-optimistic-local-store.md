---
"@confect/core": minor
"@confect/react": patch
---

Export `OptimisticLocalStore` from `@confect/core`. A client without React can now wrap Convex's optimistic local store so that it takes Confect query refs and decoded values, without installing `react`.

`@confect/react` still exports `OptimisticLocalStore`, and it is core's own. The `@confect/react/OptimisticLocalStore` subpath re-exports core's module.
