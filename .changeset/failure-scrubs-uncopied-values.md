---
"@confect/test": patch
---

A failure the test kit scrubs no longer passes a value it cannot copy through as it was. An Effect `Cause` on an error's `cause`, which a Confect function's defect carries, a class instance, a `Map` or a `Set`, on a `cause` or in an `AggregateError`'s `errors`, is judged by what Node's inspector prints of it, and the scrubbed copy holds that text with every kept secret replaced. A value the inspector cannot print is replaced by the marker. A value whose printed text holds no kept secret is kept, and the caller's error is never changed.
