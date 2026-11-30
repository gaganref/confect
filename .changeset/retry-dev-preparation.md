---
"@confect/cli": patch
---

Fix stale generated files in `confect dev` by rerunning `confect.prepare` once if a watched input changes during preparation. Dev warns if watched inputs change again during the retry.
