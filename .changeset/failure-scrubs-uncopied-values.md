---
"@confect/test": patch
---

A failure the test kit reports is now judged once, as a whole, by the printers a failure reaches: Node's inspector, vitest's own error serializer and diff printer, `String(thrown)`, and Effect's report of it as a defect, which also renders each `Cause` on its `cause` chain. `@confect/test` now depends on `@vitest/utils` and `@vitest/pretty-format` for vitest's printers. A kept secret is searched for raw, escaped as each printer writes it, and as printed bytes, within 8 levels, 1,000 entries and 100,000 characters. A failure no printer shows a secret in is returned as it was. One that shows a secret, or that a limit cuts or a printer throws on, is replaced by `new Error("[redacted]")` named after it, with the stack `<name>: [redacted]`, so a product test that catches it sees only the name and the marker and no longer its class, its `cause` or its fields. A thrown string that shows a secret becomes `"[redacted]"`, and the caller's error is never changed.
