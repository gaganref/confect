---
"@confect/alchemy": minor
---

The credential redaction is public as `@confect/alchemy/Redaction`, also `Convex.Redaction`: the `Credentials` set, `make`, `redact` and the `redaction` text. `Convex.providers({ credentials })` redacts against a set the caller made with `make`, so a secret the caller adds at any time is redacted in errors, spans and CLI output, and the set redacts the management login and keys the providers handled. Build one provider graph per memo map. A second graph in the same memo map is not supported, because it can run on the first graph's providers and credential set, so its `token`, `access` and `credentials` may not take effect. `redact` now masks the whole of overlapping matches, a secret with an unpaired surrogate no longer makes it throw, the local admin key is redacted from a failed `prepare`'s output, and a failed command's output is redacted before it is cut to its tail, so a multiline secret the cut falls inside stays masked.
