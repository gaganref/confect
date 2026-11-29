import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import { ConvexDirectory } from "./ConvexDirectory.js";
import { ProjectRoot } from "./ProjectRoot.js";

const packageConfig = Schema.fromJsonString(
  Schema.Struct({
    confect: Schema.optionalKey(
      Schema.Struct({
        prepare: Schema.optionalKey(
          Schema.String.check(Schema.isPattern(/\S/)),
        ),
      }),
    ),
  }),
);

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
  const { confect } = yield* fs
    .readFileString(path.join(cwd, "package.json"))
    .pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("{}"),
      ),
      Effect.flatMap(Schema.decodeEffect(packageConfig)),
    );
  const command = confect?.prepare;
  if (command === undefined) return false;

  const code = yield* ChildProcess.make(command, {
    cwd,
    shell: true,
    extendEnv: true,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  }).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Run the subprocess at the CLI boundary, with its lifetime scoped to this invocation.
    Effect.provide(NodeChildProcessSpawner.layer),
  );
  if (code !== 0) return yield* PrepareCommandFailed.make({ exitCode: code });
  return true;
});
