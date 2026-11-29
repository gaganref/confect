import * as Util from "node:util";
import { format } from "@vitest/pretty-format";
import { getDefaultFormatOptions } from "@vitest/utils/diff";
import { serializeValue } from "@vitest/utils/serialize";
import * as SecretSchema from "@confect/core/SecretSchema";
import * as DatabaseSchema from "@confect/server/DatabaseSchema";
import {
  Base64,
  convexToJson,
  jsonToConvex,
  type JSONValue,
  type Value,
} from "convex/values";
import * as Cause from "effect/Cause";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";
import * as KernelRefusal from "./KernelRefusal.js";
import type { FunctionPath } from "./KernelValues.js";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Json from "./Json.js";

/**
 * What a marker writes in place of a secret in text and in values: a failure
 * report, a diff, a read record.
 */
export const marker = "[redacted]";

/**
 * The key of a snapshot's marker object, `{ "$redacted": <ref> }`. Convex's
 * encoded JSON allows no object key that starts with `$`, so no stored value
 * reads as a marker.
 */
export const markerKey = "$redacted";

/**
 * Free text has no schema, so a failure report's message and stack are searched
 * for every kept secret string. A string shorter than this is not searched for,
 * or text that merely shares a few letters would be marked. Values are marked
 * by their schema at any length.
 */
const searchableLength = 4;

/**
 * Where a value may hold secrets: the type side of a schema's AST. A walk
 * follows it through the encoded value, so the value bounds the walk.
 */
export type Shape = SchemaAST.AST;

/**
 * A shape placed at a path inside a value: a table's schema at a document's
 * root, a job's target arguments at its row's `args.0`.
 */
export interface Placement {
  readonly at: ReadonlyArray<string>;
  readonly shape: Shape;
}

const { isSecretNode } = SecretSchema;

/**
 * Whether `shape` holds a secret anywhere beneath it, by the walk codegen's
 * secret policy reads too.
 */
export const hasSecret: (shape: Shape) => boolean = SecretSchema.hasSecret;

/**
 * The node a stored value of `shape` is parsed by first: the last link of its
 * encoding chain. Effect decodes from there back to `shape`.
 */
const wireOf = (shape: Shape): Shape | undefined =>
  shape.encoding?.[shape.encoding.length - 1]?.to;

const membersOf = (ast: Shape): ReadonlyArray<Shape> =>
  ast._tag === "Union" ? ast.types : [ast];

/**
 * The nodes directly beneath `ast` on its decoded side.
 */
const decodedChildren = (ast: Shape): ReadonlyArray<Shape> => {
  switch (ast._tag) {
    case "Objects":
      return [
        ...Arr.map(ast.propertySignatures, (p) => p.type),
        ...Arr.flatMap(ast.indexSignatures, (i) => [i.parameter, i.type]),
      ];
    case "Arrays":
      return [...ast.elements, ...ast.rest];
    case "Union":
      return ast.types;
    case "Declaration":
      return ast.typeParameters;
    case "Suspend":
      return [ast.thunk()];
    default:
      return [];
  }
};

/**
 * Whether `t` is one of Effect's `Option` transformations that wrap the whole
 * wire value and unwrap it unchanged: `optionFromNullOr` and
 * `optionFromUndefinedOr`. Each wraps Effect's own `Option` functions, which
 * identify it.
 */
const wrapsWholeValue = (t: SchemaAST.Link["transformation"]): boolean => {
  const decode = (t.decode as { readonly transform?: unknown }).transform;
  const encode = (t.encode as { readonly transform?: unknown }).transform;
  return (
    (decode === Option.fromNullOr && encode === Option.getOrNull) ||
    (decode === Option.fromUndefinedOr && encode === Option.getOrUndefined)
  );
};

const isPassthrough = (t: SchemaAST.Link["transformation"]): boolean =>
  t.decode === SchemaGetter.passthrough() &&
  t.encode === SchemaGetter.passthrough();

/**
 * Effect's `SchemaAST.getContextOwner`, which effect 4.1.4 marks internal, so
 * it is read from the module as optional rather than imported by name. Tests
 * replace `read` to check that a missing one fails closed.
 */
export const contextOwner: { read: unknown } = {
  read: (SchemaAST as unknown as { readonly getContextOwner?: unknown })
    .getContextOwner,
};

/**
 * The node `shape` describes without its encoding, which Effect keeps for each
 * node it copies to add one, or `undefined` when `contextOwner` is no function
 * or answers a node that still has an encoding, so the value is read whole.
 */
const bodyOf = (shape: Shape): Shape | undefined => {
  const read = contextOwner.read;
  if (typeof read !== "function") return undefined;
  const body: unknown = read(shape);
  return SchemaAST.isAST(body) && body.encoding === undefined
    ? body
    : undefined;
};

/**
 * The representation id Effect sets on a declaration it builds, as
 * `effect/schema/Option` on `Schema.Option`.
 */
const representationOf = (shape: Shape): unknown =>
  (shape.annotations?.["representation"] as { id?: unknown } | undefined)?.id;

/**
 * Whether `shape` is a `Schema.Class` by the markers Effect sets on it: the
 * constructor and sentinel annotations, and a link whose encode getter is the
 * passthrough.
 */
const isClass = (shape: Shape, link: SchemaAST.Link): boolean =>
  shape._tag === "Declaration" &&
  shape.annotations?.["~constructor"] !== undefined &&
  shape.annotations?.["~sentinels"] !== undefined &&
  link.transformation.encode === SchemaGetter.passthrough();

/**
 * Whether the one link of `shape` keeps every secret where the wire holds it,
 * by a transformation Effect builds and marks, which the kit trusts as it
 * trusts Effect's `Redacted` id:
 *
 * - A passthrough on both getters whose decoded side is exactly `toType` of the
 *   wire, as `Schema.decode` of a passthrough leaves it;
 * - Effect's `Option`, by its representation id, from `optionFromNullOr` or
 *   `optionFromUndefinedOr`, whose type parameter is `toType` of the wire's one
 *   member that is neither `null` nor `undefined`;
 * - A `Schema.Class`, whose type parameter is the wire itself.
 *
 * A forged marker is review's to catch.
 */
const keepsSecretPlaces = (shape: Shape, link: SchemaAST.Link): boolean => {
  const wire = link.to;
  if (isPassthrough(link.transformation)) {
    const body = bodyOf(shape);
    return body !== undefined && body === SchemaAST.toType(wire);
  }
  if (shape._tag !== "Declaration" || shape.typeParameters.length !== 1)
    return false;
  if (isClass(shape, link)) return shape.typeParameters[0] === wire;
  if (
    representationOf(shape) !== "effect/schema/Option" ||
    !wrapsWholeValue(link.transformation)
  )
    return false;
  const values = Arr.filter(
    membersOf(wire),
    (m) => m._tag !== "Null" && m._tag !== "Undefined",
  );
  return (
    values.length === 1 &&
    shape.typeParameters[0] === SchemaAST.toType(values[0]!)
  );
};

/**
 * How a stored value of `shape`, which has an encoding and holds a secret, is
 * read. Effect parses a stored value with the wire node, the last link's
 * schema, first.
 *
 * - `"decoded"`: only the decoded body holds secrets, and the one link is a
 *   passthrough to exactly `toEncoded` of that body, as `Schema.encode` of a
 *   passthrough leaves it, so the stored value is the body's own encoded form
 *   and is walked by `shape`'s own structure.
 * - The wire node: only it holds secrets, and a decoded body that holds none, its
 *   own encodings included, cannot make one from a plain wire field.
 * - `"whole"`: anything else, such as secrets on both sides, a secret in an
 *   earlier link, or secrets only in the decoded body behind any other link, so
 *   a transformation stands between the stored value and a secret, unless the
 *   one link keeps every secret where the wire holds it.
 */
const reading = (shape: Shape): "decoded" | "whole" | Shape | undefined => {
  const links = shape.encoding;
  if (links === undefined) return undefined;
  const link = links[links.length - 1]!;
  const earlier = Arr.some(links.slice(0, -1), (l) => hasSecret(l.to));
  const wire = hasSecret(link.to);
  const decoded = Arr.some(decodedChildren(shape), hasSecret);
  if (!earlier && !wire && decoded) {
    const body = bodyOf(shape);
    return links.length === 1 &&
      isPassthrough(link.transformation) &&
      body !== undefined &&
      link.to === SchemaAST.toEncoded(body)
      ? "decoded"
      : "whole";
  }
  if (!earlier && wire && !decoded) return link.to;
  if (links.length === 1 && wire && keepsSecretPlaces(shape, link))
    return link.to;
  return "whole";
};

/**
 * The field names `shape` declares anywhere beneath it, and whether any of its
 * records' keys hold a secret, read from the walk `SecretSchema.hasSecret`
 * reads, with its skips; past its suspension limit, the keys read as secret.
 */
const keysOf = (() => {
  const found = new WeakMap<
    Shape,
    { readonly named: ReadonlySet<string>; readonly secret: boolean }
  >();
  return (shape: Shape) => {
    const known = found.get(shape);
    if (known !== undefined) return known;
    const { nodes, limited } = SecretSchema.reachable(shape);
    const named = new Set<string>();
    let secret = limited;
    for (const ast of nodes) {
      if (ast._tag !== "Objects") continue;
      for (const p of ast.propertySignatures) named.add(String(p.name));
      if (ownSecretKeys(ast)) secret = true;
    }
    const keys = { named, secret };
    found.set(shape, keys);
    return keys;
  };
})();

/**
 * Whether a key of one of the struct's own records holds a secret.
 */
const ownSecretKeys = (shape: SchemaAST.Objects): boolean =>
  Arr.some(shape.indexSignatures, (i) => hasSecret(i.parameter));

/**
 * Every object key in `json` that is no declared field and no system field.
 */
const recordKeys = (
  json: JSONValue,
  named: ReadonlySet<string>,
): Array<string> => {
  if (Arr.isArray(json)) return Arr.flatMap(json, (j) => recordKeys(j, named));
  if (!isRecord(json)) return [];
  return Arr.flatMap(Rec.toEntries(json), ([key, item]) => [
    ...(named.has(key) || systemFields.has(key) ? [] : [key]),
    ...recordKeys(item, named),
  ]);
};

/**
 * `json` as a secret whole. A key is not a leaf the text backstop reads, so
 * when `shape` holds a record whose keys are secret, each key that is no
 * declared or system field is kept on its own first.
 */
const whole = (
  shape: Shape,
  json: JSONValue,
  onSecret: (value: JSONValue) => JSONValue,
): JSONValue => {
  const keys = keysOf(shape);
  if (keys.secret)
    for (const key of recordKeys(json, keys.named)) onSecret(key);
  return onSecret(json);
};

const isObject = (json: JSONValue): json is { [key: string]: JSONValue } =>
  typeof json === "object" && json !== null && !Arr.isArray(json);

/**
 * A Convex encoded leaf, such as `{"$integer": …}` or `{"$bytes": …}`, or a
 * marker: one key that starts with `$`.
 */
const isWrapped = (json: JSONValue): boolean => {
  if (!isObject(json)) return false;
  const keys = Rec.keys(json);
  return keys.length === 1 && pipe(keys[0]!, Str.startsWith("$"));
};

const isMarker = (json: JSONValue): boolean =>
  isObject(json) && Rec.keys(json).length === 1 && markerKey in json;

const isRecord = (json: JSONValue): json is { [key: string]: JSONValue } =>
  isObject(json) && !isWrapped(json);

/**
 * Whether `json` can be a value of `ast`, for choosing a union's members. Nodes
 * the walk does not look into fit anything.
 */
const fits = (
  ast: SchemaAST.AST,
  json: JSONValue,
  ancestry: Set<SchemaAST.AST> = new Set(),
): boolean => {
  // A stored value is parsed by the wire node, so a member's fit is the wire's.
  const wire = wireOf(ast);
  if (wire !== undefined) return fits(wire, json, ancestry);
  switch (ast._tag) {
    case "Objects":
      return isRecord(json);
    case "Arrays":
      return Arr.isArray(json);
    case "String":
    case "TemplateLiteral":
      return typeof json === "string";
    case "Number":
      return typeof json === "number" || (isObject(json) && "$float" in json);
    case "BigInt":
      return isObject(json) && "$integer" in json;
    case "Boolean":
      return typeof json === "boolean";
    case "Null":
      return json === null;
    case "Literal":
      return typeof ast.literal === "bigint"
        ? isObject(json) && "$integer" in json
        : json === ast.literal;
    case "Union":
      return Arr.some(ast.types, (t) => fits(t, json, ancestry));
    case "Suspend": {
      if (ancestry.has(ast)) return true;
      ancestry.add(ast);
      const fit = fits(ast.thunk(), json, ancestry);
      ancestry.delete(ast);
      return fit;
    }
    case "Declaration":
      // A secret is stored as what its inner type encodes to, so a union
      // member that is a secret fits only those values.
      return (
        !isSecretNode(ast) ||
        Arr.some(ast.typeParameters, (t) => fits(t, json, ancestry))
      );
    default:
      return true;
  }
};

/**
 * `json` with `onSecret` applied at every position where `shape` puts a secret.
 * A value whose structure the shape cannot follow, beneath a node that holds a
 * secret, is treated as secret whole: the walk fails closed. A marker is never
 * walked again, so marking is idempotent and overlapping members of a union
 * mark a shared field once.
 *
 * It is a tripwire for the shapes honest code writes, not a guard against a
 * hand-built AST. Its limits: it trusts Effect's own markers, the `Option`
 * representation id and the `Schema.Class` annotations, so a forged one walks
 * the wire node where the transformation may move a value; it marks whole a
 * value whose transformation it cannot name, where a narrower mark would be
 * sound; it keeps as text the leaves of a value it marks whole, but not the
 * keys of a composite secret such as `Schema.RedactedFromValue` of a record;
 * and it reads Effect's internal `getContextOwner`, so without it, or if it
 * keeps the encoding, a value behind a passthrough is read whole.
 */
const walk = (
  shape: SchemaAST.AST,
  json: JSONValue,
  onSecret: (value: JSONValue) => JSONValue,
  unconsumed: Set<SchemaAST.AST> = new Set(),
): JSONValue => {
  if (isMarker(json)) return json;
  if (isSecretNode(shape)) return whole(shape, json, onSecret);
  if (!hasSecret(shape)) return json;
  const read = reading(shape);
  if (read === "whole") return whole(shape, json, onSecret);
  if (read !== undefined && read !== "decoded")
    return walk(read, json, onSecret, unconsumed);
  switch (shape._tag) {
    case "Objects": {
      if (!isRecord(json) || ownSecretKeys(shape))
        return whole(shape, json, onSecret);
      const named = new Map(
        Arr.map(shape.propertySignatures, (p) => [String(p.name), p.type]),
      );
      return Rec.fromEntries(
        Arr.map(Rec.toEntries(json), ([key, item]) => {
          const type = named.get(key);
          return [
            key,
            type !== undefined
              ? walk(type, item, onSecret)
              : Arr.reduce(shape.indexSignatures, item, (value, index) =>
                  walk(index.type, value, onSecret),
                ),
          ];
        }),
      );
    }
    case "Arrays": {
      if (!Arr.isArray(json)) return whole(shape, json, onSecret);
      const [rest, ...post] = shape.rest;
      return Arr.map(json, (item, i) => {
        if (i < shape.elements.length)
          return walk(shape.elements[i]!, item, onSecret);
        const fromEnd = json.length - i;
        if (fromEnd <= post.length)
          return walk(post[post.length - fromEnd]!, item, onSecret);
        return rest === undefined ? item : walk(rest, item, onSecret);
      });
    }
    case "Union": {
      const members = Arr.filter(shape.types, (t) => fits(t, json));
      if (members.length === 0) return whole(shape, json, onSecret);
      return Arr.reduce(members, json, (value, member) =>
        walk(member, value, onSecret, unconsumed),
      );
    }
    case "Suspend": {
      if (unconsumed.has(shape)) return json;
      unconsumed.add(shape);
      const walked = walk(shape.thunk(), json, onSecret, unconsumed);
      unconsumed.delete(shape);
      return walked;
    }
    case "Declaration":
      return Arr.reduce(shape.typeParameters, json, (value, parameter) =>
        walk(parameter, value, onSecret, unconsumed),
      );
    default:
      return whole(shape, json, onSecret);
  }
};

const replaceAt = (
  json: JSONValue,
  path: ReadonlyArray<string>,
  replace: (value: JSONValue) => JSONValue,
): JSONValue => {
  if (path.length === 0) return replace(json);
  const [head, ...rest] = path as [string, ...Array<string>];
  if (Arr.isArray(json)) {
    return Arr.map(json, (item, i) =>
      `${i}` === head ? replaceAt(item, rest, replace) : item,
    );
  }
  if (isRecord(json)) {
    return Rec.fromEntries(
      Arr.map(Rec.toEntries(json), ([key, item]) => [
        key,
        key === head ? replaceAt(item, rest, replace) : item,
      ]),
    );
  }
  return json;
};

const walkPlaced = (
  json: JSONValue,
  placements: ReadonlyArray<Placement>,
  onSecret: (value: JSONValue) => JSONValue,
): JSONValue =>
  Arr.reduce(placements, json, (value, { at, shape }) =>
    replaceAt(value, at, (inner) => walk(shape, inner, onSecret)),
  );

/**
 * Whether the field at `fieldPath` of a document of `shape` holds a secret, or
 * sits under one.
 */
export const sensitiveAt = (
  shape: Shape,
  fieldPath: ReadonlyArray<string>,
): boolean => {
  const at = (
    ast: SchemaAST.AST,
    path: ReadonlyArray<string>,
    ancestry: Set<SchemaAST.AST>,
  ): boolean => {
    if (isSecretNode(ast)) return true;
    if (!hasSecret(ast)) return false;
    if (path.length === 0) return true;
    const read = reading(ast);
    if (read === "whole") return true;
    if (read !== undefined && read !== "decoded")
      return at(read, path, ancestry);
    const [head, ...rest] = path as [string, ...Array<string>];
    switch (ast._tag) {
      case "Objects": {
        if (ownSecretKeys(ast)) return true;
        const property = Option.getOrUndefined(
          Arr.findFirst(ast.propertySignatures, (p) => String(p.name) === head),
        );
        // A segment is consumed here, so a suspension met again further down
        // the path is a new descent, not a cycle.
        return property !== undefined
          ? at(property.type, rest, new Set())
          : Arr.some(ast.indexSignatures, (i) => at(i.type, rest, new Set()));
      }
      case "Union":
        return Arr.some(ast.types, (t) => at(t, path, ancestry));
      case "Declaration":
        return Arr.some(ast.typeParameters, (t) => at(t, path, ancestry));
      case "Suspend": {
        if (ancestry.has(ast)) return false;
        ancestry.add(ast);
        const found = at(ast.thunk(), path, ancestry);
        ancestry.delete(ast);
        return found;
      }
      default:
        return hasSecret(ast);
    }
  };
  return at(shape, fieldPath, new Set());
};

/**
 * Which values the kernel treats as secret: the shapes of a table's documents,
 * of a function's arguments and of its return value.
 */
export interface Policy {
  readonly table: (componentPath: string, table: string) => Shape | undefined;
  readonly args: (functionPath: FunctionPath) => Shape | undefined;
  readonly returns: (functionPath: FunctionPath) => Shape | undefined;
}

/**
 * A schema the policy builds the first time it needs it, as Confect's specs and
 * tables keep theirs.
 */
export type Lazy = () => Schema.Top;

/**
 * The schemas a policy reads its secret nodes from, by component path, then
 * table name or `module:export`. Row 8's codegen fills this from the Confect
 * specs. A test that declares it by hand writes the same record.
 */
export interface Declared {
  readonly tables?: Readonly<Record<string, Readonly<Record<string, Lazy>>>>;
  readonly functions?: Readonly<
    Record<
      string,
      Readonly<
        Record<string, { readonly args?: Lazy; readonly returns?: Lazy }>
      >
    >
  >;
}

const memo = <A>(compute: (key: string) => A) => {
  const cache = new Map<string, A>();
  return (key: string): A => {
    if (!cache.has(key)) cache.set(key, compute(key));
    return cache.get(key)!;
  };
};

/**
 * A policy from `declared`'s schemas. Each schema is built the first time its
 * shape is asked for.
 */
export const policy = (declared: Declared): Policy => {
  const split = (key: string) =>
    pipe(key, Str.split("\u0000")) as [string, string];
  const table = memo((key) => {
    const [componentPath, name] = split(key);
    return declared.tables?.[componentPath]?.[name]?.().ast;
  });
  const fn = (part: "args" | "returns") =>
    memo((key) => {
      const [componentPath, udfPath] = split(key);
      return declared.functions?.[componentPath]?.[udfPath]?.[part]?.().ast;
    });
  const args = fn("args");
  const returns = fn("returns");
  return {
    table: (componentPath, name) => table(`${componentPath}\u0000${name}`),
    args: ({ componentPath, udfPath }) =>
      args(`${componentPath}\u0000${udfPath}`),
    returns: ({ componentPath, udfPath }) =>
      returns(`${componentPath}\u0000${udfPath}`),
  };
};

export const none: Policy = policy({});

/**
 * Two declarations as one: `second`'s entries win where both name a table or
 * function.
 */
export const merge = (first: Declared, second: Declared): Declared => {
  const each = <A>(
    a: Readonly<Record<string, Readonly<Record<string, A>>>> | undefined,
    b: Readonly<Record<string, Readonly<Record<string, A>>>> | undefined,
  ) =>
    Rec.fromEntries(
      Arr.map(
        [...new Set([...Rec.keys(a ?? {}), ...Rec.keys(b ?? {})])],
        (componentPath) => [
          componentPath,
          { ...a?.[componentPath], ...b?.[componentPath] },
        ],
      ),
    );
  return {
    tables: each(first.tables, second.tables),
    functions: each(first.functions, second.functions),
  };
};

/**
 * A component kit's declaration, keyed from the component (`""` for itself,
 * `child` for a component it mounts), as the backend keys it at
 * `componentPath`.
 */
export const qualify = (
  declared: Declared,
  componentPath: string,
): Declared => {
  const rekey = <A>(
    record: Readonly<Record<string, A>> | undefined,
  ): Record<string, A> =>
    Rec.mapKeys(record ?? {}, (relative) =>
      relative === "" ? componentPath : `${componentPath}/${relative}`,
    );
  return {
    tables: rekey(declared.tables),
    functions: rekey(declared.functions),
  };
};

/**
 * `base` with `declared`'s schemas added; `declared` wins where both name one.
 */
export const extend = (base: Policy, declared: Declared): Policy => {
  const added = policy(declared);
  return {
    table: (componentPath, name) =>
      added.table(componentPath, name) ?? base.table(componentPath, name),
    args: (functionPath) => added.args(functionPath) ?? base.args(functionPath),
    returns: (functionPath) =>
      added.returns(functionPath) ?? base.returns(functionPath),
  };
};

/**
 * A Confect database schema's tables, as a policy's `tables` entry for one
 * component. No table's schema is built until the kernel asks for its shape.
 */
export const tablesOf = (
  databaseSchema: DatabaseSchema.AnyWithProps,
): Readonly<Record<string, Lazy>> =>
  Rec.fromEntries(
    Arr.map(
      Rec.values(DatabaseSchema.tables(databaseSchema)),
      (table: { readonly tableName: string; readonly Fields: Schema.Top }) => [
        table.tableName,
        () => table.Fields,
      ],
    ),
  );

/**
 * The text a secret leaf can show in free text: a string itself, a number or an
 * int64 as its decimal digits.
 */
const leafTexts = (json: JSONValue): Array<string> => {
  if (typeof json === "string") return [json];
  if (typeof json === "number") return [String(json)];
  if (Arr.isArray(json)) return Arr.flatMap(json, leafTexts);
  if (isObject(json)) {
    if ("$integer" in json) {
      try {
        const integer = jsonToConvex(json);
        return typeof integer === "bigint" ? [integer.toString()] : [];
      } catch {
        return [];
      }
    }
    if (isWrapped(json)) return [];
    // A document's own fields are not the secret, as the backstop leaves them.
    return Arr.flatMap(Rec.toEntries(json), ([key, item]) =>
      systemFields.has(key) ? [] : leafTexts(item),
    );
  }
  return [];
};

/**
 * The raw secrets the kernel has seen under a secret node, in the order it
 * first saw each, with every string a compound secret holds beneath it. This
 * store is replay state: it lives in memory beside the world and is never
 * written to an artifact. A snapshot's markers name entries here by position.
 */
export class Secrets {
  private readonly values: Array<JSONValue> = [];
  private readonly refs = new Map<string, number>();
  private readonly texts = new Set<string>();

  /**
   * Keep `value` and answer its position. A value kept before answers its first
   * position.
   */
  keep(value: JSONValue): number {
    const key = Json.stringify(value);
    const known = this.refs.get(key);
    if (known !== undefined) return known;
    this.values.push(value);
    this.refs.set(key, this.values.length - 1);
    for (const text of leafTexts(value)) this.texts.add(text);
    return this.values.length - 1;
  }

  raw(ref: number): JSONValue | undefined {
    return this.values[ref];
  }

  /**
   * Every kept secret's text long enough to search free text for, longest
   * first, so a secret inside another is never marked half.
   */
  searchable(): ReadonlyArray<string> {
    return Arr.filter(
      [...this.texts],
      (text) => text.length >= searchableLength,
    ).sort((a, b) => b.length - a.length);
  }

  copy(): Secrets {
    const copy = new Secrets();
    for (const value of this.values) copy.keep(value);
    return copy;
  }
}

/**
 * Keep every secret of `value` that `placements` put there, before it is
 * validated, so a validation error can already mark it.
 */
export const keep = (
  value: unknown,
  placements: ReadonlyArray<Placement>,
  secrets: Secrets,
): void => {
  if (placements.length === 0) return;
  let json: JSONValue;
  try {
    json = convexToJson(value as Value);
  } catch {
    // A value Convex cannot encode is never stored or passed, so it reaches no
    // artifact as a value.
    return;
  }
  walkPlaced(json, placements, (secret) => {
    secrets.keep(secret);
    return secret;
  });
};

const containsSecret = (text: string, searchable: ReadonlyArray<string>) =>
  Arr.some(searchable, (secret) => pipe(text, Str.includes(secret)));

/**
 * The backstop beneath every schema walk: each string, outside a marker, that
 * holds a kept secret, replaced by `replace`.
 */
const backstop = (
  json: JSONValue,
  searchable: ReadonlyArray<string>,
  replace: (value: JSONValue) => JSONValue,
): JSONValue => {
  if (searchable.length === 0) return json;
  const go = (value: JSONValue): JSONValue => {
    if (typeof value === "string")
      return containsSecret(value, searchable) ? replace(value) : value;
    if (Arr.isArray(value)) return Arr.map(value, go);
    if (isObject(value)) {
      if (isWrapped(value)) return value;
      // A document's ID and creation time are its identity, never a secret
      // value, even when a secret field holds the same ID. Convex reserves
      // these names for system fields, so no user value is skipped.
      return Rec.fromEntries(
        Arr.map(Rec.toEntries(value), ([key, item]) => [
          key,
          systemFields.has(key) ? item : go(item),
        ]),
      );
    }
    return value;
  };
  return go(json);
};

const systemFields = new Set(["_id", "_creationTime"]);

/**
 * `json`, a document bound for a snapshot, with every secret its placements put
 * there, and every string holding a kept secret, replaced by a marker that
 * names the raw value's position in `secrets`. The walk never enters a marker,
 * so marking a marked value changes nothing.
 */
export const mark = (
  json: JSONValue,
  placements: ReadonlyArray<Placement>,
  secrets: Secrets,
): JSONValue => {
  const toMarker = (value: JSONValue): JSONValue => ({
    [markerKey]: secrets.keep(value),
  });
  return backstop(
    walkPlaced(json, placements, toMarker),
    secrets.searchable(),
    toMarker,
  );
};

const utf8 = new TextEncoder();

const holds = (bytes: Uint8Array, needle: Uint8Array): boolean => {
  if (needle.length === 0) return false;
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
};

/**
 * A stored file's bytes as a snapshot writes them: base64, or a marker in their
 * place when they hold a kept secret's UTF-8 text. File bytes have no schema,
 * so only the backstop's rule applies, and base64 would otherwise hide the
 * secret from it while any reader could decode it. A restore given the secrets
 * puts the bytes back as they were.
 */
export const markBytes = (bytes: Uint8Array, secrets: Secrets): JSONValue => {
  const base64 = Base64.fromByteArray(bytes);
  return Arr.some(secrets.searchable(), (secret) =>
    holds(bytes, utf8.encode(secret)),
  )
    ? { [markerKey]: secrets.keep(base64) }
    : base64;
};

/**
 * `value` as an artifact other than a snapshot writes it: every secret its
 * placements put there, and every string holding a kept secret, replaced by the
 * marker text.
 */
export const markValue = (
  value: Value,
  placements: ReadonlyArray<Placement>,
  secrets: Secrets,
): Value => {
  let json: JSONValue;
  try {
    json = convexToJson(value);
  } catch {
    return value;
  }
  const marked = backstop(
    walkPlaced(json, placements, () => marker),
    secrets.searchable(),
    () => marker,
  );
  return marked === json ? value : jsonToConvex(marked);
};

/**
 * `json` with each marker replaced by the raw value it names in `secrets`, or
 * `SnapshotSecretMissing` for the first marker the store cannot answer.
 */
export const unmark = (
  json: JSONValue,
  secrets: Secrets,
): Result.Result<JSONValue, KernelRefusal.SnapshotSecretMissing> => {
  let missing: unknown = undefined;
  const go = (value: JSONValue): JSONValue => {
    if (Arr.isArray(value)) return Arr.map(value, go);
    if (!isObject(value)) return value;
    if (isMarker(value)) {
      const ref = value[markerKey];
      const raw = typeof ref === "number" ? secrets.raw(ref) : undefined;
      if (raw === undefined) missing ??= ref;
      return raw ?? null;
    }
    return Rec.fromEntries(
      Arr.map(Rec.toEntries(value), ([key, item]) => [key, go(item)]),
    );
  };
  const unmarked = go(json);
  return missing === undefined
    ? Result.succeed(unmarked)
    : Result.fail(
        KernelRefusal.SnapshotSecretMissing.make({
          ref: Json.stringify(missing),
          message: `The snapshot marks a secret at ${Json.stringify(missing)}, which the secrets passed to restore do not hold. Restore with the secrets of the backend that exported it.`,
        }),
      );
};

/**
 * `json` with every string value that holds a kept secret replaced by the
 * marker, as the backstop marks one: keys, encoded bytes and integers, and
 * system fields stay as they are.
 */
export const scrubJson = (json: JSONValue, secrets: Secrets): JSONValue =>
  backstop(json, secrets.searchable(), () => marker);

/**
 * `secret` inside a RegExp's source, as the engine escapes it, or with `/`
 * escaped when it is no valid pattern.
 */
const sourceOf = (secret: string): string => {
  try {
    return new RegExp(secret, "u").source;
  } catch {
    return pipe(secret, Str.replaceAll("/", "\\/"));
  }
};

/**
 * Every form in which a printer a failure reaches writes `secret`: raw; inside
 * a JSON string; as Node's inspector escapes it inside each of its three quote
 * styles; as pretty-format writes it for vitest's diff, with only `"` and `\`
 * escaped; and inside a RegExp's source, with `/` and line ends escaped. C1
 * controls and lone surrogates are escaped as each escaper writes them, since
 * each form comes from the escaper itself: the inspector quotes with `'` unless
 * the text holds one, then `"`, then a backtick, and when the text holds all
 * three it quotes with `'` and escapes each one inside.
 */
const formsOf = (secret: string): ReadonlyArray<string> => {
  const quoted = (text: string) =>
    Util.inspect(text, { maxStringLength: Infinity, breakLength: Infinity });
  const forms = [
    secret,
    pipe(Json.stringify(secret), Str.slice(1, -1)),
    pipe(quoted(`${secret}'"\``), Str.slice(1, -5)),
    pipe(format(secret, getDefaultFormatOptions()), Str.slice(1, -1)),
    sourceOf(secret),
  ];
  if (!pipe(secret, Str.includes('"')))
    forms.push(pipe(quoted(`'${secret}`), Str.slice(2, -1)));
  if (!pipe(secret, Str.includes("`")))
    forms.push(pipe(quoted(`'"${secret}`), Str.slice(3, -1)));
  return [...new Set(forms)];
};

/**
 * Every form in which Node's inspector prints `secret`'s UTF-8 bytes, matched
 * against its text with each run of whitespace read as one space, since it pads
 * a long array's entries into columns: hex, as in a `Buffer` or an
 * `ArrayBuffer`'s contents, and unsigned and signed decimals, as in a
 * `Uint8Array` and an `Int8Array`.
 */
const byteFormsOf = (secret: string): ReadonlyArray<string> => {
  const bytes = [...utf8.encode(secret)];
  return [
    Arr.join(
      Arr.map(bytes, (byte) => pipe(byte.toString(16), Str.padStart(2, "0"))),
      " ",
    ),
    Arr.join(Arr.map(bytes, String), ", "),
    Arr.join(
      Arr.map(bytes, (byte) => String(byte > 127 ? byte - 256 : byte)),
      ", ",
    ),
  ];
};

/**
 * What the kit searches a printed failure for, worked out once per failure:
 * every kept secret's forms and the forms of its bytes.
 */
interface Needles {
  readonly forms: ReadonlyArray<string>;
  readonly bytes: ReadonlyArray<string>;
}

const needlesOf = (secrets: Secrets): Needles => {
  const searchable = secrets.searchable();
  return {
    forms: Arr.flatMap(searchable, formsOf),
    bytes: Arr.flatMap(searchable, byteFormsOf),
  };
};

/**
 * Whether `text` shows a kept secret in any form a printer writes it, its bytes
 * included.
 */
const shows = (text: string, needles: Needles): boolean => {
  if (Arr.some(needles.forms, (form) => pipe(text, Str.includes(form))))
    return true;
  const spaced = pipe(text, Str.replace(/\s+/gu, " "));
  return Arr.some(needles.bytes, (form) => pipe(spaced, Str.includes(form)));
};

/**
 * The limits within which the kit prints a failure: 8 levels of nesting, four
 * times Node's default of 2; 1,000 entries, ten times its default of 100; and
 * 100,000 characters, ten times its default of 10,000. vitest's diff printer is
 * held to the same 8 levels, where its own default is 20.
 */
const limits = {
  depth: 8,
  entries: 1_000,
  characters: 100_000,
} as const;

/**
 * `value` as Node's inspector prints it within `limits` raised by `beyond`,
 * hidden properties included and on one line.
 */
const inspected = (value: unknown, beyond: number): string =>
  Util.inspect(value, {
    depth: limits.depth + beyond,
    maxArrayLength: limits.entries + beyond,
    maxStringLength: limits.characters + beyond,
    showHidden: true,
    breakLength: Infinity,
  });

/**
 * Every key and leaf of what vitest's own error serializer makes of `value`, as
 * its reporter receives it from a worker. The serializer keeps a cycle as a
 * cycle, so its result is read once per object rather than stringified.
 */
const serialized = (value: unknown): ReadonlyArray<string> => {
  const texts: Array<string> = [];
  const seen = new Set<object>();
  const read = (node: unknown): void => {
    if (typeof node === "string") texts.push(node);
    else if (typeof node !== "object" || node === null)
      texts.push(String(node));
    else if (!seen.has(node)) {
      seen.add(node);
      for (const [key, item] of Rec.toEntries(
        node as Record<string, unknown>,
      )) {
        texts.push(key);
        read(item);
      }
    }
  };
  read(serializeValue(value));
  return texts;
};

/**
 * What vitest's `processError` adds for each link of `thrown`'s `cause` chain
 * it diffs, one with `showDiff`, or with `actual` and `expected` both defined:
 * each of the two as pretty-format prints it, at `limits.depth` raised by
 * `beyond`. The diff it also prints is made of these same lines. It reads the
 * chain and never writes it.
 */
const diffed = (thrown: unknown, beyond: number): ReadonlyArray<string> => {
  const options = { maxDepth: limits.depth + beyond };
  const texts: Array<string> = [];
  const seen = new Set<object>();
  for (
    let link: unknown = thrown;
    typeof link === "object" && link !== null && !seen.has(link);
    link = (link as { readonly cause?: unknown }).cause
  ) {
    seen.add(link);
    const { showDiff, actual, expected } = link as {
      readonly showDiff?: unknown;
      readonly actual?: unknown;
      readonly expected?: unknown;
    };
    if (
      showDiff === true ||
      (showDiff === undefined && actual !== undefined && expected !== undefined)
    )
      texts.push(
        format(expected, getDefaultFormatOptions(options)),
        format(actual, getDefaultFormatOptions(options)),
      );
  }
  return texts;
};

/**
 * Whether a printer a failure reaches shows a kept secret in `thrown`, or the
 * kit cannot tell. The printers are Node's inspector, as a runner prints a
 * report; vitest's own serializer, which reads getters and `toJSON`; vitest's
 * diff printer, for each link it diffs; `String(thrown)`; and Effect's report
 * of it as a defect, `Cause.pretty(Cause.die(thrown))`, as an Effect test that
 * fails with it prints, which also renders each `Cause` on its `cause` chain.
 * The inspector and the diff printer each print twice, the second time with
 * every limit one higher, and a difference means the first was cut, as does a
 * `Buffer` the inspector cuts past its first fifty bytes. A cut, or a printer
 * that throws, answers yes.
 */
const showsSecret = (thrown: unknown, needles: Needles): boolean => {
  try {
    const printed = inspected(thrown, 0);
    const diffs = diffed(thrown, 0);
    if (
      inspected(thrown, 1) !== printed ||
      /\.\.\. \d+ more bytes?>/u.test(printed) ||
      Json.stringify(diffed(thrown, 1)) !== Json.stringify(diffs)
    )
      return true;
    return Arr.some(
      [
        printed,
        ...diffs,
        String(thrown),
        Cause.pretty(Cause.die(thrown)),
        ...serialized(thrown),
      ],
      (text) => shows(text, needles),
    );
  } catch {
    return true;
  }
};

/**
 * The name a replacement carries: `thrown`'s own when it is a string that shows
 * no kept secret, otherwise `Error`.
 */
const nameOf = (thrown: unknown, needles: Needles): string => {
  try {
    const name: unknown =
      typeof thrown === "object" && thrown !== null
        ? (thrown as { readonly name?: unknown }).name
        : undefined;
    return typeof name === "string" && !shows(name, needles) ? name : "Error";
  } catch {
    return "Error";
  }
};

/**
 * A failure report for `thrown`, whatever was thrown, judged once by what the
 * printers a failure reaches show of it.
 *
 * - The printers are Node's inspector, hidden properties included, on one line
 *   and within `limits` (8 levels, 1,000 entries, 100,000 characters); vitest's
 *   own error serializer, `serializeValue` from `@vitest/utils/serialize`,
 *   which runs getters and `toJSON`; vitest's diff printer, pretty-format of
 *   `actual` and `expected` for each link of the `cause` chain `processError`
 *   diffs, within the same 8 levels; `String(thrown)`; and Effect's report of
 *   `thrown` as a defect, which also renders each Effect `Cause` on its `cause`
 *   chain, as a Confect function's defect carries one.
 * - A kept secret is searched for raw; JSON-escaped; as the inspector escapes it
 *   in each of its three quote styles; as pretty-format escapes it;
 *   RegExp-escaped; and as the inspector prints its UTF-8 bytes in a `Buffer`,
 *   an `ArrayBuffer`, a `DataView`, a `Uint8Array` or an `Int8Array`. Each
 *   escaped form, C1 controls and lone surrogates included, comes from the
 *   escaper itself.
 * - When no printer shows one, the report is `thrown` itself.
 * - When one does, the report is `new Error("[redacted]")` named after `thrown`,
 *   or `Error` when its name is not a string or shows a kept secret, with the
 *   stack `<name>: [redacted]`. It carries no printed text, no `cause` and no
 *   fields, so a product test sees only the name and the marker, and
 *   `instanceof`, a `Cause` on `cause` and a match on its fields no longer
 *   apply.
 * - A failure the inspector or the diff printer cuts at a limit, and one a
 *   printer throws on, as a throwing getter or a revoked proxy makes one, is
 *   replaced the same way, though it may hold no secret. So the scrubbing never
 *   throws.
 * - A thrown string that shows a kept secret becomes `"[redacted]"`, and a clean
 *   one is kept.
 *
 * `thrown` is never changed, so a subscription that keeps the raw error
 * compares it as it was. This is a tripwire for what honest test code throws,
 * not a guard against a forged value: a getter or proxy that answers the kit
 * differently than it later answers a runner, or a prototype changed after the
 * failure was judged, is review's to catch. Bytes in an array wider than one
 * byte, which the inspector prints as larger numbers, are not decoded.
 */
export const failure = (thrown: unknown, secrets: Secrets): unknown => {
  if (secrets.searchable().length === 0) return thrown;
  const needles = needlesOf(secrets);
  if (typeof thrown === "string")
    return shows(thrown, needles) ? marker : thrown;
  if (!showsSecret(thrown, needles)) return thrown;
  const name = nameOf(thrown, needles);
  const replacement = new Error(marker);
  replacement.name = name;
  replacement.stack = `${name}: ${marker}`;
  return replacement;
};
