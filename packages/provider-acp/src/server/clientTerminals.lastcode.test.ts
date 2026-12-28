import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { LASTCODE_AGENT_STATE_DIR_ENV } from "@t3tools/shared/lastcodeAgentEnvironment";
import * as Effect from "effect/Effect";
import { makeAcpClientTerminals } from "./clientTerminals.ts";

it.live("passes agent CLI identity only from the requesting ACP session", () =>
  Effect.gen(function* () {
    const terminals = yield* makeAcpClientTerminals({
      defaultCwd: process.cwd(),
      environment: {
        ...process.env,
        T3CODE_THREAD_ID: "previous-agent",
        [LASTCODE_AGENT_STATE_DIR_ENV]: "/example/inherited",
      },
      environmentForSession: (sessionId) =>
        sessionId === "current"
          ? {
              T3CODE_THREAD_ID: "current-agent",
              [LASTCODE_AGENT_STATE_DIR_ENV]: "/example/current",
            }
          : undefined,
    });
    yield* Effect.addFinalizer(() => terminals.disposeAll);

    for (const [sessionId, expected] of [
      ["current", ["current-agent", "/example/current"]],
      ["unknown", [null, null]],
    ] as const) {
      const { terminalId } = yield* terminals.create({
        sessionId,
        command: process.execPath,
        args: [
          "-e",
          `console.log(JSON.stringify([process.env.T3CODE_THREAD_ID, process.env.${LASTCODE_AGENT_STATE_DIR_ENV}]))`,
        ],
        env: [
          { name: "T3CODE_THREAD_ID", value: "request-agent" },
          { name: LASTCODE_AGENT_STATE_DIR_ENV, value: "/example/request" },
        ],
      });
      const exit = yield* terminals.waitForExit({ sessionId, terminalId });
      expect(exit.exitCode).toBe(0);
      const output = yield* terminals.output({ sessionId, terminalId });
      expect(output.output.trim()).toBe(JSON.stringify(expected));
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
