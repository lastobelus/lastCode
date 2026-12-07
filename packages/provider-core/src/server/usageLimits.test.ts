import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";
import { usageAccountKey } from "./usageLimitObservations.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("shows a local observation after the first probe fails", () => {
    const update = applyUsageLimitsUpdate({
      previous: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, instanceLocal: true }] },
    });
    expect(update?.windows[0]?.usedPercent).toBe(session.usedPercent);
    expect(update?.unavailable).toBeUndefined();
    expect(update?.lastProbeFailedAt).toBe(checkedAt);
  });

  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      lastFullCheckedAt: checkedAt,
      windows: [
        { ...session, usedPercent: 55, observedAt: "2026-09-03T12:00:05.000Z" },
        { ...weekly, observedAt: checkedAt },
      ],
    });
  });

  it("keeps a newer equal measurement when a slow full read completes", () => {
    const updated = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:02:00.000Z",
      update: { windows: [session] },
      measured: true,
    });
    const probed = {
      checkedAt: "2026-09-03T12:01:00.000Z",
      windows: [
        { ...session, usedPercent: 45 },
        { ...weekly, usedPercent: 30 },
      ],
    };

    expect(resolveUsageLimitsAfterProbe({ published: updated, probed })).toEqual({
      checkedAt: "2026-09-03T12:02:00.000Z",
      lastFullCheckedAt: probed.checkedAt,
      windows: [
        { ...session, observedAt: "2026-09-03T12:02:00.000Z" },
        { ...weekly, usedPercent: 30, observedAt: probed.checkedAt },
      ],
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("does not assign email-only observations to a newly verified workspace", () => {
    const email = "quota@example.com";
    const live = {
      ...published,
      accountKey: usageAccountKey("claudeAgent", { email }),
    };
    const scoped = {
      ...published,
      accountKey: usageAccountKey("claudeAgent", { email, workspaceId: "workspace-a" }),
      windows: [{ ...session, usedPercent: 5 }],
    };
    expect(scoped.accountKey).not.toBe(live.accountKey);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: scoped })).toBe(scoped);
  });

  it("keeps the newer full reading and its credit metadata when an older probe arrives", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      zeroSpendCap: true,
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toBe(live);

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toEqual({
      ...published,
      lastProbeFailedAt: failed.checkedAt,
    });
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});
