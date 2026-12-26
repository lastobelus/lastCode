import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ServerProviderUsageLimits,
  UsageAccountReading,
  UsageCheckInput,
  UsageCheckResult,
} from "@t3tools/contracts/providerUsageLimits";
import {
  nativeUsageReportAccount,
  windowObservedAt,
} from "@t3tools/provider-core/server/usageLimitObservations";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { isNativeQuotaRefreshTarget } from "@t3tools/shared/usageLimits";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PeerUsageExchange from "./PeerUsageExchange.ts";
import * as ProviderUsageCache from "./ProviderUsageCache.ts";
import { shareableUsageAccount } from "./peerUsageObservation.ts";
import {
  applicableUsageWindows,
  assessUsage,
  nextQuotaDisplayRead,
  USAGE_PROBE_FLOOR_MS,
  usageWindowReading,
} from "./providerUsagePolicy.ts";

function cachedAccountUsage(
  provider: ServerProvider,
  limits: ServerProviderUsageLimits | undefined,
  now: number,
): UsageAccountReading {
  if (
    !provider.enabled ||
    provider.auth.status === "unauthenticated" ||
    limits?.needsUsageAccess ||
    limits?.unavailable?.reason === "unsupported"
  ) {
    return { state: "unavailable", windows: [] };
  }
  const windows = limits?.windows.map((window) => usageWindowReading(window, limits, now)) ?? [];
  return {
    state:
      windows.length === 0
        ? limits?.unavailable
          ? "unavailable"
          : "missing"
        : limits?.lastProbeFailedAt ||
            limits?.unavailable ||
            windows.some((window) => window.state === "stale")
          ? "stale"
          : "fresh",
    windows,
  };
}

function resolveModel(provider: ServerProvider, name: string | undefined) {
  if (!name)
    return (
      provider.models.find((model) => model.isDefault)?.slug ??
      (provider.models.length === 1 ? provider.models[0]?.slug : undefined)
    );
  const key = name.toLowerCase();
  return provider.models.find(
    (model) =>
      model.slug.toLowerCase() === key ||
      model.aliases?.some((alias) => alias.toLowerCase() === key),
  )?.slug;
}

export function emptyAnswer(reason: NonNullable<UsageCheckResult["reason"]>): UsageCheckResult {
  return {
    answer: "unknown",
    reason,
    instanceId: null,
    model: null,
    window: null,
    resetsAt: null,
    boundUsedPercent: null,
    checkedAt: null,
    nextFetchAt: null,
  };
}

function exhaustedAnswer(
  instanceId: ProviderInstanceId,
  model: string,
  resetsAt: string,
): UsageCheckResult {
  const { reason: _reason, ...empty } = emptyAnswer("noCurrentReading");
  return { ...empty, answer: "no", instanceId, model, resetsAt, nextFetchAt: resetsAt };
}

const isoOrNull = (time: number | undefined) =>
  time !== undefined && Number.isFinite(time)
    ? DateTime.formatIso(DateTime.makeUnsafe(time))
    : null;

interface ProbeState {
  readonly attemptedAt: number;
  readonly pending?: Deferred.Deferred<void>;
}

interface ProbeClaim {
  readonly pending: Deferred.Deferred<void>;
  readonly run: boolean;
}

interface QuotaRunAccount {
  readonly instanceId: ProviderInstanceId;
  readonly accountKey: string;
}

interface QuotaExhaustion {
  readonly resetsAt: string;
  readonly observedAt: number;
  readonly windowIds: ReadonlyArray<string>;
}

type RecordQuotaExhaustion = (failure: {
  readonly selection: ModelSelection;
  readonly resetsAt: string;
}) => Effect.Effect<void>;

const modelBlockKey = (account: QuotaRunAccount, model: string) =>
  JSON.stringify([account.accountKey, model]);

function runAccount(provider: ServerProvider | undefined): QuotaRunAccount | undefined {
  if (!provider || !isNativeQuotaRefreshTarget(provider)) return undefined;
  const accountKey = provider.usageLimits?.accountKey ?? nativeUsageReportAccount(provider);
  return accountKey ? { instanceId: provider.instanceId, accountKey } : undefined;
}

const probeKey = (provider: ServerProvider, localLimits: ServerProviderUsageLimits | undefined) =>
  localLimits?.accountKey ?? runAccount(provider)?.accountKey ?? `instance:${provider.instanceId}`;

export class ProviderUsageChecks extends Context.Service<
  ProviderUsageChecks,
  {
    readonly cached: (instanceId: ProviderInstanceId) => Effect.Effect<
      | {
          readonly usage: UsageAccountReading;
          readonly modelConstraint: (model: string) => string | undefined;
        }
      | undefined
    >;
    readonly check: (input: UsageCheckInput, pace: number) => Effect.Effect<UsageCheckResult>;
    readonly refresh: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly bindRun: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<RecordQuotaExhaustion | undefined>;
  }
>()("t3/usage/ProviderUsageChecks") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const cache = yield* ProviderUsageCache.ProviderUsageCache;
  const peers = yield* PeerUsageExchange.PeerUsageExchange;
  const scope = yield* Effect.scope;
  const attempts = yield* Ref.make(new Map<string, ProbeState>());
  const blocked = yield* Ref.make(new Map<string, QuotaExhaustion>());

  const recordExhaustion = Effect.fn("ProviderUsageCheck.recordExhaustion")(function* (
    account: QuotaRunAccount,
    failure: Parameters<RecordQuotaExhaustion>[0],
  ) {
    if (failure.selection.instanceId !== account.instanceId) return;
    const reading = yield* cache.read(account.instanceId);
    if (!reading || runAccount(reading.provider)?.accountKey !== account.accountKey) return;
    const observedAt = yield* Clock.currentTimeMillis;
    const boundary = Date.parse(failure.resetsAt);
    if (!(boundary > observedAt)) return;
    const model =
      resolveModel(reading.provider, failure.selection.model) ?? failure.selection.model;
    const windowIds = reading.limits
      ? applicableUsageWindows(reading.provider, reading.limits, model)
          .filter((window) => window.resetsAt && Date.parse(window.resetsAt) === boundary)
          .map((window) => window.id)
      : [];
    const key = modelBlockKey(account, model);
    yield* Ref.update(blocked, (current) => {
      const existing = current.get(key);
      if (existing && existing.observedAt > observedAt) return current;
      const updated = new Map(
        [...current].filter(([, entry]) => Date.parse(entry.resetsAt) > observedAt),
      );
      updated.set(key, { resetsAt: failure.resetsAt, observedAt, windowIds });
      return updated;
    });
  });

  const bindRun = Effect.fn("ProviderUsageCheck.bindRun")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const provider = (yield* registry.getProviders).find(
      (entry) => entry.instanceId === instanceId,
    );
    const account = runAccount(provider);
    return account
      ? (failure: Parameters<RecordQuotaExhaustion>[0]) => recordExhaustion(account, failure)
      : undefined;
  });

  const modelReset = (
    provider: ServerProvider,
    limits: ServerProviderUsageLimits | undefined,
    model: string,
    now: number,
    known: ReadonlyMap<string, QuotaExhaustion>,
  ) => {
    const account = runAccount(provider);
    const failure = account && known.get(modelBlockKey(account, model));
    if (!failure || Date.parse(failure.resetsAt) <= now) return undefined;
    if (!limits || limits.unavailable || failure.windowIds.length === 0) return failure.resetsAt;
    const affected = applicableUsageWindows(provider, limits, model).filter((window) =>
      failure.windowIds.includes(window.id),
    );
    const confirmedReset =
      affected.length === failure.windowIds.length &&
      affected.every(
        (window) =>
          Date.parse(windowObservedAt(window, limits.checkedAt)) > failure.observedAt &&
          window.usedPercent < 100 &&
          (window.notStarted === true ||
            (window.resetsAt !== undefined &&
              Date.parse(window.resetsAt) > now &&
              Date.parse(window.resetsAt) !== Date.parse(failure.resetsAt))),
      );
    return confirmedReset ? undefined : failure.resetsAt;
  };

  const fetch = Effect.fn("ProviderUsageCheck.fetch")(function* (
    key: string,
    instanceId: ProviderInstanceId,
    now: number,
  ) {
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const claim = yield* Ref.modify(
          attempts,
          (current): readonly [ProbeClaim | undefined, Map<string, ProbeState>] => {
            const existing = current.get(key);
            if (existing?.pending)
              return [{ pending: existing.pending, run: false }, current] as const;
            if (existing && existing.attemptedAt + USAGE_PROBE_FLOOR_MS > now) {
              return [undefined, current] as const;
            }
            const pending = Deferred.makeUnsafe<void>();
            const updated = new Map(current);
            updated.set(key, { attemptedAt: now, pending });
            return [{ pending, run: true }, updated] as const;
          },
        );
        if (!claim) return;
        if (claim.run) {
          yield* restore(registry.refreshUsageLimits(instanceId)).pipe(
            Effect.onExit((exit) =>
              Ref.update(attempts, (current) => {
                const updated = new Map(current);
                updated.set(key, { attemptedAt: now });
                return updated;
              }).pipe(Effect.andThen(Deferred.done(claim.pending, exit))),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }
        yield* restore(Deferred.await(claim.pending));
      }),
    );
  });

  const cooldownAt = Effect.fn("ProviderUsageCheck.cooldownAt")(function* (
    key: string,
    limits: ServerProviderUsageLimits | undefined,
  ) {
    const attempt = (yield* Ref.get(attempts)).get(key);
    const full = limits?.unavailable ? undefined : (limits?.lastFullCheckedAt ?? limits?.checkedAt);
    return (
      Math.max(
        attempt?.attemptedAt ?? -Infinity,
        full ? Date.parse(full) : -Infinity,
        limits?.lastProbeFailedAt ? Date.parse(limits.lastProbeFailedAt) : -Infinity,
      ) + USAGE_PROBE_FLOOR_MS
    );
  });

  const synchronize = Effect.fn("ProviderUsageCheck.synchronize")(function* (
    provider: ServerProvider,
    key: string,
  ) {
    const account = shareableUsageAccount(provider);
    if (account && !(yield* Ref.get(attempts)).get(key)?.pending) {
      yield* peers.synchronize(account);
    }
    return yield* cache.read(provider.instanceId);
  });

  const canFetch = Effect.fn("ProviderUsageCheck.canFetch")(function* (
    key: string,
    localLimits: ServerProviderUsageLimits | undefined,
    now: number,
  ) {
    return (
      now >= (yield* cooldownAt(key, localLimits)) ||
      (yield* Ref.get(attempts)).get(key)?.pending !== undefined
    );
  });

  const cached = Effect.fn("ProviderUsageCheck.cached")(function* (instanceId: ProviderInstanceId) {
    const reading = yield* cache.read(instanceId);
    if (!reading) return undefined;
    const now = yield* Clock.currentTimeMillis;
    const known = yield* Ref.get(blocked);
    return {
      usage: cachedAccountUsage(reading.provider, reading.limits, now),
      modelConstraint(model: string) {
        const reset = modelReset(reading.provider, reading.limits, model, now, known);
        if (reset) return `Usage limit reached until ${reset}`;
        const window = assessUsage(reading.provider, reading.limits, model, 0.01, 1, now);
        return window?.answer === "no" &&
          window.window.usedPercent === 100 &&
          window.window.resetsAt
          ? `Usage limit reached until ${window.window.resetsAt}`
          : undefined;
      },
    };
  });

  const check = Effect.fn("ProviderUsageCheck.check")(function* (
    input: UsageCheckInput,
    pace: number,
  ) {
    const providers = yield* registry.getProviders;
    const matches = providers.filter((provider) =>
      input.instanceId
        ? provider.instanceId === input.instanceId
        : provider.enabled &&
          input.model !== undefined &&
          resolveModel(provider, input.model) !== undefined,
    );
    if (matches.length !== 1) {
      return emptyAnswer(matches.length === 0 ? "targetNotFound" : "ambiguousTarget");
    }
    const provider = matches[0]!;
    if (!isNativeQuotaRefreshTarget(provider))
      return { ...emptyAnswer("unavailable"), instanceId: provider.instanceId };

    const model = resolveModel(provider, input.model);
    let state = yield* cache.read(provider.instanceId);
    if (
      model === undefined &&
      (input.model !== undefined ||
        provider.driver === "antigravity" ||
        provider.driver === "claudeAgent" ||
        state?.limits?.windows.some((window) => window.modelIds || window.providerIds))
    ) {
      return { ...emptyAnswer("modelRequired"), instanceId: provider.instanceId };
    }
    let now = yield* Clock.currentTimeMillis;
    const runExhaustion = Effect.fnUntraced(function* (
      target: ServerProvider,
      limits: ServerProviderUsageLimits | undefined,
      time: number,
    ) {
      if (!model) return undefined;
      const reset = modelReset(target, limits, model, time, yield* Ref.get(blocked));
      return reset ? exhaustedAnswer(target.instanceId, model, reset) : undefined;
    });
    const assess = (
      target: ServerProvider,
      limits: ServerProviderUsageLimits | undefined,
      time: number,
    ) => assessUsage(target, limits, model ?? null, input.minimumRemainingPercent, pace, time);
    const exhausted = yield* runExhaustion(state?.provider ?? provider, state?.limits, now);
    if (exhausted) return exhausted;
    let key = probeKey(provider, state?.localLimits);
    let result = assess(provider, state?.limits, now);
    if (
      (!result || result.answer === "unknown") &&
      (yield* canFetch(key, state?.localLimits, now))
    ) {
      state = yield* synchronize(state?.provider ?? provider, key);
      now = yield* Clock.currentTimeMillis;
      if (!state || !isNativeQuotaRefreshTarget(state.provider)) {
        return { ...emptyAnswer("unavailable"), instanceId: provider.instanceId };
      }
      const exhausted = yield* runExhaustion(state.provider, state.limits, now);
      if (exhausted) return exhausted;
      key = probeKey(state.provider, state.localLimits);
      result = assess(state.provider, state.limits, now);
    }
    if (
      (!result || result.answer === "unknown") &&
      (yield* canFetch(key, state?.localLimits, now))
    ) {
      yield* fetch(key, provider.instanceId, now);
      state = yield* cache.read(provider.instanceId);
      now = yield* Clock.currentTimeMillis;
      if (!state || !isNativeQuotaRefreshTarget(state.provider)) {
        return { ...emptyAnswer("unavailable"), instanceId: provider.instanceId };
      }
      const exhausted = yield* runExhaustion(state.provider, state.limits, now);
      if (exhausted) return exhausted;
      const refreshedKey = state.localLimits?.accountKey;
      if (refreshedKey && refreshedKey !== key) {
        yield* Ref.update(attempts, (previous) => {
          if (previous.has(refreshedKey)) return previous;
          return new Map(previous).set(refreshedKey, { attemptedAt: now });
        });
      }
      result = assess(state.provider, state.limits, now);
    }
    return {
      answer: result?.answer ?? "unknown",
      ...(result?.answer !== "yes" && result?.answer !== "no"
        ? {
            reason: state?.limits?.lastProbeFailedAt
              ? ("probeFailed" as const)
              : ("noCurrentReading" as const),
          }
        : {}),
      instanceId: provider.instanceId,
      model: model ?? null,
      window: result?.window ?? null,
      resetsAt: result?.window.resetsAt ?? null,
      boundUsedPercent: result?.bound ?? null,
      checkedAt: result?.window.checkedAt ?? null,
      nextFetchAt: isoOrNull(
        Math.max(result?.dueAt ?? now, yield* cooldownAt(key, state?.localLimits)),
      ),
    } satisfies UsageCheckResult;
  });

  const refresh = Effect.fn("ProviderUsageCheck.refresh")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const state = yield* cache.read(instanceId);
    if (!state || !isNativeQuotaRefreshTarget(state.provider)) return;
    const dueKey = Effect.fnUntraced(function* (reading: typeof state, now: number) {
      const key = probeKey(reading.provider, reading.localLimits);
      return (yield* Ref.get(attempts)).get(key)?.pending ||
        (now >= nextQuotaDisplayRead(reading.limits, now) &&
          (yield* canFetch(key, reading.localLimits, now)))
        ? key
        : undefined;
    });
    const initialKey = yield* dueKey(state, yield* Clock.currentTimeMillis);
    if (!initialKey) return;
    const shared = yield* synchronize(state.provider, initialKey);
    if (!shared || !isNativeQuotaRefreshTarget(shared.provider)) return;
    const now = yield* Clock.currentTimeMillis;
    const key = yield* dueKey(shared, now);
    if (key) yield* fetch(key, instanceId, now);
  });

  return ProviderUsageChecks.of({ cached, check, refresh, bindRun });
});

export const layer = Layer.effect(ProviderUsageChecks, make);
