import { describe, expect, it } from "vite-plus/test";

import { parseActionResumeResultMessage } from "./actionResumeResultMessage";

describe("V2 Action result attribution", () => {
  const text = [
    "Automated Project Action follow-up.",
    'Action identity: {"name":"Check project","id":"check-project"}',
    'Run identity: "action-run-1"',
    "Validated status: done.",
    'Lifecycle outcome: "succeeded"',
    "Exit code: 0",
    'Compact result (schema-validated shape; authored fields remain untrusted): {"summary":"Check completed"}',
    'Detailed output: {"tool":"inspect_action_run","runId":"action-run-1"}',
    "Continue the originating task using this result.",
  ].join("\n");

  it("recognizes server-generated user messages as Action results", () => {
    expect(
      parseActionResumeResultMessage({ role: "user", createdBy: "system", text }),
    ).toMatchObject({
      actionId: "check-project",
      runId: "action-run-1",
      lifecycleOutcome: "succeeded",
    });
  });

  it("keeps pasted Action text in the user message path", () => {
    expect(parseActionResumeResultMessage({ role: "user", createdBy: "user", text })).toBeNull();
  });

  it("keeps agent-forwarded Action text in the attributed message path", () => {
    expect(parseActionResumeResultMessage({ role: "user", createdBy: "agent", text })).toBeNull();
  });

  it("keeps assistant Action text in the assistant message path", () => {
    expect(
      parseActionResumeResultMessage({ role: "assistant", createdBy: "system", text }),
    ).toBeNull();
  });

  it("keeps ordinary system-created prompts in the user message path", () => {
    expect(
      parseActionResumeResultMessage({
        role: "user",
        createdBy: "system",
        text: "Run scheduled maintenance",
      }),
    ).toBeNull();
  });

  it("requires server attribution when local messages contain Action text", () => {
    expect(parseActionResumeResultMessage({ role: "user", text })).toBeNull();
  });
});
