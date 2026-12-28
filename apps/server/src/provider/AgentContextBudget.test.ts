import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as McpServer from "effect/ai/McpServer";

import budget from "./agentContextBudget.json" with { type: "json" };
import { layerAdvertisedTools, measureAgentContextBudget } from "./AgentContextBudget.ts";

// Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
it.effect(
  "only t3_background_wait, request_secret, and send_to_user ask Claude Code to load them up front",
  () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const alwaysLoad = mcp.tools
        .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
        .map(({ tool }) => [tool.name, tool._meta]);
      expect(alwaysLoad).toEqual([
        ["t3_background_wait", { "anthropic/alwaysLoad": true }],
        ["request_secret", { "anthropic/alwaysLoad": true }],
        ["send_to_user", { "anthropic/alwaysLoad": true }],
      ]);
    }).pipe(Effect.provide(layerAdvertisedTools)),
);

it.effect("agent context matches the committed budget", () =>
  measureAgentContextBudget.pipe(
    Effect.tap((measured) =>
      Effect.sync(() =>
        expect(
          measured,
          "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
        ).toEqual(budget),
      ),
    ),
  ),
);
