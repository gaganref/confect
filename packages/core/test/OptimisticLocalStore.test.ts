import { describe, expect, test } from "@effect/vitest";
import type { OptimisticLocalStore as ConvexOptimisticLocalStore } from "convex/browser";
import { getFunctionName } from "convex/server";
import type { Value } from "convex/values";
import * as Arr from "effect/Array";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FunctionSpec from "@confect/core/FunctionSpec";
import * as OptimisticLocalStore from "@confect/core/OptimisticLocalStore";
import * as Ref from "@confect/core/Ref";

const getCount = Ref.make(
  "counters",
  FunctionSpec.publicQuery({
    name: "get",
    args: () => ({ step: Schema.FiniteFromString }),
    returns: () => Schema.FiniteFromString,
  }),
);

interface Entry {
  readonly name: string;
  readonly args: Record<string, Value>;
  value: Value | undefined;
}

const makeConvexStore = (entries: Array<Entry>): ConvexOptimisticLocalStore => {
  const find = (name: string, args: Record<string, Value>) =>
    Arr.findFirst(
      entries,
      (entry) => entry.name === name && Equal.equals(entry.args, args),
    );
  return {
    getQuery: (query, ...args) =>
      Option.match(find(getFunctionName(query), args[0] ?? {}), {
        onNone: () => undefined,
        onSome: (entry) => entry.value,
      }) as never,
    getAllQueries: (query) =>
      Arr.map(
        Arr.filter(entries, (entry) => entry.name === getFunctionName(query)),
        ({ args, value }) => ({ args, value }),
      ) as never,
    setQuery: (query, args, value) => {
      const name = getFunctionName(query);
      Option.match(find(name, args), {
        onNone: () => {
          entries.push({ name, args, value });
        },
        onSome: (entry) => {
          entry.value = value;
        },
      });
    },
  };
};

describe("make", () => {
  test("stores encoded values and reads them back decoded", () => {
    const entries: Array<Entry> = [];
    const store = OptimisticLocalStore.make(makeConvexStore(entries));

    store.setQuery(getCount, { step: 2 }, Option.some(10));

    expect(entries).toEqual([
      { name: "counters:get", args: { step: "2" }, value: "10" },
    ]);
    expect(store.getQuery(getCount, { step: 2 })).toEqual(Option.some(10));
    expect(store.getAllQueries(getCount)).toEqual([
      { args: { step: 2 }, value: Option.some(10) },
    ]);
  });

  test("represents a query missing from the store as none", () => {
    const entries: Array<Entry> = [];
    const store = OptimisticLocalStore.make(makeConvexStore(entries));

    expect(store.getQuery(getCount, { step: 1 })).toEqual(Option.none());

    store.setQuery(getCount, { step: 1 }, Option.none());

    expect(entries).toEqual([
      { name: "counters:get", args: { step: "1" }, value: undefined },
    ]);
    expect(store.getAllQueries(getCount)).toEqual([
      { args: { step: 1 }, value: Option.none() },
    ]);
  });
});
