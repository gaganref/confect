import { OwnedBySomeoneElse, Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import type { Input, InputProps } from "alchemy/Input";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import {
  Resource,
  type ResourceClass,
  type ResourceConstructor,
} from "alchemy/Resource";
import * as Effectable from "effect/Effectable";
import * as Config from "effect/Config";
import * as Result from "effect/Result";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import { PushLock, PushLockError } from "./internal/PushLock.js";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ConvexClient from "./ConvexClient.js";
import {
  DeploymentAccess,
  localLayer as localAccess,
} from "./DeploymentAccess.js";
import type { Providers } from "./Providers.js";
import { checkpointCreate, shouldAdopt } from "./internal/Lifecycle.js";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";

export interface EnvironmentVariablesProps {
  /**
   * Refuse live owned values that differ from both the last write and the
   * desired value. Defaults to `overwrite`.
   */
  readonly driftPolicy?: "overwrite" | "error";
  /**
   * Adopt unowned desired names only when their live values match. Defaults to
   * false.
   */
  readonly adoptMatching?: boolean;
  /**
   * Refuse live names that are neither owned nor desired. Defaults to `ignore`.
   */
  readonly unownedPolicy?: "ignore" | "error";
  /**
   * Share the deployment push lock for checks and writes. Absent by default.
   */
  readonly lock?: { readonly deploymentName: string };
  /**
   * Retry write conflicts only, with 1 to 10 attempts and a delay of 1 to 10000
   * ms. Absent means one attempt.
   */
  readonly retry?: {
    readonly maxAttempts: number;
    readonly delay: Duration.Input;
  };
  /**
   * The deployment's URL. The credential comes from the run's
   * `DeploymentAccess`, so no key is a prop.
   */
  readonly url: string;
  readonly variables: Readonly<
    Record<string, string | Redacted.Redacted<string>>
  >;
}

export interface EnvironmentVariablesAttributes {
  readonly url: string;
  readonly ownedNames: ReadonlyArray<string>;
  readonly variables: Readonly<Record<string, Redacted.Redacted<string>>>;
  readonly originals: Readonly<Record<string, Redacted.Redacted<string>>>;
}

export type EnvironmentVariables = Resource<
  "Convex.EnvironmentVariables",
  EnvironmentVariablesProps,
  EnvironmentVariablesAttributes,
  never,
  Providers
>;
const environmentVariables = Resource<EnvironmentVariables>(
  "Convex.EnvironmentVariables",
);

// Alchemy skips provider reads for fresh resources with unresolved inputs.
export const EnvironmentVariables: ResourceClass<EnvironmentVariables> =
  Object.assign(
    new Proxy(environmentVariables, {
      apply: <PropsReq>(
        target: ResourceClass<EnvironmentVariables>,
        _this: unknown,
        args:
          | [methods: object]
          | [
              id: string,
              props:
                | InputProps<EnvironmentVariablesProps>
                | Effect.Effect<
                    InputProps<EnvironmentVariablesProps>,
                    never,
                    PropsReq
                  >,
            ],
      ) => {
        if (args.length === 1)
          return Object.assign(EnvironmentVariables, args[0]);
        const [id, props] = args;
        return target(
          id,
          (Effect.isEffect(props) ? props : Effect.succeed(props)).pipe(
            Effect.flatMap((options) =>
              Effect.fromResult(validateSafety(options)).pipe(
                Effect.orDie,
                Effect.as({
                  ...options,
                  ...(options.retry === undefined
                    ? {}
                    : { retry: checkedRetry(options.retry) }),
                  ...(options.lock === undefined
                    ? {}
                    : { lock: checkedLock(options.lock) }),
                }),
              ),
            ),
          ),
        );
      },
    }),
    Effectable.Prototype<
      Effect.Effect<ResourceConstructor<EnvironmentVariables>>
    >({
      label: "Resource<Convex.EnvironmentVariables>",
      evaluate: () => Effect.succeed(EnvironmentVariables),
    }),
  );

export class EnvironmentTargetChange extends Schema.TaggedError<
  EnvironmentTargetChange,
  { readonly brand: unique symbol }
>()("EnvironmentTargetChange", { url: Schema.String }) {}

export class EnvironmentVariableDrift extends Schema.TaggedError<
  EnvironmentVariableDrift,
  { readonly brand: unique symbol }
>()("EnvironmentVariableDrift", { variableName: Schema.String }) {
  override get message() {
    return `Environment variable ${this.variableName} differs from its last managed value`;
  }
}

export class EnvironmentVariableUnowned extends Schema.TaggedError<
  EnvironmentVariableUnowned,
  { readonly brand: unique symbol }
>()("EnvironmentVariableUnowned", { variableName: Schema.String }) {
  override get message() {
    return `Environment variable ${this.variableName} is neither owned nor desired`;
  }
}

export class EnvironmentVariablesInvalidOption extends Schema.TaggedError<
  EnvironmentVariablesInvalidOption,
  { readonly brand: unique symbol }
>()("EnvironmentVariablesInvalidOption", {
  option: Schema.Literals(["maxAttempts", "delay", "deploymentName"]),
}) {
  override get message() {
    switch (this.option) {
      case "maxAttempts":
        return "Environment retry maxAttempts must be an integer from 1 to 10";
      case "delay":
        return "Environment retry delay must be from 1 to 10000 milliseconds";
      case "deploymentName":
        return "Environment lock deploymentName must contain lowercase letters or digits separated by single hyphens";
    }
  }
}

type SafetyOptions = {
  readonly retry?: EnvironmentVariablesProps["retry"];
  readonly lock?: EnvironmentVariablesProps["lock"];
};

const validateMaxAttempts = (
  maxAttempts: number,
): Result.Result<void, EnvironmentVariablesInvalidOption> =>
  Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 10
    ? Result.succeed(undefined)
    : Result.fail(
        EnvironmentVariablesInvalidOption.make({ option: "maxAttempts" }),
      );

const validateDelay = (
  delay: Duration.Input,
): Result.Result<Duration.Duration, EnvironmentVariablesInvalidOption> => {
  const parsed = Duration.fromInput(delay);
  return Option.isSome(parsed) &&
    Duration.toMillis(parsed.value) >= 1 &&
    Duration.toMillis(parsed.value) <= 10000
    ? Result.succeed(parsed.value)
    : Result.fail(EnvironmentVariablesInvalidOption.make({ option: "delay" }));
};

const validateDeploymentName = (
  deploymentName: string,
): Result.Result<void, EnvironmentVariablesInvalidOption> =>
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(deploymentName)
    ? Result.succeed(undefined)
    : Result.fail(
        EnvironmentVariablesInvalidOption.make({ option: "deploymentName" }),
      );

const validateSafety = (
  options: Input<SafetyOptions>,
): Result.Result<
  Duration.Duration | undefined,
  EnvironmentVariablesInvalidOption
> =>
  Result.gen(function* () {
    let duration: Duration.Duration | undefined;
    if (
      "retry" in options &&
      options.retry !== undefined &&
      "maxAttempts" in options.retry &&
      "delay" in options.retry
    ) {
      if (isResolved(options.retry.maxAttempts))
        yield* validateMaxAttempts(options.retry.maxAttempts);
      if (isResolved(options.retry.delay))
        duration = yield* validateDelay(options.retry.delay);
    }
    if (
      "lock" in options &&
      options.lock !== undefined &&
      "deploymentName" in options.lock &&
      isResolved(options.lock.deploymentName)
    )
      yield* validateDeploymentName(options.lock.deploymentName);
    return duration;
  });

const checkedInput = <A>(
  input: Exclude<Input<A>, undefined>,
  validate: (
    value: A,
  ) => Result.Result<unknown, EnvironmentVariablesInvalidOption>,
): Exclude<Input<A>, undefined> => {
  const check = (value: A) =>
    Effect.fromResult(validate(value)).pipe(Effect.orDie, Effect.as(value));
  if (Config.isConfig(input)) return input.pipe(Config.mapEffect(check));
  return input;
};

const checkedRetry = (
  input: Exclude<Input<SafetyOptions["retry"]>, undefined>,
): Exclude<Input<SafetyOptions["retry"]>, undefined> => {
  if ("maxAttempts" in input && "delay" in input)
    return {
      ...input,
      maxAttempts: checkedInput(input.maxAttempts, validateMaxAttempts),
      delay: checkedInput(input.delay, validateDelay),
    };
  return checkedInput(input, (retry) => validateSafety({ retry }));
};

const checkedLock = (
  input: Exclude<Input<SafetyOptions["lock"]>, undefined>,
): Exclude<Input<SafetyOptions["lock"]>, undefined> => {
  if ("deploymentName" in input)
    return {
      ...input,
      deploymentName: checkedInput(
        input.deploymentName,
        validateDeploymentName,
      ),
    };
  return checkedInput(input, (lock) => validateSafety({ lock }));
};

const ownershipConflict = (variableName: string) =>
  new OwnedBySomeoneElse({
    message:
      "An existing environment variable requires explicit adoption in a separate resource.",
    resourceType: EnvironmentVariables.Type,
    physicalName: variableName,
  });

const definedVariables = <A>(variables: Readonly<Record<string, A>>) =>
  Rec.filter(variables, (value) => value !== null && value !== undefined);

const optionsForDiff = (
  olds: EnvironmentVariablesProps,
  news: Input<EnvironmentVariablesProps>,
) => {
  if (!("variables" in news))
    return { ...olds, desiredNames: undefined, desiredVariables: undefined };
  const desiredVariables =
    !Output.isExpr(news.variables) &&
    !Effect.isEffect(news.variables) &&
    Predicate.isReadonlyObject(news.variables)
      ? definedVariables<Input<string | Redacted.Redacted<string>>>(
          news.variables,
        )
      : undefined;
  return {
    driftPolicy: isResolved(news.driftPolicy)
      ? news.driftPolicy
      : olds.driftPolicy,
    adoptMatching: isResolved(news.adoptMatching)
      ? news.adoptMatching
      : olds.adoptMatching,
    unownedPolicy: isResolved(news.unownedPolicy)
      ? news.unownedPolicy
      : olds.unownedPolicy,
    lock: isResolved(news.lock) ? news.lock : olds.lock,
    retry: isResolved(news.retry) ? news.retry : olds.retry,
    desiredVariables,
    desiredNames:
      desiredVariables === undefined ? undefined : Rec.keys(desiredVariables),
  };
};

/**
 * @stability unstable
 */
export const provider = Effect.gen(function* () {
  const client = yield* ConvexClient.ConvexClient;
  const access = yield* DeploymentAccess;
  const list = (url: string) =>
    access
      .api(url)
      .pipe(Effect.flatMap((key) => client.listEnvironmentVariables(url, key)));
  const update = (
    url: string,
    changes: ReadonlyArray<ConvexClient.EnvironmentVariableChange>,
  ) =>
    access
      .api(url)
      .pipe(
        Effect.flatMap((key) =>
          client.updateEnvironmentVariables(url, key, changes),
        ),
      );
  const lock = yield* Effect.serviceOption(PushLock);
  const withSafety = Effect.fn("EnvironmentVariables.withSafety")(function* <
    A,
    E,
    R,
  >(
    options: {
      readonly lock?: EnvironmentVariablesProps["lock"];
      readonly retry?: EnvironmentVariablesProps["retry"];
    },
    effect: Effect.Effect<A, E, R>,
  ) {
    const duration = yield* Effect.fromResult(validateSafety(options));
    let attempt = effect;
    if (options.retry !== undefined && duration !== undefined) {
      const { maxAttempts } = options.retry;
      attempt = effect.pipe(
        Effect.retry({
          times: maxAttempts - 1,
          schedule: Schedule.spaced(duration),
          while: (error) =>
            Schema.is(ConvexClient.ConvexApiError)(error) &&
            error.serverCode === "OptimisticConcurrencyControlFailure",
        }),
      );
    }
    if (options.lock === undefined) return yield* attempt;
    if (Option.isNone(lock))
      return yield* PushLockError.make({
        deploymentName: options.lock.deploymentName,
        reason: "configuration",
        missing: "PushLock",
      });
    return yield* lock.value.withLock(options.lock.deploymentName, attempt);
  });
  const redacted = (value: string | Redacted.Redacted<string>) =>
    typeof value === "string" ? Redacted.make(value) : value;
  const valueAt = (
    variables: Readonly<Record<string, Redacted.Redacted<string>>>,
    name: string,
  ) => (Rec.has(variables, name) ? variables[name] : undefined);
  const select = (
    variables: Readonly<Record<string, Redacted.Redacted<string>>>,
    names: ReadonlyArray<string>,
  ) =>
    Rec.fromEntries(
      Arr.flatMap(names, (name) =>
        !Rec.has(variables, name) ? [] : [[name, variables[name]]],
      ),
    );
  const checkDrift = (
    policy: EnvironmentVariablesProps["driftPolicy"],
    output: EnvironmentVariablesAttributes | undefined,
    observed: ConvexClient.EnvironmentVariables,
    desired: Input<EnvironmentVariablesProps["variables"]> | undefined,
  ) => {
    if (policy !== "error" || output === undefined) return Effect.void;
    const desiredVariables =
      Predicate.isReadonlyObject(desired) &&
      !Output.isExpr(desired) &&
      !Effect.isEffect(desired)
        ? desired
        : undefined;
    for (const name of output.ownedNames) {
      const previous = valueAt(output.variables, name);
      const current = valueAt(observed, name);
      const wanted = desiredVariables?.[name];
      if (
        current === undefined &&
        desiredVariables !== undefined &&
        !Rec.has(desiredVariables, name)
      )
        continue;
      if (
        current !== undefined &&
        (desiredVariables === undefined ||
          (wanted !== undefined && !isResolved(wanted)))
      )
        continue;
      if (
        current !== undefined &&
        (typeof wanted === "string" || Redacted.isRedacted(wanted)) &&
        Redacted.value(current) ===
          (typeof wanted === "string" ? wanted : Redacted.value(wanted))
      )
        continue;
      if (previous === undefined && current === undefined) continue;
      if (
        previous === undefined ||
        current === undefined ||
        Redacted.value(previous) !== Redacted.value(current)
      )
        return Effect.fail(
          EnvironmentVariableDrift.make({ variableName: name }),
        );
    }
    return Effect.void;
  };
  const checkUnowned = (
    policy: EnvironmentVariablesProps["unownedPolicy"],
    output: EnvironmentVariablesAttributes | undefined,
    desiredNames: ReadonlyArray<string> | undefined,
    observed: ConvexClient.EnvironmentVariables,
  ) => {
    if (policy !== "error" || desiredNames === undefined) return Effect.void;
    for (const name of Rec.keys(observed)) {
      if (
        output?.ownedNames.includes(name) !== true &&
        !desiredNames.includes(name)
      )
        return Effect.fail(
          EnvironmentVariableUnowned.make({ variableName: name }),
        );
    }
    return Effect.void;
  };
  const service = {
    diff: Effect.fn("EnvironmentVariables.diff")(function* ({
      olds,
      news,
      output,
    }) {
      const options = optionsForDiff(olds, news);
      if (
        output !== undefined &&
        (options.driftPolicy === "error" ||
          options.unownedPolicy === "error" ||
          options.adoptMatching === true)
      ) {
        const observed = yield* list(output.url);
        yield* checkDrift(
          options.driftPolicy,
          output,
          observed,
          options.desiredVariables,
        );
        if (
          options.adoptMatching === true &&
          Predicate.isReadonlyObject(options.desiredVariables) &&
          !Output.isExpr(options.desiredVariables) &&
          !Effect.isEffect(options.desiredVariables)
        ) {
          for (const [name, wanted] of Rec.toEntries(
            options.desiredVariables,
          )) {
            const current = valueAt(observed, name);
            if (
              !output.ownedNames.includes(name) &&
              current !== undefined &&
              (typeof wanted === "string" || Redacted.isRedacted(wanted)) &&
              Redacted.value(current) !==
                (typeof wanted === "string" ? wanted : Redacted.value(wanted))
            )
              return yield* ownershipConflict(name);
          }
        }
        yield* checkUnowned(
          options.unownedPolicy,
          output,
          options.desiredNames,
          observed,
        );
      }
      if (!isResolved(news) || output === undefined) return;
      if (news.url !== output.url)
        return yield* EnvironmentTargetChange.make({
          url: output.url,
        });
      const desired = definedVariables(news.variables);
      const names = Rec.keys(desired);
      if (
        names.length !== output.ownedNames.length ||
        Arr.some(names, (name) => !output.ownedNames.includes(name))
      )
        return { action: "update" };
      const variables = yield* list(news.url);
      for (const [name, value] of Rec.toEntries(desired)) {
        const observed = valueAt(variables, name);
        if (
          observed === undefined ||
          Redacted.value(observed) !== Redacted.value(redacted(value))
        )
          return { action: "update" };
      }
    }),
    read: Effect.fn("EnvironmentVariables.read")(function* ({ olds, output }) {
      const url = output?.url ?? olds.url;
      if (url === undefined) return;
      const observed = yield* list(url);
      yield* checkDrift(
        olds.driftPolicy,
        output,
        observed,
        definedVariables(olds.variables),
      );
      yield* checkUnowned(
        olds.unownedPolicy,
        output,
        Rec.keys(definedVariables(olds.variables)),
        observed,
      );
      const ownedNames =
        output?.ownedNames ?? Rec.keys(definedVariables(olds.variables));
      const variables = select(observed, ownedNames);
      if (output !== undefined)
        return {
          url: output.url,
          ownedNames: output.ownedNames,
          variables,
          originals: output.originals,
        };
      if (Rec.keys(variables).length === 0) return undefined;
      if (olds.adoptMatching === true) {
        for (const [name, value] of Rec.toEntries(variables)) {
          if (
            Redacted.value(value) !==
            Redacted.value(redacted(olds.variables[name]))
          )
            return yield* ownershipConflict(name);
        }
        return undefined;
      }
      return Unowned({
        url,
        ownedNames,
        variables,
        originals: variables,
      });
    }),
    reconcile: Effect.fn("EnvironmentVariables.reconcile")(function* ({
      fqn,
      instanceId,
      news,
      output,
    }) {
      news = { ...news, variables: definedVariables(news.variables) };
      if (output === undefined) yield* checkpointCreate(fqn, instanceId, news);
      if (output !== undefined && output.url !== news.url)
        return yield* EnvironmentTargetChange.make({
          url: output.url,
        });
      const observed = yield* list(news.url);
      yield* checkDrift(news.driftPolicy, output, observed, news.variables);
      yield* checkUnowned(
        news.unownedPolicy,
        output,
        Rec.keys(news.variables),
        observed,
      );
      const ownedNames = Rec.keys(news.variables);
      if (
        output === undefined &&
        news.adoptMatching !== true &&
        (yield* shouldAdopt(fqn))
      ) {
        const variables = select(observed, ownedNames);
        output = {
          url: news.url,
          ownedNames,
          variables,
          originals: variables,
        };
        yield* checkpointCreate(fqn, instanceId, news, output);
      }
      const previousNames = output?.ownedNames ?? [];
      let originals = output?.originals ?? {};
      for (const name of ownedNames) {
        const current = valueAt(observed, name);
        if (previousNames.includes(name) || current === undefined) continue;
        if (
          news.adoptMatching === true &&
          Redacted.value(current) ===
            Redacted.value(redacted(news.variables[name]))
        ) {
          originals = Rec.set(originals, name, current);
          yield* Effect.logInfo(`Adopted environment variable ${name}`);
        } else {
          return yield* ownershipConflict(name);
        }
      }
      if (output === undefined && news.adoptMatching === true) {
        yield* checkpointCreate(fqn, instanceId, news, {
          url: news.url,
          ownedNames,
          variables: select(observed, ownedNames),
          originals,
        } satisfies EnvironmentVariablesAttributes);
      }
      const desired = Rec.fromEntries(
        Arr.map(Rec.toEntries(news.variables), ([name, value]) => [
          name,
          redacted(value),
        ]),
      );
      const changes: Array<{
        name: string;
        value?: Redacted.Redacted<string>;
      }> = [];
      for (const [name, value] of Rec.toEntries(desired)) {
        const current = valueAt(observed, name);
        if (
          current === undefined ||
          Redacted.value(current) !== Redacted.value(value)
        )
          changes.push({ name, value });
      }
      for (const name of previousNames) {
        if (Rec.has(desired, name)) continue;
        const original =
          output !== undefined ? valueAt(output.originals, name) : undefined;
        const current = valueAt(observed, name);
        if (original !== undefined) {
          if (
            current === undefined ||
            Redacted.value(current) !== Redacted.value(original)
          )
            changes.push({ name, value: original });
        } else if (current !== undefined) changes.push({ name });
      }
      if (changes.length > 0) yield* update(news.url, changes);
      return {
        url: news.url,
        ownedNames,
        variables: desired,
        originals: select(originals, ownedNames),
      };
    }),
    delete: Effect.fn("EnvironmentVariables.delete")(function* ({
      olds,
      output,
    }) {
      const observed = yield* list(output.url).pipe(
        Effect.catchTag("ConvexNotFound", () => Effect.void),
      );
      if (observed === undefined) return;
      yield* checkDrift(olds.driftPolicy, output, observed, {});
      yield* checkUnowned(
        olds.unownedPolicy,
        output,
        Rec.keys(definedVariables(olds.variables)),
        observed,
      );
      const changes: Array<{
        name: string;
        value?: Redacted.Redacted<string>;
      }> = [];
      for (const name of output.ownedNames) {
        const original = valueAt(output.originals, name);
        const current = valueAt(observed, name);
        if (original !== undefined) {
          if (
            current === undefined ||
            Redacted.value(current) !== Redacted.value(original)
          )
            changes.push({ name, value: original });
        } else if (current !== undefined) changes.push({ name });
      }
      // Convex refuses an update that unsets a variable the live code requires
      // and applies none of it, so every owned variable stays as it is.
      // Deleting the deployment removes them.
      if (changes.length > 0)
        yield* update(output.url, changes).pipe(
          Effect.catchTag("ConvexNotFound", () => Effect.void),
          Effect.catchIf(
            (error) =>
              error._tag === "ConvexApiError" &&
              error.serverCode === "RequiredEnvironmentVariable",
            () =>
              Effect.logWarning(
                `Left environment variables ${Arr.join(
                  Arr.map(changes, ({ name }) => name),
                  ", ",
                )} in place because Convex refused the update: the deployment's live code requires at least one of them`,
              ),
          ),
        );
    }),
  } satisfies Provider.ProviderServiceInput<EnvironmentVariables>;
  return {
    diff: (input) =>
      withSafety(optionsForDiff(input.olds, input.news), service.diff(input)),
    read: (input) => withSafety(input.olds, service.read(input)),
    reconcile: (input) => withSafety(input.news, service.reconcile(input)),
    delete: (input) => withSafety(input.olds, service.delete(input)),
  } satisfies Provider.ProviderServiceInput<EnvironmentVariables>;
});

/**
 * Under `alchemy dev` variables are managed on the local backend. A backend
 * that is not running keeps its variables in its retained data, and one whose
 * data is gone keeps none, so removing them is skipped rather than failing the
 * apply.
 *
 * @stability unstable
 */
export const localProvider = Effect.map(
  provider,
  (service) =>
    ({
      ...service,
      delete: (input) =>
        service.delete(input).pipe(
          Effect.catchIf(
            (error) =>
              (error._tag === "ConvexApiError" &&
                error.code === "TransportError") ||
              error._tag === "DeploymentAccessRefused",
            () => Effect.void,
          ),
        ),
    }) satisfies Provider.ProviderServiceInput<EnvironmentVariables>,
);

/**
 * @stability unstable
 */
export const layer = Provider.effect(EnvironmentVariables, provider);
/**
 * @stability unstable
 */
export const localLayer = Provider.effect(
  EnvironmentVariables,
  localProvider,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ConvexClient.layer({ mode: "local" }).pipe(
        Layer.provide(FetchHttpClient.layer),
      ),
      localAccess,
    ),
  ),
);
