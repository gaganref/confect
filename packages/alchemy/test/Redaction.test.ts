import * as Redaction from "@confect/alchemy/Redaction";
import { redactFrom } from "../src/internal/Redaction";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import { Buffer } from "node:buffer";
import { inspect } from "node:util";

const secret = "vendor-key>>?0123456789";
const spaced = "vendor key/0123456789";
// A matcher that builds a regular expression from the escaped value, as this
// one once did, gets a pattern V8 refuses to compile, and its `SyntaxError`
// quotes the value.
const long = Str.repeat(20_000)("+/");

describe("redact", () => {
  it.each([
    ["as written", secret, `got ${secret} back`, "got <REDACTED> back"],
    [
      "base64 with padding",
      secret,
      "got dmVuZG9yLWtleT4+PzAxMjM0NTY3ODk= back",
      "got <REDACTED>= back",
    ],
    [
      "base64url",
      secret,
      "got dmVuZG9yLWtleT4-PzAxMjM0NTY3ODk back",
      "got <REDACTED> back",
    ],
    [
      "percent-encoded",
      spaced,
      "got vendor%20key%2F0123456789 back",
      "got <REDACTED> back",
    ],
    [
      "lowercase percent-encoded",
      spaced,
      "got vendor%20key%2f0123456789 back",
      "got <REDACTED> back",
    ],
    [
      "the token after a `|`",
      "happy-otter-123|token0123456789",
      "got token0123456789 back",
      "got <REDACTED> back",
    ],
    [
      "without its Authorization scheme",
      "Bearer token0123456789",
      "got token0123456789 back",
      "got <REDACTED> back",
    ],
  ])("masks a secret %s", (_, value, text, expected) => {
    expect(Redaction.redact(text, [value])).toBe(expected);
  });

  it("masks a secret of eight characters", () => {
    expect(Redaction.redact("got eight8ch back", ["eight8ch"])).toBe(
      "got <REDACTED> back",
    );
  });

  it("leaves a secret shorter than eight characters as written", () => {
    expect(Redaction.redact("got Short7! back", ["Short7!"])).toBe(
      "got Short7! back",
    );
  });

  it("leaves a token shorter than eight characters after a `|`", () => {
    expect(Redaction.redact("got short back", ["happy-otter-123|short"])).toBe(
      "got short back",
    );
  });

  const prefix = "PrefixSecretValue";
  const extended = "PrefixSecretValue/Extended+Tail";
  describe.each([
    ["in the order short, long", [prefix, extended]],
    ["in the order long, short", [extended, prefix]],
  ])("with one secret a prefix of another, added %s", (_, secrets) => {
    it.each([
      ["as written", extended, "got <REDACTED> back"],
      [
        "base64 with padding",
        "UHJlZml4U2VjcmV0VmFsdWUvRXh0ZW5kZWQrVGFpbA==",
        "got <REDACTED>== back",
      ],
      [
        "base64url",
        "UHJlZml4U2VjcmV0VmFsdWUvRXh0ZW5kZWQrVGFpbA",
        "got <REDACTED> back",
      ],
      [
        "percent-encoded",
        "PrefixSecretValue%2FExtended%2BTail",
        "got <REDACTED> back",
      ],
    ])("masks all of the longer one %s", (_form, shown, expected) => {
      expect(Redaction.redact(`got ${shown} back`, secrets)).toBe(expected);
    });
  });

  it("masks a secret with an unpaired surrogate as written, and still masks every other secret", () => {
    expect(
      Redaction.redact(`got Lone\uD800Surrogate and ${secret} back`, [
        "Lone\uD800Surrogate",
        secret,
      ]),
    ).toBe("got <REDACTED> and <REDACTED> back");
  });

  it.each([
    ["as written", long, "got <REDACTED> back"],
    ["base64", Buffer.from(long).toString("base64"), "got <REDACTED>== back"],
    ["percent-encoded", encodeURIComponent(long), "got <REDACTED> back"],
  ])("masks a secret of 40,000 characters %s", (_, written, expected) => {
    expect(Redaction.redact(`got ${written} back`, [long])).toBe(expected);
  });

  it("masks a deploy key, the login after its first `|` and the token after its second, but not its deployment alone", () => {
    const key =
      "dev:fake-deploy-123|project:fake-team:fake-project|fake-token-0123456789";
    expect(
      Arr.map(
        [
          key,
          "project:fake-team:fake-project|fake-token-0123456789",
          "fake-token-0123456789",
          "dev:fake-deploy-123",
        ],
        (shown) => Redaction.redact(`got ${shown} back`, [key]),
      ),
    ).toEqual([
      "got <REDACTED> back",
      "got <REDACTED> back",
      "got <REDACTED> back",
      "got dev:fake-deploy-123 back",
    ]);
  });

  it("masks both secrets where the end of one is the start of the next", () => {
    expect(
      Redaction.redact("got FirstPartShared0123Tail back", [
        "FirstPartShared0123",
        "Shared0123Tail",
      ]),
    ).toBe("got <REDACTED> back");
  });
});

describe("Credentials", () => {
  it.effect("masks a value added after the set is made", () =>
    Effect.gen(function* () {
      const credentials = yield* Redaction.make;
      expect(credentials.redact(`got ${secret} back`)).toBe(
        `got ${secret} back`,
      );
      yield* credentials.add(Redacted.make(secret));
      expect(credentials.redact(`got ${secret} back`)).toBe(
        "got <REDACTED> back",
      );
    }),
  );

  it.effect(
    "keeps masking every other value after one with an unpaired surrogate is added",
    () =>
      Effect.gen(function* () {
        const credentials = yield* Redaction.make;
        yield* credentials.add(Redacted.make(secret));
        yield* credentials.add(Redacted.make("Lone\uDC00Surrogate"));
        expect(credentials.redact(`got ${secret} back`)).toBe(
          "got <REDACTED> back",
        );
      }),
  );

  it.effect("masks a value of 40,000 characters it was given", () =>
    Effect.gen(function* () {
      const credentials = yield* Redaction.make;
      yield* credentials.add(Redacted.make(long));
      expect(credentials.redact(`got ${long} back`)).toBe(
        "got <REDACTED> back",
      );
    }),
  );

  it.effect("accepts and masks a value of 64 KiB", () =>
    Effect.gen(function* () {
      const credentials = yield* Redaction.make;
      const largest = Str.repeat(8192)("accepted");
      yield* credentials.add(Redacted.make(largest));
      expect(credentials.redact(`got ${largest} back`)).toBe(
        "got <REDACTED> back",
      );
    }),
  );

  it.effect("refuses a value longer than 64 KiB, naming only its size", () =>
    Effect.gen(function* () {
      const credentials = yield* Redaction.make;
      const refused = `${Str.repeat(8192)("refused!")}é`;
      const error = yield* credentials
        .add(Redacted.make(refused))
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(Redaction.CredentialTooLong);
      expect(error.message).toBe(
        "A credential of 65,538 bytes is longer than the 65,536 a credential set accepts.",
      );
      expect(inspect(error)).not.toContain("refused!");
    }),
  );

  it.effect.each([
    ["NaN", Number.NaN, "got <REDACTED> back"],
    ["a negative index", -5, "got <REDACTED> back"],
    ["an index past the end", 1000, ""],
    ["an index inside a credential", 6, "<REDACTED> back"],
  ] as const)(
    "shows text from %s with every credential masked",
    ([, from, expected]) =>
      Effect.gen(function* () {
        const credentials = yield* Redaction.make;
        yield* credentials.add(Redacted.make(secret));
        expect(redactFrom(credentials, `got ${secret} back`, from)).toEqual(
          Option.some(expected),
        );
      }),
  );

  it.effect("finds nothing to show through a wrapper around a set", () =>
    Effect.gen(function* () {
      const set = yield* Redaction.make;
      yield* set.add(Redacted.make(secret));
      expect(
        redactFrom(
          Redaction.Credentials.of({ ...set }),
          `got ${secret} back`,
          6,
        ),
      ).toEqual(Option.none());
    }),
  );

  it.effect("makes a new, empty set each time", () =>
    Effect.gen(function* () {
      const first = yield* Redaction.make;
      const second = yield* Redaction.make;
      yield* first.add(Redacted.make(secret));
      yield* second.add(Redacted.make(spaced));
      expect([
        first.redact(`${secret} ${spaced}`),
        second.redact(`${secret} ${spaced}`),
      ]).toEqual([`<REDACTED> ${spaced}`, `${secret} <REDACTED>`]);
    }),
  );
});
