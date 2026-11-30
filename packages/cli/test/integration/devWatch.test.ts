import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as String from "effect/String";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Make fixture changes in one turn between observed reads.
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { quote, stringify } from "@confect/cli/Json";
import * as Project from "./Project";

const success = "Generated files are up-to-date";
const stale = "Prepared output may be stale. Save an input to retry.";
const settings = "settings.txt";

const watchedProject = Effect.fnUntraced(function* (input: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* Project.make;
  yield* project.write(
    "package.json",
    stringify({
      type: "module",
      confect: { watch: [input], prepare: "node prepare.cjs" },
    }),
  );
  yield* project.write(
    "prepare.cjs",
    `const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const file = ${quote(input)};
const value = existsSync(file) ? readFileSync(file, "utf8") : "absent";
appendFileSync("prepare.log", value + "\\n");`,
  );
  return {
    ...project,
    file: path.join(project.root, input),
    runs: fs.readFileString(path.join(project.root, "prepare.log")),
  };
});

const startObserved = Effect.fnUntraced(function* (
  project: Effect.Success<typeof Project.make>,
  input: string,
) {
  yield* project.write(
    "observe-reads.cjs",
    `
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[1]?.endsWith("confect.mjs")) {
  const input = path.resolve(${quote(input)});
  const read = fs.readFile;
  fs.readFile = function (file, options, callback) {
    if (file !== input) return read.apply(this, arguments);
    return read.call(this, file, options, (error, data) => {
      callback(error, data);
      fs.writeSync(1, "Listed read completed " + process.hrtime.bigint() + "\\n");
    });
  };
  require("node:module").syncBuiltinESMExports();
}`,
  );
  const watching = yield* project.start("dev", [], {
    NODE_OPTIONS: "--require=./observe-reads.cjs",
  });
  const waitForTwoReads = Effect.gen(function* () {
    const after = process.hrtime.bigint();
    yield* Ref.get(watching.output).pipe(
      Effect.map(
        (output) =>
          Array.filter(
            String.matchAll(/Listed read completed (\d+)/g)(output),
            ([, time]) => time !== undefined && BigInt(time) > after,
          ).length,
      ),
      Effect.repeat({
        schedule: Schedule.spaced("10 millis"),
        until: (reads) => reads >= 2,
      }),
      Effect.timeout("5 seconds"),
    );
  });
  return { ...watching, waitForTwoReads };
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "built confect dev watch paths",
  (it) => {
    it.effect(
      "regenerates for byte changes, atomic saves and a burst of saves",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* watchedProject(settings);
          yield* project.write(
            "confect/app.ts",
            'import { App, Env } from "@confect/core";\nexport default App.make({ env: Env.make("host", {}) });\n',
          );
          const manifest = fs.readFileString(
            path.join(project.root, "confect/_generated/manifest.ts"),
          );
          const timestamp = 1_704_067_200;
          yield* project.write(settings, "first");
          yield* fs.utimes(project.file, timestamp, timestamp);
          const watching = yield* startObserved(project, settings);
          yield* watching.waitFor(success);
          const initialManifest = yield* manifest;

          yield* Effect.sync(() => {
            writeFileSync(project.file, "other");
            utimesSync(project.file, timestamp, timestamp);
          });
          yield* watching.waitFor(success);
          yield* project.write("replacement.txt", "atomic");
          yield* fs.rename(
            path.join(project.root, "replacement.txt"),
            project.file,
          );
          yield* watching.waitFor(success);

          yield* Effect.sync(() => {
            for (let index = 0; index < 8; index++)
              writeFileSync(project.file, "burst " + index);
          });
          yield* watching.waitFor(success);
          yield* watching.waitForTwoReads;
          const runs = yield* project.runs;
          const updatedManifest = yield* manifest;
          expect(runs).toBe("first\nother\natomic\nburst 7\n");
          expect(updatedManifest).toBe(initialManifest);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect.each(["confect/helper.ts", "convex/convex.config.ts"])(
      "ignores identical writes and atomic saves to %s",
      (input) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* watchedProject(input);
          const content =
            input === "confect/helper.ts"
              ? "export {};"
              : 'import { defineApp } from "convex/server"; export default defineApp();';
          yield* project.write(input, content);
          const watching = yield* startObserved(project, input);
          yield* watching.waitFor(success);

          yield* project.write(input, content);
          yield* watching.waitForTwoReads;
          const afterWrite = yield* project.runs;
          expect(afterWrite).toBe(content + "\n");

          const replacement = path.join(
            path.dirname(project.file),
            "replacement.tmp",
          );
          yield* fs.writeFileString(replacement, content);
          yield* fs.rename(replacement, project.file);
          yield* watching.waitForTwoReads;
          const afterRename = yield* project.runs;
          expect(afterRename).toBe(content + "\n");
          const output = yield* Ref.get(watching.output);
          expect(output).not.toContain("Dependencies may have changed");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "regenerates when a missing parent appears, disappears and returns",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const input = "inputs/settings.txt";
          const project = yield* watchedProject(input);
          const parent = path.dirname(project.file);
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);

          yield* fs.makeDirectory(parent);
          yield* project.write(input, "first");
          yield* watching.waitFor(success);
          yield* fs.remove(parent, { recursive: true });
          yield* watching.waitFor(success);
          yield* fs.makeDirectory(parent);
          yield* project.write(input, "second");
          yield* watching.waitFor(success);

          const runs = yield* project.runs;
          expect(runs).toBe("absent\nfirst\nabsent\nsecond\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "notices later edits after a quick parent replacement",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const input = "inputs/settings.txt";
          const project = yield* watchedProject(input);
          const parent = path.dirname(project.file);
          yield* fs.makeDirectory(parent);
          yield* project.write(input, "first");
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);

          yield* Effect.sync(() => {
            rmSync(parent, { recursive: true });
            mkdirSync(parent);
            writeFileSync(project.file, "second");
          });
          yield* watching.waitFor(success);
          yield* project.write(input, "third");
          yield* watching.waitFor(success);
          const runs = yield* project.runs;
          expect(runs).toBe("first\nsecond\nthird\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "follows a symlink chain containing a parent segment",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* watchedProject(settings);
          yield* fs.makeDirectory(path.join(project.root, "a"));
          yield* fs.makeDirectory(path.join(project.root, "b/deep"), {
            recursive: true,
          });
          yield* project.write("a/value", "decoy");
          yield* project.write("b/value", "first");
          yield* fs.symlink(
            path.join(project.root, "b/deep"),
            path.join(project.root, "a/hop"),
          );
          yield* fs.symlink("a/hop/../value", project.file);
          const initial = yield* fs.readFileString(project.file);
          const target = initial === "decoy" ? "a/value" : "b/value";
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);

          yield* project.write(target, "second");
          yield* watching.waitFor(success);
          const runs = yield* project.runs;
          expect(runs).toBe(initial + "\nsecond\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "notices a write through a hard link in another directory",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* watchedProject(settings);
          yield* project.write(settings, "first");
          yield* fs.makeDirectory(path.join(project.root, "other"));
          yield* fs.link(
            project.file,
            path.join(project.root, "other/link.txt"),
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);

          yield* project.write("other/link.txt", "second");
          yield* watching.waitFor(success);
          const runs = yield* project.runs;
          expect(runs).toBe("first\nsecond\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps the last bytes while a listed path is a folder",
      () =>
        Effect.gen(function* () {
          const project = yield* watchedProject(settings);
          yield* project.write(settings, "first");
          const watching = yield* startObserved(project, settings);
          yield* watching.waitFor(success);

          yield* Effect.sync(() => {
            rmSync(project.file);
            mkdirSync(project.file);
          });
          yield* watching.waitForTwoReads;
          const whileFolder = yield* project.runs;
          expect(whileFolder).toBe("first\n");

          yield* Effect.sync(() => {
            rmSync(project.file, { recursive: true });
            writeFileSync(project.file, "second");
          });
          yield* watching.waitFor(success);
          const runs = yield* project.runs;
          expect(runs).toBe("first\nsecond\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "retries preparation when only a listed file changes during the command",
      () =>
        Effect.gen(function* () {
          const project = yield* watchedProject(settings);
          yield* project.write(settings, "first");
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const value = readFileSync("settings.txt", "utf8");
appendFileSync("prepare.log", value + "\\n");
console.log("Read settings: " + value);
if (value === "first") {
  const timer = setInterval(() => {
    if (existsSync("release")) clearInterval(timer);
  }, 10);
}`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor("Read settings: first");
          yield* project.write(settings, "second");
          yield* project.write("release", "");
          yield* watching.waitFor(success);
          const runs = yield* project.runs;
          expect(runs).toBe("first\nsecond\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "settles when preparation rewrites its listed input with identical bytes",
      () =>
        Effect.gen(function* () {
          const project = yield* watchedProject(settings);
          yield* project.write(settings, "first");
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
appendFileSync("prepare.log", "ran\\n");
writeFileSync("settings.txt", readFileSync("settings.txt"));`,
          );
          const watching = yield* startObserved(project, settings);
          yield* watching.waitFor(success);
          yield* watching.waitForTwoReads;
          const runs = yield* project.runs;
          expect(runs).toBe("ran\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "settles at the preparation retry limit when watching convex/schema.ts",
      () =>
        Effect.gen(function* () {
          const input = "convex/schema.ts";
          const project = yield* watchedProject(input);
          const codegen = yield* project.start("codegen");
          const exit = yield* codegen.handle.exitCode;
          expect(exit).toBe(0);
          yield* project.write("prepare.log", "");
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync } = require("node:fs");
appendFileSync("prepare.log", "changed\\n");
appendFileSync("confect/notes.spec.ts", "// prepared\\n");`,
          );
          const watching = yield* startObserved(project, input);
          yield* watching.waitFor(stale);
          yield* watching.waitForTwoReads;
          const runs = yield* project.runs;
          expect(runs).toBe("changed\nchanged\n");
          const output = yield* Ref.get(watching.output);
          expect(output).not.toContain(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "regenerates for a listed file without a preparation command",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"watch":["settings.txt"]}}',
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          const generated = path.join(project.root, "convex", "notes.ts");
          yield* fs.remove(generated);
          yield* project.write(settings, "created");
          yield* watching.waitFor(success);
          const recreated = yield* fs.exists(generated);
          expect(recreated).toBe(true);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "explains which watch paths are allowed",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          for (const watch of [
            false,
            [123],
            ["inputs/../settings.txt"],
            ["/settings.txt"],
            ["confect"],
            ["*.txt"],
          ]) {
            yield* project.write(
              "package.json",
              stringify({ type: "module", confect: { watch } }),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const child = yield* project.start("dev");
                yield* child.waitFor(
                  /confect.watch|Generated files are up-to-date/,
                );
                const exit = yield* child.handle.exitCode;
                const output = yield* Ref.get(child.output);
                expect(exit).not.toBe(0);
                expect(output).toContain("inputs/settings.json");
              }),
            );
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "validates the same watch setting in app and component commands",
      () =>
        Effect.gen(function* () {
          const project = yield* Project.make;
          yield* Project.writeAuthz(project.root, {
            component: true,
            node: false,
            check: "() => []",
          });
          yield* project.write(
            "package.json",
            stringify({
              name: "fixture",
              type: "module",
              confect: { watch: ["inputs\\file.txt"] },
            }),
          );
          for (const command of ["dev", "codegen"] as const) {
            for (const args of [[], ["--component-dir", "convex"]]) {
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const child = yield* project.start(command, args);
                  yield* child.waitFor(
                    /confect.watch entry|Generated files are up-to-date/,
                  );
                  const output = yield* Ref.get(child.output);
                  expect(output).toContain("use a package-relative file path");
                  const exit = yield* child.handle.exitCode;
                  expect(exit).not.toBe(0);
                }),
              );
            }
          }
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);
