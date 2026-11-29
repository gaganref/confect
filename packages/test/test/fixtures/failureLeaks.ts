import * as Assert from "node:assert";
import * as Util from "node:util";
import { expect } from "vitest";
import * as Cause from "effect/Cause";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Json from "../../src/internal/Json";
import * as Redaction from "../../src/internal/Redaction";

/**
 * A failure a test can throw that a printer shows a kept secret in: `core` is
 * the part of `secret` no printer escapes, so finding it in any text means the
 * secret leaked there.
 */
export interface Leak {
  readonly name: string;
  readonly core: string;
  readonly secret: string;
  readonly thrown: () => unknown;
  /**
   * Whether vitest's default reporter prints the secret of the raw failure. It
   * prints `processError`'s diff but not the pretty-format text of `actual` and
   * `expected` that `processError` sends with it, which other reporters
   * receive. An error whose cause is itself is left out, since the reporter
   * prints its chain thousands of times.
   */
  readonly reporter: boolean;
}

export class Holder {
  constructor(readonly held: unknown) {}
}

class Bag {
  constructor(readonly items: ReadonlyArray<unknown>) {}
}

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

class Detailed {
  readonly #token: string;
  constructor(token: string) {
    this.#token = token;
  }
  get detail(): string {
    return this.#token;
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

class Primitive {
  readonly #token: string;
  constructor(token: string) {
    this.#token = token;
  }
  [Symbol.toPrimitive](): string {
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
    return "a hidden field";
  }
}

/**
 * An error whose prototype reads `key` from a getter that answers `token`.
 */
const errorReading = (key: "name" | "cause", token: string): Error => {
  const error = new Error("refused");
  Object.setPrototypeOf(
    error,
    Object.create(Error.prototype, { [key]: { get: () => token } }) as object,
  );
  return error;
};

/**
 * The error `assertion` throws, as a test's assertion throws it.
 */
const caught = (assertion: () => void): unknown => {
  try {
    assertion();
  } catch (error) {
    return error;
  }
  return new Error("the assertion passed");
};

const throwing = (token: string) => () => {
  throw new Error(`cannot read ${token}`);
};

export const nested = (levels: number, inside: unknown): unknown =>
  Arr.reduce(Arr.range(1, levels), inside, (held) => new Holder(held));

const row = (
  slug: string,
  extra: string,
  name: string,
  thrown: (secret: string) => unknown,
  expected: Pick<Leak, "reporter">,
): Leak => {
  const core = `canary-${slug}-4e8b`;
  const secret = `${core}${extra}`;
  return { name, core, secret, thrown: () => thrown(secret), ...expected };
};

/**
 * Every honest shape through which a printer showed a kept secret in a failure
 * the kit returned as it was or copied, from the three reviews of the kit's
 * failure redaction.
 */
export const leaks: ReadonlyArray<Leak> = [
  row(
    "registered",
    "",
    "the Cause RegisteredFunction puts on a defect's error",
    (secret) => {
      const cause = Cause.die(new Error(`Unexpected contact: ${secret}`));
      return new Error(Cause.pretty(cause), { cause });
    },
    { reporter: true },
  ),
  row(
    "pretty",
    "",
    "a Cause whose defect only Cause.pretty prints",
    (secret) => new Error("refused", { cause: Cause.die(new Spoken(secret)) }),
    { reporter: false },
  ),
  row(
    "barecause",
    "",
    "a Cause thrown bare whose defect only Cause.pretty prints",
    (secret) => Cause.die(new Spoken(secret)),
    { reporter: false },
  ),
  row(
    "deepcause",
    "",
    "a Cause deep on a cause chain whose defect only Cause.pretty prints",
    (secret) =>
      new Error("outer", {
        cause: new Error("middle", { cause: Cause.die(new Spoken(secret)) }),
      }),
    { reporter: false },
  ),
  row(
    "quoted",
    `'"\``,
    "a secret holding all three quotes inside a Cause's defect",
    (secret) =>
      new Error("refused", {
        cause: Cause.die(new Error(`Unexpected contact: ${secret}`)),
      }),
    { reporter: true },
  ),
  row(
    "getter",
    "",
    "an own getter",
    (secret) => new Error("refused", { cause: new OwnGetter(secret) }),
    { reporter: true },
  ),
  row(
    "detail",
    "",
    "a prototype getter",
    (secret) => new Error("refused", { cause: new Detailed(secret) }),
    { reporter: true },
  ),
  row(
    "name",
    "",
    "an error whose prototype reads its name from a getter",
    (secret) => errorReading("name", secret),
    { reporter: true },
  ),
  row(
    "protocause",
    "",
    "an error whose prototype reads its cause from a getter",
    (secret) => errorReading("cause", secret),
    { reporter: true },
  ),
  row(
    "tojson",
    "",
    "a toJSON",
    (secret) =>
      new Error("refused", { cause: { toJSON: () => ({ detail: secret }) } }),
    { reporter: true },
  ),
  row(
    "errorjson",
    "",
    "an error's toJSON",
    (secret) =>
      Object.assign(new Error("refused"), {
        toJSON: () => ({ detail: secret }),
      }),
    { reporter: false },
  ),
  row(
    "tostring",
    "",
    "a toString, thrown bare",
    (secret) => new Spoken(secret),
    { reporter: false },
  ),
  row(
    "primitive",
    "",
    "a Symbol.toPrimitive, thrown bare",
    (secret) => new Primitive(secret),
    { reporter: false },
  ),
  row(
    "newline",
    "\nline",
    "a secret holding a newline",
    (secret) => new Error("refused", { cause: new Holder(secret) }),
    { reporter: true },
  ),
  row(
    "message",
    "\nline",
    "a secret holding a newline in a message",
    (secret) => new Error(`refused ${secret}`),
    { reporter: true },
  ),
  row(
    "backslash",
    "\\path",
    "a secret holding a backslash",
    (secret) => new Error("refused", { cause: new Holder(secret) }),
    { reporter: true },
  ),
  row(
    "doublequoted",
    "'`\u0001",
    "a secret the inspector quotes with double quotes",
    (secret) => new Error("refused", { cause: new Holder(secret) }),
    { reporter: true },
  ),
  row(
    "backticked",
    `'"\u0001`,
    "a secret the inspector quotes with backticks",
    (secret) => new Error("refused", { cause: new Holder(secret) }),
    { reporter: true },
  ),
  row(
    "json",
    '"\n',
    "a secret inside JSON in a message",
    (secret) => new Error(Json.stringify({ token: secret })),
    { reporter: true },
  ),
  row(
    "multiline",
    `\n${pipe("x", Str.repeat(120))}`,
    "a long multi-line secret",
    (secret) => new Error("refused", { cause: new Holder(secret) }),
    { reporter: true },
  ),
  row(
    "array",
    "",
    "a long array",
    (secret) =>
      new Error("refused", {
        cause: new Bag([...Arr.replicate("plain", 150), secret]),
      }),
    { reporter: true },
  ),
  row(
    "string",
    "",
    "a long string",
    (secret) =>
      new Error("refused", {
        cause: new Holder(`${pipe("x", Str.repeat(10_001))}${secret}`),
      }),
    { reporter: true },
  ),
  row(
    "weakmap",
    "",
    "a WeakMap entry",
    (secret) => new Error("refused", { cause: new WeakMap([[{}, secret]]) }),
    { reporter: false },
  ),
  row(
    "deepweakmap",
    "",
    "a WeakMap past the depth limit",
    (secret) =>
      new Error("refused", {
        cause: nested(10, new WeakMap([[{}, secret]])),
      }),
    { reporter: false },
  ),
  row(
    "hidden",
    "",
    "a non-enumerable symbol field",
    (secret) => new Error("refused", { cause: new Hidden(secret) }),
    { reporter: false },
  ),
  row(
    "buffer",
    "",
    "a Buffer as the cause",
    (secret) => new Error("refused", { cause: Buffer.from(secret) }),
    { reporter: false },
  ),
  row(
    "barebuffer",
    "",
    "a Buffer thrown bare",
    (secret) => Buffer.from(secret),
    { reporter: false },
  ),
  row(
    "bytes",
    "",
    "a Uint8Array as the cause",
    (secret) =>
      new Error("refused", {
        cause: new Uint8Array(new TextEncoder().encode(secret)),
      }),
    { reporter: false },
  ),
  row(
    "barebytes",
    "",
    "a Uint8Array thrown bare",
    (secret) => new Uint8Array(new TextEncoder().encode(secret)),
    { reporter: false },
  ),
  row(
    "unsigned",
    "é",
    "a Uint8Array of a non-ASCII secret",
    (secret) =>
      new Error("refused", {
        cause: new Uint8Array(new TextEncoder().encode(secret)),
      }),
    { reporter: false },
  ),
  row(
    "signed",
    "é",
    "an Int8Array of a non-ASCII secret",
    (secret) =>
      new Error("refused", {
        cause: new Int8Array(new TextEncoder().encode(secret).buffer),
      }),
    { reporter: false },
  ),
  row(
    "dataview",
    "",
    "a DataView",
    (secret) =>
      new Error("refused", {
        cause: new DataView(new TextEncoder().encode(secret).buffer),
      }),
    { reporter: false },
  ),
  row(
    "key",
    "",
    "a secret key",
    (secret) => new Error("refused", { cause: { [secret]: 1 } }),
    { reporter: true },
  ),
  row(
    "symbolkey",
    "",
    "a symbol key's description",
    (secret) => new Error("refused", { cause: { [Symbol(secret)]: 1 } }),
    { reporter: false },
  ),
  row(
    "symbol",
    "",
    "a symbol value's description",
    (secret) => new Error("refused", { cause: { token: Symbol(secret) } }),
    { reporter: true },
  ),
  row(
    "function",
    "",
    "a function's name",
    (secret) =>
      new Error("refused", {
        cause: Object.defineProperty(() => undefined, "name", {
          value: secret,
        }),
      }),
    { reporter: true },
  ),
  row(
    "proxy",
    "",
    "a proxy",
    (secret) =>
      new Error("refused", {
        cause: new Proxy(
          {},
          {
            ownKeys: () => ["token"],
            getOwnPropertyDescriptor: () => ({
              value: secret,
              enumerable: true,
              configurable: true,
            }),
            get: () => secret,
          },
        ),
      }),
    { reporter: false },
  ),
  row(
    "throwingobject",
    "",
    "a throwing getter on a plain object",
    (secret) =>
      new Error("refused", {
        cause: Object.defineProperty({}, "token", {
          get: throwing(secret),
          enumerable: true,
        }),
      }),
    { reporter: true },
  ),
  row(
    "throwingerror",
    "",
    "a throwing getter on an error",
    (secret) =>
      Object.defineProperty(new Error("refused"), "token", {
        get: throwing(secret),
        enumerable: true,
      }),
    { reporter: false },
  ),
  row(
    "throwingarray",
    "",
    "a throwing getter on an array",
    (secret) =>
      new Error("refused", {
        cause: Object.defineProperty(["plain"], 1, {
          get: throwing(secret),
          enumerable: true,
        }),
      }),
    { reporter: true },
  ),
  row(
    "inspector",
    "",
    "a custom inspector",
    (secret) =>
      new Error("refused", {
        cause: { [Util.inspect.custom]: () => `inspected ${secret}` },
      }),
    { reporter: false },
  ),
  row(
    "domexception",
    "",
    "a DOMException",
    (secret) =>
      new Error("refused", { cause: new DOMException(`refused ${secret}`) }),
    { reporter: true },
  ),
  row(
    "aggregate",
    "",
    "an AggregateError member",
    (secret) => new AggregateError([new Holder(secret)], "many refused"),
    { reporter: true },
  ),
  row(
    "map",
    "",
    "a Map",
    (secret) => new Error("refused", { cause: new Map([["token", secret]]) }),
    { reporter: false },
  ),
  row(
    "set",
    "",
    "a Set",
    (secret) => new Error("refused", { cause: new Set([secret]) }),
    { reporter: false },
  ),
  row(
    "chain",
    "",
    "a nested cause chain ending in a class instance",
    (secret) =>
      new Error("outer", {
        cause: new Error("middle", { cause: new Holder(secret) }),
      }),
    { reporter: true },
  ),
  row(
    "cycle",
    "",
    "an error whose cause is itself",
    (secret) => {
      const error = new Error(`self ${secret}`) as Error & { cause?: unknown };
      error.cause = error;
      return error;
    },
    { reporter: false },
  ),
  row(
    "notequalmap",
    "",
    "node:assert's notDeepStrictEqual on equal Maps, its message the test's own",
    (secret) =>
      caught(() =>
        Assert.notDeepStrictEqual(
          new Map([["token", secret]]),
          new Map([["token", secret]]),
          "the tokens match",
        ),
      ),
    { reporter: false },
  ),
  row(
    "notequalset",
    "",
    "node:assert's notDeepStrictEqual on equal Sets, its message the test's own",
    (secret) =>
      caught(() =>
        Assert.notDeepStrictEqual(
          new Set([secret]),
          new Set([secret]),
          "the tokens match",
        ),
      ),
    { reporter: false },
  ),
  row(
    "assertcause",
    "",
    "node:assert's error on Maps as the cause of another",
    (secret) =>
      new Error("the check failed", {
        cause: caught(() =>
          Assert.notDeepStrictEqual(
            new Map([["token", secret]]),
            new Map([["token", secret]]),
            "the tokens match",
          ),
        ),
      }),
    { reporter: false },
  ),
  row(
    "assertmap",
    "",
    "node:assert's deepStrictEqual on different Maps, its message the test's own",
    (secret) =>
      caught(() =>
        Assert.deepStrictEqual(
          new Map([["token", secret]]),
          new Map([["token", "other"]]),
          "the tokens differ",
        ),
      ),
    { reporter: true },
  ),
  row(
    "toequal",
    "",
    "vitest's toEqual on objects",
    (secret) =>
      caught(() => expect({ token: secret }).toEqual({ token: "other" })),
    { reporter: true },
  ),
  row(
    "tobe",
    "",
    "vitest's toBe on strings",
    (secret) => caught(() => expect(secret).toBe("other")),
    { reporter: true },
  ),
  row(
    "showdiff",
    "",
    "an error that asks for a diff of Maps",
    (secret) =>
      Object.assign(new Error("the tokens differ"), {
        showDiff: true,
        actual: new Map([["token", secret]]),
        expected: new Map(),
      }),
    { reporter: true },
  ),
  row(
    "regexp",
    "/path",
    "a secret holding a slash inside a RegExp",
    (secret) => new Error("refused", { cause: new RegExp(secret, "u") }),
    { reporter: true },
  ),
  row(
    "prettyformat",
    '"\n',
    "a secret holding a quote and a newline in a Map vitest diffs",
    (secret) =>
      caught(() =>
        Assert.notDeepStrictEqual(
          new Map([["token", secret]]),
          new Map([["token", secret]]),
          "the tokens match",
        ),
      ),
    { reporter: false },
  ),
  row(
    "control",
    "\u0085",
    "a secret holding a C1 control",
    (secret) => new Error("refused", { cause: new Holder(secret) }),
    { reporter: true },
  ),
  row(
    "surrogate",
    "\ud800",
    "a secret holding a lone surrogate",
    (secret) => new Error("refused", { cause: new Holder(secret) }),
    { reporter: true },
  ),
  row(
    "longbuffer",
    "",
    "a Buffer holding the secret past the inspector's first fifty bytes",
    (secret) =>
      new Error("refused", {
        cause: Buffer.concat([Buffer.alloc(60), Buffer.from(secret)]),
      }),
    { reporter: false },
  ),
  row(
    "deepmap",
    "",
    "node:assert's notDeepStrictEqual on equal Maps holding the secret past the depth limit",
    (secret) => {
      const held = new Map([["token", nested(9, secret)]]);
      return caught(() =>
        Assert.notDeepStrictEqual(held, held, "the tokens match"),
      );
    },
    { reporter: false },
  ),
  row(
    "weaksingle",
    `'"\``,
    "a WeakMap entry holding all three quotes",
    (secret) => new Error("refused", { cause: new WeakMap([[{}, secret]]) }),
    { reporter: false },
  ),
  row(
    "weakdouble",
    "'`\u0085",
    "a WeakMap entry the inspector quotes with double quotes",
    (secret) => new Error("refused", { cause: new WeakMap([[{}, secret]]) }),
    { reporter: false },
  ),
  row(
    "weakbacktick",
    `'"\u0085`,
    "a WeakMap entry the inspector quotes with backticks",
    (secret) => new Error("refused", { cause: new WeakMap([[{}, secret]]) }),
    { reporter: false },
  ),
  row(
    "assertactual",
    "",
    "a node:assert error whose actual alone holds the secret in a Map",
    (secret) =>
      new Assert.AssertionError({
        actual: new Map([["token", secret]]),
        expected: new Map(),
        operator: "deepEqual",
        message: "the tokens differ",
      }),
    { reporter: false },
  ),
  row(
    "assertexpected",
    "",
    "a node:assert error whose expected alone holds the secret in a Map",
    (secret) =>
      new Assert.AssertionError({
        actual: new Map(),
        expected: new Map([["token", secret]]),
        operator: "deepEqual",
        message: "the tokens differ",
      }),
    { reporter: false },
  ),
];

/**
 * The store that keeps exactly `secret`.
 */
export const keeping = (secret: string): Redaction.Secrets => {
  const secrets = new Redaction.Secrets();
  secrets.keep(secret);
  return secrets;
};

/**
 * Whether `text` shows `leak`'s secret: its core, or its UTF-8 bytes as hex or
 * as decimals, signed or not, however the text spaces them.
 */
export const leaksIn = (text: string, leak: Leak): boolean => {
  const bytes = [...new TextEncoder().encode(leak.secret)];
  const spaced = pipe(text, Str.replace(/\s+/gu, " "));
  return (
    pipe(text, Str.includes(leak.core)) ||
    Arr.some(
      [
        pipe(
          Buffer.from(bytes).toString("hex"),
          Str.replace(/(..)(?!$)/gu, "$1 "),
        ),
        Arr.join(Arr.map(bytes, String), ", "),
        Arr.join(
          Arr.map(bytes, (byte) => String(byte > 127 ? byte - 256 : byte)),
          ", ",
        ),
      ],
      (form) => pipe(spaced, Str.includes(form)),
    )
  );
};
