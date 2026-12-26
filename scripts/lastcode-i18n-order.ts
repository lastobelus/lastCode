#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const catalogDirectories = ["web", "mobile", "desktop"].map(
  (app) => `apps/${app}/src/i18n/translations`,
);

export const isTranslationCatalog = (file: string) =>
  file.endsWith(".json") && catalogDirectories.includes(file.slice(0, file.lastIndexOf("/")));

class CatalogOrderError extends Schema.TaggedError<CatalogOrderError>()("CatalogOrderError", {
  message: Schema.String,
}) {}

const git = Effect.fn("catalogOrder.git")(function* (root: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make("git", args, { cwd: root }));
  const [stdout, stderr, status] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (status !== 0) {
    return yield* new CatalogOrderError({
      message: `git ${args.join(" ")} failed (exit ${status}): ${stderr.trim()}`,
    });
  }
  return stdout;
}, Effect.scoped);

export const catalogOrderMergeBase = (root: string) =>
  git(root, ["merge-base", "HEAD", "refs/remotes/origin/main"]).pipe(
    Effect.map((output) => output.trim()),
    Effect.mapError(
      (error) =>
        new CatalogOrderError({
          message: `Cannot find the upstream merge base for catalog order. Fetch origin/main and its history. ${error.message}`,
        }),
    ),
  );

const decodeCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const catalogKeys = (file: string, source: string) =>
  decodeCatalog(source).pipe(
    // GT's 16-character hash keys are outside JavaScript's integer-index range.
    Effect.map(Object.keys),
    Effect.mapError(
      (error) =>
        new CatalogOrderError({ message: `Cannot read catalog keys in ${file}: ${error.message}` }),
    ),
  );

const checkCatalogOrder = Effect.fn("catalogOrder.check")(function* (
  root: string,
  upstreamCommit: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const upstreamFiles = yield* git(root, [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    upstreamCommit,
    "--",
    ...catalogDirectories,
  ]);
  const failures: string[] = [];
  let checked = 0;
  for (const file of upstreamFiles.split("\0").filter(isTranslationCatalog)) {
    const localPath = path.join(root, file);
    if (!(yield* fs.exists(localPath))) continue;
    const upstreamSource = yield* git(root, ["show", `${upstreamCommit}:${file}`]);
    const upstreamKeys = yield* catalogKeys(`${upstreamCommit}:${file}`, upstreamSource);
    const localKeys = yield* catalogKeys(file, yield* fs.readFileString(localPath));
    const upstreamPositions = new Map(upstreamKeys.map((key, index) => [key, index]));
    let previous: { key: string; position: number } | undefined;
    for (const key of localKeys) {
      const position = upstreamPositions.get(key);
      if (position === undefined) continue;
      if (previous && previous.position > position) {
        failures.push(
          `${file}: keep upstream's key order. "${key}" must come before "${previous.key}".`,
        );
        break;
      }
      previous = { key, position };
    }
    checked += 1;
  }
  if (failures.length > 0) {
    return yield* new CatalogOrderError({ message: failures.join("\n") });
  }
  return checked;
});

const command = Command.make(
  "lastcode-i18n-order",
  {
    upstream: Flag.String("upstream").pipe(
      Flag.withDescription("Pinned upstream commit for checkpoint validation."),
      Flag.optional,
    ),
  },
  ({ upstream }) =>
    Effect.gen(function* () {
      const root = yield* HostProcess.WorkingDirectory;
      const upstreamCommit = Option.isSome(upstream)
        ? (yield* git(root, [
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${upstream.value}^{commit}`,
          ])).trim()
        : yield* catalogOrderMergeBase(root);
      const checked = yield* checkCatalogOrder(root, upstreamCommit);
      yield* Console.log(
        `Upstream key order verified against ${upstreamCommit.slice(0, 12)} (catalogs checked: ${checked}).`,
      );
    }),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(command, { version: "0.0.0" }).pipe(
      Effect.tapError((error) => Console.error(error.message)),
      Effect.provide(NodeServices.layer),
    ),
    { disableErrorReporting: true },
  );
}
