---
"@confect/alchemy": minor
---

The credential redaction is public as `@confect/alchemy/Redaction`, also `Convex.Redaction`: the `Credentials` set, `make`, `redact` and the `redaction` text. `Convex.providers({ credentials })` redacts against a set the caller made with `make`, so a secret the caller adds at any time is redacted in errors, spans and CLI output, and the set redacts the management login and keys the providers handled. Build one provider graph per memo map. Within one, the first graph to resolve a provider variant serves it to every later graph, so a later graph's `token`, `access` and `credentials` take no effect. `redact` now masks the whole of overlapping matches, a secret with an unpaired surrogate no longer makes it throw, and the local admin key is redacted from a failed `prepare`'s output.
