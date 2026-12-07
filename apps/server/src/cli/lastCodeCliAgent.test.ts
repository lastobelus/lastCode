import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LASTCODE_AGENT_STATE_DIR_ENV } from "@t3tools/shared/lastcodeAgentEnvironment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { callingAgentThreadForStateDir } from "./lastCodeCliAgent.ts";

it.effect("binds CLI authorship only to the agent's state directory", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cli-agent-context-" });
    const stateDir = path.join(baseDir, "userdata");
    const otherStateDir = path.join(baseDir, "dev");
    const alias = path.join(baseDir, "userdata-alias");
    yield* fileSystem.makeDirectory(stateDir);
    yield* fileSystem.makeDirectory(otherStateDir);
    yield* fileSystem.symlink(stateDir, alias);
    const integratedTerminal = { T3CODE_HOME: baseDir, T3CODE_THREAD_ID: "caller" };
    const agent = { ...integratedTerminal, [LASTCODE_AGENT_STATE_DIR_ENV]: alias };

    for (const [selected, environment, expected] of [
      [stateDir, agent, "caller"],
      [otherStateDir, agent, undefined],
      [stateDir, integratedTerminal, undefined],
    ] as const) {
      expect(
        yield* callingAgentThreadForStateDir(selected).pipe(
          Effect.provideService(HostProcess.Environment, environment),
        ),
      ).toBe(expected);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "removes a previous sender marker from inherited and configured provider environments",
  () =>
    Effect.gen(function* () {
      const base = {
        PATH: "/example/bin",
        T3CODE_THREAD_ID: "previous-agent",
        [LASTCODE_AGENT_STATE_DIR_ENV]: "/example/old-state",
      };
      const environment = yield* mergeProviderInstanceEnvironment(
        [
          {
            name: LASTCODE_AGENT_STATE_DIR_ENV,
            value: "/example/configured-state",
            sensitive: false,
          },
        ],
        base,
      );
      expect(environment).not.toHaveProperty(LASTCODE_AGENT_STATE_DIR_ENV);
      expect(environment.PATH).toBe(base.PATH);
    }),
);
