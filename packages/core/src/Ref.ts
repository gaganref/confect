import * as Result from "effect/Result";
import * as Array from "effect/Array";
import type * as MiddlewareAttachment from "./MiddlewareAttachment.js";
import type {
  DefaultFunctionArgs,
  FunctionReference as ConvexFunctionReference,
  FunctionVisibility,
  PaginationOptions,
  PaginationResult,
} from "convex/server";
import { getFunctionAddress } from "convex/server";
import type { Value } from "convex/values";
import { ConvexError } from "convex/values";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as FunctionProvenance from "./FunctionProvenance.js";
import type * as FunctionSpec from "./FunctionSpec.js";
import * as Lazy from "./Lazy.js";
import * as MiddlewareSpec from "./MiddlewareSpec.js";
import { getFunctionReference } from "./RefInternal.js";
import type * as RuntimeAndFunctionType from "./RuntimeAndFunctionType.js";

export const TypeId = "~@confect/core/Ref";
export type TypeId = typeof TypeId;

export interface Base<
  RuntimeAndFunctionType_ extends RuntimeAndFunctionType.RuntimeAndFunctionType,
  FunctionVisibility_ extends FunctionVisibility,
  Args_ extends DefaultFunctionArgs,
  Returns_,
  Error_ = never,
> {
  readonly [TypeId]: TypeId;
  readonly "~RuntimeAndFunctionType": RuntimeAndFunctionType_;
  readonly "~FunctionVisibility": FunctionVisibility_;
  readonly "~Args": Args_;
  // Concrete call inputs must not narrow across assignments. Erased refs and
  // pagination constraints use index signatures and keep their broad variance.
  readonly "~ArgsVariance"?: string extends keyof Args_
    ? unknown
    : (args: Args_) => void;
  readonly "~Returns": Returns_;
  readonly "~Error": Error_;
  readonly functionType?: RuntimeAndFunctionType_["functionType"];
  readonly convexFunctionName: string;
  readonly reservedArgument?: string;
  /**
   * Preserved for component references and function handles, which have no
   * local name.
   */
  readonly functionReference?: ConvexFunctionReference<any, any>;
}

/**
 * A reference to a single Convex function, as callers see it: the wire name
 * plus the data needed to encode args, decode returns, and decode typed errors.
 * A ref is one of two shapes, keyed by the spec's provenance.
 */
export type Ref<
  RuntimeAndFunctionType_ extends RuntimeAndFunctionType.RuntimeAndFunctionType,
  FunctionVisibility_ extends FunctionVisibility,
  Args_ extends DefaultFunctionArgs,
  Returns_,
  Error_ = never,
> =
  | ConfectRefWithTypes<
      RuntimeAndFunctionType_,
      FunctionVisibility_,
      FunctionProvenance.ArgsFields,
      Args_,
      Returns_,
      Error_
    >
  | ConvexRef<
      RuntimeAndFunctionType_,
      FunctionVisibility_,
      Args_,
      Returns_,
      Error_
    >;

export type ConfectRef<
  RuntimeAndFunctionType_ extends RuntimeAndFunctionType.RuntimeAndFunctionType,
  FunctionVisibility_ extends FunctionVisibility,
  ArgsFields_ extends FunctionProvenance.ArgsFields,
  ReturnsSchema_ extends Schema.Codec<any, any>,
  ErrorSchema_ extends Schema.Codec<any, any> = never,
  MiddlewareError_ = never,
  MiddlewareEncodedError_ = never,
> = ConfectRefWithTypes<
  RuntimeAndFunctionType_,
  FunctionVisibility_,
  ArgsFields_,
  Schema.Struct.Type<ArgsFields_>,
  ReturnsSchema_["Type"],
  ErrorSchema_["Type"] | MiddlewareError_,
  ReturnsSchema_,
  ErrorSchema_,
  ErrorSchema_["Encoded"] | MiddlewareEncodedError_
>;

/**
 * The shape `ConfectRef` is, and the form used while mapping a spec to a ref.
 * Supplying the already derived value types avoids repeatedly expanding
 * `Schema.Struct` for every leaf in a generated ref tree; the `ConfectRef`
 * alias still derives the same values from its fields and schemas.
 *
 * The codecs keep their own types so that a ref's wire encoding stays visible
 * to type-level checks, and `~EncodedError` carries the wire form of every
 * error the function can fail with, middleware included. A ref built from value
 * types alone (`Ref`) has no codecs to keep and erases them.
 *
 * Exported so declaration emit can name it. A type that contains a mapped ref,
 * such as a generated `testing.ts`'s `TestBackend`, prints this interface by
 * reference, and cannot be emitted when the compiler has no name for it.
 */
export interface ConfectRefWithTypes<
  RuntimeAndFunctionType_ extends RuntimeAndFunctionType.RuntimeAndFunctionType,
  FunctionVisibility_ extends FunctionVisibility,
  ArgsFields_ extends FunctionProvenance.ArgsFields,
  Args_ extends DefaultFunctionArgs,
  Returns_,
  Error_,
  ReturnsSchema_ extends Schema.Codec<any, any> = Schema.Codec<any, any>,
  ErrorSchema_ extends Schema.Codec<any, any> = Schema.Codec<any, any>,
  EncodedError_ = any,
> extends Base<
  RuntimeAndFunctionType_,
  FunctionVisibility_,
  Args_,
  Returns_,
  Error_
> {
  readonly _tag: "Confect";
  readonly args: FunctionProvenance.ArgsSchema<ArgsFields_>;
  readonly returns: ReturnsSchema_;
  readonly kind: FunctionProvenance.ConfectKind;
  readonly middlewareSpecs: ReadonlyArray<MiddlewareSpec.AnyMiddlewareSpec>;
  readonly middlewareAttachments: ReadonlyArray<MiddlewareAttachment.MiddlewareAttachment>;
  readonly error?: ErrorSchema_;
  readonly "~EncodedError": EncodedError_;
}

export interface ConvexRef<
  RuntimeAndFunctionType_ extends RuntimeAndFunctionType.RuntimeAndFunctionType,
  FunctionVisibility_ extends FunctionVisibility,
  Args_ extends DefaultFunctionArgs,
  Returns_,
  Error_ = never,
> extends Base<
  RuntimeAndFunctionType_,
  FunctionVisibility_,
  Args_,
  Returns_,
  Error_
> {
  readonly _tag: "Convex";
}

/**
 * A ref's call contract without a visibility requirement. Use this for handlers
 * shared by a component's public ref and its host's internal binding. Args,
 * returns, errors, runtime and function kind remain constrained.
 */
export type Callable<Ref_ extends Any> = Ref<
  GetRuntimeAndFunctionType<Ref_>,
  FunctionVisibility,
  Args<Ref_>,
  Returns<Ref_>,
  Error<Ref_>
>;

export type Any = Ref<any, any, any, any, any>;

/**
 * Recognizes references by their runtime type identity.
 */
export const isRef = (value: unknown): value is Any =>
  Predicate.hasProperty(value, TypeId);

/**
 * Erased Confect-provenance ref used by provenance-specific APIs.
 */
export type AnyConfect = Extract<Any, { readonly _tag: "Confect" }>;

export type AnyInternal = Ref<any, "internal", any, any, any>;

export type AnyPublic = Ref<any, "public", any, any, any>;

export type AnyQuery = Ref<
  RuntimeAndFunctionType.AnyQuery,
  FunctionVisibility,
  any,
  any,
  any
>;

export type AnyPaginatedQuery = AnyQuery &
  Base<
    RuntimeAndFunctionType.AnyQuery,
    FunctionVisibility,
    {
      [key: string]: any;
      paginationOpts: PaginationOptions;
    },
    PaginationResult<any>,
    any
  >;

export type AnyMutation = Ref<
  RuntimeAndFunctionType.AnyMutation,
  FunctionVisibility,
  any,
  any,
  any
>;

export type AnyAction = Ref<
  RuntimeAndFunctionType.AnyAction,
  FunctionVisibility,
  any,
  any,
  any
>;

export type AnyPublicQuery = Ref<
  RuntimeAndFunctionType.AnyQuery,
  "public",
  any,
  any,
  any
>;

export type AnyConfectPublicQuery = Extract<AnyPublicQuery, AnyConfect>;

export type AnyPublicPaginatedQuery = AnyPublicQuery & AnyPaginatedQuery;

/**
 * The item type for a paginated query: the element type of the `page` field of
 * the ref's returns.
 */
export type PaginatedQueryItem<Query extends AnyPublicPaginatedQuery> =
  Returns<Query>["page"][number];

export type AnyConfectPublicPaginatedQuery = AnyConfectPublicQuery &
  AnyPublicPaginatedQuery;

export type AnyPublicMutation = Ref<
  RuntimeAndFunctionType.AnyMutation,
  "public",
  any,
  any,
  any
>;

export type AnyConfectPublicMutation = Extract<AnyPublicMutation, AnyConfect>;

export type AnyPublicAction = Ref<
  RuntimeAndFunctionType.AnyAction,
  "public",
  any,
  any,
  any
>;

export type AnyConfectPublicAction = Extract<AnyPublicAction, AnyConfect>;

export type GetRuntimeAndFunctionType<Ref_> = Ref_ extends {
  readonly "~RuntimeAndFunctionType": infer RuntimeAndFunctionType_ extends
    RuntimeAndFunctionType.RuntimeAndFunctionType;
}
  ? RuntimeAndFunctionType_
  : never;

export type GetRuntime<Ref_> = RuntimeAndFunctionType.GetRuntime<
  GetRuntimeAndFunctionType<Ref_>
>;

export type GetFunctionType<Ref_> = RuntimeAndFunctionType.GetFunctionType<
  GetRuntimeAndFunctionType<Ref_>
>;

export type GetFunctionVisibility<Ref_> = Ref_ extends {
  readonly "~FunctionVisibility": infer FunctionVisibility_;
}
  ? FunctionVisibility_
  : never;

export type Args<Ref_> = Ref_ extends { readonly "~Args": infer Args_ }
  ? Args_
  : never;

/**
 * The field map captured by a Confect-provenance ref.
 */
export type ArgsFields<Ref_> = Ref_ extends {
  readonly _tag: "Confect";
  readonly args: {
    readonly fields: infer ArgsFields_ extends FunctionProvenance.ArgsFields;
  };
}
  ? ArgsFields_
  : never;

/**
 * The assembled args schema carried by a Confect-provenance ref.
 */
export type ArgsSchema<Ref_> = Ref_ extends {
  readonly _tag: "Confect";
  readonly args: infer ArgsSchema_ extends FunctionProvenance.AnyArgsSchema;
}
  ? ArgsSchema_
  : never;

export type OptionalArgs<Ref_ extends Any> = keyof Args<Ref_> extends never
  ? [args?: Args<Ref_>]
  : [args: Args<Ref_>];

export type Returns<Ref_> = Ref_ extends { readonly "~Returns": infer Returns_ }
  ? Returns_
  : never;

/**
 * The returns codec carried by a Confect-provenance ref.
 */
export type ReturnsSchema<Ref_> = Ref_ extends {
  readonly _tag: "Confect";
  readonly returns: infer ReturnsSchema_ extends Schema.Codec<any, any>;
}
  ? ReturnsSchema_
  : never;

/**
 * The wire form of every error a ref can fail with: its function's declared
 * error and its middleware's errors.
 */
export type EncodedError<Ref_> = Ref_ extends {
  readonly "~EncodedError": infer EncodedError_;
}
  ? EncodedError_
  : never;

/**
 * The function's own error codec carried by a Confect-provenance ref; errors
 * contributed by middleware are not part of it.
 */
export type ErrorSchema<Ref_> = Ref_ extends {
  readonly _tag: "Confect";
  readonly error?: infer ErrorSchema_;
}
  ? Extract<ErrorSchema_, Schema.Codec<any, any>>
  : never;

export type Error<Ref_> = Ref_ extends { readonly "~Error": infer Error_ }
  ? Error_
  : never;

export type FunctionReference<Ref_ extends Any> = ConvexFunctionReference<
  GetFunctionType<Ref_>,
  GetFunctionVisibility<Ref_>
>;

/**
 * The ref type of a function spec. Errors from middleware attached to the
 * function are included; pass the errors of middleware attached to its groups
 * as `MiddlewareError` and `MiddlewareEncodedError`.
 */
export type FromFunctionSpec<
  FunctionSpec_ extends FunctionSpec.AnyWithProps,
  MiddlewareError = never,
  MiddlewareEncodedError = never,
> =
  FunctionSpec.GetFunctionVisibility<FunctionSpec_> extends "http"
    ? never
    : FromFunctionSpecHelper<
        FunctionSpec_,
        FunctionSpec.GetRuntimeAndFunctionType<FunctionSpec_>,
        Exclude<FunctionSpec.GetFunctionVisibility<FunctionSpec_>, "http">,
        FunctionSpec.ArgsFields<FunctionSpec_>,
        FunctionSpec.Args<FunctionSpec_>,
        FunctionSpec.Returns<FunctionSpec_>,
        | FunctionSpec.Error<FunctionSpec_>
        | MiddlewareSpec.Error<FunctionSpec.MiddlewareSpecs<FunctionSpec_>>
        | MiddlewareError,
        FunctionSpec.ReturnsSchema<FunctionSpec_>,
        FunctionSpec.ErrorSchema<FunctionSpec_>,
        | FunctionSpec.EncodedError<FunctionSpec_>
        | MiddlewareSpec.EncodedError<
            FunctionSpec.MiddlewareSpecs<FunctionSpec_>
          >
        | MiddlewareEncodedError
      >;

type FromFunctionSpecHelper<
  FunctionSpec_ extends FunctionSpec.AnyWithProps,
  RuntimeAndFunctionType_ extends RuntimeAndFunctionType.RuntimeAndFunctionType,
  FunctionVisibility_ extends FunctionVisibility,
  ArgsFields_ extends FunctionProvenance.ArgsFields,
  Args_ extends DefaultFunctionArgs,
  Returns_,
  Error_,
  ReturnsSchema_ extends Schema.Codec<any, any>,
  ErrorSchema_ extends Schema.Codec<any, any>,
  EncodedError_,
> =
  FunctionSpec_ extends FunctionSpec.WithFunctionProvenance<
    FunctionSpec_,
    FunctionProvenance.AnyConvex
  >
    ? ConvexRef<
        RuntimeAndFunctionType_,
        FunctionVisibility_,
        Args_ extends DefaultFunctionArgs ? Args_ : never,
        Returns_,
        never
      >
    : FunctionSpec_ extends FunctionSpec.WithFunctionProvenance<
          FunctionSpec_,
          FunctionProvenance.AnyConfect
        >
      ? ConfectRefWithTypes<
          RuntimeAndFunctionType_,
          FunctionVisibility_,
          ArgsFields_,
          Args_,
          Returns_,
          Error_,
          ReturnsSchema_,
          ErrorSchema_,
          EncodedError_
        >
      : Ref<
          RuntimeAndFunctionType_,
          FunctionVisibility_,
          Args_,
          Returns_,
          Error_
        >;

export const make = <
  FunctionSpec_ extends FunctionSpec.AnyWithProps,
  GroupMiddlewareSpec_ extends MiddlewareSpec.AnyMiddlewareSpec = never,
>(
  /**
   * The namespace portion of a Convex function name, i.e. the part before the
   * colon. For example, for `myGroupDir/myGroupMod:myFunc` this would be
   * `myGroupDir/myGroupMod`.
   */
  convexFunctionNamespace: string,
  functionSpec: FunctionSpec_,
  groupMiddlewareAttachments: ReadonlyArray<
    MiddlewareAttachment.MiddlewareAttachment<GroupMiddlewareSpec_>
  > = [],
): FromFunctionSpec<
  FunctionSpec_,
  MiddlewareSpec.Error<GroupMiddlewareSpec_>,
  MiddlewareSpec.EncodedError<GroupMiddlewareSpec_>
> => {
  if (functionSpec.functionVisibility === "http") {
    throw new Error(
      `Route "${functionSpec.name}" is served over HTTP and has no Convex function reference`,
    );
  }
  const convexFunctionName = `${convexFunctionNamespace}:${functionSpec.name}`;

  return Match.value(functionSpec.functionProvenance).pipe(
    Match.tag(
      "Convex",
      (): Any =>
        ({
          [TypeId]: TypeId,
          _tag: "Convex",
          functionType: functionSpec.runtimeAndFunctionType.functionType,
          convexFunctionName,
        }) as Any,
    ),
    Match.tag("Confect", (provenance): Any =>
      fromProvenance(
        convexFunctionName,
        provenance,
        [...groupMiddlewareAttachments, ...functionSpec.middlewareAttachments],
        undefined,
        functionSpec.runtimeAndFunctionType.functionType,
        functionSpec.reservedArgument,
      ),
    ),
    Match.exhaustive,
  ) as FromFunctionSpec<
    FunctionSpec_,
    MiddlewareSpec.Error<GroupMiddlewareSpec_>,
    MiddlewareSpec.EncodedError<GroupMiddlewareSpec_>
  >;
};

/**
 * Build a Confect ref that runs with `provenance`'s codecs. Pass
 * `functionReference` when the function has no local name: an installed
 * component's function or a function handle. The ref reads `args`, `returns`
 * and `error` from the provenance on first use, so building it forces no
 * schema.
 */
export const fromProvenance = (
  convexFunctionName: string,
  provenance: FunctionProvenance.AnyConfect,
  middlewareAttachments: ReadonlyArray<MiddlewareAttachment.MiddlewareAttachment>,
  functionReference?: ConvexFunctionReference<any, any>,
  functionType?: "query" | "mutation" | "action",
  reservedArgument?: string,
): AnyConfect => {
  const ref = {
    [TypeId]: TypeId as TypeId,
    _tag: "Confect" as const,
    ...(functionType === undefined ? {} : { functionType }),
    convexFunctionName,
    ...(reservedArgument === undefined ? {} : { reservedArgument }),
    ...(functionReference === undefined ? {} : { functionReference }),
    kind: provenance.kind,
    middlewareAttachments,
    get middlewareSpecs() {
      return Array.map(middlewareAttachments, ({ spec }) => spec);
    },
  };

  Lazy.defineProperty(ref, "args", () => provenance.args);
  Lazy.defineProperty(ref, "returns", () => provenance.returns);
  if ("error" in provenance) {
    Lazy.defineProperty(ref, "error", () => provenance.error);
  }

  return ref as unknown as AnyConfect;
};

export const getConvexFunctionName = (ref: Any): string =>
  ref.convexFunctionName;

/**
 * Adapt a native reference without assigning Confect codecs or typed errors.
 */
export const fromFunctionReference = <
  Type extends "query" | "mutation" | "action",
  Visibility extends FunctionVisibility,
  Args_ extends DefaultFunctionArgs,
  Returns_,
>(
  functionReference: ConvexFunctionReference<Type, Visibility, Args_, Returns_>,
  functionType?: NoInfer<Type>,
): ConvexRef<
  Extract<
    RuntimeAndFunctionType.RuntimeAndFunctionType,
    { readonly runtime: "Convex"; readonly functionType: Type }
  >,
  Visibility,
  Args_,
  Returns_
> => {
  const address = getFunctionAddress(functionReference);
  return {
    [TypeId]: TypeId,
    _tag: "Convex",
    ...(functionType === undefined ? {} : { functionType }),
    convexFunctionName:
      address.name ??
      address.reference ??
      address.functionHandle ??
      "<external function>",
    functionReference,
  } as ConvexRef<
    Extract<
      RuntimeAndFunctionType.RuntimeAndFunctionType,
      { readonly runtime: "Convex"; readonly functionType: Type }
    >,
    Visibility,
    Args_,
    Returns_
  >;
};

export const hasErrorSchema = (ref: Any): boolean =>
  Match.value(ref).pipe(
    Match.tag(
      "Confect",
      (confectRef) =>
        "error" in confectRef ||
        Array.some(
          confectRef.middlewareSpecs,
          (middlewareSpec) => "error" in middlewareSpec,
        ),
    ),
    Match.tag("Convex", () => false),
    Match.exhaustive,
  );

export const encodeArgs = <Ref_ extends Any>(
  ref: Ref_,
  args: Args<Ref_>,
): Effect.Effect<unknown, Schema.SchemaError> =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Schema.encodeEffect(confectRef.args)(args),
    ),
    Match.tag("Convex", () => Effect.succeed(args)),
    Match.exhaustive,
  );

export const decodeReturns = <Ref_ extends Any>(
  ref: Ref_,
  returns: unknown,
): Effect.Effect<Returns<Ref_>, Schema.SchemaError> =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Schema.decodeUnknownEffect(confectRef.returns)(returns),
    ),
    Match.tag("Convex", () => Effect.succeed(returns as Returns<Ref_>)),
    Match.exhaustive,
  );

export const encodeArgsSync = <Ref_ extends Any>(
  ref: Ref_,
  args: Args<Ref_>,
): unknown =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Result.getOrThrow(Schema.encodeResult(confectRef.args)(args)),
    ),
    Match.tag("Convex", () => args),
    Match.exhaustive,
  );

export const decodeArgsSync = <Ref_ extends Any>(
  ref: Ref_,
  encodedArgs: unknown,
): Args<Ref_> =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Result.getOrThrow(
        Schema.decodeUnknownResult(confectRef.args)(encodedArgs),
      ),
    ),
    Match.tag("Convex", () => encodedArgs),
    Match.exhaustive,
  ) as Args<Ref_>;

export const encodeReturnsSync = <Ref_ extends Any>(
  ref: Ref_,
  returns: Returns<Ref_>,
): unknown =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Result.getOrThrow(Schema.encodeResult(confectRef.returns)(returns)),
    ),
    Match.tag("Convex", () => returns),
    Match.exhaustive,
  );

export const decodeReturnsSync = <Ref_ extends Any>(
  ref: Ref_,
  encodedReturns: unknown,
): Returns<Ref_> =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Result.getOrThrow(
        Schema.decodeUnknownResult(confectRef.returns)(encodedReturns),
      ),
    ),
    Match.tag("Convex", () => encodedReturns),
    Match.exhaustive,
  ) as Returns<Ref_>;

const ConvexErrorIdentifier = Symbol.for("ConvexError");

export const isConvexError = (error: unknown): error is ConvexError<Value> =>
  error instanceof ConvexError ||
  (typeof error === "object" &&
    error !== null &&
    ConvexErrorIdentifier in error);

/**
 * Build a callback-style handler that decodes the ref's typed error from a
 * caught `ConvexError`, or else forwards the value to `mapUnknownError`. The
 * fallback is also invoked when the input _is_ a `ConvexError` but the ref
 * doesn't declare a typed-error schema—by definition such a value falls outside
 * the ref's error contract. Useful when adapting non-Effect APIs (e.g. emitter
 * callbacks for streamed subscriptions) to the same error semantics that
 * `runWithCodec` provides.
 */
export const decodeErrorOrElse =
  <Ref_ extends Any, E>(ref: Ref_, mapUnknownError: (error: unknown) => E) =>
  (error: unknown): Error<Ref_> | E => {
    if (isConvexError(error)) {
      const decoded = decodeErrorOption(ref, error.data);
      if (Option.isSome(decoded)) {
        return decoded.value;
      }
    }
    return mapUnknownError(error);
  };

const errorSchemaOf = (ref: Any): Option.Option<Schema.Codec<any, any>> =>
  Match.value(ref).pipe(
    Match.tag("Confect", (confectRef) => {
      const schemas = [
        ...("error" in confectRef && confectRef.error !== undefined
          ? [confectRef.error]
          : []),
        ...MiddlewareSpec.errorSchemas(confectRef.middlewareSpecs),
      ];
      return schemas.length === 0
        ? Option.none<Schema.Codec<any, any>>()
        : Option.some(
            schemas.length === 1 ? schemas[0]! : Schema.Union(schemas),
          );
    }),
    Match.tag("Convex", () => Option.none<Schema.Codec<any, any>>()),
    Match.exhaustive,
  );

/**
 * Decode `encodedError` against the ref's error schema—the function's declared
 * `error` schema unioned with its covering middlewares' error schemas. Returns
 * `None` if the ref declares no typed error at all (Confect ref without an
 * `error` schema and without failing middleware, or a Convex-provenance ref)—by
 * definition there's nothing to decode the value into, and the caller is
 * responsible for deciding what to do (typically: surface the original value as
 * a defect).
 */
export const decodeError = <Ref_ extends Any>(
  ref: Ref_,
  encodedError: unknown,
): Effect.Effect<Option.Option<Error<Ref_>>, Schema.SchemaError> =>
  Option.match(errorSchemaOf(ref), {
    onNone: () => Effect.succeed(Option.none<Error<Ref_>>()),
    onSome: (schema) =>
      Effect.asSome(
        Schema.decodeUnknownEffect(schema)(encodedError),
      ) as Effect.Effect<Option.Option<Error<Ref_>>, Schema.SchemaError>,
  });

/**
 * Synchronous counterpart to `decodeError`. Returns `None` when the value is
 * not this ref's typed error—either because the ref declares no `error` schema,
 * or because `encodedError` doesn't match the one it declares.
 *
 * The second case is reachable in normal operation: Convex raises its own
 * `ConvexError`s (an `InvalidCursor` pagination error, for instance), and those
 * never match a user-declared error schema. Callers pair this with a fallback
 * that surfaces the original error, so failing to decode must not throw—a
 * `ParseError` here would replace the real error with an opaque one and lose
 * the only useful diagnostic. Hence the `Option` suffix rather than `Sync`,
 * matching `Schema.decodeUnknownOption`: the sibling `*Sync` helpers in this
 * module all throw on a parse failure, and this one deliberately doesn't.
 */
export const decodeErrorOption = <Ref_ extends Any>(
  ref: Ref_,
  encodedError: unknown,
): Option.Option<Error<Ref_>> =>
  Option.flatMap(
    errorSchemaOf(ref),
    (schema) =>
      Schema.decodeUnknownOption(schema)(encodedError) as Option.Option<
        Error<Ref_>
      >,
  );

const missingPaginatedProvenanceError = (ref: Any) =>
  new globalThis.Error(
    `Paginated query ref "${getConvexFunctionName(ref)}" was not built with ` +
      "`FunctionSpec.publicPaginatedQuery` (or `FunctionSpec.internalPaginatedQuery`). " +
      "Paginated encoding and decoding require the user-args and item schemas " +
      "those constructors store. Define the function as, e.g.:\n\n" +
      "  FunctionSpec.publicPaginatedQuery({\n" +
      '    name: "...",\n' +
      "    args: () => ({ ... }), // optional; without paginationOpts\n" +
      "    item: () => ItemSchema,\n" +
      "  })",
  );

const paginatedKind = (ref: AnyConfect): FunctionProvenance.Paginated =>
  Match.value(ref.kind).pipe(
    Match.tag("Paginated", (kind) => kind),
    Match.tag("Standard", () => {
      throw missingPaginatedProvenanceError(ref);
    }),
    Match.exhaustive,
  );

/**
 * Encode the args of a paginated query ref via its user-args
 * schema—`paginationOpts` is excluded, since the pagination protocol fields are
 * managed by the client (e.g. `usePaginatedQuery` from `convex/react`), not by
 * the caller. Requires a ref built with `FunctionSpec.publicPaginatedQuery` (or
 * `internalPaginatedQuery`).
 */
export const encodePaginatedQueryArgsSync = <
  Ref_ extends AnyPublicPaginatedQuery,
>(
  ref: Ref_,
  args: Omit<Args<Ref_>, "paginationOpts">,
): unknown =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Result.getOrThrow(
        Schema.encodeUnknownResult(paginatedKind(confectRef).userArgs)(args),
      ),
    ),
    Match.tag("Convex", () => args),
    Match.exhaustive,
  );

/**
 * Decode a page of a paginated query's results via the ref's item schema.
 * Requires a ref built with `FunctionSpec.publicPaginatedQuery` (or
 * `internalPaginatedQuery`).
 */
export const decodePaginationPageSync = <Ref_ extends AnyPublicPaginatedQuery>(
  ref: Ref_,
  encodedPage: unknown,
): Returns<Ref_>["page"] =>
  Match.value<Any>(ref).pipe(
    Match.tag("Confect", (confectRef) =>
      Result.getOrThrow(
        Schema.decodeUnknownResult(paginatedKind(confectRef).page)(encodedPage),
      ),
    ),
    Match.tag("Convex", () => encodedPage),
    Match.exhaustive,
  ) as Returns<Ref_>["page"];

/**
 * Encode args via the ref's args schema, invoke `call`, decode returns via the
 * ref's returns schema, and translate any thrown `ConvexError` into the ref's
 * typed error. Anything else the Promise rejects with—network failures,
 * server-side runtime errors, validation failures, etc.—is passed to
 * `mapUnknownError` to be turned into a typed `E`, or surfaced as a defect when
 * no handler is provided.
 */
export const runWithCodec = Effect.fnUntraced(function* <
  Ref_ extends Any,
  E = never,
>(
  ref: Ref_,
  args: Args<Ref_>,
  call: (
    functionReference: FunctionReference<Ref_>,
    encodedArgs: unknown,
  ) => PromiseLike<unknown>,
  mapUnknownError?: (error: unknown) => E,
): Effect.fn.Return<Returns<Ref_>, E | Error<Ref_> | Schema.SchemaError> {
  const functionReference = getFunctionReference(ref);
  const invoke = (
    encodedArgs: unknown,
  ): Effect.Effect<unknown, Error<Ref_> | E> =>
    Effect.tryPromise({
      try: () => Promise.resolve(call(functionReference, encodedArgs)),
      catch: (error): Error<Ref_> | E => {
        if (isConvexError(error)) {
          const decoded = decodeErrorOption(ref, error.data);
          if (Option.isSome(decoded)) {
            return decoded.value;
          }
        }
        if (mapUnknownError !== undefined) {
          return mapUnknownError(error);
        }
        throw error;
      },
    });

  const encodedArgs = yield* encodeArgs(ref, args);
  const encodedReturns = yield* invoke(encodedArgs);
  return yield* decodeReturns(ref, encodedReturns);
});
