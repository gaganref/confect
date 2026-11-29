import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import { ConvexDirectory } from "./ConvexDirectory.js";
import { ProjectRoot } from "./ProjectRoot.js";

const packageConfig = Schema.fromJsonString(
  Schema.Struct({ confect: Schema.optionalKey(Schema.Unknown) }),
);
const prepareConfig = Schema.Struct({
  prepare: Schema.String.check(Schema.isPattern(/\S/)),
});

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
export class PrepareCommandFailed extends Schema.TaggedError<
  PrepareCommandFailed,
  { readonly brand: unique symbol }
>()("PrepareCommandFailed", { exitCode: Schema.Int }) {
  override get message() {
    return `The confect.prepare command exited with status ${this.exitCode}`;
  }
}

/**
 * Run the app's preparation before generation. Returns whether it ran.
 *
 * @internal
 */
export const run = Effect.gen(function* () {
  if ((yield* ConvexDirectory.target).kind === "component") return false;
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
  if (!Predicate.hasProperty(confect, "prepare")) return false;
  const { prepare } = yield* Schema.decodeUnknownEffect(prepareConfig)(confect);

  const code = yield* ChildProcess.make(prepare, {
    cwd,
    shell: true,
    extendEnv: true,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    forceKillAfter: "1 second",
  }).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Run the subprocess at the CLI boundary, with its lifetime scoped to this invocation.
    Effect.provide(NodeChildProcessSpawner.layer),
  );
  if (code !== 0) return yield* PrepareCommandFailed.make({ exitCode: code });
  return true;
});
