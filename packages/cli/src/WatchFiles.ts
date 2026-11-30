// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem.watch stats renamed paths before emitting events. Use raw events so paths are checked first.
import { watch, type FSWatcher } from "node:fs";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as String from "effect/String";
import type * as Digest from "effect/crypto/Digest";
import { quote } from "./Json.js";
import * as WatchBuild from "./WatchBuild.js";

export class InvalidWatchPath extends Schema.TaggedError<
  InvalidWatchPath,
  { readonly brand: unique symbol }
>()("InvalidWatchPath", { entry: Schema.String }) {
  override get message() {
    return `confect.watch entry ${quote(this.entry)} must name an exact, package-relative file inside the package directory. Use forward slashes.`;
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

const ifPresent = <A, R>(effect: Effect.Effect<A, PlatformError, R>) =>
  effect.pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );

type ObserveChild = (
  directory: string,
  info: FileSystem.File.Info,
  child: string,
) => void;

// Resolve from the package root outward. A full-path realpath could follow an
// outside link before discovering that its final component is missing.
const resolve = Effect.fn("WatchFiles.resolve")(function* (
  root: string,
  { entry, absolute }: WatchFile,
  observeChild?: ObserveChild,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const invalid = InvalidWatchPath.make({ entry });
  const rootInfo = yield* fs.lstat(root).pipe(Effect.mapError(() => invalid));
  if (rootInfo.type !== "Directory") return yield* invalid;
  let directory = root;
  let info = rootInfo;
  let children: ReadonlyArray<string> = String.split(
    path.relative(root, absolute),
    path.sep,
  );
  let links = 0;
  while (children.length > 0) {
    const [child, ...rest] = children;
    observeChild?.(directory, info, child);
    const candidate = path.join(directory, child);
    const found = yield* ifPresent(fs.lstat(candidate)).pipe(
      Effect.mapError(() => invalid),
    );
    if (Option.isNone(found)) return Option.none<string>();
    info = found.value;
    if (info.type === "SymbolicLink") {
      const link = yield* ifPresent(fs.readLink(candidate)).pipe(
        Effect.mapError(() => invalid),
      );
      if (Option.isNone(link)) return Option.none<string>();
      const target = path.resolve(directory, link.value);
      if (!isInside(path, root, target) || ++links > 40) return yield* invalid;
      children =
        target === root
          ? rest
          : [...String.split(path.relative(root, target), path.sep), ...rest];
      directory = root;
      info = rootInfo;
      continue;
    }
    if (rest.length === 0) {
      if (info.type !== "File") return yield* invalid;
      return Option.some(candidate);
    }
    if (info.type !== "Directory") return yield* invalid;
    directory = candidate;
    children = rest;
  }
  return yield* invalid;
});

export const validate = Effect.fn("WatchFiles.validate")(function* (
  root: string,
  entries: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const files = yield* Effect.forEach(entries, (entry) =>
    Effect.gen(function* () {
      const absolute = path.resolve(root, entry);
      if (
        !/\S/.test(entry) ||
        /^(?:[a-z]:|\/)|[*?[\]{}\\\0]|\/$/i.test(entry) ||
        absolute === root ||
        !isInside(path, root, absolute)
      )
        return yield* InvalidWatchPath.make({ entry });
      return { entry, absolute };
    }),
  );
  const unique = Array.dedupeWith(files, (a, b) => a.absolute === b.absolute);
  yield* Effect.forEach(unique, (file) => resolve(root, file), {
    discard: true,
  });
  return { root, files: unique };
});

interface DirectoryWatch {
  readonly info: FileSystem.File.Info;
  children: Set<string>;
  handle: FSWatcher | undefined;
}

/**
 * @internal
 */
export const make = Effect.fn("WatchFiles.make")(function* (
  paths: Option.Option<Paths>,
  digest: Digest.Digest["Service"],
  onChange: Effect.Effect<unknown>,
) {
  if (Option.isNone(paths)) {
    return {
      refresh: Effect.succeed({ hashes: [], paths: new Set<string>() }),
      run: Effect.void,
      start: Effect.void,
    };
  }
  const { root, files } = paths.value;
  const signal = yield* Queue.sliding<void>(1);
  const directories = new Map<string, DirectoryWatch>();
  const previous = yield* Ref.make<
    Option.Option<ReadonlyArray<Option.Option<string>>>
  >(Option.none());
  const lock = yield* Semaphore.make(1);

  const subscribe = (directory: string, subscription: DirectoryWatch) => {
    try {
      const handle = watch(directory, (_, name) => {
        if (
          name === null ||
          subscription.children.has(String.toLowerCase(name))
        )
          Queue.offerUnsafe(signal, undefined);
      });
      subscription.handle = handle;
      handle.on("error", () => {
        subscription.handle = undefined;
        handle.close();
        Queue.offerUnsafe(signal, undefined);
      });
    } catch {
      // Some filesystems do not support directory events.
    }
  };

  const scan = (retryUnavailable: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const visited = new Map<string, Set<string>>();
        const observeChild: ObserveChild = (directory, info, child) => {
          const name = String.toLowerCase(child);
          const children = visited.get(directory) ?? new Set<string>();
          visited.set(directory, children);
          const firstVisit = children.size === 0;
          children.add(name);

          let subscription = directories.get(directory);
          if (
            subscription === undefined ||
            subscription.info.dev !== info.dev ||
            !Equal.equals(subscription.info.ino, info.ino)
          ) {
            subscription?.handle?.close();
            subscription = { info, children: new Set(), handle: undefined };
            directories.set(directory, subscription);
            subscribe(directory, subscription);
          } else if (
            firstVisit &&
            retryUnavailable &&
            subscription.handle === undefined
          ) {
            subscribe(directory, subscription);
          }
          subscription.children.add(name);
        };

        const inputs = yield* Effect.forEach(
          files,
          (file) =>
            Effect.gen(function* () {
              const resolved = yield* resolve(root, file, observeChild);
              if (Option.isNone(resolved)) {
                return { file: file.absolute, hash: Option.none<string>() };
              }
              const hash = yield* ifPresent(
                WatchBuild.fingerprint(fs, digest, resolved.value),
              );
              return { file: resolved.value, hash };
            }),
          { concurrency: 8 },
        );

        for (const [directory, subscription] of directories) {
          const children = visited.get(directory);
          if (children !== undefined) {
            subscription.children = children;
          } else {
            subscription.handle?.close();
            directories.delete(directory);
          }
        }

        const hashes = Array.map(inputs, ({ hash }) => hash);
        const prior = yield* Ref.getAndSet(previous, Option.some(hashes));
        if (Option.isSome(prior) && !Equal.equals(prior.value, hashes))
          yield* onChange;
        return {
          hashes,
          paths: new Set(Array.map(inputs, ({ file }) => file)),
        };
      }),
    );

  const refresh = scan(false);
  return {
    refresh,
    start: Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const { handle } of directories.values()) handle?.close();
      }),
    ).pipe(Effect.andThen(refresh)),
    run: Effect.forever(
      Effect.gen(function* () {
        const unavailable = Array.some(
          Array.fromIterable(directories.values()),
          ({ handle }) => handle === undefined,
        );
        const changed = Queue.take(signal).pipe(Effect.as(false));
        const retryUnavailable = yield* unavailable
          ? changed.pipe(
              Effect.timeoutOrElse({
                duration: "2 seconds",
                orElse: () => Effect.succeed(true),
              }),
            )
          : changed;
        yield* scan(retryUnavailable);
      }),
    ),
  };
});
