import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  lastUserMessageHistoryRange,
  resolveLastUserMessageDirection,
  type LastUserMessageDirection,
} from "./lastUserMessage.ts";
import { loadedLastUserMessage } from "./lastUserMessageTarget.ts";
import { v2MessageRow } from "./orchestrationV2TestFixtures.ts";

describe("last user message", () => {
  const viewport = { viewportTop: 200, viewportBottom: 400 };

  it.each([
    [-101, -1, "up", "up"],
    [-100, 0, "up", null],
    [600, 670, "down", null],
    [601, 670, "down", "down"],
    [-350, 220, "up", null],
  ] as const)(
    "uses the near edge of a measured target from %i to %i",
    (targetTop, targetBottom, direction, expected) => {
      expect(
        resolveLastUserMessageDirection({
          ...viewport,
          targetTop,
          targetBottom,
          distanceMeasured: true,
          offscreenDirection: direction,
        }),
      ).toBe(expected);
    },
  );

  it.each(["up", "down"] as const)(
    "reveals a known offscreen target %s despite unknown size",
    (direction: LastUserMessageDirection) => {
      expect(
        resolveLastUserMessageDirection({
          ...viewport,
          targetTop: null,
          targetBottom: null,
          distanceMeasured: false,
          offscreenDirection: direction,
        }),
      ).toBe(direction);
    },
  );

  const gaps = [{ ordinal: 20, afterOrdinal: 10, seamItemId: "seam", cursor: "page" }];

  it("selects the top stretch even when there is a lower gap", () => {
    expect(lastUserMessageHistoryRange({ ordinal: 3 }, { gaps })).toEqual({
      detach: true,
      fromTop: true,
    });
    expect(lastUserMessageHistoryRange({ ordinal: 15 }, { gaps })).toEqual({
      detach: true,
      gapSeamItemId: "seam",
    });
  });

  it("uses only local eligible rows through the live end, and detects when the target needs lookup", () => {
    const inherited = { ...v2MessageRow("parent prompt", 900), visibility: "inherited" as const };
    const human = v2MessageRow("local prompt", 5);
    const agentRow = v2MessageRow("incoming reply", 21);
    if (agentRow.item.type !== "user_message") throw new Error("Expected user message fixture");
    const agent = { ...agentRow, item: { ...agentRow.item, createdBy: "agent" as const } };
    const project = { visibleTurnItems: [inherited, human, agent], runtimeRequests: [] };
    expect(loadedLastUserMessage(project, { hasMoreHistory: true })).toMatchObject({
      messageId: "local prompt",
    });
    expect(loadedLastUserMessage(project, { hasMoreHistory: false, gaps })).toBeUndefined();
    expect(
      loadedLastUserMessage(
        { ...project, visibleTurnItems: [inherited, agent] },
        { hasMoreHistory: false },
      ),
    ).toBeNull();
  });

  it("checks the server when a gap can hide the question behind a loaded answer", () => {
    const runId = RunId.make("answer-run");
    const start = v2MessageRow("run-start", 10);
    const answer = v2MessageRow("async-answer:request", 21);
    if (answer.item.type !== "user_message") throw new Error("Expected user message fixture");
    const project = {
      visibleTurnItems: [
        { ...start, item: { ...start.item, runId } },
        { ...answer, item: { ...answer.item, runId, inputIntent: "steer" as const } },
      ],
      runtimeRequests: [],
    };

    expect(loadedLastUserMessage(project, { hasMoreHistory: false, gaps })).toBeUndefined();
    expect(loadedLastUserMessage(project, { hasMoreHistory: true })).toMatchObject({
      messageId: "async-answer:request",
    });
  });
});
