import * as NodeAssert from "node:assert/strict";
import { T3_CODE_BROWSER_TOOL_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });

  it.each([
    { browser: false, device: false },
    { browser: true, device: false },
    { browser: false, device: true },
    { browser: true, device: true },
  ])("replaces unavailable tool guidance with tools %j", (availability) => {
    const enabled = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", reasoningEffort: "high" },
      { browser: true, device: true },
    );
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", reasoningEffort: "high" },
      availability,
    );
    if (availability.browser) {
      NodeAssert.equal(context.t3_code_tools_browser?.value, T3_CODE_BROWSER_TOOL_INSTRUCTIONS);
    } else {
      NodeAssert.match(context.t3_code_tools_browser?.value ?? "", /browser tools are unavailable/);
      NodeAssert.match(context.t3_code_tools_browser?.value ?? "", /Disregard earlier/);
      NodeAssert.notEqual(
        context.t3_code_tools_browser?.value,
        enabled.t3_code_tools_browser?.value,
      );
    }
    if (availability.device) {
      NodeAssert.match(
        context.t3_code_tools_device?.value ?? "",
        /1\. Call `device_list`[\s\S]*2\. Call `device_open`/,
      );
      NodeAssert.match(
        context.t3_code_tools_device?.value ?? "",
        /Call `device_open` with both; it returns a bound `agent-device` command/,
      );
    } else {
      NodeAssert.match(context.t3_code_tools_device?.value ?? "", /device tools are unavailable/);
      NodeAssert.match(context.t3_code_tools_device?.value ?? "", /Disregard earlier/);
      NodeAssert.notEqual(context.t3_code_tools_device?.value, enabled.t3_code_tools_device?.value);
    }
  });
});
