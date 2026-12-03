---
"@confect/server": minor
---

Add `insertEncoded` and `replaceEncoded` to `DatabaseWriter` table accessors. Each writes a document that is already encoded exactly as given, with no decode and no encode, for a caller that has already encoded and checked the row. A column the table's Convex validator declares beyond its Confect schema survives the write, where `insert` and `replace` drop it. Convex still validates the document, and a write hook still sees the change. Neither fails with `DocumentEncodeError`, and the document is typed as the table's encoded document, so a decoded value does not typecheck.
