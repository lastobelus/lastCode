import * as Effect from "effect/Effect";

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
    return {
      paths: [...new Set([...repairFiles, ...overlap])],
      // Keep the extra run bounded even when a shared source has many suites nearby.
      includesNeighbor: (source: string, test: string) =>
        repairs.has(source) || upstream.has(test) || fork.has(test),
    };
  },
);
