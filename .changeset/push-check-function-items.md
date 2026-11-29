---
"@confect/server": minor
---

Add `PushCheck.makeForFunction` to check the original handler and metadata during Convex push analysis for queries, mutations, and actions registered through a Confect group whose module imports the check. This includes Node actions and raw Convex functions registered through such a group. Standalone Convex exports such as `queryGeneric`, the generated health query and deploy-steps mutation, and HTTP route handlers are outside its scope.
