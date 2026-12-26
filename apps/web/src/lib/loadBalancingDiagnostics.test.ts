import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createLoadBalancingDecisionLog,
  loadBalancingExclusionReason,
  type LoadBalancingDecisionRecord,
} from "./loadBalancingDiagnostics";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const eligibility = {
  connectionPhase: "connected",
  weight: 50,
  providers: [provider],
  providerInstanceId: "codex",
  providerDriver: "codex",
};

const providerFailures = [
  {
    override: {
      enabled: false,
      installed: false,
      status: "error",
      auth: { status: "unauthenticated" },
      availability: "unavailable",
    },
    reason: "provider-disabled",
  },
  {
    override: {
      installed: false,
      status: "error",
      auth: { status: "unauthenticated" },
      availability: "unavailable",
    },
    reason: "provider-not-installed",
  },
  {
    override: { status: "error", auth: { status: "unauthenticated" }, availability: "unavailable" },
    reason: "provider-error",
  },
  {
    override: { auth: { status: "unauthenticated" }, availability: "unavailable" },
    reason: "provider-unauthenticated",
  },
  { override: { availability: "unavailable" }, reason: "provider-unavailable" },
] as const;

describe("loadBalancingExclusionReason", () => {
  it("gives disconnection precedence over manual-only and provider failures", () => {
    for (const connectionPhase of [undefined, "connecting", "disconnected", "error"]) {
      expect(
        loadBalancingExclusionReason({ ...eligibility, connectionPhase, weight: 0, providers: [] }),
      ).toBe("disconnected");
    }
    for (const weight of [-50, 0]) {
      expect(loadBalancingExclusionReason({ ...eligibility, weight, providers: [] })).toBe(
        "manual-only",
      );
    }
    expect(loadBalancingExclusionReason(eligibility)).toBeNull();
  });

  it("requires both the selected instance and driver, with null matching any instance", () => {
    const otherInstance = { ...provider, instanceId: ProviderInstanceId.make("other") };
    const otherDriver = { ...provider, driver: ProviderDriverKind.make("claude") };
    for (const providers of [
      undefined,
      [],
      [otherInstance],
      [otherDriver],
      [otherInstance, otherDriver],
    ]) {
      expect(loadBalancingExclusionReason({ ...eligibility, providers })).toBe("provider-missing");
    }
    expect(
      loadBalancingExclusionReason({
        ...eligibility,
        providers: [otherInstance],
        providerInstanceId: null,
      }),
    ).toBeNull();
    expect(
      loadBalancingExclusionReason({
        ...eligibility,
        providers: [otherDriver],
        providerInstanceId: null,
      }),
    ).toBe("provider-missing");
    expect(
      loadBalancingExclusionReason({
        ...eligibility,
        providers: [otherInstance],
        providerInstanceId: "other",
      }),
    ).toBeNull();
  });

  it.each(providerFailures)("preserves rejection priority: $reason", ({ override, reason }) => {
    expect(
      loadBalancingExclusionReason({ ...eligibility, providers: [{ ...provider, ...override }] }),
    ).toBe(reason);
  });

  it.each(["codex", null])(
    "uses the first matching failure unless any matching provider is usable (%s)",
    (providerInstanceId) => {
      for (const first of providerFailures) {
        for (const second of providerFailures) {
          const failures: ServerProvider[] = [
            { ...provider, ...first.override },
            { ...provider, ...second.override },
          ];
          const input = { ...eligibility, providerInstanceId };
          expect(loadBalancingExclusionReason({ ...input, providers: failures })).toBe(
            first.reason,
          );
          expect(loadBalancingExclusionReason({ ...input, providers: failures.toReversed() })).toBe(
            second.reason,
          );
          for (let index = 0; index <= failures.length; index++) {
            expect(
              loadBalancingExclusionReason({
                ...input,
                providers: failures.toSpliced(index, 0, provider),
              }),
            ).toBeNull();
          }
        }
      }
    },
  );

  it("ignores usable mismatches and reports the first matching failure", () => {
    const providers = [
      { ...provider, instanceId: ProviderInstanceId.make("other") },
      { ...provider, driver: ProviderDriverKind.make("claude") },
      { ...provider, installed: false },
      { ...provider, enabled: false },
    ];
    expect(loadBalancingExclusionReason({ ...eligibility, providers })).toBe(
      "provider-not-installed",
    );
    expect(
      loadBalancingExclusionReason({ ...eligibility, providers, providerInstanceId: null }),
    ).toBeNull();
    expect(
      loadBalancingExclusionReason({
        ...eligibility,
        providers: providers.slice(1),
        providerInstanceId: null,
      }),
    ).toBe("provider-not-installed");
  });

  it("accepts unknown authentication and every non-error status", () => {
    for (const status of ["ready", "warning", "disabled"] as const) {
      for (const authStatus of ["authenticated", "unknown"] as const) {
        for (const availability of [undefined, "available"] as const) {
          expect(
            loadBalancingExclusionReason({
              ...eligibility,
              providers: [{ ...provider, status, auth: { status: authStatus }, availability }],
            }),
          ).toBeNull();
        }
      }
    }
  });
});

const decision: LoadBalancingDecisionRecord = {
  draftId: "draft-1",
  threadId: "thread-1",
  providerInstanceId: "codex",
  providerDriver: "codex",
  selectedEnvironmentId: "workstation.example",
  candidates: [
    {
      environmentId: "workstation.example",
      label: "workstation.example",
      weight: 100,
      receivedAt: 1_000,
      sampleAgeMs: 0,
      resources: {
        sampledAt: 1_000,
        cpuCount: 8,
        cpuUtilization: 0.5,
        totalMemoryBytes: 1_000,
        availableMemoryBytes: 500,
      },
      score: 200,
      reason: null,
    },
    {
      environmentId: "managed-server",
      label: "managed-server",
      weight: 50,
      receivedAt: null,
      sampleAgeMs: null,
      resources: null,
      score: null,
      reason: "provider-missing",
    },
  ],
};

function storage() {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
  };
}

describe("Auto balance decision logging", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not touch storage for unchanged decisions or while logging is stopped", () => {
    const disk = storage();
    const log = createLoadBalancingDecisionLog(disk);
    log.start(1_000);
    for (let index = 0; index < 200; index++) {
      log.record({ ...decision, draftId: `draft-${index}` }, 1_000 + index);
    }
    const getItem = vi.spyOn(disk, "getItem");
    const parse = vi.spyOn(JSON, "parse");
    const setItem = vi.spyOn(disk, "setItem");
    const sameDecision = { ...decision, draftId: "draft-199" };
    for (let index = 0; index < 100; index++) {
      log.record(sameDecision, 2_000 + index);
    }
    expect(getItem).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();

    log.stop();
    getItem.mockClear();
    setItem.mockClear();
    const stringify = vi.spyOn(JSON, "stringify");
    for (let index = 0; index < 100; index++) log.record(decision, 3_000 + index);
    expect(getItem).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(stringify).not.toHaveBeenCalled();
  });

  it("parses peer changes once while preserving cached snapshots on unchanged reads", () => {
    const disk = storage();
    const first = createLoadBalancingDecisionLog(disk);
    const second = createLoadBalancingDecisionLog(disk);
    second.getSnapshot();
    first.start(1_000);
    const parse = vi.spyOn(JSON, "parse");
    // Other tabs receive the equivalent refresh from the browser storage event.
    second.refresh();
    second.record({ ...decision, draftId: "from-second" }, 1_001);
    expect(parse).toHaveBeenCalledTimes(1);
    second.refresh();
    expect(parse).toHaveBeenCalledTimes(1);
    first.stop();
    const readsBeforeStop = parse.mock.calls.length;
    second.record({ ...decision, draftId: "after-stop" }, 1_002);
    expect(parse).toHaveBeenCalledTimes(readsBeforeStop + 1);
    expect(second.getSnapshot().expiresAt).toBe(0);
    second.refresh();
    expect(parse).toHaveBeenCalledTimes(readsBeforeStop + 1);
  });

  it("reports a failed write once per decision and retries a new decision or logging period", () => {
    const disk = storage();
    const log = createLoadBalancingDecisionLog(disk);
    log.start(1_000);
    const setItem = vi.spyOn(disk, "setItem").mockImplementation(() => {
      throw new Error("Storage full");
    });
    expect(() => log.record(decision, 1_001)).toThrow("Storage full");
    expect(() => log.record(decision, 1_002)).not.toThrow();
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(log.getSnapshot().records).toHaveLength(0);
    expect(() => log.record({ ...decision, draftId: "another-decision" }, 1_003)).toThrow(
      "Storage full",
    );
    expect(setItem).toHaveBeenCalledTimes(2);
    setItem.mockRestore();
    log.start(2_000);
    log.record({ ...decision, draftId: "another-decision" }, 2_001);
    expect(log.getSnapshot().records).toHaveLength(1);
  });

  it("shares start, append, and stop state between two existing tabs", () => {
    const disk = storage();
    const first = createLoadBalancingDecisionLog(disk);
    const second = createLoadBalancingDecisionLog(disk);
    expect(second.getSnapshot().expiresAt).toBe(0);

    first.start(1_000);
    second.refresh();
    second.record({ ...decision, draftId: "from-second" }, 1_001);
    first.record({ ...decision, draftId: "from-first" }, 1_002);
    expect(
      JSON.parse(first.export()).decisions.map(
        (record: LoadBalancingDecisionRecord) => record.draftId,
      ),
    ).toEqual(["from-second", "from-first"]);

    first.stop();
    second.record({ ...decision, draftId: "after-stop" }, 1_003);
    expect(second.getSnapshot().expiresAt).toBe(0);
    expect(JSON.parse(second.export()).decisions).toHaveLength(2);
    expect(JSON.parse(disk.getItem("t3:auto-balance-decisions")!).expiresAt).toBe(0);

    second.start(2_000);
    first.refresh();
    expect(JSON.parse(second.export()).decisions).toHaveLength(2);
    first.record({ ...decision, draftId: "after-restart" }, 2_001);
    expect(JSON.parse(first.export()).decisions).toHaveLength(3);
  });

  it("preserves snapshot identity unless shared storage changes", () => {
    const disk = storage();
    const first = createLoadBalancingDecisionLog(disk);
    const second = createLoadBalancingDecisionLog(disk);
    const snapshot = second.getSnapshot();
    const listener = vi.fn();
    second.subscribe(listener);
    expect(second.refresh()).toBe(snapshot);
    expect(listener).not.toHaveBeenCalled();
    first.start(1_000);
    const changed = second.refresh();
    expect(changed).not.toBe(snapshot);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(second.getSnapshot()).toBe(changed);
    expect(second.refresh()).toBe(changed);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("refreshes and notifies settings subscribers on a browser storage event", async () => {
    const disk = storage();
    const browser = new EventTarget();
    vi.stubGlobal("localStorage", disk);
    vi.stubGlobal("window", browser);
    vi.resetModules();
    const { loadBalancingDecisionLog: currentTab } = await import("./loadBalancingDiagnostics");
    const snapshot = currentTab.getSnapshot();
    const listener = vi.fn();
    currentTab.subscribe(listener);
    const otherTab = createLoadBalancingDecisionLog(disk);
    otherTab.start(1_000);
    browser.dispatchEvent(Object.assign(new Event("storage"), { key: "unrelated-setting" }));
    expect(currentTab.getSnapshot()).toBe(snapshot);
    browser.dispatchEvent(
      Object.assign(new Event("storage"), { key: "t3:auto-balance-decisions" }),
    );
    expect(currentTab.getSnapshot().expiresAt).toBe(1_000 + 24 * 60 * 60 * 1_000);
    expect(listener).toHaveBeenCalledTimes(1);
    otherTab.stop();
    browser.dispatchEvent(
      Object.assign(new Event("storage"), { key: "t3:auto-balance-decisions" }),
    );
    expect(currentTab.getSnapshot().expiresAt).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("writes nothing while disabled and stops exactly at the 24-hour deadline", () => {
    const disk = storage();
    const log = createLoadBalancingDecisionLog(disk);
    log.record(decision, 1_000);
    expect(disk.entries.size).toBe(0);
    log.start(1_000);
    const deadline = 1_000 + 24 * 60 * 60 * 1_000;
    log.record(decision, deadline - 1);
    log.record(decision, deadline);
    expect(log.getSnapshot().records).toHaveLength(1);
  });

  it("restores logging after a restart and exports scores, samples, and exclusions", () => {
    const disk = storage();
    const log = createLoadBalancingDecisionLog(disk);
    log.start(1_000);
    log.record(decision, 1_000);
    const restored = createLoadBalancingDecisionLog(disk);
    restored.record({ ...decision, draftId: "draft-2" }, 2_000);
    const exported = JSON.parse(restored.export());
    expect(exported.decisions).toHaveLength(2);
    expect(exported.decisions[0]).toEqual({
      ...decision,
      decidedAt: new Date(1_000).toISOString(),
    });
    restored.stop();
    restored.record(decision, 3_000);
    expect(restored.getSnapshot().records).toHaveLength(2);
  });

  it("retains only the latest 200 decisions across restarts", () => {
    const disk = storage();
    const log = createLoadBalancingDecisionLog(disk);
    log.start(1_000);
    for (let index = 0; index < 205; index++) {
      log.record({ ...decision, draftId: `draft-${index}` }, 1_000 + index);
    }
    const exported = JSON.parse(createLoadBalancingDecisionLog(disk).export());
    expect(exported.decisions).toHaveLength(200);
    expect(exported.decisions[0].draftId).toBe("draft-5");
    expect(exported.decisions[199].draftId).toBe("draft-204");
  });

  it("does not fill the log when re-renders only age the same resource samples", () => {
    const log = createLoadBalancingDecisionLog(storage());
    log.start(1_000);
    log.record(decision, 1_000);
    log.record(
      {
        ...decision,
        candidates: decision.candidates.map((candidate) => ({ ...candidate, sampleAgeMs: 500 })),
      },
      1_500,
    );
    expect(log.getSnapshot().records).toHaveLength(1);
    log.record({ ...decision, selectedEnvironmentId: null }, 2_000);
    expect(log.getSnapshot().records).toHaveLength(2);
  });

  it("does not report a saved decision when storage fails", () => {
    const disk = storage();
    const log = createLoadBalancingDecisionLog(disk);
    log.start(1_000);
    disk.setItem = () => {
      throw new Error("Storage full");
    };
    expect(() => log.record(decision, 2_000)).toThrow("Storage full");
    expect(log.getSnapshot().records).toHaveLength(0);
  });
});
