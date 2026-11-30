import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as String from "effect/String";
import { ConvexDirectory } from "./ConvexDirectory.js";
import { quote } from "./Json.js";
import * as ProjectConfig from "./ProjectConfig.js";
import { ProjectRoot } from "./ProjectRoot.js";

const watchConfig = Schema.Struct({
  watch: Schema.Array(Schema.String),
});

/**
 * @internal
 */
export class InvalidWatchPath extends Schema.TaggedError<
  InvalidWatchPath,
  { readonly brand: unique symbol }
>()("InvalidWatchPath", { entry: Schema.String }) {
  override get message() {
    return `confect.watch entry ${quote(this.entry)} must name an exact, package-relative file inside the package directory`;
  }
}

interface WatchFile {
  readonly entry: string;
  readonly absolute: string;
}

export interface Paths {
  readonly root: string;
  readonly files: ReadonlyArray<WatchFile>;
}

const isInside = (path: Path.Path, root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return (
    relative !== ".." &&
    !String.startsWith(`..${path.sep}`)(relative) &&
    !path.isAbsolute(relative)
  );
};

const optionalRealPath = (fs: FileSystem.FileSystem, file: string) =>
  fs.realPath(file).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) =>
        error.reason._tag === "NotFound" || error.reason._tag === "BadResource",
      () => Effect.succeedNone,
    ),
  );

const validate = Effect.fnUntraced(function* (root: string, entry: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolute = path.resolve(root, entry);
  const invalid = InvalidWatchPath.make({ entry });
  if (
    !/\S/.test(entry) ||
    /^(?:[a-z]:|[/\\])|[*?[\]{}\0]|[/\\]$/i.test(entry) ||
    absolute === root ||
    !isInside(path, root, absolute)
  )
    return yield* invalid;

  // A new file can have missing parents. Check the first existing ancestor
  // so a directory symlink cannot put the future file outside the package.
  let candidate = absolute;
  while (candidate !== root) {
    const resolved = yield* optionalRealPath(fs, candidate).pipe(
      Effect.mapError(() => invalid),
    );
    if (Option.isSome(resolved)) {
      if (!isInside(path, root, resolved.value)) return yield* invalid;
      const info = yield* fs
        .stat(resolved.value)
        .pipe(Effect.mapError(() => invalid));
      if (info.type !== (candidate === absolute ? "File" : "Directory"))
        return yield* invalid;
      break;
    }
    const danglingLink = yield* fs.readLink(candidate).pipe(Effect.option);
    if (Option.isSome(danglingLink)) return yield* invalid;
    candidate = path.dirname(candidate);
  }
  return { entry, absolute };
});

/**
 * @internal
 */
export const readPaths = Effect.gen(function* () {
  if ((yield* ConvexDirectory.target).kind === "component")
    return Option.none<Paths>();
  // Let the existing preparation path report unreadable package metadata.
  const metadata = yield* ProjectConfig.read.pipe(Effect.option);
  if (
    Option.isNone(metadata) ||
    !Predicate.hasProperty(metadata.value, "watch")
  )
    return Option.none<Paths>();

  const { watch } = yield* Schema.decodeUnknownEffect(watchConfig)(
    metadata.value,
  );
  if (watch.length === 0) return Option.none<Paths>();
  const fs = yield* FileSystem.FileSystem;
  const projectRoot = yield* ProjectRoot.get;
  const root = yield* fs.realPath(projectRoot);
  const files = yield* Effect.forEach(Array.dedupe(watch), (entry) =>
    validate(root, entry),
  );
  return Option.some({ root, files });
});

const readStamps = Effect.fnUntraced(function* ({ root, files }: Paths) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.forEach(
    files,
    ({ entry, absolute }) =>
      Effect.gen(function* () {
        const real = yield* optionalRealPath(fs, absolute);
        if (Option.isNone(real)) return Option.none();
        if (!isInside(path, root, real.value))
          return yield* InvalidWatchPath.make({ entry });
        const info = yield* fs.stat(real.value).pipe(
          Effect.asSome,
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeedNone,
          ),
        );
        return Option.filter(info, (stat) => stat.type === "File").pipe(
          Option.map(({ dev, ino, mtime, size }) => ({
            dev,
            ino,
            mtime,
            size,
          })),
        );
      }),
    { concurrency: 8 },
  );
});

/**
 * @internal
 */
export const make = Effect.fnUntraced(function* (
  paths: Option.Option<Paths>,
  onChange: Effect.Effect<unknown>,
) {
  if (Option.isNone(paths)) {
    return {
      refresh: Effect.void,
      run: Effect.void,
      revision: Effect.succeed(0),
    };
  }
  const initial = Option.none<Effect.Success<ReturnType<typeof readStamps>>>();
  const state = yield* Ref.make({ stamps: initial, revision: 0 });
  const lock = yield* Semaphore.make(1);
  const refresh = lock.withPermit(
    Effect.gen(function* () {
      const stamps = yield* readStamps(paths.value);
      const previous = yield* Ref.get(state);
      const changed =
        Option.isSome(previous.stamps) &&
        !Equal.equals(previous.stamps.value, stamps);
      yield* Ref.set(state, {
        stamps: Option.some(stamps),
        revision: previous.revision + (changed ? 1 : 0),
      });
      if (changed) yield* onChange;
    }),
  );

  // Poll exact paths so a replacement or a missing parent does not detach
  // the watch. The same scan can account for writes before preparation ends.
  return {
    refresh,
    run: refresh.pipe(Effect.repeat(Schedule.spaced("50 millis"))),
    revision: Ref.get(state).pipe(Effect.map(({ revision }) => revision)),
  };
});
