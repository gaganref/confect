import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ProjectRoot } from "./ProjectRoot.js";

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
  return confect;
});
