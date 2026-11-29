import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  actionGeneric,
  type DefaultFunctionArgs,
  type FunctionVisibility,
  internalActionGeneric,
} from "convex/server";
import type { Effect } from "effect";
import type { Schema } from "effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import type * as DatabaseSchema from "./DatabaseSchema.js";
import * as RegisteredFunction from "./RegisteredFunction.js";
import * as FunctionRegistryItem from "./FunctionRegistryItem.js";
import * as ResolvedMiddleware from "./ResolvedMiddleware.js";
import * as GroupRegistry from "./GroupRegistry.js";
import * as PushCheck from "./PushCheck.js";
import * as Arr from "effect/Array";
import type * as GroupSpec from "@confect/core/GroupSpec";
import type * as GroupImpl from "./GroupImpl.js";
import type * as RegisteredFunctions from "./RegisteredFunctions.js";
import { markActionRuntime } from "./internal/actionRuntime.js";
import * as Hook from "./internal/definitionHook.js";
import { mapLeaves } from "./internal/utils.js";

export const buildForGroup = <Group extends GroupSpec.AnyWithProps>(
  databaseSchema: DatabaseSchema.AnyWithProps,
  groupLayer: Layer.Layer<GroupImpl.GroupImpl<"Finalized">>,
): RegisteredFunctions.RegisteredFunctionsForGroupSpec<Group> => {
  const { functionRegistryItems, middlewareRegistryItems, observability } =
    GroupRegistry.make(groupLayer);
  return mapLeaves<FunctionRegistryItem.AnyWithProps, RegisteredFunction.Any>(
    FunctionRegistryItem.convexFunctions(
      functionRegistryItems as FunctionRegistryItem.Items,
    ),
    FunctionRegistryItem.isFunctionRegistryItem,
    (item, path) =>
      Match.value(item).pipe(
        Match.tag("Convex", (raw) =>
          PushCheck.guardCopy(
            raw.handler,
            databaseSchema,
            Arr.join(path, "."),
            raw,
          ),
        ),
        Match.tag("Confect", (confect) =>
          make(
            databaseSchema,
            confect,
            ResolvedMiddleware.resolve(confect, middlewareRegistryItems),
            observability,
          ),
        ),
        Match.exhaustive,
      ),
  ) as RegisteredFunctions.RegisteredFunctionsForGroupSpec<Group>;
};

export const make = (
  databaseSchema: DatabaseSchema.AnyWithProps,
  item: FunctionRegistryItem.ConfectFunctionRegistryItem,
  resolvedMiddlewares: ReadonlyArray<ResolvedMiddleware.ResolvedMiddleware> = [],
  observability?: Layer.Layer<never>,
): RegisteredFunction.Any => {
  const visibility = FunctionRegistryItem.convexVisibility(item);
  const genericFunction = Match.value(visibility).pipe(
    Match.when("public", () => actionGeneric),
    Match.when("internal", () => internalActionGeneric),
    Match.exhaustive,
  );

  const registered = markActionRuntime(
    genericFunction(
      Hook.apply(
        visibility,
        RegisteredFunction.toConvexDefinition(
          nodeActionFunction(databaseSchema, {
            name: item.name,
            reservedArgument: item.reservedArgument,
            observability,
            functionVisibility: visibility,
            args: item.args,
            returns: item.returns,
            error: item.error,
            handler: item.handler,
            resolvedMiddlewares,
          }),
        ),
      ),
    ),
    true,
  );
  return PushCheck.guardMade(registered, databaseSchema, item.name, item);
};

const nodeActionFunction = <
  DatabaseSchema_ extends DatabaseSchema.AnyWithProps,
  Args,
  ConvexArgs extends DefaultFunctionArgs,
  Returns,
  ConvexReturns,
  E,
>(
  databaseSchema: DatabaseSchema_,
  {
    name,
    functionVisibility,
    args,
    returns,
    error,
    handler,
    resolvedMiddlewares,
    observability,
    reservedArgument,
  }: {
    name: string;
    reservedArgument?: string | undefined;
    functionVisibility: FunctionVisibility;
    args: Schema.Codec<Args, ConvexArgs>;
    returns: Schema.Codec<Returns, ConvexReturns>;
    error: Schema.Codec<any, any> | undefined;
    handler: (
      a: Args,
    ) => Effect.Effect<
      Returns,
      E,
      | RegisteredFunction.ActionServices<DatabaseSchema_>
      | NodeServices.NodeServices
    >;
    resolvedMiddlewares: ReadonlyArray<ResolvedMiddleware.ResolvedMiddleware>;
    observability?: Layer.Layer<never> | undefined;
  },
) =>
  RegisteredFunction.actionFunctionBase({
    scope: databaseSchema.target.scope,
    name,
    functionVisibility,
    args,
    returns,
    error,
    handler,
    resolvedMiddlewares,
    observability,
    reservedArgument,
    createLayer: (ctx) =>
      Layer.mergeAll(
        RegisteredFunction.actionLayer(databaseSchema, ctx),
        NodeServices.layer,
      ),
  });
