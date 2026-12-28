import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { nativeQuotaRefreshTargets } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { makeMissingLimitsRefresh } from "./lastcode-missing-limits.ts";

it("requests only missing accounts as Limits opens and providers arrive, without retrying siblings", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const environmentId = EnvironmentId.make("test");
  const checkedAt = "2026-01-01T00:00:00.000Z";
  const provider = (id: string): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    status: "ready",
    version: null,
    checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
  });
  const limits = {
    checkedAt,
    windows: [{ id: "primary", kind: "weekly" as const, label: "Weekly", usedPercent: 47 }],
  };
  const requests: unknown[] = [];
  const refresh = makeMissingLimitsRefresh({
    refreshProviders: {
      label: "refresh",
      requiredScopes: () => [],
      permissionAtom: () => Atom.make(true),
      run: (_, input) =>
        Effect.sync(() => {
          requests.push(input);
          return { providers: [] };
        }),
    },
  });
  const registry = AtomRegistry.make();
  const mount = (providers: ServerProvider[]) =>
    registry.mount(
      refresh(
        nativeQuotaRefreshTargets(
          new Map([
            [
              environmentId,
              {
                connection: { phase: "connected" },
                entry: { target: { label: "Test" } },
                serverConfig: { providers },
              },
            ],
          ]),
          null,
        ),
      ),
    );
  const missing = provider("missing");
  const complete = { ...provider("complete"), usageLimits: limits };
  const partial = {
    ...provider("partial"),
    usageLimits: { ...limits, unavailable: { reason: "probeFailed" as const } },
  };
  const closeFirst = mount([missing, complete]);
  closeFirst();
  const closeSecond = mount([missing, complete, partial]);
  closeSecond();
  const closeLast = mount([missing, complete, { ...partial, usageLimits: limits }]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  closeLast();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  registry.dispose();
  expect(requests).toEqual(
    [missing, partial, missing, missing].map(({ instanceId }) => ({
      environmentId,
      input: { limitsOnly: true, instanceId },
    })),
  );
});
