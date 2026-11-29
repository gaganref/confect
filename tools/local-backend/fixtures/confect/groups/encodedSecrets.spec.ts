import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

// Sides whose decoded type holds no secret: only a schema in their encoding
// chain does, so the value on the wire is a secret and Confect checks the side
// in Convex's place.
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

const sides = <const Name extends string>(
  name: Name,
  value: Schema.Codec<any, any>,
) =>
  [
    FunctionSpec.publicMutation({
      name: `${name}Take`,
      args: () => ({ value }),
      returns: () => Schema.Null,
    }),
    FunctionSpec.publicMutation({
      name: `${name}Give`,
      args: () => ({ value }),
      returns: () => Schema.Struct({ extra: Schema.Unknown, value }),
    }),
  ] as const;

const [releasedTake, releasedGive] = sides("released", Released);
const [structTake, structGive] = sides("struct", ReleasedStruct);
const [midChainTake, midChainGive] = sides("midChain", MidChain);
const [wireEndTake, wireEndGive] = sides("wireEnd", WireEnd);
const [recordTake, recordGive] = sides("record", RecordKey);
const [middleTake, middleGive] = sides("middle", MiddleRedacted);
const [middleToTypeTake, middleToTypeGive] = sides(
  "middleToType",
  MiddleToType,
);
const [mutualTake, mutualGive] = sides("mutual", MiddleMutual);

export default GroupSpec.make()
  .addFunction(releasedTake)
  .addFunction(releasedGive)
  .addFunction(structTake)
  .addFunction(structGive)
  .addFunction(midChainTake)
  .addFunction(midChainGive)
  .addFunction(wireEndTake)
  .addFunction(wireEndGive)
  .addFunction(recordTake)
  .addFunction(recordGive)
  .addFunction(middleTake)
  .addFunction(middleGive)
  .addFunction(middleToTypeTake)
  .addFunction(middleToTypeGive)
  .addFunction(mutualTake)
  .addFunction(mutualGive)
  // Schedules `recordTake` with `marker` as a record key and an extra field,
  // so its job fails on the refusal, and answers the job's ID.
  .addFunction(
    FunctionSpec.publicMutation({
      name: "scheduleRecordTake",
      args: () => ({ marker: Schema.String }),
      returns: () => Schema.String,
    }),
  )
  // A job's state as the binary keeps it, with `state.error` when it failed.
  .addFunction(
    FunctionSpec.publicQuery({
      name: "jobState",
      args: () => ({ id: Schema.String }),
      returns: () =>
        Schema.Struct({
          kind: Schema.String,
          error: Schema.optionalKey(Schema.String),
        }),
    }),
  );
