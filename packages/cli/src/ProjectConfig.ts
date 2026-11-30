import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { ProjectRoot } from "./ProjectRoot.js";
import { quote } from "./Json.js";

const watchConfig = Schema.Array(Schema.String);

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

export class InvalidWatchSetting extends Schema.TaggedError<
  InvalidWatchSetting,
  { readonly brand: unique symbol }
>()("InvalidWatchSetting", { entry: Schema.optionalKey(Schema.String) }) {
  override get message() {
    if (this.entry === undefined) {
      return 'Set confect.watch to an array of file paths, for example ["inputs/settings.json"].';
    }
    return `For confect.watch entry ${quote(this.entry)}, use a package-relative file path such as "inputs/settings.json", with forward slashes and no parent (..) segments or globs.`;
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
  if (!Predicate.hasProperty(confect, "watch")) return { confect, watch: [] };
  const entries = yield* Schema.decodeUnknownEffect(watchConfig)(
    confect.watch,
  ).pipe(Effect.mapError(() => InvalidWatchSetting.make({})));
  const watch = new Set<string>();
  for (const entry of entries) {
    if (
      entry.length === 0 ||
      /^(?:[a-z]:|\/)|[*?[\]{}\\\0]|\/$/i.test(entry) ||
      String.split("/")(entry).includes("..")
    )
      return yield* InvalidWatchSetting.make({ entry });
    const file = path.join(cwd, entry);
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.exists(info, (found) => found.type === "Directory")) {
      return yield* InvalidWatchSetting.make({ entry });
    }
    watch.add(file);
  }
  return { confect, watch: [...watch] };
});
