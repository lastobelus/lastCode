import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  codexRetryDiagnosticEnvironment,
  formatCodexStderrExitLine,
  observeCodexRetryDiagnostics,
  type CodexRetryDiagnostic,
} from "./CodexRetryDiagnostics.ts";

const timestamp = "2026-06-01T00:00:00.123456Z";
const warning = {
  timestamp,
  level: "WARN",
  target: "codex_core::responses_retry",
  fields: {
    message: "stream disconnected - retrying sampling request (1/5 in 540.99s)...",
    turn_id: "provider-turn",
    sampling_error: "exceeded retry limit, last status: 429 Too Many Requests",
  },
};

describe("Codex retry stderr", () => {
  it.effect("reports a complete retry record across arbitrary chunks, without raw log text", () =>
    Effect.gen(function* () {
      const diagnostics: CodexRetryDiagnostic[] = [];
      const observe = observeCodexRetryDiagnostics((value) =>
        Effect.sync(() => {
          diagnostics.push(value);
        }),
      );
      const line = JSON.stringify(warning);
      yield* observe("other stderr\n" + line.slice(0, 80));
      assert.isEmpty(diagnostics);
      yield* observe(line.slice(80) + "\n");
      assert.deepStrictEqual(diagnostics, [
        {
          turnId: "provider-turn",
          atMs: Date.parse(timestamp),
          attempt: 1,
          maxAttempts: 5,
          retryDelayMs: 540_990,
        },
      ]);
    }),
  );

  it.effect("ignores non-429 and brief waits and resumes reading after an oversized line", () =>
    Effect.gen(function* () {
      const diagnostics: CodexRetryDiagnostic[] = [];
      const observe = observeCodexRetryDiagnostics((value) =>
        Effect.sync(() => {
          diagnostics.push(value);
        }),
      );
      yield* observe(
        [
          JSON.stringify({ ...warning, target: "another::module" }),
          JSON.stringify({
            ...warning,
            fields: { ...warning.fields, sampling_error: "exceeded retry limit, last status: 500" },
          }),
          JSON.stringify({
            ...warning,
            fields: {
              ...warning.fields,
              message: "stream disconnected - retrying sampling request (1/5 in 4.99s)...",
            },
          }),
          "x".repeat(70_000),
        ].join("\n"),
      );
      const line = JSON.stringify(warning);
      yield* observe(line + "\n");
      assert.isEmpty(diagnostics);
      yield* observe(line + "\n");
      assert.lengthOf(diagnostics, 1);
    }),
  );

  it("preserves launcher errors and reads Codex JSON errors when removing retry warnings", () => {
    const launcher = "Error: codex_core::responses_retry failed to start";
    assert.isUndefined(formatCodexStderrExitLine(JSON.stringify(warning)));
    assert.equal(formatCodexStderrExitLine(launcher), launcher);
    assert.equal(
      formatCodexStderrExitLine(
        JSON.stringify({
          timestamp,
          level: "ERROR",
          fields: {
            message:
              "Codex is ignoring 1 unrecognized configuration setting.\n  user (config.toml): `features.fixture_unknown_feature` is ignored.",
          },
          target: "codex_app_server",
        }),
      ),
      "ERROR: Codex is ignoring 1 unrecognized configuration setting.\n  user (config.toml): `features.fixture_unknown_feature` is ignored.",
    );
  });

  it("drops an incomplete retry record while retaining an unterminated launcher diagnostic", () => {
    const record = JSON.stringify({
      timestamp,
      level: warning.level,
      fields: warning.fields,
      target: warning.target,
    });
    const partial = record.slice(0, record.indexOf("Too Many") + 8);
    const launcher = '{"message":"Invalid launcher config"}';
    assert.isUndefined(formatCodexStderrExitLine(partial));
    assert.equal(formatCodexStderrExitLine(launcher), launcher);
    assert.equal(formatCodexStderrExitLine("{"), "{");
  });

  it.each([
    [undefined, "error,codex_core::responses_retry=warn"],
    ["error,other=debug", "error,other=debug,codex_core::responses_retry=warn"],
    ["warn,other=debug", "warn,other=debug"],
    ["error,codex_core::responses_retry=debug", "error,codex_core::responses_retry=debug"],
    ["error,codex_core=trace", "error,codex_core=trace"],
    ["error,codex_core::responses_retry", "error,codex_core::responses_retry"],
    [
      "trace,codex_core::responses_retry=off",
      "trace,codex_core::responses_retry=off,codex_core::responses_retry=warn",
    ],
  ])("enables the retry warning alongside the existing filter %s", (RUST_LOG, expected) => {
    assert.deepStrictEqual(codexRetryDiagnosticEnvironment({ RUST_LOG }), {
      LOG_FORMAT: "json",
      RUST_LOG: expected,
    });
  });
});
