import { describe, expect, it, vi } from "vite-plus/test";

import { BrowserControlInterrupted, SessionControl } from "./SessionControl.ts";

describe("SessionControl", () => {
  it.each(["human", "system", "modifiers"] as const)(
    "does not merge waiting hover work across a %s action",
    async (barrier) => {
      const control = new SessionControl("agent");
      await control.take("viewer");
      const finish = Promise.withResolvers<void>();
      const events: string[] = [];
      const running = control.human("viewer", () => finish.promise);
      const before = control.humanLatest("viewer", "hover:0", undefined, async () => {
        events.push("before");
      });
      const recordBarrier = async () => {
        events.push("barrier");
      };
      const between =
        barrier === "modifiers"
          ? control.humanLatest("viewer", "hover:2", undefined, recordBarrier)
          : barrier === "system"
            ? control.system(recordBarrier)
            : control.human("viewer", recordBarrier);
      const after = control.humanLatest("viewer", "hover:0", undefined, async () => {
        events.push("after");
      });
      finish.resolve();
      await Promise.all([running, before, between, after]);
      expect(events).toEqual(["before", "barrier", "after"]);
    },
  );

  it("finishes running work, skips expired queued actions, and accepts fresh work", async () => {
    let now = 0;
    using _clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const control = new SessionControl("agent");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const running = control.agent(
      "agent",
      async () => {
        events.push("started");
        started.resolve();
        await finish.promise;
        events.push("finished");
      },
      100,
    );
    await started.promise;
    const expired = expect(
      control.agent("agent", async () => events.push("expired"), 100),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    const next = control.agent("agent", async () => events.push("next"), 200);
    // No timer fires: expiry must be checked when the queue resumes.
    now = 100;
    expect(events).toEqual(["started"]);
    finish.resolve();
    await Promise.all([running, expired, next]);
    expect(events).toEqual(["started", "finished", "next"]);
  });

  it("returns an action result before tracked navigation but drains it before already queued actions", async () => {
    const control = new SessionControl("agent");
    const committed = Promise.withResolvers<void>();
    const events: string[] = [];
    const navigation = control.agent("agent", async () => {
      control.track(committed.promise.then(() => events.push("navigation committed")));
      return "started";
    });
    const next = control.agent("agent", async () => events.push("next action"));
    await expect(navigation).resolves.toBe("started");
    expect(events).toEqual([]);
    committed.resolve();
    await next;
    expect(events).toEqual(["navigation committed", "next action"]);
  });

  it("handles tracked navigation failures without poisoning the next action", async () => {
    const control = new SessionControl("agent");
    const committed = Promise.withResolvers<void>();
    await control.agent("agent", async () => control.track(committed.promise));
    committed.reject(new Error("navigation failed"));
    await expect(control.agent("agent", async () => "resumed")).resolves.toBe("resumed");
  });

  it.each(["release", "disconnect"] as const)(
    "%s drains every viewer navigation and cleanup before agent actions",
    async (handoff) => {
      const control = new SessionControl("agent");
      await control.take("viewer");
      const slow = Promise.withResolvers<void>();
      const replacement = Promise.withResolvers<void>();
      const events: string[] = [];
      await control.human("viewer", async () => control.trackUntilHandoff(slow.promise));
      await control.human("viewer", async () => control.trackUntilHandoff(replacement.promise));
      await control.human("viewer", async () => events.push("human typed"));
      const handingOff = control[handoff]("viewer", async () => {
        events.push("input released");
      });
      const resumed = control.agent("agent", async () => events.push("agent resumed"));
      replacement.resolve();
      await replacement.promise;
      expect(events).toEqual(["human typed"]);
      slow.reject(new Error("navigation replaced"));
      await Promise.all([handingOff, resumed]);
      expect(events).toEqual(["human typed", "input released", "agent resumed"]);
    },
  );

  it("closing does not wait for a viewer navigation or allow it to revive control", async () => {
    const control = new SessionControl("agent");
    await control.take("viewer");
    const navigation = Promise.withResolvers<void>();
    await control.human("viewer", async () => control.trackUntilHandoff(navigation.promise));
    const queued = expect(control.human("viewer", async () => "stale input")).rejects.toThrow(
      "closed",
    );
    await control.close();
    await queued;
    await expect(control.agent("agent", async () => "late action")).rejects.toThrow("closed");
    await expect(control.take("viewer")).rejects.toThrow("closed");
    navigation.reject(new Error("page closed"));
    await control.disconnect("viewer");
    expect(control.controller).toBeNull();
    expect(control.generation).toBe(2);
  });

  it("only lets the assigned agent act and restores that agent after human control", async () => {
    const control = new SessionControl("agent-a");
    await expect(control.agent("agent-b", async () => "wrong agent")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    await expect(control.agent("agent-a", async () => "first")).resolves.toBe("first");
    await control.take("viewer-a");
    await expect(control.agent("agent-a", async () => "racing")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    await expect(control.human("viewer-a", async () => "typed")).resolves.toBe("typed");
    await control.release("viewer-a");
    await expect(control.agent("agent-a", async () => "resumed")).resolves.toBe("resumed");
    await expect(control.agent("agent-b", async () => "wrong agent")).rejects.toThrow(
      BrowserControlInterrupted,
    );
  });

  it("drains running work before takeover and cancels previously queued agent actions", async () => {
    const control = new SessionControl("agent");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const running = control.agent("agent", async () => {
      events.push("agent started");
      started.resolve();
      await finish.promise;
      events.push("agent finished");
    });
    await started.promise;
    const queued = expect(
      control.agent("agent", async () => events.push("stale agent action")),
    ).rejects.toThrow(BrowserControlInterrupted);
    const takeover = control.take("viewer");
    expect(control.controllerReady).toBe(false);
    const typing = control.human("viewer", async () => events.push("human typed"));
    await expect(control.agent("agent", async () => "late action")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    expect(events).toEqual(["agent started"]);
    finish.resolve();
    await Promise.all([running, queued, takeover, typing]);
    expect(control.controllerReady).toBe(true);
    expect(events).toEqual(["agent started", "agent finished", "human typed"]);
  });

  it("does not let a second viewer steal, type, release, or disconnect the owner", async () => {
    const control = new SessionControl("agent");
    const takeover = control.take("viewer-a");
    await expect(control.take("viewer-b")).rejects.toThrow("Another viewer");
    await takeover;
    await expect(control.human("viewer-b", async () => "wrong viewer")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    await expect(control.release("viewer-b")).rejects.toThrow("Only the controlling viewer");
    await control.disconnect("viewer-b");
    expect(control.controller).toBe("viewer-a");
    await expect(control.human("viewer-a", async () => "still controlled")).resolves.toBe(
      "still controlled",
    );
  });

  it("invalidates queued human actions and refs when a viewer disconnects", async () => {
    let invalidations = 0;
    const control = new SessionControl("agent", () => invalidations++);
    await control.take("viewer");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const running = control.human("viewer", async () => {
      started.resolve();
      await finish.promise;
      events.push("human finished");
    });
    await started.promise;
    const queued = expect(
      control.human("viewer", async () => events.push("stale human action")),
    ).rejects.toThrow(BrowserControlInterrupted);
    const disconnected = control.disconnect("viewer");
    const resumed = control.agent("agent", async () => events.push("agent resumed"));
    expect(control.generation).toBe(2);
    expect(invalidations).toBe(2);
    finish.resolve();
    await Promise.all([running, queued, disconnected, resumed]);
    expect(events).toEqual(["human finished", "agent resumed"]);
  });
});
