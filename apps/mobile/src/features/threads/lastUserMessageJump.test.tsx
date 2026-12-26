import type { LegendListRef } from "@legendapp/list/react-native";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { GroupedThreadFeedRow } from "./pending-thread-feed";
import type { ThreadFeedHistoryControls, ThreadFeedProps } from "./threadFeedProps";
import { useLastUserMessageJump } from "./useLastUserMessageJump";
import { useNativeLastUserMessage } from "./useNativeLastUserMessage";

const atoms = vi.hoisted(() => ({
  target: Symbol("target"),
  rows: Symbol("rows"),
  projectedRows: [] as Array<{ visibility: "local"; sourceItemId: string }>,
}));

vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === atoms.target ? target : null),
}));
vi.mock("../../state/threads", () => ({
  lastUserMessageTargetAtom: () => atoms.target,
  environmentThreadDetails: {
    visibleTurnItemsAtom: () => atoms.rows,
  },
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => (atom === atoms.target ? target : atoms.projectedRows),
  },
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: () => {} },
  View: "div",
}));
vi.mock("react-native-reanimated", () => ({
  useAnimatedReaction: () => {},
  runOnJS: (callback: unknown) => callback,
}));

const threadRef = { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") };
const target = { messageId: MessageId.make("target"), sourceItemId: "target-source", ordinal: 1 };
const createdAt = "2026-01-01T00:00:00.000Z";
const targetRow = {
  type: "message",
  id: target.messageId,
  createdAt,
  message: {
    id: target.messageId,
    role: "user",
    text: "An earlier prompt",
    attachments: [],
    runId: null,
    streaming: false,
    visibility: "local",
    sourceThreadId: threadRef.threadId,
    createdAt,
    updatedAt: createdAt,
  },
  terminalAssistant: false,
  failedRun: false,
  userMessageGrouping: {
    groupedWithPrevious: false,
    groupedWithNext: false,
    continuesSteer: false,
  },
} satisfies GroupedThreadFeedRow;
const frames = new Map<number, FrameRequestCallback>();

beforeEach(() => {
  atoms.projectedRows = [];
  frames.clear();
  let frameId = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++frameId;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});
afterEach(() => vi.unstubAllGlobals());

async function flushFrame() {
  await act(async () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(0);
  });
}

function mountJump(landingDistance: number) {
  let hasTargetRow = false;
  let distanceFromEnd = 0;
  let isFollowingEnd = true;
  let pendingLoad: ((ok: boolean) => void) | undefined;
  let controller: ReturnType<typeof useLastUserMessageJump> | undefined;
  const visitedRows: string[] = [];
  const readOffsets: number[] = [];
  const onMetricsChange = () => readOffsets.push(distanceFromEnd);
  const history: ThreadFeedHistoryControls = {
    hasMoreHistory: true,
    hasDeferredTurnWork: false,
    loading: false,
    error: "Previous load failed",
    gaps: [],
    onLoadEarlier: () => {},
    onLoadThrough: () => {},
    onLoadGap: async () => {},
    onLoadLastUserMessage: () =>
      new Promise((resolve) => {
        expect(isFollowingEnd).toBe(false);
        pendingLoad = resolve;
      }),
  };
  const list = {
    getState: () => ({
      data: [],
      start: 0,
      end: 0,
      scrollLength: 500,
      distanceFromEnd,
      indexByKey: (key: string) =>
        key === "reading" ? 0 : hasTargetRow && key === target.messageId ? 1 : undefined,
      positionAtIndex: (index: number) => index * 1600,
      sizeAtIndex: () => 500,
      listen: () => () => {},
    }),
    anchorVisibleContent: () => ({ key: "reading", offset: 0 }),
    cancelScroll: () => {
      isFollowingEnd = false;
    },
    scrollToKey: async ({ key }: { key: string }) => {
      visitedRows.push(key);
      distanceFromEnd = landingDistance;
    },
    scrollToEnd: async () => {
      isFollowingEnd = true;
      distanceFromEnd = 0;
    },
  };
  const listRef = { current: list as unknown as LegendListRef };
  const contentInsetEndAdjustment = {
    get: () => 0,
  } as ThreadFeedProps["contentInsetEndAdjustment"];
  const root = createRoot(document.createElement("div"));

  function Harness() {
    const feed = hasTargetRow ? [targetRow] : [];
    const jump = useLastUserMessageJump({
      enabled: true,
      threadRef,
      threadKey: "test:thread",
      paletteMessageId: null,
      feed,
      history,
      listRef,
    });
    useNativeLastUserMessage({
      props: {
        listRef,
        historyControls: history,
        contentInsetEndAdjustment,
        lastUserMessage: {
          target: jump.target,
          jump: jump.jump,
          onDirectionChange: jump.recordDirection,
          onCancel: jump.cancel,
          keyboardInset: 0,
          bottomInset: 0,
        },
      },
      ready: true,
      available: true,
      groupedFeed: feed,
      historyGapRows: new Map(),
      topInset: 0,
      nativeTopInset: false,
      onMetricsChange,
    });
    useLayoutEffect(() => {
      controller = jump;
    }, [jump]);
    return null;
  }

  act(() => root.render(<Harness />));
  return {
    readOffsets,
    visitedRows,
    start: () => act(() => controller?.start()),
    cancel: () => act(() => controller?.cancel()),
    currentJump: () => controller?.jump,
    appendReply: () => {
      if (!isFollowingEnd) distanceFromEnd += 300;
      return distanceFromEnd;
    },
    supplyTarget: async () => {
      expect(pendingLoad).toBeDefined();
      await act(async () => {
        hasTargetRow = true;
        atoms.projectedRows = [{ visibility: "local", sourceItemId: target.sourceItemId }];
        root.render(<Harness />);
        pendingLoad?.(true);
      });
    },
    failLoad: async () => {
      expect(pendingLoad).toBeDefined();
      await act(async () => pendingLoad?.(false));
    },
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

describe("native last user message jump", () => {
  it.each([
    { landingDistance: 550, afterReply: 850 },
    { landingDistance: 0, afterReply: 0 },
  ])(
    "holds the reader during history loading and settles follow at distance $landingDistance",
    async ({ landingDistance, afterReply }) => {
      using visit = mountJump(landingDistance);
      await flushFrame();
      visit.start();
      expect(visit.appendReply()).toBe(300);
      await visit.supplyTarget();
      await flushFrame();
      expect(visit.visitedRows.at(-1)).toBe(target.messageId);
      expect(visit.currentJump()).toBeNull();
      expect(visit.readOffsets.at(-1)).toBe(landingDistance);
      expect(visit.appendReply()).toBe(afterReply);
    },
  );

  it("allows retry after a failed load and ignores history delivered after cancellation", async () => {
    using visit = mountJump(400);
    await flushFrame();
    visit.start();
    expect(visit.appendReply()).toBe(300);
    await visit.failLoad();
    expect(visit.currentJump()).toBeNull();
    expect(visit.visitedRows).toEqual([]);
    expect(visit.appendReply()).toBe(600);
    visit.start();
    expect(visit.currentJump()).not.toBeNull();
    visit.cancel();
    await visit.supplyTarget();
    await flushFrame();
    expect(visit.visitedRows).toEqual([]);
    expect(visit.currentJump()).toBeNull();
  });

  it("leaves the reader in control when they scroll before the final alignment", async () => {
    using visit = mountJump(0);
    await flushFrame();
    visit.start();
    await visit.supplyTarget();
    expect(visit.visitedRows).toEqual([target.messageId]);
    visit.cancel();
    await flushFrame();
    expect(visit.visitedRows).toEqual([target.messageId]);
    expect(visit.currentJump()).toBeNull();
    expect(visit.appendReply()).toBe(300);
  });
});
