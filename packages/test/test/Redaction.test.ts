// oxlint-disable effecttsgo/async-function -- The fixtures are plain Convex functions, which are async as product code is.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A hand-marked snapshot needs the SHA-256 its header names.
import { createHash } from "node:crypto";
import * as Util from "node:util";
import { processError } from "@vitest/utils/error";
import * as FunctionSpec from "@confect/core/FunctionSpec";
import * as Table from "@confect/core/Table";
import * as DatabaseSchema from "@confect/server/DatabaseSchema";
import * as FunctionRegistryItem from "@confect/server/FunctionRegistryItem";
import * as RegisteredConvexFunction from "@confect/server/RegisteredConvexFunction";
import { describe, expect, it } from "@effect/vitest";
import {
  actionGeneric,
  cronJobs,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type GenericMutationCtx,
} from "convex/server";
import { convexToJson, v, type Value } from "convex/values";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { convexTest, type KernelControls } from "../src/internal/ConvexTest";
import * as Execution from "../src/internal/Execution";
import * as Invocation from "../src/internal/Invocation";
import * as Redaction from "../src/internal/Redaction";
import type * as Subscriptions from "../src/internal/Subscriptions";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
import * as Json from "../src/internal/Json";
import { inlineSources } from "./fixtures/inlineSources";

// Each canary reaches the kernel by one route: a handler argument it never
// stores, a stored row, a test provider's answer.
const argumentCanary = "canary-argument-7f3a9c2e";
const openedCanary = "canary-opened-0d4be771";
const rowCanary = "canary-row-51e0b2aa";
const providerCanary = "canary-provider-c48d1190";
const canaries = [argumentCanary, openedCanary, rowCanary, providerCanary];

// Each later canary reaches an artifact by one of the routes a review found.
const bareCanary = "canary-bare-3e81d0c2";
const frozenCanary = "canary-frozen-a5b7f913";
const failingCanary = "canary-failing-6c02e4d8";
const compoundCanary = "canary-compound-90ab1f37";
const reusedCanary = "canary-reused-41d8e2b6";
const deepCanary = "canary-deep-7e3c5a01";
const unionCanary = "canary-union-b2f6d48e";
const indexCanary = "canary-index-c9e04a75";
const cycleCanary = "canary-cycle-2f9b61e4";
const deepIndexCanary = "canary-deep-index-8a3c07d5";

const Token = Schema.RedactedFromValue(Schema.String);

// A secret whose value is an object, so its canary sits beneath it.
const Credential = Schema.RedactedFromValue(
  Schema.Struct({ user: Schema.String, key: Schema.String }),
);

// One suspended schema reused at two fields, and a recursive one.
const Inner = Schema.suspend(() => Schema.Struct({ key: Token }));
interface Tree {
  readonly secret: string;
  readonly children: ReadonlyArray<Tree>;
}
const Tree: Schema.Codec<any, Tree> = Schema.Struct({
  secret: Token,
  children: Schema.Array(Schema.suspend(() => Tree)),
});

// A tree whose token sits under a suspension reused down an index path.
const Node: Schema.Codec<any, any> = Schema.Struct({
  token: Token,
  child: Schema.optional(Schema.suspend(() => Node)),
});

// Two union members that share a secret field.
const Either = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("a"), token: Token }),
  Schema.Struct({
    kind: Schema.Literal("b"),
    token: Token,
    note: Schema.String,
  }),
]);

// The app's Confect schema marks each account's token secret. The kernel reads
// the secret node from it, not from the Convex validators.
const databaseSchema = DatabaseSchema.make({
  accounts: Table.make(() =>
    Schema.Struct({ name: Schema.String, token: Token }),
  )("accounts"),
  notes: Table.make(() => Schema.Struct({ text: Schema.String }))("notes"),
  trees: Table.make(() => Schema.Struct({ data: Node }))("trees"),
  links: Table.make(() => Schema.Struct({ target: Token }))("links"),
  vault: Table.make(() =>
    Schema.Struct({
      label: Schema.String,
      credential: Credential,
      either: Either,
    }),
  )("vault"),
});

const functions = {
  "app:open": {
    args: () => Schema.Struct({ name: Schema.String, token: Token }),
  },
  "app:refuse": { args: () => Schema.Struct({ token: Token }) },
  "app:rotate": { args: () => Schema.Struct({ token: Token }) },
  "app:accounts": {
    returns: () =>
      Schema.Array(Schema.Struct({ name: Schema.String, token: Token })),
  },
  "app:throwBare": { args: () => Schema.Struct({ token: Token }) },
  "app:throwFrozen": { args: () => Schema.Struct({ token: Token }) },
  "app:store": {
    args: () => Schema.Struct({ credential: Credential, either: Either }),
  },
  "app:credentials": {
    returns: () =>
      Schema.Array(
        Schema.Struct({ label: Schema.String, credential: Credential }),
      ),
  },
  "app:throwCycle": { args: () => Schema.Struct({ token: Token }) },
  "app:issue": { returns: () => Schema.Struct({ token: Token }) },
  "app:nested": {
    args: () => Schema.Struct({ a: Inner, b: Inner, tree: Tree }),
  },
};

const app = {
  open: makeFunctionReference<"mutation", { name: string; token: string }>(
    "app:open",
  ),
  refuse: makeFunctionReference<"mutation", { token: string }>("app:refuse"),
  rotate: makeFunctionReference<"mutation", { token: string }>("app:rotate"),
  copy: makeFunctionReference<"mutation">("app:copy"),
  connect: makeFunctionReference<"action">("app:connect"),
  accounts: makeFunctionReference<
    "query",
    {},
    Array<{ name: string; token: string }>
  >("app:accounts"),
  notes: makeFunctionReference<"query", {}, Array<string>>("app:notes"),
  throwBare: makeFunctionReference<"mutation", { token: string }>(
    "app:throwBare",
  ),
  throwFrozen: makeFunctionReference<"mutation", { token: string }>(
    "app:throwFrozen",
  ),
  failing: makeFunctionReference<"query">("app:failing"),
  store: makeFunctionReference<"mutation", { credential: any; either: any }>(
    "app:store",
  ),
  credentials: makeFunctionReference<"query">("app:credentials"),
  nested: makeFunctionReference<"mutation", { a: any; b: any; tree: any }>(
    "app:nested",
  ),
  findByToken: makeFunctionReference<"mutation", { token: string }>(
    "app:findByToken",
  ),
  byToken: makeFunctionReference<"query", { token: string }>("app:byToken"),
  throwCycle: makeFunctionReference<"mutation", { token: string }>(
    "app:throwCycle",
  ),
  issue: makeFunctionReference<"mutation", {}, { token: string }>("app:issue"),
  findDeep: makeFunctionReference<"mutation", { token: string }>(
    "app:findDeep",
  ),
};

class Provider extends Context.Service<
  Provider,
  { readonly token: () => string }
>()("@confect/test/test/Redaction.test/Provider") {}

const modules = {
  "_generated/server.ts": () => Promise.resolve({}),
  "app.ts": () =>
    Promise.resolve({
      open: mutationGeneric({
        args: { name: v.string(), token: v.string() },
        handler: async (ctx, { name, token }) => {
          await ctx.db.insert("accounts", { name, token });
          await ctx.scheduler.runAfter(1000, app.rotate, { token });
          return null;
        },
      }),
      refuse: mutationGeneric({
        args: { token: v.string() },
        handler: (_ctx, { token }) => {
          throw new Error(`the token ${token} is refused`);
        },
      }),
      rotate: mutationGeneric({
        args: { token: v.string() },
        handler: (ctx, { token }) =>
          ctx.db.insert("notes", {
            text: `rotated ${canaries.includes(token) ? "raw" : "marked"}`,
          }),
      }),
      copy: mutationGeneric({
        args: {},
        handler: async (ctx) => {
          const account = await ctx.db.query("accounts").first();
          return ctx.db.insert("notes", { text: `copied ${account!.token}` });
        },
      }),
      connect: actionGeneric({
        args: {},
        handler: async (ctx) => {
          const provider = Context.get(
            Invocation.current()!.services as Context.Context<Provider>,
            Provider,
          );
          const token = provider.token();
          await ctx.runMutation(app.open, { name: "provider", token });
          throw new Error(`the provider answered ${token}`);
        },
      }),
      accounts: queryGeneric({
        args: {},
        handler: (ctx) =>
          ctx.db
            .query("accounts")
            .collect()
            .then((accounts) =>
              Arr.map(accounts, ({ name, token }) => ({ name, token })),
            ),
      }),
      throwBare: mutationGeneric({
        args: { token: v.string() },
        handler: (_ctx, { token }) => {
          throw `bare ${token}`;
        },
      }),
      throwFrozen: mutationGeneric({
        args: { token: v.string() },
        handler: (_ctx, { token }) => {
          throw Object.freeze(new Error(`frozen ${token}`));
        },
      }),
      failing: queryGeneric({
        args: {},
        handler: async (ctx) => {
          const accounts = await ctx.db.query("accounts").collect();
          const failing = Option.getOrUndefined(
            Arr.findFirst(accounts, ({ name }) => name === "fail"),
          );
          if (failing !== undefined)
            throw new Error(`failing on ${failing.token}`);
          return accounts.length;
        },
      }),
      store: mutationGeneric({
        args: { credential: v.any(), either: v.any() },
        handler: (ctx, { credential, either }) =>
          ctx.db.insert("vault", { label: "stored", credential, either }),
      }),
      credentials: queryGeneric({
        args: {},
        handler: (ctx) =>
          ctx.db
            .query("vault")
            .collect()
            .then((rows) =>
              Arr.map(rows, ({ label, credential }) => ({ label, credential })),
            ),
      }),
      nested: mutationGeneric({
        args: { a: v.any(), b: v.any(), tree: v.any() },
        handler: (_ctx, { a, b, tree }) => {
          throw new Error(
            `nested ${a.key} ${b.key} ${tree.children[0].secret}`,
          );
        },
      }),
      findByToken: mutationGeneric({
        args: { token: v.string() },
        handler: async (ctx, { token }) => {
          await ctx.db
            .query("accounts")
            .withIndex("by_token", (q) => q.eq("token", token))
            .first();
          return null;
        },
      }),
      throwCycle: mutationGeneric({
        args: { token: v.string() },
        handler: (_ctx, { token }) => {
          const error = new Error(`cyclic ${token}`) as Error & {
            cause?: unknown;
          };
          error.cause = error;
          throw error;
        },
      }),
      issue: mutationGeneric({
        args: {},
        // "ab" is too short for the string backstop, so only the declared
        // return shape marks it.
        handler: () => Promise.resolve({ token: "ab" }),
      }),
      findDeep: mutationGeneric({
        args: { token: v.string() },
        handler: async (ctx, { token }) => {
          await ctx.db
            .query("trees")
            .withIndex("by_deep", (q) => q.eq("data.child.child.token", token))
            .first();
          return null;
        },
      }),
      byToken: queryGeneric({
        args: { token: v.string() },
        handler: (ctx, { token }) =>
          ctx.db
            .query("accounts")
            .withIndex("by_token", (q) => q.eq("token", token))
            .first(),
      }),
      notes: queryGeneric({
        args: {},
        handler: (ctx) =>
          ctx.db
            .query("notes")
            .collect()
            .then((notes) => Arr.map(notes, ({ text }) => text)),
      }),
    }),
};

const convexSchema = defineSchema({
  accounts: defineTable({ name: v.string(), token: v.string() }).index(
    "by_token",
    ["token"],
  ),
  notes: defineTable({ text: v.string() }),
  links: defineTable({ target: v.string() }),
  trees: defineTable({ data: v.any() }).index("by_deep", [
    "data.child.child.token",
  ]),
  vault: defineTable({
    label: v.string(),
    credential: v.any(),
    either: v.any(),
  }),
});

const runtime = {
  now: () => 1_767_225_600_000,
  commitTs: (version: number) => 1_000n + BigInt(version),
};

/**
 * The shim's controls with convex-test's `run`, which writes as a mutation
 * does.
 */
type Backend = KernelControls & {
  readonly run: <A>(
    handler: (ctx: GenericMutationCtx<any>) => Promise<A>,
  ) => Promise<A>;
};

const policy = () =>
  Redaction.policy({
    tables: { "": Redaction.tablesOf(databaseSchema) },
    functions: { "": functions },
  });

const backend = (): Backend =>
  convexTest({
    schema: convexSchema,
    modules,
    sources: inlineSources(modules),
    runtime,
    redaction: policy(),
  });

const provider: Invocation.World = {
  name: "provider",
  services: Context.make(Provider, { token: () => providerCanary }),
  clock: () => runtime.now(),
  random: () => 0.5,
};

const call = <A>(thunk: () => Promise<A>) => Effect.promise(thunk);
const failure = (thunk: () => Promise<unknown>) =>
  call(() =>
    thunk().then(
      () => null,
      (error: unknown) => error,
    ),
  );

/**
 * A failure report as a test runner prints it: the message, the stack and the
 * error's data.
 */
const report = (error: unknown): string => {
  const { message, stack, data } = error as {
    message: string;
    stack?: string;
    data?: Value;
  };
  return `${message}\n${stack ?? ""}\n${Json.stringify(convexToJson(data ?? null))}`;
};

/**
 * A report of anything thrown, as a runner prints it.
 */
const thrownText = (thrown: unknown): string =>
  typeof thrown === "object" && thrown !== null
    ? report(thrown)
    : String(thrown);

const causeText = (because: Subscriptions.Invalidation): string =>
  because.kind === "commit"
    ? Json.stringify(
        convexToJson({
          ...because.change,
          before: because.change.before as Value,
          after: because.change.after as Value,
        } as unknown as Value),
      )
    : Json.stringify(because);

const outcomeText = (outcome: Execution.Outcome): string =>
  outcome._tag === "returned"
    ? Json.stringify(convexToJson(outcome.value))
    : report(outcome.error);

/**
 * Plant every canary, then gather each artifact the kernel writes: the snapshot
 * export, the failure reports and the subscription diff.
 */
const plant = (t: Backend) =>
  Effect.gen(function* () {
    const subscription = yield* call(() =>
      t.subscriber().subscribe(app.accounts, {}),
    );
    yield* call(() =>
      t.mutation(app.open, { name: "opened", token: openedCanary }),
    );
    const refused = yield* failure(() =>
      t.mutation(app.refuse, { token: argumentCanary }),
    );
    yield* call(() =>
      t.run((ctx) =>
        ctx.db.insert("accounts", { name: "row", token: rowCanary }),
      ),
    );
    const readBack = yield* failure(() =>
      t.run(async (ctx) => {
        const rows = await ctx.db.query("accounts").collect();
        throw new Error(
          `stored ${pipe(
            rows,
            Arr.map((row: any) => row.token),
            Arr.join(", "),
          )}`,
        );
      }),
    );
    const connected = yield* failure(() =>
      Invocation.bind(
        Invocation.fresh(provider, "", {
          ip: null,
          userAgent: null,
          requestId: "provider-request",
          scheduledFunctionId: null,
        }),
        () => t.action(app.connect, {}),
      ),
    );
    yield* call(() => t.mutation(app.copy, {}));
    const transitions = yield* call(() => t.refresh());
    return {
      subscription,
      snapshot: new TextDecoder().decode(t.exportSnapshot()),
      failures: Arr.map([refused, readBack, connected], report),
      diff: pipe(
        transitions,
        Arr.map(
          ({ from, to, because }) =>
            `${outcomeText(from)}\n${outcomeText(to)}\n${causeText(because)}`,
        ),
        Arr.join("\n"),
      ),
    };
  });

describe("redaction", () => {
  it.effect(
    "no canary planted through a handler argument, a stored row or a provider answer reaches the snapshot, a failure report or a diff, each of which carries a marker in its place",
    () =>
      Effect.gen(function* () {
        const { snapshot, failures, diff } = yield* plant(backend());
        const artifacts: Record<string, string> = {
          snapshot,
          diff,
          ...Rec.fromEntries(
            Arr.map(failures, (text, i) => [`failure report ${i + 1}`, text]),
          ),
        };
        for (const [name, text] of Rec.toEntries(artifacts)) {
          for (const canary of canaries) {
            expect(
              pipe(text, Str.includes(canary)),
              `${canary} in ${name}`,
            ).toBe(false);
          }
        }
        expect(snapshot).toContain(`"${Redaction.markerKey}"`);
        expect(diff).toContain(Redaction.marker);
        for (const text of failures) expect(text).toContain(Redaction.marker);
      }),
  );

  it.effect(
    "the replay state keeps the raw values: a subscription reads them, and a restore given the kept secrets runs the job with them and exports the same bytes",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const { subscription, snapshot } = yield* plant(t);
        const current = subscription.current().outcome;
        if (current._tag !== "returned") throw current.error;
        expect(
          Arr.map(
            current.value as Array<{ token: string }>,
            ({ token }) => token,
          ),
        ).toEqual([openedCanary, rowCanary, providerCanary]);

        const restored = backend();
        yield* call(() =>
          restored.restoreSnapshot(new TextEncoder().encode(snapshot), {
            worlds: [provider],
            secrets: t.secrets(),
          }),
        );
        expect(new TextDecoder().decode(restored.exportSnapshot())).toBe(
          snapshot,
        );
        expect(
          (yield* call(() => restored.query(app.accounts, {}))).map(
            ({ token }: { token: string }) => token,
          ),
        ).toEqual([openedCanary, rowCanary, providerCanary]);
        yield* call(() => restored.advance(1000));
        const callResult = yield* call(() => restored.query(app.notes, {}));
        expect(callResult).toEqual([
          `copied ${openedCanary}`,
          "rotated raw",
          "rotated raw",
        ]);
      }),
  );

  it.effect(
    "a snapshot that marks secrets refuses to restore without them",
    () =>
      Effect.gen(function* () {
        const { snapshot } = yield* plant(backend());
        const restored = backend();
        const failureResult = yield* failure(() =>
          restored.restoreSnapshot(new TextEncoder().encode(snapshot), {
            worlds: [provider],
          }),
        );
        expect(failureResult).toMatchObject({ _tag: "SnapshotSecretMissing" });
        const callResult = yield* call(() => restored.query(app.accounts, {}));
        expect(callResult).toEqual([]);
      }),
  );

  it.effect(
    "a value under a secret node is marked through structs, optional fields, arrays, records, unions, tuples, a suspension reused at two fields and a recursive value, and nowhere else",
    () =>
      Effect.sync(() => {
        const secrets = new Redaction.Secrets();
        const shape = Schema.Struct({
          plain: Schema.String,
          token: Token,
          maybe: Schema.optional(Token),
          list: Schema.Array(Schema.Struct({ key: Token })),
          byName: Schema.Record(Schema.String, Token),
          either: Schema.Union([Schema.Finite, Token]),
          pair: Schema.Tuple([Schema.String, Token]),
          wrapped: Schema.Redacted(Schema.String),
          a: Inner,
          b: Inner,
          tree: Tree,
          overlap: Either,
        }).ast;
        const value = {
          plain: "plain",
          token: "t",
          maybe: "m",
          list: [{ key: "k1" }, { key: "k2" }],
          byName: { x: "r" },
          either: 7,
          pair: ["first", "second"],
          wrapped: "w",
          a: { key: "a" },
          b: { key: "b" },
          tree: {
            secret: "root",
            children: [{ secret: "child", children: [] }],
          },
          overlap: { kind: "b", token: "o", note: "n" },
        };
        const at = (raw: string) => ({
          [Redaction.markerKey]: secrets.keep(raw),
        });
        expect(Redaction.mark(value, [{ at: [], shape }], secrets)).toEqual({
          plain: "plain",
          token: at("t"),
          maybe: at("m"),
          list: [{ key: at("k1") }, { key: at("k2") }],
          byName: { x: at("r") },
          either: 7,
          pair: ["first", at("second")],
          wrapped: at("w"),
          a: { key: at("a") },
          b: { key: at("b") },
          tree: {
            secret: at("root"),
            children: [{ secret: at("child"), children: [] }],
          },
          overlap: { kind: "b", token: at("o"), note: "n" },
        });
      }),
  );
});

describe("redaction routes", () => {
  it.effect(
    "a bare throw and a frozen error reach their failure reports marked, and the frozen error keeps its class",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const bare = yield* failure(() =>
          t.mutation(app.throwBare, { token: bareCanary }),
        );
        const frozen = yield* failure(() =>
          t.mutation(app.throwFrozen, { token: frozenCanary }),
        );
        expect(thrownText(bare)).not.toContain(bareCanary);
        expect(thrownText(bare)).toContain(Redaction.marker);
        expect(thrownText(frozen)).not.toContain(frozenCanary);
        expect(thrownText(frozen)).toContain(Redaction.marker);
        expect(frozen).toBeInstanceOf(Error);
      }),
  );

  it.effect(
    "a failing subscription's report is marked, while its cached error stays raw, so a full rerun finds no disagreement",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const subscription = yield* call(() =>
          t.subscriber().subscribe(app.failing, {}),
        );
        yield* call(() =>
          t.mutation(app.open, { name: "fail", token: failingCanary }),
        );
        const transitions = yield* call(() => t.refresh());
        const diff = pipe(
          transitions,
          Arr.map(
            ({ from, to, because }) =>
              `${outcomeText(from)}\n${outcomeText(to)}\n${causeText(because)}`,
          ),
          Arr.join("\n"),
        );
        expect(diff).not.toContain(failingCanary);
        expect(diff).toContain(Redaction.marker);
        const cached = subscription.current().outcome;
        if (cached._tag !== "failed") throw new Error("expected a failure");
        expect((cached.error as Error).message).toContain(failingCanary);
        const callResult = yield* call(() => t.reference());
        expect(callResult).toEqual([]);
      }),
  );

  it.effect(
    "a compound secret's nested canary reaches neither a failure report nor a diff, and two union members sharing a secret field restore it once",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const subscription = yield* call(() =>
          t.subscriber().subscribe(app.credentials, {}),
        );
        yield* call(() =>
          t.mutation(app.store, {
            // "zq" is too short for the string backstop, so only the schema
            // marks it.
            credential: { user: "zq", key: compoundCanary },
            either: { kind: "b", token: unionCanary, note: "note" },
          }),
        );
        const transitions = yield* call(() => t.refresh());
        const diff = pipe(
          transitions,
          Arr.map(
            ({ from, to, because }) =>
              `${outcomeText(from)}\n${outcomeText(to)}\n${causeText(because)}`,
          ),
          Arr.join("\n"),
        );
        const reported = yield* failure(() =>
          t.run(async (ctx) => {
            const row = await ctx.db.query("vault").first();
            throw new Error(`stored key ${row!.credential.key}`);
          }),
        );
        const snapshot = t.exportSnapshot();
        for (const text of [
          diff,
          report(reported),
          new TextDecoder().decode(snapshot),
        ]) {
          expect(text).not.toContain(compoundCanary);
          expect(text).not.toContain(unionCanary);
        }
        expect(diff).not.toContain('"zq"');
        expect(subscription.current().outcome).toMatchObject({
          value: [{ credential: { key: compoundCanary } }],
        });
        const restored = backend();
        yield* call(() =>
          restored.restoreSnapshot(snapshot, { secrets: t.secrets() }),
        );
        const callResult = yield* call(() =>
          restored.run((ctx) => ctx.db.query("vault").first()),
        );
        expect(callResult).toMatchObject({
          credential: { key: compoundCanary },
          either: { token: unionCanary },
        });
      }),
  );

  it.effect(
    "a secret under a suspended schema reused at a second field, and one deep in a recursive value, never reach a failure report",
    () =>
      Effect.gen(function* () {
        const reported = yield* failure(() =>
          backend().mutation(app.nested, {
            a: { key: "canary-first-field" },
            b: { key: reusedCanary },
            tree: {
              secret: "canary-tree-root",
              children: [{ secret: deepCanary, children: [] }],
            },
          }),
        );
        expect(report(reported)).not.toContain(reusedCanary);
        expect(report(reported)).not.toContain(deepCanary);
      }),
  );

  it.effect(
    "a read record's key on a secret index field is the marker in a held attempt and a subscription, though no call ever kept that value",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const prepared = yield* call(() =>
          t.prepare(app.findByToken, { token: indexCanary }),
        );
        const subscription = yield* call(() =>
          t.subscriber().subscribe(app.byToken, { token: indexCanary }),
        );
        const records = yield* Schema.encodeEffect(UnknownJson)([
          prepared.reads,
          Arr.map(t.held(), ({ reads }) => reads),
          subscription.current().reads,
        ]);
        expect(records).not.toContain(indexCanary);
        expect(records).toContain(Redaction.marker);
      }),
  );

  it.effect(
    "a provider command log marks its input by the shape of the function's arguments",
    () =>
      Effect.sync(() => {
        const world = new Execution.World(
          convexSchema,
          modules,
          runtime,
          policy(),
        );
        expect(
          world.projectArguments(
            { componentPath: "", udfPath: "app:open" },
            { name: "provider", token: providerCanary },
          ),
        ).toEqual({ name: "provider", token: Redaction.marker });
      }),
  );

  it.effect(
    "a failure whose cause is itself, or a two-error cycle, reports marked copies that cycle to each other, and the raw errors stay as they were",
    () =>
      Effect.sync(() => {
        const secrets = new Redaction.Secrets();
        secrets.keep(cycleCanary);
        const self = new Error(`self ${cycleCanary}`) as Error & {
          cause?: unknown;
        };
        self.cause = self;
        const reported = Redaction.failure(self, secrets) as typeof self;
        expect(reported).not.toBe(self);
        expect(reported.message).toBe(`self ${Redaction.marker}`);
        expect(reported.cause).toBe(reported);
        expect(self.message).toContain(cycleCanary);

        const outer = new Error("outer") as Error & { cause?: unknown };
        const inner = new Error(`inner ${cycleCanary}`) as Error & {
          cause?: unknown;
        };
        outer.cause = inner;
        inner.cause = outer;
        const copy = Redaction.failure(outer, secrets) as typeof outer;
        const copiedInner = copy.cause as typeof inner;
        expect(copiedInner).not.toBe(inner);
        expect(copiedInner.message).toBe(`inner ${Redaction.marker}`);
        expect(copiedInner.cause).toBe(copy);
        expect(inner.message).toContain(cycleCanary);
      }),
  );

  it.effect(
    "a failure through the kernel whose cause is itself reaches its report marked, cause included",
    () =>
      Effect.gen(function* () {
        const reported = (yield* failure(() =>
          backend().mutation(app.throwCycle, { token: cycleCanary }),
        )) as Error & { cause?: Error };
        expect(reported.message).not.toContain(cycleCanary);
        expect(reported.cause?.message).not.toContain(cycleCanary);
        expect(reported.cause).toBe(reported);
      }),
  );

  it.effect(
    "a read record's key on a secret field reached through a reused suspension down the index path is the marker, on an empty table",
    () =>
      Effect.gen(function* () {
        expect(
          Redaction.sensitiveAt(Schema.Struct({ data: Node }).ast, [
            "data",
            "child",
            "child",
            "token",
          ]),
        ).toBe(true);
        const t = backend();
        const prepared = yield* call(() =>
          t.prepare(app.findDeep, { token: deepIndexCanary }),
        );
        const records = yield* Schema.encodeEffect(UnknownJson)(prepared.reads);
        expect(records).not.toContain(deepIndexCanary);
        expect(records).toContain(Redaction.marker);
      }),
  );

  it.effect(
    "a held attempt's outcome and its applied result are marked by the mutation's return shape, while a normal call returns the raw value to its caller",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const prepared = yield* call(() => t.prepare(app.issue, {}));
        expect(prepared.outcome).toEqual({
          _tag: "returned",
          value: { token: Redaction.marker },
        });
        expect(Arr.map(t.held(), ({ outcome }) => outcome)).toEqual([
          prepared.outcome,
        ]);
        const callResult = yield* call(() => t.apply(prepared.id));
        expect(callResult).toMatchObject({
          kind: "applied",
          result: { token: Redaction.marker },
        });
        const callResult2 = yield* call(() => t.mutation(app.issue, {}));
        expect(callResult2).toEqual({
          token: "ab",
        });
      }),
  );

  it.effect(
    "a secret field holding a document ID round-trips: the export marks the field but never the document's own ID",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const id = yield* call(() =>
          t.run((ctx) => ctx.db.insert("notes", { text: "target" })),
        );
        yield* call(() =>
          t.run((ctx) => ctx.db.insert("links", { target: id })),
        );
        const snapshot = t.exportSnapshot();
        const text = new TextDecoder().decode(snapshot);
        expect(text).toContain(`"_id":"${id}"`);
        expect(text).not.toContain(`"target":"${id}"`);
        const restored = backend();
        yield* call(() =>
          restored.restoreSnapshot(snapshot, { secrets: t.secrets() }),
        );
        const callResult = yield* call(() =>
          restored.run(async (ctx) => {
            const link = await ctx.db.query("links").first();
            const note = await ctx.db.get(link!.target);
            return { target: link!.target, note: note?.text };
          }),
        );
        expect(callResult).toEqual({ target: id, note: "target" });
      }),
  );

  it.effect(
    "a snapshot whose document ID is marked restores once its secrets are back, since restore puts them back before it checks system fields",
    () =>
      Effect.gen(function* () {
        const t = backend();
        const id = yield* call(() =>
          t.run((ctx) => ctx.db.insert("notes", { text: "marked" })),
        );
        const secrets = t.secrets();
        const ref = secrets.keep(id);
        const marker = { [Redaction.markerKey]: ref };
        const snapshot = new TextDecoder().decode(t.exportSnapshot());
        const bodyStart =
          pipe(
            snapshot,
            Str.indexOf("\n"),
            Option.getOrElse(() => -1),
          ) + 1;
        const body = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Any),
        )(pipe(snapshot, Str.slice(bodyStart)));
        for (const entry of body.tables)
          for (const row of entry.rows)
            if (row.doc._id === id) row.doc._id = marker;
        for (const commit of body.log)
          for (const change of commit.changes)
            if (change.after?._id === id) change.after._id = marker;
        const edited = yield* Schema.encodeEffect(UnknownJson)(body);
        const marked = new TextEncoder().encode(
          `confect-kernel-snapshot 5 sha256:${createHash("sha256")
            .update(edited)
            .digest("hex")}\n${edited}`,
        );
        const restored = backend();
        yield* call(() => restored.restoreSnapshot(marked, { secrets }));
        const callResult = yield* call(() =>
          restored.run((ctx) => ctx.db.get(id)),
        );
        expect(callResult).toMatchObject({ _id: id, text: "marked" });
      }),
  );

  it.effect(
    "a failure copy keeps an array's own properties beside its entries",
    () =>
      Effect.sync(() => {
        const secrets = new Redaction.Secrets();
        secrets.keep(cycleCanary);
        const details = Object.assign(["first", `second ${cycleCanary}`], {
          code: "E42",
          attempt: 3,
        });
        const error = Object.assign(new Error("failed"), { details });
        const reported = Redaction.failure(error, secrets) as typeof error;
        expect(reported.details).not.toBe(details);
        expect([...reported.details]).toEqual([
          "first",
          `second ${Redaction.marker}`,
        ]);
        expect(reported.details.code).toBe("E42");
        expect(reported.details.attempt).toBe(3);
        expect(details[1]).toContain(cycleCanary);
      }),
  );
});

// A cron job whose function throws its own secret argument.
const cronCanary = "canary-cron-1b7e4d93";
const failWith = makeFunctionReference<"mutation", { token: string }>(
  "cronFail:failWith",
);
const cronBackend = (): KernelControls => {
  const crons = cronJobs();
  crons.interval("leaky", { minutes: 1 }, failWith, { token: cronCanary });
  return convexTest({
    schema: defineSchema({}),
    modules: {
      "_generated/server.ts": () => Promise.resolve({}),
      "cronFail.ts": () =>
        Promise.resolve({
          failWith: mutationGeneric({
            args: { token: v.string() },
            handler: (_ctx, { token }) =>
              Promise.reject(new Error(`failed with ${token}`)),
          }),
        }),
      "crons.ts": () => Promise.resolve({ default: crons }),
    },
    runtime,
    redaction: Redaction.policy({
      functions: {
        "": {
          "cronFail:failWith": { args: () => Schema.Struct({ token: Token }) },
        },
      },
    }),
  });
};

describe("cron outcomes", () => {
  it.effect(
    "a cron run's failure text reaches crons() and a snapshot only marked, and a restore puts the raw text back for the next export",
    () =>
      Effect.gen(function* () {
        const t = cronBackend();
        yield* call(() => t.advance(0));
        const [leaky] = t.crons();
        expect(leaky!.last).toEqual({
          kind: "failed",
          error: expect.stringContaining(`failed with ${Redaction.marker}`),
        });
        const cronsText = yield* Schema.encodeEffect(UnknownJson)(t.crons());
        expect(cronsText).not.toContain(cronCanary);
        const bytes = t.exportSnapshot();
        const exported = new TextDecoder().decode(bytes);
        expect(exported).not.toContain(cronCanary);
        expect(exported).toContain('"error":{"$redacted":');
        const after = t.crons();
        const afterText = yield* Schema.encodeEffect(UnknownJson)(after);
        expect(afterText).not.toContain(cronCanary);

        const restored = cronBackend();
        yield* call(() =>
          restored.restoreSnapshot(bytes, { secrets: t.secrets() }),
        );
        expect(restored.crons()).toEqual(after);
        expect(new TextDecoder().decode(restored.exportSnapshot())).toBe(
          exported,
        );
      }),
  );
});

// A check or a brand on a secret, and each container around one. A check
// moves a schema's resolved annotations onto itself, so each form must still
// read as the `Redacted` declaration beneath it.
const nonEmpty = Schema.makeFilter(
  (token: Redacted.Redacted<string>) => Redacted.value(token).length > 0,
);
const Checked = Token.check(nonEmpty);
const Branded = Token.pipe(Schema.brand("ApiKey"));
const CheckedBranded = Token.check(nonEmpty).pipe(Schema.brand("ApiKey"));

const formCases: ReadonlyArray<{
  readonly form: string;
  readonly field: Schema.Codec<any, any>;
  readonly value: (canary: string) => Value;
}> = [
  { form: "a plain secret", field: Token, value: (c) => c },
  { form: "a checked secret", field: Checked, value: (c) => c },
  { form: "a branded secret", field: Branded, value: (c) => c },
  {
    form: "a checked and branded secret",
    field: CheckedBranded,
    value: (c) => c,
  },
  {
    form: "a checked secret in a checked struct",
    field: Schema.Struct({ token: Checked }).check(
      Schema.makeFilter(() => true),
    ),
    value: (c) => ({ token: c }),
  },
  {
    form: "a checked secret under an optional key",
    field: Schema.optionalKey(Checked),
    value: (c) => c,
  },
  {
    form: "a checked secret in an array",
    field: Schema.Array(Checked),
    value: (c) => [c],
  },
  {
    form: "a checked secret as a union member",
    field: Schema.Union([Schema.Finite, Checked]),
    value: (c) => c,
  },
];

const forms = {
  store: makeFunctionReference<"mutation", { value: any }>("forms:store"),
  refuse: makeFunctionReference<"mutation", { value: any }>("forms:refuse"),
};

const formModules = {
  "_generated/server.ts": () => Promise.resolve({}),
  "forms.ts": () =>
    Promise.resolve({
      store: mutationGeneric({
        args: { value: v.any() },
        handler: async (ctx, { value }) => {
          await ctx.db.insert("forms", { value });
          return null;
        },
      }),
      refuse: mutationGeneric({
        args: { value: v.any() },
        handler: (_ctx, { value }) => {
          throw new Error(`refused ${Json.stringify(convexToJson(value))}`);
        },
      }),
    }),
};

/**
 * A backend whose `forms` table and `forms:refuse` arguments hold `field` at
 * `value`, the table read from a Confect database schema as the layer reads the
 * app's own.
 */
const formBackend = (field: Schema.Codec<any, any>): Backend => {
  const shape = () => Schema.Struct({ value: field });
  return convexTest({
    schema: defineSchema({ forms: defineTable({ value: v.any() }) }),
    modules: formModules,
    sources: inlineSources(formModules),
    runtime,
    redaction: Redaction.policy({
      tables: {
        "": Redaction.tablesOf(
          DatabaseSchema.make({ forms: Table.make(shape)("forms") }),
        ),
      },
      functions: { "": { "forms:refuse": { args: shape } } },
    }),
  });
};

describe("redaction of a checked or branded secret", () => {
  it.effect.each(formCases)(
    "$form reaches a snapshot and a failure report only as a marker, and a restore given the kept secrets reads and exports it as before",
    ({ form, field, value }) =>
      Effect.gen(function* () {
        const canary = `canary-${pipe(form, Str.replaceAll(" ", "-"))}`;
        const t = formBackend(field);
        yield* call(() => t.mutation(forms.store, { value: value(canary) }));
        const refused = yield* failure(() =>
          t.mutation(forms.refuse, { value: value(canary) }),
        );
        const snapshot = t.exportSnapshot();
        const exported = new TextDecoder().decode(snapshot);
        expect(exported).not.toContain(canary);
        expect(exported).toContain(`"${Redaction.markerKey}"`);
        expect(report(refused)).not.toContain(canary);
        expect(report(refused)).toContain(Redaction.marker);

        const restored = formBackend(field);
        yield* call(() =>
          restored.restoreSnapshot(snapshot, { secrets: t.secrets() }),
        );
        expect(new TextDecoder().decode(restored.exportSnapshot())).toBe(
          exported,
        );
        const row = yield* call(() =>
          restored.run((ctx) => ctx.db.query("forms").first()),
        );
        expect(row).toMatchObject({ value: value(canary) });
      }),
  );

  it.effect(
    "a checked or branded string beside them is stored and reported as it is",
    () =>
      Effect.gen(function* () {
        const canary = "canary-plain-label-4c1e7a20";
        const t = formBackend(
          Schema.Struct({
            checked: Schema.String.check(Schema.isMinLength(1)),
            branded: Schema.String.pipe(Schema.brand("Label")),
          }),
        );
        const value = { checked: canary, branded: canary };
        yield* call(() => t.mutation(forms.store, { value }));
        const refused = yield* failure(() =>
          t.mutation(forms.refuse, { value }),
        );
        const exported = new TextDecoder().decode(t.exportSnapshot());
        expect(exported).toContain(canary);
        expect(exported).not.toContain(`"${Redaction.markerKey}"`);
        expect(report(refused)).toContain(canary);
        expect(report(refused)).not.toContain(Redaction.marker);
      }),
  );
});

// Sides whose decoded type holds no secret: only a schema in their encoding
// chain does, so the stored value is a secret.
const Secret = Schema.RedactedFromValue(Schema.String);
const Released = Secret.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: Redacted.value<string>,
      encode: (value: string) => Redacted.make(value),
    }),
  ),
);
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
// A plain wire field the middle link turns into a `Schema.Redacted`, which the
// decoded side releases again.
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
const SecretMember = Schema.Struct({
  kind: Schema.Literal("a"),
  token: Secret,
});
const SecretPair = Schema.Struct({ plain: Schema.String, secret: Secret });
class HeldSecret extends Schema.Class<
  HeldSecret,
  { readonly brand: unique symbol }
>("HeldSecret")({
  token: Secret,
  label: Schema.String,
}) {}
class HeldToken extends Schema.Class<
  HeldToken,
  { readonly brand: unique symbol }
>("HeldToken")({
  token: Released,
  label: Schema.String,
}) {}
const encodedCases: ReadonlyArray<{
  readonly form: string;
  readonly field: Schema.Codec<any, any>;
  readonly value: (canary: string) => unknown;
}> = [
  { form: "a secret decoded into a string", field: Released, value: (c) => c },
  {
    form: "a struct holding one decoded into another struct",
    field: ReleasedStruct,
    value: (c) => ({ token: c }),
  },
  {
    form: "a secret in the middle of an encoding chain",
    field: Schema.String.pipe(
      Schema.decodeTo(Released, SchemaTransformation.passthrough()),
    ),
    value: (c) => c,
  },
  {
    form: "a field decoded from a secret",
    field: Schema.Struct({ token: Released, label: Schema.String }),
    value: (c) => ({ token: c, label: "a plain label" }),
  },
  {
    form: "a Schema.Redacted in a middle link",
    field: throughMiddle(
      Schema.Struct({ token: Schema.Redacted(Schema.String) }),
    ),
    value: (c) => ({ token: c }),
  },
  {
    form: "toType of a struct with a secret in a middle link",
    field: throughMiddle(Schema.Struct({ token: Secret }).pipe(Schema.toType)),
    value: (c) => ({ token: c }),
  },
  {
    form: "toType of a mutual recursion in a middle link",
    field: MiddleMutual,
    value: (c) => ({ next: { token: c } }),
  },
];

describe("redaction of a secret only an encoding holds", () => {
  it.effect.each(encodedCases)(
    "$form reaches a snapshot and a failure report only as a marker, and a restore given the kept secrets reads and exports it as before",
    ({ form, field, value }) =>
      Effect.gen(function* () {
        const canary = `canary-${pipe(form, Str.replaceAll(" ", "-"))}`;
        const t = formBackend(field);
        yield* call(() => t.mutation(forms.store, { value: value(canary) }));
        const refused = yield* failure(() =>
          t.mutation(forms.refuse, { value: value(canary) }),
        );
        const snapshot = t.exportSnapshot();
        const exported = new TextDecoder().decode(snapshot);
        expect(exported).not.toContain(canary);
        expect(exported).toContain(`"${Redaction.markerKey}"`);
        expect(report(refused)).not.toContain(canary);
        expect(report(refused)).toContain(Redaction.marker);
        if (form === "a field decoded from a secret") {
          expect(exported).toContain("a plain label");
          expect(report(refused)).toContain("a plain label");
        }

        const restored = formBackend(field);
        yield* call(() =>
          restored.restoreSnapshot(snapshot, { secrets: t.secrets() }),
        );
        expect(new TextDecoder().decode(restored.exportSnapshot())).toBe(
          exported,
        );
        const row = yield* call(() =>
          restored.run((ctx) => ctx.db.query("forms").first()),
        );
        expect(row).toMatchObject({ value: value(canary) });
      }),
  );

  it("reads a field beneath one as sensitive, and a plain field beside it as not", () => {
    const shape = Schema.Struct({
      held: ReleasedStruct,
      label: Schema.String,
    }).ast;
    expect([
      Redaction.sensitiveAt(shape, ["held"]),
      Redaction.sensitiveAt(shape, ["held", "token"]),
      Redaction.sensitiveAt(shape, ["label"]),
    ]).toEqual([true, true, false]);
  });
});

const label = "a plain label";

/**
 * Schemas whose stored value a walk reads through their wire node, the last
 * link Effect parses a stored value with. Each `value` is the stored form, and
 * `plain` is what of it must stay plain.
 */
const wireCases: ReadonlyArray<{
  readonly form: string;
  readonly field: Schema.Codec<any, any>;
  readonly value: (canary: string) => unknown;
  readonly plain: ReadonlyArray<string>;
  // The stored text that must not reach a snapshot or a report, when it is not
  // the canary itself.
  readonly secret?: (canary: string) => ReadonlyArray<string>;
}> = [
  {
    form: "a struct of secrets decoded into a struct with a bare Redacted and a plain field",
    field: Schema.Struct({ apiKey: Secret, password: Secret }).pipe(
      Schema.decodeTo(
        Schema.Struct({
          apiKey: Schema.Redacted(Schema.String),
          password: Schema.String,
        }),
        SchemaTransformation.transform({
          decode: ({ apiKey, password }) => ({
            apiKey,
            password: Redacted.value(password),
          }),
          encode: ({
            apiKey,
            password,
          }: {
            readonly apiKey: Redacted.Redacted<string>;
            readonly password: string;
          }) => ({
            apiKey,
            password: Redacted.make(password),
          }),
        }),
      ),
    ),
    value: (c) => ({ apiKey: `${c}-api`, password: `${c}-pass` }),
    plain: [],
  },
  {
    form: "a struct of secrets decoded into a struct that releases one and keeps the other",
    field: Schema.Struct({ released: Secret, kept: Secret }).pipe(
      Schema.decodeTo(
        Schema.Struct({ released: Schema.String, kept: Secret }),
        SchemaTransformation.transform({
          decode: ({ released, kept }) => ({
            released: Redacted.value(released),
            kept: Redacted.value(kept),
          }),
          encode: ({
            released,
            kept,
          }: {
            readonly released: string;
            readonly kept: string;
          }) => ({
            released: Redacted.make(released),
            kept: Redacted.make(kept),
          }),
        }),
      ),
    ),
    value: (c) => ({ released: `${c}-released`, kept: `${c}-kept` }),
    plain: [],
  },
  {
    form: "an option of a struct with a released secret",
    field: Schema.OptionFromNullOr(
      Schema.Struct({ token: Released, label: Schema.String }),
    ),
    value: (c) => ({ token: c, label }),
    plain: [label],
  },
  {
    form: "a class with a released secret",
    field: HeldToken,
    value: (c) => ({ token: c, label }),
    plain: [label],
  },
  {
    form: "a struct with a released secret re-decoded through a passthrough",
    field: Schema.Struct({ token: Released, label: Schema.String }).pipe(
      Schema.decode({
        decode: SchemaGetter.passthrough(),
        encode: SchemaGetter.passthrough(),
      }),
    ),
    value: (c) => ({ token: c, label }),
    plain: [label],
  },
  {
    form: "a union member whose stored form is a struct and whose decoded form is a string",
    field: Schema.Union([
      Schema.Struct({ token: Schema.String, label: Schema.String }),
      Schema.Struct({ token: Secret, label: Schema.String }).pipe(
        Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transform({
            decode: ({ token }) => Redacted.value(token),
            encode: (token: string) => ({ token: Redacted.make(token), label }),
          }),
        ),
      ),
    ]),
    value: (c) => ({ token: c, label }),
    plain: [],
  },
  {
    form: "a declaration that makes a secret of a plain wire field beside a secret one",
    field: Schema.Struct({ a: Schema.String, b: Secret }).pipe(
      Schema.decodeTo(
        Schema.String.pipe(Schema.Redacted, Schema.Option),
        SchemaTransformation.transform({
          decode: ({ a }) => Option.some(Redacted.make(a)),
          encode: (held: Option.Option<Redacted.Redacted<string>>) => ({
            a: Option.match(held, {
              onNone: () => "",
              onSome: (value) => Redacted.value(value),
            }),
            b: Redacted.make(""),
          }),
        }),
      ),
    ),
    value: (c) => ({ a: `${c}-plain-made-secret`, b: `${c}-secret` }),
    plain: [],
  },
  {
    form: "a record keyed by a released secret",
    field: Schema.Record(Released, Schema.String),
    value: (c) => ({ [c]: label }),
    plain: [],
  },
  {
    form: "a union of a secret struct and a plain string decoded into an option of the struct",
    field: Schema.Union([SecretMember, Schema.String]).pipe(
      Schema.decodeTo(
        SecretMember.pipe(Schema.toType, Schema.Option),
        SchemaTransformation.transform({
          decode: (member: any) =>
            Option.some(
              typeof member === "string"
                ? { kind: "a", token: Redacted.make(member) }
                : member,
            ),
          encode: (held: any) => Option.getOrThrow(held),
        }) as never,
      ),
    ),
    value: (c) => c,
    plain: [],
  },
  {
    form: "a union of a secret and a number decoded into an option of the secret",
    field: Schema.Union([Secret, Schema.Finite]).pipe(
      Schema.decodeTo(
        Secret.pipe(Schema.toType, Schema.Option),
        SchemaTransformation.transform({
          decode: (held: any) =>
            Option.some(
              typeof held === "number" ? Redacted.make(String(held)) : held,
            ),
          encode: (held: any) => Option.getOrThrow(held),
        }) as never,
      ),
    ),
    value: () => 987_654_321,
    plain: [],
    secret: () => ["987654321"],
  },
  {
    form: "a struct whose decode swaps its plain and secret fields",
    field: SecretPair.pipe(
      Schema.decode({
        decode: SchemaGetter.transform((value: any) => ({
          plain: Redacted.value(value.secret),
          secret: Redacted.make(value.plain),
        })),
        encode: SchemaGetter.transform((value: any) => ({
          plain: Redacted.value(value.secret),
          secret: Redacted.make(value.plain),
        })),
      }) as never,
    ),
    value: (c) => ({ plain: `${c}-plain`, secret: `${c}-secret` }),
    plain: [],
  },
  {
    form: "a struct decoded into its own decoded type with its plain and secret fields swapped",
    field: SecretPair.pipe(
      Schema.decodeTo(
        SecretPair.pipe(Schema.toType),
        SchemaTransformation.transform({
          decode: (value: any) => ({
            plain: Redacted.value(value.secret),
            secret: Redacted.make(value.plain),
          }),
          encode: (value: any) => ({
            plain: Redacted.value(value.secret),
            secret: Redacted.make(value.plain),
          }),
        }) as never,
      ),
    ),
    value: (c) => ({ plain: `${c}-plain`, secret: `${c}-secret` }),
    plain: [],
  },
  {
    form: "a declaration whose type parameter is toType of the wire and whose transformation swaps fields",
    field: SecretPair.pipe(
      Schema.decodeTo(
        SecretPair.pipe(Schema.toType, Schema.Option),
        SchemaTransformation.transform({
          decode: (value: any) =>
            Option.some({
              plain: Redacted.value(value.secret),
              secret: Redacted.make(value.plain),
            }),
          encode: (held: any) => Option.getOrThrow(held),
        }) as never,
      ),
    ),
    value: (c) => ({ plain: `${c}-plain`, secret: `${c}-secret` }),
    plain: [],
  },
  {
    form: "a struct with a secret re-decoded through a passthrough",
    field: Schema.Struct({ token: Secret, label: Schema.String }).pipe(
      Schema.decode({
        decode: SchemaGetter.passthrough(),
        encode: SchemaGetter.passthrough(),
      }),
    ),
    value: (c) => ({ token: c, label }),
    plain: [label],
  },
  {
    form: "an option of a struct with a secret and a plain label",
    field: Schema.OptionFromNullOr(
      Schema.Struct({ token: Secret, label: Schema.String }),
    ),
    value: (c) => ({ token: c, label }),
    plain: [label],
  },
  {
    form: "a class with a secret and a plain label",
    field: HeldSecret,
    value: (c) => ({ token: c, label }),
    plain: [label],
  },
  {
    form: "a struct with a secret and renamed keys",
    field: Schema.Struct({ token: Secret, label: Schema.String }).pipe(
      Schema.encodeKeys({ token: "t" }),
    ),
    value: (c) => ({ t: c, label }),
    plain: [],
  },
  {
    form: "a struct whose encode swaps its plain and secret fields",
    field: SecretPair.pipe(
      Schema.encode({
        decode: SchemaGetter.transform((value: any) => ({
          plain: value.secret,
          secret: value.plain,
        })),
        encode: SchemaGetter.transform((value: any) => ({
          plain: value.secret,
          secret: value.plain,
        })),
      }) as never,
    ),
    value: (c) => ({ plain: `${c}-plain`, secret: `${c}-secret` }),
    plain: [],
  },
  {
    form: "a plain wire through a passthrough into a mismatched decoded secret struct",
    field: Schema.Struct({ x: Schema.String, y: Schema.String }).pipe(
      Schema.decodeTo(
        Schema.Struct({
          token: Schema.Redacted(Schema.String),
          y: Schema.String,
        }),
        SchemaTransformation.passthrough({ strict: false }) as never,
      ),
    ),
    value: (c) => ({ x: `${c}-x`, y: `${c}-y` }),
    plain: [],
  },
  {
    form: "a plain wire field moved into a decoded Schema.Redacted",
    field: Schema.Struct({ x: Schema.String, y: Schema.String }).pipe(
      Schema.decodeTo(
        Schema.Struct({ x: Schema.Redacted(Schema.String), y: Schema.String }),
        SchemaTransformation.transform({
          decode: ({ x, y }: any) => ({ x: Redacted.make(y), y: x }),
          encode: ({ x, y }: any) => ({ x: y, y: Redacted.value(x) }),
        }) as never,
      ),
    ),
    value: (c) => ({ x: `${c}-x`, y: `${c}-y` }),
    plain: [],
  },
  {
    form: "a secret decoded into a plain field beside a field decoded through a released secret",
    field: Schema.Struct({ a: Secret, b: Schema.String }).pipe(
      Schema.decodeTo(
        Schema.Struct({ a: Schema.String, b: Released }),
        SchemaTransformation.transform({
          decode: ({ a, b }: any) => ({ a: Redacted.value(a), b }),
          encode: ({ a, b }: any) => ({ a: Redacted.make(a), b }),
        }) as never,
      ),
    ),
    value: (c) => ({ a: `${c}-a`, b: `${c}-b` }),
    plain: [],
  },
  {
    form: "the same decoded into an option",
    field: Schema.Struct({ a: Secret, b: Schema.String }).pipe(
      Schema.decodeTo(
        Schema.Struct({ a: Schema.String, b: Released }).pipe(Schema.Option),
        SchemaTransformation.transform({
          decode: ({ a, b }: any) => Option.some({ a: Redacted.value(a), b }),
          encode: (held: any) => {
            const { a, b } = Option.getOrThrow(held) as any;
            return { a: Redacted.make(a), b };
          },
        }) as never,
      ),
    ),
    value: (c) => ({ a: `${c}-a`, b: `${c}-b` }),
    plain: [],
  },
  {
    form: "a tuple with a secret rest decoded into an array through a passthrough",
    field: Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Secret]).pipe(
      Schema.decodeTo(
        Schema.Array(Secret.pipe(Schema.toType)),
        SchemaTransformation.passthrough({ strict: false }) as never,
      ),
    ),
    value: (c) => [`${c}-first`, `${c}-rest`],
    plain: [],
  },
  {
    form: "a struct with a secret rest record decoded into a record through a passthrough",
    field: Schema.StructWithRest(Schema.Struct({ a: Schema.String }), [
      Schema.Record(Schema.String, Secret),
    ]).pipe(
      Schema.decodeTo(
        Schema.Record(Schema.String, Secret.pipe(Schema.toType)),
        SchemaTransformation.passthrough({ strict: false }) as never,
      ),
    ),
    value: (c) => ({ a: `${c}-a`, k: `${c}-k` }),
    plain: [],
  },
  {
    form: "a declaration that is not Effect's Option behind optionFromNullOr, swapping fields",
    field: Schema.NullOr(SecretPair).pipe(
      Schema.decodeTo(
        Schema.declareConstructor<any>()(
          [SecretPair.pipe(Schema.toType)],
          () => (input: any) =>
            Effect.succeed(
              Option.map(input as Option.Option<any>, (value: any) => ({
                plain: Redacted.value(value.secret),
                secret: Redacted.make(value.plain),
              })),
            ),
        ),
        SchemaTransformation.optionFromNullOr() as never,
      ),
    ),
    value: (c) => ({ plain: `${c}-plain`, secret: `${c}-secret` }),
    plain: [],
  },
  {
    form: "a record keyed by a released secret, re-encoded through a passthrough",
    field: Schema.Record(Released, Schema.String).pipe(
      Schema.encode({
        decode: SchemaGetter.passthrough(),
        encode: SchemaGetter.passthrough(),
      }),
    ),
    value: (c) => ({ [c]: label }),
    plain: [],
  },
  {
    form: "a record keyed by a released secret with secret values, re-decoded through a passthrough",
    field: Schema.Record(Released, Secret).pipe(
      Schema.decode({
        decode: SchemaGetter.passthrough(),
        encode: SchemaGetter.passthrough(),
      }),
    ),
    value: (c) => ({ [c]: `${c}-value` }),
    plain: [],
  },
  {
    form: "a struct with renamed keys holding a record keyed by a released secret",
    field: Schema.Struct({
      data: Schema.Record(Released, Schema.String),
      label: Schema.String,
    }).pipe(Schema.encodeKeys({ data: "d" })),
    value: (c) => ({ d: { [c]: "v" }, label }),
    plain: [],
  },
];

describe("redaction through the wire node", () => {
  it.effect.each(wireCases)(
    "$form reaches a snapshot and a failure report only as a marker, keeps its plain fields plain, and restores as before",
    ({ form, field, value, plain, secret }) =>
      Effect.gen(function* () {
        const canary = `canary-wire-${pipe(form, Str.replaceAll(" ", "-"))}`;
        const secrets = secret?.(canary) ?? [canary];
        const t = formBackend(field);
        yield* call(() => t.mutation(forms.store, { value: value(canary) }));
        const refused = yield* failure(() =>
          t.mutation(forms.refuse, { value: value(canary) }),
        );
        const snapshot = t.exportSnapshot();
        const exported = new TextDecoder().decode(snapshot);
        for (const text of secrets) {
          expect(exported).not.toContain(text);
          expect(report(refused)).not.toContain(text);
        }
        for (const text of plain) {
          expect(exported).toContain(text);
          expect(report(refused)).toContain(text);
        }
        const restored = formBackend(field);
        yield* call(() =>
          restored.restoreSnapshot(snapshot, { secrets: t.secrets() }),
        );
        expect(new TextDecoder().decode(restored.exportSnapshot())).toBe(
          exported,
        );
      }),
  );

  it("keeps no system field of a secret-keyed record as searchable text", () => {
    const secrets = new Redaction.Secrets();
    const shape = Schema.Record(Released, Schema.String).ast;
    Redaction.mark(
      {
        "canary-wire-root-key-3f2a": "v",
        _id: "jd7f5m2qk8x9a3bc4de5fg6hj7",
        _creationTime: 1_795_886_122_030.5,
      },
      [{ at: [], shape }],
      secrets,
    );
    expect(secrets.searchable()).toContain("canary-wire-root-key-3f2a");
    expect(
      Arr.filter(secrets.searchable(), (text) =>
        [
          "_creationTime",
          "_id",
          "jd7f5m2qk8x9a3bc4de5fg6hj7",
          "1795886122030.5",
        ].includes(text),
      ),
    ).toEqual([]);
  });

  it("marks only the record with secret keys beside a plain label, as sensitiveAt reads it", () => {
    const secrets = new Redaction.Secrets();
    const shape = Schema.Struct({
      label: Schema.String,
      map: Schema.Record(Released, Schema.String),
    }).ast;
    const marked = Redaction.mark(
      { label: "a plain label", map: { "canary-wire-map-key-7c1d": "v" } },
      [{ at: [], shape }],
      secrets,
    );
    expect({
      marked,
      label: Redaction.sensitiveAt(shape, ["label"]),
      map: Redaction.sensitiveAt(shape, ["map", "any"]),
    }).toEqual({
      marked: {
        label: "a plain label",
        map: { [Redaction.markerKey]: expect.any(Number) },
      },
      label: false,
      map: true,
    });
  });

  it("keeps no plain record key of a whole value whose schema holds a recursion with renamed keys", () => {
    const tree: Schema.Codec<any, any> = Schema.Struct({
      next: Schema.optionalKey(
        Schema.suspend((): Schema.Codec<any, any> => tree),
      ),
      name: Schema.String,
    }).pipe(Schema.encodeKeys({ name: "n" }));
    const shape = Schema.Struct({
      tree,
      meta: Schema.Record(Schema.String, Schema.String),
      token: Secret,
    }).pipe(Schema.encodeKeys({ token: "t" })).ast;
    const secrets = new Redaction.Secrets();
    Redaction.mark(
      {
        tree: { n: "root" },
        meta: { "plain-meta-key": "v" },
        t: "canary-wire-tree-token-4b8e",
      },
      [{ at: [], shape }],
      secrets,
    );
    expect(secrets.searchable()).toContain("canary-wire-tree-token-4b8e");
    expect(secrets.searchable()).not.toContain("plain-meta-key");
  });

  it("reads a passthrough value whole, and throws nothing, when Effect's getContextOwner is absent or keeps the encoding", () => {
    const encoded = Schema.Struct({ token: Secret, label: Schema.String });
    const shapes = [
      encoded.pipe(
        Schema.encode({
          decode: SchemaGetter.passthrough(),
          encode: SchemaGetter.passthrough(),
        }),
      ),
      encoded.pipe(
        Schema.decode({
          decode: SchemaGetter.passthrough(),
          encode: SchemaGetter.passthrough(),
        }),
      ),
    ];
    const marks = () =>
      Arr.map(shapes, (field) =>
        Redaction.mark(
          { value: { token: "canary-wire-owner-9d3e", label } },
          [{ at: [], shape: Schema.Struct({ value: field }).ast }],
          new Redaction.Secrets(),
        ),
      );
    const kept = (marked: ReturnType<typeof marks>) =>
      Arr.map(marked, (m) => pipe(Json.stringify(m), Str.includes(label)));
    const real = Redaction.contextOwner.read;
    expect(kept(marks())).toEqual([true, true]);
    try {
      for (const stub of [undefined, (shape: unknown) => shape]) {
        Redaction.contextOwner.read = stub;
        expect(kept(marks())).toEqual([false, false]);
      }
    } finally {
      Redaction.contextOwner.read = real;
    }
  });

  it("keeps an option's null unmarked", () => {
    const secrets = new Redaction.Secrets();
    const shape = Schema.Struct({
      value: Schema.OptionFromNullOr(
        Schema.Struct({ token: Released, label: Schema.String }),
      ),
    }).ast;
    expect(
      Redaction.mark({ value: null }, [{ at: [], shape }], secrets),
    ).toEqual({ value: null });
  });

  it.each([
    [
      "an option",
      Schema.OptionFromNullOr(
        Schema.Struct({ token: Released, label: Schema.String }),
      ),
    ],
    ["a class", HeldToken],
    [
      "a re-decoded struct",
      Schema.Struct({ token: Released, label: Schema.String }).pipe(
        Schema.decode({
          decode: SchemaGetter.passthrough(),
          encode: SchemaGetter.passthrough(),
        }),
      ),
    ],
    [
      "a struct with a released field",
      Schema.Struct({ token: Released, label: Schema.String }),
    ],
  ])(
    "marks only the secret of %s, so its plain field never becomes searchable text",
    (_, field) => {
      const secrets = new Redaction.Secrets();
      const shape = Schema.Struct({ value: field }).ast;
      const marked = Redaction.mark(
        { value: { token: "canary-wire-token-5e1a", label: "Error" } },
        [{ at: [], shape }],
        secrets,
      );
      expect(marked).toEqual({
        value: {
          token: { [Redaction.markerKey]: expect.any(Number) },
          label: "Error",
        },
      });
      expect(secrets.searchable()).not.toContain("Error");
      expect(Redaction.scrubText("Error: something failed", secrets)).toBe(
        "Error: something failed",
      );
    },
  );

  it("reads a field as sensitive only where the wire node places a secret", () => {
    const mixed = Schema.Struct({ apiKey: Secret, password: Secret }).pipe(
      Schema.decodeTo(
        Schema.Struct({
          apiKey: Schema.Redacted(Schema.String),
          password: Schema.String,
        }),
        SchemaTransformation.transform({
          decode: ({ apiKey, password }) => ({
            apiKey,
            password: Redacted.value(password),
          }),
          encode: ({
            apiKey,
            password,
          }: {
            readonly apiKey: Redacted.Redacted<string>;
            readonly password: string;
          }) => ({
            apiKey,
            password: Redacted.make(password),
          }),
        }),
      ),
    );
    const option = Schema.OptionFromNullOr(
      Schema.Struct({ token: Released, label: Schema.String }),
    );
    expect([
      Redaction.sensitiveAt(Schema.Struct({ value: mixed }).ast, [
        "value",
        "password",
      ]),
      Redaction.sensitiveAt(Schema.Struct({ value: option }).ast, [
        "value",
        "token",
      ]),
      Redaction.sensitiveAt(Schema.Struct({ value: option }).ast, [
        "value",
        "label",
      ]),
      Redaction.sensitiveAt(
        Schema.Struct({ value: Schema.Record(Released, Schema.String) }).ast,
        ["value", "anything"],
      ),
    ]).toEqual([true, true, false, true]);
  });
});

const causeMarker = "canary-cause-leak-4e8b";

/**
 * Everything a runner prints of a failure: Node's inspector and Effect's own
 * report.
 */
const printedText = (thrown: unknown): string =>
  `${Util.inspect(thrown, { depth: Infinity })}\n${Cause.pretty(Cause.die(thrown))}`;

const revealModules = {
  "_generated/server.ts": () => Promise.resolve({}),
  "reveal.ts": () => {
    const item = FunctionRegistryItem.make({
      functionSpec: FunctionSpec.publicMutation({
        name: "contact",
        args: () => ({ token: Schema.String }),
        returns: () => Schema.Null,
      }),
      groupMiddlewareAttachments: [],
      handler: ({ token }: { readonly token: string }) =>
        Effect.die(new Error(`Unexpected contact: ${token}`)),
    });
    if (item._tag !== "Confect") throw new Error("Expected a Confect function");
    return Promise.resolve({
      contact: RegisteredConvexFunction.make(DatabaseSchema.make({}), item),
    });
  },
};

class Holder {
  constructor(readonly held: string) {}
}

describe("redaction of a failure's values it cannot copy", () => {
  it.effect(
    "scrubs the Cause a Confect function's defect carries as its error's cause",
    () =>
      Effect.gen(function* () {
        const t = convexTest({
          schema: defineSchema({}),
          modules: revealModules,
          sources: inlineSources(revealModules),
          runtime,
          redaction: Redaction.policy({
            functions: {
              "": {
                "reveal:contact": {
                  args: () =>
                    Schema.Struct({
                      token: Schema.RedactedFromValue(Schema.String),
                    }),
                },
              },
            },
          }),
        });
        const refused = yield* failure(() =>
          t.mutation(
            makeFunctionReference<"mutation", { token: string }>(
              "reveal:contact",
            ),
            { token: causeMarker },
          ),
        );
        const text = printedText(refused);
        expect(text).toContain("Unexpected contact: [redacted]");
        expect(text).not.toContain(causeMarker);
      }),
  );

  const kept = () => {
    const secrets = new Redaction.Secrets();
    secrets.keep(causeMarker);
    return secrets;
  };

  it.each([
    [
      "an Effect Cause",
      () =>
        new Error("refused", {
          cause: Cause.die(new Error(`Unexpected contact: ${causeMarker}`)),
        }),
    ],
    [
      "a nested cause chain ending in a class instance",
      () =>
        new Error("outer", {
          cause: new Error("middle", { cause: new Holder(causeMarker) }),
        }),
    ],
    [
      "an AggregateError member",
      () => new AggregateError([new Holder(causeMarker)], "many refused"),
    ],
    [
      "a class instance as the cause",
      () => new Error("refused", { cause: new Holder(causeMarker) }),
    ],
    [
      "a Map",
      () => new Error("refused", { cause: new Map([["token", causeMarker]]) }),
    ],
    ["a Set", () => new Error("refused", { cause: new Set([causeMarker]) })],
  ] as const)(
    "scrubs %s and leaves the caller's error as it was",
    (_, thrown) => {
      const original = thrown();
      const before = printedText(original);
      const scrubbed = Redaction.failure(original, kept());
      expect(printedText(scrubbed)).not.toContain(causeMarker);
      expect(printedText(original)).toBe(before);
      expect(before).toContain(causeMarker);
    },
  );

  it("replaces a value whose inspector throws by the marker", () => {
    class Unprintable {
      [Util.inspect.custom](): string {
        throw new Error("cannot print");
      }
    }
    const scrubbed = Redaction.failure(
      new Error("refused", { cause: new Unprintable() }),
      kept(),
    ) as { readonly cause?: unknown };
    expect(scrubbed.cause).toBe(Redaction.marker);
  });

  it("returns a report that holds no kept secret as it was, and keeps a value it cannot copy that holds none", () => {
    const plainCause = new Map([["note", "plain"]]);
    const plain = new Error("refused plainly", { cause: plainCause });
    expect(Redaction.failure(plain, kept())).toBe(plain);
    const mixed = Redaction.failure(
      new Error(`refused ${causeMarker}`, { cause: plainCause }),
      kept(),
    ) as Error & { readonly cause?: unknown };
    expect(mixed.message).toBe("refused [redacted]");
    expect(mixed.cause).toBe(plainCause);
  });
});

/**
 * What vitest's reporter is handed of a failure, its fields serialized.
 */
const vitestText = (thrown: unknown): string =>
  Json.stringify(processError(thrown) as never);

/**
 * Every printer a failure reaches: Node's inspector, Effect's report and
 * vitest's.
 */
const everyPrinter = (thrown: unknown): string =>
  `${printedText(thrown)}\n${Util.inspect(thrown, { depth: Infinity, showHidden: true })}\n${vitestText(thrown)}`;

class Bag {
  constructor(readonly items: ReadonlyArray<unknown>) {}
}

class Pair {
  constructor(
    readonly left: unknown,
    readonly right: unknown,
  ) {}
}

class Vault {
  readonly #token: string;
  constructor(token: string) {
    this.#token = token;
  }
  get token(): string {
    return this.#token;
  }
}

class Exported {
  readonly #token: string;
  constructor(token: string) {
    this.#token = token;
  }
  toJSON(): unknown {
    return { token: this.#token };
  }
}

class Spoken {
  readonly #token: string;
  constructor(token: string) {
    this.#token = token;
  }
  toString(): string {
    return this.#token;
  }
}

class Hidden {
  constructor(token: string) {
    Object.defineProperty(this, Symbol("token"), {
      value: token,
      enumerable: false,
    });
  }
  describe(): string {
    return "a hidden token";
  }
}

describe("redaction of a failure's values within the printers' limits", () => {
  const kept = () => {
    const secrets = new Redaction.Secrets();
    secrets.keep(causeMarker);
    return secrets;
  };
  const scrubbedCause = (cause: unknown) =>
    (
      Redaction.failure(new Error("refused", { cause }), kept()) as {
        readonly cause?: unknown;
      }
    ).cause;

  it.each([
    [
      "an array whose 101st entry is the secret",
      () => new Bag([...Arr.replicate("plain", 100), causeMarker]),
    ],
    [
      "a string past 10,000 characters that ends in the secret",
      () => new Holder(`${pipe("x", Str.repeat(10_001))}${causeMarker}`),
    ],
    ["a getter that reads a private field", () => new Vault(causeMarker)],
    ["a toJSON that reads a private field", () => new Exported(causeMarker)],
    ["a toString that reads a private field", () => new Spoken(causeMarker)],
    ["a non-enumerable symbol-keyed field", () => new Hidden(causeMarker)],
  ] as const)(
    "scrubs a cause holding %s, which every printer then shows without the secret",
    (_, cause) => {
      const original = new Error("refused", { cause: cause() });
      const scrubbed = Redaction.failure(original, kept());
      expect(everyPrinter(scrubbed)).not.toContain(causeMarker);
      expect(everyPrinter(original)).toContain(causeMarker);
    },
  );

  it.each([
    [
      "a Set whose 101st entry is the secret",
      () =>
        new Set([
          ...Arr.map(Arr.range(1, 100), (n) => `plain-${n}`),
          causeMarker,
        ]),
    ],
    [
      "a Map value past 10,000 characters that ends in the secret",
      () =>
        new Map([["token", `${pipe("x", Str.repeat(10_001))}${causeMarker}`]]),
    ],
  ] as const)(
    "replaces a cause holding %s, past Node's default limits, so no inspector shows it",
    (_, cause) => {
      const scrubbed = Redaction.failure(
        new Error("refused", { cause: cause() }),
        kept(),
      );
      expect(
        Util.inspect(scrubbed, {
          depth: Infinity,
          maxArrayLength: Infinity,
          maxStringLength: Infinity,
          showHidden: true,
        }),
      ).not.toContain(causeMarker);
    },
  );

  it("marks a cause nested past the depth limit whole", () => {
    let nested: unknown = new Holder(causeMarker);
    for (let level = 0; level < 12; level += 1)
      nested = new Holder(nested as never);
    expect(scrubbedCause(nested)).toBe(Redaction.marker);
  });

  it(
    "marks a binary graph shared down twenty levels whole, within a second",
    { timeout: 1000 },
    () => {
      let shared: unknown = new Holder(causeMarker);
      for (let level = 0; level < 20; level += 1)
        shared = new Pair(shared, shared);
      expect(scrubbedCause(shared)).toBe(Redaction.marker);
    },
  );

  it(
    "marks a cause holding a five-million-entry typed array whole, within a second",
    { timeout: 1000 },
    () => {
      const scrubbed = Redaction.failure(
        new Error(`refused ${causeMarker}`, {
          cause: new Bag([new Uint8Array(5_000_000)]),
        }),
        kept(),
      ) as { readonly cause?: unknown };
      expect(scrubbed.cause).toBe(Redaction.marker);
    },
  );
});

class OwnGetter {
  constructor(token: string) {
    Object.defineProperty(this, "token", {
      get: () => token,
      enumerable: true,
    });
  }
  describe(): string {
    return "an own getter";
  }
}

/**
 * An error whose prototype reads its message from a getter, as `DOMException`
 * reads its message from an internal slot.
 */
const loudError = (token: string): Error => {
  const error = new Error();
  Object.setPrototypeOf(
    error,
    Object.create(Error.prototype, {
      name: { value: "LoudError" },
      message: { get: () => token },
    }) as object,
  );
  return error;
};

describe("redaction of a failure's harder shapes", () => {
  const keep = (...texts: ReadonlyArray<string>) => {
    const secrets = new Redaction.Secrets();
    for (const text of texts) secrets.keep(text);
    return secrets;
  };
  const neverPrinted = (
    thrown: unknown,
    secrets: Redaction.Secrets,
    texts: ReadonlyArray<string>,
  ) => {
    let scrubbed: unknown;
    expect(() => {
      scrubbed = Redaction.failure(thrown, secrets);
    }).not.toThrow();
    const printed = everyPrinter(scrubbed);
    for (const text of texts) expect(printed).not.toContain(text);
    return scrubbed;
  };

  it.each([
    ["a newline", `${causeMarker}\nline`],
    ["quotes and a backtick", `${causeMarker}'"\``],
    ["a backslash", `${causeMarker}\\path`],
  ] as const)(
    "scrubs a secret holding %s as the inspector escapes it",
    (_, secret) => {
      const escaped = pipe(Util.inspect(secret), Str.slice(1, -1));
      neverPrinted(
        new Error("refused", { cause: new Holder(secret) }),
        keep(secret),
        [secret, escaped],
      );
    },
  );

  it("scrubs a long multi-line secret the inspector would split at its default line width", () => {
    const secret = `${causeMarker}\n${pipe("x", Str.repeat(120))}`;
    neverPrinted(
      new Error("refused", { cause: new Holder(secret) }),
      keep(secret),
      [causeMarker],
    );
  });

  it("scrubs a class instance with an own getter that returns the secret", () => {
    neverPrinted(
      new Error("refused", { cause: new OwnGetter(causeMarker) }),
      keep(causeMarker),
      [causeMarker],
    );
  });

  it.each([
    ["thrown bare", () => loudError(causeMarker)],
    [
      "as a cause",
      () => new Error("refused", { cause: loudError(causeMarker) }),
    ],
  ] as const)(
    "scrubs an error whose prototype message getter returns the secret, %s",
    (_, thrown) => {
      const scrubbed = neverPrinted(thrown(), keep(causeMarker), [causeMarker]);
      expect(String(scrubbed)).not.toContain(causeMarker);
    },
  );

  it.each([
    [
      "a plain object",
      () => ({
        get boom(): never {
          throw new Error("cannot read");
        },
      }),
    ],
    [
      "an error",
      () =>
        Object.defineProperty(new Error("refused"), "boom", {
          get: () => {
            throw new Error("cannot read");
          },
        }),
    ],
    [
      "an array",
      () =>
        Object.defineProperty(["plain"], "boom", {
          get: () => {
            throw new Error("cannot read");
          },
        }),
    ],
    [
      "a revoked proxy",
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
  ] as const)(
    "replaces %s it cannot read by the marker, as a cause and thrown bare, and throws nothing",
    (_, value) => {
      const asCause = neverPrinted(
        new Error("refused", { cause: value() }),
        keep(causeMarker),
        [],
      ) as { readonly cause?: unknown };
      expect(asCause.cause).toBe(Redaction.marker);
      expect(neverPrinted(value(), keep(causeMarker), [])).toBe(
        Redaction.marker,
      );
    },
  );

  it.each([
    ["a Buffer", () => Buffer.from(causeMarker)],
    ["a Uint8Array", () => new TextEncoder().encode(causeMarker)],
  ] as const)(
    "replaces %s holding the secret's bytes by the marker, as a cause and thrown bare",
    (_, bytes) => {
      const asCause = neverPrinted(
        new Error("refused", { cause: bytes() }),
        keep(causeMarker),
        [causeMarker],
      ) as { readonly cause?: unknown };
      expect(asCause.cause).toBe(Redaction.marker);
      expect(neverPrinted(bytes(), keep(causeMarker), [causeMarker])).toBe(
        Redaction.marker,
      );
    },
  );

  it.each([
    ["a string key", () => ({ [causeMarker]: "plain" })],
    ["a symbol key's description", () => ({ [Symbol(causeMarker)]: "plain" })],
    ["a symbol value's description", () => ({ held: Symbol(causeMarker) })],
  ] as const)("replaces a value holding the secret in %s", (_, value) => {
    neverPrinted(new Error("refused", { cause: value() }), keep(causeMarker), [
      causeMarker,
    ]);
    neverPrinted(value(), keep(causeMarker), [causeMarker]);
  });

  it.each([
    ["a WeakMap entry", () => new WeakMap([[{}, causeMarker]])],
    [
      "a plain object's custom inspector",
      () => ({ [Util.inspect.custom]: () => causeMarker }),
    ],
    [
      "an error's custom inspector",
      () =>
        Object.assign(new Error("refused"), {
          [Util.inspect.custom]: () => causeMarker,
        }),
    ],
    [
      "a DOMException",
      () => new DOMException(`refused ${causeMarker}`, "AbortError"),
    ],
  ] as const)("scrubs %s, and the scrubbed report prints", (_, value) => {
    const scrubbed = neverPrinted(
      new Error("refused", { cause: value() }),
      keep(causeMarker),
      [causeMarker],
    );
    expect(() =>
      String((scrubbed as { readonly cause?: unknown }).cause),
    ).not.toThrow();
  });
});
