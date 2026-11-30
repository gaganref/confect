import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Ref from "effect/Ref";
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
writeFileSync("confect/notes.spec.ts", ${quote(Project.spec)});`,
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
          yield* regenerate(
            project
              .write("replacement.txt", "second")
              .pipe(
                Effect.andThen(
                  fs.rename(
                    path.join(project.root, "replacement.txt"),
                    path.join(project.root, input),
                  ),
                ),
              ),
            "second,-",
          );
          yield* regenerate(fs.remove(directory, { recursive: true }), "-,-");
          yield* regenerate(
            fs
              .makeDirectory(directory)
              .pipe(
                Effect.andThen(project.write(input, "third")),
                Effect.andThen(project.write(extra, "also")),
              ),
            "third,also",
          );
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
      "ignores the application watch setting in component dev",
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
            '{"name":"fixture","type":"module","confect":{"watch":["../outside.txt"]}}',
          );
          const watching = yield* project.start("dev", [
            "--component-dir",
            "convex",
          ]);
          yield* watching.waitFor(success);
        }).pipe(Effect.scoped),
      { timeout: 30000 },
    );
  },
);
