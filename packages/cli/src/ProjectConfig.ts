import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { ProjectRoot } from "./ProjectRoot.js";
import * as WatchFiles from "./WatchFiles.js";

const watchConfig = Schema.Struct({
  watch: Schema.Array(Schema.String),
});

const packageConfig = Schema.fromJsonString(
  Schema.Struct({ confect: Schema.optionalKey(Schema.Unknown) }),
);

/**
 * @internal
 */
export class InvalidPackageJsonError extends Schema.TaggedError<
  InvalidPackageJsonError,
  { readonly brand: unique symbol }
>()("InvalidPackageJsonError", { path: Schema.String, detail: Schema.String }) {
  override get message() {
    return `Failed to parse ${this.path}: ${this.detail}`;
  }
}

/**
 * @internal
 */
export const read = Effect.gen(function* () {
  const cwd = yield* ProjectRoot.get;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageJson = path.join(cwd, "package.json");
  const contents = yield* fs.readFileString(packageJson).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
  );
  const { confect } = yield* Schema.decodeEffect(packageConfig)(contents).pipe(
    Effect.mapError((error) =>
      InvalidPackageJsonError.make({
        path: packageJson,
        detail: error.message,
      }),
    ),
  );
  let watch = Option.none<WatchFiles.Paths>();
  if (Predicate.hasProperty(confect, "watch")) {
    const config = yield* Schema.decodeUnknownEffect(watchConfig)(confect);
    if (config.watch.length > 0) {
      const root = yield* fs.realPath(cwd);
      const paths = yield* WatchFiles.validate(root, config.watch);
      watch = Option.some(paths);
    }
  }
  return { confect, watch };
});
