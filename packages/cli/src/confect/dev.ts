import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { pipe } from "effect/Function";
import * as Array from "effect/Array";
import * as Console from "effect/Console";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Equal from "effect/Equal";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as String from "effect/String";
import type * as esbuild from "esbuild";
import * as Ansi from "../Ansi.js";
import { renderCodegenError } from "../CodegenError.js";
import * as SyncState from "../SyncState.js";
import type { OptionalFile } from "../EntryPoint.js";
import * as Watcher from "../Watcher.js";
import * as Evaluation from "../Evaluation.js";
import { ConvexDirectory } from "../ConvexDirectory.js";
import * as DeploymentKind from "../DeploymentKind.js";
import * as DirectoryOptions from "../DirectoryOptions.js";
import * as FunctionPaths from "../FunctionPaths.js";
import * as GenerationSnapshot from "../GenerationSnapshot.js";
import type { ImplModulePath } from "../ImplModulePath.js";
import type * as GroupPath from "../GroupPath.js";
import type * as GroupPaths from "../GroupPaths.js";
import {
  logCoalescedBuildErrors,
  logCoalescedBuildWarnings,
  logFunctionAdded,
  logFunctionRemoved,
  logPending,
  logSuccess,
  logWarn,
} from "../log.js";
import { ProjectRoot } from "../ProjectRoot.js";
import * as ProjectConfig from "../ProjectConfig.js";
import * as ProjectPreparation from "../ProjectPreparation.js";
import { preserveComponentOutput } from "../Rollback.js";
import {
  generateAuthConfig,
  generateCrons,
  generateHttp,
  touchConvexSchema,
} from "../utils.js";
import { isDeclared } from "./declaration.js";

const changeChar = (change: "Added" | "Removed" | "Modified") =>
  Match.value(change).pipe(
    Match.when("Added", () => ({ char: "+", color: Ansi.green })),
    Match.when("Removed", () => ({ char: "-", color: Ansi.red })),
    Match.when("Modified", () => ({ char: "~", color: Ansi.magenta })),
    Match.exhaustive,
  );

const logFileChangeIndented = Effect.fnUntraced(function* (
  change: "Added" | "Removed" | "Modified",
  fullPath: string,
) {
  const projectRoot = yield* ProjectRoot.get;
  const path = yield* Path.Path;

  const prefix = projectRoot + path.sep;
  const suffix = pipe(fullPath, String.startsWith(prefix))
    ? pipe(fullPath, String.slice(prefix.length))
    : fullPath;

  const { char, color } = changeChar(change);

  yield* Console.log(
    `${color(char)} ${Ansi.blackBright(prefix)}${color(suffix)}`,
  );
});

const logFunctionPathDiff = Effect.fnUntraced(function* (
  previous: FunctionPaths.FunctionPaths,
  current: FunctionPaths.FunctionPaths,
) {
  const {
    functionsAdded,
    functionsRemoved,
    groupsRemoved,
    groupsAdded,
    groupsChanged,
  } = FunctionPaths.diff(previous, current);

  const logForGroups = (
    groupPaths: GroupPaths.GroupPaths,
    fnPaths: FunctionPaths.FunctionPaths,
    logFn: typeof logFunctionAdded,
  ) =>
    Effect.forEach(groupPaths, (gp) =>
      Effect.forEach(
        Array.fromIterable(
          HashSet.filter(fnPaths, (fp) => Equal.equals(fp.groupPath, gp)),
        ),
        logFn,
      ),
    );

  yield* logForGroups(groupsRemoved, functionsRemoved, logFunctionRemoved);
  yield* logForGroups(groupsAdded, functionsAdded, logFunctionAdded);
  yield* Effect.forEach(
    groupsChanged,
    Effect.fnUntraced(function* (gp: GroupPath.GroupPath) {
      yield* Effect.forEach(
        Array.fromIterable(
          HashSet.filter(functionsAdded, (fp) =>
            Equal.equals(fp.groupPath, gp),
          ),
        ),
        logFunctionAdded,
      );
      yield* Effect.forEach(
        Array.fromIterable(
          HashSet.filter(functionsRemoved, (fp) =>
            Equal.equals(fp.groupPath, gp),
          ),
        ),
        logFunctionRemoved,
      );
    }),
  );
});

/**
 * @internal
 */
export const devHandler = Effect.gen(function* () {
  yield* logPending("Performing initial sync…");
  const previousFunctionPaths = yield* Evaluation.loadPreviousFunctionPaths;

  const { watch } = yield* ProjectConfig.read;
  const target = yield* ConvexDirectory.target;
  const watcher = yield* Watcher.make(
    target.kind === "app" ? watch : Option.none(),
  );

  yield* Effect.all([watcher.run, syncLoop(previousFunctionPaths, watcher)], {
    concurrency: "unbounded",
  });
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- `confect dev` is an entry point: its watch loop runs under the prewarmed evaluator for the whole session.
}).pipe(Effect.provide(Evaluation.prewarmedLayer));

/**
 * @internal
 */
export const dev = Command.make(
  "dev",
  {
    ...DirectoryOptions.flags,
    ...DeploymentKind.flags,
    coalesceMs: Flag.Int("coalesce-ms").pipe(
      Flag.filter(
        (ms) => ms >= 0 && ms <= 5000,
        () =>
          "Set --coalesce-ms to an integer between 0 and 5000 milliseconds.",
      ),
      Flag.withDefault(
        Duration.toMillis(Watcher.CoalesceQuiescence.defaultValue()),
      ),
      Flag.withDescription(
        "Quiet period before processing saved files, in milliseconds.",
      ),
    ),
  },
  ({ coalesceMs }) =>
    devHandler.pipe(
      Effect.provideService(
        Watcher.CoalesceQuiescence,
        Duration.millis(coalesceMs),
      ),
    ),
).pipe(
  Command.withDescription("Start the Confect development server"),
  Command.provide(
    (options: {
      componentDir: Option.Option<string>;
      deploymentKind: Option.Option<DeploymentKind.Declared>;
      coalesceMs: number;
    }) =>
      DeploymentKind.layer(options).pipe(
        Layer.provideMerge(DirectoryOptions.layer(options)),
      ),
  ),
);

const esbuildMessageKey = (m: esbuild.Message): string =>
  `${m.location?.file ?? ""}:${m.location?.line ?? ""}:${m.location?.column ?? ""}:${m.text}`;

const dedupeWatcherMessages = (
  messages: ReadonlyArray<esbuild.Message>,
): ReadonlyArray<esbuild.Message> =>
  pipe(
    messages,
    Array.dedupeWith(
      (messageA, messageB) =>
        esbuildMessageKey(messageA) === esbuildMessageKey(messageB),
    ),
  );

const watcherMessagesSignature = (
  messages: ReadonlyArray<esbuild.Message>,
): string =>
  pipe(
    messages,
    Array.map(esbuildMessageKey),
    Array.dedupe,
    Array.sort(Order.String),
    Array.join("\n"),
  );

/**
 * Log any watcher messages (errors or warnings) that haven't already been
 * logged at their current signature. Suppresses the per-watcher fanout that
 * happens when one root cause (e.g. a missing import) breaks every entry
 * point's build at the same source location.
 */
const logChangedWatcherMessages = Effect.fnUntraced(function* (
  messages: ReadonlyArray<esbuild.Message>,
  lastLoggedSignatureRef: Ref.Ref<string>,
  log: (messages: ReadonlyArray<esbuild.Message>) => Effect.Effect<void>,
) {
  const signature = watcherMessagesSignature(messages);
  const previous = yield* Ref.get(lastLoggedSignatureRef);
  if (signature === previous) return;
  yield* Ref.set(lastLoggedSignatureRef, signature);
  if (messages.length === 0) return;
  yield* log(dedupeWatcherMessages(messages));
});

const logStalePreparation = logWarn(
  "Prepared output may be stale. Save an input to retry.",
);

const prepareForSync = Effect.fnUntraced(function* <A, R>(
  command: string,
  watcher: Watcher.Watcher,
  optionalPending: Ref.Ref<HashSet.HashSet<OptionalFile>>,
  generation: Effect.Effect<A, never, R>,
) {
  const prepare = Effect.gen(function* () {
    const before = yield* watcher.preparationInputs;
    const startedAt = yield* Clock.currentTimeMillis;
    yield* ProjectPreparation.execute(command);
    const changes = yield* watcher.collectPreparationChanges;
    yield* Ref.update(optionalPending, HashSet.union(changes.optional));
    const after = yield* watcher.preparationInputs;
    const changed =
      !Equal.equals(before.sources, after.sources) ||
      !Equal.equals(before.listed.hashes, after.listed.hashes);
    return { before, startedAt, changed };
  });

  const generate = Effect.fnUntraced(function* ({
    before,
    startedAt,
    changed,
  }: Effect.Success<typeof prepare>) {
    const snapshot = yield* generation;
    const stale =
      changed || (yield* watcher.newSectionInputChanged(before, startedAt));
    return { snapshot, stale };
  });

  const first = yield* prepare;
  if (!first.changed) {
    const result = yield* generate(first);
    if (!result.stale) return result;
  }
  const retry = yield* prepare;
  return yield* generate(retry);
});

const syncLoop = Effect.fnUntraced(function* (
  initialFunctionPaths: FunctionPaths.FunctionPaths,
  watcher: Watcher.Watcher,
) {
  const functionPathsRef = yield* Ref.make(initialFunctionPaths);
  const lastLoggedErrorsRef = yield* Ref.make<string>("");
  const lastLoggedWarningsRef = yield* Ref.make<string>("");
  const phaseRef = yield* Ref.make<SyncState.Phase>(
    SyncState.Phase.Bootstrapping(),
  );
  const optionalPendingRef = yield* Ref.make(HashSet.empty<OptionalFile>());
  const logMessages = Effect.gen(function* () {
    const { errors, warnings } = yield* watcher.diagnostics;
    yield* logChangedWatcherMessages(
      errors,
      lastLoggedErrorsRef,
      logCoalescedBuildErrors,
    );
    yield* logChangedWatcherMessages(
      warnings,
      lastLoggedWarningsRef,
      logCoalescedBuildWarnings,
    );
  });

  return yield* Effect.forever(
    Effect.gen(function* () {
      const taken = yield* watcher.next;

      const phase = yield* Ref.get(phaseRef);
      const firstSync = SyncState.Phase.$is("Bootstrapping")(phase);
      if (!firstSync) yield* logMessages;

      if (!SyncState.isDirty(taken)) return;
      // The initial build may recover when codegen writes its missing imports.
      if (
        SyncState.Phase.$is("PreparationUnstable")(phase) &&
        SyncState.Work.$is("Reconcile")(taken.work) &&
        HashSet.isEmpty(taken.optional)
      )
        return;

      yield* Effect.logDebug("Running sync loop…");
      const dirty = {
        ...taken,
        optional: yield* Ref.updateAndGet(
          optionalPendingRef,
          HashSet.union(taken.optional),
        ),
      };
      const declared = yield* isDeclared;
      const component = (yield* ConvexDirectory.target).kind === "component";
      const planned = SyncState.forBackend(dirty, { declared, component });
      const initialOperation = SyncState.plan(phase, planned);
      const generates =
        !SyncState.Operation.$is("Validate")(initialOperation) ||
        !HashSet.isEmpty(planned.optional);
      const command = yield* generates
        ? ProjectPreparation.readCommand.pipe(
            Effect.mapError((error) =>
              Evaluation.EvaluationError.make({ diagnostic: error.message }),
            ),
            Evaluation.catchAndLog,
          )
        : Effect.succeedSome(Option.none<string>());
      if (Option.isNone(command)) {
        yield* Ref.set(phaseRef, SyncState.Phase.NeedsFullSync());
        return;
      }
      const ran = Option.isSome(command.value);
      const operation = ran ? SyncState.Operation.Generate() : initialOperation;
      yield* Effect.logDebug("Planned development sync").pipe(
        Effect.annotateLogs({
          phase: phase._tag,
          work: ran ? "Full" : planned.work._tag,
          operation: operation._tag,
        }),
      );
      if (
        !firstSync &&
        !(
          SyncState.Operation.$is("Validate")(operation) &&
          operation.paths.length === 0
        )
      )
        yield* logPending("Dependencies may have changed, reloading…");

      const reconcile = Effect.fnUntraced(function* (
        current: Option.Option<GenerationSnapshot.GenerationSnapshot>,
      ) {
        if (Option.isNone(current)) {
          return SyncState.Outcome.GenerationFailed();
        }
        const nextFunctionPaths = GenerationSnapshot.functionPaths(
          current.value,
        );
        const previous = yield* Ref.get(functionPathsRef);
        yield* logFunctionPathDiff(previous, nextFunctionPaths);
        yield* Ref.set(functionPathsRef, nextFunctionPaths);
        const refreshed = yield* watcher.refresh.pipe(Effect.result);
        if (Result.isFailure(refreshed)) {
          yield* Console.error(
            `Dependency watcher could not ${refreshed.failure.operation}: ${globalThis.String(refreshed.failure.cause)}`,
          );
          return SyncState.Outcome.ReconciliationFailed();
        }
        if (!Watcher.isRefreshSuccessful(refreshed.success)) {
          yield* logMessages;
          return SyncState.Outcome.ReconciliationFailed();
        }
        return SyncState.Outcome.Succeeded({ snapshot: current.value });
      });
      const preserved = <R>(
        generation: Effect.Effect<
          GenerationSnapshot.GenerationSnapshot,
          Effect.Error<typeof Evaluation.generateSnapshot>,
          R
        >,
      ) =>
        preserveComponentOutput(generation, watcher.duringRestore).pipe(
          Effect.tapErrorTag(
            "ComponentNodeGroupError",
            () => watcher.discardRestoreEchoes,
          ),
          Effect.catchTags({
            RemoveBusyError: (error) =>
              Effect.fail(
                Evaluation.EvaluationError.make({
                  diagnostic: renderCodegenError(error),
                }),
              ),
            // Output that cannot be restored leaves nothing to serve.
            PlatformError: Effect.die,
          }),
        );
      const validate = (
        paths: ReadonlyArray<ImplModulePath>,
        snapshot: GenerationSnapshot.GenerationSnapshot,
      ) =>
        Effect.gen(function* () {
          if (Array.isReadonlyArrayNonEmpty(paths)) {
            const validated = yield* Evaluation.validate(paths).pipe(
              Evaluation.catchAndLog,
            );
            if (Option.isNone(validated)) {
              return SyncState.Outcome.ValidationFailed({ paths, snapshot });
            }
          }
          return SyncState.Outcome.Succeeded({ snapshot });
        });
      const generation = Evaluation.generateSnapshot.pipe(
        preserved,
        Evaluation.catchAndLog,
      );
      const prepared = Option.isSome(command.value)
        ? yield* prepareForSync(
            command.value.value,
            watcher,
            optionalPendingRef,
            generation,
          ).pipe(
            Effect.mapError((error) =>
              Evaluation.EvaluationError.make({ diagnostic: error.message }),
            ),
            Evaluation.catchAndLog,
          )
        : undefined;
      if (prepared !== undefined && Option.isNone(prepared)) {
        yield* Ref.set(phaseRef, SyncState.Phase.NeedsFullSync());
        return;
      }
      const outcome =
        prepared !== undefined
          ? yield* reconcile(prepared.value.snapshot)
          : yield* SyncState.Operation.$match(operation, {
              Generate: () => generation.pipe(Effect.flatMap(reconcile)),
              Validate: ({ paths, snapshot }) => validate(paths, snapshot),
              Update: ({ snapshot, declarations, paths }) =>
                Evaluation.updateDeclarations(
                  snapshot,
                  declarations,
                  paths,
                ).pipe(
                  preserved,
                  Evaluation.catchAndLog,
                  Effect.flatMap(reconcile),
                ),
            });
      const retryLimitReached = prepared?.value.stale ?? false;
      yield* Ref.set(
        phaseRef,
        retryLimitReached
          ? SyncState.Phase.PreparationUnstable()
          : SyncState.transition(outcome),
      );
      if (!retryLimitReached && SyncState.shouldRetry(phase, outcome)) {
        yield* watcher.requestRetry;
      }
      if (!SyncState.Outcome.$is("Succeeded")(outcome)) {
        if (retryLimitReached) yield* logStalePreparation;
        return;
      }

      const optional = ran
        ? SyncState.forBackend(
            {
              ...SyncState.empty,
              optional: yield* Ref.get(optionalPendingRef),
            },
            { declared: yield* isDeclared, component },
          ).optional
        : planned.optional;
      const dirtyOptionalFiles = [
        ...(HashSet.has(optional, "Http")
          ? [syncOptionalFile(generateHttp, "http.ts")]
          : []),
        ...(HashSet.has(optional, "Crons")
          ? [syncOptionalFile(generateCrons(), "crons.ts")]
          : []),
        ...(HashSet.has(optional, "Auth")
          ? [syncOptionalFile(generateAuthConfig, "auth.config.ts")]
          : []),
      ];

      yield* Array.isReadonlyArrayNonEmpty(dirtyOptionalFiles)
        ? Effect.all(dirtyOptionalFiles, { concurrency: "unbounded" })
        : Effect.void;
      yield* Ref.set(optionalPendingRef, HashSet.empty());

      if (SyncState.needsDeploymentNotification(phase))
        yield* touchConvexSchema;

      if (retryLimitReached) {
        yield* logStalePreparation;
        return;
      }
      const remaining = yield* watcher.pending;
      if (!SyncState.isDirty(remaining))
        yield* logSuccess("Generated files are up-to-date");
    }),
  );
});

const syncOptionalFile = (generate: typeof generateHttp, convexFile: string) =>
  pipe(
    generate,
    Effect.andThen(
      Option.match({
        onSome: ({ change, convexFilePath }) =>
          Match.value(change).pipe(
            Match.when("Unchanged", () => Effect.void),
            Match.whenOr("Added", "Modified", (addedOrModified) =>
              logFileChangeIndented(addedOrModified, convexFilePath),
            ),
            Match.exhaustive,
          ),
        onNone: () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const convexDirectory = yield* ConvexDirectory.get;
            const convexFilePath = path.join(convexDirectory, convexFile);

            if (yield* fs.exists(convexFilePath)) {
              yield* fs.remove(convexFilePath);
              yield* logFileChangeIndented("Removed", convexFilePath);
            }
          }),
      }),
    ),
  );
