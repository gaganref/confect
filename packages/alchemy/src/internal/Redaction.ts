import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import { Buffer } from "node:buffer";

/**
 * What a redacted credential reads as.
 *
 * @stability unstable
 */
export const redaction = "<REDACTED>";

// Short needles match common diagnostic text rather than useful credentials.
const minimumCredentialLength = 8;

const escape = Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const encodings = (value: string): ReadonlyArray<string> => {
  const bytes = Buffer.from(value);
  return Arr.flatMap(["base64", "base64url"] as const, (encoding) => [
    Str.replace(/=+$/, "")(bytes.toString(encoding)),
    ...Arr.map([0, 1, 2], (offset) =>
      // The first and last partial sextets depend on bytes outside the key.
      Str.slice(
        Math.ceil((offset * 8) / 6),
        Math.floor(((offset + bytes.length) * 8) / 6),
      )(Buffer.concat([Buffer.alloc(offset), bytes]).toString(encoding)),
    ),
  ]);
};

const percentEncoded = (value: string) =>
  Arr.join(
    Arr.map(Str.split(/(%[0-9A-F]{2})/)(encodeURIComponent(value)), (part) =>
      Str.startsWith("%")(part)
        ? Arr.join(
            Arr.map(Str.split("")(part), (char) =>
              /[A-F]/.test(char) ? `[${char}${Str.toLowerCase(char)}]` : char,
            ),
            "",
          )
        : escape(part),
    ),
    "",
  );

// Every form in which a credential can reach text: the credential without an
// `Authorization` scheme, and the token after each of its `|`. A deploy key
// `dev:<deployment>|<login>` wraps a login, and a login such as
// `project:<team>:<project>|<token>` wraps its token, so either may be echoed
// alone.
const forms = (credential: string): ReadonlyArray<string> => {
  const parts = Str.split("|")(
    Str.replace(/^(?:Bearer|Convex) /, "")(credential),
  );
  return Arr.map(Arr.range(0, parts.length - 1), (index) =>
    Arr.join(Arr.drop(parts, index), "|"),
  );
};

// The forms of `secrets` long enough to mask.
const masked = (secrets: ReadonlyArray<string>) =>
  Arr.filter(
    Arr.flatMap(secrets, forms),
    (value) => value.length >= minimumCredentialLength,
  );

// The length of the longest text `redact` masks as one of `secrets`, in any
// encoding, or 0 when it masks none.
const longest = (secrets: ReadonlyArray<string>) =>
  Arr.reduce(
    Arr.flatMap(masked(secrets), (value) => [
      value,
      ...encodings(value),
      ...(value.isWellFormed() ? [encodeURIComponent(value)] : []),
    ]),
    0,
    (max, form) => Math.max(max, form.length),
  );

// Where `source` matches in `text`, as `[start, end)`, including matches that
// begin inside an earlier one.
const matches = (source: string, text: string) => {
  const pattern = new RegExp(source, "g");
  const found: Array<readonly [number, number]> = [];
  let match = pattern.exec(text);
  while (match !== null) {
    found.push([match.index, match.index + match[0].length]);
    pattern.lastIndex = match.index + 1;
    match = pattern.exec(text);
  }
  return found;
};

/**
 * Replace every Convex credential shape, and each form of each of `secrets` as
 * written, base64-encoded, base64url-encoded or percent-encoded, with
 * {@link redaction}. A secret's forms are the secret without a `Bearer ` or
 * `Convex ` scheme and the token after each of its `|`. Forms shorter than
 * eight characters are left alone. Where matches overlap, as when one secret is
 * a prefix of another, one {@link redaction} replaces all of them.
 *
 * @stability unstable
 */
export const redact = (text: string, secrets: ReadonlyArray<string>) => {
  const credentials = masked(secrets);
  const spans = Arr.sort(
    Arr.flatMap(
      [
        "(?:prod|dev|preview|project|custom|team):[^\\s|]+\\|[^\\s\\\\\"'&)]+",
        // A value with an unpaired surrogate has no percent-encoded form;
        // `encodeURIComponent` throws on it.
        ...Arr.map(
          Arr.filter(credentials, (value) => value.isWellFormed()),
          percentEncoded,
        ),
        ...Arr.map(
          Arr.flatMap(credentials, (value) => [value, ...encodings(value)]),
          escape,
        ),
      ],
      (source) => matches(source, text),
    ),
    Order.Tuple([Order.Number, Order.Number]),
  );
  // A span that starts inside the last redaction extends it.
  const [shown, maskedTo] = Arr.reduce(
    spans,
    ["", 0] as readonly [string, number],
    ([before, to], [start, end]): readonly [string, number] =>
      start >= to
        ? [`${before}${Str.slice(to, start)(text)}${redaction}`, end]
        : [before, Math.max(to, end)],
  );
  return `${shown}${Str.slice(maskedTo)(text)}`;
};

/**
 * The credentials a run has handled: the management login, every deploy key or
 * admin key it was supplied, obtained or sent, and every secret the caller
 * adds. Each boundary that builds an error, a span or a diagnostic from outside
 * text redacts that text against the whole set, so a credential one part of the
 * run handled cannot surface through another. `Convex.providers` takes the set
 * as its `credentials` option and shares it with every boundary. Make one set
 * per run: every run given a set redacts all that set holds.
 *
 * @stability unstable
 */
export class Credentials extends Context.Service<
  Credentials,
  {
    readonly add: (
      credential: Redacted.Redacted<string>,
    ) => Effect.Effect<void>;
    /**
     * `text` with every form of every credential added so far redacted.
     */
    readonly redact: (text: string) => string;
    /**
     * The length of the longest text `redact` masks as one credential added so
     * far, as written or encoded, or 0 when it masks none. A cut that falls
     * inside a credential leaves at most this length less one of it.
     */
    readonly longest: () => number;
  }
>()("@confect/alchemy/internal/Redaction/Credentials") {}

/**
 * A new, empty set. Pass it to `Convex.providers` as `credentials` to share it
 * between the providers and the rest of a run.
 *
 * @stability unstable
 */
export const make = Effect.sync(() => {
  const known = new Set<string>();
  return Credentials.of({
    add: (credential) =>
      Effect.sync(() => void known.add(Redacted.value(credential))),
    redact: (text) => redact(text, [...known]),
    longest: () => longest([...known]),
  });
});

/**
 * The set `Convex.providers` uses when the caller passes none.
 *
 * @internal
 */
export const credentialsLayer = Layer.effect(Credentials, make);

/**
 * The set in context, or else a new one, so each public layer still redacts
 * what it handled itself.
 *
 * @internal
 */
export const credentials = Effect.serviceOption(Credentials).pipe(
  Effect.flatMap(Option.match({ onNone: () => make, onSome: Effect.succeed })),
);
