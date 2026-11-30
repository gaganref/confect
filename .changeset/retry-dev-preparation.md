---
"@confect/cli": patch
---

Fix stale generated files in `confect dev` by rerunning `confect.prepare` once if a watched input appears, disappears, or changes bytes during preparation. Dev reports that prepared output may be stale if an input changes again during the retry.
