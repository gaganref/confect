---
"@confect/server": major
---

Add `insertEncoded` and `replaceEncoded` to `DatabaseWriter` table accessors. Each hands Convex a document that is already encoded, unchanged and under Convex's own storage rules, for a caller that has already encoded and checked the row. A column the table's Convex validator declares beyond its Confect schema survives the write, where `insert` and `replace` drop it.

```ts
writer.table("notes").replaceEncoded(noteId, { text: "Encoded text" });
```

The write itself neither decodes nor encodes, so neither call fails with `DocumentEncodeError`. Convex still validates the document. A write hook still runs, and the writer decodes the old and new documents for it, so with a hook attached a document that does not decode ends the mutation. The argument is typed as the table's encoded document, which refuses a decoded value only where its type differs from the encoded one. `insertEncoded` refuses `_id` and `_creationTime`.

### Breaking Changes

- `DatabaseWriterTableAccessor` has two new required members, `insertEncoded` and `replaceEncoded`.

To migrate, add both members to any object you type as `DatabaseWriterTableAccessor`, such as a wrapper that tracks writes. Forward them to the wrapped accessor and give them the same tracking as `insert` and `replace`.
