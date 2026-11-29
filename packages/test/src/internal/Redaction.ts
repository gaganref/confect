import * as Util from "node:util";
import * as SecretSchema from "@confect/core/SecretSchema";
import * as DatabaseSchema from "@confect/server/DatabaseSchema";
import {
  Base64,
  convexToJson,
  jsonToConvex,
  type JSONValue,
  type Value,
} from "convex/values";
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
 * `text` with every kept secret, raw, as it appears inside a JSON string or as
 * Node's inspector escapes it inside a quoted string, replaced by the marker.
 */
export const scrubText = (text: string, secrets: Secrets): string =>
  Arr.reduce(secrets.searchable(), text, (scrubbed, secret) => {
    const escaped = pipe(Json.stringify(secret), Str.slice(1, -1));
    const inspected = pipe(
      Util.inspect(secret, {
        maxStringLength: Infinity,
        breakLength: Infinity,
      }),
      Str.slice(1, -1),
    );
    return pipe(
      scrubbed,
      Str.split(secret),
      Arr.join(marker),
      Str.split(escaped),
      Arr.join(marker),
      Str.split(inspected),
      Arr.join(marker),
    );
  });

const isPlainObject = (value: object): boolean =>
  Object.getPrototypeOf(value) === Object.prototype ||
  Object.getPrototypeOf(value) === null;

/**
 * The limits within which the kit prints a value it cannot copy. Past any of
 * them the value is marked whole rather than printed, so nothing a printer
 * would cut off can hide a secret, and printing stays bounded. Each is ten
 * times Node's own default, or more, so a value Node's inspector shows whole,
 * as a runner shows it, is shown whole here: 8 levels of nesting, 1,000 entries
 * in an array, typed array, `Map` or `Set`, 100,000 characters in a string, and
 * 10,000 values as the inspector prints them, a value shared by two paths
 * counted on each.
 */
const printLimits = {
  depth: 8,
  entries: 1_000,
  characters: 100_000,
  values: 10_000,
} as const;

/**
 * Whether Node's inspector prints `root` within `printLimits`, hidden
 * properties included, by a walk that follows it as the inspector does: own
 * data properties, string- and symbol-keyed, array and typed array elements,
 * and `Map` and `Set` entries, a cycle stopping where the inspector writes
 * `[Circular]`. It answers the constructor names a cut at the depth limit would
 * print as `[Name]`, or `undefined` past a limit.
 */
const printsWithin = (
  root: object,
):
  | {
      readonly names: ReadonlySet<string>;
      readonly bytes: ReadonlyArray<Uint8Array>;
    }
  | undefined => {
  const names = new Set<string>(["Object", "Array"]);
  const bytes: Array<Uint8Array> = [];
  let values = 0;
  const path = new Set<object>();
  const within = (value: unknown, depth: number): boolean => {
    if (typeof value === "string")
      return value.length <= printLimits.characters;
    if (typeof value !== "object" || value === null) return true;
    if (path.has(value)) return true;
    values += 1;
    if (values > printLimits.values || depth > printLimits.depth) return false;
    const name: unknown = (value as { constructor?: { name?: unknown } })
      .constructor?.name;
    if (typeof name === "string") names.add(name);
    const entries: Array<unknown> = [];
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      if (value.byteLength > printLimits.entries) return false;
      bytes.push(
        value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      );
    } else if (Arr.isArray(value) && value.length > printLimits.entries)
      return false;
    if (value instanceof Map || value instanceof Set) {
      if (value.size > printLimits.entries) return false;
      for (const entry of value instanceof Map ? value : value.values())
        entries.push(entry);
    }
    if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer))
      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor !== undefined && "value" in descriptor)
          entries.push(descriptor.value);
      }
    path.add(value);
    const inside = Arr.every(entries, (entry) => within(entry, depth + 1));
    path.delete(value);
    return inside;
  };
  return within(root, 0) ? { names, bytes } : undefined;
};

/**
 * Every text vitest's error serializer, `serializeValue` in
 * `@vitest/utils/dist/serialize.js` 5.1, writes of `root` when it is an error's
 * field: each `toJSON` result in its place, a function as `Function<name>`, a
 * typed array by its length only, and otherwise every own property name up the
 * prototype chain to `Object.prototype` with the value it reads, getters run, a
 * shared value once, and a throwing read as its error's message. `undefined`
 * when it reaches more than `printLimits.values` values or a string past
 * `printLimits.characters`.
 */
const vitestTexts = (root: object): ReadonlyArray<string> | undefined => {
  const texts: Array<string> = [];
  const seen = new Set<object>();
  const read = (value: unknown): boolean => {
    if (typeof value === "string") {
      texts.push(value);
      return value.length <= printLimits.characters;
    }
    if (typeof value === "function") {
      texts.push(`Function<${value.name}>`);
      return true;
    }
    if (typeof value !== "object" || value === null) {
      texts.push(String(value));
      return true;
    }
    if (ArrayBuffer.isView(value)) return true;
    const toJSON: unknown = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return read(toJSON.call(value));
    if (seen.has(value)) return true;
    seen.add(value);
    if (seen.size > printLimits.values) return false;
    const field = (key: string, at: () => unknown): boolean => {
      texts.push(key);
      try {
        return read(at());
      } catch (error) {
        texts.push(error instanceof Error ? error.message : String(error));
        return true;
      }
    };
    if (Arr.isArray(value))
      return Arr.every(value as Array<unknown>, (item, i) =>
        field(String(i), () => item),
      );
    for (
      let owner: object | null = value;
      owner !== null && owner !== Object.prototype;
      owner = Object.getPrototypeOf(owner) as object | null
    )
      for (const key of Object.getOwnPropertyNames(owner))
        if (!field(key, () => (value as Record<string, unknown>)[key]))
          return false;
    return true;
  };
  return read(root) ? texts : undefined;
};

/**
 * What the kit makes of a value it cannot copy: `clean`, no printer shows a
 * kept secret in it, so it is kept; `text`, one does, so it is replaced by its
 * printed text with every kept secret replaced; `marker`, it could not be
 * printed within the limits, or a printer threw, so it is replaced whole.
 */
type Judgement =
  | { readonly kind: "clean" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "marker" };

/**
 * What the kit makes of any object it reaches: a judgement of a value it cannot
 * copy, or `copy`, an error, array or plain object it copies field by field.
 */
type Verdict = Judgement | { readonly kind: "copy" };

/**
 * Judges `value` by the union of what the printers a failure reaches show of
 * it: Node's inspector within `printLimits`, hidden properties included, as a
 * runner prints a report's fields; `String(value)`, as `Cause.pretty` prints a
 * defect; and vitest's serializer. A cut in the inspector's text, or a throw
 * from any of them, marks it whole.
 */
const judge = (value: object, secrets: Secrets): Judgement => {
  try {
    const walked = printsWithin(value);
    if (walked === undefined) return { kind: "marker" };
    const { names, bytes } = walked;
    // The inspector prints bytes as hex, so a secret's UTF-8 bytes are looked
    // for in the bytes themselves.
    const needles = Arr.map(secrets.searchable(), (secret) =>
      utf8.encode(secret),
    );
    if (
      Arr.some(bytes, (held) =>
        Arr.some(needles, (needle) => holds(held, needle)),
      )
    )
      return { kind: "marker" };
    const printed = Util.inspect(value, {
      depth: printLimits.depth,
      maxArrayLength: printLimits.entries,
      maxStringLength: printLimits.characters,
      showHidden: true,
      breakLength: Infinity,
    });
    const cut =
      /\.\.\. \d+ more (?:items?|characters?|bytes?)/u.test(printed) ||
      Arr.some([...names], (name) => pipe(printed, Str.includes(`[${name}]`)));
    const read = vitestTexts(value);
    if (cut || read === undefined) return { kind: "marker" };
    // oxlint-disable-next-line typescript/no-base-to-string -- Cause.pretty prints a defect as String does, whatever its class.
    const shown = [printed, String(value), ...read];
    return Arr.some(shown, (text) => scrubText(text, secrets) !== text)
      ? { kind: "text", text: scrubText(printed, secrets) }
      : { kind: "clean" };
  } catch {
    return { kind: "marker" };
  }
};

/**
 * A failure report for `thrown`, whatever was thrown: every kept secret in its
 * text, its data and its causes marked. When nothing needs marking it is
 * `thrown` itself. Otherwise an error, an array or a plain object comes back as
 * a copy with the same prototype and fields, copied field by field, so its
 * class and tag still read the same. Any other value, at any field or as
 * `thrown` itself, in which a printer a failure reaches shows a kept secret,
 * such as the Effect `Cause` a Confect function's defect carries, comes back as
 * its printed text with every kept secret replaced, so a scrubbed `cause` that
 * was a `Cause` is then a string. So does an error or plain object with a
 * custom inspector, and an error whose own prototypes define a `message` or
 * `stack` getter, as `DOMException` does. A value comes back as the marker when
 * it cannot be printed within the limits, when its bytes hold a kept secret's
 * UTF-8 bytes, when a key or a symbol's description holds a kept secret, or
 * when reading it throws, as a throwing getter or a revoked proxy does, so the
 * scrubbing never throws. `thrown` is never changed, so a subscription that
 * keeps the raw error compares it as it was.
 *
 * It is a tripwire for what honest test code throws, not a guard against a
 * forged object: a getter, proxy or custom inspector that answers differently
 * when the kit reads it than when a printer later does is review's to catch.
 */
export const failure = (thrown: unknown, secrets: Secrets): unknown => {
  if (secrets.searchable().length === 0) return thrown;
  const shows = (text: string) => scrubText(text, secrets) !== text;
  // A key, or a symbol's description, that holds a kept secret cannot be
  // scrubbed in place, so the value holding it is replaced whole.
  const secretKey = (key: string | symbol) =>
    shows(typeof key === "string" ? key : (key.description ?? ""));
  // What it cannot copy field by field: anything but an array, a plain object
  // or an error, and an error or plain object whose printing is its own, by a
  // custom inspector, or a `message` or `stack` getter on an error's own
  // prototypes, as `DOMException` reads its message from an internal slot.
  const copyable = (value: object) => {
    if (Util.inspect.custom in value) return false;
    if (Arr.isArray(value) || isPlainObject(value)) return true;
    if (!(value instanceof Error)) return false;
    for (
      let owner: object | null = Object.getPrototypeOf(value) as object | null;
      owner !== null && owner !== Error.prototype;
      owner = Object.getPrototypeOf(owner) as object | null
    )
      for (const key of ["message", "stack"])
        if (Object.getOwnPropertyDescriptor(owner, key)?.get !== undefined)
          return false;
    return true;
  };
  const field = (value: object, key: string | symbol) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    return {
      raw: "value" in descriptor ? descriptor.value : Reflect.get(value, key),
      enumerable: descriptor.enumerable ?? false,
    };
  };
  // A value it cannot copy, such as an Effect `Cause`, a class instance, a
  // `Map` or a `Set`, is judged once, by what the printers a failure reaches
  // show of it. A value whose handling throws, such as one with a throwing
  // getter or a revoked proxy, is replaced by the marker, so nothing throws out
  // of the scrubbing.
  const verdicts = new Map<object, Verdict>();
  const verdict = (value: object): Verdict => {
    let found = verdicts.get(value);
    if (found === undefined) {
      try {
        found = copyable(value)
          ? Arr.some(Reflect.ownKeys(value), secretKey)
            ? { kind: "marker" }
            : { kind: "copy" }
          : judge(value, secrets);
      } catch {
        found = { kind: "marker" };
      }
      verdicts.set(value, found);
    }
    return found;
  };
  // First find whether anything reachable holds a kept secret. Every object is
  // visited once, so a cycle ends and a shared value is judged once.
  const visited = new Set<object>();
  const holdsSecret = (value: unknown): boolean => {
    if (typeof value === "string") return shows(value);
    if (typeof value === "symbol") return shows(value.description ?? "");
    if (typeof value !== "object" || value === null) return false;
    if (visited.has(value)) return false;
    visited.add(value);
    const found = verdict(value);
    if (found.kind !== "copy") return found.kind !== "clean";
    try {
      return Arr.some(Reflect.ownKeys(value), (key) =>
        holdsSecret(field(value, key).raw),
      );
    } catch {
      verdicts.set(value, { kind: "marker" });
      return true;
    }
  };
  if (!holdsSecret(thrown)) return thrown;
  // Then copy every reachable error, array and plain object. Each copy is
  // registered before its fields are walked, so a cycle that leads back to it
  // reaches the copy, never the raw value. A value it cannot copy whose
  // printers show a kept secret is replaced by its printed text scrubbed, and
  // one it cannot judge by the marker, so the caller's value is never changed
  // and never reaches the report.
  const copies = new Map<object, unknown>();
  const copy = (value: unknown): unknown => {
    if (typeof value === "string") return scrubText(value, secrets);
    if (typeof value === "symbol")
      return shows(value.description ?? "") ? marker : value;
    if (typeof value !== "object" || value === null) return value;
    if (copies.has(value)) return copies.get(value);
    const found = verdict(value);
    if (found.kind === "marker") return marker;
    if (found.kind === "text") return found.text;
    if (found.kind === "clean") return value;
    try {
      if (Arr.isArray(value)) {
        // The copy is registered first, so a cycle through it reaches the
        // copy. Its entries and its own other properties, such as a `code`,
        // are copied.
        const items: Array<unknown> = [];
        copies.set(value, items);
        for (const key of Reflect.ownKeys(value)) {
          if (key === "length") continue;
          const { raw, enumerable } = field(value, key);
          if (typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key))
            items[Number(key)] = copy(raw);
          else
            Object.defineProperty(items, key, {
              value: copy(raw),
              writable: true,
              enumerable,
              configurable: true,
            });
        }
        items.length = value.length;
        return items;
      }
      const target: object = Object.create(Object.getPrototypeOf(value));
      copies.set(value, target);
      for (const key of Reflect.ownKeys(value)) {
        const { raw, enumerable } = field(value, key);
        Object.defineProperty(target, key, {
          value: copy(raw),
          writable: true,
          enumerable,
          configurable: true,
        });
      }
      return target;
    } catch {
      copies.set(value, marker);
      return marker;
    }
  };
  return copy(thrown);
};
