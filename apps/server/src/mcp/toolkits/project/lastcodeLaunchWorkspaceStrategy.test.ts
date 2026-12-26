import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { ProjectToolkit } from "./tools.ts";

const worktree = { type: "worktree", baseRef: "dashboard", startFromOrigin: false };
const decodeLaunch = Schema.decodeUnknownSync(
  Schema.toCodecJson(ProjectToolkit.tools.t3_thread_launch.parametersSchema),
);
const decodeWorkspaceStrategy = Schema.decodeUnknownSync(
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
);

it("does not advertise exact-base mode on t3_thread_launch", () => {
  const launchSchema = advertisedJsonSchema(ProjectToolkit.tools.t3_thread_launch);
  expect(JSON.stringify(launchSchema)).not.toContain("requireExactBase");
});

it("discards exact-base mode from MCP and shared launch inputs", () => {
  const workspaceStrategy = { ...worktree, requireExactBase: true };
  expect(
    decodeLaunch({ title: "Rebase onto dashboard", workspaceStrategy }).workspaceStrategy,
  ).toEqual(worktree);
  expect(decodeWorkspaceStrategy(workspaceStrategy)).toEqual(worktree);
});
