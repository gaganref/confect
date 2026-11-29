import { pipe } from "effect/Function";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the digest codegen records, computed as the record does.
import { createHash } from "node:crypto";
import { quote, stringify } from "@confect/cli/Json";
import * as Rec from "effect/Record";
import { IdScope, type ManifestSection, Table } from "@confect/core";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, expect, layer } from "@effect/vitest";
import { vi } from "vitest";
import * as esbuild from "esbuild";
import * as Bundler from "@confect/cli/Bundler";
import * as DeploymentKind from "@confect/cli/DeploymentKind";
import * as SectionFiles from "@confect/cli/SectionFiles";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import type * as Context from "effect/Context";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import {
  codegenHandler,
  generateWithSnapshot,
  updateDeclarations,
} from "@confect/cli/confect/codegen";
import {
  syncDeclaration,
  readPrevious,
} from "@confect/cli/confect/declaration";
import * as GenerationSnapshot from "@confect/cli/GenerationSnapshot";
import { SpecModulePath } from "@confect/cli/SpecModulePath";
import { TableModulePath } from "@confect/cli/TableModulePath";
import { ImplModulePath } from "@confect/cli/ImplModulePath";
import { ConfectDirectory } from "@confect/cli/ConfectDirectory";
import { ConvexDirectory } from "@confect/cli/ConvexDirectory";
import { ProjectRoot } from "@confect/cli/ProjectRoot";
import { toPosixPath } from "@confect/cli/utils";
import {
  discover as discoverTables,
  validate as validateTables,
} from "@confect/cli/TableModule";
import {
  HandWrittenConvexFileError,
  InvalidDeclarationError,
  isCodegenError,
  MissingTestKitError,
  TestKitExportsUnknownError,
  TestKitSecretsMissingError,
  UnownedConvexEntrypointError,
  renderCodegenError,
} from "@confect/cli/CodegenError";
import * as Project from "./integration/Project";
import { DatabaseSchema, MutationCtx } from "@confect/server";
import { type TestBackend, TestConfect } from "../../test/src";
import {
  componentsGeneric,
  defineSchema,
  type FunctionReference,
  type GenericDataModel,
} from "convex/server";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import { assertIs } from "./internal/assertIs";

vi.mock("esbuild", (importOriginal) =>
  importOriginal<typeof esbuild>().then((original) => ({
    ...original,
    build: vi.fn(original.build),
  })),
);

const manifestProject = Effect.gen(function* () {
  const project = yield* Project.make;
  const declare = (sections: string) =>
    project.write(
      "confect/app.ts",
      `import { App, Env } from "@confect/core";
import { tags } from "./tags";
export default App.make({ env: Env.make("host", {}), manifestSections: [${sections}] });`,
    );
  yield* declare('{ key: "tags", section: tags }');
  yield* project.write(
    "confect/tags.ts",
    `export const tags = { owner: "test/tags", format: 1, describe: ({ spec }) => spec.description ?? null,
check: (next, previous) => {
if (next.functions["notes:list"] === "throw") throw new Error("check threw");
return { errors: next.functions["notes:list"] === "second" && previous === undefined ? ["missing previous tags"] : Object.values(next.functions).includes("bad") ? ["bad tags"] : [], notes: [] }; } };`,
  );
  const spec = (label: string) =>
    pipe(
      Project.spec,
      String.replace('name: "list"', `name: "list", description: "${label}"`),
    );
  const read = Bundler.bundle(
    `${project.root}/confect/_generated/manifest.ts`,
  ).pipe(Effect.map(({ module }) => module.default));
  yield* project.write("confect/notes.spec.ts", spec("first"));
  return {
    ...project,
    sectionSpec: spec,
    manifest: read,
    declare,
    undeclare: declare(""),
  };
});

/**
 * A group with a profile-built query and a raw internal mutation, each
 * describing itself by name.
 */
const stockSpec = `import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Schema from "effect/Schema";
const profile = FunctionSpec.extend()({ middleware: [] });
export default GroupSpec.make()
  .addFunction(profile.publicQuery({ name: "profiled", description: "profiled", returns: () => Schema.Null }))
  .addFunction(FunctionSpec.internalMutation({ name: "raw", description: "raw", returns: () => Schema.Null }));
`;
const stockImpl = `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import databaseSchema from "./_generated/schema";
import stock from "./stock.spec";
export default GroupImpl.make(databaseSchema, stock).pipe(
  Layer.provide(FunctionImpl.make(databaseSchema, stock, "profiled", () => Effect.succeed(null))),
  Layer.provide(FunctionImpl.make(databaseSchema, stock, "raw", () => Effect.succeed(null))),
  GroupImpl.finalize,
);
`;

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler",
  (it) => {
    it.effect.each([
      { kind: "string", optional: false, automatic: true },
      { kind: "providers", optional: false, values: ["ses", "resend"] },
      {
        kind: "secret",
        optional: true,
        provider: { selector: "CHOICE", name: "ses", required: true },
      },
    ])(
      "refuses an unknown field beside a new descriptor in previous manifest history ($kind)",
      (descriptor) =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(`${project.root}/confect/_generated`, {
            recursive: true,
          });
          const choice = {
            kind: "providers",
            optional: false,
            values: ["ses"],
          } as const;
          const previous = {
            format: 1,
            name: "host",
            env: { CHOICE: choice, KEY: descriptor },
            mounts: {},
            http: {},
            digest: "sha256:previous",
            sections: { custom: { retained: true } },
          };
          yield* project.write(
            "confect/_generated/manifest.ts",
            `export default ${stringify(previous)} as const;`,
          );
          const accepted = yield* project.provide(readPrevious);
          expect(accepted).toEqual(previous);
          yield* project.write(
            "confect/_generated/manifest.ts",
            `export default ${stringify({ ...previous, env: { CHOICE: choice, KEY: { ...descriptor, unknown: true } } })} as const;`,
          );
          const messages: string[] = [];
          const capture = Effect.provideService(
            Console.Console,
            Object.assign(Object.create(console), {
              log: (...args: readonly string[]) => messages.push(...args),
            }),
          );
          const refused = yield* project.provide(readPrevious).pipe(capture);
          expect(refused).toEqual({});
          const warnings = Array.filter(
            messages,
            String.includes("manifest history starts fresh"),
          );
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain("confect/_generated/manifest.ts");
          expect(warnings[0]).toContain("unknown");
          yield* fs.remove(`${project.root}/confect/_generated/manifest.ts`);
          messages.length = 0;
          const absent = yield* project.provide(readPrevious).pipe(capture);
          expect(absent).toEqual({});
          expect(messages).toEqual([]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "updates a section on incremental spec edits and drops it once App.make stops declaring it",
      () =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const before = yield* project.manifest;
          expect(before.sections.tags).toEqual({
            format: 1,
            functions: { "notes:list": "first" },
          });
          yield* project.provide(generateWithSnapshot);
          expect((yield* project.manifest).digest).toBe(before.digest);
          const path = yield* Path.Path;
          const manifest = path.join(
            project.root,
            "confect",
            "_generated",
            "manifest.ts",
          );
          const manifestWrites = (files: ReadonlyArray<string>) =>
            Array.filter(files, (file) => file === manifest);
          const writtenFiles2 = yield* Project.writtenFiles(
            project.provide(generateWithSnapshot),
          );
          expect(manifestWrites(writtenFiles2)).toEqual([]);
          yield* project.write(
            "confect/notes.spec.ts",
            project.sectionSpec("second"),
          );
          const changes = [
            {
              _tag: "Spec",
              relativePath: SpecModulePath.make("notes.spec.ts"),
            },
          ] as const;
          const writes = yield* Project.writtenFiles(
            project.provide(updateDeclarations(snapshot, changes, [])),
          );
          expect(manifestWrites(writes)).toEqual([manifest]);
          const after = yield* project.manifest;
          expect(after.sections.tags).toEqual({
            format: 1,
            functions: { "notes:list": "second" },
          });
          expect(after.digest).not.toBe(before.digest);
          yield* project.undeclare;
          yield* project.provide(updateDeclarations(snapshot, changes, []));
          expect((yield* project.manifest).sections.tags).toBeUndefined();
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(
      Array.flatMap(
        [
          ["confect/notes.spec.ts", 'throw new Error("spec broke");'],
          ["confect/notes.impl.ts", "export default 1;"],
          ["confect/notes.spec.ts", "bad"],
          ["confect/notes.spec.ts", "throw"],
        ],
        ([file, contents]) =>
          Array.map([false, true], (incremental) => ({
            file: file!,
            contents: contents!,
            incremental,
          })),
      ),
    )(
      "retains history only for unrelated failures in $file ($contents, incremental=$incremental)",
      ({ file, contents, incremental }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* manifestProject;
          const sectionFailure = contents === "bad" || contents === "throw";
          if (!sectionFailure)
            yield* project.write("confect/notes.spec.ts", Project.spec);
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            file,
            sectionFailure ? project.sectionSpec(contents) : contents,
          );
          const run = incremental
            ? updateDeclarations(
                snapshot,
                [
                  {
                    _tag: "Spec",
                    relativePath: SpecModulePath.make("notes.spec.ts"),
                  },
                ],
                [],
              ).pipe(Effect.asVoid)
            : generateWithSnapshot.pipe(Effect.asVoid);
          const result = yield* Effect.result(project.provide(run));
          expect(result._tag).toBe("Failure");
          if (contents === "throw")
            expect(result).toMatchObject({
              failure: {
                _tag: "InvalidManifestSectionError",
                sectionKey: "tags",
                reason: "check failed: Error: check threw",
              },
            });
          const found = yield* fs.exists(
            `${project.root}/confect/_generated/manifest.ts`,
          );
          expect(found).toBe(!sectionFailure);
        }).pipe(Effect.scoped),
    );

    it.effect("updates the declaration name while preserving sections", () =>
      Effect.gen(function* () {
        const project = yield* manifestProject;
        yield* project.provide(generateWithSnapshot);
        yield* project.write(
          "confect/app.ts",
          `import { App, Env } from "@confect/core";
import { tags } from "./tags";
export default App.make({ env: Env.make("other", {}), manifestSections: [{ key: "tags", section: tags }] });`,
        );
        yield* project.provide(generateWithSnapshot);
        expect((yield* project.manifest).name).toBe("other");
        expect((yield* project.manifest).sections.tags).toEqual({
          format: 1,
          functions: { "notes:list": "first" },
        });
      }).pipe(Effect.scoped),
    );

    it.effect(
      "describes every registered function into a declared section, whatever builder made it",
      () =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          yield* project.write("confect/stock.spec.ts", stockSpec);
          yield* project.write("confect/stock.impl.ts", stockImpl);
          yield* project.provide(generateWithSnapshot);
          expect((yield* project.manifest).sections.tags).toEqual({
            format: 1,
            functions: {
              "notes:list": "first",
              "stock:profiled": "profiled",
              "stock:raw": "raw",
            },
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "changes the digest with the declared sections and the functions they describe",
      () =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          const runDigest = project.provide(generateWithSnapshot).pipe(
            Effect.andThen(project.manifest),
            Effect.map(({ digest }) => digest),
          );
          const declared = yield* runDigest;
          const digest2 = yield* runDigest;
          expect(digest2).toBe(declared);
          yield* project.undeclare;
          const undeclared = yield* runDigest;
          expect(undeclared).not.toBe(declared);
          yield* project.write("confect/stock.spec.ts", stockSpec);
          yield* project.write("confect/stock.impl.ts", stockImpl);
          const digest3 = yield* runDigest;
          expect(digest3).toBe(undeclared);
          yield* project.declare('{ key: "tags", section: tags }');
          const described = yield* runDigest;
          expect([declared, undeclared]).not.toContain(described);
          expect(
            Rec.keys((yield* project.manifest).sections.tags.functions),
          ).toEqual(["notes:list", "stock:profiled", "stock:raw"]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "writes the same files, manifest and digest whatever order directories list in",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const generated = Effect.fnUntraced(function* (reversed: boolean) {
            const project = yield* manifestProject;
            for (const module of [
              "shelf",
              "stock",
              "items/flows",
              "landing/sweep",
            ]) {
              const name = pipe(module, String.split("/")).pop()!;
              yield* fs.makeDirectory(
                `${project.root}/confect/${Array.join(pipe(module, String.split("/")).slice(0, -1), "/")}`,
                { recursive: true },
              );
              yield* project.write(`confect/${module}.spec.ts`, stockSpec);
              yield* project.write(
                `confect/${module}.impl.ts`,
                pipe(
                  stockImpl,
                  String.replaceAll("stock", name),
                  String.replace(
                    '"./_generated/schema"',
                    `"${pipe(module, String.includes("/")) ? "../" : "./"}_generated/schema"`,
                  ),
                ),
              );
            }
            const generate = project.provide(generateWithSnapshot);
            yield* reversed
              ? generate.pipe(
                  Effect.provideService(FileSystem.FileSystem, {
                    ...fs,
                    readDirectory: (directory, options) =>
                      fs
                        .readDirectory(directory, options)
                        .pipe(Effect.map(Array.reverse)),
                  }),
                )
              : generate;
            return {
              manifest: yield* project.manifest,
              files: yield* project.generatedFiles,
            };
          });
          const forward = yield* generated(false);
          const reversed = yield* generated(true);
          expect(reversed.manifest.digest).toBe(forward.manifest.digest);
          expect(reversed.files).toEqual(forward.files);
          expect(Rec.keys(forward.manifest.sections.tags.functions)).toEqual([
            "items/flows:profiled",
            "items/flows:raw",
            "landing/sweep:profiled",
            "landing/sweep:raw",
            "notes:list",
            "shelf:profiled",
            "shelf:raw",
            "stock:profiled",
            "stock:raw",
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "keeps a declared section in the manifest once the backend has no functions",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* manifestProject;
          yield* project.provide(generateWithSnapshot);
          for (const file of ["notes.spec.ts", "notes.impl.ts"])
            yield* fs.remove(`${project.root}/confect/${file}`);
          yield* project.provide(generateWithSnapshot);
          expect((yield* project.manifest).sections.tags).toEqual({
            format: 1,
            functions: {},
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([false, true])(
      "refuses a function spec that carries manifest sections and points at App.make (incremental=%s)",
      (incremental) =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              project.sectionSpec("first"),
              String.replace(
                "export default",
                'import { tags } from "./tags";\nexport default',
              ),
              String.replace(
                "FunctionSpec.publicQuery({",
                "Object.assign(FunctionSpec.publicQuery({",
              ),
              String.replace(
                "}));\n",
                '}), { manifestSections: [{ key: "tags", section: tags }] }));\n',
              ),
            ),
          );
          const error = yield* Effect.flip(
            project.provide(
              incremental
                ? updateDeclarations(
                    snapshot,
                    [
                      {
                        _tag: "Spec",
                        relativePath: SpecModulePath.make("notes.spec.ts"),
                      },
                    ],
                    [],
                  ).pipe(Effect.asVoid)
                : generateWithSnapshot.pipe(Effect.asVoid),
            ),
          );
          expect(error).toMatchObject({
            _tag: "InvalidDeclarationError",
            declarationPath: "confect/notes.spec.ts",
          });
          assertIs(error, isCodegenError);
          expect(renderCodegenError(error)).toContain(
            "notes:list carries manifestSections, which codegen no longer reads from a function spec. Declare the backend's manifest sections once, on App.make({ manifestSections }) in confect/app.ts.",
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses a function spec that carried manifest sections before middleware was attached",
      () =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          yield* project.write(
            "confect/observe.ts",
            `import { MiddlewareSpec } from "@confect/core";
export class Observe extends MiddlewareSpec.MiddlewareSpec<Observe>()("Observe", { functionTypes: { query: true } }) {}`,
          );
          yield* project.write(
            "confect/notes.impl.ts",
            'import { MiddlewareImpl } from "@confect/server";\nimport { Observe } from "./observe";\n' +
              pipe(
                Project.impl,
                String.replace(
                  "GroupImpl.finalize);",
                  "Layer.provide(MiddlewareImpl.make(databaseSchema, Observe, effect => effect)), GroupImpl.finalize);",
                ),
              ),
          );
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              project.sectionSpec("first"),
              String.replace(
                "export default",
                'import { Observe } from "./observe";\nimport { tags } from "./tags";\nexport default',
              ),
              String.replace(
                "FunctionSpec.publicQuery({",
                "Object.assign(FunctionSpec.publicQuery({",
              ),
              String.replace(
                "}));\n",
                '}), { manifestSections: [{ key: "tags", section: tags }] }).middleware(Observe));\n',
              ),
            ),
          );
          const error = yield* Effect.flip(
            project.provide(generateWithSnapshot),
          );
          assertIs(error, isCodegenError);
          expect(renderCodegenError(error)).toContain(
            'Function "list" carries manifestSections, which middleware would drop. Declare the backend\'s manifest sections once, on App.make({ manifestSections }) in confect/app.ts.',
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      ["./_generated/observe.ts", true],
      ["./_generated/observe", true],
      ["./_generated/observe.js", true],
      ["../convex/_generated/observe", false],
      ["./observe-helper", false],
    ] as const)(
      "names App.make when an implementation imports %s that no declared section writes (%s)",
      ([specifier, names]) =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          yield* project.write(
            "confect/notes.impl.ts",
            `import "${specifier}";\n${Project.impl}`,
          );
          const error = yield* Effect.flip(
            project.provide(generateWithSnapshot),
          );
          assertIs(error, isCodegenError);
          const rendered = renderCodegenError(error);
          expect(rendered).toContain("notes.impl.ts");
          if (names) {
            expect(rendered).toContain(
              "No manifest section this backend declares writes _generated/observe.ts. Declare its section on App.make({ manifestSections }) in confect/app.ts.",
            );
          } else {
            expect(rendered).toContain(`Could not resolve "${specifier}"`);
            expect(rendered).not.toContain("App.make");
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect("refuses a manifest section key App.make declares twice", () =>
      Effect.gen(function* () {
        const project = yield* manifestProject;
        yield* project.declare(
          '{ key: "tags", section: tags }, { key: "tags", section: tags }',
        );
        const error = yield* Effect.flip(project.provide(generateWithSnapshot));
        expect(error).toMatchObject({
          _tag: "InvalidDeclarationError",
          declarationPath: "confect/app.ts",
          reason: 'Manifest section "tags" is declared twice.',
        });
      }).pipe(Effect.scoped),
    );

    it.effect.each(
      Array.flatMap([true, false], (sectioned) =>
        Array.map(
          [
            "<<<<<<< HEAD\nexport default {};\n",
            "",
            "export const other = 1;",
            "export default null;",
          ],
          (contents) => ({ sectioned, contents }),
        ),
      ),
    )(
      "overwrites unusable history $contents (sectioned=$sectioned)",
      ({ sectioned, contents }) =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          if (!sectioned) yield* project.undeclare;
          yield* project.provide(generateWithSnapshot);
          yield* project.write("confect/_generated/manifest.ts", contents);
          yield* project.provide(generateWithSnapshot);
          expect((yield* project.manifest).name).toBe("host");
          expect((yield* project.manifest).sections.tags).toEqual(
            sectioned
              ? {
                  format: 1,
                  functions: { "notes:list": "first" },
                }
              : undefined,
          );
        }).pipe(Effect.scoped),
    );

    it.effect.each([false, true])(
      "attributes cross-file check conflicts to the section (incremental=%s)",
      (incremental) =>
        Effect.gen(function* () {
          const project = yield* manifestProject;
          yield* project.write(
            "confect/tags.ts",
            `export const tags = {
owner: "test/tags", format: 1, describe: ({ spec }) => spec.description,
check: (next) => ({ errors: "stock:list" in next.functions ? ["notes:list and stock:list declare conflicting tags"] : [], notes: [] })
};`,
          );
          yield* project.write(
            "confect/alpha.spec.ts",
            project.sectionSpec("first"),
          );
          yield* project.write(
            "confect/alpha.impl.ts",
            pipe(Project.impl, String.replace("./notes.spec", "./alpha.spec")),
          );
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            "confect/stock.spec.ts",
            project.sectionSpec("conflict"),
          );
          yield* project.write(
            "confect/stock.impl.ts",
            pipe(Project.impl, String.replace("./notes.spec", "./stock.spec")),
          );
          const error = yield* Effect.flip(
            project.provide(
              incremental
                ? updateDeclarations(
                    snapshot,
                    [
                      {
                        _tag: "Spec",
                        relativePath: SpecModulePath.make("stock.spec.ts"),
                      },
                    ],
                    [],
                  ).pipe(Effect.asVoid)
                : generateWithSnapshot.pipe(Effect.asVoid),
            ),
          );
          assertIs(error, isCodegenError);
          expect(renderCodegenError(error)).toContain(
            'Manifest section "tags" is invalid: notes:list and stock:list declare conflicting tags',
          );
          expect(renderCodegenError(error)).not.toContain("Declaration ");
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "tags",
            reason: "notes:list and stock:list declare conflicting tags",
          });
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        thrown: 'new Error("tags: declaration refused")',
        shown: "Error: tags: declaration refused",
      },
      {
        thrown: '"tags: declaration refused"',
        shown: "tags: declaration refused",
      },
    ])(
      "reports a describe refusal without a JSON error ($shown)",
      ({ thrown, shown }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* manifestProject;
          yield* project.write(
            "confect/tags.ts",
            `export const tags = { owner: "test/tags", format: 1, describe: () => { throw ${thrown}; } };`,
          );
          const error = yield* Effect.flip(
            project.provide(generateWithSnapshot),
          );
          expect(error).toMatchObject({
            _tag: "InvalidDeclarationError",
            declarationPath: "confect/notes.spec.ts",
            reason: `Manifest section "tags" (notes:list): ${shown}`,
          });
          assert(error._tag === "InvalidDeclarationError");
          expect(renderCodegenError(error)).toContain(
            `Manifest section "tags" (notes:list): ${shown}`,
          );
          expect(renderCodegenError(error)).not.toContain(
            "could not describe as JSON",
          );
          const found = yield* fs.exists(
            `${project.root}/confect/_generated/manifest.ts`,
          );
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      { value: "1n", path: "$" },
      { value: "() => 1", path: "$" },
      {
        value:
          "(() => { const cycle = []; cycle.push(cycle); return cycle; })()",
        path: '$["0"]',
      },
      {
        value: "({ nested: { missing: undefined } })",
        path: '$["nested"]["missing"]',
      },
      { value: "({ n: Infinity })", path: '$["n"]' },
      {
        value: "(() => { const a = {}; a.b = { a }; return { a }; })()",
        path: '$["a"]["b"]["a"]',
      },
      { value: "({ m: new Map([[1, 2]]) })", path: '$["m"]' },
      { value: "({ at: new Date(0) })", path: '$["at"]' },
      {
        value: "new (class Level { toJSON() { return 1; } })()",
        path: "$",
      },
      { value: "Object.assign([1], { toJSON: () => 1 })", path: "$" },
      { value: "Object.assign([1], { keys: 1 })", path: "$" },
      { value: "new (class Levels extends Array {})()", path: "$" },
      {
        value: 'Object.defineProperty({}, "toJSON", { value: () => 1 })',
        path: '$["toJSON"]',
      },
      { value: "({ get n() { return 1; } })", path: '$["n"]' },
      { value: '({ "": undefined })', path: '$[""]' },
      { value: '({ "": { missing: undefined } })', path: '$[""]["missing"]' },
      {
        value: `JSON.parse('{"nested":{"__proto__":{"value":1}}}')`,
        path: '$["nested"]["__proto__"]',
      },
    ])(
      "reports non-JSON description $value at $path through codegen",
      ({ value, path }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* manifestProject;
          yield* project.write(
            "confect/tags.ts",
            `export const tags = { owner: "test/tags", format: 1, describe: () => ${value} };`,
          );
          const error = yield* Effect.flip(
            project.provide(generateWithSnapshot),
          );
          expect(error).toMatchObject({
            _tag: "InvalidDeclarationError",
            declarationPath: "confect/notes.spec.ts",
            reason: `Manifest section "tags" (notes:list): could not describe as JSON: Expected JSON data at ${path}`,
          });
          assert(error._tag === "InvalidDeclarationError");
          expect(renderCodegenError(error)).toContain(
            `could not describe as JSON: Expected JSON data at ${path}`,
          );
          const found = yield* fs.exists(
            `${project.root}/confect/_generated/manifest.ts`,
          );
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      "Object.assign([1], { keys: 1 })",
      'Object.defineProperty([1], "keys", { get: () => { throw new Error("keys getter ran"); } })',
    ])("refuses a summary holding %s and removes the manifest", (value) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const project = yield* manifestProject;
        yield* project.provide(generateWithSnapshot);
        yield* project.write(
          "confect/tags.ts",
          `export const tags = { owner: "test/tags", format: 1, describe: () => null, summarize: () => ({ format: 1, at: ${value} }) };`,
        );
        const error = yield* Effect.flip(project.provide(generateWithSnapshot));
        expect(error).toMatchObject({
          _tag: "InvalidManifestSectionError",
          sectionKey: "tags",
          reason: 'could not summarize as JSON: Expected JSON data at $["at"]',
        });
        const found = yield* fs.exists(
          `${project.root}/confect/_generated/manifest.ts`,
        );
        expect(found).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      { builder: "publicMutation", nested: false },
      { builder: "publicAction", nested: false },
      { builder: "publicNodeAction", nested: false },
      { builder: "publicMutation", nested: true },
    ])(
      "rejects a reserved domain argument in $builder (nested=$nested) before loading its implementation",
      ({ builder, nested }) =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            "confect/notes.spec.ts",
            `
import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Schema from "effect/Schema";
const profile = FunctionSpec.extend()({ middleware: [], reservedArgument: "context" });
const group = GroupSpec.make().addFunction(profile.${builder}({
  name: "${nested ? "save" : "list"}", args: () => ({ context: Schema.String })
}));
export default ${nested ? "GroupSpec.addGroupsAt(GroupSpec.make(), { child: group })" : "group"};`,
          );
          yield* project.write(
            "confect/notes.impl.ts",
            'throw new Error("impl must not load");',
          );
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toEqual(
            InvalidDeclarationError.make({
              declarationPath: "confect/notes.spec.ts",
              reason: `${nested ? "notes/child:save" : "notes:list"} declares the argument "context", which its profile reserves. Rename the argument.`,
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["publicQuery", "publicMutation"])(
      "accepts a profile %s with ordinary domain arguments",
      (builder) =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              Project.spec,
              String.replace(
                "export default",
                'const profile = FunctionSpec.extend()({ middleware: [], reservedArgument: "context" });\nexport default',
              ),
              String.replace("FunctionSpec.publicQuery", `profile.${builder}`),
            ),
          );
          const result = yield* project.provide(codegenHandler);
          expect(Array.map([...result.functionPaths], (fn) => fn.name)).toEqual(
            ["list"],
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rejects a reserved domain argument during incremental codegen",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            "confect/notes.spec.ts",
            `
import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Schema from "effect/Schema";
const profile = FunctionSpec.extend()({ middleware: [], reservedArgument: "context" });
export default GroupSpec.make().addFunction(profile.publicMutation({ name: "list", args: () => ({ context: Schema.String }) }));`,
          );
          const error = yield* Effect.flip(
            project.provide(
              updateDeclarations(
                snapshot,
                [
                  {
                    _tag: "Spec",
                    relativePath: SpecModulePath.make("notes.spec.ts"),
                  },
                ],
                [],
              ),
            ),
          );
          expect(error).toEqual(
            InvalidDeclarationError.make({
              declarationPath: "confect/notes.spec.ts",
              reason:
                'notes:list declares the argument "context", which its profile reserves. Rename the argument.',
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "matches fresh output with workspace-linked dependencies",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const installed = yield* Project.make;
          yield* installed.provide(codegenHandler);
          const expected = yield* installed.generatedFiles;
          const installedBundle = yield* installed.provide(
            Bundler.bundle(
              path.join(installed.root, "confect/tables/notes.ts"),
            ),
          );
          expect(
            Array.dedupe(
              Array.map(
                Array.filter(
                  Array.flatMap(
                    Rec.values(installedBundle.metafile.inputs),
                    (input) => input.imports,
                  ),
                  (imported) => imported.original === "@confect/core",
                ),
                (imported) => Boolean(imported.external),
              ),
            ),
          ).toEqual([true]);
          const workspace = yield* Project.make;
          yield* fs.remove(path.join(workspace.root, "node_modules"), {
            recursive: true,
          });
          yield* workspace.provide(codegenHandler);
          const actual = yield* workspace.generatedFiles;
          expect(actual).toEqual(expected);
          const workspaceBundle = yield* workspace.provide(
            Bundler.bundle(
              path.join(workspace.root, "confect/tables/notes.ts"),
            ),
          );
          expect(
            Array.dedupe(
              Array.map(
                Array.filter(
                  Array.flatMap(
                    Rec.values(workspaceBundle.metafile.inputs),
                    (input) => input.imports,
                  ),
                  (imported) => imported.original === "@confect/core",
                ),
                (imported) => Boolean(imported.external),
              ),
            ),
          ).toEqual([false]);
          expect(Rec.keys(installedBundle.metafile.inputs).length).toBeLessThan(
            Rec.keys(workspaceBundle.metafile.inputs).length,
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      "schema.spec.ts",
      "http.spec.ts",
      "crons.spec.ts",
      "bad-dir/notes.spec.ts",
      "notes/bad-name.spec.ts",
      "notes/..spec.ts",
      "notes/...spec.ts",
    ])(
      "rejects invalid group path %s before replacing the Convex schema",
      (file) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* fs.makeDirectory(
            path.dirname(path.join(project.root, "confect", file)),
            { recursive: true },
          );
          const prefix =
            pipe("../", String.repeat(String.split(file, "/").length - 1)) ||
            "./";
          const name = path.basename(file, ".spec.ts");
          yield* project.write(
            `confect/${file}`,
            pipe(
              Project.spec,
              String.replaceAll('"./_generated/', `"${prefix}_generated/`),
            ),
          );
          yield* project.write(
            `confect/${pipe(file, String.replace(/\.spec\.ts$/, ".impl.ts"))}`,
            pipe(
              Project.impl,
              String.replaceAll('"./_generated/', `"${prefix}_generated/`),
              String.replace('"./notes.spec"', `"./${name}.spec"`),
            ),
          );
          const previousSchema = "export default {};\n";
          yield* project.write("convex/schema.ts", previousSchema);
          const result = yield* project
            .provide(codegenHandler)
            .pipe(Effect.result);
          assert(result._tag === "Failure");
          expect(result.failure).toMatchObject({
            _tag: "SnapshotError",
            reason: "NoncanonicalPath",
            relativePath: file,
          });
          const contents2 = yield* fs.readFileString(
            path.join(project.root, "convex/schema.ts"),
          );
          expect(contents2).toBe(previousSchema);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["http.ts", "crons.ts", "auth.ts"])(
      "checks optional module %s and recovers after compile errors",
      (file) =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          for (const contents of [
            "export default ;",
            'export { default } from "./missing-optional-dependency";',
          ]) {
            yield* project.write(`confect/${file}`, contents);
            const result = yield* project
              .provide(codegenHandler)
              .pipe(Effect.result);
            assert(result._tag === "Failure");
            expect(result.failure).toMatchObject({
              _tag: "BundleFailedError",
              file,
            });
          }
          yield* project.write(
            `confect/${file}`,
            'throw new Error("Optional runtime must not execute"); export default {};',
          );
          yield* project.provide(codegenHandler);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["http.ts", "crons.ts", "auth.ts"])(
      "checks %s after its generated dependencies exist without evaluating it",
      (file) =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            `confect/${file}`,
            'import "./_generated/registeredFunctions/notes"; import "../convex/notes"; throw new Error("Optional runtime must not execute"); export default {};',
          );
          yield* project.provide(codegenHandler);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "notifies Convex after explicit codegen even when generated contents are unchanged",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.provide(codegenHandler);
          const before = yield* project.generatedFiles;
          const schema = path.join(project.root, "convex/schema.ts");
          const timestamp = DateTime.toDateUtc(DateTime.makeUnsafe(1000));
          yield* fs.utimes(schema, timestamp, timestamp);
          yield* TestClock.setTime(2000);
          const actual2 = yield* Project.writtenFiles(
            project.provide(codegenHandler),
          );
          expect(actual2).toEqual([]);
          const actual3 = yield* project.generatedFiles;
          expect(actual3).toEqual(before);
          expect(
            Option.getOrThrow((yield* fs.stat(schema)).mtime).getTime(),
          ).toBe(2000);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "updates a spec without evaluating unrelated modules and matches full generation",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write("confect/other.spec.ts", Project.spec);
          yield* project.write(
            "confect/other.impl.ts",
            pipe(
              Project.impl,
              String.replace('"./notes.spec"', '"./other.spec"'),
            ),
          );
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              Project.spec,
              String.replace('name: "list"', 'name: "latest"'),
            ),
          );
          yield* project.write(
            "confect/notes.impl.ts",
            pipe(Project.impl, String.replace('"list"', '"latest"')),
          );
          const bundle = yield* Effect.acquireRelease(
            Effect.sync(() => vi.spyOn(Bundler, "bundle")),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
          const next = yield* project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("notes.spec.ts"),
                },
              ],
              [],
            ),
          );
          expect(
            Array.map(bundle.mock.calls, ([entry]) =>
              path.relative(project.root, entry),
            ),
          ).toEqual([
            path.join("confect", "notes.spec.ts"),
            path.join("confect", "notes.impl.ts"),
          ]);
          expect(
            Array.map(
              [...GenerationSnapshot.functionPaths(next)],
              (fn) => fn.name,
            ).sort(),
          ).toEqual(["latest", "list"]);
          expect(
            Array.map(
              [...GenerationSnapshot.functionPaths(snapshot)],
              (fn) => fn.name,
            ),
          ).toEqual(["list", "list"]);
          const incremental = yield* project.generatedFiles;
          const actual4 = yield* Project.writtenFiles(
            project.provide(codegenHandler),
          );
          expect(actual4).toEqual([]);
          const actual5 = yield* project.generatedFiles;
          expect(actual5).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "checks global parent collisions before validating an updated implementation",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* fs.makeDirectory(path.join(project.root, "confect", "notes"));
          yield* project.write(
            "confect/notes/archived.spec.ts",
            pipe(
              Project.spec,
              String.replace('"./_generated/', '"../_generated/'),
            ),
          );
          yield* project.write(
            "confect/notes/archived.impl.ts",
            pipe(
              Project.impl,
              String.replaceAll('"./_generated/', '"../_generated/'),
              String.replace('"./notes.spec"', '"./archived.spec"'),
            ),
          );
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const before = yield* project.generatedFiles;
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              Project.spec,
              String.replace('name: "list"', 'name: "archived"'),
            ),
          );
          const result = yield* project
            .provide(
              updateDeclarations(
                snapshot,
                [
                  {
                    _tag: "Spec",
                    relativePath: SpecModulePath.make("notes.spec.ts"),
                  },
                ],
                [],
              ),
            )
            .pipe(Effect.result);
          assert(result._tag === "Failure");
          expect(result.failure).toMatchObject({
            _tag: "ParentChildNameCollisionError",
            parentSpecPath: "notes.spec.ts",
            childSpecPath: "notes/archived.spec.ts",
            collisionName: "archived",
          });
          const actual6 = yield* project.generatedFiles;
          expect(actual6).toEqual(before);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "updates context reuse alone with fresh-generation parity",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* Project.make;
          let { snapshot } = yield* project.provide(generateWithSnapshot);
          const baseline = yield* project.generatedFiles;
          for (const enabled of [true, false]) {
            yield* project.write(
              "confect/notes.spec.ts",
              pipe(
                Project.spec,
                String.replace(
                  "GroupSpec.make()",
                  `GroupSpec.make({ experimental_reuseContext: ${enabled} })`,
                ),
              ),
            );
            snapshot = yield* project.provide(
              updateDeclarations(
                snapshot,
                [
                  {
                    _tag: "Spec",
                    relativePath: SpecModulePath.make("notes.spec.ts"),
                  },
                ],
                [],
              ),
            );
            const generated = yield* project.generatedFiles;
            const entryPoint = generated[path.join("convex", "notes.ts")];
            assert(entryPoint !== undefined);
            expect(
              pipe(
                entryPoint,
                String.includes(
                  "export const experimental_reuseContext = true;",
                ),
              ),
            ).toBe(enabled);
            const writes = yield* Project.writtenFiles(
              project.provide(codegenHandler),
            );
            expect(writes).toEqual([]);
            const fresh = yield* project.generatedFiles;
            expect(fresh).toEqual(generated);
            if (!enabled) expect(generated).toEqual(baseline);
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "updates runtime and removes the last function with fresh-generation parity",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* Project.make;
          let { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              Project.spec,
              String.replace("GroupSpec.make()", "GroupSpec.makeNode()"),
              String.replace(
                "FunctionSpec.publicQuery",
                "FunctionSpec.publicNodeAction",
              ),
            ),
          );
          yield* project.write(
            "confect/notes.impl.ts",
            `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import schema from "./_generated/schema";
import spec from "./notes.spec";
export default GroupImpl.make(schema, spec).pipe(Layer.provide(FunctionImpl.make(schema, spec, "list", () => Effect.succeed([]))), GroupImpl.finalize);
`,
          );
          snapshot = yield* project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("notes.spec.ts"),
                },
              ],
              [],
            ),
          );
          const nodeOutputs = yield* project.generatedFiles;
          expect(nodeOutputs[path.join("convex", "notes.ts")]).toContain(
            '"use node"',
          );
          const actual7 = yield* Project.writtenFiles(
            project.provide(codegenHandler),
          );
          expect(actual7).toEqual([]);
          const actual8 = yield* project.generatedFiles;
          expect(actual8).toEqual(nodeOutputs);
          yield* project.write(
            "confect/notes.spec.ts",
            'import { GroupSpec } from "@confect/core"; export default GroupSpec.makeNode();\n',
          );
          yield* project.write("confect/notes.impl.ts", Project.emptyImpl);
          const empty = yield* project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("notes.spec.ts"),
                },
              ],
              [],
            ),
          );
          expect([...GenerationSnapshot.functionPaths(empty)]).toEqual([]);
          const removedOutputs = yield* project.generatedFiles;
          expect(Rec.has(removedOutputs, path.join("convex", "notes.ts"))).toBe(
            false,
          );
          const actual9 = yield* Project.writtenFiles(
            project.provide(codegenHandler),
          );
          expect(actual9).toEqual([]);
          const actual10 = yield* project.generatedFiles;
          expect(actual10).toEqual(removedOutputs);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "validates changed tables before affected implementations without rewriting declarations",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            "confect/tables/notes.ts",
            "export default {};\n",
          );
          const failed = yield* project
            .provide(
              updateDeclarations(
                snapshot,
                [
                  {
                    _tag: "Table",
                    relativePath: TableModulePath.make("tables/notes.ts"),
                  },
                ],
                [ImplModulePath.make("notes.impl.ts")],
              ),
            )
            .pipe(Effect.result);
          assert(failed._tag === "Failure");
          expect(failed.failure._tag).toBe("InvalidTableDefaultExportError");
          yield* project.write(
            "confect/tables/notes.ts",
            pipe(
              Project.table,
              String.replace(
                "text: Schema.String",
                "text: Schema.String, archived: Schema.Boolean",
              ),
            ),
          );
          const before = yield* project.generatedFiles;
          yield* project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Table",
                  relativePath: TableModulePath.make("tables/notes.ts"),
                },
              ],
              [ImplModulePath.make("notes.impl.ts")],
            ),
          );
          const actual11 = yield* project.generatedFiles;
          expect(actual11).toEqual(before);
          const actual12 = yield* Project.writtenFiles(
            project.provide(codegenHandler),
          );
          expect(actual12).toEqual([]);
          const actual13 = yield* project.generatedFiles;
          expect(actual13).toEqual(before);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "shares one build per evaluation phase without changing generated output",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write("confect/tables/labels.ts", Project.table);
          for (const name of ["other", "another"]) {
            yield* project.write(`confect/${name}.spec.ts`, Project.spec);
            yield* project.write(
              `confect/${name}.impl.ts`,
              pipe(
                Project.impl,
                String.replace('"./notes.spec"', `"./${name}.spec"`),
              ),
            );
          }
          const run = codegenHandler.pipe(
            Effect.provideService(ProjectRoot, {
              get: Effect.succeed(project.root),
            }),
            Effect.provideService(ConfectDirectory, {
              get: Effect.succeed(path.join(project.root, "confect")),
            }),
            Effect.provideService(ConvexDirectory, {
              get: Effect.succeed(path.join(project.root, "convex")),
            }),
          );
          vi.mocked(esbuild.build).mockClear();
          const actual14 = yield* Project.writtenFiles(run);
          expect(actual14).not.toEqual([]);
          const batchedOutputs = yield* project.generatedFiles;
          expect(
            Array.filter(
              Array.map(vi.mocked(esbuild.build).mock.calls, ([options]) => {
                const entryPoints = options?.entryPoints ?? {};
                return Array.isArray(entryPoints)
                  ? entryPoints.length
                  : Rec.keys(entryPoints).length;
              }),
              (count) => count > 1,
            ),
          ).toEqual([2, 3, 3]);
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi
                .spyOn(Bundler, "withBatch")
                .mockImplementation(
                  <A, E, R>(
                    _entries: ReadonlyArray<string>,
                    effect: Effect.Effect<A, E, R>,
                  ) => effect,
                ),
            ),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
          const actual15 = yield* Project.writtenFiles(run);
          expect(actual15).toEqual([]);
          const actual16 = yield* project.generatedFiles;
          expect(actual16).toEqual(batchedOutputs);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "bounds spec and impl phases without overlapping them",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* Project.make;
          for (const index of Array.range(0, 7)) {
            yield* project.write(
              `confect/group${index}.spec.ts`,
              'import { GroupSpec } from "@confect/core"; export default GroupSpec.make();',
            );
            yield* project.write(
              `confect/group${index}.impl.ts`,
              `import { GroupImpl } from "@confect/server";
import databaseSchema from "./_generated/schema";
import spec from "./group${index}.spec";
export default GroupImpl.make(databaseSchema, spec).pipe(GroupImpl.finalize);`,
            );
          }
          const active = { spec: 0, impl: 0 };
          const maximum = { spec: 0, impl: 0 };
          let completedSpecs = 0;
          const original = Bundler.bundle;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(Bundler, "bundle").mockImplementation((entry) =>
                Effect.gen(function* () {
                  const phase = pipe(entry, String.endsWith(".spec.ts"))
                    ? "spec"
                    : pipe(entry, String.endsWith(".impl.ts"))
                      ? "impl"
                      : undefined;
                  if (phase === undefined) return yield* original(entry);
                  if (phase === "impl") expect(completedSpecs).toBe(9);
                  active[phase]++;
                  maximum[phase] = Math.max(maximum[phase], active[phase]);
                  yield* Effect.yieldNow;
                  return yield* original(entry).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        active[phase]--;
                        if (phase === "spec") completedSpecs++;
                      }),
                    ),
                  );
                }),
              ),
            ),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
          yield* codegenHandler.pipe(
            Effect.provideService(ProjectRoot, {
              get: Effect.succeed(project.root),
            }),
            Effect.provideService(ConfectDirectory, {
              get: Effect.succeed(path.join(project.root, "confect")),
            }),
            Effect.provideService(ConvexDirectory, {
              get: Effect.succeed(path.join(project.root, "convex")),
            }),
          );
          expect(maximum).toEqual({ spec: 4, impl: 4 });
          expect(completedSpecs).toBe(9);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "does not bundle the same spec twice during one codegen pass",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const bundle = yield* Effect.acquireRelease(
            Effect.sync(() => vi.spyOn(Bundler, "bundle")),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
          yield* codegenHandler.pipe(
            Effect.provideService(ProjectRoot, {
              get: Effect.succeed(project.root),
            }),
            Effect.provideService(ConfectDirectory, {
              get: Effect.succeed(path.join(project.root, "confect")),
            }),
            Effect.provideService(ConvexDirectory, {
              get: Effect.succeed(path.join(project.root, "convex")),
            }),
          );
          const specBuilds = Array.filter(
            bundle.mock.calls,
            ([entry]) =>
              entry === path.join(project.root, "confect/notes.spec.ts"),
          );
          expect(specBuilds).toHaveLength(1);
          expect(
            Array.map(bundle.mock.calls, ([entry]) => entry),
          ).not.toContain(
            path.join(project.root, "confect/_generated/spec.ts"),
          );
        }).pipe(Effect.scoped),
    );

    it.effect(
      "bootstraps dependent modules once without relying on stale output",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const confect = path.join(project.root, "confect");
          const run = codegenHandler.pipe(
            Effect.provideService(ProjectRoot, {
              get: Effect.succeed(project.root),
            }),
            Effect.provideService(ConfectDirectory, {
              get: Effect.succeed(confect),
            }),
            Effect.provideService(ConvexDirectory, {
              get: Effect.succeed(path.join(project.root, "convex")),
            }),
          );
          const actual17 = yield* Project.writtenFiles(run);
          expect(actual17).not.toEqual([]);
          const actual18 = yield* Project.writtenFiles(run);
          expect(actual18).toEqual([]);
          yield* fs.remove(path.join(confect, "_generated"), {
            recursive: true,
          });
          const actual19 = yield* Project.writtenFiles(run);
          expect(actual19).not.toEqual([]);
          const actual20 = yield* Project.writtenFiles(run);
          expect(actual20).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);

/**
 * `Project.table` with deploy checks that refuse it with `refusals`, and a
 * named sibling export whose check always refuses, which joins no schema.
 */
const checkedTable = (refusals: ReadonlyArray<string>) =>
  pipe(
    Project.table,
    String.replace(
      "export default Table.make(",
      'export const sibling = Table.make(() => Schema.Struct({ text: Schema.String })).deployCheck(() => ["sibling refused"]);\nexport default Table.make(',
    ),
    String.replace(
      /\)\);\n$/,
      `)).deployCheck((table) => ${stringify(refusals)}.map((refusal) => table.tableName + " " + refusal));\n`,
    ),
  );

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "table deploy checks",
  (it) => {
    it.effect(
      "refuses the schema's refused tables after writing the tree, in a full and an incremental run",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* Project.make;
          yield* project.write(
            "confect/tables/tags.ts",
            `import { Table } from "@confect/core";
import * as Schema from "effect/Schema";
export default Table.make(() => Schema.Struct({ name: Schema.String })).deployCheck((table) => [table.tableName + " is refused", "and so is this"]);
`,
          );
          yield* project.write(
            "confect/tables/notes.ts",
            checkedTable(["is too wide"]),
          );
          const failed = yield* project
            .provide(generateWithSnapshot)
            .pipe(Effect.result);
          assert(failed._tag === "Failure");
          expect(failed.failure).toMatchObject({
            _tag: "TableDeployRefusedError",
            tables: [
              { tableName: "notes", refusals: ["notes is too wide"] },
              {
                tableName: "tags",
                refusals: ["tags is refused", "and so is this"],
              },
            ],
          });
          const error = failed.failure;
          assertIs(error, isCodegenError);
          const rendered = renderCodegenError(error);
          expect(rendered).toContain(
            "\n  notes: notes is too wide\n  tags: tags is refused\n  tags: and so is this",
          );
          // The tree is written before the checks run, as a push would see it.
          const written = yield* fs.exists(
            `${project.root}/confect/_generated/convexSchema.ts`,
          );
          expect(written).toBe(true);
          yield* fs.remove(`${project.root}/confect/tables/tags.ts`);
          yield* project.write("confect/tables/notes.ts", checkedTable([]));
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.write(
            "confect/tables/notes.ts",
            checkedTable(["is too deep"]),
          );
          const incremental = yield* project
            .provide(
              updateDeclarations(
                snapshot,
                [
                  {
                    _tag: "Table",
                    relativePath: TableModulePath.make("tables/notes.ts"),
                  },
                ],
                [],
              ),
            )
            .pipe(Effect.result);
          assert(incremental._tag === "Failure");
          expect(incremental.failure).toMatchObject({
            _tag: "TableDeployRefusedError",
            tables: [{ tableName: "notes", refusals: ["notes is too deep"] }],
          });
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "refuses a table whose check throws, naming what it threw",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            "confect/tables/notes.ts",
            pipe(
              Project.table,
              String.replace(
                /\)\);\n$/,
                ')).deployCheck(() => { throw new Error("check broke"); });\n',
              ),
            ),
          );
          const failed = yield* project
            .provide(generateWithSnapshot)
            .pipe(Effect.result);
          assert(failed._tag === "Failure");
          expect(failed.failure).toMatchObject({
            _tag: "TableDeployRefusedError",
            tables: [
              {
                tableName: "notes",
                refusals: ["its deploy check threw: Error: check broke"],
              },
            ],
          });
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "refuses a component with only tables, and its generated test subject throws as it is imported",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* Project.make;
          yield* fs.remove(`${project.root}/confect/notes.spec.ts`);
          yield* fs.remove(`${project.root}/confect/notes.impl.ts`);
          yield* project.write(
            "confect/app.ts",
            `import { App, Env } from "@confect/core";
export default App.make({ kind: "component", env: Env.make("ledger", {}) });
`,
          );
          yield* project.write(
            "confect/tables/notes.ts",
            checkedTable(["keeps too many aggregates"]),
          );
          const failed = yield* project
            .provide(
              generateWithSnapshot.pipe(
                Effect.provideService(ConvexDirectory, {
                  get: Effect.succeed(`${project.root}/convex`),
                  target: {
                    kind: "component",
                    scope: IdScope.component("ledger"),
                  },
                }),
              ),
            )
            .pipe(Effect.result);
          assert(failed._tag === "Failure");
          expect(failed.failure).toMatchObject({
            _tag: "TableDeployRefusedError",
            tables: [
              {
                tableName: "notes",
                refusals: ["notes keeps too many aggregates"],
              },
            ],
          });
          const subject = `${project.root}/confect/_generated/testing.ts`;
          const generated = yield* fs.exists(subject);
          expect(generated).toBe(true);
          const imported = yield* Effect.promise(() =>
            import(/* @vite-ignore */ subject).then(
              () => undefined,
              (error: unknown) => error,
            ),
          );
          expect(imported).toMatchObject({
            _tag: "TableRefused",
            tableName: "notes",
            refusals: ["notes keeps too many aggregates"],
          });
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "passes a schema whose tables pass, leaving out a refused table no schema holds",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write("confect/tables/notes.ts", checkedTable([]));
          yield* project.provide(generateWithSnapshot);
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );
  },
);

const fixtureConfect = `${import.meta.dirname}/../../server/test/mock-backend/fixtures/confect`;

const CodegenLayer = Layer.effect(
  ConfectDirectory,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: import.meta.dirname,
      prefix: "table-fixture-",
    });
    yield* fs.makeDirectory(path.join(directory, "tables"));
    yield* fs.makeDirectory(path.join(directory, "_generated"));
    for (const file of [
      "tables/demands.ts",
      "tables/events.ts",
      "tables/notes.ts",
      "tables/tags.ts",
      "tables/totals.ts",
      "tables/users.ts",
      "_generated/id.ts",
    ])
      yield* fs.copyFile(
        path.join(fixtureConfect, file),
        path.join(directory, file),
      );
    return ConfectDirectory.of({ get: Effect.succeed(directory) });
  }),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer)),
);

layer(CodegenLayer)("TableModule.validate", (it) => {
  it.effect("bounds table bundling to four concurrent builds", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let active = 0;
      let maximum = 0;
      const bundle = yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(Bundler, "bundle").mockImplementation(() =>
            Effect.gen(function* () {
              active++;
              maximum = Math.max(maximum, active);
              if (active === 4) yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              active--;
              return {
                module: { default: Table.make(() => Schema.Struct({})) },
                metafile: { inputs: {}, outputs: {} },
              };
            }),
          ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const fiber = yield* validateTables(
        Array.map(Array.range(0, 8), (index) => ({
          relativePath: `tables/t${index}.ts`,
          tableName: `t${index}`,
        })),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Effect.yieldNow;
      expect(active).toBe(4);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(fiber);
      expect(maximum).toBe(4);
      expect(bundle).toHaveBeenCalledTimes(9);
    }).pipe(Effect.scoped),
  );
});

layer(CodegenLayer)("TableModule.discover", (it) => {
  it.effect("discovers the fixture tables", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tables = yield* discoverTables;
      expect(Array.map(tables, (t) => t.tableName).sort()).toEqual([
        "demands",
        "events",
        "notes",
        "tags",
        "totals",
        "users",
      ]);
      for (const table of tables) {
        expect(String.startsWith(`tables${path.sep}`)(table.relativePath)).toBe(
          true,
        );
      }
    }),
  );

  it.effect(
    "rejects a `confect/tables/*.ts` file that does not default-export an UnnamedTable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const actual21 = yield* ConfectDirectory.get;
        const stowedPath = path.join(actual21, "tables", "stowed.ts");

        yield* Effect.gen(function* () {
          yield* fs.writeFileString(stowedPath, "export default {};\n");
          const tables = yield* discoverTables;
          const result = yield* Effect.result(validateTables(tables));

          assert(result._tag === "Failure");
          expect(result.failure._tag).toBe("InvalidTableDefaultExportError");
        }).pipe(Effect.ensuring(fs.remove(stowedPath).pipe(Effect.orDie)));
      }),
  );

  // Each rejected filename exercises a different validator branch:
  //   - "user-profiles.ts" violates the JS identifier pattern (dash).
  //   - "_internal.ts" starts with `_`, which is reserved for Convex system
  //     tables and excluded by `validateConfectTableIdentifier` even though
  //     `_internal` is a legal JS identifier.
  //   - "import.ts" is a legal-looking identifier but a reserved JS keyword,
  //     so emitting it as a binding in generated files would fail to parse.
  it.effect.each(["user-profiles.ts", "_internal.ts", "import.ts"])(
    "rejects table filename %s",
    (filename) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const actual22 = yield* ConfectDirectory.get;
        const invalidPath = path.join(actual22, "tables", filename);

        yield* Effect.gen(function* () {
          yield* fs.writeFileString(invalidPath, "export default {};\n");
          const result = yield* Effect.result(discoverTables);

          assert(result._tag === "Failure");
          expect(result.failure._tag).toBe("InvalidTableFilenameError");
        }).pipe(Effect.ensuring(fs.remove(invalidPath).pipe(Effect.orDie)));
      }),
  );

  // Names are derived from the basename alone, but the directory is scanned
  // recursively—so two files in different subdirectories can resolve to the
  // same table name. That must fail loudly rather than racing on a shared
  // generated wrapper path/emitting duplicate schema bindings. Two distinct
  // colliding names are seeded so we can assert that *all* collisions are
  // captured in a single pass, not just the first.
  it.effect("rejects every set of files that resolve to the same name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      const tablesDir = path.join(tempDir, "tables");
      yield* fs.makeDirectory(path.join(tablesDir, "a"), { recursive: true });
      yield* fs.makeDirectory(path.join(tablesDir, "b"), { recursive: true });
      yield* fs.writeFileString(
        path.join(tablesDir, "a", "notes.ts"),
        "export default {};\n",
      );
      yield* fs.writeFileString(
        path.join(tablesDir, "b", "notes.ts"),
        "export default {};\n",
      );
      yield* fs.writeFileString(
        path.join(tablesDir, "a", "users.ts"),
        "export default {};\n",
      );
      yield* fs.writeFileString(
        path.join(tablesDir, "b", "users.ts"),
        "export default {};\n",
      );

      const services = yield* Layer.build(
        Layer.succeed(
          ConfectDirectory,
          ConfectDirectory.of({ get: Effect.succeed(tempDir) }),
        ),
      );
      const result = yield* Effect.result(
        discoverTables.pipe(Effect.provideContext(services)),
      );

      assert(result._tag === "Failure");
      assert(result.failure._tag === "DuplicateTableNameError");
      const byName = Rec.fromEntries(
        Array.map(result.failure.collisions, (c) => [
          c.tableName,
          [...c.tablePaths].sort(),
        ]),
      );
      expect(byName).toEqual({
        notes: [
          path.join("tables", "a", "notes.ts"),
          path.join("tables", "b", "notes.ts"),
        ],
        users: [
          path.join("tables", "a", "users.ts"),
          path.join("tables", "b", "users.ts"),
        ],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("returns an empty array when there is no tables/ directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped();

      const services2 = yield* Layer.build(
        Layer.succeed(
          ConfectDirectory,
          ConfectDirectory.of({ get: Effect.succeed(tempDir) }),
        ),
      );
      const tables = yield* discoverTables.pipe(
        Effect.provideContext(services2),
      );

      expect(tables).toEqual([]);
    }).pipe(Effect.scoped),
  );

  // The "tables/ exists but has no .ts files" branch in `listTableFiles`
  // is structurally distinct from the missing-directory branch above
  // (different early return path) and deserves its own regression test;
  // both branches collapse to an empty result, which the codegen pipeline
  // promotes into a `⚠` warning at the call site (see `warnIfNoTables`).
  it.effect(
    "returns an empty array when tables/ exists but has no .ts files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const tablesDir = path.join(tempDir, "tables");
        yield* fs.makeDirectory(tablesDir);
        yield* fs.writeFileString(path.join(tablesDir, ".gitkeep"), "");
        yield* fs.writeFileString(
          path.join(tablesDir, "README.md"),
          "tables go here\n",
        );

        const services3 = yield* Layer.build(
          Layer.succeed(
            ConfectDirectory,
            ConfectDirectory.of({ get: Effect.succeed(tempDir) }),
          ),
        );
        const tables = yield* discoverTables.pipe(
          Effect.provideContext(services3),
        );

        expect(tables).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

const declarationProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* Project.make;
  yield* fs.makeDirectory(
    path.join(project.root, "components/counter/convex"),
    {
      recursive: true,
    },
  );
  yield* project.write(
    "components/counter/convex/convex.config.ts",
    `import { defineComponent } from "convex/server";
import { v } from "convex/values";
export default defineComponent("counter", { env: { REQUIRED: v.string(), MARKER: v.optional(v.string()) } });
`,
  );
  yield* project.write(
    "confect/env.ts",
    `import { Env } from "@confect/core";
export default Env.make("host", {
  MARKER: Env.optional(Env.string()),
  API_KEY: Env.secret(),
  MODE: Env.literals(["live", "test"]),
});
`,
  );
  yield* project.write(
    "confect/app.ts",
    `import { App, Component, Mount } from "@confect/core";
import * as Schema from "effect/Schema";
import counter from "../components/counter/convex/convex.config";
import env from "./env";
const client = (native: unknown) => native;
const Counter = Component.make("counter", { env: { REQUIRED: Schema.String, MARKER: Schema.optionalKey(Schema.String) }, client });
export const First = Mount.make(Counter, { name: "first", httpPrefix: "/first" });
export default App.make({
  env,
  components: [counter],
  mounts: [
    First,
    Mount.make(Counter, { name: "second" }),
  ],
});
`,
  );
  yield* project.write(
    "confect/auth.ts",
    `import { Auth } from "@confect/core";
import app, { First } from "./app";
export default Auth.make(app, {
  providers: [
    { type: "customJwt", applicationID: "host", issuer: Auth.siteUrl(), jwks: Auth.siteUrl(First, "/jwks.json"), algorithm: "RS256" },
    { domain: "https://login.example.test", applicationID: "host" },
  ],
});
`,
  );
  const http = (routePath: string) => `import { Http } from "@confect/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
const Api = HttpApi.make("host").add(
  HttpApiGroup.make("meta").add(HttpApiEndpoint.get("status", ${quote(routePath)}, { success: Schema.String })),
);
const handlers = HttpApiBuilder.group(Api, "meta", (h) => h.handle("status", () => Effect.succeed("ok")));
export default Http.make({ api: Api, handlers });
`;
  yield* project.write("confect/http.ts", http("/status"));
  const run = codegenHandler.pipe(
    Effect.provideService(ProjectRoot, { get: Effect.succeed(project.root) }),
    Effect.provideService(ConfectDirectory, {
      get: Effect.succeed(path.join(project.root, "confect")),
    }),
    Effect.provideService(ConvexDirectory, {
      get: Effect.succeed(path.join(project.root, "convex")),
    }),
  );
  const read = (file: string) =>
    fs.readFileString(path.join(project.root, file));
  const exists = (file: string) => fs.exists(path.join(project.root, file));
  return { ...project, run, read, exists, http };
});

const expectedConvexConfig = `// Generated by \`confect codegen\` from confect/app.ts. Do not edit.
import { defineApp } from "convex/server";
import { v } from "convex/values";
import counter from "../components/counter/convex/convex.config.js";

const app = defineApp({
  env: {
    MARKER: v.optional(v.string()),
    API_KEY: v.string(),
    MODE: v.union(v.literal("live"), v.literal("test")),
    FIRST_REQUIRED: v.string(),
    FIRST_MARKER: v.optional(v.string()),
    SECOND_REQUIRED: v.string(),
    SECOND_MARKER: v.optional(v.string()),
  },
});

app.use(counter, {
  name: "first",
  httpPrefix: "/first",
  env: {
    REQUIRED: app.env.FIRST_REQUIRED,
    MARKER: app.env.FIRST_MARKER,
  },
});

app.use(counter, {
  name: "second",
  env: {
    REQUIRED: app.env.SECOND_REQUIRED,
    MARKER: app.env.SECOND_MARKER,
  },
});

export default app;
`;

const expectedAuthConfig = `// Generated by \`confect codegen\` from confect/auth.ts. Do not edit.
import type { AuthConfig } from "convex/server";

export default {
  providers: [
    {
      type: "customJwt",
      applicationID: "host",
      issuer: \`\${process.env.CONVEX_SITE_URL}\`,
      jwks: \`\${process.env.CONVEX_SITE_URL}/first/jwks.json\`,
      algorithm: "RS256",
    },
    {
      domain: "https://login.example.test",
      applicationID: "host",
    },
  ],
} satisfies AuthConfig;
`;

const expectedManifest = (
  digest: string,
) => `// Generated by \`confect codegen\` from confect/env.ts and confect/app.ts. Do not edit.

export default {
  "format": 1,
  "name": "host",
  "env": {
    "MARKER": {
      "kind": "string",
      "optional": true
    },
    "API_KEY": {
      "kind": "secret",
      "optional": false
    },
    "MODE": {
      "kind": "literals",
      "values": [
        "live",
        "test"
      ],
      "optional": false
    }
  },
  "mounts": {
    "first": {
      "component": "counter",
      "httpPrefix": "/first",
      "env": {
        "REQUIRED": {
          "kind": "string",
          "optional": false,
          "variable": "FIRST_REQUIRED"
        },
        "MARKER": {
          "kind": "string",
          "optional": true,
          "variable": "FIRST_MARKER"
        }
      }
    },
    "second": {
      "component": "counter",
      "env": {
        "REQUIRED": {
          "kind": "string",
          "optional": false,
          "variable": "SECOND_REQUIRED"
        },
        "MARKER": {
          "kind": "string",
          "optional": true,
          "variable": "SECOND_MARKER"
        }
      }
    }
  },
  "http": {
    "app": {
      "meta": {
        "status": {
          "method": "GET",
          "path": "/status",
          "owner": "app",
          "group": "meta",
          "endpoint": "status",
          "digest": "${digest}"
        }
      }
    }
  },
  "digest": "${digest}",
  "sections": {}
} as const;
`;

const expectedHttp = `// Generated by \`confect codegen\` from confect/http.ts. Do not edit.
import { HttpRouter } from "@confect/server";
import schema from "../confect/_generated/schema.js";
import http from "../confect/http.js";

export default HttpRouter.make(schema, http.routes, { api: http.api });
`;

const KitManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    type: Schema.optionalKey(Schema.String),
    exports: Schema.Record(Schema.String, Schema.String),
  }),
);

const kitProject = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = yield* declarationProject;
    yield* fs.makeDirectory(path.join(project.root, "node_modules/pool-kit"), {
      recursive: true,
    });
    const manifest = yield* Schema.decodeEffect(KitManifest)(
      files["package.json"] ??
        '{ "name": "pool-kit", "type": "module", "exports": { "./testing": "./testing.js" } }',
    );
    for (const [file, source] of Rec.toEntries({
      ...files,
      "package.json": yield* Schema.encodeEffect(KitManifest)({
        ...manifest,
        exports: {
          "./convex.config": "./convex.config.js",
          ...manifest.exports,
        },
      }),
      "convex.config.js":
        'import { defineComponent } from "convex/server";\nexport default defineComponent("pool");\n',
    })) {
      yield* project.write(`node_modules/pool-kit/${file}`, source);
    }
    const app = yield* project.read("confect/app.ts");
    yield* project.write(
      "confect/app.ts",
      withMount(
        app,
        "workpool",
        "pool-kit/convex.config",
        'Mount.make(Component.make("pool", { client }), { name: "pool" })',
      ),
    );
    return project;
  });

/**
 * `app` with its `App.make` declaring the sections `confect/sections.ts`
 * exports.
 */
const declaring = (app: string) =>
  pipe(
    app,
    String.replace(
      'import env from "./env";',
      'import env from "./env";\nimport { manifestSections } from "./sections";',
    ),
    String.replace("  env,\n", "  env,\n  manifestSections,\n"),
  );

const withMount = (
  app: string,
  definition: string,
  specifier: string,
  mount: string,
) =>
  pipe(
    app,
    String.replace(
      'import env from "./env";',
      `import env from "./env";\nimport ${definition} from "${specifier}";`,
    ),
    String.replace("  components: [", `  components: [${definition}, `),
    String.replace("  mounts: [", `  mounts: [\n    ${mount},`),
  );

/**
 * A component package's test kit that registers the mount and `children` below
 * it, and records each registered path on `globalThis.registered`.
 */
const recordingKit = (children: ReadonlyArray<string>) =>
  `import { defineSchema } from "convex/server";
const modules = { "_generated/api.js": () => Promise.resolve({}) };
export function register(t, name) {
  for (const path of [name, ...[${pipe(
    children,
    Array.map((child) => quote(child)),
    Array.join(", "),
  )}].map((child) => name + "/" + child)]) {
    (globalThis.registered ??= []).push(path);
    t.registerComponent(path, defineSchema({}), modules);
  }
}
`;

/**
 * `pool-kit`'s own `/test` kit misses the `batchWorker` child its component
 * mounts; `pool-frame/testing` registers it.
 */
const wrongKitProject = (testing: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = yield* kitProject({
      "package.json":
        '{ "name": "pool-kit", "type": "module", "exports": { "./test": "./test.js" } }',
      "test.js": recordingKit([]),
    });
    yield* fs.makeDirectory(
      path.join(project.root, "node_modules/pool-frame"),
      {
        recursive: true,
      },
    );
    yield* project.write(
      "node_modules/pool-frame/package.json",
      '{ "name": "pool-frame", "type": "module", "exports": { "./testing": "./testing.js", "./plain": "./plain.js" } }',
    );
    yield* project.write(
      "node_modules/pool-frame/testing.js",
      recordingKit(["batchWorker"]),
    );
    yield* project.write(
      "node_modules/pool-frame/plain.js",
      "export const layer = {};\n",
    );
    yield* project.write(
      "components/counter/convex/schema.ts",
      'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
    );
    if (testing !== undefined) {
      const app = yield* project.read("confect/app.ts");
      yield* project.write(
        "confect/app.ts",
        pipe(
          app,
          String.replace(
            'Component.make("pool", { client })',
            `Component.make("pool", { client, testing: ${quote(testing)} })`,
          ),
        ),
      );
    }
    return project;
  });

const digestOf = (manifest: string) =>
  /"digest": "(sha256:[0-9a-f]{64})"/.exec(manifest)?.[1] ?? "missing";

const emptySchema =
  'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n';

/**
 * Each mount's probe, as the app calls it.
 */
const mounted = componentsGeneric() as unknown as Readonly<
  Record<
    string,
    {
      readonly probe: {
        readonly required: FunctionReference<"query", "internal", {}, string>;
      };
    }
  >
>;

/**
 * A component function that reads the component's own `REQUIRED` setting.
 */
const envProbe = `import { queryGeneric } from "convex/server";
export const required = queryGeneric({ args: {}, handler: async () => process.env.REQUIRED ?? "missing" });
`;

/**
 * The declaration project, with the counter component's Convex schema and a
 * probe of its environment, and `notes` indexed by its text.
 */
const subjectProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* declarationProject;
  yield* project.write("components/counter/convex/schema.ts", emptySchema);
  yield* project.write("components/counter/convex/probe.ts", envProbe);
  yield* project.write(
    "confect/tables/notes.ts",
    pipe(
      Project.table,
      String.replace(
        'parent: Schema.optionalKey(Id("notes")) }));',
        'parent: Schema.optionalKey(Id("notes")) })).index("by_text", ["text"]);',
      ),
    ),
  );
  yield* fs.makeDirectory(path.join(project.root, "components/inner/convex"), {
    recursive: true,
  });
  return project;
});

const probeSchema = DatabaseSchema.make({});

type Subject = Omit<
  TestBackend.GeneratedBackend<
    unknown,
    Record<string, TestBackend.AnyGroup>,
    Record<string, TestBackend.AnyPort>,
    typeof probeSchema,
    ReadonlyArray<TestBackend.Setting>
  >,
  "manifest"
> & {
  readonly manifest?: {
    readonly mounts: Readonly<
      Record<string, { readonly env: Readonly<Record<string, unknown>> }>
    >;
  };
};

/**
 * A session's options with values for the manifest's open and automatic slots,
 * which the data-typed subject here cannot type.
 */
const withSlots = (options: {
  readonly config: Record<string, string>;
  readonly mounts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly automatic?: Readonly<Record<string, unknown>>;
}) => options as unknown as Parameters<Subject["layer"]>[0];

/**
 * Read the probe of each listed mount in a session `services` opened.
 */
const probeOf =
  <R>(services: Context.Context<R>) =>
  (reference: FunctionReference<"query", "internal", {}, string>) =>
    Effect.gen(function* () {
      const test = yield* TestConfect.TestConfect<typeof probeSchema>();
      return yield* test.run(
        Effect.gen(function* () {
          const ctx = yield* MutationCtx.MutationCtx<GenericDataModel>();
          return yield* Effect.promise(() => ctx.runQuery(reference, {}));
        }),
        Schema.String,
      );
    }).pipe(
      Effect.provideContext(
        services as unknown as Context.Context<
          TestConfect.TestConfect<typeof probeSchema>
        >,
      ),
    );

/**
 * `@confect/test` resolved by Node from its own package, as a product's test
 * imports it, so its dependencies resolve from there.
 */
const testKitExternal: esbuild.Plugin = {
  name: "test-kit-external",
  setup(build) {
    build.onResolve({ filter: /^@confect\/test$/ }, ({ path }) => ({
      path,
      external: true,
    }));
  },
};

/**
 * The generated `testing.ts`, bundled with `@confect/test` left to Node.
 */
const bundleTesting = (project: { readonly root: string }) =>
  Bundler.bundle(`${project.root}/confect/_generated/testing.ts`, {
    plugins: [testKitExternal],
  });

/**
 * The generated `TestBackend` export, read as data.
 */
const testBackendOf = (project: { readonly root: string }) =>
  bundleTesting(project).pipe(
    Effect.map(({ module }) => module["TestBackend"] as Subject),
  );

/**
 * The generated registry's secret policy, each schema a thunk.
 */
const secretsOf = (project: { readonly root: string }) =>
  bundleTesting(project).pipe(
    Effect.map(
      ({ module }) =>
        module["default"].secrets as {
          readonly tables: Record<
            string,
            Record<string, () => Schema.Codec<any, any>>
          >;
          readonly functions: Record<
            string,
            Record<
              string,
              {
                readonly args?: () => Schema.Codec<any, any>;
                readonly returns?: () => Schema.Codec<any, any>;
              }
            >
          >;
        },
    ),
  );

/**
 * Which of each entry's codecs the policy holds, by component then name.
 */
const policyShape = (record: object) =>
  Rec.map(record as Record<string, Record<string, unknown>>, (entries) =>
    Rec.map(entries, (entry) =>
      Predicate.isFunction(entry)
        ? true
        : Rec.map(entry as Record<string, unknown>, Predicate.isFunction),
    ),
  );

const rawSpec = `import { FunctionSpec, GroupSpec } from "@confect/core";
import type { RegisteredQuery } from "convex/server";
export default GroupSpec.make().addFunction(
  FunctionSpec.convexPublicQuery<RegisteredQuery<"public", {}, null>>()("ping"),
);
`;

const rawImpl = `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Layer from "effect/Layer";
import { queryGeneric } from "convex/server";
import databaseSchema from "./_generated/schema";
import raw from "./raw.spec";
const ping = FunctionImpl.make(databaseSchema, raw, "ping", queryGeneric({ args: {}, handler: () => null }));
export default GroupImpl.make(databaseSchema, raw).pipe(Layer.provide(ping), GroupImpl.finalize);
`;

const keysSpec = `import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Schema from "effect/Schema";
const secret = Schema.RedactedFromValue(Schema.String);
export default GroupSpec.make()
  .addFunction(FunctionSpec.publicMutation({ name: "rotate", args: () => ({ next: secret, label: Schema.String }), returns: () => Schema.Struct({ previous: Schema.optionalKey(secret) }) }))
  .addFunction(FunctionSpec.publicMutation({ name: "recover", args: () => ({ code: Schema.OptionFromNullOr(secret) }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicQuery({ name: "label", returns: () => Schema.String }));
`;

const keysImpl = `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import databaseSchema from "./_generated/schema";
import keys from "./keys.spec";
const rotate = FunctionImpl.make(databaseSchema, keys, "rotate", () => Effect.succeed({}));
const recover = FunctionImpl.make(databaseSchema, keys, "recover", () => Effect.succeed(null));
const label = FunctionImpl.make(databaseSchema, keys, "label", () => Effect.succeed("keys"));
export default GroupImpl.make(databaseSchema, keys).pipe(Layer.provide(rotate), Layer.provide(recover), Layer.provide(label), GroupImpl.finalize);
`;

/**
 * The secret forms a check or a brand hides from a resolved annotation read,
 * and one only an encoding holds: each function holds one, and `label` holds a
 * checked and a branded string.
 */
const shapesSchemas = `import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
const secret = Schema.RedactedFromValue(Schema.String);
const nonEmpty = Schema.makeFilter((token: Redacted.Redacted<string>) => Redacted.value(token).length > 0);
export const checked = secret.check(nonEmpty);
export const branded = secret.pipe(Schema.brand("ApiKey"));
export const checkedBranded = secret.check(nonEmpty).pipe(Schema.brand("ApiKey"));
export const shapes = {
  plain: secret,
  checked,
  branded,
  checkedBranded,
  nested: Schema.Struct({ token: checked }).check(Schema.makeFilter(() => true)),
  list: Schema.Array(checked),
  either: Schema.Union([Schema.Finite, checked]),
  released: secret.pipe(Schema.decodeTo(Schema.String, SchemaTransformation.transform({ decode: Redacted.value<string>, encode: (value: string) => Redacted.make(value) }))),
  middle: Schema.Struct({ token: Schema.String }).pipe(Schema.decodeTo(Schema.Struct({ token: Schema.Redacted(Schema.String) }).pipe(Schema.decodeTo(Schema.Struct({ token: Schema.String }), SchemaTransformation.passthrough({ strict: false }) as never)), SchemaTransformation.passthrough({ strict: false }) as never)),
};
`;

const shapesSpec = `import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Schema from "effect/Schema";
import { checked, shapes } from "./shapesSchemas";
export default GroupSpec.make()
  .addFunction(FunctionSpec.publicMutation({ name: "plain", args: () => ({ value: shapes.plain }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicMutation({ name: "checked", args: () => ({ value: shapes.checked }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicMutation({ name: "branded", args: () => ({ value: shapes.branded }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicMutation({ name: "checkedBranded", args: () => ({ value: shapes.checkedBranded }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicMutation({ name: "nested", args: () => ({ value: shapes.nested }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicMutation({ name: "optional", args: () => ({ value: Schema.optionalKey(checked) }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicQuery({ name: "list", returns: () => shapes.list }))
  .addFunction(FunctionSpec.publicQuery({ name: "either", returns: () => shapes.either }))
  .addFunction(FunctionSpec.publicMutation({ name: "released", args: () => ({ value: shapes.released }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicMutation({ name: "middle", args: () => ({ value: shapes.middle }), returns: () => Schema.Null }))
  .addFunction(FunctionSpec.publicQuery({ name: "label", args: () => ({ value: Schema.String.check(Schema.isMinLength(1)) }), returns: () => Schema.String.pipe(Schema.brand("Label")) }));
`;

const shapesImpl = `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import databaseSchema from "./_generated/schema";
import shapes from "./shapes.spec";
const plain = FunctionImpl.make(databaseSchema, shapes, "plain", () => Effect.succeed(null));
const checked = FunctionImpl.make(databaseSchema, shapes, "checked", () => Effect.succeed(null));
const branded = FunctionImpl.make(databaseSchema, shapes, "branded", () => Effect.succeed(null));
const checkedBranded = FunctionImpl.make(databaseSchema, shapes, "checkedBranded", () => Effect.succeed(null));
const nested = FunctionImpl.make(databaseSchema, shapes, "nested", () => Effect.succeed(null));
const optional = FunctionImpl.make(databaseSchema, shapes, "optional", () => Effect.succeed(null));
const list = FunctionImpl.make(databaseSchema, shapes, "list", () => Effect.succeed([]));
const either = FunctionImpl.make(databaseSchema, shapes, "either", () => Effect.succeed(1));
const released = FunctionImpl.make(databaseSchema, shapes, "released", () => Effect.succeed(null));
const middle = FunctionImpl.make(databaseSchema, shapes, "middle", () => Effect.succeed(null));
const label = FunctionImpl.make(databaseSchema, shapes, "label", () => Effect.succeed("label" as never));
export default GroupImpl.make(databaseSchema, shapes).pipe(Layer.provide(plain), Layer.provide(checked), Layer.provide(branded), Layer.provide(checkedBranded), Layer.provide(nested), Layer.provide(optional), Layer.provide(list), Layer.provide(either), Layer.provide(released), Layer.provide(middle), Layer.provide(label), GroupImpl.finalize);
`;

/**
 * A component's own generated Confect schema with one table, `table`, whose
 * field `field` is a secret.
 */
const secretSchema = (table: string, field: string) =>
  `import { Table } from "@confect/core";
import { DatabaseSchema } from "@confect/server";
import * as Schema from "effect/Schema";
const ${table} = Table.make(() => Schema.Struct({ ${field}: Schema.RedactedFromValue(Schema.String) }))("${table}");
export default DatabaseSchema.make({ ${table} });
`;

/**
 * A section that owns the `raw` group, opens `notes:list`, and declares `laws`.
 */
const testingSection = (laws: string) => `const section = {
  owner: "fixture-door",
  format: 1,
  describe: () => null,
  testing: () => ({
    owners: { raw: "door:fixture" },
    open: ["notes:list"],
    obligations: [{ kind: "roles" }],
    laws: ${laws},
  }),
};
`;

const withTestingSection = (
  app: string,
  laws = '[{ law: "unique", table: "notes", index: "by_text" }]',
) =>
  `${testingSection(laws)}${pipe(
    app,
    String.replace(
      "  env,\n  components",
      '  env,\n  manifestSections: [{ key: "fixture", section }],\n  components',
    ),
  )}`;

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegen's generated TestBackend",
  (it) => {
    it.effect(
      "holds each public group with its owner, the obligations, laws, digest, mounts and settings",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.groups).toEqual({
            notes: {
              path: "notes",
              owner: "product",
              functions: { list: expect.objectContaining({ _tag: "Confect" }) },
              open: [],
            },
          });
          expect(backend.obligations).toEqual([
            { kind: "access", group: "notes" },
            { kind: "realm" },
          ]);
          expect(backend.laws).toEqual([
            { law: "decodes", table: "notes" },
            { law: "idScope", table: "notes" },
          ]);
          const manifest = yield* project.read(
            "confect/_generated/manifest.ts",
          );
          expect(backend.manifestDigest).toBe(digestOf(manifest));
          expect(backend.settings).toEqual([
            { name: "MARKER", owner: "host", optional: true },
            { name: "API_KEY", owner: "host", optional: false },
            { name: "MODE", owner: "host", optional: false },
          ]);
          expect(backend.ports).toEqual({});
          const again = yield* Project.writtenFiles(project.run);
          expect(again).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "binds each slot of an app's own mount, which format 1 leaves open, to the deployment variable the manifest names for it, with the component's required settings",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.mounts).toEqual([
            {
              path: "first",
              kit: "local",
              env: {
                MARKER: { from: "FIRST_MARKER" },
                REQUIRED: { from: "FIRST_REQUIRED" },
              },
              required: ["REQUIRED"],
            },
            {
              path: "second",
              kit: "local",
              env: {
                MARKER: { from: "SECOND_MARKER" },
                REQUIRED: { from: "SECOND_REQUIRED" },
              },
              required: ["REQUIRED"],
            },
          ]);
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain('import $manifest from "./manifest.js";');
          expect(testing).toContain("  manifest: $manifest,");
          expect(backend.manifest?.mounts["first"]?.env["REQUIRED"]).toEqual({
            kind: "string",
            optional: false,
            variable: "FIRST_REQUIRED",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses to open while an app mount's required slot is open, naming the mount and the slot",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.run;
          const backend = yield* testBackendOf(project);
          const refused = yield* Layer.build(
            backend.layer({ config: { API_KEY: "bound-key", MODE: "test" } }),
          ).pipe(Effect.flip);
          expect(refused).toMatchObject({
            _tag: "TestConfigMissing",
            setting: "REQUIRED",
            owner: "the mount first",
            supply: "mounts.first.REQUIRED",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "leaves an app mount's optional open slot unset, so the session opens",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          // The counter's every setting optional, so no slot is required.
          yield* project.write(
            "components/counter/convex/convex.config.ts",
            `import { defineComponent } from "convex/server";
import { v } from "convex/values";
export default defineComponent("counter", { env: { REQUIRED: v.optional(v.string()), MARKER: v.optional(v.string()) } });
`,
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                "env: { REQUIRED: Schema.String,",
                "env: { REQUIRED: Schema.optionalKey(Schema.String),",
              ),
            ),
          );
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.mounts[0]?.required).toEqual([]);
          const services = yield* Layer.build(
            backend.layer({ config: { API_KEY: "bound-key", MODE: "test" } }),
          );
          const read = (mount: string) =>
            Effect.gen(function* () {
              const test = yield* TestConfect.TestConfect<typeof probeSchema>();
              return yield* test.run(
                Effect.gen(function* () {
                  const ctx =
                    yield* MutationCtx.MutationCtx<GenericDataModel>();
                  const probe = mounted[mount]?.probe.required;
                  assertIs(probe, Predicate.isNotUndefined);
                  return yield* Effect.promise(() => ctx.runQuery(probe, {}));
                }),
                Schema.String,
              );
            }).pipe(Effect.provideContext(services));
          const first = yield* read("first");
          const second = yield* read("second");
          expect(`${first}|${second}`).toBe("missing|missing");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "delivers an app mount's literals slot, modelled on Frame's observe host, under the name the component reads, and refuses a value Backend refuses",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* subjectProject;
          yield* fs.makeDirectory(`${project.root}/components/ledger/convex`, {
            recursive: true,
          });
          yield* project.write(
            "components/ledger/convex/convex.config.ts",
            `import { defineComponent } from "convex/server";
import { v } from "convex/values";
export default defineComponent("ledger", { env: { OBSERVE: v.string() } });
`,
          );
          yield* project.write(
            "components/ledger/convex/schema.ts",
            emptySchema,
          );
          yield* project.write(
            "components/ledger/convex/probe.ts",
            `import { queryGeneric } from "convex/server";
export const required = queryGeneric({ args: {}, handler: async () => process.env.OBSERVE ?? "missing" });
`,
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withMount(
              app,
              "ledger",
              "../components/ledger/convex/convex.config",
              'Mount.make(Component.make("ledger", { client, env: { OBSERVE: Schema.Literals(["info", "warn"]) } }), { name: "ledger" })',
            ),
          );
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.manifest?.mounts["ledger"]?.env).toEqual({
            OBSERVE: {
              kind: "literals",
              values: ["info", "warn"],
              optional: false,
              variable: "LEDGER_OBSERVE",
            },
          });
          expect(
            Array.findFirst(backend.mounts, ({ path }) => path === "ledger"),
          ).toEqual(
            Option.some({
              path: "ledger",
              kit: "local",
              env: { OBSERVE: { from: "LEDGER_OBSERVE" } },
              required: ["OBSERVE"],
            }),
          );
          const config = { API_KEY: "bound-key", MODE: "test" };
          const mounts = {
            first: { REQUIRED: "one" },
            second: { REQUIRED: "two" },
            ledger: { OBSERVE: "warn" },
          };
          const services = yield* Layer.build(
            backend.layer(withSlots({ config, mounts })),
          );
          const read = probeOf(services);
          const ledger = yield* read(mounted["ledger"]!.probe.required);
          const first = yield* read(mounted["first"]!.probe.required);
          expect(`${ledger}|${first}`).toBe("warn|one");
          const refused = yield* Layer.build(
            backend.layer(
              withSlots({
                config,
                mounts: { ...mounts, ledger: { OBSERVE: "debug" } },
              }),
            ),
          ).pipe(Effect.flip);
          expect(refused).toMatchObject({
            _tag: "TestConfigInvalid",
            reason: "InvalidValue",
            setting: "OBSERVE",
            owner: "the mount ledger",
            supply: "mounts.ledger.OBSERVE",
          });
          expect(refused.message).not.toContain("debug");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "binds a local component's nested mount as its generated convex.config.ts does, so a promoted slot and an automatic one reach the child",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* subjectProject;
          for (const directory of [
            "components/relay/convex",
            "components/relay/confect",
            "components/child/convex",
          ])
            yield* fs.makeDirectory(`${project.root}/${directory}`, {
              recursive: true,
            });
          yield* project.write(
            "components/child/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("child");\n',
          );
          yield* project.write(
            "components/child/convex/schema.ts",
            emptySchema,
          );
          yield* project.write(
            "components/child/convex/probe.ts",
            `import { queryGeneric } from "convex/server";
export const required = queryGeneric({ args: {}, handler: async () => \`\${process.env.OPEN_SECRET}|\${process.env.STAGE}\` });
`,
          );
          yield* project.write(
            "components/relay/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nimport child from "../../child/convex/convex.config";\nconst component = defineComponent("relay");\ncomponent.use(child);\nexport default component;\n',
          );
          yield* project.write(
            "components/relay/convex/schema.ts",
            emptySchema,
          );
          yield* project.write(
            "components/relay/convex/probe.ts",
            `import { componentsGeneric, queryGeneric } from "convex/server";
export const required = queryGeneric({ args: {}, handler: async () => \`\${process.env.CHILD_OPEN_SECRET}|\${process.env.STAGE}\` });
export const child = queryGeneric({ args: {}, handler: (ctx) => ctx.runQuery((componentsGeneric() as any).child.probe.required, {}) });
`,
          );
          // What the child's codegen would ship: a secret it leaves open and
          // an automatic slot.
          const childManifest = `{ format: 1, name: "child", env: { OPEN_SECRET: { kind: "secret", optional: false }, STAGE: { kind: "string", optional: false, automatic: true } }, mounts: {}, http: {}, digest: "sha256:child", sections: {} } as const`;
          yield* project.write(
            "components/relay/confect/app.ts",
            `import { App, Component, Env, Mount } from "@confect/core";
import child from "../../child/convex/convex.config";
const client = (native: unknown) => native;
const Child = Component.make("child", { client, manifest: ${childManifest} });
export default App.make({
  kind: "component",
  env: Env.make("relay", {}),
  components: [child],
  mounts: [Mount.make(Child, { name: "child" })],
});
`,
          );
          // What the relay's codegen would ship: its child's open slot under
          // its promoted name, and the automatic slot it inherits.
          const relayManifest = `{ format: 1, name: "relay", env: { STAGE: { kind: "string", optional: false, automatic: true } }, mounts: { child: { component: "child", env: { OPEN_SECRET: { kind: "secret", optional: false, variable: "CHILD_OPEN_SECRET" } } } }, http: {}, digest: "sha256:relay", sections: {} } as const`;
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withMount(
              app,
              "relay",
              "../components/relay/convex/convex.config",
              `Mount.make(Component.make("relay", { client, manifest: ${relayManifest} }), { name: "relay" })`,
            ),
          );
          yield* project.run;
          const backend = yield* testBackendOf(project);
          const listed = (path: string) =>
            Array.findFirst(backend.mounts, (mount) => mount.path === path);
          expect(listed("relay")).toEqual(
            Option.some({
              path: "relay",
              kit: "local",
              env: {
                CHILD_OPEN_SECRET: { from: "RELAY_CHILD_OPEN_SECRET" },
                STAGE: { from: "STAGE" },
              },
              required: ["CHILD_OPEN_SECRET", "STAGE"],
            }),
          );
          expect(listed("relay/child")).toEqual(
            Option.some({
              path: "relay/child",
              kit: "local",
              env: {
                OPEN_SECRET: { from: "CHILD_OPEN_SECRET" },
                STAGE: { from: "STAGE" },
              },
              required: ["OPEN_SECRET", "STAGE"],
            }),
          );
          const services = yield* Layer.build(
            backend.layer(
              withSlots({
                config: { API_KEY: "bound-key", MODE: "test" },
                mounts: {
                  first: { REQUIRED: "one" },
                  second: { REQUIRED: "two" },
                  relay: { CHILD_OPEN_SECRET: Redacted.make("nested-secret") },
                },
                automatic: { STAGE: "staging" },
              }),
            ),
          );
          const read = probeOf(services);
          const relay = mounted["relay"] as unknown as {
            readonly probe: {
              readonly required: FunctionReference<
                "query",
                "internal",
                {},
                string
              >;
              readonly child: FunctionReference<
                "query",
                "internal",
                {},
                string
              >;
            };
          };
          const own = yield* read(relay.probe.required);
          const below = yield* read(relay.probe.child);
          expect(`${own} ${below}`).toBe(
            "nested-secret|staging nested-secret|staging",
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "marks the app's own Env.automatic setting automatic, so a session takes it from automatic and not config",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          const env = yield* project.read("confect/env.ts");
          yield* project.write(
            "confect/env.ts",
            pipe(
              env,
              String.replace(
                '  MODE: Env.literals(["live", "test"]),',
                '  MODE: Env.literals(["live", "test"]),\n  STAGE: Env.automatic(Env.string()),',
              ),
            ),
          );
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.settings).toContainEqual({
            name: "STAGE",
            owner: "host",
            optional: false,
            automatic: true,
          });
          const config = { API_KEY: "bound-key", MODE: "test" };
          const mounts = {
            first: { REQUIRED: "one" },
            second: { REQUIRED: "two" },
          };
          const stage = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* Layer.build(
                backend.layer(
                  withSlots({
                    config,
                    mounts,
                    automatic: { STAGE: "preview" },
                  }),
                ),
              );
              // A provider made now reads the settings the session wrote.
              return yield* Config.String("STAGE").parse(
                ConfigProvider.fromEnv(),
              );
            }),
          );
          expect(stage).toBe("preview");
          const refused = yield* Layer.build(
            backend.layer(
              withSlots({ config: { ...config, STAGE: "preview" }, mounts }),
            ),
          ).pipe(Effect.flip);
          expect(refused).toMatchObject({
            _tag: "TestConfigMissing",
            setting: "STAGE",
            supply: "automatic.STAGE",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "owes an access proof for a new public group",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write(
            "confect/archive.spec.ts",
            pipe(
              Project.spec,
              String.replace('name: "list"', 'name: "archive"'),
            ),
          );
          yield* project.write(
            "confect/archive.impl.ts",
            pipe(
              Project.impl,
              String.replaceAll("notes.spec", "archive.spec"),
              String.replaceAll('"list"', '"archive"'),
            ),
          );
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.obligations).toEqual([
            { kind: "access", group: "archive" },
            { kind: "access", group: "notes" },
            { kind: "realm" },
          ]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps a raw public function in its product group, which owes its access proof",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write("confect/raw.spec.ts", rawSpec);
          yield* project.write("confect/raw.impl.ts", rawImpl);
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.groups["raw"]).toMatchObject({
            owner: "product",
            functions: { ping: expect.objectContaining({ _tag: "Convex" }) },
          });
          expect(backend.obligations).toContainEqual({
            kind: "access",
            group: "raw",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "stops at an unknown raw export in convex/",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write(
            "convex/legacy.ts",
            'import { mutationGeneric } from "convex/server";\nexport const wipe = mutationGeneric({ args: {}, handler: async () => null });\n',
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            UnownedConvexEntrypointError.make({
              filePaths: ["convex/legacy.ts"],
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "registers only the modules a push registers",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write(
            "convex/notes.helpers.ts",
            "export const helper = 1;\n",
          );
          yield* project.run;
          const { module } = yield* bundleTesting(project);
          // confectHealth.ts is the system module production registers,
          // which the registry registers too; it is no group.
          expect(Rec.keys(module["default"].modules)).toEqual([
            "_generated/testing.ts",
            "confectHealth.ts",
            "http.ts",
            "notes.ts",
            "schema.ts",
          ]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "takes a door's owner, open functions, obligations and laws from a section's testing facts",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write("confect/raw.spec.ts", rawSpec);
          yield* project.write("confect/raw.impl.ts", rawImpl);
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withTestingSection(
              app,
              '[{ law: "unique", table: "notes", index: "by_text" }, { law: "reference", table: "notes", field: "parent", policy: "retain" }, { law: "aggregate", table: "notes", aggregate: "first" }]',
            ),
          );
          yield* project.run;
          const backend = yield* testBackendOf(project);
          expect(backend.groups["raw"]).toMatchObject({
            owner: "door:fixture",
            open: [],
          });
          expect(backend.groups["notes"]?.open).toEqual(["list"]);
          expect(backend.obligations).toEqual([
            { kind: "access", group: "notes" },
            { kind: "access", group: "raw" },
            { kind: "realm" },
            { kind: "roles" },
          ]);
          expect(backend.laws).toEqual(
            expect.arrayContaining([
              { law: "unique", table: "notes", index: "by_text" },
              {
                law: "reference",
                table: "notes",
                field: "parent",
                policy: "retain",
              },
              { law: "aggregate", table: "notes", aggregate: "first" },
            ]),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      {
        laws: '[{ law: "unique", table: "notes", index: "by_text" }]',
        reason:
          "testing names door:fixture the owner of raw, which is no public group.",
        raw: false,
      },
      {
        laws: '[{ law: "aggregate", table: "notes", aggregate: "totals" }]',
        reason:
          "testing declares the aggregate law on notes kept by totals, which is no mount.",
        raw: true,
      },
      {
        laws: '[{ law: "unique", table: "notes", index: "by_parent" }]',
        reason:
          "testing declares the unique law on notes by by_parent, which is no index of it.",
        raw: true,
      },
      {
        laws: '[{ law: "fixed", table: "notes", fields: ["text", "author"] }]',
        reason:
          "testing declares the fixed law on notes.author, which is no field of it.",
        raw: true,
      },
      {
        laws: '[{ law: "audit", table: "audits" }]',
        reason: "testing declares the audit law on audits, which is no table.",
        raw: true,
      },
    ])(
      "refuses a section fact naming what the backend lacks: $reason",
      ({ laws, reason, raw }) =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          if (raw) {
            yield* project.write("confect/raw.spec.ts", rawSpec);
            yield* project.write("confect/raw.impl.ts", rawImpl);
          }
          const app = yield* project.read("confect/app.ts");
          yield* project.write("confect/app.ts", withTestingSection(app, laws));
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "fixture",
            reason,
          });
          const testing = yield* project.exists(
            "confect/_generated/testing.ts",
          );
          expect(testing).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "lists each mount before the components it mounts, each with its own kit, in mount order",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write(
            "components/inner/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("inner");\n',
          );
          yield* project.write(
            "components/inner/convex/schema.ts",
            emptySchema,
          );
          const counter = yield* project.read(
            "components/counter/convex/convex.config.ts",
          );
          yield* project.write(
            "components/counter/convex/convex.config.ts",
            `${pipe(
              counter,
              String.replace(
                "export default defineComponent(",
                'import inner from "../../inner/convex/convex.config";\nconst component = defineComponent(',
              ),
            )}component.use(inner);\nexport default component;\n`,
          );
          yield* project.run;
          const generated = yield* project.read(
            "confect/_generated/testing.ts",
          );
          expect(generated).toContain(
            '"first/inner": first_innerKit("first/inner"),',
          );
          const backend = yield* testBackendOf(project);
          expect(Array.map(backend.mounts, ({ path }) => path)).toEqual([
            "first",
            "first/inner",
            "second",
            "second/inner",
          ]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "gives the kernel's redaction each secret-holding codec of the app's functions and each mount's tables and functions",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write("confect/keys.spec.ts", keysSpec);
          yield* project.write("confect/keys.impl.ts", keysImpl);
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(
            `${project.root}/components/counter/confect/_generated`,
            { recursive: true },
          );
          yield* project.write(
            "components/counter/confect/_generated/schema.ts",
            secretSchema("vault", "key"),
          );
          yield* project.write(
            "components/counter/confect/_generated/spec.ts",
            `import { FunctionSpec, GroupSpec, Spec } from "@confect/core";
import * as Schema from "effect/Schema";
const vault = GroupSpec.make().addFunction(FunctionSpec.internalQuery({ name: "reveal", args: () => ({}), returns: () => Schema.RedactedFromValue(Schema.String) }));
export default Spec.fromGroups({ vault });
`,
          );
          yield* project.write(
            "components/counter/confect/_generated/refs.ts",
            `import { Refs } from "@confect/core";
import spec from "./spec";
export default Refs.make(spec);
`,
          );
          yield* project.run;
          const secrets = yield* secretsOf(project);
          // The layer reads the app's own tables from its schema; codegen lists
          // each secret-holding codec of functions and mounted tables.
          expect(policyShape(secrets.tables)).toEqual({
            first: { vault: true },
            second: { vault: true },
          });
          expect(policyShape(secrets.functions)).toEqual({
            "": {
              "keys:recover": { args: true },
              "keys:rotate": { args: true, returns: true },
            },
            first: { "vault:reveal": { returns: true } },
            second: { "vault:reveal": { returns: true } },
          });
          // Each thunk is the real codec: its secret field decodes to Redacted.
          const vaultCodec = secrets.tables["first"]?.["vault"];
          assertIs(vaultCodec, Predicate.isNotUndefined);
          const vault = yield* Schema.decodeEffect(vaultCodec())({
            key: "vault-key",
          });
          expect(Redacted.isRedacted(vault.key)).toBe(true);
          const rotateCodec = secrets.functions[""]?.["keys:rotate"]?.args;
          assertIs(rotateCodec, Predicate.isNotUndefined);
          const rotate = yield* Schema.decodeEffect(rotateCodec())({
            next: "next-key",
            label: "main",
          });
          expect(Redacted.isRedacted(rotate.next)).toBe(true);
          expect(rotate.label).toBe("main");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "lists a function or mounted table whose secret carries a check or a brand or sits only in an encoding, and no checked or branded string",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          yield* project.write("confect/shapesSchemas.ts", shapesSchemas);
          yield* project.write("confect/shapes.spec.ts", shapesSpec);
          yield* project.write("confect/shapes.impl.ts", shapesImpl);
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(
            `${project.root}/components/counter/confect/_generated`,
            { recursive: true },
          );
          yield* project.write(
            "components/counter/confect/_generated/schema.ts",
            `import { Table } from "@confect/core";
import { DatabaseSchema } from "@confect/server";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
const nonEmpty = Schema.makeFilter((token: Redacted.Redacted<string>) => Redacted.value(token).length > 0);
const vault = Table.make(() => Schema.Struct({ key: Schema.RedactedFromValue(Schema.String).check(nonEmpty).pipe(Schema.brand("ApiKey")) }))("vault");
const labels = Table.make(() => Schema.Struct({ label: Schema.String.check(Schema.isMinLength(1)) }))("labels");
export default DatabaseSchema.make({ vault, labels });
`,
          );
          yield* project.run;
          const secrets = yield* secretsOf(project);
          expect(policyShape(secrets.tables ?? {})).toEqual({
            first: { vault: true },
            second: { vault: true },
          });
          expect(policyShape(secrets.functions ?? {})).toEqual({
            "": {
              "shapes:branded": { args: true },
              "shapes:checked": { args: true },
              "shapes:checkedBranded": { args: true },
              "shapes:either": { returns: true },
              "shapes:list": { returns: true },
              "shapes:nested": { args: true },
              "shapes:optional": { args: true },
              "shapes:plain": { args: true },
              "shapes:middle": { args: true },
              "shapes:released": { args: true },
            },
          });
          // Each thunk is the real codec, its check kept: a secret decodes to
          // Redacted, and an empty one fails the check.
          const vaultCodec = secrets.tables["first"]?.["vault"];
          assertIs(vaultCodec, Predicate.isNotUndefined);
          const vault = yield* Schema.decodeEffect(vaultCodec())({
            key: "vault-key",
          });
          expect(Redacted.isRedacted(vault.key)).toBe(true);
          const empty = yield* Effect.exit(
            Schema.decodeEffect(vaultCodec())({ key: "" }),
          );
          expect(Exit.isFailure(empty)).toBe(true);
          const nestedCodec = secrets.functions[""]?.["shapes:nested"]?.args;
          assertIs(nestedCodec, Predicate.isNotUndefined);
          const nested = yield* Schema.decodeEffect(nestedCodec())({
            value: { token: "nested-key" },
          });
          expect(Redacted.isRedacted(nested.value.token)).toBe(true);
          const eitherCodec = secrets.functions[""]?.["shapes:either"]?.returns;
          assertIs(eitherCodec, Predicate.isNotUndefined);
          const either =
            yield* Schema.decodeEffect(eitherCodec())("either-key");
          expect(Redacted.isRedacted(either)).toBe(true);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps the secret schemas of mounts whose identifiers collide, a/b and a_b, apart",
      () =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          const fs = yield* FileSystem.FileSystem;
          for (const directory of [
            "components/a/convex",
            "components/b/convex",
            "components/b/confect/_generated",
            "components/ab/convex",
            "components/ab/confect/_generated",
          ])
            yield* fs.makeDirectory(`${project.root}/${directory}`, {
              recursive: true,
            });
          yield* project.write(
            "components/b/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("b");\n',
          );
          yield* project.write(
            "components/a/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nimport b from "../../b/convex/convex.config";\nconst component = defineComponent("a");\ncomponent.use(b);\nexport default component;\n',
          );
          yield* project.write(
            "components/ab/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("ab");\n',
          );
          for (const directory of ["a", "b", "ab"])
            yield* project.write(
              `components/${directory}/convex/schema.ts`,
              emptySchema,
            );
          yield* project.write(
            "components/b/confect/_generated/schema.ts",
            secretSchema("bVault", "bKey"),
          );
          yield* project.write(
            "components/ab/confect/_generated/schema.ts",
            secretSchema("abVault", "abKey"),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              withMount(
                app,
                "a",
                "../components/a/convex/convex.config",
                'Mount.make(Component.make("a", { client }), { name: "a" })',
              ),
              (declared) =>
                withMount(
                  declared,
                  "ab",
                  "../components/ab/convex/convex.config",
                  'Mount.make(Component.make("ab", { client }), { name: "a_b" })',
                ),
            ),
          );
          yield* project.run;
          const secrets = yield* secretsOf(project);
          expect(policyShape(secrets.tables)).toEqual({
            "a/b": { bVault: true },
            a_b: { abVault: true },
          });
          const nested = secrets.tables["a/b"]?.["bVault"];
          assertIs(nested, Predicate.isNotUndefined);
          const decoded = yield* Schema.decodeEffect(nested())({
            bKey: "b-key",
          });
          expect(Redacted.isRedacted(decoded.bKey)).toBe(true);
          const flat = secrets.tables["a_b"]?.["abVault"];
          assertIs(flat, Predicate.isNotUndefined);
          const other = yield* Schema.decodeEffect(flat())({
            abKey: "ab-key",
          });
          expect(Redacted.isRedacted(other.abKey)).toBe(true);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each<{
      readonly kit: string;
      readonly files: Readonly<Record<string, string>>;
      readonly refusal: "missing" | "unknown" | "none";
    }>([
      {
        kit: "an ES module kit without secrets",
        files: { "testing.js": "export function register() {}\n" },
        refusal: "missing",
      },
      {
        kit: "a CommonJS kit",
        files: {
          "package.json":
            '{ "name": "pool-kit", "type": "module", "exports": { "./testing": "./testing.cjs" } }',
          "testing.cjs": "module.exports = { register() {}, secrets: {} };\n",
        },
        refusal: "unknown",
      },
      {
        kit: "an ES module kit that exports secrets",
        files: {
          "testing.js":
            "export function register() {}\nexport const secrets = {};\n",
        },
        refusal: "none",
      },
    ])(
      "checks that a packaged Confect component's kit passes its secret policy: $kit",
      ({ files, refusal }) =>
        Effect.gen(function* () {
          const project = yield* kitProject(files);
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'import { App, Component, Mount } from "@confect/core";',
                'import { App, Component, IdScope, Mount, Spec } from "@confect/core";',
              ),
              String.replace(
                'Component.make("pool", { client })',
                'Component.make("pool", { client, contract: Component.contract(Spec.fromGroups({}), IdScope.component("pool-kit"), []) })',
              ),
            ),
          );
          const exit = yield* Effect.exit(project.run);
          expect(Exit.isFailure(exit)).toBe(refusal !== "none");
          if (refusal === "none") return;
          const error = yield* Effect.flip(project.run);
          const expected = { mount: "pool", kit: "pool-kit/testing" };
          expect(error).toEqual(
            refusal === "missing"
              ? TestKitSecretsMissingError.make(expected)
              : TestKitExportsUnknownError.make(expected),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([{ subject: true }, { subject: false }])(
      "finds a custom kit a nested component's declaration names (subject: $subject)",
      ({ subject }) =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          const fs = yield* FileSystem.FileSystem;
          for (const directory of [
            "components/a/convex",
            "components/a/confect",
            "node_modules/pool-kit",
          ])
            yield* fs.makeDirectory(`${project.root}/${directory}`, {
              recursive: true,
            });
          // The package has no `/testing` or `/test` entry, only the one the
          // declaration names.
          yield* project.write(
            "node_modules/pool-kit/package.json",
            '{ "name": "pool-kit", "type": "module", "exports": { "./convex.config": "./convex.config.js", "./custom": "./custom.js" } }',
          );
          yield* project.write(
            "node_modules/pool-kit/convex.config.js",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("pool");\n',
          );
          yield* project.write(
            "node_modules/pool-kit/custom.js",
            "export function register() {}\n",
          );
          yield* project.write(
            "components/a/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nimport pool from "pool-kit/convex.config";\nconst component = defineComponent("a");\ncomponent.use(pool);\nexport default component;\n',
          );
          yield* project.write("components/a/convex/schema.ts", emptySchema);
          yield* project.write(
            "components/a/confect/app.ts",
            `import { App, Component, Env, Mount } from "@confect/core";
import pool from "pool-kit/convex.config";
const client = (native: unknown) => native;
export default App.make({
  kind: "component",
  env: Env.make("a", {}),
  components: [pool],
  mounts: [Mount.make(Component.make("pool", { client, testing: "pool-kit/custom" }), { name: "pool" })],
});
`,
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withMount(
              app,
              "a",
              "../components/a/convex/convex.config",
              'Mount.make(Component.make("a", { client }), { name: "a" })',
            ),
          );
          if (!subject) {
            // A package that exports nothing is one the app cannot import.
            yield* fs.makeDirectory(
              `${project.root}/node_modules/@confect/test`,
              { recursive: true },
            );
            yield* project.write(
              "node_modules/@confect/test/package.json",
              '{ "name": "@confect/test", "exports": {} }',
            );
          }
          yield* project.run;
          const generated = yield* project.read(
            "confect/_generated/testing.ts",
          );
          expect(generated).toContain(
            'import * as a_poolKit from "pool-kit/custom";',
          );
          expect(generated).toContain('"a/pool": a_poolKit,');
          expect(
            pipe(generated, String.includes("export const TestBackend")),
          ).toBe(subject);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([{ subject: true }, { subject: false }])(
      "generates for components nested four deep, app to a to b to c (subject: $subject)",
      ({ subject }) =>
        Effect.gen(function* () {
          const project = yield* subjectProject;
          const fs = yield* FileSystem.FileSystem;
          for (const directory of [
            "components/a/convex",
            "components/a/confect",
            "components/b/convex",
            "components/b/confect",
            "components/c/convex",
          ])
            yield* fs.makeDirectory(`${project.root}/${directory}`, {
              recursive: true,
            });
          const config = (name: string, child: string | undefined) =>
            child === undefined
              ? `import { defineComponent } from "convex/server";\nexport default defineComponent("${name}");\n`
              : `import { defineComponent } from "convex/server";\nimport ${child} from "../../${child}/convex/convex.config";\nconst component = defineComponent("${name}");\ncomponent.use(${child});\nexport default component;\n`;
          const declaration = (name: string, child: string, env: string) =>
            `import { App, Component, Env, Mount } from "@confect/core";
import * as Schema from "effect/Schema";
import ${child} from "../../${child}/convex/convex.config";
const client = (native: unknown) => native;
export default App.make({
  kind: "component",
  env: Env.make("${name}", {}),
  components: [${child}],
  mounts: [Mount.make(Component.make("${child}", { client, env: { LEVEL: Schema.String } }), { name: "${child}", env: { LEVEL: "${env}" } })],
});
`;
          yield* project.write(
            "components/a/convex/convex.config.ts",
            config("a", "b"),
          );
          yield* project.write(
            "components/b/convex/convex.config.ts",
            config("b", "c"),
          );
          yield* project.write(
            "components/c/convex/convex.config.ts",
            config("c", undefined),
          );
          for (const name of ["a", "b", "c"])
            yield* project.write(
              `components/${name}/convex/schema.ts`,
              emptySchema,
            );
          yield* project.write(
            "components/a/confect/app.ts",
            declaration("a", "b", "two"),
          );
          yield* project.write(
            "components/b/confect/app.ts",
            declaration("b", "c", "three"),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withMount(
              app,
              "a",
              "../components/a/convex/convex.config",
              'Mount.make(Component.make("a", { client }), { name: "a" })',
            ),
          );
          if (!subject) {
            // A package that exports nothing is one the app cannot import.
            yield* fs.makeDirectory(
              `${project.root}/node_modules/@confect/test`,
              { recursive: true },
            );
            yield* project.write(
              "node_modules/@confect/test/package.json",
              '{ "name": "@confect/test", "exports": {} }',
            );
          }
          yield* project.run;
          const generated = yield* project.read(
            "confect/_generated/testing.ts",
          );
          expect(generated).toContain('"a/b/c": a_b_cKit("a/b/c"),');
          const declares = pipe(
            generated,
            String.includes("export const TestBackend"),
          );
          expect(declares).toBe(subject);
          if (!subject) return;
          const backend = yield* testBackendOf(project);
          expect(
            Array.filter(backend.mounts, ({ path }) =>
              pipe(path, String.startsWith("a")),
            ),
          ).toEqual([
            { path: "a", kit: "local", env: {}, required: [] },
            {
              path: "a/b",
              kit: "local",
              env: { LEVEL: { value: "two" } },
              required: ["LEVEL"],
            },
            {
              path: "a/b/c",
              kit: "local",
              env: { LEVEL: { value: "three" } },
              required: ["LEVEL"],
            },
          ]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with a backend declaration",
  (it) => {
    it.effect(
      "notes each prefixed legacy mount once when its routes are absent",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'name: "second"',
                'name: "second", httpPrefix: "/second"',
              ),
            ),
          );
          const messages: string[] = [];
          yield* project.run.pipe(
            Effect.provideService(
              Console.Console,
              Object.assign(Object.create(console), {
                log: (...args: readonly string[]) => messages.push(...args),
              }),
            ),
          );
          const notes = Array.filter(
            messages,
            String.includes("ships no manifest"),
          );
          expect(notes).toHaveLength(2);
          expect(Array.filter(notes, String.includes('"first"'))).toHaveLength(
            1,
          );
          expect(Array.filter(notes, String.includes('"second"'))).toHaveLength(
            1,
          );
          expect(
            Array.every(
              notes,
              String.includes("omitted from the route catalogue"),
            ),
          ).toBe(true);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "changes the manifest digest when the installed CLI release changes",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const fs = yield* FileSystem.FileSystem;
          const CliPackage = Schema.fromJsonString(
            Schema.Struct({ name: Schema.Literal("@confect/cli") }),
          );
          // Codegen reads its own package.json for its release.
          const release = (version: string) =>
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: (file, encoding) =>
                fs
                  .readFileString(file, encoding)
                  .pipe(
                    Effect.map((contents) =>
                      Option.isSome(Schema.decodeOption(CliPackage)(contents))
                        ? `{ "name": "@confect/cli", "version": "${version}" }`
                        : contents,
                    ),
                  ),
            });
          const generatedDigest = (version: string) =>
            project.run.pipe(
              release(version),
              Effect.andThen(project.read("confect/_generated/manifest.ts")),
              Effect.map(digestOf),
            );
          const before = yield* generatedDigest("0.0.0-before");
          const again = yield* generatedDigest("0.0.0-before");
          const after = yield* generatedDigest("0.0.0-after");
          expect(again).toBe(before);
          expect(after).not.toBe(before);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["legacy slots", "child digest"] as const)(
      "changes the host digest when a package changes its %s",
      (kind) =>
        Effect.gen(function* () {
          const source = (changed: boolean) =>
            kind === "legacy slots"
              ? `import { Component } from "@confect/core"; import * as Schema from "effect/Schema"; export default Component.make("pool", { env: { KEY: Schema.${changed ? "optionalKey(Schema.String)" : "String"} }, client: (native) => native });`
              : `import { Component } from "@confect/core"; export default Component.make("pool", { manifest: { format: 1, name: "pool", env: {}, mounts: {}, http: {}, sections: {}, digest: "sha256:${changed ? "child-b" : "child-a"}" }, client: (native) => native });`;
          const project = yield* kitProject({
            "package.json":
              '{ "name": "pool-kit", "type": "module", "exports": { "./client": "./client.js", "./testing": "./testing.js" } }',
            "testing.js": "export function register() {}",
          });
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const packageDirectory = yield* fs.makeTempDirectoryScoped({
            directory: import.meta.dirname + "/fixtures",
            prefix: "digest-kit-",
          });
          const clientPath = path.join(packageDirectory, "client.js");
          yield* fs.writeFileString(clientPath, source(false));
          yield* fs.symlink(
            clientPath,
            path.join(project.root, "node_modules/pool-kit/client.js"),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'import env from "./env";',
                'import env from "./env";\nimport Pool from "pool-kit/client";',
              ),
              String.replace('Component.make("pool", { client })', "Pool"),
            ),
          );
          yield* project.run;
          const beforeText = yield* project.read(
            "confect/_generated/manifest.ts",
          );
          const before = digestOf(beforeText);
          yield* fs.writeFileString(clientPath, source(true));
          yield* project.run;
          const afterText = yield* project.read(
            "confect/_generated/manifest.ts",
          );
          const after = digestOf(afterText);
          expect(after).not.toBe(before);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "writes the Convex config, auth config, HTTP router and manifest from confect/",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const writtenFiles2 = yield* Project.writtenFiles(project.run);
          expect(writtenFiles2).not.toEqual([]);
          const convexConfig = yield* project.read("convex/convex.config.ts");
          expect(convexConfig).toBe(expectedConvexConfig);
          const authConfig = yield* project.read("convex/auth.config.ts");
          expect(authConfig).toBe(expectedAuthConfig);
          const http = yield* project.read("convex/http.ts");
          expect(http).toBe(expectedHttp);
          const manifest = yield* project.read(
            "confect/_generated/manifest.ts",
          );
          expect(manifest).toBe(expectedManifest(digestOf(manifest)));
          const components = yield* project.read(
            "confect/_generated/components.ts",
          );
          expect(components).toContain('"first": import(');
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain('import schema from "./schema.js"');
          expect(testing).toContain('"first": firstKit');
          expect(testing).toContain('"second": firstKit');
          expect(testing).toContain(
            'import firstSchema from "../../components/counter/convex/schema.js";',
          );
          expect(testing).toContain(
            '"notes.ts": () => import("../../convex/notes.js")',
          );
          expect(testing).toContain("() => import(");
          const schema = yield* project.read("confect/_generated/schema.ts");
          expect(schema).not.toContain("testing");
          const writtenFiles3 = yield* Project.writtenFiles(project.run);
          expect(writtenFiles3).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps a root HTTP mount valid in the generated test app",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.remove(path.join(project.root, "confect/http.ts"));
          yield* project.write(
            "components/counter/convex/http.ts",
            "export default {};\n",
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace('httpPrefix: "/first"', 'httpPrefix: "/"'),
            ),
          );
          yield* project.run;
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain('httpPrefix: "/"');
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "registers a mounted package's component through its public test entry",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* declarationProject;
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withMount(
              app,
              "workpool",
              "@convex-dev/workpool/convex.config",
              'Mount.make(Component.make("workpool", { client }), { name: "pool" })',
            ),
          );
          yield* project.run;
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain(
            'import * as poolKit from "@convex-dev/workpool/test";',
          );
          expect(testing).toContain('"pool": poolKit,');
          expect(
            pipe(
              testing,
              String.lastIndexOf("import "),
              Option.getOrElse(() => -1),
            ),
          ).toBeLessThan(
            pipe(
              testing,
              String.indexOf("const firstKit"),
              Option.getOrElse(() => -1),
            ),
          );
          expect(testing).not.toContain(".pnpm");
          expect(testing).not.toMatch(/node_modules[/\\]/);
          const generated = path.join(project.root, "confect/_generated");
          const escaping = Array.filter(
            Array.map(
              [
                ...pipe(
                  testing,
                  String.matchAll(/(?:from |import\()"([^"]+)"/g),
                ),
              ],
              ([, specifier]) => specifier!,
            ),
            (specifier) =>
              pipe(specifier, String.startsWith(".")) &&
              !pipe(
                path.resolve(generated, specifier),
                String.startsWith(project.root + path.sep),
              ),
          );
          expect(escaping).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      { entries: ["testing"], selected: "testing" },
      { entries: ["test"], selected: "test" },
      { entries: ["testing", "test"], selected: "testing" },
    ])(
      "discovers $selected from package entries $entries",
      ({ entries, selected }) =>
        Effect.gen(function* () {
          const project = yield* kitProject({
            "package.json": yield* Schema.encodeEffect(KitManifest)({
              name: "pool-kit",
              type: "module",
              exports: Rec.fromEntries(
                Array.map(entries, (entry) => [`./${entry}`, `./${entry}.js`]),
              ),
            }),
            "testing.js": "export function register() {}\n",
            "test.js": "export function register() {}\n",
          });
          yield* project.run;
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain(
            `import * as poolKit from "pool-kit/${selected}";`,
          );
          expect(testing).not.toContain(
            `from "pool-kit/${selected === "testing" ? "test" : "testing"}"`,
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "discovers a mount test kit at the package testing entry",
      () =>
        Effect.gen(function* () {
          const project = yield* kitProject({
            "testing.js":
              "export function register(t, name) { t.registerComponent(name); }\n",
          });
          yield* project.run;
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain(
            'import * as poolKit from "pool-kit/testing";',
          );
          expect(testing).toContain('"pool": poolKit,');
          expect(testing).not.toContain("@convex-dev/workpool/test");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each<{
      readonly shape: string;
      readonly files: Readonly<Record<string, string>>;
    }>([
      {
        shape: "a TypeScript barrel re-exporting another module",
        files: {
          "package.json":
            '{ "name": "pool-kit", "type": "module", "exports": { "./testing": "./testing.ts", "./impl": "./impl.js" } }\n',
          "testing.ts": 'export * from "pool-kit/impl";\n',
          "impl.js": "export function register(t, name) {}\n",
        },
      },
      {
        shape: "a CommonJS module setting exports.register",
        files: {
          "package.json":
            '{ "name": "pool-kit", "exports": { "./testing": "./testing.js" } }\n',
          "testing.js": "exports.register = function () {};\n",
        },
      },
      {
        shape: "a CommonJS module assigning module.exports",
        files: {
          "package.json":
            '{ "name": "pool-kit", "exports": { "./testing": "./testing.js" } }\n',
          "testing.js":
            "function register() {}\nmodule.exports = { register };\n",
        },
      },
    ])(
      "registers a mount through a test kit that is $shape",
      ({ files }) =>
        Effect.gen(function* () {
          const project = yield* kitProject(files);
          yield* project.run;
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain(
            'import * as poolKit from "pool-kit/testing";',
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each<{
      readonly testing: string | undefined;
      readonly kit: string;
      readonly registered: ReadonlyArray<string>;
    }>([
      { testing: undefined, kit: "pool-kit/test", registered: ["pool"] },
      {
        testing: "pool-frame/testing",
        kit: "pool-frame/testing",
        registered: ["pool", "pool/batchWorker"],
      },
    ])(
      "registers a mount through $kit when its descriptor names $testing",
      ({ testing, kit, registered }) =>
        Effect.gen(function* () {
          const project = yield* wrongKitProject(testing);
          yield* project.run;
          const generated = yield* project.read(
            "confect/_generated/testing.ts",
          );
          expect(generated).toContain(`import * as poolKit from "${kit}";`);
          const { module } = yield* bundleTesting(project);
          const state = globalThis as { registered?: Array<string> };
          state.registered = [];
          const databaseSchema = DatabaseSchema.make({});
          yield* Effect.gen(function* () {
            const services4 = yield* Layer.build(
              TestConfect.layer({
                schema: databaseSchema,
                convexSchema: defineSchema({}),
                modules: { "_generated/server.ts": () => Promise.resolve({}) },
                components: { pool: module.default.components.pool },
                httpMounts: [],
              }),
            );
            return yield* TestConfect.TestConfect<typeof databaseSchema>().pipe(
              Effect.provideContext(services4),
            );
          }).pipe(Effect.scoped);
          expect(state.registered).toEqual(registered);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      {
        testing: "pool-frame/missing",
        problem: ", which does not resolve from convex/convex.config.ts.",
      },
      {
        testing: "pool-frame/plain",
        problem: ", which does not export `register(t, name)`.",
      },
      {
        testing: "./testing.js",
        problem:
          '; name it by a package specifier, such as "<package>/testing".',
      },
    ])(
      "refuses a descriptor's test kit $testing",
      ({ testing, problem }) =>
        Effect.gen(function* () {
          const project = yield* wrongKitProject(testing);
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            InvalidDeclarationError.make({
              declarationPath: "confect/app.ts",
              reason: `the mount "pool" names the test kit ${quote(testing)} in its component descriptor${problem}`,
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps nested HTTP mounts for local components",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* kitProject({
            "testing.js":
              "export function register(t, name) { t.registerComponent(name); }\n",
          });
          for (const component of ["child", "parent"]) {
            yield* fs.makeDirectory(
              path.join(project.root, "components", component, "convex"),
              { recursive: true },
            );
          }
          yield* project.write(
            "components/child/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("child");\n',
          );
          yield* project.write(
            "components/child/convex/http.ts",
            "export default {};\n",
          );
          yield* project.write(
            "components/parent/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nimport child from "../../child/convex/convex.config.js";\nconst parent = defineComponent("parent");\nparent.use(child, { name: "b", httpPrefix: "/b" });\nexport default parent;\n',
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'import env from "./env";',
                'import env from "./env";\nimport parent from "../components/parent/convex/convex.config.js";',
              ),
              String.replace("[workpool, ", "[parent, "),
              String.replace(
                'Component.make("pool", { client }), { name: "pool" }',
                'Component.make("parent", { client, testing: "pool-kit/testing" }), { name: "pool", httpPrefix: "/pool" }',
              ),
            ),
          );
          yield* project.run;
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(/httpMounts: (\[[^\]]*\])/.exec(testing)?.[1]).toBe(
            '[{ componentPath: "pool/b", httpPrefix: "/pool/b" }]',
          );
          expect(testing).toContain('"pool": poolKit("pool"),');
          expect(testing).toContain('"pool/b": pool_bKit("pool/b"),');
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "sanitizes nested mount names and suffixes colliding kits",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          for (const component of ["child", "parent"]) {
            yield* fs.makeDirectory(
              path.join(project.root, "components", component, "convex"),
              { recursive: true },
            );
          }
          yield* project.write(
            "components/child/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("child");\n',
          );
          yield* project.write(
            "components/parent/convex/convex.config.ts",
            'import { defineComponent } from "convex/server";\nimport child from "../../child/convex/convex.config.js";\nconst parent = defineComponent("parent");\nparent.use(child, { name: "b" });\nexport default parent;\n',
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              withMount(
                app,
                "parent",
                "../components/parent/convex/convex.config.js",
                'Mount.make(Component.make("parent", { client }), { name: "a" })',
              ),
              String.replace('name: "first"', 'name: "a_b"'),
            ),
          );
          yield* project.run;
          const testing = yield* project.read("confect/_generated/testing.ts");
          expect(testing).toContain('"a/b": a_bKit("a/b"),');
          expect(testing).toContain('"a_b": a_bKit2("a_b"),');
          expect(testing).toContain('"second": a_bKit2("second"),');
          expect(testing).toContain(
            'import a_bSchema from "../../components/child/convex/schema.js";',
          );
          expect(testing).toContain(
            'import a_bSchema2 from "../../components/counter/convex/schema.js";',
          );
          expect(
            pipe(
              testing,
              String.lastIndexOf("import "),
              Option.getOrElse(() => -1),
            ),
          ).toBeLessThan(
            pipe(
              testing,
              String.indexOf("const aKit"),
              Option.getOrElse(() => -1),
            ),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rejects a mounted package's component without a test entry",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* declarationProject;
          yield* fs.makeDirectory(
            path.join(project.root, "node_modules/no-test-kit"),
            { recursive: true },
          );
          yield* project.write(
            "node_modules/no-test-kit/package.json",
            '{ "name": "no-test-kit", "type": "module", "exports": { "./convex.config": "./convex.config.js" } }\n',
          );
          yield* project.write(
            "node_modules/no-test-kit/convex.config.js",
            'import { defineComponent } from "convex/server";\nexport default defineComponent("noTestKit");\n',
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withMount(
              app,
              "kit",
              "no-test-kit/convex.config",
              'Mount.make(Component.make("noTestKit", { client }), { name: "kit" })',
            ),
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            MissingTestKitError.make({
              configPath: "../../convex/convex.config.ts",
              mount: "kit",
              component: "no-test-kit",
              entries: ["no-test-kit/testing", "no-test-kit/test"],
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "changes the manifest digest when a declaration input changes",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          yield* project.run;
          const manifest = yield* project.read(
            "confect/_generated/manifest.ts",
          );
          const before = digestOf(manifest);
          yield* project.write(
            "confect/env.ts",
            `${yield* project.read("confect/env.ts")}// edited\n`,
          );
          yield* project.run;
          const manifest2 = yield* project.read(
            "confect/_generated/manifest.ts",
          );
          const after = digestOf(manifest2);
          expect(after).not.toBe(before);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rejects duplicate routes in a component's own HTTP declaration",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* declarationProject;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(path.join(project.root, "confect/auth.ts"));
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(app, String.replace("  env,", '  kind: "component",\n  env,')),
          );
          yield* project.write(
            "confect/http.ts",
            pipe(
              project.http("/items/:id"),
              String.replace(
                'HttpApiEndpoint.get("status", "/items/:id", { success: Schema.String })',
                'HttpApiEndpoint.get("status", "/items/:id", { params: Schema.Struct({ id: Schema.String }), success: Schema.String }), HttpApiEndpoint.get("other", "/items/:key", { params: Schema.Struct({ key: Schema.String }), success: Schema.String })',
              ),
              String.replace(
                'h.handle("status", () => Effect.succeed("ok"))',
                'h.handle("status", () => Effect.succeed("ok")).handle("other", () => Effect.succeed("ok"))',
              ),
            ),
          );
          const run = codegenHandler.pipe(
            Effect.provideService(ProjectRoot, {
              get: Effect.succeed(project.root),
            }),
            Effect.provideService(ConfectDirectory, {
              get: Effect.succeed(path.join(project.root, "confect")),
            }),
            Effect.provideService(ConvexDirectory, {
              get: Effect.succeed(path.join(project.root, "convex")),
              target: { kind: "component", scope: IdScope.component("host") },
            }),
          );
          const error = yield* Effect.flip(run);
          expect(error).toEqual(
            InvalidDeclarationError.make({
              declarationPath: "confect/http.ts",
              reason: "GET /items/:key is declared twice (app and app).",
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rejects an app route under a mount's HTTP prefix",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          yield* project.write(
            "confect/http.ts",
            project.http("/first/status"),
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            InvalidDeclarationError.make({
              declarationPath: "confect/http.ts",
              reason:
                'The app route GET /first/status is under the HTTP prefix /first of the mount "first". Convex would let it shadow the component\'s routes; move it or change the prefix.',
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rejects overlapping mount prefixes without a confect/http.ts",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* declarationProject;
          yield* fs.remove(path.join(project.root, "confect/http.ts"));
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                '{ name: "second" }',
                '{ name: "second", httpPrefix: "/first/nested" }',
              ),
            ),
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            InvalidDeclarationError.make({
              declarationPath: "confect/app.ts",
              reason:
                'The mounts "first" (/first) and "second" (/first/nested) have overlapping HTTP prefixes.',
            }),
          );
          const found = yield* project.exists("confect/_generated/manifest.ts");
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["CONVEX_SITE_URL", "CONVEX_CLOUD_URL"])(
      "refuses the untyped env slot %s before declaration codegen writes a file",
      (key) =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            "confect/app.ts",
            `import { App, Env } from "@confect/core";
const entry = Env.make("host", { CUSTOM_URL: Env.string() }).CUSTOM_URL;
export default App.make({ env: {
  "~@confect/core/Env": { name: "host", entries: [["${key}", entry]] },
} });`,
          );
          const written = yield* Project.writtenFiles(
            project.provide(syncDeclaration({})).pipe(
              Effect.flip,
              Effect.tap((error) =>
                Effect.sync(() =>
                  expect(error).toEqual(
                    InvalidDeclarationError.make({
                      declarationPath: "confect/app.ts",
                      reason: `The env slot "${key}" is reserved for a Convex built-in address; read it without declaring a slot.`,
                    }),
                  ),
                ),
              ),
            ),
          );
          expect(written).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses to overwrite a hand-written convex.config.ts",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const handWritten = `import { defineApp } from "convex/server";\nexport default defineApp();\n`;
          yield* project.write("convex/convex.config.ts", handWritten);
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            HandWrittenConvexFileError.make({
              convexPath: "convex/convex.config.ts",
              declarationPath: "confect/app.ts",
            }),
          );
          const convexConfig = yield* project.read("convex/convex.config.ts");
          expect(convexConfig).toBe(handWritten);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses to overwrite a hand-written auth.config.ts",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const handWritten = "export default { providers: [] };\n";
          yield* project.write("convex/auth.config.ts", handWritten);
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            HandWrittenConvexFileError.make({
              convexPath: "convex/auth.config.ts",
              declarationPath: "confect/auth.ts",
            }),
          );
          const authConfig = yield* project.read("convex/auth.config.ts");
          expect(authConfig).toBe(handWritten);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "reports an app.ts mistake against app.ts when auth.ts exists",
      () =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(app, String.replace('name: "first"', 'name: "first-mount"')),
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toEqual(
            InvalidDeclarationError.make({
              declarationPath: "confect/app.ts",
              reason:
                '"first-mount" is not a valid mount name; use letters, digits and underscores, starting with a letter or underscore.',
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["", ".js"])(
      "replaces the auth.config.ts re-export an earlier codegen wrote with extension %s",
      (extension) =>
        Effect.gen(function* () {
          const project = yield* declarationProject;
          yield* project.write(
            "convex/auth.config.ts",
            `import auth from "../confect/auth${extension}";\n\nexport default auth;\n`,
          );
          yield* project.run;
          const authConfig = yield* project.read("convex/auth.config.ts");
          expect(authConfig).toBe(expectedAuthConfig);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "removes the generated HTTP router when confect/http.ts is deleted",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* declarationProject;
          yield* project.run;
          yield* fs.remove(path.join(project.root, "confect/http.ts"));
          yield* project.run;
          const found = yield* project.exists("convex/http.ts");
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "removes the manifest when the backend opts out",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* declarationProject;
          yield* project.run;
          for (const file of ["app.ts", "auth.ts", "http.ts"]) {
            yield* fs.remove(path.join(project.root, "confect", file));
          }
          yield* project.run;
          const found = yield* project.exists("confect/_generated/manifest.ts");
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "removes the manifest when the declaration stops producing one",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* declarationProject;
          yield* project.run;
          yield* fs.remove(path.join(project.root, "confect/auth.ts"));
          yield* fs.remove(path.join(project.root, "confect/http.ts"));
          yield* project.write(
            "confect/app.ts",
            'export default { env: "not an app" };\n',
          );
          expect((yield* Effect.flip(project.run))._tag).toBe(
            "InvalidDeclarationError",
          );
          const found = yield* project.exists("confect/_generated/manifest.ts");
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);

/**
 * The declaration project whose `App.make` declares an `observe` section that
 * generates `observe.ts` from every `*\/log.ts` by `render`, then `sections`.
 */
const sectionProject = (render: string, sections = "") =>
  Effect.gen(function* () {
    const project = yield* declarationProject;
    const declare = (generate: string) =>
      project.write(
        "confect/sections.ts",
        `const observe = { owner: "test/observe", format: 1, describe: () => null${generate} };
export const manifestSections = [{ key: "observe", section: observe }${sections}];`,
      );
    yield* declare(
      `, generate: { file: "observe.ts", match: (path) => path.endsWith("/log.ts"), render: ${render} }`,
    );
    const app = yield* project.read("confect/app.ts");
    yield* project.write("confect/app.ts", declaring(app));
    const fs = yield* FileSystem.FileSystem;
    for (const directory of ["billing", "fees"])
      yield* fs.makeDirectory(`${project.root}/confect/${directory}`);
    yield* project.write(
      "confect/billing/log.ts",
      'export const billingLog = { module: "billing" };\n',
    );
    yield* project.write("confect/billing/fees.ts", "export const fee = 1;\n");
    return { ...project, withoutGenerate: declare("") };
  });

const refusing =
  '({ modules }) => modules[0].exports.door.refuse ? ["first refusal", "second refusal"] : []';

/**
 * The section project with a second section, `doors`, that writes `doors.ts`
 * and verifies `door.ts` by `check`. `door.ts` imports the generated `doors.ts`
 * and the declaration, and `door` sets whether it asks to be refused.
 */
const verifyProject = (check: string) =>
  Effect.gen(function* () {
    const project = yield* sectionProject(
      '() => ({ contents: "export {};\\n", errors: [] })',
      `, { key: "doors", section: { owner: "test/doors", format: 1, describe: () => null, generate: { file: "doors.ts", match: () => false, render: () => ({ contents: "export default 'rendered';\\n", errors: [] }), verify: { match: (path) => path === "door.ts", check: ${check} } } } }`,
    );
    const door = (refuse: boolean) =>
      project.write(
        "confect/door.ts",
        `import rendered from "./_generated/doors";
import app from "./app";
export const door = { rendered, mounts: app.mounts.length, refuse: ${refuse} };
`,
      );
    yield* door(false);
    return { ...project, door };
  });

/**
 * The declaration project with a second group, `tasks`, and two sections that
 * write `observe.ts` and `edge.ts`. `edge` also wraps crons, so its file is one
 * every entry that imports a section file may import. `declare` sets the
 * options `edge`'s `generate` carries.
 */
const edgeProject = Effect.gen(function* () {
  const path = yield* Path.Path;
  const project = yield* declarationProject;
  const app = yield* project.read("confect/app.ts");
  yield* project.write("confect/app.ts", declaring(app));
  yield* project.write(
    "confect/crons.ts",
    'import { CronJobs } from "@confect/server";\nexport default CronJobs.make();\n',
  );
  yield* project.write("confect/tasks.spec.ts", Project.spec);
  yield* project.write(
    "confect/tasks.impl.ts",
    pipe(
      Project.impl,
      String.replace('from "./notes.spec"', 'from "./tasks.spec"'),
    ),
  );
  const declare = (options: string) =>
    project.write(
      "confect/sections.ts",
      `const section = (file, options) => ({ owner: "test/" + file, format: 1, describe: () => null, generate: { file: file + ".ts", match: () => false, render: () => ({ contents: "export const crons = (jobs) => jobs;\\n", errors: [] }), ...options } });
export const manifestSections = [{ key: "observe", section: section("observe", {}) }, { key: "edge", section: section("edge", ${options}) }];`,
    );
  const registrations = Effect.map(project.generatedFiles, (files) =>
    Rec.filter(
      Rec.mapKeys(files, (file) => toPosixPath(path, file)),
      (_, file) =>
        pipe(
          file,
          String.startsWith("confect/_generated/registeredFunctions/"),
        ),
    ),
  );
  const update = (snapshot: GenerationSnapshot.GenerationSnapshot) =>
    project.provide(
      updateDeclarations(
        snapshot,
        [
          {
            _tag: "Spec",
            relativePath: SpecModulePath.make("notes.spec.ts"),
          },
        ],
        [],
      ),
    );
  return { ...project, declare, registrations, update };
});

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with a section file left out of registered functions",
  (it) => {
    it.effect(
      "imports no registration file of the file's section, and keeps it in the router and the crons entry, in full and incremental runs",
      () =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(
            "{ importedByFunctions: false, wrapsCrons: true }",
          );
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const registrations = yield* project.registrations;
          expect(Rec.keys(registrations).sort()).toEqual([
            "confect/_generated/registeredFunctions/notes.ts",
            "confect/_generated/registeredFunctions/tasks.ts",
          ]);
          for (const contents of Rec.values(registrations)) {
            expect(contents).toContain('import "../observe.js";');
            expect(contents).not.toContain("edge");
          }
          const written = yield* project.exists("confect/_generated/edge.ts");
          expect(written).toBe(true);
          const http = yield* project.read("convex/http.ts");
          expect(http).toContain("../confect/_generated/observe.js");
          expect(http).toContain("../confect/_generated/edge.js");
          const crons = yield* project.read("convex/crons.ts");
          expect(crons).toContain("../confect/_generated/edge.js");
          const notesSpec = yield* project.read("confect/notes.spec.ts");
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              notesSpec,
              String.replace(
                'name: "list"',
                'name: "list", description: "edited"',
              ),
            ),
          );
          yield* project.update(snapshot);
          const incremental = yield* project.generatedFiles;
          yield* project.run;
          const full = yield* project.generatedFiles;
          expect(full).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "imports every section file by default, and writes no section import once no section is declared",
      () =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare("{}");
          yield* project.run;
          const registrations = yield* project.registrations;
          for (const contents of Rec.values(registrations)) {
            expect(contents).toContain('import "../edge.js";');
            expect(contents).toContain('import "../observe.js";');
          }
          yield* project.write(
            "confect/sections.ts",
            "export const manifestSections = [];\n",
          );
          yield* project.run;
          const bare = yield* project.registrations;
          for (const contents of Rec.values(bare))
            expect(contents).not.toMatch(/^import "\.\.\/\w+\.js";/m);
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "rewrites every registration file on an incremental run when a section starts or stops leaving its file out, as a full run would",
      () =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare("{}");
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const initial = yield* project.registrations;
          for (const contents of Rec.values(initial))
            expect(contents).toContain('import "../edge.js";');
          for (const [options, imported] of [
            ["{ importedByFunctions: false }", false],
            ["{}", true],
            ["{ importedByFunctions: false }", false],
          ] as const) {
            yield* project.declare(options);
            yield* project.update(snapshot);
            const incremental = yield* project.generatedFiles;
            const registrations = yield* project.registrations;
            for (const contents of Rec.values(registrations))
              expect(
                pipe(contents, String.includes('import "../edge.js";')),
              ).toBe(imported);
            yield* project.run;
            const full = yield* project.generatedFiles;
            expect(full).toEqual(incremental);
          }
        }).pipe(Effect.scoped),
      { timeout: 90000 },
    );
  },
);

/**
 * The options of {@link edgeProject}'s `edge` section when it gives a file to
 * each of `groups`, rendered by `module`, which by default records the path it
 * imports `confect/tasks.spec.ts` by. The keys are computed, so `__proto__`
 * names a group rather than the object's prototype.
 */
const perGroup = (
  groups: ReadonlyArray<string>,
  module = `({ importPath }) => "export const spec = " + JSON.stringify(importPath("tasks.spec.ts")) + ";\\n"`,
  options = "",
) =>
  `{ ${options}render: () => ({ contents: "export {};\\n", errors: [], groups: { ${pipe(
    groups,
    Array.map((group) => `[${quote(group)}]: ${module}`),
    Array.join(", "),
  )} } }) }`;

/**
 * Add to `project` the group `name`, such as `team/notes`, with the spec `spec`
 * and an impl of its functions, or of none when `spec` declares none, or
 * `impl`.
 */
const addGroup = (
  project: Effect.Success<typeof edgeProject>,
  name: string,
  spec = Project.spec,
  impl = spec === Project.spec ? Project.impl : Project.emptyImpl,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const segments = String.split(name, "/");
    const up = Array.join(
      Array.map(segments.slice(1), () => "../"),
      "",
    );
    const nested = (text: string) =>
      pipe(text, String.replaceAll('"./_generated/', `"./${up}_generated/`));
    yield* fs.makeDirectory(
      path.join(project.root, "confect", ...segments.slice(0, -1)),
      { recursive: true },
    );
    yield* project.write(`confect/${name}.spec.ts`, nested(spec));
    yield* project.write(
      `confect/${name}.impl.ts`,
      nested(
        pipe(
          impl,
          String.replace(
            'from "./notes.spec"',
            `from "./${segments.at(-1)}.spec"`,
          ),
        ),
      ),
    );
  });

/**
 * A spec of one HTTP route, `ping`, and its impl, which Convex registers no
 * function from.
 */
const routeOnly = [
  `import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Schema from "effect/Schema";
export default GroupSpec.make().addFunction(FunctionSpec.httpAction({ name: "ping", method: "GET", path: "/ping", returns: () => Schema.String }));
`,
  `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import databaseSchema from "./_generated/schema";
import notes from "./notes.spec";
export default GroupImpl.make(databaseSchema, notes).pipe(Layer.provide(FunctionImpl.make(databaseSchema, notes, "ping", () => Effect.succeed("pong"))), GroupImpl.finalize);
`,
] as const;

/**
 * The section header a module codegen writes for `edge` starts with.
 */
const edgeHeader =
  '// Generated by `confect codegen` from the manifest section "edge". Do not edit.\n';

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with a section that gives files per group",
  (it) => {
    it.effect(
      "writes each group's file and imports it from that group's registration file alone, after the section files, in full and incremental runs",
      () =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(perGroup(["notes"]));
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const registrations = yield* project.registrations;
          const notes =
            registrations["confect/_generated/registeredFunctions/notes.ts"];
          expect(
            pipe(
              notes,
              String.split("\n"),
              Array.filter((line) => pipe(line, String.startsWith('import "'))),
            ),
          ).toEqual([
            'import "../edge.js";',
            'import "../observe.js";',
            'import "../sections/edge/notes.js";',
          ]);
          expect(
            registrations["confect/_generated/registeredFunctions/tasks.ts"],
          ).not.toContain("sections/");
          const file = yield* project.read(
            "confect/_generated/sections/edge/notes.ts",
          );
          expect(file).toBe(
            `${edgeHeader}// Sources: []\nexport const spec = "../../../tasks.spec.js";\n`,
          );
          const record = yield* project.read(
            "confect/_generated/sectionFiles.json",
          );
          expect(record).toBe(
            stringify({
              "sections/edge/notes.ts": `sha256:${createHash("sha256").update(file).digest("hex")}`,
            }),
          );
          yield* project.declare(perGroup(["tasks"]));
          yield* project.update(snapshot);
          const incremental = yield* project.generatedFiles;
          const moved = yield* project.registrations;
          expect(
            moved["confect/_generated/registeredFunctions/notes.ts"],
          ).not.toContain("sections/");
          expect(
            moved["confect/_generated/registeredFunctions/tasks.ts"],
          ).toContain('import "../sections/edge/tasks.js";');
          const stale = yield* project.exists(
            "confect/_generated/sections/edge/notes.ts",
          );
          expect(stale).toBe(false);
          yield* project.run;
          const full = yield* project.generatedFiles;
          expect(full).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "imports a group's file but not the section's own when the section sets importedByFunctions: false",
      () =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(
            perGroup(["notes"], undefined, "importedByFunctions: false, "),
          );
          yield* project.run;
          const registrations = yield* project.registrations;
          const notes =
            registrations["confect/_generated/registeredFunctions/notes.ts"];
          expect(notes).toContain('import "../sections/edge/notes.js";');
          expect(notes).not.toContain('import "../edge.js";');
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect.each([
      ["no longer returns", perGroup([]), false],
      ["still returns", perGroup(["tasks"]), true],
    ] as const)(
      "rewrites a group's registration file as a full run does on an incremental run after its module was deleted by hand, when the section %s it",
      ([, options, imported]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* edgeProject;
          yield* project.declare(perGroup(["tasks"]));
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* fs.remove(
            path.join(
              project.root,
              "confect/_generated/sections/edge/tasks.ts",
            ),
          );
          // When the section still returns the module, the registration file
          // starts without its import, so only a rewrite restores it.
          if (imported) {
            const registration =
              "confect/_generated/registeredFunctions/tasks.ts";
            const contents = yield* project.read(registration);
            const stripped = pipe(
              contents,
              String.replace('import "../sections/edge/tasks.js";\n', ""),
            );
            expect(stripped).not.toBe(contents);
            yield* project.write(registration, stripped);
          }
          yield* project.declare(options);
          yield* project.update(snapshot);
          const incremental = yield* project.generatedFiles;
          const registrations = yield* project.registrations;
          expect(
            pipe(
              registrations["confect/_generated/registeredFunctions/tasks.ts"],
              String.includes('import "../sections/edge/tasks.js";'),
            ),
          ).toBe(imported);
          const module = yield* project.exists(
            "confect/_generated/sections/edge/tasks.ts",
          );
          expect(module).toBe(imported);
          yield* project.run;
          const full = yield* project.generatedFiles;
          expect(full).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect.each([
      [
        "after sectionFiles.json was deleted",
        Effect.fnUntraced(function* (
          project: Effect.Success<typeof edgeProject>,
        ) {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.remove(
            path.join(project.root, "confect/_generated/sectionFiles.json"),
          );
        }),
      ],
      [
        "after the module and its record entry were deleted",
        Effect.fnUntraced(function* (
          project: Effect.Success<typeof edgeProject>,
        ) {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.remove(
            path.join(
              project.root,
              "confect/_generated/sections/edge/tasks.ts",
            ),
          );
          const record = yield* project.read(
            "confect/_generated/sectionFiles.json",
          );
          const owned = yield* Schema.decodeEffect(
            Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
          )(record);
          yield* project.write(
            "confect/_generated/sectionFiles.json",
            stringify(Rec.remove(owned, "sections/edge/tasks.ts")),
          );
        }),
      ],
    ] as const)(
      "drops an unedited group's import on an incremental run once the section stops returning its module, %s",
      ([, before]) =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(perGroup(["notes", "tasks"]));
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* before(project);
          yield* project.declare(perGroup(["notes"]));
          yield* project.update(snapshot);
          const incremental = yield* project.generatedFiles;
          const registrations = yield* project.registrations;
          expect(
            registrations["confect/_generated/registeredFunctions/tasks.ts"],
          ).not.toContain("sections/");
          expect(
            pipe(
              registrations["confect/_generated/registeredFunctions/notes.ts"],
              String.split("\n"),
            ),
          ).toContain('import "../sections/edge/notes.js";');
          yield* project.run;
          const full = yield* project.generatedFiles;
          expect(full).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect.each([
      [
        "deleted",
        Effect.fnUntraced(function* (
          project: Effect.Success<typeof edgeProject>,
        ) {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.remove(
            path.join(
              project.root,
              "confect/_generated/registeredFunctions/tasks.ts",
            ),
          );
        }),
      ],
      [
        "importing the module with single quotes",
        Effect.fnUntraced(function* (
          project: Effect.Success<typeof edgeProject>,
        ) {
          const registration =
            "confect/_generated/registeredFunctions/tasks.ts";
          const contents = yield* project.read(registration);
          const quoted = pipe(
            contents,
            String.replace(
              'import "../sections/edge/tasks.js";',
              "import '../sections/edge/tasks.js';",
            ),
          );
          expect(quoted).not.toBe(contents);
          yield* project.write(registration, quoted);
        }),
      ],
    ] as const)(
      "writes an unedited group's registration file on an incremental run that withdraws its module as a full run does, with the file %s",
      ([, before]) =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(perGroup(["tasks"]));
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* before(project);
          yield* project.declare(perGroup([]));
          yield* project.update(snapshot);
          const incremental = yield* project.generatedFiles;
          const registrations = yield* project.registrations;
          expect(
            registrations["confect/_generated/registeredFunctions/tasks.ts"],
          ).not.toContain("sections/");
          yield* project.run;
          const full = yield* project.generatedFiles;
          expect(full).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    /**
     * Run `effect` with each write or removal `stop` matches dying, as a run
     * killed just before it would stop there. `stop` gets the path relative to
     * `root`, with `/`, and what a write would write.
     */
    const stopping = <A, E, R>(
      root: string,
      effect: Effect.Effect<A, E, R>,
      stop: (
        method: "write" | "remove",
        file: string,
        contents: string,
      ) => boolean,
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const relative = (file: string) =>
          toPosixPath(path, path.relative(root, file));
        return yield* effect.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, contents, options) =>
              stop("write", relative(file), contents)
                ? Effect.die(`stopped before writing ${file}`)
                : fs.writeFileString(file, contents, options),
            remove: (file, options) =>
              stop("remove", relative(file), "")
                ? Effect.die(`stopped before removing ${file}`)
                : fs.remove(file, options),
          }),
        );
      });

    const tasksModule = "confect/_generated/sections/edge/tasks.ts";

    /**
     * Where a run that writes or withdraws the `tasks` module is cut short: the
     * declaration before it, the one the interrupted run has, the one that
     * returns the module and the one that withdraws it, and the write or
     * removal it stops before.
     */
    const interruptions = [
      [
        "before writing a new module",
        "{}",
        perGroup(["tasks"]),
        (method: "write" | "remove", file: string) =>
          method === "write" && file === tasksModule,
      ],
      [
        "between writing a new module and recording it",
        "{}",
        perGroup(["tasks"]),
        (method: "write" | "remove", file: string, contents: string) =>
          method === "write" &&
          file === "confect/_generated/.sectionFiles.json.tmp" &&
          pipe(contents, String.includes("sections/edge/tasks.ts")),
      ],
      [
        "between dropping a module from the record and deleting it",
        perGroup(["tasks"]),
        perGroup([]),
        (method: "write" | "remove", file: string) =>
          method === "remove" && file === tasksModule,
      ],
    ] as const;

    it.effect.each(interruptions)(
      "neither overwrites nor deletes a file written by hand at a group module's path after a run cut short %s",
      ([, before, interrupted, stop]) =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(before);
          yield* project.run;
          yield* project.declare(interrupted);
          const exit = yield* Effect.exit(
            stopping(project.root, project.run, stop),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          const record = yield* project.exists(
            "confect/_generated/sectionFiles.json",
          );
          if (record) {
            const listed = yield* project.read(
              "confect/_generated/sectionFiles.json",
            );
            expect(listed).not.toContain("sections/edge/tasks.ts");
          }
          const mine = "export const mine = true;\n";
          yield* project.write(tasksModule, mine);
          yield* project.declare(perGroup(["tasks"]));
          const refused = yield* Effect.flip(project.run);
          expect(refused).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "edge",
            reason: `gives the group "tasks" ${tasksModule}, but codegen did not write what is at ${tasksModule}; move or delete it.`,
          });
          const afterRefusal = yield* project.read(tasksModule);
          expect(afterRefusal).toBe(mine);
          yield* project.declare(perGroup([]));
          yield* project.run;
          const afterWithdrawal = yield* project.read(tasksModule);
          expect(afterWithdrawal).toBe(mine);
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect.each(interruptions)(
      "succeeds on a plain retry of a run cut short %s",
      ([, before, interrupted, stop]) =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(before);
          yield* project.run;
          yield* project.declare(interrupted);
          const exit = yield* Effect.exit(
            stopping(project.root, project.run, stop),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          yield* project.run;
          const tasks = yield* project.read(
            "confect/_generated/registeredFunctions/tasks.ts",
          );
          const returned = interrupted !== perGroup([]);
          expect(
            pipe(tasks, String.includes('import "../sections/edge/tasks.js";')),
          ).toBe(returned);
          // A module dropped from the record before its deletion stays on
          // disk, and a run that returns it again with the same bytes records
          // it.
          yield* project.declare(perGroup(["tasks"]));
          yield* project.run;
          const module = yield* project.read(tasksModule);
          const record = yield* project.read(
            "confect/_generated/sectionFiles.json",
          );
          expect(record).toBe(
            stringify({
              "sections/edge/tasks.ts": `sha256:${createHash("sha256").update(module).digest("hex")}`,
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "removes each module and the directories it leaves empty once the section gives no file per group, and then generates what it generated before",
      () =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* addGroup(project, "team/notes");
          yield* project.declare("{}");
          yield* project.run;
          const before = yield* project.generatedFiles;
          yield* project.declare(perGroup(["notes", "tasks", "team/notes"]));
          yield* project.run;
          const nested = yield* project.exists(
            "confect/_generated/sections/edge/team/notes.ts",
          );
          expect(nested).toBe(true);
          yield* project.declare(perGroup([]));
          yield* project.run;
          const left = yield* Effect.all([
            project.exists("confect/_generated/sections"),
            project.exists("confect/_generated/sectionFiles.json"),
          ]);
          expect(left).toEqual([false, false]);
          yield* project.declare("{}");
          yield* project.run;
          const again = yield* project.generatedFiles;
          expect(again).toEqual(before);
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "overwrites a recorded module that differs only by a byte order mark with the bytes the record names",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* edgeProject;
          yield* project.declare(perGroup(["notes"]));
          yield* project.run;
          const module = path.join(
            project.root,
            "confect/_generated/sections/edge/notes.ts",
          );
          const generated = yield* fs.readFile(module);
          yield* fs.writeFile(
            module,
            new Uint8Array([0xef, 0xbb, 0xbf, ...generated]),
          );
          yield* project.run;
          const bytes = yield* fs.readFile(module);
          expect(bytes).toEqual(generated);
          const record = yield* project.read(
            "confect/_generated/sectionFiles.json",
          );
          expect(record).toBe(
            stringify({
              "sections/edge/notes.ts": `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
            }),
          );
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "keeps a module edited by hand once the section stops returning it, and stops tracking it",
      () =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* project.declare(perGroup(["notes"]));
          yield* project.run;
          yield* project.write(
            "confect/_generated/sections/edge/notes.ts",
            "export const edited = true;\n",
          );
          yield* project.declare(perGroup([]));
          yield* project.run;
          const kept = yield* project.read(
            "confect/_generated/sections/edge/notes.ts",
          );
          expect(kept).toBe("export const edited = true;\n");
          const record = yield* project.exists(
            "confect/_generated/sectionFiles.json",
          );
          expect(record).toBe(false);
          yield* project.declare(perGroup(["notes"]));
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "edge",
          });
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "leaves everything in _generated/sections alone when no section gives a file per group",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* edgeProject;
          yield* project.declare("{}");
          yield* project.run;
          const edge = yield* project.read("confect/_generated/edge.ts");
          yield* fs.makeDirectory(
            path.join(project.root, "confect/_generated/sections/legacy.ts"),
            { recursive: true },
          );
          yield* project.write("confect/_generated/sections/old-edge.ts", edge);
          yield* fs.makeDirectory(
            path.join(project.root, "confect/_generated/sections/edge"),
          );
          yield* project.write(
            "confect/_generated/sections/edge/notes.ts",
            edge,
          );
          yield* project.run;
          const kept = yield* project.read(
            "confect/_generated/sections/old-edge.ts",
          );
          expect(kept).toBe(edge);
          const deep = yield* project.read(
            "confect/_generated/sections/edge/notes.ts",
          );
          expect(deep).toBe(edge);
          const record = yield* project.exists(
            "confect/_generated/sectionFiles.json",
          );
          expect(record).toBe(false);
          const legacy = yield* fs.stat(
            path.join(project.root, "confect/_generated/sections/legacy.ts"),
          );
          expect(legacy.type).toBe("Directory");
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect.each([
      [
        "a file it did not write",
        "confect/_generated/sections/edge/notes.ts",
        "file",
        "sections/edge/notes.ts",
      ],
      [
        "a file it did not write, even with a section's header",
        "confect/_generated/sections/edge/notes.ts",
        "header",
        "sections/edge/notes.ts",
      ],
      [
        "a directory",
        "confect/_generated/sections/edge/notes.ts",
        "directory",
        "sections/edge/notes.ts",
      ],
      [
        "a file where its directory goes",
        "confect/_generated/sections/edge",
        "file",
        "sections/edge",
      ],
    ] as const)(
      "refuses to write a group's module over %s, and leaves it",
      ([, at, kind, blocker]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* edgeProject;
          yield* project.declare("{}");
          yield* project.run;
          const target = path.join(project.root, at);
          yield* fs.makeDirectory(
            kind === "directory" ? target : path.dirname(target),
            { recursive: true },
          );
          const contents =
            kind === "header"
              ? `${edgeHeader}export const mine = true;\n`
              : "export const mine = true;\n";
          if (kind !== "directory") yield* project.write(at, contents);
          yield* project.declare(perGroup(["notes"]));
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "edge",
            reason: `gives the group "notes" confect/_generated/sections/edge/notes.ts, but codegen did not write what is at confect/_generated/${blocker}; move or delete it.`,
          });
          if (kind === "directory") {
            const kept = yield* fs.stat(target);
            expect(kept.type).toBe("Directory");
          } else {
            const kept = yield* project.read(at);
            expect(kept).toBe(contents);
          }
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect.each(["toString", "constructor", "__proto__"])(
      "generates a group named %s with and without a file of its own",
      (name) =>
        Effect.gen(function* () {
          const project = yield* edgeProject;
          yield* addGroup(project, name);
          const registration = `confect/_generated/registeredFunctions/${name}.ts`;
          yield* project.declare("{}");
          yield* project.run;
          const plain = yield* project.registrations;
          expect(plain[registration]).toContain('import "../edge.js";');
          expect(plain[registration]).not.toContain("sections/");
          yield* project.declare(perGroup([name]));
          yield* project.run;
          const own = yield* project.registrations;
          expect(own[registration]).toContain(
            `import "../sections/edge/${name}.js";`,
          );
          expect(
            own["confect/_generated/registeredFunctions/notes.ts"],
          ).not.toContain("sections/");
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "keys a group in a directory by each function's group, with / on every platform, while source keeps the platform's separator",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* edgeProject;
          yield* addGroup(project, "team/notes");
          yield* project.declare(
            `{ render: ({ functions }) => ({ contents: "export default " + JSON.stringify(functions.map((fn) => ({ path: fn.path, group: fn.group, keys: Object.keys(fn), enumerable: Object.getOwnPropertyDescriptor(fn, "group")?.enumerable, serialized: Object.keys(JSON.parse(JSON.stringify(fn))) }))) + ";\\n", errors: [], groups: Object.fromEntries(functions.map((fn) => [fn.group, () => "export const source = " + JSON.stringify(fn.source) + ";\\n"])) }) }`,
          );
          yield* project.run;
          const edge = yield* project.read("confect/_generated/edge.ts");
          const seen = yield* Schema.decodeEffect(
            Schema.Struct({
              path: Schema.String,
              group: Schema.String,
              keys: Schema.Array(Schema.String),
              enumerable: Schema.Boolean,
              serialized: Schema.Array(Schema.String),
            }).pipe(Schema.Array, Schema.fromJsonString),
          )(
            pipe(
              edge,
              String.split("\n"),
              Array.findFirst(String.startsWith("export default ")),
              Option.getOrThrow,
              String.slice("export default ".length, -1),
            ),
          );
          const team = Array.filter(seen, (fn) =>
            pipe(fn.path, String.startsWith("team/notes:")),
          );
          expect(team.length).toBeGreaterThan(0);
          for (const fn of seen) {
            expect(fn.keys).not.toContain("group");
            expect(fn.enumerable).toBe(false);
            expect(fn.serialized).not.toContain("group");
          }
          for (const fn of team)
            expect(String.split(fn.group, "/")).toEqual(["team", "notes"]);
          const registrations = yield* project.registrations;
          expect(
            registrations[
              "confect/_generated/registeredFunctions/team/notes.ts"
            ],
          ).toContain('import "../../sections/edge/team/notes.js";');
          const module = yield* project.read(
            "confect/_generated/sections/edge/team/notes.ts",
          );
          expect(module).toContain(
            `export const source = ${quote(path.join("team", "notes.spec.ts"))};`,
          );
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "gives each .ts file a specifier that resolves, nested, in a dot directory, or beside a directory named as its .js specifier",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* edgeProject;
          const sources = [
            ["a.ts", "a"],
            ["nested/d.ts", "d"],
            ["./nested/../e.ts", "e"],
            [".hidden/f.ts", "f"],
            [".g.ts", "g"],
            ["h.ts", "h"],
          ] as const;
          yield* fs.makeDirectory(path.join(project.root, "confect/nested"));
          yield* fs.makeDirectory(path.join(project.root, "confect/.hidden"));
          // A directory named as `h.ts`'s specifier, which esbuild skips.
          yield* fs.makeDirectory(path.join(project.root, "confect/h.js"));
          yield* project.write(
            "confect/h.js/index.js",
            'export const h = "directory";\n',
          );
          for (const [file, name] of sources)
            yield* project.write(
              `confect/${path.normalize(file)}`,
              `export const ${name} = ${quote(name)};\n`,
            );
          yield* project.declare(
            perGroup(
              ["notes"],
              `({ importPath }) => ${pipe(
                sources,
                Array.map(
                  ([file, name]) =>
                    `"export { ${name} } from " + JSON.stringify(importPath(${quote(file)})) + ";\\n"`,
                ),
                Array.join(" + "),
              )}`,
            ),
          );
          yield* project.run;
          const module = path.join(
            project.root,
            "confect/_generated/sections/edge/notes.ts",
          );
          const contents = yield* fs.readFileString(module);
          for (const specifier of [
            '"../../../a.js"',
            '"../../../nested/d.js"',
            '"../../../e.js"',
            '"../../../.hidden/f.js"',
            '"../../../.g.js"',
            '"../../../h.js"',
          ])
            expect(contents).toContain(specifier);
          const bundled = yield* Effect.promise(() =>
            esbuild.build({
              entryPoints: [module],
              bundle: true,
              write: false,
              format: "esm",
              logLevel: "silent",
            }),
          );
          const output = pipe(
            bundled.outputFiles,
            Array.map(({ text }) => text),
            Array.join(""),
          );
          for (const [, name] of sources) expect(output).toContain(quote(name));
          expect(output).not.toContain('"directory"');
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "runs the guide's example: the group's module registers its handler",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const guide = yield* fs.readFileString(
            path.join(
              import.meta.dirname,
              "../../../apps/docs/server/backend-declaration.mdx",
            ),
          );
          const example = pipe(
            guide,
            String.match(
              /### Give each group its own module[\s\S]*?```ts\n([\s\S]*?)```/,
            ),
            Option.getOrThrow,
          )[1];
          const project = yield* edgeProject;
          yield* addGroup(project, "tasks/assignment");
          yield* fs.makeDirectory(path.join(project.root, "confect/inbox"));
          yield* project.write(
            "confect/inbox/registry.ts",
            "export const registered: Array<string> = [];\nexport const register = (handler: () => string) => {\n  registered.push(handler());\n};\n",
          );
          yield* project.write(
            "confect/inbox/notify.ts",
            'export const notify = () => "notified";\n',
          );
          yield* project.declare(
            `{ ${pipe(example, String.trim, String.replace(/,$/, ""))} }`,
          );
          yield* project.run;
          yield* project.write(
            "confect/probe.ts",
            'import "./_generated/sections/edge/tasks/assignment";\nexport { registered } from "./inbox/registry";\n',
          );
          const { module } = yield* Bundler.bundle(
            path.join(project.root, "confect/probe.ts"),
          );
          expect(module.registered).toEqual(["notified"]);
          const registrations = yield* project.registrations;
          expect(
            pipe(
              registrations[
                "confect/_generated/registeredFunctions/tasks/assignment.ts"
              ],
              String.split("\n"),
            ),
          ).toContain('import "../../sections/edge/tasks/assignment.js";');
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    const refusedImport = (to: string, why: string) =>
      [
        `importPath(${quote(to)})`,
        perGroup(["notes"], `({ importPath }) => importPath(${quote(to)})`),
        `importPath(${quote(to)}) for the group "notes" ${why}; pass the path of an existing .ts file relative to confect/, with its extension, such as "tasks.impl.ts".`,
      ] as const;

    it.effect.each([
      [
        "a group that registers no Convex function",
        perGroup(["missing"]),
        'gives a file to the group "missing", which registers no Convex function; name a group by its spec file\'s path in confect/ without .spec.ts, with / between directories, as each function\'s group gives it, such as "notes".',
      ],
      [
        "a group that declares no function",
        perGroup(["empty"]),
        'gives a file to the group "empty", which registers no Convex function; name a group by its spec file\'s path in confect/ without .spec.ts, with / between directories, as each function\'s group gives it, such as "notes".',
      ],
      [
        "a group that holds only routes",
        perGroup(["ping"]),
        'gives a file to the group "ping", which registers no Convex function; name a group by its spec file\'s path in confect/ without .spec.ts, with / between directories, as each function\'s group gives it, such as "notes".',
      ],
      ...Array.flatMap(["edge.json", "edge.md"], (file) =>
        Array.map(
          [
            ["groups", ["notes"]],
            ["empty groups", []],
          ] as const,
          ([label, groups]) =>
            [
              `${label} on ${file}`,
              `{ file: ${quote(file)}, ...${perGroup(groups)} }`,
              `returns groups for confect/_generated/${file}, but registered functions import only a .ts file.`,
            ] as const,
        ),
      ),
      ...Array.map(
        [
          ["null", "null"],
          ["a number", "42"],
          ["an array", "[() => ''] "],
          ["an object holding a string", '{ notes: "export {};" }'],
          ["a Map", "new Map()"],
        ] as const,
        ([label, groups]) =>
          [
            `groups that is ${label}`,
            `{ render: () => ({ contents: "export {};\\n", errors: [], groups: ${groups} }) }`,
            'returns groups that is not a plain object of functions by group path, such as { "tasks/assignment": ({ importPath }) => "..." }.',
          ] as const,
      ),
      refusedImport("tasks.spec", "names no .ts file"),
      refusedImport("notes.json", "names no .ts file"),
      refusedImport("notes", "names no .ts file"),
      refusedImport("widget.tsx", "names no .ts file"),
      refusedImport("report.mts", "names no .ts file"),
      ...Array.map(
        [
          "_generated/observe.ts",
          "_generated/sections/edge/notes.ts",
          "nested/../_generated/observe.ts",
        ],
        (to) =>
          refusedImport(
            to,
            "takes a source file under confect/, not a generated one in confect/_generated",
          ),
      ),
      refusedImport("../shared.ts", "leaves confect/"),
      refusedImport("nested/../../shared.ts", "leaves confect/"),
      refusedImport("missing.ts", "names no file in confect/"),
      refusedImport("folder.ts", "names no file in confect/"),
      refusedImport("/abs/tasks.spec.ts", "takes an absolute path"),
      refusedImport("C:\\abs\\tasks.spec.ts", "takes an absolute path"),
      refusedImport(
        "types.d.ts",
        "names a declaration file, which no module runs",
      ),
      refusedImport(
        "styles.d.css.ts",
        "names a declaration file, which no module runs",
      ),
      refusedImport("tasks.spec.ts/", "names a directory"),
      [
        "importPath of a .ts file beside a .js file its specifier resolves to",
        perGroup(["notes"], `({ importPath }) => importPath("report.ts")`),
        'importPath("report.ts") for the group "notes" names confect/report.ts, but the specifier it gives resolves to confect/report.js instead; rename one of them.',
      ],
      [
        "a group's module that is not a string",
        perGroup(["notes"], "() => 42"),
        'the function for the group "notes" returned a number, not the text of its module.',
      ],
    ] as const)("refuses %s", ([, options, reason]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const project = yield* edgeProject;
        yield* addGroup(
          project,
          "empty",
          'import { GroupSpec } from "@confect/core";\nexport default GroupSpec.make();\n',
        );
        yield* addGroup(project, "ping", ...routeOnly);
        yield* project.write("shared.ts", "export const shared = 1;\n");
        yield* project.write("confect/types.d.ts", "export {};\n");
        yield* project.write("confect/report.ts", "export const a = 1;\n");
        yield* project.write("confect/report.js", "export const b = 2;\n");
        yield* project.write("confect/report.mts", "export const c = 3;\n");
        yield* project.write("confect/widget.tsx", "export const d = 4;\n");
        yield* project.write("confect/styles.d.css.ts", "export {};\n");
        yield* fs.makeDirectory(path.join(project.root, "confect/folder.ts"));
        yield* project.declare(options);
        const error = yield* Effect.flip(project.run);
        expect(error).toMatchObject({
          _tag: "InvalidManifestSectionError",
          sectionKey: "edge",
          reason,
        });
      }).pipe(Effect.scoped),
    );
  },
);

/**
 * The module the `prelude` section of {@link firstSectionProject} writes. It
 * counts its loads, binds a definition hook that records each visibility it
 * sees, and wraps the schema: each table gains an optional `owner` field and an
 * index on it, each of its ordinary indexes keeps its name and gains `owner` as
 * its leading term, and the schema gains an `owners` table.
 */
const firstSectionModule = `import { RegisteredConvexFunction, Table } from "@confect/server";
import { defineTable } from "convex/server";
import { v } from "convex/values";

const state = (globalThis.firstSection ??= { loads: 0, hooked: [] });
state.loads++;
RegisteredConvexFunction.bindDefinitionHook((visibility, definition) => {
  state.hooked.push(visibility);
  return definition;
});

export const tables = (confect) => ({
  ...Object.fromEntries(
    Object.entries(confect).map(([name, table]) => {
      const original = Table.tableDefinition(table);
      const wrapped = defineTable(
        v.object({ ...original.validator.fields, owner: v.optional(v.string()) }),
      ).index("by_owner", ["owner"]);
      for (const { indexDescriptor, fields } of original.export().indexes)
        wrapped.index(indexDescriptor, ["owner", ...fields]);
      return [name, wrapped];
    }),
  ),
  owners: defineTable({ name: v.string() }),
});
`;

/**
 * {@link edgeProject} whose `declareFirst` declares the `observe` section and a
 * `prelude` section with `options`, which writes {@link firstSectionModule}, and
 * whose `probe` loads every Convex function module and the deployment schema in
 * one module graph, in that order, and returns the schema with what the section
 * recorded.
 */
const firstSectionProject = Effect.gen(function* () {
  const project = yield* edgeProject;
  yield* project.write(
    "confect/tables/notes.ts",
    pipe(
      Project.table,
      String.replace(
        'parent: Schema.optionalKey(Id("notes")) }));',
        'parent: Schema.optionalKey(Id("notes")) })).index("by_text", ["text"]);',
      ),
    ),
  );
  yield* project.write(
    "confect/jobs.spec.ts",
    `import { FunctionSpec, GroupSpec } from "@confect/core";
import * as Schema from "effect/Schema";
export default GroupSpec.makeNode().addFunction(FunctionSpec.publicNodeAction({ name: "run", returns: () => Schema.String }));
`,
  );
  yield* project.write(
    "confect/jobs.impl.ts",
    `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import databaseSchema from "./_generated/schema";
import jobs from "./jobs.spec";
const run = FunctionImpl.make(databaseSchema, jobs, "run", () => Effect.succeed("done"));
export default GroupImpl.make(databaseSchema, jobs).pipe(Layer.provide(run), GroupImpl.finalize);
`,
  );
  const declareFirst = (options: string) =>
    project.write(
      "confect/sections.ts",
      `const observe = { owner: "test/observe", format: 1, describe: () => null, generate: { file: "observe.ts", match: () => false, render: () => ({ contents: "export {};\\n", errors: [] }) } };
const prelude = { owner: "test/prelude", format: 1, describe: () => null, generate: { file: "prelude.ts", match: () => false, render: () => ({ contents: ${quote(firstSectionModule)}, errors: [] }), ...${options} } };
export const manifestSections = [{ key: "observe", section: observe }, { key: "prelude", section: prelude }];`,
    );
  const probe = Effect.gen(function* () {
    yield* project.write(
      "probe.ts",
      `import * as notes from "./convex/notes";
import * as tasks from "./convex/tasks";
import * as jobs from "./convex/jobs";
import schema from "./confect/_generated/convexSchema";
export default { functions: [notes, tasks, jobs], schema, state: globalThis.firstSection };
`,
    );
    const { module } = yield* project.provide(
      Bundler.bundle(`${project.root}/probe.ts`),
    );
    return module.default as {
      readonly schema: {
        readonly tables: Readonly<
          Record<string, { readonly export: () => unknown }>
        >;
      };
      readonly state: {
        readonly loads: number;
        readonly hooked: ReadonlyArray<string>;
      };
    };
  });
  return { ...project, declareFirst, probe };
});

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with a section that wraps the schema and is imported first",
  (it) => {
    it.effect(
      "imports the section first everywhere, wraps the schema, and loads with its hook bound before any function registers",
      () =>
        Effect.gen(function* () {
          const project = yield* firstSectionProject;
          yield* project.declareFirst(
            "{ importedFirst: true, wrapsSchema: true }",
          );
          yield* project.run;
          const files = yield* project.generatedFiles;
          const registrations = yield* project.registrations;
          expect(Rec.keys(registrations).sort()).toEqual([
            "confect/_generated/registeredFunctions/jobs.ts",
            "confect/_generated/registeredFunctions/notes.ts",
            "confect/_generated/registeredFunctions/tasks.ts",
          ]);
          for (const contents of Rec.values(registrations))
            expect(pipe(contents, String.split("\n")).slice(0, 2)).toEqual([
              'import "../prelude.js";',
              'import "../observe.js";',
            ]);
          const http = yield* project.read("convex/http.ts");
          expect(pipe(http, String.split("\n")).slice(1, 3)).toEqual([
            'import "../confect/_generated/prelude.js";',
            'import "../confect/_generated/observe.js";',
          ]);
          const section = yield* project.read("confect/_generated/prelude.ts");
          expect(pipe(section, String.split("\n"))[1]).toBe(
            "// Registered functions import this file first.",
          );
          const schema = yield* project.read(
            "confect/_generated/convexSchema.ts",
          );
          expect(schema).toBe(
            'import { tables as $tables } from "./prelude.js";\nimport { defineSchema as $defineSchema } from "convex/server";\n\nimport notes from "./tables/notes.js";\n\nexport default $defineSchema($tables({\n  notes,\n}));\n',
          );
          // The generated code calls only what Confect exports: no
          // `forwarded`, and each registration forwards through its own
          // local `forward`.
          for (const contents of Rec.values(files))
            expect(contents).not.toContain("forwarded");
          for (const [file, contents] of Rec.toEntries(registrations))
            if (!pipe(file, String.endsWith("/jobs.ts")))
              expect(contents).toContain(
                "RegisteredConvexFunction.register({ ...definitions[",
              );
          Reflect.deleteProperty(globalThis, "firstSection");
          const { schema: loaded, state } = yield* project.probe;
          expect(state.loads).toBe(1);
          // The two isolate queries and the Node action.
          expect(state.hooked).toEqual(["public", "public", "public"]);
          expect(Rec.keys(loaded.tables).sort()).toEqual(["notes", "owners"]);
          // `notes` declares `by_text` on `text`; the wrapper leads it with
          // `owner`.
          expect(loaded.tables.notes?.export()).toMatchObject({
            indexes: [
              { indexDescriptor: "by_owner", fields: ["owner"] },
              { indexDescriptor: "by_text", fields: ["owner", "text"] },
            ],
            documentType: {
              type: "object",
              value: {
                text: { fieldType: { type: "string" }, optional: false },
                owner: { fieldType: { type: "string" }, optional: true },
              },
            },
          });
        }).pipe(
          Effect.ensuring(
            Effect.sync(() =>
              Reflect.deleteProperty(globalThis, "firstSection"),
            ),
          ),
          Effect.scoped,
        ),
      { timeout: 60000 },
    );

    it.effect(
      "rewrites the schema and every registration file on an incremental run when the section starts or stops wrapping or leading, as a full run would",
      () =>
        Effect.gen(function* () {
          const project = yield* firstSectionProject;
          yield* project.declareFirst("{}");
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          for (const options of [
            "{ importedFirst: true, wrapsSchema: true }",
            "{ wrapsSchema: true }",
            "{ importedFirst: true }",
            "{}",
          ]) {
            yield* project.declareFirst(options);
            yield* project.update(snapshot);
            const incremental = yield* project.generatedFiles;
            const schema = yield* project.read(
              "confect/_generated/convexSchema.ts",
            );
            expect(pipe(schema, String.includes("$tables("))).toBe(
              pipe(options, String.includes("wrapsSchema")),
            );
            const registrations = yield* project.registrations;
            for (const contents of Rec.values(registrations))
              expect(pipe(contents, String.split("\n"))[0]).toBe(
                pipe(options, String.includes("importedFirst"))
                  ? 'import "../prelude.js";'
                  : 'import "../observe.js";',
              );
            yield* project.run;
            const full = yield* project.generatedFiles;
            expect(full).toEqual(incremental);
          }
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );

    it.effect(
      "writes the same files as before for a backend with neither option",
      () =>
        Effect.gen(function* () {
          const project = yield* firstSectionProject;
          yield* project.declareFirst(
            "{ importedFirst: false, wrapsSchema: false }",
          );
          // The manifest digest covers `confect/sections.ts`, which differs
          // between the two declarations, so the files that carry it differ.
          const undigested = Effect.map(
            project.generatedFiles,
            Rec.filter(
              (contents) => !pipe(contents, String.includes("sha256:")),
            ),
          );
          yield* project.run;
          const explicit = yield* undigested;
          yield* project.declareFirst("{}");
          yield* project.run;
          const unset = yield* undigested;
          expect(explicit).toEqual(unset);
          const schema = yield* project.read(
            "confect/_generated/convexSchema.ts",
          );
          expect(schema).toContain("notes: $Table.tableDefinition(notes),");
          const section = yield* project.read("confect/_generated/prelude.ts");
          expect(pipe(section, String.split("\n"))[1]).toMatch(
            /^\/\/ Sources: /,
          );
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );
  },
);

/**
 * Every file under `confect/_generated` and `convex/`, by its posix path from
 * the project root.
 */
const everyFile = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* Effect.forEach(
      ["confect/_generated", "convex"],
      (directory) =>
        Effect.map(
          fs.readDirectory(path.join(root, directory), { recursive: true }),
          Array.map((entry) => path.join(directory, entry)),
        ),
    );
    const files = yield* Effect.filter(entries.flat(), (file) =>
      Effect.map(fs.stat(path.join(root, file)), ({ type }) => type === "File"),
    );
    const contents = yield* Effect.forEach(files, (file) =>
      Effect.map(
        fs.readFileString(path.join(root, file)),
        (text) => [toPosixPath(path, file), text] as const,
      ),
    );
    return Rec.fromEntries(contents);
  });

/**
 * The edge project with `confect/billing/log.ts`, an `observe` section that
 * writes `observe.ts` from no module, and `claim` declaring one more section
 * per `[key, file, contents]`, each accepting `billing/log.ts`.
 */
const formatsProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const project = yield* edgeProject;
  yield* fs.makeDirectory(`${project.root}/confect/billing`);
  yield* project.write(
    "confect/billing/log.ts",
    'export const billingLog = { module: "billing" };\n',
  );
  const claim = (
    claimed: ReadonlyArray<
      readonly [key: string, file: string, contents: string]
    >,
  ) =>
    project.write(
      "confect/sections.ts",
      `const section = (file, match, contents) => ({ owner: "test/" + file, format: 1, describe: () => null, generate: { file, match, render: () => ({ contents, errors: [] }) } });
export const manifestSections = [{ key: "observe", section: section("observe.ts", () => false, "export {};\\n") }${Array.join(
        Array.map(
          claimed,
          ([key, file, contents]) =>
            `, { key: ${quote(key)}, section: section(${quote(file)}, (path) => path === "billing/log.ts", ${quote(contents)}) }`,
        ),
        "",
      )}];`,
    );
  return { ...project, claim };
});

const declarations = [
  "declarations",
  "declarations.json",
  '{"roles":["admin"]}\n',
] as const;
const matrix = ["matrix", "role-matrix.md", "# Roles\n"] as const;
const markdown = (key: string, contents: string) =>
  `<!-- Generated by \`confect codegen\` from the manifest section ${quote(key)}. Do not edit. -->\n<!-- Sources: ["billing/log.ts"] -->\n${contents}`;
const digest = (contents: string) =>
  `sha256:${createHash("sha256").update(contents).digest("hex")}`;
const RECORD = "confect/_generated/sectionFiles.json";

/**
 * The `.json` and `.md` section files among `files`, by name.
 */
const sectionOutputs = (files: Readonly<Record<string, string>>) =>
  Rec.fromEntries(
    Array.flatMap(["declarations.json", "role-matrix.md"], (file) => {
      const contents = files[`confect/_generated/${file}`];
      return contents === undefined ? [] : [[file, contents] as const];
    }),
  );

/**
 * Run `effect` and return what it logged with `Console.log`.
 */
const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const messages: string[] = [];
  return effect.pipe(
    Effect.provideService(
      Console.Console,
      Object.assign(Object.create(console), {
        log: (...args: readonly string[]) => messages.push(...args),
      }),
    ),
    Effect.as(messages),
  );
};
const untracked = (messages: ReadonlyArray<string>) =>
  Array.filter(messages, String.includes("stops tracking it"));

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with a section generating .json and .md files",
  (it) => {
    it.effect(
      "writes a .json file as render returned it and a .md file under comment headers, records the digest of each, and imports neither",
      () =>
        Effect.gen(function* () {
          const project = yield* formatsProject;
          yield* project.claim([declarations, matrix]);
          yield* project.run;
          const json = yield* project.read(
            "confect/_generated/declarations.json",
          );
          expect(json).toBe('{"roles":["admin"]}\n');
          const md = yield* project.read("confect/_generated/role-matrix.md");
          expect(md).toBe(markdown("matrix", "# Roles\n"));
          const observe = yield* project.read("confect/_generated/observe.ts");
          expect(observe).toBe(
            '// Generated by `confect codegen` from the manifest section "observe". Do not edit.\n// Sources: []\nexport {};\n',
          );
          const record = yield* project.read(RECORD);
          expect(record).toBe(
            stringify({
              "declarations.json": digest('{"roles":["admin"]}\n'),
              "role-matrix.md": digest(markdown("matrix", "# Roles\n")),
            }),
          );
          const inputs = yield* project.read(
            "confect/_generated/sectionInputs.json",
          );
          expect(inputs).toBe('["billing/log.ts"]');
          const generated = yield* everyFile(project.root);
          const importers = Rec.filter(
            generated,
            (_, file) =>
              pipe(file, String.startsWith("convex/")) ||
              pipe(
                file,
                String.startsWith("confect/_generated/registeredFunctions/"),
              ),
          );
          expect(Rec.keys(importers)).toEqual(
            expect.arrayContaining([
              "convex/http.ts",
              "convex/crons.ts",
              "confect/_generated/registeredFunctions/notes.ts",
            ]),
          );
          for (const [file, contents] of Rec.toEntries(importers)) {
            expect(contents, file).not.toContain("declarations");
            expect(contents, file).not.toContain("role-matrix");
          }
          const registration =
            importers["confect/_generated/registeredFunctions/notes.ts"];
          expect(registration).toContain('import "../observe.js";');
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "removes the .json and .md files and their record once no section claims them, and keeps a .json file no section wrote",
      () =>
        Effect.gen(function* () {
          const project = yield* formatsProject;
          yield* project.claim([]);
          yield* project.run;
          yield* project.write("confect/_generated/notes.json", "{}\n");
          yield* project.write("confect/_generated/notes.md", "# Notes\n");
          const before = yield* everyFile(project.root);
          expect(Rec.keys(before)).not.toContain(RECORD);
          yield* project.claim([declarations, matrix]);
          yield* project.run;
          const claimed = yield* project.exists(
            "confect/_generated/role-matrix.md",
          );
          expect(claimed).toBe(true);
          yield* project.claim([]);
          const messages = yield* logged(project.run);
          expect(untracked(messages)).toEqual([]);
          const after = yield* everyFile(project.root);
          expect(after).toEqual(before);
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "writes, rewrites and removes .json and .md files on incremental runs as a full run in a fresh project does",
      () =>
        Effect.gen(function* () {
          const project = yield* formatsProject;
          yield* project.claim([]);
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const edited = [
            ["declarations", "declarations.json", '{"roles":[]}\n'],
            ["matrix", "role-matrix.md", "# Roles\n\nNone yet.\n"],
          ] as const;
          for (const [claimed, expected] of [
            [
              [declarations, matrix],
              {
                "declarations.json": '{"roles":["admin"]}\n',
                "role-matrix.md": markdown("matrix", "# Roles\n"),
              },
            ],
            [
              edited,
              {
                "declarations.json": '{"roles":[]}\n',
                "role-matrix.md": markdown("matrix", "# Roles\n\nNone yet.\n"),
              },
            ],
            [[matrix], { "role-matrix.md": markdown("matrix", "# Roles\n") }],
            [[], {}],
          ] as const) {
            yield* project.claim(claimed);
            yield* project.update(snapshot);
            const incremental = yield* everyFile(project.root);
            expect(sectionOutputs(incremental)).toEqual(expected);
            const fresh = yield* formatsProject;
            yield* fresh.claim(claimed);
            yield* fresh.run;
            const full = yield* everyFile(fresh.root);
            expect(incremental).toEqual(full);
          }
        }).pipe(Effect.scoped),
      { timeout: 180000 },
    );

    it.effect(
      "keeps a file of the user's that a failed run recorded before writing it, once no section claims it",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* formatsProject;
          yield* project.claim([]);
          yield* project.run;
          yield* project.write("confect/_generated/notes.md", "# Mine\n");
          // A directory where the first claimed file goes fails its write, so
          // the run stops after recording both files and before writing either.
          const blocker = `${project.root}/confect/_generated/a.json`;
          yield* fs.makeDirectory(blocker);
          yield* project.claim([
            ["first", "a.json", "{}\n"],
            ["notes", "notes.md", "# Generated\n"],
          ]);
          yield* Effect.flip(project.run);
          const record = yield* project.read(RECORD);
          expect(record).toBe(
            stringify({
              "a.json": digest("{}\n"),
              "notes.md": digest(markdown("notes", "# Generated\n")),
            }),
          );
          const untouched = yield* project.read("confect/_generated/notes.md");
          expect(untouched).toBe("# Mine\n");
          yield* fs.remove(blocker, { recursive: true });
          yield* project.claim([]);
          const messages = yield* logged(project.run);
          const kept = yield* project.read("confect/_generated/notes.md");
          expect(kept).toBe("# Mine\n");
          const warnings = untracked(messages);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain("confect/_generated/notes.md");
          const recorded = yield* project.exists(RECORD);
          expect(recorded).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "keeps a file the record lists under a digest of other bytes, as when someone adds it by hand",
      () =>
        Effect.gen(function* () {
          const project = yield* formatsProject;
          yield* project.claim([]);
          yield* project.run;
          yield* project.write(
            "confect/_generated/notes.json",
            '{"user":true}\n',
          );
          yield* project.write(
            RECORD,
            stringify({ "notes.json": digest("other bytes") }),
          );
          const messages = yield* logged(project.run);
          const kept = yield* project.read("confect/_generated/notes.json");
          expect(kept).toBe('{"user":true}\n');
          const warnings = untracked(messages);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain("confect/_generated/notes.json");
          const recorded = yield* project.exists(RECORD);
          expect(recorded).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "keeps a generated file the user edited once no section claims it, and removes the rest",
      () =>
        Effect.gen(function* () {
          const project = yield* formatsProject;
          yield* project.claim([declarations, matrix]);
          yield* project.run;
          const md = yield* project.read("confect/_generated/role-matrix.md");
          yield* project.write(
            "confect/_generated/role-matrix.md",
            `${md}\nMy note.\n`,
          );
          yield* project.claim([]);
          const messages = yield* logged(project.run);
          const kept = yield* project.read("confect/_generated/role-matrix.md");
          expect(kept).toBe(`${md}\nMy note.\n`);
          const removed = yield* project.exists(
            "confect/_generated/declarations.json",
          );
          expect(removed).toBe(false);
          const warnings = untracked(messages);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain("confect/_generated/role-matrix.md");
          const recorded = yield* project.exists(RECORD);
          expect(recorded).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 60000 },
    );

    it.effect(
      "fails on a record it cannot read, naming it and leaving it and the files it lists as they were",
      () =>
        Effect.gen(function* () {
          const project = yield* formatsProject;
          yield* project.claim([declarations, matrix]);
          yield* project.run;
          const record = yield* project.read(RECORD);
          yield* project.claim([]);
          for (const malformed of [
            pipe(record, String.slice(0, 30)),
            "not json",
            '["declarations.json","role-matrix.md"]',
            stringify({ "declarations.json": "sha256:short" }),
            stringify({ "schema.ts": digest("") }),
          ]) {
            yield* project.write(RECORD, malformed);
            const error = yield* Effect.flip(project.run);
            expect(error).toMatchObject({
              _tag: "InvalidSectionFilesRecordError",
              recordPath: "confect/_generated/sectionFiles.json",
            });
            assertIs(error, isCodegenError);
            expect(renderCodegenError(error)).toContain(
              "Delete it to reset tracking",
            );
            const left = yield* project.read(RECORD);
            expect(left).toBe(malformed);
            const files = yield* everyFile(project.root);
            const outputs = sectionOutputs(files);
            expect(Rec.keys(outputs)).toEqual([
              "declarations.json",
              "role-matrix.md",
            ]);
          }
        }).pipe(Effect.scoped),
      { timeout: 120000 },
    );
  },
);

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with a generating manifest section",
  (it) => {
    it.effect(
      "renders matched modules, every function and each mount into the section's file",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const project = yield* sectionProject(
            "(input) => ({ contents: `export default ${JSON.stringify(input)};\\n`, errors: [] })",
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            withMount(
              app,
              "workpool",
              "@convex-dev/workpool/convex.config",
              'Mount.make(Component.make("workpool", { client }), { name: "pool" })',
            ),
          );
          yield* project.run;
          const generated = yield* project.read(
            "confect/_generated/observe.ts",
          );
          expect(pipe(generated, String.split("\n")).slice(0, 2)).toEqual([
            '// Generated by `confect codegen` from the manifest section "observe". Do not edit.',
            '// Sources: ["billing/log.ts"]',
          ]);
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/observe.ts`,
          );
          expect(module.default).toEqual({
            modules: [
              {
                relativePath: "billing/log.ts",
                exports: { billingLog: { module: "billing" } },
              },
            ],
            functions: [
              {
                path: "notes:list",
                source: "notes.spec.ts",
                visibility: "public",
              },
            ],
            mounts: [
              { name: "first", definition: "../../components/counter/convex" },
              { name: "pool", definition: "@convex-dev/workpool" },
              { name: "second", definition: "../../components/counter/convex" },
            ],
            files: [
              "app.ts",
              "auth.ts",
              "billing/fees.ts",
              "billing/log.ts",
              "env.ts",
              "http.ts",
              "notes.impl.ts",
              "notes.spec.ts",
              "sections.ts",
              "tables/notes.ts",
            ],
            target: { kind: "app" },
            deployment: "unknown",
            confectDirectory: path.join(project.root, "confect"),
          });
          const writtenFiles2 = yield* Project.writtenFiles(project.run);
          expect(writtenFiles2).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "renders every file match was offered, including a folder match accepted nothing from",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            "({ files }) => ({ contents: `export default ${JSON.stringify(files)};\\n`, errors: [] })",
          );
          const sections = yield* project.read("confect/sections.ts");
          yield* project.write(
            "confect/sections.ts",
            pipe(
              sections,
              String.replace(
                'match: (path) => path.endsWith("/log.ts")',
                "match: () => false",
              ),
            ),
          );
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(`${project.root}/confect/shelf`);
          yield* project.write(
            "confect/shelf/log.ts",
            "export const shelfLog = {};\n",
          );
          yield* project.run;
          const generated = yield* project.read(
            "confect/_generated/observe.ts",
          );
          expect(pipe(generated, String.split("\n"))[1]).toBe("// Sources: []");
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/observe.ts`,
          );
          expect(module.default).toEqual([
            "app.ts",
            "auth.ts",
            "billing/fees.ts",
            "billing/log.ts",
            "env.ts",
            "http.ts",
            "notes.impl.ts",
            "notes.spec.ts",
            "sections.ts",
            "shelf/log.ts",
            "tables/notes.ts",
          ]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "hands render the key of every declared section, in the order App.make declares them",
      () =>
        Effect.gen(function* () {
          const keysOf =
            "({ sections }) => ({ contents: `export default ${JSON.stringify(sections)};\\n`, errors: [] })";
          const project = yield* sectionProject(keysOf);
          const declared = yield* project.read("confect/sections.ts");
          // `audit.ts` sorts before `observe.ts`, so the order of the keys is
          // the declared order, not the order codegen writes the files in.
          const declare = (keys: ReadonlyArray<string>) =>
            project.write(
              "confect/sections.ts",
              pipe(
                declared,
                String.replace(
                  'export const manifestSections = [{ key: "observe", section: observe }];',
                  `const tags = { owner: "test/tags", format: 1, describe: () => null };
const audit = { owner: "test/audit", format: 1, describe: () => null, generate: { file: "audit.ts", match: () => false, render: ${keysOf} } };
export const manifestSections = [${Array.join(
                    Array.map(
                      keys,
                      (key) => `{ key: "${key}", section: ${key} }`,
                    ),
                    ", ",
                  )}];`,
                ),
              ),
            );
          const rendered = (file: string) =>
            Effect.map(project.read(`confect/_generated/${file}`), (contents) =>
              pipe(contents, String.split("\n")).at(-2),
            );
          yield* project.run;
          const alone = yield* rendered("observe.ts");
          expect(alone).toBe('export default ["observe"];');
          yield* declare(["tags", "observe", "audit"]);
          yield* project.run;
          for (const file of ["observe.ts", "audit.ts"]) {
            const keys = yield* rendered(file);
            expect(keys).toBe('export default ["tags","observe","audit"];');
          }
          yield* declare(["audit", "observe", "tags"]);
          yield* project.run;
          for (const file of ["observe.ts", "audit.ts"]) {
            const keys = yield* rendered(file);
            expect(keys).toBe('export default ["audit","observe","tags"];');
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "hands render the section keys as a property that is neither enumerable nor writable",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            `(input) => {
  const keys = input.sections;
  let assigned;
  try {
    input.sections = ["replaced"];
    assigned = "accepted";
  } catch (error) {
    assigned = error instanceof TypeError ? "refused" : "threw another error";
  }
  return { contents: \`export default \${JSON.stringify({ keys: Object.keys(input), spread: { ...input }.sections ?? null, assigned, sections: input.sections, same: input.sections === keys })};\\n\`, errors: [] };
}`,
          );
          yield* project.run;
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/observe.ts`,
          );
          expect(module.default).toEqual({
            keys: [
              "mounts",
              "files",
              "functions",
              "functionOf",
              "modules",
              "target",
              "deployment",
              "confectDirectory",
            ],
            spread: null,
            assigned: "refused",
            sections: ["observe"],
            same: true,
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "writes the data summarize builds from matched modules and checks it, in full and incremental runs",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          const sections = yield* project.read("confect/sections.ts");
          yield* project.write(
            "confect/sections.ts",
            pipe(
              sections,
              String.replace(
                "describe: () => null",
                `describe: ({ path }) => path,
summarize: ({ modules, functions }) => ({ format: 1, owners: modules.map(({ exports }) => exports.billingLog.module), functions }),
check: (next) => ({ errors: next.owners.includes("stale") ? ["stale owner"] : [], notes: [] })`,
              ),
            ),
          );
          const observe = Bundler.bundle(
            `${project.root}/confect/_generated/manifest.ts`,
          ).pipe(Effect.map(({ module }) => module.default.sections.observe));
          const owner = (module: string) =>
            project.write(
              "confect/billing/log.ts",
              `export const billingLog = { module: "${module}" };\n`,
            );
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* owner("fees");
          yield* project.run;
          const observeValue = yield* observe;
          expect(observeValue).toEqual({
            format: 1,
            owners: ["fees"],
            functions: { "notes:list": "notes:list" },
          });
          yield* owner("billing");
          yield* project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("notes.spec.ts"),
                },
              ],
              [],
            ),
          );
          const observeValue2 = yield* observe;
          expect(observeValue2).toMatchObject({ owners: ["billing"] });
          yield* owner("stale");
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "observe",
            reason: "stale owner",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "reports every section's render errors and writes no file",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "", errors: ["first refusal", "second refusal"] })',
            ', { key: "trace", section: { owner: "test/trace", format: 1, describe: () => null, generate: { file: "trace.ts", match: () => false, render: () => ({ contents: "", errors: ["third refusal", "fourth refusal"] }) } } }',
          );
          const messages: string[] = [];
          const error = yield* Effect.flip(
            project.run.pipe(
              Effect.provideService(
                Console.Console,
                Object.assign(Object.create(console), {
                  error: (...args: readonly string[]) => messages.push(...args),
                }),
              ),
            ),
          );
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "observe",
            reason: "first refusal",
          });
          expect(Array.join(messages, "\n")).toContain(
            'Manifest section "observe" is invalid: second refusal',
          );
          for (const reason of ["third refusal", "fourth refusal"])
            expect(Array.join(messages, "\n")).toContain(
              `Manifest section "trace" is invalid: ${reason}`,
            );
          const found = yield* project.exists("confect/_generated/observe.ts");
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports the section file ahead of each impl and the HTTP router, in full and incremental runs",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const imports = Effect.all([
            project.read("confect/_generated/registeredFunctions/notes.ts"),
            project.read("convex/http.ts"),
          ]).pipe(
            Effect.map(([registration, http]) => [
              pipe(registration, String.split("\n"))[0],
              pipe(http, String.split("\n"))[1],
            ]),
          );
          const importsValue = yield* imports;
          expect(importsValue).toEqual([
            'import "../observe.js";',
            'import "../confect/_generated/observe.js";',
          ]);
          const update = updateDeclarations(
            snapshot,
            [
              {
                _tag: "Spec",
                relativePath: SpecModulePath.make("notes.spec.ts"),
              },
            ],
            [],
          );
          const notesSpec = yield* project.read("confect/notes.spec.ts");
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(
              notesSpec,
              String.replace(
                'name: "list"',
                'name: "list", description: "edited"',
              ),
            ),
          );
          yield* project.provide(update);
          const importsValue2 = yield* imports;
          expect(importsValue2).toEqual([
            'import "../observe.js";',
            'import "../confect/_generated/observe.js";',
          ]);
          yield* project.withoutGenerate;
          yield* project.provide(update);
          const found = yield* project.exists("confect/_generated/observe.ts");
          expect(found).toBe(false);
          const importsValue3 = yield* imports;
          expect(importsValue3).toEqual([
            'import { ConvexFunctionDefinitions, RegisteredConvexFunction, type RegisteredFunctions } from "@confect/server";',
            'import { HttpRouter } from "@confect/server";',
          ]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses an HTTP router import of a generated file no section wrote",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          yield* project.run;
          yield* project.write("confect/_generated/manual.ts", "export {};\n");
          const router = `import "../confect/_generated/manual.js";\n${yield* project.read("convex/http.ts")}`;
          yield* project.write("convex/http.ts", router);
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "UnownedConvexEntrypointError",
            filePaths: ["convex/http.ts"],
          });
          const http = yield* project.read("convex/http.ts");
          expect(http).toBe(router);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "regenerates from an empty _generated an HTTP router that imports the section file",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          yield* project.run;
          const router = yield* project.read("convex/http.ts");
          yield* fs.remove(`${project.root}/confect/_generated`, {
            recursive: true,
          });
          yield* project.run;
          const http = yield* project.read("convex/http.ts");
          expect(http).toBe(router);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "records each matched file and its confect imports through refusals",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "", errors: ["refusal"] })',
          );
          yield* project.write("confect/billing/helper.ts", "export {};\n");
          yield* project.write(
            "confect/billing/log.ts",
            'import "./helper";\nimport "../_generated/id";\n',
          );
          yield* Effect.flip(project.run);
          const record = "confect/_generated/sectionInputs.json";
          const read2 = yield* project.read(record);
          expect(read2).toBe('["billing/helper.ts","billing/log.ts"]');
          yield* project.write(
            "confect/billing/helper.ts",
            "export const = ;\n",
          );
          yield* Effect.flip(project.run);
          const read3 = yield* project.read(record);
          expect(read3).toBe('["billing/helper.ts","billing/log.ts"]');
          yield* project.withoutGenerate;
          yield* project.run;
          const recordExists = yield* project.exists(record);
          expect(recordExists).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "removes the file once no section claims it",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          yield* project.run;
          yield* project.write("confect/_generated/kept.ts", "export {};\n");
          const found = yield* project.exists("confect/_generated/observe.ts");
          expect(found).toBe(true);
          yield* project.withoutGenerate;
          yield* project.run;
          const found2 = yield* project.exists("confect/_generated/observe.ts");
          expect(found2).toBe(false);
          const found3 = yield* project.exists("confect/_generated/kept.ts");
          expect(found3).toBe(true);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["full", "incremental"])(
      "keeps an unclaimed file the router imports until %s codegen rewrites the router",
      (mode) =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const update = project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("notes.spec.ts"),
                },
              ],
              [],
            ),
          );
          const rerun =
            mode === "full"
              ? Effect.asVoid(project.run)
              : Effect.asVoid(update);
          const impl = yield* project.read("confect/notes.impl.ts");
          yield* project.withoutGenerate;
          yield* project.write(
            "confect/notes.impl.ts",
            'throw new Error("broken impl");\n',
          );
          yield* Effect.flip(rerun);
          const found = yield* project.exists("confect/_generated/observe.ts");
          expect(found).toBe(true);
          yield* project.write("confect/notes.impl.ts", impl);
          yield* rerun;
          const found2 = yield* project.exists("confect/_generated/observe.ts");
          expect(found2).toBe(false);
          const http = yield* project.read("convex/http.ts");
          expect(http).not.toContain("observe");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses a section file named like one codegen writes",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          const sections = yield* project.read("confect/sections.ts");
          yield* project.write(
            "confect/sections.ts",
            pipe(sections, String.replace('"observe.ts"', '"spec.ts"')),
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "observe",
            reason:
              "claims confect/_generated/spec.ts, which codegen writes itself.",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "names every file it writes directly in _generated as built in",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* declarationProject;
          yield* project.run;
          const written = yield* fs.readDirectory(
            `${project.root}/confect/_generated`,
          );
          expect(
            Array.filter(
              written,
              (file) =>
                pipe(file, String.endsWith(".ts")) &&
                !SectionFiles.builtIn.has(file),
            ),
          ).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "writes a declared section's file and manifest entry for a backend with no functions",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* sectionProject(
            '() => ({ contents: "export {};\\n", errors: [] })',
          );
          for (const file of ["notes.spec.ts", "notes.impl.ts"])
            yield* fs.remove(`${project.root}/confect/${file}`);
          yield* project.run;
          const found = yield* project.exists("confect/_generated/observe.ts");
          expect(found).toBe(true);
          const http = yield* project.read("convex/http.ts");
          expect(pipe(http, String.split("\n"))[1]).toBe(
            'import "../confect/_generated/observe.js";',
          );
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/manifest.ts`,
          );
          expect(module.default.sections.observe).toEqual({
            format: 1,
            functions: {},
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([false, true])(
      "fails codegen with each refusal verify returns (incremental=%s)",
      (incremental) =>
        Effect.gen(function* () {
          const project = yield* verifyProject(refusing);
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.door(true);
          const messages: string[] = [];
          const error = yield* Effect.flip(
            project
              .provide(
                incremental
                  ? updateDeclarations(
                      snapshot,
                      [
                        {
                          _tag: "Spec",
                          relativePath: SpecModulePath.make("notes.spec.ts"),
                        },
                      ],
                      [],
                    ).pipe(Effect.asVoid)
                  : generateWithSnapshot.pipe(Effect.asVoid),
              )
              .pipe(
                Effect.provideService(
                  Console.Console,
                  Object.assign(Object.create(console), {
                    error: (...args: readonly string[]) =>
                      messages.push(...args),
                  }),
                ),
              ),
          );
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "doors",
            reason: "first refusal",
          });
          expect(Array.join(messages, "\n")).toContain(
            'Manifest section "doors" is invalid: second refusal',
          );
          yield* project.door(false);
          yield* project.run;
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "passes when verify returns no refusal, and records the files it loaded",
      () =>
        Effect.gen(function* () {
          const project = yield* verifyProject(refusing);
          yield* project.run;
          const verifyInputs = yield* project.read(
            "confect/_generated/verifyInputs.json",
          );
          expect(verifyInputs).toBe(
            '["app.ts","door.ts","env.ts","sections.ts"]',
          );
          const writtenFiles2 = yield* Project.writtenFiles(project.run);
          expect(writtenFiles2).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "hands check only the files match selects, with the mounts and the target",
      () =>
        Effect.gen(function* () {
          const project = yield* verifyProject(
            "(input) => [JSON.stringify({ modules: input.modules.map(({ relativePath, exports }) => [relativePath, exports.door.refuse]), mounts: input.mounts, target: input.target })]",
          );
          const error = yield* Effect.flip(project.run);
          assert(error._tag === "InvalidManifestSectionError");
          const decoded = yield* Schema.decodeEffect(
            Schema.fromJsonString(Schema.Unknown),
          )(error.reason);
          expect(decoded).toEqual({
            modules: [["door.ts", false]],
            mounts: [
              { name: "first", definition: "../../components/counter/convex" },
              { name: "second", definition: "../../components/counter/convex" },
            ],
            target: { kind: "app" },
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "hands render and verify the deployment kind codegen runs with",
      () =>
        Effect.gen(function* () {
          const project = yield* verifyProject(
            '({ deployment }) => deployment === "local" ? [] : [`a test issuer needs a local deployment, not ${deployment}`]',
          );
          const sections = yield* project.read("confect/sections.ts");
          yield* project.write(
            "confect/sections.ts",
            pipe(
              sections,
              String.replace(
                '() => ({ contents: "export {};\\n", errors: [] })',
                "({ deployment }) => ({ contents: `export default ${JSON.stringify(deployment)};\\n`, errors: [] })",
              ),
            ),
          );
          const run = (kind: ManifestSection.DeploymentKind) =>
            project.run.pipe(
              Effect.provideService(DeploymentKind.DeploymentKind, kind),
            );
          yield* run("local");
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/observe.ts`,
          );
          expect(module.default).toBe("local");
          const refused = yield* Effect.flip(run("self-hosted"));
          expect(refused).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "doors",
            reason: "a test issuer needs a local deployment, not self-hosted",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "writes the same files for every deployment kind when no section reads it",
      () =>
        Effect.gen(function* () {
          const project = yield* verifyProject(refusing);
          const run = (kind: ManifestSection.DeploymentKind) =>
            project.run.pipe(
              Effect.provideService(DeploymentKind.DeploymentKind, kind),
            );
          yield* run("local");
          for (const kind of ["cloud", "self-hosted", "unknown"] as const) {
            const written = yield* Project.writtenFiles(run(kind));
            expect(written).toEqual([]);
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "loads a matched file that imports another generated file",
      () =>
        Effect.gen(function* () {
          const project = yield* verifyProject(
            "({ modules }) => [`door read ${modules[0].exports.door.rendered}`]",
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "doors",
            reason: "door read rendered",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "runs verify for a backend with no functions",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* verifyProject(refusing);
          for (const file of ["notes.spec.ts", "notes.impl.ts"])
            yield* fs.remove(`${project.root}/confect/${file}`);
          yield* project.door(true);
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "doors",
            reason: "first refusal",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps no verify record while no section verifies",
      () =>
        Effect.gen(function* () {
          const project = yield* verifyProject(refusing);
          yield* project.run;
          const sections = yield* project.read("confect/sections.ts");
          yield* project.write(
            "confect/sections.ts",
            pipe(sections, String.replace(/, verify: .*$/m, " } } }];")),
          );
          yield* project.run;
          const found = yield* project.exists(
            "confect/_generated/verifyInputs.json",
          );
          expect(found).toBe(false);
          const writtenFiles2 = yield* Project.writtenFiles(project.run);
          expect(writtenFiles2).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "hands render and verify each function's spec as the object a matched module imports, directly or through another module, a Node group's included",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: true,
            check: "(named) => [`verified ${named}`]",
          });
          const named = {
            "permissions/direct.ts": ["notes:list", "jobs:run"],
            "permissions/indirect.ts": ["notes:list"],
          };
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason: `verified ${stringify(named)}`,
          });
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/authz.ts`,
          );
          expect(module.default).toEqual(named);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "hands render and verify each function's spec as the object a matched module imports in an incremental run",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: true,
            check:
              '(named) => named.includes("unnamed") ? [`unnamed ${named}`] : []',
          });
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const generated = `${project.root}/confect/_generated/authz.ts`;
          yield* fs.remove(generated);
          yield* project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("jobs.spec.ts"),
                },
              ],
              [],
            ),
          );
          const { module } = yield* Bundler.bundle(generated);
          expect(module.default).toEqual({
            "permissions/direct.ts": ["notes:list", "jobs:run"],
            "permissions/indirect.ts": ["notes:list"],
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "fails a section that reads a function's spec when its files cannot share one build, and still hands it their exports",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: false,
            check: "() => []",
          });
          const services = yield* ConfigProvider.fromUnknown({
            NODE_OPTIONS: "--conditions=custom",
          }).pipe(ConfigProvider.layer, Layer.build);
          const run = project
            .provide(codegenHandler)
            .pipe(Effect.provideContext(services));
          const error = yield* Effect.flip(run);
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason: expect.stringContaining(
              "codegen could not bundle the files this section matched with the spec files in one build, so a function's spec is not the object they import: NODE_OPTIONS changes Node export conditions",
            ),
          });
          const fs = yield* FileSystem.FileSystem;
          const authz = yield* fs.readFileString(
            `${project.root}/confect/authz.ts`,
          );
          yield* project.write(
            "confect/authz.ts",
            pipe(
              authz,
              String.replace(
                "functions.find((fn) => fn.spec === spec)?.path",
                "modules.length + functions.length",
              ),
            ),
          );
          yield* run;
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/authz.ts`,
          );
          expect(module.default).toEqual({
            "permissions/direct.ts": [3],
            "permissions/indirect.ts": [3],
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      [
        "a URL",
        'const { default: notes } = await import(new URL("../notes.spec.ts", import.meta.url).href);\n',
      ],
      [
        "a relative path held in a variable",
        'const target = "../notes.spec.ts";\nconst { default: notes } = await import(target);\n',
      ],
    ])(
      "fails a section that reads a function's spec when a matched module imports a spec file by %s, which codegen cannot bundle, and still hands it their exports",
      ([, imports]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: false,
            check: "() => []",
          });
          yield* project.write(
            "confect/notes.spec.ts",
            'import { FunctionSpec, GroupSpec } from "@confect/core";\nimport * as Schema from "effect/Schema";\nexport default GroupSpec.make().addFunction(FunctionSpec.publicQuery({ name: "list", returns: () => Schema.String }));\n',
          );
          yield* project.write(
            "confect/permissions/direct.ts",
            `${imports}export const included = [notes.functions.list];\n`,
          );
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason: expect.stringMatching(
              /codegen could not bundle the files this section matched with the spec files in one build, so a function's spec is not the object they import: .*permissions[\\/]direct\.ts:\d+: This "import" expression will not be bundled/s,
            ),
          });
          const authz = yield* fs.readFileString(
            `${project.root}/confect/authz.ts`,
          );
          yield* project.write(
            "confect/authz.ts",
            pipe(
              authz,
              String.replace(
                "functions.find((fn) => fn.spec === spec)?.path",
                "spec.name",
              ),
            ),
          );
          yield* project.provide(codegenHandler);
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/authz.ts`,
          );
          expect(module.default).toEqual({
            "permissions/direct.ts": ["list"],
            "permissions/indirect.ts": ["list"],
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "hands render and verify each function's spec as the object a matched module imports through a symlink in node_modules",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: false,
            check: "(named) => [`verified ${named}`]",
          });
          yield* fs.symlink(
            `${project.root}/confect`,
            `${project.root}/node_modules/linked-confect`,
          );
          yield* project.write(
            "confect/permissions/direct.ts",
            'import notes from "../../node_modules/linked-confect/notes.spec.ts";\nexport const included = [notes.functions.list];\n',
          );
          const named = {
            "permissions/direct.ts": ["notes:list"],
            "permissions/indirect.ts": ["notes:list"],
          };
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason: `verified ${stringify(named)}`,
          });
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/authz.ts`,
          );
          expect(module.default).toEqual(named);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "runs the modules render and verify match in the order each one imports them, as when each matched file was bundled on its own",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* Project.make;
          yield* fs.makeDirectory(`${project.root}/confect/permissions`);
          yield* project.write(
            "confect/app.ts",
            `import { App, Env } from "@confect/core";
import { order } from "./order";
export default App.make({ env: Env.make("host", {}), manifestSections: [{ key: "order", section: order }] });
`,
          );
          yield* project.write(
            "confect/order.ts",
            `const observed = ({ modules }) => JSON.stringify(modules.map(({ relativePath, exports }) => [relativePath, exports.observed]));
const match = (path) => path.startsWith("permissions/");
export const order = { owner: "test/order", format: 1, describe: () => null, generate: { file: "order.ts", match, render: (input) => ({ contents: \`export default \${observed(input)};\\n\`, errors: [] }), verify: { match, check: (input) => [\`verified \${observed(input)}\`] } } };
`,
          );
          yield* project.write(
            "confect/initialize.ts",
            "globalThis.__confectOrder = true;\n",
          );
          yield* project.write(
            "confect/observed.ts",
            'export const observed = globalThis.__confectOrder === true ? "initialized" : "uninitialized";\n',
          );
          yield* project.write(
            "confect/permissions/direct.ts",
            'import "../initialize";\nexport { observed } from "../observed";\n',
          );
          yield* project.write(
            "confect/permissions/indirect.ts",
            'export { observed } from "../observed";\n',
          );
          const observed = [
            ["permissions/direct.ts", "initialized"],
            ["permissions/indirect.ts", "initialized"],
          ];
          delete (globalThis as { __confectOrder?: boolean }).__confectOrder;
          const error = yield* Effect.flip(project.provide(codegenHandler));
          delete (globalThis as { __confectOrder?: boolean }).__confectOrder;
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "order",
            reason: `verified ${stringify(observed)}`,
          });
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/order.ts`,
          );
          expect(module.default).toEqual(observed);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "functionOf names the function of each spec a matched module imports, directly or through another module, in render and verify",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: true,
            check: "(named) => [`verified ${named}`]",
            lookup: "functionOf",
          });
          const named = {
            "permissions/direct.ts": ["notes:list", "jobs:run"],
            "permissions/indirect.ts": ["notes:list"],
          };
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason: `verified ${stringify(named)}`,
          });
          const { module } = yield* Bundler.bundle(
            `${project.root}/confect/_generated/authz.ts`,
          );
          expect(module.default).toEqual(named);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    const notLoaded =
      /^generate failed: Error: functionOf got the spec of "list", which is not a spec codegen loaded\. Likely causes: a module imported it in a way codegen could not bundle, such as through createRequire or a Module instance's require, an import\(\) whose path is computed or that esbuild ignored, or a package in node_modules that re-exports a spec from confect\/; or no group registers it\.$/;

    it.effect.each([
      [
        "createRequire",
        () => ({
          "confect/permissions/direct.ts":
            'import { createRequire } from "node:module";\nconst notes = createRequire(import.meta.url)("../notes.spec.ts").default;\nexport const included = [notes.functions.list];\n',
        }),
        notLoaded,
      ],
      [
        "a package in node_modules that re-exports it",
        () => ({
          "node_modules/notes-reexport/package.json":
            '{ "type": "module", "exports": "./index.mjs" }',
          "node_modules/notes-reexport/index.mjs":
            'export { default as notes } from "../../confect/notes.spec.ts";\n',
          "confect/permissions/direct.ts":
            'import { notes } from "notes-reexport";\nexport const included = [notes.functions.list];\n',
        }),
        notLoaded,
      ],
      [
        "an import() of a path esbuild cannot resolve whose failure the module handles",
        (root: string) => ({
          // Node reads a specifier that starts with a drive letter as a URL
          // scheme, so a Windows path gets a leading slash.
          "confect/permissions/direct.ts": `const { default: notes } = await import(${quote(`${pipe(root, String.startsWith("/")) ? "" : "/"}${root}/confect/notes.spec.%74s`)}).catch(() => ({ default: undefined }));\nexport const included = [notes.functions.list];\n`,
        }),
        /^generate failed: Error: codegen could not bundle the files this section matched with the spec files in one build, so a function's spec is not the object they import: .*permissions[\\/]direct\.ts:1: Importing ".*notes\.spec\.%74s" was allowed even though it could not be resolved/s,
      ],
    ] as const)(
      "functionOf refuses a spec a matched module loads through %s, naming why",
      ([, files, reason]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: false,
            check: "() => []",
            lookup: "functionOf",
          });
          const root = toPosixPath(path, project.root);
          for (const [file, contents] of Rec.toEntries({
            "confect/notes.spec.ts":
              'import { FunctionSpec, GroupSpec } from "@confect/core";\nimport * as Schema from "effect/Schema";\nexport default GroupSpec.make().addFunction(FunctionSpec.publicQuery({ name: "list", returns: () => Schema.String }));\n',
            ...files(root),
          })) {
            yield* fs.makeDirectory(path.dirname(path.join(root, file)), {
              recursive: true,
            });
            yield* fs.writeFileString(path.join(root, file), contents);
          }
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason: expect.stringMatching(reason),
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "functionOf refuses a spec no group registers, naming its function",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: false,
            check: "() => []",
            lookup: "functionOf",
          });
          yield* project.write(
            "confect/permissions/direct.ts",
            'import { FunctionSpec } from "@confect/core";\nimport * as Schema from "effect/Schema";\nexport const included = [FunctionSpec.publicQuery({ name: "orphan", returns: () => Schema.String })];\n',
          );
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason: expect.stringMatching(
              /^generate failed: Error: functionOf got the spec of "orphan", which is not a spec codegen loaded\. Likely causes: .*; or no group registers it\.$/,
            ),
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    const registeredTwice = (stage: "render" | "verify" | "functions") =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const project = yield* Project.make;
        const root = toPosixPath(path, project.root);
        const lookup =
          "(input) => input.modules.flatMap(({ exports }) => exports.included.map((spec) => input.functionOf(spec).path))";
        const listed = "(input) => input.functions.map((fn) => fn.path).sort()";
        for (const [file, contents] of Rec.toEntries({
          "confect/app.ts": `import { App, Env } from "@confect/core";
import { dup } from "./dup";
export default App.make({ env: Env.make("host", {}), manifestSections: [{ key: "dup", section: dup }] });
`,
          "confect/dup.ts": `const match = (path) => path.startsWith("permissions/");
const lookup = ${lookup};
const listed = ${listed};
export const dup = { owner: "test/dup", format: 1, describe: () => null, generate: { file: "dup.json", match, render: (input) => ({ contents: JSON.stringify(${stage === "render" ? "lookup" : "listed"}(input)), errors: [] }), verify: { match: ${stage === "verify" ? "match" : "() => false"}, check: lookup } } };
`,
          "confect/mirror.spec.ts":
            'import { GroupSpec } from "@confect/core";\nimport notes from "./notes.spec";\nexport default GroupSpec.make().addFunction(notes.functions.list);\n',
          "confect/mirror.impl.ts": `import { FunctionImpl, GroupImpl } from "@confect/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import databaseSchema from "./_generated/schema";
import mirror from "./mirror.spec";
const list = FunctionImpl.make(databaseSchema, mirror, "list", () => Effect.succeed([]));
export default GroupImpl.make(databaseSchema, mirror).pipe(Layer.provide(list), GroupImpl.finalize);
`,
          "confect/permissions/direct.ts":
            'import notes from "../notes.spec";\nexport const included = [notes.functions.list];\n',
        })) {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), {
            recursive: true,
          });
          yield* fs.writeFileString(path.join(root, file), contents);
        }
        return project;
      });

    const ambiguous =
      'functionOf got the spec of "list", which is registered at 2 paths: "mirror:list", "notes:list"\\. A spec must be registered once for codegen to name its function\\.';

    it.effect.each([
      ["render", `generate failed: Error: ${ambiguous}`],
      ["verify", `verify failed: Error: ${ambiguous}`],
    ] as const)(
      "functionOf throws naming every path when one spec is registered in two groups, in %s",
      ([stage, reason]) =>
        Effect.gen(function* () {
          const project = yield* registeredTwice(stage);
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "dup",
            reason: expect.stringMatching(new RegExp(`^${reason}$`)),
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "functions lists a spec registered in two groups once for each registration",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* registeredTwice("functions");
          yield* project.provide(codegenHandler);
          const generated = yield* fs.readFileString(
            path.join(project.root, "confect/_generated/dup.json"),
          );
          expect(generated).toBe('["mirror:list","notes:list"]');
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "functionOf throws why when a section's files cannot share one build",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: false,
            check: "() => []",
            lookup: "functionOf",
          });
          const services = yield* ConfigProvider.fromUnknown({
            NODE_OPTIONS: "--conditions=custom",
          }).pipe(ConfigProvider.layer, Layer.build);
          const error = yield* Effect.flip(
            project
              .provide(codegenHandler)
              .pipe(Effect.provideContext(services)),
          );
          expect(error).toMatchObject({
            _tag: "InvalidManifestSectionError",
            sectionKey: "authz",
            reason:
              "generate failed: Error: codegen could not bundle the files this section matched with the spec files in one build, so a function's spec is not the object they import: NODE_OPTIONS changes Node export conditions; individual builds preserve native resolution.",
          });
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["render", "verify"] as const)(
      "names the matched file whose package throws as it initializes, and records that file's imports, when %s loads it, as when each matched file was bundled on its own",
      (stage) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const loaded = '(file) => file === "a.ts" || file === "b.ts"';
          for (const [file, contents] of Rec.toEntries({
            "confect/app.ts": `import { App, Env } from "@confect/core";
import { late } from "./late";
export default App.make({ env: Env.make("host", {}), manifestSections: [{ key: "late", section: late }] });
`,
            "confect/late.ts": `export const late = { owner: "test/late", format: 1, describe: () => null, generate: { file: "late.json", match: ${stage === "render" ? loaded : "() => false"}, render: () => ({ contents: "{}", errors: [] }), verify: { match: ${stage === "verify" ? loaded : "() => false"}, check: () => [] } } };
`,
            "confect/a.ts": 'export const value = "a";\n',
            "confect/b.ts": 'export { value } from "./helper";\n',
            "confect/helper.ts": 'export { value } from "late-package";\n',
            "node_modules/late-package/package.json":
              '{ "type": "module", "exports": "./index.mjs" }',
            "node_modules/late-package/index.mjs":
              'throw new Error("late package failed");\nexport const value = "never";\n',
          })) {
            yield* fs.makeDirectory(
              path.dirname(path.join(project.root, file)),
              { recursive: true },
            );
            yield* fs.writeFileString(path.join(project.root, file), contents);
          }
          const error = yield* Effect.flip(project.provide(codegenHandler));
          expect(error).toMatchObject({
            _tag: "ImportFailedError",
            file: "confect/b.ts",
          });
          const inputs = yield* fs.readFileString(
            path.join(
              project.root,
              "confect/_generated",
              stage === "render" ? "sectionInputs.json" : "verifyInputs.json",
            ),
          );
          expect(inputs).toBe('["a.ts","b.ts","helper.ts"]');
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "leaves generated output unchanged while no section generates",
      () =>
        Effect.gen(function* () {
          const project = yield* sectionProject("undefined");
          yield* project.withoutGenerate;
          yield* project.write("confect/billing/log.ts", "export {};\n");
          yield* project.run;
          yield* project.write("confect/fees/log.ts", "export {};\n");
          const writtenFiles2 = yield* Project.writtenFiles(project.run);
          expect(writtenFiles2).toEqual([]);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);

const initProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* declarationProject;
  yield* fs.makeDirectory(path.join(project.root, "components/email/convex"), {
    recursive: true,
  });
  yield* project.write(
    "components/email/convex/convex.config.ts",
    `import { defineComponent } from "convex/server";
export default defineComponent("email");
`,
  );
  const mountsFile = (
    mounts: ReadonlyArray<readonly [name: string, exported: string]>,
  ) => `import { Component, FunctionSpec, Mount, Ref } from "@confect/core";
import * as Schema from "effect/Schema";
const init = Ref.make("install", FunctionSpec.internalMutation({ name: "init", args: () => ({ fromName: Schema.String }), returns: () => Schema.Null }));
const Email = Component.make("email", { init, client: (native: unknown) => native });
${Array.join(
  Array.map(
    mounts,
    ([name, exported]) =>
      `export const ${exported} = Mount.make(Email, { name: "${name}", args: { fromName: "School office" } });\n`,
  ),
  "",
)}`;
  const mountFile = (name: string, exported: string) =>
    mountsFile([[name, exported]]);
  yield* project.write(
    "confect/bulkEmail.ts",
    mountFile("bulkEmail", "BulkEmail"),
  );
  const original = yield* project.read("confect/app.ts");
  yield* project.write(
    "confect/app.ts",
    pipe(
      withMount(
        original,
        "email",
        "../components/email/convex/convex.config",
        "BulkEmail",
      ),
      String.replace(
        'import env from "./env";',
        'import env from "./env";\nimport { BulkEmail } from "./bulkEmail";',
      ),
    ),
  );
  return { ...project, original, mountFile, mountsFile };
});

const expectedDeploy = (
  nested: boolean,
) => `// Generated by \`confect codegen\` from confect/app.ts. Do not edit.
import { MountInit } from "@confect/server";
import { BulkEmail as mount0 } from "../confect/bulkEmail.js";

export const steps = MountInit.mutation([
  { mount: mount0, nested: ${nested} },
]);
`;

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with mounts a push initialises",
  (it) => {
    it.effect(
      "lists each mount whose component declares init, from its mount file",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
          const writtenFiles2 = yield* Project.writtenFiles(project.run);
          expect(writtenFiles2).toEqual([]);
          yield* project.write("confect/app.ts", project.original);
          yield* project.run;
          const found = yield* project.exists("convex/confectDeploy.ts");
          expect(found).toBe(false);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "marks a mount whose component has its own deploy module as nested",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "components/email/convex/confectDeploy.ts",
            expectedDeploy(false),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(true));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports each mount under its own name, whatever its file exports",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/bulkEmail.ts",
            project.mountFile("bulkEmail", "MountInit"),
          );
          yield* project.write(
            "confect/transactionalEmail.ts",
            project.mountFile("transactionalEmail", "MountInit"),
          );
          yield* project.write(
            "confect/noticeEmail.ts",
            pipe(
              project.mountFile("noticeEmail", "Notice"),
              String.replace("export const Notice =", "export default"),
            ),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'import { BulkEmail } from "./bulkEmail";',
                Array.join(
                  [
                    'import { MountInit as BulkEmail } from "./bulkEmail";',
                    'import { MountInit as TransactionalEmail } from "./transactionalEmail";',
                    'import NoticeEmail from "./noticeEmail";',
                  ],
                  "\n",
                ),
              ),
              String.replace(
                "    BulkEmail,",
                "    BulkEmail,\n    TransactionalEmail,\n    NoticeEmail,",
              ),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(
            `// Generated by \`confect codegen\` from confect/app.ts. Do not edit.
import { MountInit } from "@confect/server";
import { MountInit as mount0 } from "../confect/bulkEmail.js";
import { MountInit as mount1 } from "../confect/transactionalEmail.js";
import { default as mount2 } from "../confect/noticeEmail.js";

export const steps = MountInit.mutation([
  { mount: mount0, nested: false },
  { mount: mount1, nested: false },
  { mount: mount2, nested: false },
]);
`,
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["confectDeploy", "confectHealth"])(
      "refuses a group that would write convex/%s.ts, before writing anything",
      (name) =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(`confect/${name}.spec.ts`, Project.spec);
          yield* project.write(
            `confect/${name}.impl.ts`,
            pipe(
              Project.impl,
              String.replace("./notes.spec", `./${name}.spec`),
            ),
          );
          const writtenFiles2 = yield* Project.writtenFiles(
            project.run.pipe(Effect.ignore),
          );
          expect(writtenFiles2).toEqual([]);
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidDeclarationError",
            declarationPath: `confect/${name}.spec.ts`,
          });
          expect(`${Reflect.get(error, "reason")}`).toContain(
            "Rename the group",
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["confectDeploy", "confectHealth"])(
      "removes a nested %s group's module once its files are deleted",
      (name) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* initProject;
          yield* fs.makeDirectory(path.join(project.root, "confect/jobs"));
          yield* project.write(
            `confect/jobs/${name}.spec.ts`,
            pipe(Project.spec, String.replace("./_generated", "../_generated")),
          );
          yield* project.write(
            `confect/jobs/${name}.impl.ts`,
            pipe(
              Project.impl,
              String.replaceAll("./_generated", "../_generated"),
              String.replace("./notes.spec", `./${name}.spec`),
            ),
          );
          yield* project.run;
          const found = yield* project.exists(`convex/jobs/${name}.ts`);
          expect(found).toBe(true);
          yield* fs.remove(
            path.join(project.root, `confect/jobs/${name}.spec.ts`),
          );
          yield* fs.remove(
            path.join(project.root, `confect/jobs/${name}.impl.ts`),
          );
          yield* project.run;
          const found2 = yield* project.exists(`convex/jobs/${name}.ts`);
          expect(found2).toBe(false);
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
          const healthExists = yield* project.exists("convex/confectHealth.ts");
          expect(healthExists).toBe(true);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "lists init mounts from one root file named after neither of them",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* project.write(
            "confect/components.ts",
            project.mountsFile([
              ["transactionalEmail", "TransactionalEmail"],
              ["bulkEmail", "BulkEmail"],
            ]),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'import { BulkEmail } from "./bulkEmail";',
                'import { BulkEmail, TransactionalEmail } from "./components";',
              ),
              String.replace(
                "    BulkEmail,",
                "    TransactionalEmail,\n    BulkEmail,",
              ),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(
            `// Generated by \`confect codegen\` from confect/app.ts. Do not edit.
import { MountInit } from "@confect/server";
import { TransactionalEmail as mount0 } from "../confect/components.js";
import { BulkEmail as mount1 } from "../confect/components.js";

export const steps = MountInit.mutation([
  { mount: mount0, nested: false },
  { mount: mount1, nested: false },
]);
`,
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "finds a mount's root file through a symlinked project directory",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* initProject;
          const link = yield* Effect.acquireRelease(
            fs
              .symlink(project.root, `${project.root}-link`)
              .pipe(Effect.as(`${project.root}-link`)),
            (created) => Effect.orDie(fs.remove(created)),
          );
          yield* codegenHandler.pipe(
            Effect.provideService(ProjectRoot, { get: Effect.succeed(link) }),
            Effect.provideService(ConfectDirectory, {
              get: Effect.succeed(path.join(link, "confect")),
            }),
            Effect.provideService(ConvexDirectory, {
              get: Effect.succeed(path.join(link, "convex")),
            }),
          );
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "reads no root file that app.ts does not import",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/stale.ts",
            project.mountFile("bulkEmail", "Stale"),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "runs no root file that app.ts imports only through an uncalled import()",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/lazy.ts",
            'throw new Error("LAZY_NOT_CALLED");\nexport {};\n',
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            `${app}export const loadLater = () => import("./lazy");\n`,
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "initialises a root helper in a cycle with the mount file in the app's order",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/cycle.ts",
            `import "./bulkEmail";
const ready = true;
export function fromName() {
  if (!ready) throw new Error("CYCLE_ENTRY_ORDER");
  return "School office";
}
`,
          );
          yield* project.write(
            "confect/bulkEmail.ts",
            pipe(
              project.mountFile("bulkEmail", "BulkEmail"),
              String.replace(
                'import * as Schema from "effect/Schema";',
                'import * as Schema from "effect/Schema";\nimport { fromName } from "./cycle";',
              ),
              String.replace(
                'fromName: "School office"',
                "fromName: fromName()",
              ),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "ignores a root JSON file that app.ts imports",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/settings.json",
            '{ "fromName": "School office" }\n',
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            `import settings from "./settings.json";\n${app}export const fromName = settings.fromName;\n`,
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports a root file that links outside confect by its name in confect",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* project.write(
            "realEmail.ts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* fs.symlink(
            "../realEmail.ts",
            `${project.root}/confect/bulkEmail.ts`,
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "collects a mount from an outside symlink whose root name differs from the mount",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* fs.makeDirectory(`${project.root}/shared`);
          yield* project.write(
            "shared/components.ts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* fs.symlink(
            "../shared/components.ts",
            `${project.root}/confect/components.ts`,
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace('from "./bulkEmail";', 'from "./components";'),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(
            pipe(
              expectedDeploy(false),
              String.replace(
                "../confect/bulkEmail.js",
                "../confect/components.js",
              ),
            ),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports a root file that links to another root file by the name app.ts imports",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* project.write(
            "confect/realEmail.ts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* fs.symlink(
            "./realEmail.ts",
            `${project.root}/confect/bulkEmail.ts`,
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports a linked root file named after no mount by the name app.ts imports",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* project.write(
            "confect/zEmail.ts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          yield* fs.symlink("./zEmail.ts", `${project.root}/confect/aEmail.ts`);
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace('from "./bulkEmail";', 'from "./zEmail";'),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(
            pipe(
              expectedDeploy(false),
              String.replace("../confect/bulkEmail.js", "../confect/zEmail.js"),
            ),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports a root file that links to an earlier-named root file by the name app.ts imports",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* project.write(
            "confect/aEmail.ts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* fs.symlink(
            "./aEmail.ts",
            `${project.root}/confect/bulkEmail.ts`,
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports a linked root file by the name app.ts imports through a path alias",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* project.write(
            "tsconfig.json",
            '{"compilerOptions":{"moduleResolution":"Bundler","paths":{"@/*":["./confect/*"]}}}',
          );
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* project.write(
            "confect/aEmail.ts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          yield* fs.symlink("./aEmail.ts", `${project.root}/confect/zEmail.ts`);
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace('from "./bulkEmail";', 'from "@/zEmail";'),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(
            pipe(
              expectedDeploy(false),
              String.replace("../confect/bulkEmail.js", "../confect/zEmail.js"),
            ),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps a root file's own bindings whatever they are named",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/bulkEmail.ts",
            `${project.mountFile("bulkEmail", "BulkEmail")}const __confectRootModule = "user";
const __confectRecord = "user";
const __confectExports = "user";
const Symbol = "user";
const globalThis = "user";
export const bindings = [__confectRootModule, __confectRecord, __confectExports, Symbol, globalThis];
`,
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      "const \\u0072ecord = 1;",
      'const \\u005f_confectRecord = "user";',
      'const \\u005f_confectExports = "user";',
    ])(
      "keeps a root file's Unicode-escaped binding (%s)",
      (binding) =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/bulkEmail.ts",
            `${project.mountFile("bulkEmail", "BulkEmail")}${binding}\n`,
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "imports a mount from a .mts root file by its .mjs name",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* project.write(
            "confect/bulkEmail.mts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace('from "./bulkEmail";', 'from "./bulkEmail.mjs";'),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(
            pipe(
              expectedDeploy(false),
              String.replace(
                "../confect/bulkEmail.js",
                "../confect/bulkEmail.mjs",
              ),
            ),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps apart two codegens that run at once under the same seed",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fromComponents = Effect.gen(function* () {
            const project = yield* initProject;
            yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
            yield* project.write(
              "confect/components.ts",
              project.mountFile("bulkEmail", "BulkEmail"),
            );
            const app = yield* project.read("confect/app.ts");
            yield* project.write(
              "confect/app.ts",
              pipe(
                app,
                String.replace('from "./bulkEmail";', 'from "./components";'),
              ),
            );
            return project;
          });
          const projects = [yield* fromComponents, yield* fromComponents];
          yield* Effect.all(
            Array.map(projects, (project) =>
              project.run.pipe(Random.withSeed("one seed")),
            ),
            { concurrency: "unbounded" },
          );
          for (const project of projects) {
            const confectDeploy = yield* project.read(
              "convex/confectDeploy.ts",
            );
            expect(confectDeploy).toBe(
              pipe(
                expectedDeploy(false),
                String.replace(
                  "../confect/bulkEmail.js",
                  "../confect/components.js",
                ),
              ),
            );
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "falls back to confect/<name>.ts for a mount app.ts loads from a computed path",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'import { BulkEmail } from "./bulkEmail";',
                'const file = "./bulkEmail.ts";\nconst { BulkEmail } = await import(file);',
              ),
            ),
          );
          yield* project.run;
          const confectDeploy = yield* project.read("convex/confectDeploy.ts");
          expect(confectDeploy).toBe(expectedDeploy(false));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses a mount with init that no root file of confect exports",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* initProject;
          yield* fs.remove(`${project.root}/confect/bulkEmail.ts`);
          yield* fs.makeDirectory(`${project.root}/confect/mounts`);
          yield* project.write(
            "confect/mounts/bulkEmail.ts",
            project.mountFile("bulkEmail", "BulkEmail"),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'from "./bulkEmail";',
                'from "./mounts/bulkEmail";',
              ),
            ),
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidDeclarationError",
            declarationPath: "confect/app.ts",
          });
          expect(Reflect.get(error, "reason")).toBe(
            "the mount bulkEmail runs at every push, so export it from a file directly in confect/ that app.ts imports, or from confect/bulkEmail.ts.",
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "refuses a mount with init that two root files export, naming both",
      () =>
        Effect.gen(function* () {
          const project = yield* initProject;
          yield* project.write(
            "confect/components.ts",
            project.mountsFile([
              ["transactionalEmail", "TransactionalEmail"],
              ["bulkEmail", "Duplicate"],
            ]),
          );
          const app = yield* project.read("confect/app.ts");
          yield* project.write(
            "confect/app.ts",
            pipe(
              app,
              String.replace(
                'import { BulkEmail } from "./bulkEmail";',
                'import { BulkEmail } from "./bulkEmail";\nimport { TransactionalEmail } from "./components";',
              ),
              String.replace(
                "    BulkEmail,",
                "    BulkEmail,\n    TransactionalEmail,",
              ),
            ),
          );
          const error = yield* Effect.flip(project.run);
          expect(error).toMatchObject({
            _tag: "InvalidDeclarationError",
            declarationPath: "confect/app.ts",
          });
          const reason = `${Reflect.get(error, "reason")}`;
          expect(reason).toContain("the mount bulkEmail");
          expect(reason).toContain("confect/bulkEmail.ts");
          expect(reason).toContain("confect/components.ts");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);

const plainCrons =
  'import crons from "../confect/crons.js";\n\nexport default crons.convexCronJobs;\n';

const wrappedCrons = (keys: ReadonlyArray<string>) =>
  `// Generated by \`confect codegen\` from confect/crons.ts. Do not edit.\nimport type { CronJobs } from "@confect/server";\n${Array.join(
    Array.map(
      keys,
      (key, index) =>
        `import { crons as wrap${index} } from "../confect/_generated/${key}.js";\n`,
    ),
    "",
  )}import crons from "../confect/crons.js";\n\nconst wraps: ReadonlyArray<(crons: CronJobs.CronJobs) => CronJobs.CronJobs> = [${Array.join(
    Array.map(keys, (_, index) => `wrap${index}`),
    ", ",
  )}];\n\nexport default wraps.reduce<CronJobs.CronJobs>((jobs, wrap) => wrap(jobs), crons).convexCronJobs;\n`;

/**
 * The declaration project with `confect/crons.ts` and two sections, `authz`
 * then `audit`, each writing a `crons` wrapper from `wrappers`. `wrap` sets
 * which of them declare `wrapsCrons` and, optionally, which are declared and in
 * what order.
 */
const cronsProject = (
  wrappers: { readonly authz: string; readonly audit: string } = {
    authz: '() => ({ convexCronJobs: "authz" })',
    audit: '(jobs) => ({ convexCronJobs: jobs.convexCronJobs + "+audit" })',
  },
) =>
  Effect.gen(function* () {
    const project = yield* declarationProject;
    const app = yield* project.read("confect/app.ts");
    yield* project.write("confect/app.ts", declaring(app));
    yield* project.write(
      "confect/crons.ts",
      'import { CronJobs } from "@confect/server";\nexport default CronJobs.make();\n',
    );
    const section = (key: keyof typeof wrappers, wraps: boolean) =>
      `{ key: "${key}", section: { owner: "test/${key}", format: 1, describe: () => null, generate: { file: "${key}.ts", match: () => false, render: () => ({ contents: ${quote(`export const crons = ${wrappers[key]};\n`)}, errors: [] })${wraps ? ", wrapsCrons: true" : ""} } } }`;
    const wrap = (
      wraps: ReadonlyArray<keyof typeof wrappers>,
      declared: ReadonlyArray<keyof typeof wrappers> = ["authz", "audit"],
    ) =>
      project.write(
        "confect/sections.ts",
        `export const manifestSections = [${Array.join(
          Array.map(declared, (key) => section(key, wraps.includes(key))),
          ", ",
        )}];\n`,
      );
    yield* wrap([]);
    const entry = Bundler.bundle(`${project.root}/convex/crons.ts`).pipe(
      Effect.map(({ module }): unknown => module.default),
    );
    return { ...project, wrap, entry };
  });

layer(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer))(
  "codegenHandler with sections that wrap crons",
  (it) => {
    it.effect(
      "passes crons through each wrapping section in declared order, and writes the plain entry once none wraps",
      () =>
        Effect.gen(function* () {
          const project = yield* cronsProject();
          yield* project.run;
          const plain = yield* project.read("convex/crons.ts");
          expect(plain).toBe(plainCrons);
          yield* project.wrap(["authz", "audit"]);
          yield* project.run;
          const wrapped = yield* project.read("convex/crons.ts");
          expect(wrapped).toBe(
            '// Generated by `confect codegen` from confect/crons.ts. Do not edit.\nimport type { CronJobs } from "@confect/server";\nimport { crons as wrap0 } from "../confect/_generated/authz.js";\nimport { crons as wrap1 } from "../confect/_generated/audit.js";\nimport crons from "../confect/crons.js";\n\nconst wraps: ReadonlyArray<(crons: CronJobs.CronJobs) => CronJobs.CronJobs> = [wrap0, wrap1];\n\nexport default wraps.reduce<CronJobs.CronJobs>((jobs, wrap) => wrap(jobs), crons).convexCronJobs;\n',
          );
          const deployed = yield* project.entry;
          expect(deployed).toBe("authz+audit");
          yield* project.wrap([]);
          yield* project.run;
          const unwrapped = yield* project.read("convex/crons.ts");
          expect(unwrapped).toBe(plainCrons);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rewrites crons.ts on an incremental update when a section starts or stops wrapping",
      () =>
        Effect.gen(function* () {
          const project = yield* cronsProject();
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          const update = project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("notes.spec.ts"),
                },
              ],
              [],
            ),
          );
          yield* project.wrap(["audit"]);
          yield* update;
          const wrapped = yield* project.read("convex/crons.ts");
          expect(wrapped).toContain(
            'import { crons as wrap0 } from "../confect/_generated/audit.js";',
          );
          yield* project.wrap([]);
          yield* update;
          const unwrapped = yield* project.read("convex/crons.ts");
          expect(unwrapped).toBe(plainCrons);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rewrites its own crons.ts when the wrapping sections swap order or one is removed",
      () =>
        Effect.gen(function* () {
          const project = yield* cronsProject();
          yield* project.wrap(["authz", "audit"]);
          yield* project.run;
          yield* project.wrap(["authz", "audit"], ["audit", "authz"]);
          yield* project.run;
          const swapped = yield* project.read("convex/crons.ts");
          expect(swapped).toContain(
            'import { crons as wrap0 } from "../confect/_generated/audit.js";\nimport { crons as wrap1 } from "../confect/_generated/authz.js";\nimport crons',
          );
          yield* project.wrap(["audit"], ["audit"]);
          yield* project.run;
          const removed = yield* project.read("convex/crons.ts");
          expect(removed).toContain(
            'import { crons as wrap0 } from "../confect/_generated/audit.js";\nimport crons',
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rewrites on a full run the crons.ts an incremental update wrapped, once that section is removed",
      () =>
        Effect.gen(function* () {
          const project = yield* cronsProject();
          const { snapshot } = yield* project.provide(generateWithSnapshot);
          yield* project.wrap(["audit"]);
          yield* project.provide(
            updateDeclarations(
              snapshot,
              [
                {
                  _tag: "Spec",
                  relativePath: SpecModulePath.make("notes.spec.ts"),
                },
              ],
              [],
            ),
          );
          yield* project.wrap([], ["authz"]);
          yield* project.run;
          const unwrapped = yield* project.read("convex/crons.ts");
          expect(unwrapped).toBe(plainCrons);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rewrites a crons.ts whose wrappers are reordered or no longer wrap to this run's wrappers",
      () =>
        Effect.gen(function* () {
          const project = yield* cronsProject();
          yield* project.wrap(["authz", "audit"]);
          yield* project.run;
          yield* project.write(
            "convex/crons.ts",
            wrappedCrons(["audit", "authz"]),
          );
          yield* project.wrap(["authz"]);
          yield* project.run;
          const rewritten = yield* project.read("convex/crons.ts");
          expect(rewritten).toBe(wrappedCrons(["authz"]));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each<{ keys: ReadonlyArray<"authz" | "audit"> }>([
      { keys: ["authz"] },
      { keys: ["authz", "audit"] },
    ])(
      "rewrites the crons.ts that @gaganref/confect-cli 10.6.0-fork.12 wrote over $keys to the current line",
      ({ keys }) =>
        Effect.gen(function* () {
          const project = yield* cronsProject();
          yield* project.wrap(keys);
          yield* project.run;
          yield* project.write(
            "convex/crons.ts",
            pipe(
              wrappedCrons(keys),
              String.replace(
                "wraps.reduce<CronJobs.CronJobs>(",
                "wraps.reduce(",
              ),
            ),
          );
          yield* project.run;
          const rewritten = yield* project.read("convex/crons.ts");
          expect(rewritten).toBe(wrappedCrons(keys));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rewrites its own crons.ts after confect/_generated is deleted and the wrapping sections change",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* cronsProject();
          yield* project.wrap(["authz", "audit"]);
          yield* project.run;
          yield* fs.remove(`${project.root}/confect/_generated`, {
            recursive: true,
          });
          yield* project.wrap(["audit"], ["audit", "authz"]);
          yield* project.run;
          const rewritten = yield* project.read("convex/crons.ts");
          expect(rewritten).toBe(wrappedCrons(["audit"]));
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "fails to load the generated crons entry when a wrapping section throws",
      () =>
        Effect.gen(function* () {
          const project = yield* cronsProject({
            authz: '() => { throw new Error("unchecked cron"); }',
            audit: "(jobs) => jobs",
          });
          yield* project.wrap(["authz"]);
          yield* project.run;
          const cause = yield* project.entry.pipe(
            Effect.match({
              onFailure: (error) => error.cause,
              onSuccess: () => undefined,
            }),
          );
          expect(cause).toHaveProperty(
            "message",
            expect.stringContaining("unchecked cron"),
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);
