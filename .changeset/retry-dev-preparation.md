---
"@confect/cli": patch
---

Rerun `confect.prepare` once in dev when a known input changes bytes or presence or a file is added or removed in the watched paths during preparation. If dev sees another change during the retry, it warns that prepared output may be stale.
