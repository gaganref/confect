import * as Redaction from "@confect/alchemy/Redaction";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

const secret = "vendor-key>>?0123456789";
const spaced = "vendor key/0123456789";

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
  it.effect("masks a value added after the layer is built", () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(Redaction.layer);
      const credentials = yield* Redaction.Credentials.pipe(
        Effect.provideContext(services),
      );
      expect(credentials.redact(`got ${secret} back`)).toBe(
        `got ${secret} back`,
      );
      yield* credentials.add(Redacted.make(secret));
      expect(credentials.redact(`got ${secret} back`)).toBe(
        "got <REDACTED> back",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps masking every other value after one with an unpaired surrogate is added",
    () =>
      Effect.gen(function* () {
        const services = yield* Layer.build(Redaction.layer);
        const credentials = yield* Redaction.Credentials.pipe(
          Effect.provideContext(services),
        );
        yield* credentials.add(Redacted.make(secret));
        yield* credentials.add(Redacted.make("Lone\uDC00Surrogate"));
        expect(credentials.redact(`got ${secret} back`)).toBe(
          "got <REDACTED> back",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("starts each build of the layer with an empty set", () =>
    Effect.gen(function* () {
      const first = yield* Layer.build(Redaction.layer);
      const second = yield* Layer.build(Redaction.layer);
      yield* Effect.flatMap(Redaction.Credentials, (credentials) =>
        credentials.add(Redacted.make(secret)),
      ).pipe(Effect.provideContext(first));
      const shown = yield* Effect.map(Redaction.Credentials, (credentials) =>
        credentials.redact(`got ${secret} back`),
      ).pipe(Effect.provideContext(second));
      expect(shown).toBe(`got ${secret} back`);
    }).pipe(Effect.scoped),
  );
});
