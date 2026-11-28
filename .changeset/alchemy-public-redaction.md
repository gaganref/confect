---
"@confect/alchemy": minor
---

The credential redaction is public as `@confect/alchemy/Redaction`, also `Convex.Redaction`: the `Credentials` set, its `layer`, `redact` and the `redaction` text. `Convex.providers()` now redacts against a `Credentials` set the caller provides and makes its own only when none is given, so a secret the caller adds at any time is redacted in errors, spans and CLI output, and the caller's set redacts the management login and keys the providers handled. Given a set, the providers are built apart from any other graph in the same memo map, so build one set per run. `redact` now masks the whole of overlapping matches, a secret with an unpaired surrogate no longer makes it throw, and the local admin key is redacted from a failed `prepare`'s output.
