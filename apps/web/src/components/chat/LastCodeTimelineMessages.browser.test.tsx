import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { createRef, useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { startLastCodeScrollKeys } from "../../lastcodeScrollKeys";
import { randomUUID } from "../../lib/utils";
import { createWorkspaceFocusController, workspaceAreaProps } from "../../lib/workspaceFocus";
import { MessagesTimeline } from "./MessagesTimeline";
import { ScrollToEndButton } from "./TimelineOverlays";
import { useTimelineFollow } from "./useTimelineFollow";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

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

function timelineProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    anchorMessageId: null,
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    isRevertingCheckpoint: false,
    isWorking: false,
    latestRun: null,
    listRef: createRef(),
    liveFollowEnabled: true,
    markdownCwd: undefined,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    onForkFromRun: async () => {},
    onImageExpand: () => {},
    onIsAtEndChange: () => {},
    onOpenThread: () => {},
    onRevertToTurnCount: () => {},
    resolvedTheme: "light",
    routeThreadKey: `${ENVIRONMENT_ID}:${randomUUID()}`,
    runs: [],
    supportsConversationRollback: false,
    timestampFormat: "locale",
    turnDiffSummaries: [],
    workspaceRoot: undefined,
  };
}

function renderTimeline(entries: Entry[]) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  return render(<MessagesTimeline {...timelineProps()} timelineEntries={entries} />, {
    container,
  });
}

function ConversationWithFollow({
  props,
  entries,
}: {
  props: ReturnType<typeof timelineProps>;
  entries: Entry[];
}) {
  const [, setTimelineAnchor] = useState<{ threadKey: string | null; messageId: MessageId | null }>(
    {
      threadKey: props.routeThreadKey,
      messageId: null,
    },
  );
  const follow = useTimelineFollow({
    legendListRef: props.listRef,
    composerTimelineInset: 0,
    routeThreadKey: props.routeThreadKey,
    activeThreadKey: props.routeThreadKey,
    isServerThread: false,
    detailLoaded: false,
    conversationRows: [],
    workRows: [],
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: entries,
    timelineAnchorMessageId: null,
    setTimelineAnchor,
  });
  return (
    <div className="flex h-80 w-[640px] flex-col">
      <div
        {...workspaceAreaProps("conversation", 1, "Conversation")}
        className="relative flex min-h-0 flex-1 flex-col"
      >
        <MessagesTimeline
          {...props}
          displayThreadKey={props.routeThreadKey}
          timelineEntries={entries}
          liveFollowEnabled={follow.timelineLiveFollowEnabled}
          onIsAtEndChange={follow.onIsAtEndChangeStable}
          onViewportAttach={follow.attachTimelineViewport}
        />
        {follow.showScrollToBottom && (
          <ScrollToEndButton summary={null} bottom={4} onScrollToEnd={() => follow.scrollToEnd()} />
        )}
      </div>
      <div {...workspaceAreaProps("composer", 2, "Message input")}>
        <button type="button">Send</button>
      </div>
    </div>
  );
}

it("scrolls the conversation and releases live follow after workspace focus or a click", async () => {
  const props = timelineProps();
  const entries = Array.from({ length: 24 }, (_, index) => [
    message(`prompt-${index}`, `Question ${index}`),
    message(`reply-${index}`, `Answer ${index}`, { role: "assistant" }),
  ]).flat();
  await using screen = await render(<ConversationWithFollow props={props} entries={[]} />);
  const focus = createWorkspaceFocusController(document);
  using _focus = { [Symbol.dispose]: () => focus.dispose() };
  using _scrollKeys = { [Symbol.dispose]: startLastCodeScrollKeys() };
  const send = screen.getByRole("button", { name: "Send" });
  const conversation = screen.getByRole("region", { name: "Conversation" });
  const scrollToEnd = screen.getByRole("button", { name: "Scroll to end" });

  send.element().focus();
  focus.move(-1);
  await expect.element(conversation).toHaveFocus();
  await screen.rerender(<ConversationWithFollow props={props} entries={entries} />);

  const viewport = await vi.waitFor(() => {
    const list = props.listRef.current;
    const node = list?.getScrollableNode();
    if (!node) throw new Error("Expected the conversation to have a scroller");
    expect(node.scrollTop).toBeGreaterThan(node.clientHeight);
    expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThanOrEqual(1);
    expect(list?.getState().isFollowingEnd).toBe(true);
    return node;
  });
  const end = viewport.scrollTop;
  await userEvent.keyboard("{PageUp}");
  await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(end));
  await expect.element(scrollToEnd).toBeVisible();

  send.element().focus();
  focus.move(-1);
  expect(viewport.matches(":focus")).toBe(true);
  send.element().focus();
  await userEvent.click(viewport, { position: { x: 6, y: viewport.clientHeight / 2 } });
  expect(viewport.matches(":focus")).toBe(true);
  const beforeArrowDown = viewport.scrollTop;
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(beforeArrowDown));
});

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
