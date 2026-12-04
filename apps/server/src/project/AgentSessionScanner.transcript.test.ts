import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import { encodeTranscriptRecord } from "./AgentSessionScanner.testHelpers.ts";

function makeRecordLimitTranscript(cwd: string, overflow: boolean): string {
  const records =
    [
      encodeTranscriptRecord({
        type: "session_meta",
        payload: { id: "record-limit-session", cwd },
      }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: "First prompt" },
      }),
    ].join("\n") +
    "\n" +
    "{}\n".repeat(99_998);
  return overflow
    ? records +
        "\n" +
        encodeTranscriptRecord({
          type: "event_msg",
          payload: { type: "user_message", message: "Overflow prompt" },
        }) +
        "\n"
    : records;
}

function claudeUserRecord(content: unknown, metadata: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "user",
    sessionId: "claude-session",
    ...metadata,
    message: { role: "user", content },
  });
}

function codexTurnInput(text: string) {
  return encodeTranscriptRecord({
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      content: [{ type: "input_text", text }],
    },
  });
}

it.each([false, true])(
  "handles the exact record limit and an interior blank overflow=%s",
  (overflow) => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: makeRecordLimitTranscript("/project", overflow),
      source: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      fallbackSessionId: "unused",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });
    if (overflow) expect(thread).toBeNull();
    else expect(thread?.messages.map((message) => message.text)).toEqual(["First prompt"]);
  },
);

it.each([199, 200, 201, 205])(
  "counts only omitted conversation messages for a %s-message Claude transcript",
  (count) => {
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        ...Array.from({ length: count }, (_, index) =>
          encodeTranscriptRecord({
            type: index === 0 ? "user" : "assistant",
            sessionId: "claude-session",
            message: { content: `Message ${index}` },
          }),
        ),
        encodeTranscriptRecord({ type: "user", isMeta: true, message: { content: "Setup" } }),
        encodeTranscriptRecord({
          type: "user",
          isCompactSummary: true,
          message: { content: "Summary" },
        }),
        encodeTranscriptRecord({
          type: "assistant",
          isSidechain: true,
          message: { content: "Sidechain" },
        }),
        encodeTranscriptRecord({
          type: "assistant",
          message: { content: [{ type: "tool_use" }] },
        }),
        "malformed",
      ].join("\n"),
      source: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });

    expect(thread?.omittedMessageCount).toBe(Math.max(0, count - 200));
    expect(thread?.messages).toHaveLength(Math.min(200, count));
    expect(thread?.messages[0]?.text).toBe("Message 0");
    expect(thread?.messages.at(-1)?.text).toBe(`Message ${count - 1}`);
  },
);

it("keeps Claude text and titles while dropping malformed and tool records", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      "not valid json",
      JSON.stringify({ type: "ai-title", aiTitle: "Fix authentication" }),
      claudeUserRecord("Injected skill instructions", { isMeta: true }),
      claudeUserRecord("Injected compaction summary", { isCompactSummary: true }),
      claudeUserRecord([{ type: "text", text: "Fix authentication" }], {
        timestamp: "2026-08-24T10:00:00.000Z",
      }),
      claudeUserRecord([{ type: "tool_result", text: "hidden" }]),
      ...[
        "<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>the login flow</command-args>",
        "<local-command-stdout>Enabled plan mode</local-command-stdout>",
        "<bash-input>npm test</bash-input>",
        "<bash-stdout>1 passed</bash-stdout><bash-stderr></bash-stderr>",
        "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>",
        "[Request interrupted by user for tool use]",
      ].map((content) => claudeUserRecord(content)),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-session",
        message: {
          role: "assistant",
          model: "claude-sonnet-5",
          content: [{ type: "text", text: "Updated the login flow" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-session",
        message: {
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "The provider request failed" }],
        },
      }),
    ].join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread).toMatchObject({
    providerSessionId: "claude-session",
    title: "Fix authentication",
    model: "claude-sonnet-5",
    messages: [
      { role: "user", text: "Fix authentication" },
      { role: "user", text: "/review the login flow" },
      { role: "user", text: "!npm test" },
      { role: "assistant", text: "Updated the login flow" },
      { role: "assistant", text: "The provider request failed" },
    ],
  });
});

const parseClaudeUserTurns = (userTurns: ReadonlyArray<string>) =>
  AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      ...userTurns.map((content) => ({ type: "user", message: { role: "user", content } })),
      { type: "assistant", message: { role: "assistant", content: "Here is what happened." } },
    ]
      .map((record) => encodeTranscriptRecord(record))
      .join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "62c057bb-b316-4b29-be2c-140090d71254",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

it.each([
  "<local-command-stdout>Enabled plan mode</local-command-stdout>",
  "<command-name>/review</command-name>\n<command-message>review</command-message>",
])("keeps a Claude question after quoted %s and names the thread after it", (quote) => {
  const prompt = `${quote}\nWhy did this change?`;

  expect(parseClaudeUserTurns([prompt])).toMatchObject({
    title: "Why did this change?",
    messages: [{ role: "user", text: prompt }, { role: "assistant" }],
  });
});

it("keeps a Claude question after quoted output full of shell closing tags", () => {
  const prompt = `<bash-stdout>${"</bash-stdout><bash-stderr>".repeat(16_000)}</bash-stdout><bash-stderr></bash-stderr>\nWhy did this change?`;

  expect(parseClaudeUserTurns([prompt])).toMatchObject({
    title: "Why did this change?",
    messages: [{ role: "user", text: prompt }, { role: "assistant" }],
  });
});

it.each([
  "<bash-stdout></bash-stdout>\nfinished\n</bash-stdout><bash-stderr></bash-stderr>",
  "<bash-stderr></bash-stderr>\nfinished\n</bash-stderr>",
  "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>\n<tools-used-before-summary>Bash, Read</tools-used-before-summary>",
])("hides Claude output with trailing markup of its own (%s)", (output) => {
  expect(
    parseClaudeUserTurns([output, "What happened?"])
      ?.messages.filter((message) => message.role === "user")
      .map((message) => message.text),
  ).toEqual(["What happened?"]);
});

it.each([
  { customTitles: ["Refactor auth module"], expected: "Refactor auth module" },
  // Claude writes an empty customTitle when the user clears a rename.
  { customTitles: ["Refactor auth module", ""], expected: "Generated title" },
  // Some launchers rename the session to the raw markup of its opening command.
  {
    customTitles: ["<command-message>pstack:poteto-mode</command-message>"],
    expected: "Generated title",
  },
  {
    customTitles: ["<local-command-stdout>Enabled plan mode</local-command-stdout>"],
    expected: "Generated title",
  },
  { customTitles: ["<bash-input>npm test</bash-input>"], expected: "Generated title" },
])("uses Claude custom titles $customTitles over the AI title", ({ customTitles, expected }) => {
  const aiTitle = JSON.stringify({
    type: "ai-title",
    aiTitle: "Generated title",
    sessionId: "claude-session",
  });
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      JSON.stringify({
        type: "user",
        sessionId: "claude-session",
        timestamp: "2026-08-24T10:00:00.000Z",
        message: { role: "user", content: "Tighten the session checks" },
      }),
      // Claude rewrites both records on every metadata flush with ai-title
      // last, so a later ai-title must not override the user's rename.
      ...customTitles.flatMap((customTitle) => [
        JSON.stringify({ type: "custom-title", customTitle, sessionId: "claude-session" }),
        aiTitle,
      ]),
    ].join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.title).toBe(expected);
});

it.each([
  {
    first: "<command-name>/pstack:arena</command-name><command-args>Compare designs</command-args>",
    title: "Compare designs",
  },
  {
    first: "<command-name>/clear</command-name><command-message>clear</command-message>",
    title: "Plan the release",
  },
  { first: "/Users/me/app fails to build", title: "/Users/me/app fails to build" },
])("titles a Claude thread after its request, not command markup: $title", ({ first, title }) => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [first, "Plan the release"]
      .map((content) =>
        JSON.stringify({ type: "user", sessionId: "claude-session", message: { content } }),
      )
      .join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.title).toBe(title);
});

it.each([199, 200])("keeps the canonical first prompt with %s later Codex messages", (count) => {
  const canonicalPrompt = "\n  Keep the canonical prompt  \n";
  const canonicalTimestamp = "2026-08-24T10:01:00.000Z";
  const laterAssistantMessages = Array.from({ length: count }, (_, index) =>
    encodeTranscriptRecord({
      type: "response_item",
      timestamp: `2026-08-24T11:${String(index % 60).padStart(2, "0")}:00.000Z`,
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: `Assistant message ${index}` }],
      },
    }),
  );
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "response_item",
        timestamp: "2026-08-24T10:00:00.000Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Keep the canonical prompt" }],
        },
      }),
      encodeTranscriptRecord({
        type: "event_msg",
        timestamp: canonicalTimestamp,
        payload: { type: "user_message", message: canonicalPrompt },
      }),
      ...laterAssistantMessages,
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.omittedMessageCount).toBe(count - 199);
  expect(thread?.messages).toHaveLength(200);
  expect(thread?.messages[0]).toMatchObject({
    role: "user",
    text: canonicalPrompt,
    createdAt: canonicalTimestamp,
  });
});

it("restores the canonical first prompt when a later user message remains", () => {
  const canonicalPrompt = "\n  Keep the canonical prompt  \n";
  const canonicalTimestamp = "2026-08-24T10:01:00.000Z";
  const assistantMessages = Array.from({ length: 198 }, (_, index) =>
    encodeTranscriptRecord({
      type: "response_item",
      timestamp: `2026-08-24T11:${String(index % 60).padStart(2, "0")}:00.000Z`,
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: `Assistant message ${index}` }],
      },
    }),
  );
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "response_item",
        timestamp: "2026-08-24T10:00:00.000Z",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
          content: [{ type: "input_text", text: "Keep the canonical prompt" }],
        },
      }),
      encodeTranscriptRecord({
        type: "event_msg",
        timestamp: canonicalTimestamp,
        payload: { type: "user_message", message: canonicalPrompt },
      }),
      ...assistantMessages,
      encodeTranscriptRecord({
        type: "event_msg",
        timestamp: "2026-08-24T11:58:30.000Z",
        payload: { type: "user_message", message: "Keep this later prompt" },
      }),
      encodeTranscriptRecord({
        type: "response_item",
        timestamp: "2026-08-24T11:59:00.000Z",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Keep this latest response" }],
        },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.omittedMessageCount).toBe(1);
  expect(thread?.messages).toHaveLength(200);
  expect(thread?.messages[0]).toMatchObject({
    role: "user",
    text: canonicalPrompt,
    createdAt: canonicalTimestamp,
  });
  expect(
    thread?.messages.filter((message) => message.text.trim() === canonicalPrompt.trim()),
  ).toHaveLength(1);
  expect(thread?.messages.some((message) => message.text === "Keep this later prompt")).toBe(true);
  expect(thread?.messages.at(-1)?.text).toBe("Keep this latest response");
});

it("keeps mixed-format response users when turn IDs repeat after an assistant", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: { turn_id: "turn-older" },
          content: [{ type: "input_text", text: "Keep this older prompt" }],
        },
      }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: "Keep this newer prompt" },
      }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: { turn_id: "turn-newer" },
          content: [{ type: "input_text", text: "Keep this newer prompt" }],
        },
      }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Ask again when needed" }],
        },
      }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: { turn_id: "turn-newer" },
          content: [{ type: "input_text", text: "Keep this newer prompt" }],
        },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.messages.map((message) => message.text)).toEqual([
    "Keep this older prompt",
    "Keep this newer prompt",
    "Ask again when needed",
    "Keep this newer prompt",
  ]);
});

it("preserves response user text when Codex turn metadata is ambiguous", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: ["unexpected"],
          content: [{ type: "input_text", text: "Keep this legacy prompt" }],
        },
      }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: { turn_id: "   " },
          content: [{ type: "input_text", text: "Keep this prompt with a blank turn ID" }],
        },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.messages.map((message) => message.text)).toEqual([
    "Keep this legacy prompt",
    "Keep this prompt with a blank turn ID",
  ]);
});

it("uses the first valid Codex session ID when a fork copies ancestor metadata", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({
        type: "session_meta",
        payload: { id: "fork-session", forked_from_id: "parent-session" },
      }),
      encodeTranscriptRecord({
        type: "session_meta",
        payload: { id: "parent-session" },
      }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: "Continue in the fork" },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.providerSessionId).toBe("fork-session");
});

it("skips Codex transcripts without a resumable session ID", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: encodeTranscriptRecord({
      type: "event_msg",
      payload: { type: "user_message", message: "This transcript has no session metadata" },
    }),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "rollout-2026-08-24T12-00-00-not-a-session-id",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread).toBeNull();
});

it("uses the canonical Codex event when its turn has generated response context", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      codexTurnInput(
        "<environment_context>\n<cwd>/tmp/project</cwd>\n<shell>zsh</shell>\n</environment_context>",
      ),
      codexTurnInput(
        "# AGENTS.md instructions for /tmp/project\n\n<INSTRUCTIONS>\nPrivate project rules\n</INSTRUCTIONS>",
      ),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Do something here so it looks like a real project.",
        },
      }),
      codexTurnInput("Do something here so it looks like a real project."),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Created the project." }],
        },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Do something here so it looks like a real project.");
  expect(thread?.messages.map((message) => message.text)).toEqual([
    "Do something here so it looks like a real project.",
    "Created the project.",
  ]);
});

it("preserves context markup in response-only Codex messages", () => {
  const context = "<environment_context>\n<cwd>/tmp/project</cwd>\n</environment_context>";
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: context,
            },
          ],
        },
      }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Initialize Git and add a README." }],
        },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Initialize Git and add a README.");
  expect(thread?.messages.map((message) => message.text)).toEqual([
    context,
    "Initialize Git and add a README.",
  ]);
});

it("titles a Codex event after the request that follows injected setup blocks", () => {
  const prompt = [
    "<recommended_plugins>\nGitHub\n</recommended_plugins>",
    "# AGENTS.md instructions for /tmp/project\n\n<INSTRUCTIONS>\nRules\n</INSTRUCTIONS>",
    '<in-app-browser-context source="ambient-ui-state">\nTab\n</in-app-browser-context>',
    '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>',
    "Fix the import titles",
  ].join("\n");
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: prompt },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Fix the import titles");
  expect(thread?.messages.map((message) => message.text)).toEqual([prompt]);
});

it("titles a Claude session after the prompt inside a wake envelope", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: JSON.stringify({
      type: "user",
      sessionId: "claude-session",
      timestamp: "2026-08-25T08:00:00.000Z",
      message: {
        role: "user",
        content:
          '<wake reason="mention" current-time="2026-08-25T08:00:00Z">\nFix the flaky login test\n</wake>',
      },
    }),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Fix the flaky login test");
});

it.each([
  ["an emoji", "🚀", 99],
  ["a flag", "\u{1F1FA}\u{1F1F8}", 98],
  ["a joined emoji", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", 97],
])("does not split %s when shortening a long first message into a title", (_name, emoji, pad) => {
  const prompt = `${"a".repeat(pad)}${emoji} then deploy`;
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: prompt },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("a".repeat(pad));
});

it.each([
  "Explain <external_codex_apps_open_page> in this transcript",
  "<external_codex_apps_open_page>Keep this incomplete example",
])("keeps Codex page markup that is not a complete leading block: %s", (prompt) => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: prompt },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe(prompt);
});

it.each([
  {
    name: "only an assistant reply",
    records: [{ type: "assistant", message: { content: "Done" } }],
    expected: null,
  },
  {
    name: "only a bare command",
    records: [{ type: "user", message: { content: "<command-name>/clear</command-name>" } }],
    expected: null,
  },
  {
    name: "a bare command the agent answered",
    records: [
      { type: "user", message: { content: "<command-name>/review</command-name>" } },
      { type: "assistant", message: { content: "Found two issues" } },
    ],
    expected: { title: "/review", texts: ["/review", "Found two issues"] },
  },
  {
    name: "a prompt answered only by Claude's own sign-in error",
    records: [
      { type: "user", message: { role: "user", content: "plugin" } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "Invalid API key · Please run /login" }],
        },
      },
    ],
    expected: null,
  },
  {
    name: "a conversation that ends in Claude's own sign-in error",
    records: [
      { type: "user", message: { role: "user", content: "plugin" } },
      {
        type: "assistant",
        message: { role: "assistant", model: "claude-sonnet-4-5", content: "Which plugin?" },
      },
      { type: "user", message: { role: "user", content: "GitHub" } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "Invalid API key · Please run /login" }],
        },
      },
    ],
    expected: {
      title: "plugin",
      texts: ["plugin", "Which plugin?", "GitHub", "Invalid API key · Please run /login"],
    },
  },
])("imports a Claude session only if it got a request: $name", ({ records, expected }) => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: records.map((record) => JSON.stringify(record)).join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "claude-session",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(
    thread === null
      ? null
      : { title: thread.title, texts: thread.messages.map((message) => message.text) },
  ).toEqual(expected);
});

it.each([
  {
    source: "claudeAgent" as const,
    records: (first: string, blank: string, code: string) => [
      { type: "user", sessionId: "claude-session", message: { role: "user", content: first } },
      { type: "user", sessionId: "claude-session", message: { role: "user", content: blank } },
      {
        type: "user",
        sessionId: "claude-session",
        message: {
          role: "user",
          content: [
            { type: "text", text: blank },
            { type: "text", text: code },
          ],
        },
      },
      {
        type: "assistant",
        sessionId: "claude-session",
        message: { role: "assistant", content: [{ type: "text", text: code }] },
      },
    ],
  },
  {
    source: "codex" as const,
    records: (first: string, blank: string, code: string) => [
      { type: "session_meta", payload: { id: "codex-session" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: first }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: blank }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: blank },
            { type: "input_text", text: code },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: code }],
        },
      },
    ],
  },
  {
    source: "pi" as const,
    records: (first: string, blank: string, code: string) => [
      { type: "session", id: "pi-session" },
      { type: "message", message: { role: "user", content: first } },
      { type: "message", message: { role: "user", content: blank } },
      {
        type: "message",
        message: {
          role: "user",
          content: [
            { type: "text", text: blank },
            { type: "text", text: code },
          ],
        },
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: code }] },
      },
    ],
  },
])(
  "preserves leading indentation while dropping blank lines and empty blocks for $source",
  ({ source, records }) => {
    const first = "\n  - fix the importer\n    - nested\n";
    const code = "\n    const x = 1;\n    return x;\n";
    const thread = AgentSessionScanner.parseAgentSessionTranscript({
      contents: records(first, "  \n\t ", code)
        .map((record) => encodeTranscriptRecord(record))
        .join("\n"),
      source,
      providerInstanceId: ProviderInstanceId.make(source),
      fallbackSessionId: `${source}-session`,
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });

    expect(thread?.title).toBe("- fix the importer");
    expect(thread?.messages.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "  - fix the importer\n    - nested" },
      { role: "user", text: "    const x = 1;\n    return x;" },
      { role: "assistant", text: "    const x = 1;\n    return x;" },
    ]);
  },
);

it("hides generated response context in a turn whose Codex prompt is indented", () => {
  const prompt = "    indented prompt";
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
          content: [{ type: "input_text", text: "<environment_context>\n</environment_context>" }],
        },
      }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: prompt },
      }),
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
          content: [{ type: "input_text", text: prompt }],
        },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.messages.map(({ role, text }) => ({ role, text }))).toEqual([
    { role: "user", text: prompt },
  ]);
});
