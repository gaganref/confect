import { it } from "vitest";
import * as Arr from "effect/Array";
import * as Redaction from "../../../src/internal/Redaction";
import { keeping, leaks } from "../failureLeaks";

// oxlint-disable-next-line effecttsgo/process-env -- The reporter test picks a fresh vitest run's mode through its environment.
const raw = process.env["CONFECT_REPORTED_FAILURE"] === "raw";

for (const leak of raw ? Arr.filter(leaks, (each) => each.reporter) : leaks)
  it(leak.name, () => {
    const thrown = leak.thrown();
    throw raw ? thrown : Redaction.failure(thrown, keeping(leak.secret));
  });
