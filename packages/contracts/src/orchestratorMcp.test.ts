import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpSaveScheduledTaskInput,
  OrchestratorMcpThreadReadInput,
  ThreadReadResponse,
} from "./orchestratorMcp.ts";

const decodeThreadReadInput = Schema.decodeSync(OrchestratorMcpThreadReadInput);
const decodeThreadReadResponse = Schema.decodeSync(ThreadReadResponse);

describe("orchestrator MCP contracts", () => {
  it("keeps scheduled-task model selections through MCP JSON decoding", () => {
    const decode = Schema.decodeUnknownSync(
      Schema.toCodecJson(OrchestratorMcpSaveScheduledTaskInput),
    );
    const model = { providerInstanceId: "claudeAgent", model: "claude-haiku-4-5" };
    for (const input of [
      { prompt: "Check the build", schedule: { type: "interval", everyMs: 60_000 } },
      { scheduledTaskId: "scheduled-task:1" },
    ]) {
      const modelSelection = { ...model, options: [{ id: "effort", value: "low" }] };
      expect(decode({ ...input, modelSelection }).modelSelection).toEqual(modelSelection);
      expect(decode(input).modelSelection).toBeUndefined();
    }
    expect(() => decode({ modelSelection: { providerInstanceId: "claudeAgent" } })).toThrow();
  });
});

describe("thread reference read routes", () => {
  it("preserves the explicit client route and owner for history pagination", () => {
    const read = decodeThreadReadInput({
      threadId: "thread-reference",
      environmentId: "environment-source",
      via: "client",
      afterPosition: 42,
    });
    expect(read).toMatchObject({
      threadId: "thread-reference",
      environmentId: "environment-source",
      via: "client",
      afterPosition: 42,
    });
  });

  it("preserves a sanitized exact-source permission refusal", () => {
    const response = decodeThreadReadResponse({
      connectionId: "connection-requester",
      requestId: "request-reference",
      result: null,
      unavailableEnvironmentIds: [],
      failure: { environmentId: "environment-source", reason: "permission_denied" },
    });
    expect(response).toMatchObject({
      failure: { environmentId: "environment-source", reason: "permission_denied" },
    });
  });
});
