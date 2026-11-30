import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import type * as Digest from "effect/crypto/Digest";
import * as WatchBuild from "./WatchBuild.js";

// Allow half a second for edits to accumulate between reads.
const POLL_INTERVAL = "500 millis";

/**
 * @internal
 */
export const make = Effect.fn("WatchFiles.make")(function* (
  paths: ReadonlyArray<string>,
  digest: Digest.Digest["Service"],
  onChange: Effect.Effect<unknown>,
) {
  const empty: ReadonlyArray<string | undefined> = [];
  if (paths.length === 0)
    return {
      snapshot: Effect.succeed(empty),
      run: Effect.void,
    };

  const lock = yield* Semaphore.make(1);
  let previous = empty;
  const scan = (notify: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const current = yield* Effect.forEach(
          paths,
          (file, index) =>
            WatchBuild.fingerprint(fs, digest, file).pipe(
              Effect.catch((error) =>
                Effect.succeed(
                  error.reason._tag === "NotFound"
                    ? undefined
                    : previous[index],
                ),
              ),
            ),
          { concurrency: 8 },
        );
        const changed = !Equal.equals(previous, current);
        previous = current;
        if (notify && changed) yield* onChange;
        return current;
      }),
    );
  const snapshot = scan(false);
  return {
    snapshot,
    run: scan(true).pipe(
      Effect.repeat(Schedule.spaced(POLL_INTERVAL)),
      Effect.delay(POLL_INTERVAL),
      Effect.asVoid,
    ),
  };
});
