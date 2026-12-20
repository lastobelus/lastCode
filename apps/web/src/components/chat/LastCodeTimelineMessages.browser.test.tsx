import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { randomUUID } from "../../lib/utils";
import { MessagesTimeline } from "./MessagesTimeline";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type Entry = ComponentProps<typeof MessagesTimeline>["timelineEntries"][number];

function message(
  id: string,
  text: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

function renderTimeline(entries: Entry[]) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  return render(
    <MessagesTimeline
      activeThreadEnvironmentId={ENVIRONMENT_ID}
      anchorMessageId={null}
      contentInsetEndAdjustment={0}
      emptyPlaceholderInset={0}
      isRevertingCheckpoint={false}
      isWorking={false}
      latestRun={null}
      listRef={createRef()}
      liveFollowEnabled
      markdownCwd={undefined}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      onForkFromRun={async () => {}}
      onImageExpand={() => {}}
      onIsAtEndChange={() => {}}
      onOpenThread={() => {}}
      onRevertToTurnCount={() => {}}
      resolvedTheme="light"
      routeThreadKey={`${ENVIRONMENT_ID}:${randomUUID()}`}
      runs={[]}
      supportsConversationRollback={false}
      timelineEntries={entries}
      timestampFormat="locale"
      turnDiffSummaries={[]}
      workspaceRoot={undefined}
    />,
    { container },
  );
}

it("measures a quote chip by its visible label", async () => {
  const quote = "A long assistant paragraph that the user quoted. ".repeat(40);
  const citation = serializeAssistantCitation({
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("source"),
    text: quote,
    comment: "Why does this matter?",
    start: 0,
    end: quote.length,
    prefix: "",
    suffix: "",
  });
  await using screen = await renderTimeline([
    message("short-quote", `${citation} Can you expand on this?`),
    message("long-quote", `${citation} ${"More text.\n".repeat(60)}`),
  ]);
  await vi.waitFor(() => {
    const short = screen.container.querySelector(
      '[data-message-id="short-quote"] [data-user-message-body]',
    );
    const long = screen.container.querySelector(
      '[data-message-id="long-quote"] [data-user-message-body]',
    );
    expect(short).toHaveAttribute("data-user-message-collapsible", "false");
    expect(long).toHaveAttribute("data-user-message-collapsible", "true");
  });
});

it("keeps the original T3 Code message available through its incoming preview", async () => {
  const original = "The migration drops the index before backfilling it.";
  await using screen = await renderTimeline([
    message("server-message", `Review finished\n\n${original}`, {
      createdBy: "agent",
      creationSource: "server",
    }),
  ]);
  await expect.element(screen.getByText("Sent by T3 Code", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(original)).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /^Agent/ })).not.toBeInTheDocument();
  const openThread = screen.getByRole("button", { name: "Open thread" });
  await expect.element(openThread).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Review finished.*Show full message/ }).click();
  await expect.element(screen.getByText(original)).toBeVisible();
  await expect.element(openThread).not.toBeInTheDocument();
});
