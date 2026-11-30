---
"@confect/core": minor
"@confect/react": patch
---

Export the experimental `StreamPagination` state machine from `@confect/core`, with `Ref.PaginatedQueryItem` for a paginated query's item type. A client without React, such as a Foldkit or plain JavaScript client, can now drive stream pagination without installing `react`.

`@confect/react` still exports `StreamPagination` and `PaginatedQueryItem`, and both are core's own. The `@confect/react/StreamPagination` subpath re-exports core's module.
