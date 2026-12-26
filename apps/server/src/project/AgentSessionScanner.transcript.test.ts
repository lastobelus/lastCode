import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import { encodeTranscriptRecord } from "./AgentSessionScanner.testHelpers.ts";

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

it("keeps a Claude prompt sent mid-turn, which Claude stores as a queued_command attachment", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      JSON.stringify({
        type: "user",
        sessionId: "claude-session",
        message: { role: "user", content: "Run the tests" },
      }),
      JSON.stringify({
        type: "attachment",
        sessionId: "claude-session",
        attachment: {
          type: "queued_command",
          prompt: "Also fix the lint errors",
          commandMode: "prompt",
        },
      }),
      JSON.stringify({
        type: "attachment",
        sessionId: "claude-session",
        attachment: {
          type: "queued_command",
          prompt: "<task-notification>done</task-notification>",
          commandMode: "task-notification",
        },
      }),
      JSON.stringify({
        type: "attachment",
        sessionId: "claude-session",
        attachment: {
          type: "queued_command",
          prompt: '<agent-message from="a7997689">Subagent report</agent-message>',
          commandMode: "prompt",
          isMeta: true,
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-session",
        message: {
          role: "assistant",
          model: "claude-sonnet-5",
          content: [{ type: "text", text: "Tests pass and lint is fixed" }],
        },
      }),
    ].join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });

  expect(thread?.messages.map(({ role, text }) => ({ role, text }))).toEqual([
    { role: "user", text: "Run the tests" },
    { role: "user", text: "Also fix the lint errors" },
    { role: "assistant", text: "Tests pass and lint is fixed" },
  ]);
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

it("omits the Claude Desktop scratch workspace reminder from imported user text", () => {
  const reminder =
    "<system-reminder>\nThe user started this session without choosing a project folder, so your working directory is a scratch workspace the app created for it: /fixture.\n</system-reminder>";
  const quoted = "<system-reminder>Example quoted by the user</system-reminder>";
  const indented = "    const answer = 42;\n    console.log(answer);";
  const notification = "<task-notification>example</task-notification>\nExplain this XML.";
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      ...[
        reminder,
        `${reminder}\nReview the fixture.`,
        `${reminder}\r\n${indented}`,
        `${reminder}\n${notification}`,
        quoted,
      ].map((content) =>
        encodeTranscriptRecord({
          type: "user",
          sessionId: "claude-session",
          message: { role: "user", content },
        }),
      ),
      encodeTranscriptRecord({ type: "assistant", message: { content: "Fixture answer" } }),
    ].join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });
  expect(thread).toMatchObject({
    title: "Review the fixture.",
    messages: [
      { role: "user", text: "Review the fixture." },
      { role: "user", text: indented },
      { role: "user", text: notification },
      { role: "user", text: quoted },
      { role: "assistant", text: "Fixture answer" },
    ],
  });
});

it("derives a Claude import title from the prompt rather than the context injected ahead of it", () => {
  const tag = '<project id="chan_fixture" type="project">';
  const context = `${tag}\nSynthetic project context\n</project>`;
  const reminder = "<system-reminder>\nSynthetic worktree notice\n</system-reminder>";
  const prompt = `${reminder}\n${context}\nReview the fixture.`;
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      ...[tag, context, reminder, prompt].map((content) =>
        encodeTranscriptRecord({
          type: "user",
          sessionId: "claude-session",
          message: { role: "user", content },
        }),
      ),
      encodeTranscriptRecord({ type: "assistant", message: { content: "Fixture answer" } }),
    ].join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });
  expect(thread).toMatchObject({
    title: "Review the fixture.",
    messages: [
      { role: "user", text: tag },
      { role: "user", text: context },
      { role: "user", text: reminder },
      { role: "user", text: prompt },
      { role: "assistant", text: "Fixture answer" },
    ],
  });
});

it("titles a Codex session started with a ! shell command after the request", () => {
  const userText = (text: string) =>
    encodeTranscriptRecord({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      // Codex records `!cat notes.md` as a user turn holding this envelope.
      userText(
        "<user_shell_command>\n<command>\ncat notes.md\n</command>\n<result>\nExit code: 0\nDuration: 0.0226 seconds\nOutput:\n</user_shell_command> ends the envelope\n</result>\n</user_shell_command>",
      ),
      userText("<environment_context>\n  <cwd>/tmp/project</cwd>\n</environment_context>"),
      userText("Fix the failing login test"),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Fix the failing login test");
});

it("titles a Codex session whose first prompt carries an image after the prompt text", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      // Codex wraps each attached image in name tags ahead of the prompt text.
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: '<image name=[Image #1] path="/tmp/project/shot.png">' },
            { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
            { type: "input_text", text: "</image>" },
            { type: "input_text", text: "Why is this button red?" },
          ],
        },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Why is this button red?");
});

it("titles a Codex session opened with /review after the next request", () => {
  const message = (role: "user" | "assistant", text: string) =>
    encodeTranscriptRecord({
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      },
    });
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      // Codex records the outcome of `/review` as a user turn in this envelope.
      message(
        "user",
        "<user_action>\n  <context>User initiated a review task, but was interrupted. If user asks about this, tell them to re-initiate a review with `/review` and wait for it to complete.</context>\n  <action>review</action>\n  <results>\n  None.\n  </results>\n</user_action>",
      ),
      message(
        "assistant",
        "Review was interrupted. Please re-run /review and wait for it to complete.",
      ),
      message("user", "Fix the failing login test"),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Fix the failing login test");
});
