---
"@confect/alchemy": patch
---

Fix deleting `Convex.EnvironmentVariables` when the deployment's live code requires one of its variables. Convex refuses that update with `RequiredEnvironmentVariable` and applies none of it, so the delete now leaves the variables as they are and logs their names instead of failing.
