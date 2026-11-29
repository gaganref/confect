import type { ConvexClientError } from "@confect/alchemy/ConvexClient";
import type { Input, InputProps } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { Confect, Convex } from "@confect/alchemy";
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Convex as BuiltConvex } from "../dist/index.js";
import * as BuiltRedaction from "../dist/Redaction.js";
import {
  HealthCheckFailed as Raised,
  StaleManifest as Stale,
} from "../src/internal/CodeDeployment";

describe("public API", () => {
  it("accepts the documented managed-backend stack without executing it", () => {
    const stack = Alchemy.Stack(
      "Notes",
      { providers: Convex.providers(), state: Alchemy.localState() },
      Effect.gen(function* () {
        const project = yield* Convex.Project("Project", {
          teamId: yield* Config.Number("CONVEX_TEAM_ID"),
          name: "notes-production",
        });
        const deployment = yield* Convex.Deployment("Deployment", {
          projectId: project.projectId,
          type: "prod",
          reference: "notes-production",
        });
        const backend = yield* Confect.Backend("Backend", {
          deployment,
          cwd: "apps/backend",
          env: { SERVICE_TOKEN: yield* Config.Redacted("SERVICE_TOKEN") },
        });
        return { url: backend.url };
      }),
    );
    expectTypeOf<Effect.Success<typeof stack>["output"]>().toExtend<{
      url: Output.Output<string>;
    }>();
    expectTypeOf<
      Effect.Error<typeof stack>
    >().toEqualTypeOf<Config.ConfigError>();
  });

  it("accepts a supplied deployment key without a management token", () => {
    const stack = Alchemy.Stack(
      "Notes",
      {
        providers: Convex.providers({
          access: Convex.DeploymentAccess.deployKey(
            Config.Redacted("CONVEX_DEPLOY_KEY"),
          ),
        }),
        state: Alchemy.localState(),
      },
      Effect.gen(function* () {
        const backend = yield* Confect.Backend("Backend", {
          deployment: {
            name: "happy-animal-123",
            url: "https://happy-animal-123.convex.cloud",
          },
        });
        return { url: backend.url };
      }),
    );
    expectTypeOf<Effect.Success<typeof stack>["output"]>().toExtend<{
      url: Output.Output<string>;
    }>();
  });

  it("accepts a supplied key for each of several deployments", () => {
    const access = Convex.DeploymentAccess.deployKey([
      Config.Redacted("PROD_DEPLOY_KEY"),
      Redacted.make("dev:quiet-heron-789|type-test-placeholder"),
    ]);
    expectTypeOf(access).toEqualTypeOf<Convex.DeploymentAccess.Access>();
    expectTypeOf<
      Extract<Convex.DeploymentAccess.Access, { kind: "deployKey" }>["keys"]
    >().toEqualTypeOf<ReadonlyArray<Convex.DeploymentAccess.SuppliedKey>>();
    expect(access).toMatchObject({ kind: "deployKey" });
    expectTypeOf<
      Effect.Error<
        ReturnType<
          Convex.DeploymentAccess.DeploymentAccess["Service"]["deployKey"]
        >
      >
    >().toExtend<
      | Convex.DeploymentAccess.DeploymentAccessRefused
      | Convex.DeploymentAccess.DeploymentGrantRefused
      | Convex.DeploymentAccess.DeploymentGrantUnproven
      | ConvexClientError
    >();
    expectTypeOf<
      Effect.Error<
        ReturnType<Convex.DeploymentAccess.DeploymentAccess["Service"]["api"]>
      >
    >().toExtend<
      | Convex.DeploymentAccess.DeploymentAccessRefused
      | Convex.DeploymentAccess.DeploymentGrantRefused
      | ConvexClientError
    >();
    expectTypeOf<
      Convex.DeploymentAccess.DeploymentGrantUnproven["reason"]
    >().toEqualTypeOf<"Minted" | "LoginKeyListed" | "ListingFailed">();
  });

  it("exports only the documented names from the built Redaction", () => {
    for (const module of [BuiltRedaction, BuiltConvex.Redaction])
      expect(Arr.sort(Record.keys(module), Order.String)).toEqual([
        "CredentialTooLong",
        "Credentials",
        "make",
        "redact",
        "redaction",
      ]);
  });

  it("accepts a credential set the caller made for the providers", () => {
    const run = Effect.gen(function* () {
      const credentials = yield* Convex.Redaction.make;
      yield* credentials.add(Redacted.make("type-test-placeholder"));
      const providers = Convex.providers({ credentials });
      return { providers, shown: credentials.redact("text") };
    });
    expectTypeOf<Effect.Success<typeof run>["shown"]>().toEqualTypeOf<string>();
    expectTypeOf<
      Layer.Success<Effect.Success<typeof run>["providers"]>
    >().toEqualTypeOf<Convex.Providers>();
    expectTypeOf(Convex.Redaction.redact).toEqualTypeOf<
      (text: string, secrets: ReadonlyArray<string>) => string
    >();
    expectTypeOf<
      Convex.Redaction.Credentials["Service"]["redact"]
    >().toEqualTypeOf<(text: string) => string>();
  });

  it("takes no deployment credential as a resource prop", () => {
    const deployment = {
      name: "happy-animal-123",
      url: "https://happy-animal-123.convex.cloud",
    };
    const deployKey = Redacted.make("type-test-placeholder");
    // @ts-expect-error The credential comes from DeploymentAccess.
    void Confect.Backend("Backend", { deployment, deployKey });
    expectTypeOf<"deployKey">().not.toExtend<keyof Convex.CodeProps>();
    expectTypeOf<"deployKey">().not.toExtend<
      keyof Convex.EnvironmentVariablesProps
    >();
    expectTypeOf<"deployKey">().not.toExtend<
      keyof Convex.EnvironmentVariablesAttributes
    >();
    expectTypeOf<"deployKey">().not.toExtend<keyof Convex.LogStreamProps>();
    expectTypeOf(
      Convex.DeploymentAccess.grant,
    ).toEqualTypeOf<Convex.DeploymentAccess.Access>();
    expect(Convex.DeploymentAccess.grant).toEqual({ kind: "grant" });
  });
});

const manifest = {
  format: 1,
  sections: {},
  name: "notes",
  env: {
    URL: { kind: "string", optional: false },
    TOKEN: { kind: "secret", optional: false },
    MODE: { kind: "literals", values: ["log", "send"], optional: false },
    LABEL: { kind: "string", optional: true },
  },
  mounts: {
    email: {
      component: "email",
      env: {
        KEY: { kind: "secret", optional: false, variable: "EMAIL_KEY" },
      },
    },
  },
  http: {},
  digest: "type-test",
} as const;

it("derives Backend environment options from EnvironmentVariables props", () => {
  type Options = InputProps<
    Omit<Convex.EnvironmentVariablesProps, "url" | "variables">
  >;
  expectTypeOf<Confect.BackendProps["environment"]>().toEqualTypeOf<
    Options | undefined
  >();
  expectTypeOf<
    Confect.BackendProps<typeof manifest>["environment"]
  >().toEqualTypeOf<Options | undefined>();
  expectTypeOf<"url">().not.toExtend<keyof Options>();
  expectTypeOf<"deployKey">().not.toExtend<keyof Options>();
  expectTypeOf<"variables">().not.toExtend<keyof Options>();
});

it("types Backend env from the manifest without executing resources", () => {
  type Props = Confect.BackendProps<typeof manifest>;
  expectTypeOf<Props["env"]>().toEqualTypeOf<{
    readonly URL: Input<string>;
    readonly TOKEN: Input<Redacted.Redacted<string>>;
    readonly MODE: Input<"log" | "send">;
    readonly LABEL?: Input<string>;
  }>();
  const deployment = { name: "notes", url: "https://example.convex.cloud" };
  const env = {
    URL: "https://example.edu",
    TOKEN: Redacted.make("fixture-token"),
    MODE: "log" as const,
  };
  const mounts = { email: { KEY: Redacted.make("fixture-key") } };
  const backend = Confect.Backend("Notes", {
    deployment,
    manifest,
    env,
    mounts,
  });
  expectTypeOf({ deployment, manifest, env }).not.toExtend<Props>();
  expectTypeOf({
    deployment,
    manifest,
    env,
    mounts: { email: { KEY: "plain" } },
  }).not.toExtend<Props>();
  const unknownMount = {
    deployment,
    manifest,
    env,
    mounts: { ...mounts, sms: {} },
  };
  // @ts-expect-error The manifest lists no mount named "sms".
  void Confect.Backend("Notes", unknownMount);
  expectTypeOf<Effect.Success<typeof backend>["url"]>().toExtend<
    Output.Output<string>
  >();
  expectTypeOf({ deployment, manifest }).not.toExtend<Props>();
  expectTypeOf({
    deployment,
    manifest,
    env: { URL: env.URL, MODE: "log" as const },
  }).not.toExtend<Props>();
  expectTypeOf({
    deployment,
    manifest,
    env: { ...env, TOKEN: "plain" },
  }).not.toExtend<Props>();
  expectTypeOf({
    deployment,
    manifest,
    env: { ...env, MODE: "smtp" as const },
  }).not.toExtend<Props>();
  const unknown = {
    deployment,
    manifest,
    env: { ...env, TYPO: "unknown" },
  };
  // @ts-expect-error Unknown keys fail even when env is passed through a variable.
  void Confect.Backend("Notes", unknown);
  const missing = { deployment, manifest };
  // @ts-expect-error Required env cannot be omitted at the public constructor.
  void Confect.Backend("Notes", missing);
  const missingToken = {
    deployment,
    manifest,
    env: { URL: env.URL, MODE: "log" as const },
  };
  // @ts-expect-error Required env keys cannot be omitted at the public constructor.
  void Confect.Backend("Notes", missingToken);
  const optionalManifest = {
    ...manifest,
    env: { LABEL: manifest.env.LABEL },
    mounts: {},
  };
  expectTypeOf(
    Confect.Backend("Optional", {
      deployment,
      manifest: optionalManifest,
    }),
  ).toExtend<Effect.Effect<unknown, unknown, unknown>>();
});

it("checks secret types on a mount whose open slots are all optional", () => {
  const optional = {
    ...manifest,
    env: {},
    mounts: {
      email: {
        component: "email",
        env: { KEY: { kind: "secret", optional: true, variable: "EMAIL_KEY" } },
      },
    },
  } as const;
  type Props = Confect.BackendProps<typeof optional>;
  const deployment = { name: "notes", url: "https://example.convex.cloud" };
  expectTypeOf({ deployment, manifest: optional }).toExtend<Props>();
  expectTypeOf({
    deployment,
    manifest: optional,
    mounts: { email: { KEY: "plain" } },
  }).not.toExtend<Props>();
  expectTypeOf({
    deployment,
    manifest: optional,
    mounts: { email: { KEY: Redacted.make("fixture-key") } },
  }).toExtend<Props>();
});

it("keeps automatic values out of Backend env", () => {
  const staged = {
    ...manifest,
    env: {
      ...manifest.env,
      STAGE: { kind: "string", optional: false, automatic: true },
    },
  } as const;
  const input = {
    deployment: { name: "notes", url: "https://example.convex.cloud" },
    manifest: staged,
    env: {
      URL: "https://example.edu",
      TOKEN: Redacted.make("fixture"),
      MODE: "log" as const,
    },
    mounts: { email: { KEY: Redacted.make("fixture") } },
    automatic: { STAGE: "preview" },
  };
  void Confect.Backend("Notes", input);
  const wrong = { ...input, env: { ...input.env, STAGE: "preview" } };
  // @ts-expect-error Automatic slots belong in automatic, even through a variable.
  void Confect.Backend("Notes", wrong);
});

it("exports CustomDomain with typed destinations and canonical URL outputs", () => {
  expect(Convex.CustomDomain.Type).toBe("Convex.CustomDomain");
  const props = {
    deployment: { name: "notes", url: "https://notes.convex.cloud" },
    domain: "api.example.com",
    requestDestination: "convexCloud" as const,
    canonical: true,
  };
  const resource = Convex.CustomDomain("Domain", props);
  expectTypeOf<Effect.Success<typeof resource>["url"]>().toExtend<
    Output.Output<string>
  >();
  expectTypeOf<Effect.Success<typeof resource>["canonicalUrl"]>().toExtend<
    Output.Output<string>
  >();
  expectTypeOf<Effect.Success<typeof resource>["verificationTime"]>().toExtend<
    Output.Output<number | null>
  >();
  // @ts-expect-error Only Convex destinations are accepted.
  void Convex.CustomDomain("Invalid", { ...props, requestDestination: "web" });
});

it("types enabled log streams and rejects disabled kinds, plain secrets and foreign fields", () => {
  const target = {
    deploymentUrl: "https://happy-otter-123.convex.cloud",
  };
  const secret = Redacted.make("made-up-connector-key");
  const axiom = {
    ...target,
    kind: "axiom" as const,
    apiKey: secret,
    datasetName: "backend",
    attributes: [],
  };
  const sentry = { ...target, kind: "sentry" as const, dsn: secret };
  const webhook = {
    ...target,
    kind: "webhook" as const,
    url: "https://logs.example.test",
    format: "jsonl" as const,
  };
  const datadog = {
    ...target,
    kind: "datadog" as const,
    siteLocation: "US1" as const,
    ddApiKey: secret,
    ddTags: [],
  };
  const s3 = {
    ...target,
    kind: "s3Export" as const,
    bucket: "example",
    region: "us-east-1",
    accessKeyId: secret,
    secretAccessKey: secret,
    period: "hourly" as const,
  };
  for (const props of [
    axiom,
    sentry,
    webhook,
    {
      ...webhook,
      url: Redacted.make(
        "https://user:made-up-password@logs.example.test/made-up-token",
      ),
    },
  ])
    expectTypeOf(props).toExtend<Convex.LogStreamProps>();
  const stream = Convex.LogStream("Logs", axiom);
  expectTypeOf<Effect.Success<typeof stream>["hmacSecret"]>().toExtend<
    Output.Output<Redacted.Redacted<string> | undefined>
  >();
  // @ts-expect-error Axiom API keys must be Redacted.
  void Convex.LogStream("PlainAxiom", { ...axiom, apiKey: "plain" });
  // @ts-expect-error Sentry DSNs must be Redacted.
  void Convex.LogStream("PlainSentry", { ...sentry, dsn: "plain" });
  void Convex.LogStream("DisabledDatadog", {
    ...datadog,
    // @ts-expect-error Disabled kinds are rejected on the kind property.
    kind: "datadog",
  });
  void Convex.LogStream("DisabledS3", {
    ...s3,
    // @ts-expect-error Disabled kinds are rejected on the kind property.
    kind: "s3Export",
  });
  void Convex.LogStream("DisabledPostHogLogs", {
    ...target,
    // @ts-expect-error Disabled kinds are rejected on the kind property.
    kind: "postHogLogs",
    apiKey: secret,
  });
  void Convex.LogStream("DisabledPostHogErrors", {
    ...target,
    // @ts-expect-error Disabled kinds are rejected on the kind property.
    kind: "postHogErrorTracking",
    apiKey: secret,
  });
  void Convex.LogStream("EnabledSentry", sentry);
  void Convex.LogStream("EnabledWebhook", webhook);
  void Convex.LogStream("AxiomTopics", { ...axiom, topics: ["console"] });
  void Convex.LogStream("WebhookTopics", { ...webhook, topics: ["console"] });
  void Convex.LogStream("AllTopics", { ...webhook, topics: null });
  const topicSource = Convex.Project("TopicSource", {
    teamId: 10,
    name: "topics",
  });
  void Convex.LogStream(
    "ComputedTopics",
    Effect.gen(function* () {
      const project = yield* topicSource;
      return {
        ...axiom,
        topics: project.projectId.pipe(Output.map(() => ["console"] as const)),
      };
    }),
  );
  // @ts-expect-error Empty topic selections are rejected at the constructor.
  void Convex.LogStream("EmptyAxiomTopics", { ...axiom, topics: [] });
  // @ts-expect-error Empty topic selections are rejected at the constructor.
  void Convex.LogStream("EmptyWebhookTopics", { ...webhook, topics: [] });
  const foreign = { ...axiom, dsn: secret };
  // @ts-expect-error Foreign fields fail even when passed through a variable.
  void Convex.LogStream("Foreign", foreign);
  // @ts-expect-error A webhook cannot take Axiom attributes.
  void Convex.LogStream("ForeignWebhook", { ...webhook, attributes: [] });
});

it("exports UsageLimit with literal metric, window and type inputs", () => {
  expect(Convex.UsageLimit.Type).toBe("Convex.UsageLimit");
  const deployment = { name: "notes", url: "https://notes.convex.cloud" };
  const props = {
    deployment,
    metric: "functionCalls" as const,
    window: "month" as const,
    limit: 100000,
  };
  const resource = Convex.UsageLimit("Limit", props);
  expectTypeOf<Effect.Success<typeof resource>["id"]>().toExtend<
    Output.Output<string>
  >();
  // @ts-expect-error Unknown metrics are rejected at the constructor.
  void Convex.UsageLimit("UnknownMetric", { ...props, metric: "requests" });
  // @ts-expect-error Windows are calendar days or months.
  void Convex.UsageLimit("UnknownWindow", { ...props, window: "week" });
  // @ts-expect-error Disable must be an explicit supported literal.
  void Convex.UsageLimit("UnknownType", { ...props, limitType: "stop" });
});

it("exports the health check failure a deploy fails with", () => {
  const failure = Convex.HealthCheckFailed.make({
    expected: "sha256:built",
    answered: "sha256:older",
  });
  expect(Convex.HealthCheckFailed).toBe(Raised);
  expect(failure._tag).toBe("HealthCheckFailed");
  expect(Schema.is(Convex.HealthCheckFailed)(failure)).toBe(true);
  expect(failure.message).toContain("sha256:older");
});

it("exports the stale manifest failure a deploy fails with before the push", () => {
  expect(Convex.StaleManifest).toBe(Stale);
  const failure = Convex.StaleManifest.make({
    reason: "DifferentDigest",
    expected: "sha256:imported",
    generated: "sha256:generated",
  });
  expect(failure._tag).toBe("StaleManifest");
  expect(failure.message).toContain("Run confect codegen");
});
