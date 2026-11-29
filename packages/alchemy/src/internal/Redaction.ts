import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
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

// Bounds every form a set masks well below the 1 MiB a failed command keeps
// of each stream.
const maximumCredentialSize = 64 * 1024;

/**
 * No form of a credential a set accepts is longer than this many characters,
 * since percent-encoding writes each of at most 65,536 bytes as at most three,
 * so a form can be exactly this long.
 *
 * @internal
 */
export const longestForm = 3 * maximumCredentialSize;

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

const unscheme = Str.replace(/^(?:Bearer|Convex) /, "");

// Every form in which a credential can reach text: the credential without an
// `Authorization` scheme, the login after its first `|` and the token after its
// second, each also as UTF-8 writes it, with U+FFFD for an unpaired surrogate.
// A deploy key `dev:<deployment>|<login>` wraps a login, and a login such as
// `project:<team>:<project>|<token>` wraps its token, so either may be echoed
// alone. A later `|` is inside an opaque token, and taking the text after
// every `|` would make the forms grow with the square of their number.
const forms = (credential: string): ReadonlyArray<string> =>
  Arr.dedupe(
    Arr.flatMap([credential, credential.toWellFormed()], (value) => {
      const parts = Str.split("|")(unscheme(value));
      return Arr.map(Arr.range(0, Math.min(2, parts.length - 1)), (index) =>
        Arr.join(Arr.drop(parts, index), "|"),
      );
    }),
  );

type Span = readonly [start: number, end: number];

type Found = (start: number, end: number) => void;

// Each place `form` occurs in `text`, including occurrences that begin inside
// an earlier one.
const occurrences = (text: string, form: string, found: Found) => {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Only the native search resumes from an index; slicing per match would copy the text each time.
  for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1))
    found(at, at + form.length);
};

// Each place a deploy key's shape occurs in `text`, including matches that
// begin inside an earlier one.
const deployKeys = (text: string, found: Found) => {
  const pattern =
    /(?:prod|dev|preview|project|custom|team):[^\s|]+\|[^\s\\"'&)]+/g;
  for (
    let match = pattern.exec(text);
    match !== null;
    match = pattern.exec(text)
  ) {
    found(match.index, match.index + match[0].length);
    pattern.lastIndex = match.index + 1;
  }
};

// Lowercasing only ASCII keeps every index, which full case mapping can move.
const asciiLowercase = (text: string) =>
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Effect's replace takes no replacer callback.
  text.replace(/[A-Z]+/g, (run) => run.toLowerCase());

// Whether `text` at `start` reads as `encoded` with its escapes in any case.
const sameOutsideEscapes = (text: string, start: number, encoded: string) => {
  for (let index = 0; index < encoded.length; index++)
    if (encoded[index] === "%") index += 2;
    else if (text[start + index] !== encoded[index]) return false;
  return true;
};

// Where `redact` masks `text`, sorted and with overlapping matches merged.
const spans = (text: string, secrets: ReadonlyArray<string>) => {
  const credentials = Arr.filter(
    Arr.flatMap(secrets, forms),
    (value) => value.length >= minimumCredentialLength,
  );
  // A value with an unpaired surrogate has no percent-encoded form;
  // `encodeURIComponent` throws on it. One that needs no escape is already
  // matched as written.
  const percentEncoded = Arr.filter(
    Arr.map(
      Arr.filter(credentials, (value) => value.isWellFormed()),
      encodeURIComponent,
    ),
    Str.includes("%"),
  );
  const written: ReadonlyArray<string> = Arr.flatMap(credentials, (value) => [
    value,
    ...encodings(value),
  ]);
  const lowercase = percentEncoded.length === 0 ? "" : asciiLowercase(text);
  // The furthest end of a match that starts at each index, so the work keeps
  // one number per character however often a form occurs.
  const ends = new Uint32Array(text.length);
  const found: Found = (start, end) => {
    ends[start] = Math.max(ends[start] ?? 0, end);
  };
  deployKeys(text, found);
  for (const form of written) occurrences(text, form, found);
  for (const encoded of percentEncoded)
    occurrences(lowercase, asciiLowercase(encoded), (start, end) => {
      if (sameOutsideEscapes(text, start, encoded)) found(start, end);
    });
  // A span that starts inside the last one extends it.
  const merged: Array<[number, number]> = [];
  ends.forEach((end, start) => {
    if (end === 0) return;
    const last = merged.at(-1);
    if (last !== undefined && start < last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  });
  return merged;
};

// `text` from `from` on, with `spans` masked. A span `from` falls inside is
// masked whole.
const mask = (text: string, from: number, found: ReadonlyArray<Span>) => {
  let shown = "";
  let at = from;
  for (const [start, end] of found)
    if (end > at) {
      shown += `${Str.slice(at, Math.max(at, start))(text)}${redaction}`;
      at = end;
    }
  return `${shown}${Str.slice(at)(text)}`;
};

/**
 * Replace every Convex credential shape, and each form of each of `secrets` as
 * written, base64-encoded, base64url-encoded or percent-encoded, with
 * {@link redaction}. A secret's forms are the secret without a `Bearer ` or
 * `Convex ` scheme and the token after its first and after its second `|`, each
 * also with U+FFFD for an unpaired surrogate, as UTF-8 writes it. Forms shorter
 * than eight characters are left alone. Where matches overlap, as when one
 * secret is a prefix of another, one {@link redaction} replaces all of them.
 * Each form is found by plain text search, so a secret of any length is
 * masked.
 *
 * @stability unstable
 */
export const redact = (text: string, secrets: ReadonlyArray<string>) =>
  mask(text, 0, spans(text, secrets));

/**
 * A credential a set refuses because it is longer than 64 KiB in UTF-8, not
 * counting a `Bearer ` or `Convex ` scheme. It carries only that size.
 *
 * @stability unstable
 */
export class CredentialTooLong extends Schema.TaggedError<
  CredentialTooLong,
  { readonly brand: unique symbol }
>()("CredentialTooLong", { size: Schema.Finite }) {
  override get message() {
    const bytes = new Intl.NumberFormat("en-US");
    return `A credential of ${bytes.format(this.size)} bytes is longer than the ${bytes.format(maximumCredentialSize)} a credential set accepts.`;
  }
}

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
    /**
     * Add `credential` to the set. Fail with {@link CredentialTooLong} when it
     * is longer than 64 KiB in UTF-8, not counting a `Bearer ` or `Convex `
     * scheme, so no form the set masks is longer than 196,608 characters.
     */
    readonly add: (
      credential: Redacted.Redacted<string>,
    ) => Effect.Effect<void, CredentialTooLong>;
    /**
     * `text` with every form of every credential added so far redacted.
     */
    readonly redact: (text: string) => string;
  }
>()("@confect/alchemy/internal/Redaction/Credentials") {}

// What each set `make` built holds, for `redactFrom`.
const held = new WeakMap<Credentials["Service"], ReadonlySet<string>>();

/**
 * A new, empty set. Pass it to `Convex.providers` as `credentials` to share it
 * between the providers and the rest of a run.
 *
 * @stability unstable
 */
export const make = Effect.sync(() => {
  const known = new Set<string>();
  const credentials = Credentials.of({
    add: (credential) =>
      Effect.suspend(() => {
        const value = Redacted.value(credential);
        const size = Buffer.byteLength(unscheme(value));
        return size > maximumCredentialSize
          ? Effect.fail(CredentialTooLong.make({ size }))
          : Effect.sync(() => void known.add(value));
      }),
    redact: (text) => mask(text, 0, spans(text, [...known])),
  });
  held.set(credentials, known);
  return credentials;
});

/**
 * `text` from index `from` on, with every credential in `credentials` masked. A
 * credential that starts before `from` and ends after it is masked whole, so
 * none of it shows. `from` is rounded down into the text, and NaN reads as 0.
 * None when this module's `make` did not build the set, as for a wrapper or a
 * set from another copy of the module, since its credentials cannot be found.
 *
 * @internal
 */
export const redactFrom = (
  credentials: Credentials["Service"],
  text: string,
  from: number,
) =>
  Option.map(Option.fromUndefinedOr(held.get(credentials)), (known) =>
    mask(
      text,
      Number.isNaN(from)
        ? 0
        : Num.clamp({ minimum: 0, maximum: text.length })(Math.floor(from)),
      spans(text, [...known]),
    ),
  );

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
