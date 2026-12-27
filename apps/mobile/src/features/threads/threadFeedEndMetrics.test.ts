import { describe, expect, it } from "vite-plus/test";
import { threadFeedEndMetrics } from "./threadFeedEndMetrics";

const reading = { distanceFromEnd: 300, isAtEnd: false, isFollowingEnd: false };
const settling = { settling: true, ready: true, jumping: false };

describe("feed end metrics", () => {
  it("keeps end state while the list is still measuring", () => {
    expect(threadFeedEndMetrics(reading, { ...settling, ready: false })).toEqual({
      landed: false,
      atEnd: true,
    });
    expect(threadFeedEndMetrics({ ...reading, isFollowingEnd: true }, settling)).toEqual({
      landed: false,
      atEnd: true,
    });
  });

  it("lands near the end, on a jump, or after the list leaves end following", () => {
    const following = { ...reading, isFollowingEnd: true };
    expect(threadFeedEndMetrics({ ...following, distanceFromEnd: 2 }, settling).landed).toBe(true);
    expect(threadFeedEndMetrics(following, { ...settling, jumping: true }).landed).toBe(true);
    expect(threadFeedEndMetrics(reading, settling).landed).toBe(true);
  });

  it("reports the list's end state after landing", () => {
    const landed = { ...settling, settling: false };
    expect(threadFeedEndMetrics(reading, landed)).toEqual({ landed: false, atEnd: false });
    expect(threadFeedEndMetrics({ ...reading, isAtEnd: true }, landed).atEnd).toBe(true);
    expect(threadFeedEndMetrics({ ...reading, isFollowingEnd: true }, landed).atEnd).toBe(true);
  });
});
