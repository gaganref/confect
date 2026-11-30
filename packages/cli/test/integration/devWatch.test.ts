import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Ref from "effect/Ref";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Restore the timestamp in the same synchronous turn as the fixture write.
import { utimesSync, writeFileSync } from "node:fs";
import { quote, stringify } from "@confect/cli/Json";
import * as Project from "./Project";

const success = "Generated files are up-to-date";

layer(NodeServices.layer, { excludeTestServices: true })(
  "built confect dev watch paths",
  (it) => {
    it.effect(
      "regenerates once per file change and preserves the manifest digest",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const input = "inputs/settings.txt";
          const extra = "extra.txt";
          const manifest = fs.readFileString(
            path.join(project.root, "confect", "_generated", "manifest.ts"),
          );
          const runs = fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          yield* project.write(
            "confect/app.ts",
            'import { App, Env } from "@confect/core";\nexport default App.make({ env: Env.make("host", {}) });\n',
          );
          yield* project.write(
            "package.json",
            stringify({
              type: "module",
              confect: { prepare: "node prepare.cjs", watch: [input, extra] },
            }),
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const values = [${quote(input)}, ${quote(extra)}].map((file) => existsSync(file) ? readFileSync(file, "utf8") : "-");
appendFileSync("prepare.log", values.join(",") + "\\n");
writeFileSync("confect/notes.spec.ts", ${quote(Project.spec)});
if (values.join(",") === "-,also") {
  console.log("read missing settings and extra file");
  const timer = setInterval(() => {
    if (!existsSync("release-prepare")) return;
    clearInterval(timer);
  }, 10);
}`,
          );

          const directory = path.join(project.root, "inputs");
          yield* fs.makeDirectory(directory);
          yield* project.write(input, "first");
          const watching = yield* project.start("dev", [
            "--coalesce-ms",
            "250",
          ]);
          yield* watching.waitFor(success);
          const original = yield* manifest;
          expect(original).toContain("sha256:");
          const generated = path.join(project.root, "convex", "notes.ts");
          let expected = "first,-\n";
          const regenerate = Effect.fnUntraced(function* (
            change: Effect.Effect<void, PlatformError>,
            values: string,
          ) {
            yield* change;
            yield* watching.waitFor(success);
            yield* Effect.sleep("500 millis");
            expected += values + "\n";
            const log = yield* runs;
            expect(log).toBe(expected);
            const current = yield* manifest;
            expect(current).toBe(original);
          });
          yield* fs.remove(generated);
          yield* regenerate(project.write(input, "second"), "second,-");
          const recreated = yield* fs.exists(generated);
          expect(recreated).toBe(true);
          yield* project.write("replacement.txt", "second");
          yield* fs.rename(
            path.join(project.root, "replacement.txt"),
            path.join(project.root, input),
          );
          yield* Effect.sleep("500 millis");
          const afterReplacement = yield* runs;
          expect(afterReplacement).toBe(expected);
          yield* regenerate(fs.remove(directory, { recursive: true }), "-,-");
          yield* project.write(extra, "also");
          yield* watching.waitFor("read missing settings and extra file");
          yield* fs.makeDirectory(directory);
          yield* project.write(input, "third");
          yield* project.write("release-prepare", "");
          yield* watching.waitFor(success);
          const afterNearbySaves = yield* runs;
          expect(afterNearbySaves).toBe(expected + "-,also\nthird,also\n");
          const current = yield* manifest;
          expect(current).toBe(original);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "settles at the preparation retry limit when watching convex/schema.ts",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const codegen = yield* project.start("codegen");
          const codegenExit = yield* codegen.handle.exitCode;
          expect(codegenExit).toBe(0);
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"watch":["convex/schema.ts"],"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync } = require("node:fs");
appendFileSync("prepare.log", "ran\\n");
appendFileSync("confect/notes.spec.ts", "// prepared\\n");`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(
            /Prepared output may be stale|The retry limit was reached/,
          );
          yield* Effect.sleep("1 second");
          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("ran\nran\n");
          const output = yield* Ref.get(watching.output);
          expect(output).not.toContain(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "regenerates after an in-place edit that preserves size and timestamp",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"watch":["settings.txt"],"prepare":"node prepare.cjs"}}',
          );
          yield* project.write(
            "prepare.cjs",
            `const { readFileSync, appendFileSync } = require("node:fs");
appendFileSync("prepare.log", readFileSync("settings.txt", "utf8") + "\\n");`,
          );
          const file = path.join(project.root, "settings.txt");
          const timestamp = 1_704_067_200;
          yield* project.write("settings.txt", "first");
          yield* fs.utimes(file, timestamp, timestamp);
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          yield* Effect.sync(() => {
            writeFileSync(file, "other");
            utimesSync(file, timestamp, timestamp);
          });
          yield* watching.waitFor(success);
          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("first\nother\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "settles when preparation rewrites its listed input with identical bytes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"watch":["settings.txt"],"prepare":"node prepare.cjs"}}',
          );
          yield* project.write("settings.txt", "first");
          yield* project.write(
            "prepare.cjs",
            `const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
appendFileSync("prepare.log", "ran\\n");
writeFileSync("settings.txt", readFileSync("settings.txt"));`,
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(
            /Generated files are up-to-date|Prepared output may be stale|The retry limit was reached/,
          );
          yield* Effect.sleep("500 millis");
          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("ran\n");
          const output = yield* Ref.get(watching.output);
          expect(output).toContain(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rejects a missing path redirected outside the package during dev",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const outside = yield* fs.makeTempDirectoryScoped();
          const directory = path.join(project.root, "inputs");
          yield* fs.makeDirectory(directory);
          yield* project.write(
            "package.json",
            '{"type":"module","confect":{"watch":["inputs/missing.txt"]}}',
          );
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          yield* fs.rename(directory, path.join(project.root, "old-inputs"));
          yield* fs.symlink(outside, directory);
          yield* watching.waitFor('confect.watch entry "inputs/missing.txt"');
          const exit = yield* watching.handle.exitCode;
          expect(exit).not.toBe(0);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "rejects paths that cannot name a file inside the package directory",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const project = yield* Project.make;
          const outside = yield* fs.makeTempDirectoryScoped();
          yield* fs.symlink(outside, path.join(project.root, "external"));
          for (const entry of [
            "../outside.txt",
            path.join(project.root, "settings.txt"),
            "confect",
            "*.txt",
            "external/not-yet-created.txt",
          ]) {
            yield* project.write(
              "package.json",
              stringify({ type: "module", confect: { watch: [entry] } }),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const child = yield* project.start("dev");
                yield* child.waitFor("confect.watch");
                const exit = yield* child.handle.exitCode;
                expect(exit).not.toBe(0);
                const output = yield* Ref.get(child.output);
                expect(output).toContain("file inside the package directory");
              }),
            );
          }
        }).pipe(Effect.scoped),
      { timeout: 45000 },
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
          yield* project.write("settings.txt", "created");
          yield* watching.waitFor(success);
          const recreated = yield* fs.exists(generated);
          expect(recreated).toBe(true);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "keeps unlisted inputs outside the dev watch set",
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
            'require("node:fs").appendFileSync("prepare.log", "ran\\n");',
          );
          yield* project.write("settings.txt", "first");
          const watching = yield* project.start("dev");
          yield* watching.waitFor(success);
          yield* project.write("settings.txt", "second");
          yield* Effect.sleep("1 second");
          const runs = yield* fs.readFileString(
            path.join(project.root, "prepare.log"),
          );
          expect(runs).toBe("ran\n");
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );

    it.effect(
      "reports the same invalid watch entry in app and component commands",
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
                    /confect.watch entry|Generated files are up-to-date|confect\/_generated/,
                  );
                  const output = yield* Ref.get(child.output);
                  expect(output).toContain(
                    "file inside the package directory. Use forward slashes.",
                  );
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
