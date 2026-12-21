import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { PartialOutputSink } from "./check-changed-output.ts";
import { runCiProcess } from "./lib/lastcode-ci-process.ts";

const webBrowserTest = /^apps\/web\/src\/.+\.browser\.test\.tsx?$/u;
// This fixture calls host tooling if a stub is missing, even in a clean replay.
const sshDeviceTest = "apps/server/src/device/sshDeviceScript.test.ts";

export const checkpointReplayTestScope = Effect.fn("checkChanged.checkpointReplayTestScope")(
  function* <E, R>(
    git: (args: ReadonlyArray<string>) => Effect.Effect<Buffer, E, R>,
    baseline: string,
    onto: string,
    repairFiles: ReadonlyArray<string>,
  ) {
    const common = (yield* git(["merge-base", baseline, onto])).toString().trim();
    const changedSinceCommon = (head: string) =>
      git(["diff", "--name-only", "--no-renames", "-z", common, head, "--"]).pipe(
        Effect.map((stdout) => new Set(stdout.toString().split("\0").filter(Boolean))),
      );
    const [upstream, fork] = yield* Effect.all(
      [changedSinceCommon(onto), changedSinceCommon(baseline)],
      { concurrency: 2 },
    );
    const repairs = new Set(repairFiles);
    const overlap = [...upstream].filter((file) => fork.has(file));
    const upstreamBrowserTests = [...upstream].filter((file) => webBrowserTest.test(file));
    return {
      paths: [...new Set([...repairFiles, ...overlap, ...upstreamBrowserTests, sshDeviceTest])],
      // Keep the extra run bounded even when a shared source has many suites nearby.
      includesNeighbor: (source: string, test: string) =>
        repairs.has(source) || upstream.has(test) || fork.has(test),
    };
  },
);

export const runCheckpointRecoveryTests = Effect.fn("checkChanged.runCheckpointRecoveryTests")(
  function* (cwd: string, command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) {
    const append = yield* PartialOutputSink;
    const inheritedEnv = yield* HostProcess.Environment;
    return yield* Effect.callback<{ ok: boolean; output: string }>((resume, signal) => {
      const chunks: Array<string> = [];
      const run = runCiProcess({
        cwd,
        command,
        args,
        env: { ...inheritedEnv, ...env },
        signal,
        onOutput: (chunk) => {
          chunks.push(chunk);
          append?.(chunk);
        },
      }).then(
        () => resume(Effect.succeed({ ok: true, output: chunks.join("") })),
        (error: unknown) =>
          resume(
            Effect.succeed({
              ok: false,
              output: `${chunks.join("")}\n${error instanceof Error ? error.message : String(error)}\n`,
            }),
          ),
      );
      // Keep the step's budget until the guard has finished cleaning up on timeout.
      return Effect.promise(() => run);
    });
  },
);
