/**
 * Schemas whose decoded type holds no secret: only a schema in their encoding
 * chain does, so the value on the wire is a secret. Each comes with a wire
 * value that holds `marker` and the decoded value a handler returns for it.
 */
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaTransformation from "effect/SchemaTransformation";

const Secret = Schema.RedactedFromValue(Schema.String);

const release = SchemaTransformation.transform({
  decode: Redacted.value<string>,
  encode: (value: string) => Redacted.make(value),
});

const Released = Secret.pipe(Schema.decodeTo(Schema.String, release));

const ReleasedStruct = Schema.Struct({ token: Secret }).pipe(
  Schema.decodeTo(
    Schema.Struct({ token: Schema.String }),
    SchemaTransformation.transform({
      decode: ({ token }) => ({ token: Redacted.value(token) }),
      encode: ({ token }: { readonly token: string }) => ({
        token: Redacted.make(token),
      }),
    }),
  ),
);

// Two links, with the secret in the first: decoded string, secret, wire string.
const MidChain = Schema.String.pipe(
  Schema.decodeTo(Released, SchemaTransformation.passthrough()),
);

// Two links, with the secret in the last: decoded string, string, wire secret.
const WireEnd = Secret.pipe(
  Schema.decodeTo(
    Schema.String.pipe(
      Schema.decodeTo(Schema.String, SchemaTransformation.passthrough()),
    ),
    release,
  ),
);

// A record whose keys are secrets only through their encoding.
const RecordKey = Schema.Record(Released, Schema.String);

// A plain wire field the middle link turns into a `Schema.Redacted`, which the
// decoded side releases again: the value is a secret between the two links.
const wrapToken = SchemaTransformation.transform({
  decode: ({ token }: { readonly token: string }) => ({
    token: Redacted.make(token),
  }),
  encode: ({ token }: { readonly token: Redacted.Redacted<string> }) => ({
    token: Redacted.value(token),
  }),
});
const unwrapToken = SchemaTransformation.transform({
  decode: ({ token }: { readonly token: Redacted.Redacted<string> }) => ({
    token: Redacted.value(token),
  }),
  encode: ({ token }: { readonly token: string }) => ({
    token: Redacted.make(token),
  }),
});
const throughMiddle = (
  middle: Schema.Codec<any, any>,
): Schema.Codec<any, any> =>
  Schema.Struct({ token: Schema.String }).pipe(
    Schema.decodeTo(
      middle.pipe(
        Schema.decodeTo(
          Schema.Struct({ token: Schema.String }),
          unwrapToken as never,
        ),
      ),
      wrapToken as never,
    ),
  );
const MiddleRedacted = throughMiddle(
  Schema.Struct({ token: Schema.Redacted(Schema.String) }),
);
const MiddleToType = throughMiddle(
  Schema.Struct({ token: Secret }).pipe(Schema.toType),
);
// The middle link is `toType` of a mutual recursion whose second schema holds
// the `Schema.Redacted`.
const MutualA: Schema.Codec<any, any> = Schema.Struct({
  next: Schema.optionalKey(
    Schema.suspend((): Schema.Codec<any, any> => MutualB),
  ),
});
const MutualB: Schema.Codec<any, any> = Schema.Struct({
  token: Schema.Redacted(Schema.String),
  next: Schema.optionalKey(
    Schema.suspend((): Schema.Codec<any, any> => MutualA),
  ),
});
const nextToken =
  (map: (token: any) => any) =>
  ({ next }: { readonly next: { readonly token: unknown } }) => ({
    next: { token: map(next.token) },
  });
const MiddleMutual: Schema.Codec<any, any> = Schema.Struct({
  next: Schema.Struct({ token: Schema.String }),
}).pipe(
  Schema.decodeTo(
    MutualA.pipe(
      Schema.toType,
      Schema.decodeTo(
        Schema.Struct({ next: Schema.Struct({ token: Schema.String }) }),
        SchemaTransformation.transform({
          decode: nextToken((token) => Redacted.value(token)),
          encode: nextToken((token) => Redacted.make(token)),
        }) as never,
      ),
    ),
    SchemaTransformation.transform({
      decode: nextToken((token) => Redacted.make(token)),
      encode: nextToken((token) => Redacted.value(token)),
    }) as never,
  ),
);

export interface Shape {
  readonly name: string;
  readonly schema: Schema.Codec<any, any>;
  readonly wire: (marker: string) => unknown;
}

/**
 * The shapes a function side can take: each encodes to what Convex stores.
 */
export const shapes = (): ReadonlyArray<Shape> => [
  { name: "a secret decoded into a string", schema: Released, wire: (m) => m },
  {
    name: "a struct holding one decoded into another struct",
    schema: ReleasedStruct,
    wire: (m) => ({ token: m }),
  },
  {
    name: "a secret in the middle of an encoding chain",
    schema: MidChain,
    wire: (m) => m,
  },
  {
    name: "a secret at the wire end of an encoding chain",
    schema: WireEnd,
    wire: (m) => m,
  },
  {
    name: "a record keyed by a released secret",
    schema: RecordKey,
    wire: (m) => ({ [m]: "v" }),
  },
  {
    name: "a Schema.Redacted in a middle link",
    schema: MiddleRedacted,
    wire: (m) => ({ token: m }),
  },
  {
    name: "toType of a struct with a secret in a middle link",
    schema: MiddleToType,
    wire: (m) => ({ token: m }),
  },
  {
    name: "toType of a mutual recursion in a middle link",
    schema: MiddleMutual,
    wire: (m) => ({ next: { token: m } }),
  },
];

/**
 * With a flipped secret, whose encoded side is the `Redacted` value itself, for
 * the checks that read only the schema.
 */
export const schemaShapes = (): ReadonlyArray<
  readonly [string, Schema.Codec<any, any>]
> => [
  ...Arr.map(shapes(), ({ name, schema }) => [name, schema] as const),
  ["a flipped secret", Schema.flip(Secret)],
];

// Plain recursive schemas under stacked encodings Effect derives with
// `toEncoded`, which hold no secret.
const binTree: Schema.Codec<any, any> = Schema.Struct({
  left: Schema.optionalKey(
    Schema.suspend((): Schema.Codec<any, any> => binTree),
  ),
  right: Schema.optionalKey(
    Schema.suspend((): Schema.Codec<any, any> => binTree),
  ),
  label: Schema.String,
}).pipe(Schema.encodeKeys({ label: "l" }));
const encodedA: Schema.Codec<any, any> = Schema.Struct({
  b: Schema.optionalKey(Schema.suspend((): Schema.Codec<any, any> => encodedB)),
  x: Schema.String,
}).pipe(Schema.encodeKeys({ x: "xx" }));
const encodedB: Schema.Codec<any, any> = Schema.Struct({
  a: Schema.optionalKey(Schema.suspend((): Schema.Codec<any, any> => encodedA)),
  y: Schema.String,
}).pipe(Schema.encodeKeys({ y: "yy" }));
const wrapped = (inner: Schema.Codec<any, any>) =>
  Schema.Struct({ inner, name: Schema.String }).pipe(
    Schema.encodeKeys({ name: "n" }),
  );

/**
 * Plain recursive schemas a route takes, each under stacked encodings.
 */
export const plainRecursions = (): ReadonlyArray<
  readonly [string, Schema.Codec<any, any>]
> => [
  ["a wrapped recursive binary tree", wrapped(binTree)],
  ["a wrapped mutual recursion", wrapped(encodedA)],
  [
    "a recursion with renamed keys re-encoded",
    binTree.pipe(
      Schema.encode({
        decode: SchemaGetter.passthrough(),
        encode: SchemaGetter.passthrough(),
      }),
    ),
  ],
];
