import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { LastCodeThreadLaunchWorkspaceStrategy } from "./lastcodeLaunchWorkspaceStrategy.ts";
import { ProjectToolkit } from "./tools.ts";

it("advertises t3_thread_launch workspaceStrategy as the internal schema minus requireExactBase", () => {
  expect(LastCodeThreadLaunchWorkspaceStrategy.members).toHaveLength(
    OrchestrationV2ThreadLaunchWorkspaceStrategy.members.length,
  );

  const launchSchema = advertisedJsonSchema(ProjectToolkit.tools.t3_thread_launch) as {
    properties?: {
      workspaceStrategy?: {
        description?: string;
        properties?: Record<string, unknown>;
      };
    };
  };
  expect(JSON.stringify(launchSchema)).not.toContain("requireExactBase");

  const workspaceDescription = launchSchema.properties?.workspaceStrategy?.description;
  const internalTool = Tool.make("internal_launch", {
    parameters: Schema.Struct({
      workspaceStrategy: Schema.optional(
        workspaceDescription === undefined
          ? OrchestrationV2ThreadLaunchWorkspaceStrategy
          : OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
              description: workspaceDescription,
            }),
      ),
    }),
  });
  const internalSchema = advertisedJsonSchema(internalTool) as {
    properties: {
      workspaceStrategy: {
        properties: Record<string, unknown>;
        [key: string]: unknown;
      };
    };
  };
  const { requireExactBase: omitted, ...expectedProperties } =
    internalSchema.properties.workspaceStrategy.properties;

  expect(omitted).toBeDefined();
  expect(launchSchema.properties?.workspaceStrategy).toEqual({
    ...internalSchema.properties.workspaceStrategy,
    properties: expectedProperties,
  });
});

it("strips requireExactBase when decoding t3_thread_launch worktree inputs while keeping it on the internal contract", () => {
  const decodeLaunch = Schema.decodeUnknownSync(
    Schema.toCodecJson(ProjectToolkit.tools.t3_thread_launch.parametersSchema),
  );
  const decoded = decodeLaunch({
    title: "Rebase onto dashboard",
    workspaceStrategy: {
      type: "worktree",
      baseRef: "dashboard",
      startFromOrigin: false,
      requireExactBase: true,
    },
  });

  expect(decoded.workspaceStrategy).toEqual({
    type: "worktree",
    baseRef: "dashboard",
    startFromOrigin: false,
  });

  const decodeInternal = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchWorkspaceStrategy);
  expect(
    decodeInternal({
      type: "worktree",
      baseRef: "a".repeat(40),
      startFromOrigin: false,
      requireExactBase: true,
    }),
  ).toEqual({
    type: "worktree",
    baseRef: "a".repeat(40),
    startFromOrigin: false,
    requireExactBase: true,
  });
});
