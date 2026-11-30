import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { quote } from "@confect/cli/Json";
import * as Project from "./Project";

const success = "Generated files are up-to-date";

const stale = "Prepared output may be stale. Save an input to retry.";
const terminal = /Generated files are up-to-date|Prepared output may be stale/;
const sectionInput = "confect/section-input.ts";
const sectionValue = (value: string) =>
  `export const value = ${quote(value)};\n`;

const sectionProject = Effect.fnUntraced(function* (
  matchedFile = "section-input.ts",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* Project.make;
  yield* project.write(
    "confect/app.ts",
    'import { App, Env } from "@confect/core";\nimport { section } from "./section";\nexport default App.make({ env: Env.make("host", {}), manifestSections: [{ key: "values", section }] });',
  );
  yield* project.write(
    "confect/section.ts",
    `export const section = {
  owner: "test/values", format: 1, describe: () => null,
  generate: {
    file: "values.ts",
    match: (path) => path === ${quote(matchedFile)},
    render: ({ modules }) => ({
      contents: "export default " + JSON.stringify(modules.map(({ exports }) => exports.value)) + ";\\n",
      errors: [],
    }),
  },
};`,
  );
  const configurePreparation = Effect.fnUntraced(function* (
    input = sectionInput,
  ) {
    yield* project.write(
      "package.json",
      '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
    );
    yield* project.write(
      "prepare.cjs",
      `const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const source = ${quote(input)};
const value = existsSync(source) ? readFileSync(source, "utf8").match(/"(.*)"/)[1] : "absent";
appendFileSync("prepare.log", value + "\\n");
console.log("read preparation input: " + value);
const timer = setInterval(() => {
  if (existsSync("release-" + value)) clearInterval(timer);
}, 10);`,
    );
  });
  return {
    ...project,
    configurePreparation,
    recordedInputs: fs.readFileString(
      path.join(project.root, "confect/_generated/sectionInputs.json"),
    ),
    runs: fs.readFileString(path.join(project.root, "prepare.log")),
    values: fs.readFileString(
      path.join(project.root, "confect/_generated/values.ts"),
    ),
  };
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "built confect dev",
  (it) => {
    it.effect(
      "reruns preparation when a watched input changes after it was read",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "confect/settings.ts",
            'export const name = "first";',
          );
          yield* project.write(
            "confect/notes.spec.ts",
            'import "./settings";\n' + Project.spec,
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const name = readFileSync("confect/settings.ts", "utf8").match(/"(.*)"/)[1];
appendFileSync("prepare.log", name + "\\n");
console.log("read settings: " + name);
const timer = setInterval(() => {
  if (!existsSync("settings-saved")) return;
  clearInterval(timer);
  writeFileSync("confect/prepared.spec.ts", ${quote(Project.spec)}.replace('"list"', '"' + name + '"'));
  writeFileSync("confect/prepared.impl.ts", ${quote(pipe(Project.impl, Str.replace('"./notes.spec"', '"./prepared.spec"')))}.replace('"list"', '"' + name + '"'));
}, 10);`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor("read settings: first");
          yield* project.write(
            "confect/settings.ts",
            'export const name = "second";',
          );
          yield* project.write("settings-saved", "");
          yield* watching.waitFor(
            "Prepared output may be stale. Save an input to retry.",
          );
          const files = yield* project.generatedFiles;
          expect(files[path.join("convex", "prepared.ts")]).toContain(
            "export const second",
          );
          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("first\nsecond\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "generates prepared source and a different spec saved during preparation in one sync",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
appendFileSync("prepare.log", "ran\\n");
console.log("waiting for spec save");
const timer = setInterval(() => {
  if (!existsSync("spec-saved")) return;
  clearInterval(timer);
  writeFileSync("confect/prepared.spec.ts", ${quote(Project.spec)});
  writeFileSync("confect/prepared.impl.ts", ${quote(pipe(Project.impl, Str.replace('"./notes.spec"', '"./prepared.spec"')))});
}, 10);`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor("waiting for spec save");
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(Project.spec, Str.replace('name: "list"', 'name: "saved"')),
          );
          yield* project.write(
            "confect/notes.impl.ts",
            pipe(Project.impl, Str.replace('"list"', '"saved"')),
          );
          yield* project.write("spec-saved", "");
          yield* watching.waitFor(success);
          yield* Effect.sleep("1 second");
          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("ran\nran\n");
          const files = yield* project.generatedFiles;
          expect(files[path.join("convex", "prepared.ts")]).toContain(
            "export const list",
          );
          expect(files[path.join("convex", "notes.ts")]).toContain(
            "export const saved",
          );
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([false, true])(
      "rechecks a spec discovered during preparation (edit during retry: %s)",
      (editDuringRetry) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const source = "confect/discovered.spec.ts";
const value = existsSync(source)
  ? readFileSync(source, "utf8").match(/name: "(.*)"/)[1]
  : "absent";
writeFileSync("prepared-value.txt", value);
console.log("read new spec: " + value);
const timer = setInterval(() => {
  if (!existsSync("release-" + value)) return;
  clearInterval(timer);
}, 10);`,
          );
          const writeGroup = (name: string) =>
            project
              .write(
                "confect/discovered.spec.ts",
                pipe(Project.spec, Str.replace('"list"', quote(name))),
              )
              .pipe(
                Effect.andThen(
                  project.write(
                    "confect/discovered.impl.ts",
                    pipe(
                      Project.impl,
                      Str.replace('"./notes.spec"', '"./discovered.spec"'),
                      Str.replace('"list"', quote(name)),
                    ),
                  ),
                ),
              );
          const watching = yield* project.start("dev");
          yield* watching.waitFor("read new spec: absent");
          yield* writeGroup("two");
          if (editDuringRetry) {
            // Force a retry on the previous head too, to exercise its second snapshot.
            yield* project.write(
              "confect/notes.spec.ts",
              Project.spec + "// edited\n",
            );
          } else {
            yield* project.write("release-two", "");
          }
          yield* project.write("release-absent", "");
          if (editDuringRetry) {
            yield* watching.waitFor("read new spec: two");
            yield* writeGroup("three");
            yield* project.write("release-two", "");
          }
          yield* watching.waitFor(
            /Generated files are up-to-date|Prepared output may be stale/,
          );
          const value = yield* fs.readFileString(
            path.join(project.root, "prepared-value.txt"),
          );
          expect(value).toBe("two");
          const files = yield* project.generatedFiles;
          const output = yield* Ref.get(watching.output);
          if (editDuringRetry) {
            expect(files[path.join("convex", "discovered.ts")]).toContain(
              "export const three",
            );
            expect(
              pipe(
                output,
                Str.trimEnd,
                Str.endsWith(
                  "Prepared output may be stale. Save an input to retry.",
                ),
              ),
              output,
            ).toBe(true);
            expect(output).not.toContain(success);
          } else {
            expect(files[path.join("convex", "discovered.ts")]).toContain(
              "export const two",
            );
            expect(output).toContain(success);
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([
      { input: sectionInput, before: "one", after: "absent" },
      { input: "confect/helper.ts", before: "absent", after: "two" },
    ])(
      "retries after a presence change to $input before its discovery",
      ({ input, before, after }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* sectionProject();
          yield* project.configurePreparation(input);
          if (before !== "absent") {
            yield* project.write(input, sectionValue(before));
          }
          const watching = yield* project.start("dev");
          yield* watching.waitFor(`read preparation input: ${before}`);
          if (after === "absent") {
            yield* fs.remove(path.join(project.root, input));
          } else {
            yield* project.write(input, sectionValue(after));
          }
          yield* project.write(`release-${after}`, "");
          yield* project.write(`release-${before}`, "");
          yield* watching.waitFor(terminal);

          const runs = yield* project.runs;
          const values = yield* project.values;
          expect(runs).toBe(`${before}\n${after}\n`);
          expect(values).toContain("export default [];");
          const output = yield* Ref.get(watching.output);
          expect(output).toContain(success);
          expect(output).not.toContain(stale);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    // Windows does not allow a colon in a file name.
    it.effect.skipIf(process.platform === "win32")(
      "regenerates a section after saving a recorded input with a colon in its name",
      () =>
        Effect.gen(function* () {
          const input = "a:input.ts";
          const project = yield* sectionProject(input);
          yield* project.write(`confect/${input}`, sectionValue("one"));
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          const recorded = yield* project.recordedInputs;
          const initialValues = yield* project.values;
          expect(recorded).toContain(quote(input));
          expect(initialValues).toContain('export default ["one"];');

          yield* project.write(`confect/${input}`, sectionValue("two"));
          yield* watching.waitFor(success);
          const updatedValues = yield* project.values;
          expect(updatedValues).toContain('export default ["two"];');
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "retries preparation after saving the target of a recorded section input symlink",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* sectionProject();
          yield* project.write("shared.ts", sectionValue("one"));
          yield* fs.symlink(
            "../shared.ts",
            path.join(project.root, sectionInput),
          );
          const generated = yield* project.start("codegen");
          const exitCode = yield* generated.handle.exitCode;
          expect(exitCode).toBe(0);
          const recorded = yield* project.recordedInputs;
          expect(recorded).toContain(quote("section-input.ts"));

          yield* project.configurePreparation();
          const watching = yield* project.start("dev");
          yield* watching.waitFor("read preparation input: one");
          yield* project.write("shared.ts", sectionValue("two"));
          yield* project.write("release-two", "");
          yield* project.write("release-one", "");
          yield* watching.waitFor(terminal);

          const runs = yield* project.runs;
          const values = yield* project.values;
          const output = yield* Ref.get(watching.output);
          expect(runs).toBe("one\ntwo\n");
          expect(values).toContain('export default ["two"];');
          expect(output).toContain(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "prepares once for a section input saved before the command",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* sectionProject();
          yield* project.configurePreparation();
          yield* project.write("release-absent", "");
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);

          yield* project.write("section-input.tmp", sectionValue("saved"));
          const saved = path.join(project.root, "section-input.tmp");
          // Force the old two-second mtime check to classify this pre-command save as recent.
          const timestamp = DateTime.toDateUtc(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 60_000),
          );
          yield* fs.utimes(saved, timestamp, timestamp);
          yield* fs.rename(saved, path.join(project.root, sectionInput));
          yield* watching.waitFor("read preparation input: saved");
          yield* project.write("release-saved", "");
          yield* watching.waitFor(terminal);

          const runs = yield* project.runs;
          const values = yield* project.values;
          const output = yield* Ref.get(watching.output);
          expect(runs).toBe("absent\nsaved\n");
          expect(values).toContain('export default ["saved"];');
          expect(output).not.toContain(stale);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each([false, true])(
      "bounds retries when preparation creates an unimported file (on every run: %s)",
      (everyRun) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
appendFileSync("prepare.log", "ran\\n");
const run = readFileSync("prepare.log", "utf8").length;
const file = "confect/helper-" + (${everyRun} ? run : 1) + ".ts";
if (!existsSync(file)) writeFileSync(file, "export {};\\n");`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(terminal);

          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("ran\nran\n");
          const output = yield* Ref.get(watching.output);
          expect(output).toContain(everyRun ? stale : success);
          expect(output).not.toContain(everyRun ? success : stale);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "settles when preparation rewrites identical bytes in a watched section input",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: false,
            node: false,
            check: "() => []",
          });
          const generated = yield* project.start("codegen");
          const exitCode = yield* generated.handle.exitCode;
          expect(exitCode).toBe(0);
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
appendFileSync("prepare.log", "ran\\n");
const input = "confect/permissions/direct.ts";
writeFileSync(input, readFileSync(input));`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          const input = "confect/permissions/direct.ts";
          const original = yield* fs.readFileString(
            path.join(project.root, input),
          );
          yield* project.write(input, `${original}\n// saved\n`);
          yield* watching.waitFor(success);
          yield* Effect.sleep("1 second");
          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("ran\nran\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "reports a preparation retry limit and waits for the next edit",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, readFileSync } = require("node:fs");
const spec = "confect/notes.spec.ts";
const saved = readFileSync(spec, "utf8").includes("// saved after warning");
appendFileSync("prepare.log", saved ? "saved\\n" : "unsaved\\n");
if (!saved) appendFileSync(spec, "// prepared\\n");`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(path.join("convex", "notes.ts"));
          yield* watching.waitFor(stale);
          // Give queued watcher work time to start a command before saving.
          yield* Effect.sleep("1 second");
          const log = path.join(project.root, "prepare.log");
          const cappedRuns = yield* fs.readFileString(log);
          const output = yield* Ref.get(watching.output);
          expect(cappedRuns, output).toBe("unsaved\nunsaved\n");
          expect(output).not.toContain(success);

          yield* project.write(
            "confect/notes.spec.ts",
            `${Project.spec}\n// saved after warning\n`,
          );
          yield* watching.waitFor(success);
          yield* Effect.sleep("1 second");
          const recoveredRuns = yield* fs.readFileString(log);
          expect(recoveredRuns).toBe("unsaved\nunsaved\nsaved\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "prepares once on startup and on each generation after a spec edit",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, readFileSync } = require("node:fs");
const revision = readFileSync("confect/notes.spec.ts", "utf8").match(/revision: [0-9]+/)[0];
appendFileSync("prepare.log", revision + "\\n");`,
          );
          const log = path.join(project.root, "prepare.log");
          yield* project.write(
            "confect/notes.spec.ts",
            `${Project.spec}// revision: 0\n`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          const initialRuns = yield* fs.readFileString(log);
          expect(initialRuns).toBe("revision: 0\n");
          let expectedRuns = initialRuns;
          for (const revision of [1, 2]) {
            yield* project.write(
              "confect/notes.spec.ts",
              `${Project.spec}// revision: ${revision}\n`,
            );
            yield* watching.waitFor(success);
            expectedRuns += `revision: ${revision}\n`;
            const runs = yield* fs.readFileString(log);
            expect(runs).toBe(expectedRuns);
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "runs a preparation command added while dev is running",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            "prepare.cjs",
            'console.log("ran the new preparation command");',
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);

          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "confect/notes.spec.ts",
            `${Project.spec}// saved after configuring preparation\n`,
          );
          yield* watching.waitFor("ran the new preparation command");
          yield* watching.waitFor(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "reports a whitespace-only preparation command and recovers on the next edit",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"prepare":"   "}}',
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor('  at ["prepare"]');
          const output = yield* Ref.get(watching.output);
          expect(output).toContain(
            '\nExpected a string matching the RegExp \\S\n  at ["prepare"]\n',
          );

          yield* project.write("package.json", '{"type":"module"}');
          yield* project.write(
            "confect/notes.spec.ts",
            `${Project.spec}// saved after fixing preparation\n`,
          );
          yield* watching.waitFor(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "stabilizes a newly discovered external helper without another edit",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          yield* Ref.set(watching.output, "");
          yield* fs.makeDirectory(path.join(project.root, "helpers/nested"), {
            recursive: true,
          });
          yield* project.write(
            "helpers/nested/value.ts",
            'export const value = "discovered";',
          );
          yield* project.write(
            "confect/notes.impl.ts",
            `${Project.impl}\nimport { value } from "../helpers/nested/value";\nconsole.log("DISCOVERY:" + value);\n`,
          );
          yield* watching.waitFor("DISCOVERY:discovered");
          yield* watching.waitFor(success);
          const current = yield* Ref.get(watching.output);
          expect(current).not.toContain("Performing initial sync");
          const incremental = yield* project.generatedFiles;
          const once = yield* project.start("codegen");
          yield* once.waitFor(success);
          const actual = yield* once.handle.exitCode;
          expect(Number(actual)).toBe(0);
          const actual2 = yield* project.generatedFiles;
          expect(actual2).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps atomic spec replacements incremental",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "convex/convex.config.ts",
            'import { defineApp } from "convex/server"; console.log("FULL_GENERATION"); export default defineApp();\n',
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          const generated = yield* project.generatedFiles;
          for (const revision of [1, 2]) {
            yield* Ref.set(watching.output, "");
            const marker = `SPEC_REPLACED:${revision}`;
            yield* project.write(
              "confect/notes.spec.ts.tmp",
              `${Project.spec}\nconsole.log("${marker}");\n`,
            );
            yield* fs.rename(
              path.join(project.root, "confect/notes.spec.ts.tmp"),
              path.join(project.root, "confect/notes.spec.ts"),
            );
            yield* watching.waitFor(marker);
            yield* watching.waitFor(success);
            const current2 = yield* Ref.get(watching.output);
            expect(current2).not.toContain("FULL_GENERATION");
            const actual3 = yield* project.generatedFiles;
            expect(actual3).toEqual(generated);
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "updates only dependency-affected declarations and preserves full-generation output",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* project.write(
            "confect/notes.spec.ts",
            `${Project.spec}\nconsole.log("SPEC:notes");\n`,
          );
          yield* project.write(
            "confect/notes.impl.ts",
            `${Project.impl}\nconsole.log("IMPL:notes");\n`,
          );
          yield* project.write(
            "confect/other.spec.ts",
            `${Project.spec}\nconsole.log("SPEC:other");\n`,
          );
          yield* project.write(
            "confect/other.impl.ts",
            `${pipe(Project.impl, Str.replace('"./notes.spec"', '"./other.spec"'))}\nconsole.log("IMPL:other");\n`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          yield* Ref.set(watching.output, "");
          yield* project.write(
            "confect/notes.spec.ts",
            `${pipe(Project.spec, Str.replace('name: "list"', 'name: "latest"'))}\nconsole.log("SPEC:notes");\n`,
          );
          yield* project.write(
            "confect/notes.impl.ts",
            `${pipe(Project.impl, Str.replace('"list"', '"latest"'))}\nconsole.log("IMPL:notes");\n`,
          );
          yield* watching.waitFor("IMPL:notes");
          yield* watching.waitFor(success);
          const updated = yield* Ref.get(watching.output);
          expect(
            Option.getOrNull(pipe(updated, Str.match(/SPEC:notes/g))),
          ).toHaveLength(1);
          expect(updated).not.toContain("SPEC:other");
          expect(updated).not.toContain("IMPL:other");
          const incremental = yield* project.generatedFiles;
          const fresh = yield* project.start("codegen");
          yield* fresh.waitFor(success);
          const actual4 = yield* fresh.handle.exitCode;
          expect(Number(actual4)).toBe(0);
          const actual5 = yield* project.generatedFiles;
          expect(actual5).toEqual(incremental);
          yield* Ref.set(watching.output, "");
          yield* project.write(
            "confect/tables/notes.ts",
            pipe(
              Project.table,
              Str.replace(
                "text: Schema.String",
                "text: Schema.String, archived: Schema.Boolean",
              ),
            ),
          );
          yield* watching.waitFor("IMPL:other");
          yield* watching.waitFor(success);
          const tableUpdate = yield* Ref.get(watching.output);
          expect(tableUpdate).toContain("IMPL:notes");
          expect(tableUpdate).toContain("IMPL:other");
          const actual6 = yield* project.generatedFiles;
          expect(actual6).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "reconciles a declaration edit received during validation before reporting readiness",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const gate = `
import { existsSync, watch, unlinkSync } from "node:fs";
const block = new URL("../block", import.meta.url);
if (existsSync(block)) {
  await new Promise<void>((resolve) => {
    const watcher = watch(new URL("../", import.meta.url), (_event, file) => {
      if (file === "release") { watcher.close(); resolve(); }
    });
    process.stdout.write("DECLARATION_BLOCKED\\n");
  });
  unlinkSync(block);
}
`;
          yield* project.write("confect/notes.impl.ts", Project.impl + gate);
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          yield* project.write("block", "");
          yield* project.write(
            "confect/notes.spec.ts",
            `${Project.spec}\n// first declaration edit\n`,
          );
          yield* watching.waitFor("DECLARATION_BLOCKED");
          yield* project.write(
            "confect/notes.spec.ts",
            pipe(Project.spec, Str.replace('name: "list"', 'name: "latest"')),
          );
          yield* project.write(
            "confect/notes.impl.ts",
            pipe(Project.impl, Str.replace('"list"', '"latest"')) + gate,
          );
          yield* project.write("release", "");
          yield* watching.waitFor(success);
          const output = yield* fs.readFileString(
            path.join(project.root, "convex", "notes.ts"),
          );
          expect(output).toContain("export const latest");
          expect(output).not.toContain("export const list");
          const incremental = yield* project.generatedFiles;
          const fresh = yield* project.start("codegen");
          yield* fresh.waitFor(success);
          const actual7 = yield* fresh.handle.exitCode;
          expect(Number(actual7)).toBe(0);
          const actual8 = yield* project.generatedFiles;
          expect(actual8).toEqual(incremental);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "preserves an edit received while another impl is being validated",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          const gatedImpl = `${Project.impl}
import { existsSync, watch, unlinkSync } from "node:fs";
const block = new URL("../block", import.meta.url);
if (existsSync(block)) {
  await new Promise<void>((resolve) => {
    const watcher = watch(new URL("../", import.meta.url), (_event, file) => {
      if (file === "release") { watcher.close(); resolve(); }
    });
    process.stdout.write("VALIDATION_BLOCKED\\n");
  });
  unlinkSync(block);
}
`;
          const otherImpl = `${pipe(Project.impl, Str.replace('"./notes.spec"', '"./other.spec"'))}\nprocess.stdout.write("SECOND:1\\n");\n`;
          yield* project.write("confect/notes.impl.ts", gatedImpl);
          yield* project.write("confect/other.spec.ts", Project.spec);
          yield* project.write("confect/other.impl.ts", otherImpl);
          yield* project.write(
            "confect/tables/notes.ts",
            "export default {};\n",
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor("must default-export a Table");
          yield* watching.waitFor("must default-export a Table");
          yield* project.write("confect/tables/notes.ts", Project.table);
          yield* watching.waitFor(success);
          yield* project.write("block", "");
          yield* project.write(
            "confect/notes.impl.ts",
            `${gatedImpl}\n// first edit\n`,
          );
          yield* watching.waitFor("VALIDATION_BLOCKED");
          yield* project.write(
            "confect/other.impl.ts",
            pipe(otherImpl, Str.replace("SECOND:1", "SECOND:2")),
          );
          yield* project.write("release", "");
          yield* watching.waitFor("SECOND:2");
          yield* watching.waitFor(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "revalidates shared dependency importers and recovers after dependency deletion",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write("shared.ts", "export const version = 1;\n");
          for (const name of ["notes", "other", "unrelated"]) {
            yield* project.write(`confect/${name}.spec.ts`, Project.spec);
            yield* project.write(
              `confect/${name}.impl.ts`,
              Arr.join(
                [
                  name === "unrelated"
                    ? "const version = 0;"
                    : 'import { version } from "../shared";',
                  pipe(
                    Project.impl,
                    Str.replace('"./notes.spec"', `"./${name}.spec"`),
                  ),
                  `process.stdout.write("EVALUATED:${name}:" + version + "\\n");`,
                ],
                "\n",
              ),
            );
          }
          yield* project.write(
            "confect/tables/notes.ts",
            "export default {};\n",
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor("must default-export a Table");
          yield* watching.waitFor("must default-export a Table");
          yield* project.write("confect/tables/notes.ts", Project.table);
          yield* watching.waitFor(success);
          const initial = yield* Ref.get(watching.output);
          yield* project.write("shared.ts", "export const version = 2;\n");
          yield* watching.waitFor("Dependencies may have changed");
          yield* watching.waitFor(success);
          const current3 = yield* Ref.get(watching.output);
          const reload = pipe(current3, Str.slice(initial.length));
          expect(reload).toContain("EVALUATED:notes:2");
          expect(reload).toContain("EVALUATED:other:2");
          expect(reload).not.toContain("EVALUATED:unrelated");
          yield* fs.remove(path.join(project.root, "shared.ts"));
          yield* watching.waitFor('Could not resolve "../shared"');
          yield* project.write("shared.ts", "export const version = 3;\n");
          yield* watching.waitFor("EVALUATED:notes:3");
          yield* watching.waitFor(success);
        }).pipe(Effect.scoped),
      { timeout: 45000 },
    );

    it.effect.each([1, 8])(
      "does not reevaluate %i unrelated impls after an impl-only edit",
      (unrelatedGroups) =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          const changedMarker = "ISSUE_771_CHANGED_IMPL";
          const unrelatedMarker = "ISSUE_771_UNRELATED_IMPL";
          const observedImpl = `${Project.impl}\nprocess.stdout.write("${changedMarker}\\n");\n`;
          yield* project.write("confect/notes.impl.ts", observedImpl);
          yield* Effect.forEach(
            Array.from({ length: unrelatedGroups }, (_, i) => `other${i}`),
            (name) =>
              Effect.all([
                project.write(`confect/${name}.spec.ts`, Project.spec),
                project.write(
                  `confect/${name}.impl.ts`,
                  `${pipe(Project.impl, Str.replace('"./notes.spec"', `"./${name}.spec"`))}\nprocess.stdout.write("${unrelatedMarker}\\n");\n`,
                ),
              ]),
          );
          yield* project.write(
            "confect/tables/notes.ts",
            "export default {};\n",
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor("must default-export a Table");
          yield* watching.waitFor("must default-export a Table");
          yield* project.write("confect/tables/notes.ts", Project.table);
          yield* watching.waitFor(success);
          const initial = yield* Ref.get(watching.output);
          expect(Str.split(initial, unrelatedMarker)).toHaveLength(
            unrelatedGroups + 1,
          );
          yield* project.write(
            "confect/notes.impl.ts",
            `${observedImpl}\n// impl-only edit\n`,
          );
          yield* watching.waitFor("Dependencies may have changed");
          yield* watching.waitFor(success);
          const current4 = yield* Ref.get(watching.output);
          const reload = pipe(current4, Str.slice(initial.length));
          expect(reload).toContain(changedMarker);
          expect(Str.split(reload, unrelatedMarker)).toHaveLength(1);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);
