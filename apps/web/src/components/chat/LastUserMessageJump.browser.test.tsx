import { EnvironmentId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { LegendListRef } from "@legendapp/list/react";
import { EMPTY_THREAD_HISTORY_META } from "@t3tools/client-runtime/state/threads";
import { createRef, useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import "~/index.css";
import { MessagesTimeline } from "./MessagesTimeline";
import type { LastUserMessageJumpOptions } from "./LastUserMessageJump";
import { useTimelineFollow } from "./useTimelineFollow";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

const FIXTURE_TIME = "2026-04-01T00:00:00.000Z";

function message(id: string, text: string, role: "assistant" | "user" = "assistant"): Entry {
  return {
    kind: "message",
    id: `entry-${id}`,
    createdAt: FIXTURE_TIME,
    message: {
      id: MessageId.make(id),
      text,
      role,
      runId: role === "assistant" ? RunId.make(id) : null,
      streaming: false,
      createdAt: FIXTURE_TIME,
      updatedAt: FIXTURE_TIME,
    },
  };
}

function applyScrollRequestsInstantly(viewport: HTMLElement) {
  const scrollTo = viewport.scrollTo.bind(viewport);
  const moves: Array<{ distance: number; smooth: boolean }> = [];
  const spy = vi
    .spyOn(viewport, "scrollTo")
    .mockImplementation((options?: number | ScrollToOptions, y?: number) => {
      if (typeof options === "number") {
        scrollTo(options, y ?? 0);
      } else {
        if (options?.top !== undefined) {
          const end = viewport.scrollHeight - viewport.clientHeight;
          const top = Math.max(0, Math.min(end, options.top));
          moves.push({
            distance: Math.abs(top - viewport.scrollTop),
            smooth: options.behavior === "smooth",
          });
        }
        // Keep the requested motion observable while letting Chromium deliver real scroll events.
        scrollTo(options?.behavior === "smooth" ? { ...options, behavior: "instant" } : options);
      }
    });
  return { moves, [Symbol.dispose]: () => spy.mockRestore() };
}

function Fixture({
  entries,
  listRef,
  jump,
}: {
  readonly entries: ReadonlyArray<Entry>;
  readonly listRef: TimelineProps["listRef"];
  readonly jump: Omit<LastUserMessageJumpOptions, "composerOverlay">;
}) {
  const [composer, setComposer] = useState<HTMLDivElement | null>(null);
  const threadKey = `qa-environment:jump-fixture-${jump.target.ordinal}`;
  const follow = useTimelineFollow({
    legendListRef: listRef,
    composerTimelineInset: 64,
    routeThreadKey: threadKey,
    activeThreadKey: threadKey,
    isServerThread: true,
    detailLoaded: false,
    conversationRows: [],
    workRows: [],
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: entries,
    timelineAnchorMessageId: null,
    setTimelineAnchor: () => {},
  });
  return (
    <div className="relative" style={{ width: 560, height: 410 }}>
      <MessagesTimeline
        activeThreadEnvironmentId={EnvironmentId.make("qa-environment")}
        anchorMessageId={null}
        contentInsetEndAdjustment={64}
        emptyPlaceholderInset={0}
        isRevertingCheckpoint={false}
        isWorking={false}
        lastUserMessageJump={{
          ...jump,
          composerOverlay: composer,
          onSettled: (atEnd) => {
            if (atEnd) follow.scrollToEnd();
            else follow.onIsAtEndChangeStable(false);
            jump.onSettled(atEnd);
          },
        }}
        latestRun={null}
        listRef={listRef}
        liveFollowEnabled={follow.timelineLiveFollowEnabled}
        onAnchorReady={follow.onTimelineAnchorReadyStable}
        onAnchorSizeChanged={follow.onTimelineAnchorSizeChangedStable}
        onFooterGrow={follow.onTimelineFooterGrowStable}
        onImageExpand={() => {}}
        onIsAtEndChange={follow.onIsAtEndChangeStable}
        onOpenThread={() => {}}
        onViewportAttach={follow.attachTimelineViewport}
        onRevertToTurnCount={() => {}}
        resolvedTheme="light"
        routeThreadKey={threadKey}
        runs={[]}
        supportsConversationRollback={false}
        timelineEntries={entries}
        timestampFormat="locale"
        turnDiffSummaries={[]}
        markdownCwd={undefined}
        workspaceRoot={undefined}
      />
      <div ref={setComposer} className="absolute inset-x-0 bottom-0" style={{ height: 64 }}>
        <div data-chat-composer-stack data-chat-composer-main-surface>
          <input aria-label="Draft" defaultValue="Unsent text" />
        </div>
      </div>
    </div>
  );
}

it("loads the older target, holds the landing through new replies, and preserves the draft", async () => {
  const listRef = createRef<LegendListRef>();
  const loading = Promise.withResolvers<boolean>();
  const settled = Promise.withResolvers<boolean>();
  const jump = {
    target: { messageId: MessageId.make("mine"), sourceItemId: "entry-mine", ordinal: 1 },
    history: { ...EMPTY_THREAD_HISTORY_META, hasMoreHistory: true, historyCursor: "older" },
    onLoad: vi.fn(() => loading.promise),
    onSettled: settled.resolve,
  };
  const initial = Array.from({ length: 24 }, (_, i) =>
    message(`reply-${i}`, `Incoming reply ${i}\n\nExtra context.`),
  );
  const mine = message("mine", "My last instruction", "user");
  const during = message("during", "Reply received while the jump was loading");
  const after = message("after", "Reply received after landing");
  const view = (entries: ReadonlyArray<Entry>) => (
    <Fixture entries={entries} listRef={listRef} jump={jump} />
  );
  await using screen = await render(view(initial));
  await vi.waitFor(() => {
    const viewport = listRef.current?.getScrollableNode();
    expect(viewport?.scrollTop).toBeGreaterThan(0);
  });
  const button = screen.getByRole("button", { name: "Jump to last user message" });
  await expect.element(button).toHaveAttribute("data-last-user-message", "up");
  using _scroll = applyScrollRequestsInstantly(listRef.current!.getScrollableNode()!);
  await screen.getByRole("textbox", { name: "Draft" }).click();
  await button.click();
  expect(jump.onLoad).toHaveBeenCalledExactlyOnceWith(jump.target);
  await screen.rerender(view([...initial, during]));
  await expect.element(button).toHaveAttribute("aria-busy", "true");
  await screen.rerender(view([mine, ...initial, during]));
  await act(() => loading.resolve(true));
  expect(await settled.promise).toBe(false);
  const mineElement = screen.getByText("My last instruction", { exact: true });
  await expect.element(mineElement).toBeVisible();
  const landing = mineElement.element().getBoundingClientRect().top;
  await screen.rerender(view([mine, ...initial, during, after]));
  await vi.waitFor(() =>
    expect(mineElement.element().getBoundingClientRect().top).toBeCloseTo(landing, 0),
  );
  await expect.element(screen.getByRole("textbox", { name: "Draft" })).toHaveValue("Unsent text");
  await expect.element(screen.getByRole("textbox", { name: "Draft" })).toHaveFocus();
});

it("resumes live follow after a downward jump clamps at the end", async () => {
  const listRef = createRef<LegendListRef>();
  const settled = Promise.withResolvers<boolean>();
  const jump = {
    target: { messageId: MessageId.make("mine"), sourceItemId: "entry-mine", ordinal: 25 },
    history: EMPTY_THREAD_HISTORY_META,
    onLoad: vi.fn(async () => true),
    onSettled: vi.fn(settled.resolve),
  };
  const entries = [
    ...Array.from({ length: 24 }, (_, i) => message(`reply-${i}`, `Incoming reply ${i}`)),
    message("mine", "My last instruction", "user"),
  ];
  const view = (rows: ReadonlyArray<Entry>) => (
    <Fixture entries={rows} listRef={listRef} jump={jump} />
  );
  await using screen = await render(view(entries));
  await vi.waitFor(() =>
    expect(listRef.current?.getScrollableNode()?.scrollTop).toBeGreaterThan(0),
  );
  const list = listRef.current!;
  const viewport = list.getScrollableNode()!;
  viewport.focus();
  await act(async () => {
    viewport.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -viewport.scrollHeight, bubbles: true }),
    );
    await list.scrollToOffset({ offset: 0, animated: false });
  });
  await vi.waitFor(() => expect(viewport.scrollTop).toBe(0));
  const button = screen.getByRole("button", { name: "Jump to last user message" });
  await expect.element(button).toHaveAttribute("data-last-user-message", "down");
  using scroll = applyScrollRequestsInstantly(viewport);
  button.element().focus();
  await userEvent.keyboard("{Enter}");
  await settled.promise;
  expect(jump.onSettled).toHaveBeenCalledExactlyOnceWith(true);
  const page = viewport.clientHeight - 64;
  expect(scroll.moves[0]).toEqual({ distance: expect.any(Number), smooth: false });
  expect(scroll.moves[0]!.distance).toBeGreaterThan(page);
  const smoothDistances = scroll.moves.filter((move) => move.smooth).map((move) => move.distance);
  expect(Math.max(...smoothDistances)).toBeGreaterThan(1);
  expect(Math.max(...smoothDistances)).toBeLessThan(page);
  expect(jump.onLoad).not.toHaveBeenCalled();
  await expect.element(screen.getByText("My last instruction")).toBeVisible();
  expect(document.activeElement).toHaveAttribute("data-message-id", "mine");

  await vi.waitFor(() =>
    expect(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThan(2),
  );
  const previousHeight = viewport.scrollHeight;
  await screen.rerender(view([...entries, message("after", "Reply after the clamped landing")]));
  await vi.waitFor(() => {
    expect(viewport.scrollHeight).toBeGreaterThan(previousHeight);
    expect(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThan(2);
  });
});

it("points down when an unloaded gap lands after the rendered rows", async () => {
  const listRef = createRef<LegendListRef>();
  const jump = {
    target: { messageId: MessageId.make("mine"), sourceItemId: "entry-mine", ordinal: 15 },
    history: {
      ...EMPTY_THREAD_HISTORY_META,
      gaps: [{ ordinal: 20, afterOrdinal: 10, seamItemId: "seam", cursor: "page" }],
    },
    onLoad: vi.fn(async () => true),
    onSettled: vi.fn(),
  };
  await using screen = await render(
    <Fixture entries={[message("older", "Earlier reply")]} listRef={listRef} jump={jump} />,
  );
  const button = screen.getByRole("button", { name: "Jump to last user message" });
  await expect.element(button).toHaveAttribute("data-last-user-message", "down");
  expect(jump.onLoad).not.toHaveBeenCalled();
});

it("offers an upward jump to a loaded message the list has never measured", async () => {
  const listRef = createRef<LegendListRef>();
  const settled = Promise.withResolvers<boolean>();
  const jump = {
    target: { messageId: MessageId.make("mine"), sourceItemId: "entry-mine", ordinal: 31 },
    history: EMPTY_THREAD_HISTORY_META,
    onLoad: vi.fn(async () => true),
    onSettled: vi.fn(settled.resolve),
  };
  const earlier = Array.from({ length: 30 }, (_, i) => message(`older-${i}`, `Earlier reply ${i}`));
  const later = Array.from({ length: 30 }, (_, i) => message(`later-${i}`, `Later reply ${i}`));
  const entries = [...earlier, message("mine", "My unmeasured instruction", "user"), ...later];

  await using screen = await render(<Fixture entries={entries} listRef={listRef} jump={jump} />);
  await vi.waitFor(() => {
    const state = listRef.current!.getState();
    const index = state.indexByKey("entry-mine");
    expect(index).toBeDefined();
    expect(state.start).toBeGreaterThan(index!);
    expect(state.elementAtIndex(index!)).toBeUndefined();
    expect(state.sizeAtIndex(index!)).toBeUndefined();
  });
  const button = screen.getByRole("button", { name: "Jump to last user message" });
  await expect.element(button).toHaveAttribute("data-last-user-message", "up");
  const viewport = listRef.current!.getScrollableNode()!;
  using scroll = applyScrollRequestsInstantly(viewport);
  await button.click();
  await settled.promise;
  expect(jump.onSettled).toHaveBeenCalledExactlyOnceWith(false);
  const target = screen.getByText("My unmeasured instruction");
  await expect.element(target).toBeVisible();
  await vi.waitFor(() => {
    const targetBounds = target.element().getBoundingClientRect();
    const viewportBounds = viewport.getBoundingClientRect();
    expect(targetBounds.bottom).toBeGreaterThan(viewportBounds.top);
    expect(targetBounds.top).toBeLessThan(viewportBounds.bottom - 64);
  });
  const smoothDistances = scroll.moves.filter((move) => move.smooth).map((move) => move.distance);
  expect(Math.max(...smoothDistances)).toBeGreaterThan(1);
  expect(Math.max(...smoothDistances)).toBeLessThan(viewport.clientHeight - 64);
  await expect.element(button).not.toBeInTheDocument();
  expect(jump.onLoad).not.toHaveBeenCalled();
});
