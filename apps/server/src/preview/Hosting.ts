import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { isPrivateNetworkHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import { PREVIEW_URL_MAX_LENGTH, type DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PreviewHostingLeaseId,
  type PreviewHostingLeaseSummary as ContractPreviewHostingLeaseSummary,
  type PreviewHostingLeaseMetadata,
  type PreviewHostingRecoverInput,
  type PreviewHostingRecoverResult,
} from "@t3tools/contracts/previewHosting";
import type { TerminalOpenInput } from "@t3tools/contracts/terminal";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpClient from "effect/http/HttpClient";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "./PortScanner.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as HostingAuth from "./HostingAuth.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as NetService from "@t3tools/shared/Net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as WorkspaceAcquisition from "../workspace/WorkspaceAcquisition.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export const PREVIEW_HOSTING_LEASE_MS = 24 * 60 * 60 * 1_000;
const WARM_PROCESS_LIMIT = 8;
const READY_TIMEOUT_MS = 30_000;
const EXPIRED_TERMINAL_RETRY_MS = 60_000;
const STATE_VERSION = 1;
const HOSTING_STATE_FILE = "preview-hosting.json";
const READINESS_MESSAGE_MAX_CHARS = 1_024;

const LeaseStatus = Schema.Literals(["starting", "active", "sleeping", "expired"]);
const EnvironmentOverrides = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)).check(Schema.isMaxLength(128)),
  Schema.String.check(Schema.isMaxLength(8_192)),
).check(Schema.isMaxProperties(128));

export const PreviewHostingLease = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  terminalId: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  env: Schema.optional(EnvironmentOverrides),
  browserAuth: Schema.optional(Schema.Literal("t3-dev")),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  url: Schema.String.check(Schema.isMaxLength(PREVIEW_URL_MAX_LENGTH)),
  handedOffAt: Schema.String,
  expiresAt: Schema.String,
  runId: Schema.optional(Schema.String.check(Schema.isUUID(4))),
  status: LeaseStatus,
  cleanupPending: Schema.optional(Schema.Boolean),
});
export type PreviewHostingLease = typeof PreviewHostingLease.Type;

export const toPreviewHostingLeaseSummary = (
  lease: PreviewHostingLease,
): ContractPreviewHostingLeaseSummary => ({
  leaseId: PreviewHostingLeaseId.make(lease.id),
  threadId: ThreadId.make(lease.threadId),
  url: lease.url,
  handedOffAt: lease.handedOffAt,
  expiresAt: lease.expiresAt,
  ...(lease.runId === undefined ? {} : { runId: lease.runId }),
  status: lease.status === "expired" ? "starting" : lease.status,
});

const PersistedPreviewHostingState = Schema.Struct({
  version: Schema.Literal(STATE_VERSION),
  leases: Schema.Array(PreviewHostingLease),
});
type PersistedPreviewHostingState = typeof PersistedPreviewHostingState.Type;

export class PreviewHostingError extends Schema.TaggedError<PreviewHostingError>()(
  "PreviewHostingError",
  {
    operation: Schema.Literals([
      "validate",
      "read",
      "decode",
      "persist",
      "ready",
      "stop",
      "capacity",
    ]),
    statePath: Schema.String,
    threadId: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "validate":
        return this.detail ?? "Invalid preview launch details.";
      case "ready":
        return `Preview did not become ready at ${this.url ?? "unknown URL"}.\n${this.detail ?? "No readiness diagnostics available."}`.slice(
          0,
          READINESS_MESSAGE_MAX_CHARS,
        );
      case "read":
        return `Failed to read preview leases at ${this.statePath}.`;
      case "decode":
        return `Failed to decode preview leases at ${this.statePath}.`;
      case "persist":
        return `Failed to persist preview leases at ${this.statePath}.`;
      case "stop":
        return "Failed to confirm that the preview command stopped.";
      case "capacity":
        return "All eight warm preview slots are in use. Your preview is saved. Close an active Browser view or finish its automation or recording, then retry.";
    }
  }
}

export class PreviewHosting extends Context.Service<
  PreviewHosting,
  {
    readonly setActivity: (input: {
      readonly activityId: string;
      readonly threadId: string;
      readonly url: string;
      readonly active: boolean;
    }) => Effect.Effect<void>;
    readonly launch: (input: {
      readonly threadId: string;
      readonly command: string;
      readonly cwd: string;
      readonly worktreePath?: string | null | undefined;
      readonly env?: TerminalOpenInput["env"];
      readonly browserAuth?: "t3-dev";
      readonly providerInstanceId?: TerminalOpenInput["providerInstanceId"];
      readonly url: string;
    }) => Effect.Effect<PreviewHostingLease, PreviewHostingError | TerminalManager.TerminalError>;
    readonly recover: (input: {
      readonly threadId: string;
      readonly leaseId: PreviewHostingLeaseId;
      readonly url: string;
      readonly resource?: boolean;
    }) => Effect.Effect<
      (PreviewHostingLease & { readonly restarted?: boolean }) | null,
      PreviewHostingError | TerminalManager.TerminalError
    >;
    readonly recoverForBrowser: (
      input: PreviewHostingRecoverInput,
    ) => Effect.Effect<
      PreviewHostingRecoverResult,
      PreviewHostingError | TerminalManager.TerminalError | HostingAuth.PreviewHostingAuthError
    >;
    /** Prepare a local navigation using only this thread's saved listener recipe. */
    readonly prepareNavigation: (input: {
      readonly threadId: string;
      readonly url: string;
      readonly browserUrl?: string;
    }) => Effect.Effect<
      {
        readonly managed: boolean;
        readonly bootstrapToken?: string;
        readonly localUrl?: string;
        readonly restarted?: boolean;
        readonly runId?: string | undefined;
      },
      PreviewHostingError | TerminalManager.TerminalError | HostingAuth.PreviewHostingAuthError
    >;
    readonly list: (
      threadId?: string,
    ) => Effect.Effect<ReadonlyArray<PreviewHostingLease>, PreviewHostingError>;
    readonly subscribe: (
      listener: (leases: ReadonlyArray<PreviewHostingLeaseMetadata>) => Effect.Effect<void>,
    ) => Effect.Effect<() => void, PreviewHostingError>;
    readonly ownsTerminal: (
      threadId: string,
      terminalId: string,
    ) => Effect.Effect<boolean, PreviewHostingError>;
    readonly removeThread: (
      threadId: string,
    ) => Effect.Effect<void, PreviewHostingError | TerminalManager.TerminalError>;
    readonly cleanupArchivedThread: <E, R>(
      threadId: string,
      closeTerminals: Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, E | PreviewHostingError | TerminalManager.TerminalError, R>;
    readonly withThreadPreviewLocks: <A, E, R>(
      threadIds: ReadonlyArray<string>,
      use: (
        remove: (
          threadId: string,
          workspacePath: string,
        ) => Effect.Effect<void, PreviewHostingError | TerminalManager.TerminalError>,
      ) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PreviewHostingError | TerminalManager.TerminalError, R>;
    readonly stopThread: (
      threadId: string,
    ) => Effect.Effect<
      void,
      PreviewHostingError | TerminalManager.TerminalError | TerminalManager.TerminalShutdownError
    >;
    readonly protectedWorkspacePaths: () => Effect.Effect<
      ReadonlyArray<string>,
      PreviewHostingError
    >;
    readonly protectedWorkspaceLeases: () => Effect.Effect<
      ReadonlyArray<PreviewHostingLease>,
      PreviewHostingError
    >;
  }
>()("t3/preview/Hosting/PreviewHosting") {}

const decodedState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedPreviewHostingState),
);

const normalizeLocalHttpUrl = (value: string): string | null => {
  if (value.length > PREVIEW_URL_MAX_LENGTH) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !isLoopbackHost(url.hostname)) {
      return null;
    }
    return url.href.length <= PREVIEW_URL_MAX_LENGTH ? url.href : null;
  } catch {
    return null;
  }
};

const sameEnvironment = (
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined,
): boolean => {
  const leftEntries = Object.entries(left ?? {}).toSorted(([a], [b]) => a.localeCompare(b));
  const rightEntries = Object.entries(right ?? {}).toSorted(([a], [b]) => a.localeCompare(b));
  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(([key, value], index) => {
      const other = rightEntries[index];
      return other !== undefined && key === other[0] && value === other[1];
    })
  );
};

const discoveryUrl = (value: string): string => {
  const url = new URL(value);
  url.hash = "";
  if (url.hostname === "0.0.0.0") url.hostname = "localhost";
  return url.href;
};

const discoveryPortKey = (value: string): string => {
  const url = new URL(discoveryUrl(value));
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${isLoopbackHost(url.hostname) ? "loopback" : url.hostname.toLowerCase()}:${port}`;
};

const make = Effect.gen(function* () {
  const workspaceAcquisition = yield* WorkspaceAcquisition.WorkspaceAcquisition;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const terminals = yield* TerminalManager.TerminalManager;
  const discovery = yield* PortScanner.PortDiscovery;
  const net = yield* NetService.NetService;
  const httpClient = yield* HttpClient.HttpClient;
  const statePath = path.join(config.stateDir, HOSTING_STATE_FILE);
  const persistLock = yield* Semaphore.make(1);
  // Only admission and eviction share this gate; HTTP readiness is per lease.
  const warmProcessGate = yield* Semaphore.make(1);
  const leaseLocks = yield* SynchronizedRef.make(
    new Map<string, { readonly semaphore: Semaphore.Semaphore; readonly users: number }>(),
  );
  const wakeups = yield* Queue.dropping<void>(1);

  const readState = Effect.gen(function* () {
    const raw = yield* fs.readFileString(statePath).pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new PreviewHostingError({
                  operation: "read",
                  statePath,
                  cause,
                }),
              ),
        onSuccess: (contents) => Effect.succeedSome(contents),
      }),
    );
    if (Option.isNone(raw)) return [] satisfies ReadonlyArray<PreviewHostingLease>;
    const decoded = yield* decodedState(raw.value).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewHostingError({
            operation: "decode",
            statePath,
            cause,
          }),
      ),
    );
    const invalidLease = decoded.leases.find(
      (lease) =>
        lease.id.trim().length === 0 ||
        lease.threadId.trim().length === 0 ||
        lease.terminalId.trim().length === 0 ||
        lease.command.trim().length === 0 ||
        (lease.browserAuth === "t3-dev" && !lease.env?.T3CODE_DEV_AUTH_TOKEN?.trim()) ||
        !path.isAbsolute(lease.cwd) ||
        (lease.worktreePath !== null && !path.isAbsolute(lease.worktreePath)) ||
        normalizeLocalHttpUrl(lease.url) !== lease.url ||
        !Number.isFinite(Date.parse(lease.handedOffAt)) ||
        !Number.isFinite(Date.parse(lease.expiresAt)),
    );
    if (invalidLease !== undefined) {
      return yield* new PreviewHostingError({
        operation: "decode",
        statePath,
        threadId: invalidLease.threadId,
        url: invalidLease.url,
        detail: "Persisted preview lease contains invalid identity, path, URL, or expiry data.",
      });
    }
    return decoded.leases;
  });

  const startupErrorRef = yield* SynchronizedRef.make<PreviewHostingError | null>(null);
  const initialLeases = yield* readState.pipe(
    Effect.catch((error) =>
      SynchronizedRef.set(startupErrorRef, error).pipe(
        Effect.andThen(
          Effect.logWarning(
            "preview hosting is unavailable because its lease state could not be read",
            { statePath, error: error.message },
          ),
        ),
        Effect.as([] as ReadonlyArray<PreviewHostingLease>),
      ),
    ),
  );
  const leasesRef = yield* SynchronizedRef.make<ReadonlyArray<PreviewHostingLease>>(initialLeases);
  const activities = new Map<string, { readonly threadId: string; readonly portKey: string }>();
  const lastUsedAt = new Map<string, number>();
  const reservedProcesses = new Set<string>();
  const inFlight = new Map<string, number>();
  const hasActivity = (lease: PreviewHostingLease) =>
    [...activities.values()].some(
      (activity) =>
        activity.threadId === lease.threadId && activity.portKey === discoveryPortKey(lease.url),
    );
  const isDemanded = (lease: PreviewHostingLease) =>
    hasActivity(lease) || inFlight.has(lease.id) || reservedProcesses.has(lease.id);
  // Activity is transient. Keep its idle deadline in memory instead of writing
  // hosting state twice for every streamed resource request.
  const idleExpiresAt = (lease: PreviewHostingLease) =>
    Math.max(
      Date.parse(lease.expiresAt),
      (lastUsedAt.get(lease.id) ?? -Infinity) + PREVIEW_HOSTING_LEASE_MS,
    );
  const listeners = new Set<
    (leases: ReadonlyArray<PreviewHostingLeaseMetadata>) => Effect.Effect<void>
  >();

  const retainedLeases = (leases: ReadonlyArray<PreviewHostingLease>, threadId?: string) =>
    leases
      .filter(
        (lease) =>
          lease.status !== "expired" && (threadId === undefined || lease.threadId === threadId),
      )
      .toSorted((left, right) => left.expiresAt.localeCompare(right.expiresAt));

  const leaseSummaries = (leases: ReadonlyArray<PreviewHostingLease>) =>
    Effect.succeed(
      retainedLeases(leases).map((lease) => ({
        ...toPreviewHostingLeaseSummary(lease),
        terminalId: lease.terminalId,
      })),
    );

  const publishLeases = Effect.fnUntraced(function* (leases: ReadonlyArray<PreviewHostingLease>) {
    if (listeners.size === 0) return;
    const summaries = yield* leaseSummaries(leases);
    yield* Effect.forEach([...listeners], (listener) => listener(summaries), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to deliver preview lease update", { cause }),
      ),
    );
  });

  const persistState = (leases: ReadonlyArray<PreviewHostingLease>) =>
    writeFileStringAtomically({
      filePath: statePath,
      // Launch commands and environment overrides can contain credentials.
      mode: 0o600,
      contents: `${JSON.stringify({ version: STATE_VERSION, leases } satisfies PersistedPreviewHostingState)}\n`,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewHostingError({
            operation: "persist",
            statePath,
            cause,
          }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const changeLeases = <A>(
    f: (
      current: ReadonlyArray<PreviewHostingLease>,
    ) => readonly [A, ReadonlyArray<PreviewHostingLease>],
    wakeWorker = true,
  ) =>
    persistLock.withPermit(
      Effect.gen(function* () {
        const current = yield* SynchronizedRef.get(leasesRef);
        const [result, next] = f(current);
        yield* persistState(next);
        yield* SynchronizedRef.set(leasesRef, next);
        yield* publishLeases(next);
        if (wakeWorker) yield* Queue.offer(wakeups, undefined);
        return result;
      }),
    );

  const withLeaseSemaphore = <A, E, R>(
    leaseId: string,
    use: (semaphore: Semaphore.Semaphore) => Effect.Effect<A, E, R>,
  ) => {
    const acquire = SynchronizedRef.modifyEffect(leaseLocks, (current) => {
      const existing = current.get(leaseId);
      if (existing) {
        const next = new Map(current);
        const entry = { ...existing, users: existing.users + 1 };
        next.set(leaseId, entry);
        return Effect.succeed([entry, next] as const);
      }
      return Semaphore.make(1).pipe(
        Effect.map((created) => {
          const next = new Map(current);
          const entry = { semaphore: created, users: 1 };
          next.set(leaseId, entry);
          return [entry, next] as const;
        }),
      );
    });
    return Effect.acquireUseRelease(
      acquire,
      (entry) => use(entry.semaphore),
      ({ semaphore }) =>
        SynchronizedRef.update(leaseLocks, (current) => {
          const entry = current.get(leaseId);
          if (entry === undefined || entry.semaphore !== semaphore) return current;
          const next = new Map(current);
          if (entry.users === 1) next.delete(leaseId);
          else next.set(leaseId, { ...entry, users: entry.users - 1 });
          return next;
        }),
    );
  };
  const withLeaseLock = <A, E, R>(leaseId: string, effect: Effect.Effect<A, E, R>) =>
    withLeaseSemaphore(leaseId, (semaphore) => semaphore.withPermit(effect));
  const tryWithLeaseLock = <A, E, R>(leaseId: string, effect: Effect.Effect<A, E, R>) =>
    withLeaseSemaphore(leaseId, (semaphore) => semaphore.withPermitsIfAvailable(1)(effect));

  const nowMillis = Effect.map(DateTime.now, (now) => DateTime.toEpochMillis(now));
  const setActivity: PreviewHosting["Service"]["setActivity"] = Effect.fn(
    "PreviewHosting.setActivity",
  )(function* (input) {
    const previous = activities.get(input.activityId);
    activities.delete(input.activityId);
    const normalized = normalizeLocalHttpUrl(input.url);
    const next =
      input.active && normalized !== null
        ? { threadId: input.threadId, portKey: discoveryPortKey(normalized) }
        : undefined;
    if (next !== undefined) activities.set(input.activityId, next);
    const usedAt = yield* nowMillis;
    for (const lease of yield* SynchronizedRef.get(leasesRef)) {
      if (
        [previous, next].some(
          (activity) =>
            activity?.threadId === lease.threadId &&
            activity.portKey === discoveryPortKey(lease.url),
        )
      ) {
        lastUsedAt.set(lease.id, usedAt);
      }
    }
    yield* Queue.offer(wakeups, undefined);
  }, warmProcessGate.withPermit);
  const findLease = (leaseId: string) =>
    SynchronizedRef.get(leasesRef).pipe(
      Effect.map((leases) => leases.find((lease) => lease.id === leaseId) ?? null),
    );

  const setLease = (lease: PreviewHostingLease, wakeWorker = true) =>
    changeLeases(
      (leases) => [undefined, leases.map((entry) => (entry.id === lease.id ? lease : entry))],
      wakeWorker,
    );

  const removeLease = (leaseId: string) =>
    changeLeases((leases) => [undefined, leases.filter((lease) => lease.id !== leaseId)]);

  const startupError = yield* SynchronizedRef.get(startupErrorRef);

  const terminalSummary = (lease: PreviewHostingLease) =>
    terminals.refreshMetadata.pipe(
      Effect.andThen(terminals.metadata),
      Effect.map(
        (summaries) =>
          summaries.find(
            (summary) =>
              summary.threadId === lease.threadId && summary.terminalId === lease.terminalId,
          ) ?? null,
      ),
    );

  const failReadiness = Effect.fn("PreviewHosting.failReadiness")(function* (
    lease: PreviewHostingLease,
    readiness: string,
  ) {
    const summary = yield* terminalSummary(lease);
    const terminal =
      summary === null
        ? "Terminal metadata unavailable."
        : `Terminal: ${summary.status}; running subprocess: ${summary.hasRunningSubprocess ? "yes" : "no"}${summary.exitCode === null ? "" : `; exit code: ${summary.exitCode}`}${summary.exitSignal === null ? "" : `; signal: ${summary.exitSignal}`}.`;
    return yield* new PreviewHostingError({
      operation: "ready",
      statePath,
      threadId: lease.threadId,
      url: new URL(lease.url).origin,
      detail: `${readiness}\n${terminal}\nTerminal output is omitted because it may contain credentials.`,
    });
  });

  const waitForReady = Effect.fn("PreviewHosting.waitForReady")(function* (
    lease: PreviewHostingLease,
    relaunchIdleCommand?: Effect.Effect<
      boolean,
      PreviewHostingError | TerminalManager.TerminalError
    >,
  ) {
    let observation = "No HTTP response was attributed to the owned preview terminal.";
    const timeoutMs = READY_TIMEOUT_MS;
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<
          DiscoveredLocalServer | null,
          PreviewHostingError | TerminalManager.TerminalError
        >();
        yield* Effect.acquireRelease(
          subscribe((leases) =>
            leases.some((entry) => entry.leaseId === lease.id)
              ? Effect.void
              : Deferred.succeed(ready, null).pipe(Effect.asVoid),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        );
        const refreshRequests = yield* Queue.dropping<void>(1);
        const checkReady = (servers: ReadonlyArray<DiscoveredLocalServer>) => {
          const expectedUrl = discoveryUrl(lease.url);
          const responding = servers.find((server) => discoveryUrl(server.url) === expectedUrl);
          if (responding !== undefined) {
            observation = "HTTP responded, but ownership did not match the preview terminal.";
          }
          const match = servers.find((server) => {
            if (discoveryUrl(server.url) !== expectedUrl) return false;
            if (server.terminal === null) return false;
            return (
              server.terminal.threadId === lease.threadId &&
              server.terminal.terminalId === lease.terminalId
            );
          });
          return { responding, match };
        };
        // Scanner callbacks must return before refreshing metadata or scanning again.
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              yield* Queue.take(refreshRequests);
              yield* terminals.refreshMetadata;
              let refreshed = checkReady(yield* discovery.scan([lease.url]));
              if (
                refreshed.responding === undefined &&
                relaunchIdleCommand !== undefined &&
                (yield* relaunchIdleCommand)
              ) {
                refreshed = checkReady(yield* discovery.scan([lease.url]));
              }
              if (refreshed.match) yield* Deferred.succeed(ready, refreshed.match);
              // The fresh scan is checked directly, never queued for another refresh.
            }),
          ).pipe(Effect.catchCause((cause) => Deferred.failCause(ready, cause))),
        );
        // Explicit readiness must progress even when background discovery is paused
        // or another consumer already retains it. Stop retrying with this wait's scope.
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.sleep(Duration.seconds(3)).pipe(
              Effect.andThen(Queue.offer(refreshRequests, undefined)),
            ),
          ),
        );
        yield* discovery.subscribe(
          { configuredUrls: [lease.url], initialSnapshot: [] },
          (servers) => {
            const { responding, match } = checkReady(servers);
            if (match) return Deferred.succeed(ready, match).pipe(Effect.asVoid);
            return responding === undefined
              ? Effect.void
              : Queue.offer(refreshRequests, undefined).pipe(Effect.asVoid);
          },
        );
        yield* discovery.retain;
        return yield* Deferred.await(ready);
      }),
    ).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
    if (Option.isNone(result)) {
      return yield* failReadiness(lease, `${observation} Readiness deadline: ${timeoutMs} ms.`);
    }
    return result.value;
  });

  const verifyLaunchOwnership = Effect.fn("PreviewHosting.verifyLaunchOwnership")(function* (
    lease: PreviewHostingLease,
  ) {
    const summary = yield* terminalSummary(lease);
    const servers = yield* discovery.scan([lease.url]);
    const server = servers.find((entry) => discoveryUrl(entry.url) === discoveryUrl(lease.url));
    if (server === undefined) return { summary, responding: false };

    const ownsRunningSubprocess = summary?.status === "running" && summary.hasRunningSubprocess;
    const serverOwner = server.terminal;
    const attributedToLease =
      serverOwner?.threadId === lease.threadId && serverOwner.terminalId === lease.terminalId;
    if (!ownsRunningSubprocess || !attributedToLease) {
      return yield* new PreviewHostingError({
        operation: "validate",
        statePath,
        threadId: lease.threadId,
        url: lease.url,
        detail: "Preview URL is already served by a process this preview terminal does not own.",
      });
    }
    return { summary, responding: true };
  });

  const openInput = (lease: PreviewHostingLease): TerminalOpenInput => ({
    threadId: lease.threadId,
    terminalId: lease.terminalId,
    cwd: lease.cwd,
    worktreePath: lease.worktreePath,
    ...(lease.env === undefined ? {} : { env: lease.env }),
    ...(lease.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: lease.providerInstanceId }),
  });

  const launchCommandIfNeeded = Effect.fn("PreviewHosting.launchCommandIfNeeded")(function* (
    lease: PreviewHostingLease,
    onLaunchStarted: () => void,
  ) {
    const summary = yield* terminalSummary(lease);
    const latest = yield* findLease(lease.id);
    if (latest === null || latest.status === "expired") return false;
    if (summary?.status === "running" && summary.hasRunningSubprocess) return true;
    yield* admitProcess(lease);
    yield* Effect.sync(onLaunchStarted);
    yield* terminals.open(openInput(lease));
    yield* terminals.write({
      threadId: lease.threadId,
      terminalId: lease.terminalId,
      data: lease.command.endsWith("\n") ? lease.command : `${lease.command}\n`,
    });
    return true;
  });

  const closeOwnedTerminal = Effect.fn("PreviewHosting.closeOwnedTerminal")(function* (
    lease: PreviewHostingLease,
  ) {
    yield* terminals.close({
      threadId: lease.threadId,
      terminalId: lease.terminalId,
      deleteHistory: true,
    });
    // Closing detaches the PTY immediately; its bounded signal escalation finishes later.
    yield* terminals.waitForThreadShutdown(lease.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewHostingError({
            operation: "stop",
            statePath,
            threadId: lease.threadId,
            cause,
          }),
      ),
    );
  });

  const reserveExpiryLocked = Effect.fn("PreviewHosting.reserveExpiryLocked")(function* (
    lease: PreviewHostingLease,
  ) {
    const currentTime = yield* nowMillis;
    let latest = yield* findLease(lease.id);
    if (latest === null) return null;
    if (
      latest.status !== "expired" &&
      !latest.cleanupPending &&
      (latest.status === "sleeping" || isDemanded(latest) || idleExpiresAt(latest) > currentTime)
    )
      return null;
    if (latest.status !== "expired" && !latest.cleanupPending) {
      latest = { ...latest, status: "sleeping", cleanupPending: true };
      yield* setLease(latest, false);
    }
    return latest;
  });

  const completeExpiryLocked = Effect.fn("PreviewHosting.completeExpiryLocked")(function* (
    lease: PreviewHostingLease,
  ) {
    yield* closeOwnedTerminal(lease).pipe(
      Effect.tap(() =>
        lease.status === "expired"
          ? removeLease(lease.id)
          : setLease({ ...lease, cleanupPending: false }, false),
      ),
      Effect.catch((error) =>
        Effect.logWarning("failed to close expired preview terminal", {
          threadId: lease.threadId,
          terminalId: lease.terminalId,
          error: error.message,
        }),
      ),
    );
  });

  const expireLocked = Effect.fn("PreviewHosting.expireLocked")(function* (
    lease: PreviewHostingLease,
  ) {
    const reserved = yield* reserveExpiryLocked(lease);
    if (reserved !== null) yield* completeExpiryLocked(reserved);
  });

  const stopRecoveryLocked = Effect.fnUntraced(function* (leaseId: string) {
    const sleeping = yield* persistLock.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* SynchronizedRef.get(leasesRef);
          const latest = current.find((lease) => lease.id === leaseId);
          if (latest === undefined || latest.status === "expired") return null;
          const pending = { ...latest, status: "sleeping" as const, cleanupPending: true };
          const next = current.map((lease) => (lease.id === leaseId ? pending : lease));
          yield* persistState(next).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to persist preview recovery cleanup", {
                error: error.message,
              }),
            ),
          );
          // A disk failure must not skip the owned close or its in-memory retry.
          yield* SynchronizedRef.set(leasesRef, next);
          yield* publishLeases(next);
          yield* Queue.offer(wakeups, undefined);
          return pending;
        }),
      ),
    );
    if (sleeping !== null) yield* expireLocked(sleeping);
  });

  const admitProcess = Effect.fn("PreviewHosting.admitProcess")(function* (
    requested: PreviewHostingLease,
  ) {
    if (reservedProcesses.has(requested.id)) return;
    const lockedVictims = new Set<string>();
    while (true) {
      const leases = yield* SynchronizedRef.get(leasesRef);
      yield* terminals.refreshMetadata;
      const summaries = yield* terminals.metadata;
      const occupied = leases.filter(
        (lease) =>
          lease.cleanupPending ||
          reservedProcesses.has(lease.id) ||
          summaries.some(
            (summary) =>
              summary.threadId === lease.threadId &&
              summary.terminalId === lease.terminalId &&
              summary.status === "running" &&
              summary.hasRunningSubprocess,
          ),
      );
      if (occupied.length < WARM_PROCESS_LIMIT) {
        reservedProcesses.add(requested.id);
        return;
      }
      const victim = occupied
        .filter(
          (lease) =>
            lease.id !== requested.id &&
            lease.status !== "starting" &&
            lease.status !== "expired" &&
            !lease.cleanupPending &&
            !reservedProcesses.has(lease.id) &&
            !lockedVictims.has(lease.id) &&
            !hasActivity(lease),
        )
        .toSorted(
          (left, right) =>
            (lastUsedAt.get(left.id) ?? Date.parse(left.expiresAt) - PREVIEW_HOSTING_LEASE_MS) -
            (lastUsedAt.get(right.id) ?? Date.parse(right.expiresAt) - PREVIEW_HOSTING_LEASE_MS),
        )[0];
      if (victim !== undefined) {
        // Recovery holds its lease lock before requesting admission. Never wait
        // for that lock while holding the admission gate in the opposite order.
        const unloaded = yield* tryWithLeaseLock(
          victim.id,
          Effect.suspend(() =>
            inFlight.has(victim.id)
              ? Effect.succeed(false)
              : stopRecoveryLocked(victim.id).pipe(Effect.as(true)),
          ),
        );
        if (Option.isNone(unloaded) || !unloaded.value) {
          lockedVictims.add(victim.id);
          continue;
        }
        const stopped = yield* findLease(victim.id);
        if (stopped === null || !stopped.cleanupPending) continue;
      }
      const latest = yield* findLease(requested.id);
      if (latest !== null && latest.status !== "expired") {
        yield* setLease({ ...latest, status: "sleeping", cleanupPending: false });
      }
      return yield* new PreviewHostingError({ operation: "capacity", statePath });
    }
  }, warmProcessGate.withPermit);

  const ensureLeaseReady = (leaseId: string, resource = false) =>
    Effect.suspend(() => {
      let launchedCommand = false;
      return Effect.acquireUseRelease(
        Effect.sync(() => inFlight.set(leaseId, (inFlight.get(leaseId) ?? 0) + 1)),
        () =>
          withLeaseLock(
            leaseId,
            Effect.gen(function* () {
              let lease = yield* findLease(leaseId);
              if (lease === null) return null;
              const currentTime = yield* nowMillis;
              if (lease.status === "expired") {
                yield* expireLocked(lease);
                return null;
              }
              if (
                lease.cleanupPending ||
                (lease.status !== "sleeping" && idleExpiresAt(lease) <= currentTime)
              ) {
                yield* expireLocked(lease);
                lease = yield* findLease(leaseId);
                if (lease === null || lease.status === "expired") return null;
                if (lease.cleanupPending) {
                  yield* closeOwnedTerminal(lease);
                  lease = { ...lease, cleanupPending: false };
                  yield* setLease(lease);
                }
              }

              const acquired = yield* acquirePreviewInput(lease);
              if (acquired.cwd !== lease.cwd || acquired.worktreePath !== lease.worktreePath) {
                lease = acquired;
                yield* setLease(lease);
              }
              const startsHandoff = lease.status === "starting";
              const previous = yield* verifyLaunchOwnership(lease);
              // Media already holds activity for the response lifetime. Fresh
              // ownership is enough for a healthy app; do not repeat readiness,
              // persistence, and subscriber updates for every HEAD or range.
              if (resource && lease.status === "active" && previous.responding) {
                const latest = yield* findLease(lease.id);
                if (latest === null || latest.status === "expired") return null;
                lastUsedAt.set(lease.id, yield* nowMillis);
                return { lease: latest, restarted: false };
              }
              if (
                !startsHandoff &&
                !previous.responding &&
                previous.summary?.status === "running" &&
                previous.summary.hasRunningSubprocess
              ) {
                const target = new URL(discoveryUrl(lease.url));
                const listening = yield* net.hasListenerOnHost(
                  Number(target.port || (target.protocol === "https:" ? 443 : 80)),
                  normalizeHostname(target.hostname),
                );
                // Prompt helpers and unknown shell identities can stay active after
                // the app exits. A live listener may still be warming and must stay put.
                if (!listening) yield* closeOwnedTerminal(lease);
              }
              let commandLaunched = false;
              const onLaunchStarted = () => {
                commandLaunched = true;
                launchedCommand = true;
              };
              if (!(yield* launchCommandIfNeeded(lease, onLaunchStarted))) {
                const latest = yield* findLease(lease.id);
                if (latest !== null) yield* expireLocked(latest);
                return null;
              }
              const relaunchIdleCommand = Effect.gen(function* () {
                if (commandLaunched) return false;
                const { summary: terminal } = yield* verifyLaunchOwnership(lease);
                if (terminal?.status === "running" && terminal.hasRunningSubprocess) return false;
                yield* launchCommandIfNeeded(lease, onLaunchStarted);
                return commandLaunched;
              });
              if (
                (yield* waitForReady(lease, commandLaunched ? undefined : relaunchIdleCommand)) ===
                null
              ) {
                const latest = yield* findLease(lease.id);
                if (latest !== null) yield* expireLocked(latest);
                return null;
              }
              const afterReady = yield* findLease(lease.id);
              const completedAt = yield* nowMillis;
              if (afterReady === null || afterReady.status === "expired") {
                if (afterReady !== null) yield* expireLocked(afterReady);
                return null;
              }
              const readyTerminal = yield* terminalSummary(lease);
              if (readyTerminal?.status !== "running" || !readyTerminal.hasRunningSubprocess) {
                return yield* failReadiness(
                  lease,
                  "HTTP responded, but the preview command is no longer running.",
                );
              }
              const handedOffAt = startsHandoff ? completedAt : Date.parse(afterReady.handedOffAt);
              const active = {
                ...afterReady,
                ...(commandLaunched ? { runId: yield* random.uuidV4().pipe(Effect.orDie) } : {}),
                ...(startsHandoff
                  ? {
                      handedOffAt: DateTime.formatIso(DateTime.makeUnsafe(handedOffAt)),
                    }
                  : {}),
                expiresAt: DateTime.formatIso(
                  DateTime.makeUnsafe(completedAt + PREVIEW_HOSTING_LEASE_MS),
                ),
                cleanupPending: false,
                status: "active" as const,
              };
              const committed = yield* changeLeases((leases) => {
                const latest = leases.find((entry) => entry.id === lease.id);
                if (latest === undefined || latest.status === "expired") return [null, leases];
                return [active, leases.map((entry) => (entry.id === lease.id ? active : entry))];
              });
              if (committed === null) {
                const latest = yield* findLease(lease.id);
                if (latest !== null) yield* expireLocked(latest);
              }
              if (committed !== null) lastUsedAt.set(committed.id, completedAt);
              return committed === null ? null : { lease: committed, restarted: commandLaunched };
            }).pipe(
              Effect.catchIf(
                (error) =>
                  !(error._tag === "PreviewHostingError" && error.operation === "capacity"),
                (error) =>
                  Effect.gen(function* () {
                    yield* stopRecoveryLocked(leaseId).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("failed to clean up preview recovery", { cause }),
                      ),
                    );
                    return yield* error;
                  }),
              ),
              Effect.onExit((exit) =>
                launchedCommand && Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
                  ? stopRecoveryLocked(leaseId).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("failed to clean up interrupted preview recovery", {
                          cause,
                        }),
                      ),
                    )
                  : Effect.void,
              ),
            ),
          ),
        () =>
          Effect.sync(() => {
            const users = inFlight.get(leaseId) ?? 1;
            if (users === 1) {
              inFlight.delete(leaseId);
              reservedProcesses.delete(leaseId);
            } else inFlight.set(leaseId, users - 1);
          }).pipe(Effect.andThen(Queue.offer(wakeups, undefined))),
      );
    });

  const cleanupFailedLaunch = (lease: PreviewHostingLease) =>
    withLeaseLock(
      lease.id,
      Effect.gen(function* () {
        const latest = yield* findLease(lease.id);
        // A concurrent launch may already have handed this reservation off.
        if (latest === null || latest.status === "active") return;
        if (latest.status === "sleeping" && !latest.cleanupPending) {
          yield* removeLease(latest.id).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to remove failed preview reservation", {
                threadId: lease.threadId,
                terminalId: lease.terminalId,
                error: error.message,
              }),
            ),
          );
          return;
        }
        const expired = { ...latest, status: "expired" as const };
        yield* persistLock.withPermit(
          Effect.gen(function* () {
            const next = (yield* SynchronizedRef.get(leasesRef)).map((entry) =>
              entry.id === expired.id ? expired : entry,
            );
            yield* persistState(next).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to persist failed preview lease cleanup state", {
                  threadId: lease.threadId,
                  terminalId: lease.terminalId,
                  error: error.message,
                }),
              ),
            );
            yield* SynchronizedRef.set(leasesRef, next);
            yield* publishLeases(next);
          }),
        );
        yield* expireLocked(expired).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to clean up failed preview terminal", {
              threadId: lease.threadId,
              terminalId: lease.terminalId,
              error: error.message,
            }),
          ),
        );
        yield* Queue.offer(wakeups, undefined);
      }),
    );

  const canonicalWorkspacePath = (value: string) => {
    const resolved = path.resolve(value);
    return fs.realPath(resolved).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed(resolved) : Effect.fail(error),
      }),
    );
  };

  const acquirePreviewInput = Effect.fn("PreviewHosting.acquireWorkspace")(function* <
    Input extends {
      readonly cwd: string;
      readonly worktreePath?: string | null;
      readonly threadId: string;
      readonly url: string;
      readonly env?: Record<string, string> | undefined;
    },
  >(input: Input) {
    const root = input.worktreePath ?? input.cwd;
    const acquired = yield* withWorkspaceLease(
      root,
      workspaceAcquisition.acquire({
        path: root,
        threadId: ThreadId.make(input.threadId),
        purpose: "preview",
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewHostingError({
            operation: "validate",
            statePath,
            threadId: input.threadId,
            url: input.url,
            cause,
          }),
      ),
    );
    return {
      ...input,
      cwd:
        input.worktreePath == null
          ? acquired.path
          : path.resolve(acquired.path, path.relative(root, input.cwd)),
      ...(input.worktreePath == null ? {} : { worktreePath: acquired.path }),
      ...(input.env?.T3CODE_WORKTREE_PATH === undefined
        ? {}
        : {
            env: { ...input.env, T3CODE_WORKTREE_PATH: acquired.path },
          }),
    };
  });

  const containingWorktree = Effect.fn("PreviewHosting.containingWorktree")(function* (
    cwd: string,
  ) {
    let directory = path.resolve(cwd);
    while (true) {
      if (yield* fs.exists(path.join(directory, ".git"))) return directory;
      const parent = path.dirname(directory);
      if (parent === directory) return null;
      directory = parent;
    }
  });

  // Only same-thread reservations wait for terminal cleanup. Readiness stays
  // outside this lock so cleanup can cancel launches and recoveries immediately.
  const threadLocks = yield* KeyedLock.make<string>();
  const ownerIsArchived = (threadId: string) =>
    projections.getThread(ThreadId.make(threadId)).pipe(
      Effect.map((thread) => thread.archivedAt !== null || thread.deletedAt !== null),
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(true) }),
      Effect.mapError(
        (cause) =>
          new PreviewHostingError({
            operation: "validate",
            statePath,
            threadId,
            detail: "Preview owner unavailable.",
            cause,
          }),
      ),
    );
  const launchGate = yield* Semaphore.make(1);
  const launch: PreviewHosting["Service"]["launch"] = Effect.fn("PreviewHosting.launch")(
    function* (requestedInput) {
      let input = yield* Effect.gen(function* () {
        const cwd = path.isAbsolute(requestedInput.cwd)
          ? yield* canonicalWorkspacePath(requestedInput.cwd)
          : requestedInput.cwd;
        const worktreePath =
          requestedInput.worktreePath == null
            ? path.isAbsolute(cwd)
              ? yield* containingWorktree(cwd)
              : null
            : path.isAbsolute(requestedInput.worktreePath)
              ? yield* canonicalWorkspacePath(requestedInput.worktreePath)
              : requestedInput.worktreePath;
        return { ...requestedInput, cwd, worktreePath };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new PreviewHostingError({
              operation: "validate",
              statePath,
              threadId: requestedInput.threadId,
              url: requestedInput.url,
              cause,
            }),
        ),
      );
      const leaseForCleanup = yield* SynchronizedRef.make<PreviewHostingLease | null>(null);
      const operation = Effect.gen(function* () {
        const reservation = launchGate.withPermit(
          withWorkspaceLease(
            path.resolve(input.worktreePath ?? input.cwd),
            Effect.gen(function* () {
              if (yield* ownerIsArchived(input.threadId)) {
                return yield* new PreviewHostingError({
                  operation: "validate",
                  statePath,
                  threadId: input.threadId,
                  detail: "Thread is archived.",
                });
              }
              input = yield* acquirePreviewInput(input);
              if (startupError !== null) return yield* startupError;
              const normalizedUrl = normalizeLocalHttpUrl(input.url);
              if (normalizedUrl === null) {
                return yield* new PreviewHostingError({
                  operation: "validate",
                  statePath,
                  threadId: input.threadId,
                  url: input.url,
                  detail: "Preview leases require a valid local HTTP or HTTPS URL.",
                });
              }
              if (input.command.trim().length === 0 || input.cwd.trim().length === 0) {
                return yield* new PreviewHostingError({
                  operation: "validate",
                  statePath,
                  threadId: input.threadId,
                  url: normalizedUrl,
                  detail: "Preview command and working directory are required.",
                });
              }
              if (input.browserAuth === "t3-dev" && !input.env?.T3CODE_DEV_AUTH_TOKEN?.trim()) {
                return yield* new PreviewHostingError({
                  operation: "validate",
                  statePath,
                  threadId: input.threadId,
                  url: normalizedUrl,
                  detail:
                    "T3 development browser auth requires T3CODE_DEV_AUTH_TOKEN in the preview environment overrides.",
                });
              }
              if (
                !path.isAbsolute(input.cwd) ||
                (input.worktreePath != null && !path.isAbsolute(input.worktreePath))
              ) {
                return yield* new PreviewHostingError({
                  operation: "validate",
                  statePath,
                  threadId: input.threadId,
                  url: normalizedUrl,
                  detail: "Preview working directory and worktree path must be absolute.",
                });
              }
              const cwd = path.resolve(input.cwd);
              const worktreePath =
                input.worktreePath == null ? null : path.resolve(input.worktreePath);

              const createdAtMillis = yield* nowMillis;
              const existing = yield* SynchronizedRef.get(leasesRef).pipe(
                Effect.map((leases) =>
                  leases
                    .filter((lease) => lease.status !== "expired")
                    .toSorted((left, right) => right.handedOffAt.localeCompare(left.handedOffAt)),
                ),
              );
              const sameLease = existing.find(
                (lease) => lease.threadId === input.threadId && lease.url === normalizedUrl,
              );
              const portConflict = existing.find(
                (lease) => discoveryPortKey(lease.url) === discoveryPortKey(normalizedUrl),
              );
              if (sameLease !== undefined) {
                if (portConflict !== undefined && portConflict.id !== sameLease.id) {
                  return yield* new PreviewHostingError({
                    operation: "validate",
                    statePath,
                    threadId: input.threadId,
                    url: normalizedUrl,
                    detail: "A live preview lease already owns this discovery port.",
                  });
                }
                if (
                  sameLease.command !== input.command ||
                  sameLease.cwd !== cwd ||
                  sameLease.worktreePath !== worktreePath ||
                  sameLease.providerInstanceId !== input.providerInstanceId ||
                  sameLease.browserAuth !== input.browserAuth ||
                  !sameEnvironment(sameLease.env, input.env)
                ) {
                  return yield* new PreviewHostingError({
                    operation: "validate",
                    statePath,
                    threadId: input.threadId,
                    url: normalizedUrl,
                    detail:
                      "A live preview lease already owns this URL with a different launch command.",
                  });
                }
                if (sameLease.status === "starting") {
                  yield* SynchronizedRef.set(leaseForCleanup, sameLease);
                }
                return { lease: sameLease } as const;
              }
              if (portConflict !== undefined) {
                return yield* new PreviewHostingError({
                  operation: "validate",
                  statePath,
                  threadId: input.threadId,
                  url: normalizedUrl,
                  detail: `A live preview lease already owns discovery port ${new URL(normalizedUrl).port || (new URL(normalizedUrl).protocol === "https:" ? "443" : "80")}.`,
                });
              }

              const id = yield* random.uuidV4().pipe(Effect.orDie);
              const handedOffAt = DateTime.formatIso(DateTime.makeUnsafe(createdAtMillis));
              const lease: PreviewHostingLease = {
                id,
                threadId: input.threadId,
                terminalId: `preview-${id}`,
                command: input.command,
                cwd,
                worktreePath,
                ...(input.env === undefined ? {} : { env: input.env }),
                ...(input.browserAuth === undefined ? {} : { browserAuth: input.browserAuth }),
                ...(input.providerInstanceId === undefined
                  ? {}
                  : { providerInstanceId: input.providerInstanceId }),
                url: normalizedUrl,
                handedOffAt,
                expiresAt: DateTime.formatIso(
                  DateTime.makeUnsafe(createdAtMillis + PREVIEW_HOSTING_LEASE_MS),
                ),
                status: "starting",
              };
              yield* Effect.uninterruptible(
                SynchronizedRef.set(leaseForCleanup, lease).pipe(
                  Effect.andThen(changeLeases((leases) => [undefined, [...leases, lease]])),
                ),
              );
              return { lease } as const;
            }),
          ),
        );
        const selected = yield* threadLocks.withLock(input.threadId, reservation);

        // The durable reservation is visible to cleanup before the workspace lock
        // is released. TerminalManager.open takes the same lock itself, so readiness
        // must run after this short reservation section rather than inside it.
        const ensureReady = ensureLeaseReady(selected.lease.id);
        const started = yield* ensureReady.pipe(
          Effect.catchIf(
            (error) => error._tag === "PreviewHostingError" && error.operation === "capacity",
            (error) =>
              SynchronizedRef.set(leaseForCleanup, null).pipe(Effect.andThen(Effect.fail(error))),
          ),
        );
        if (started === null) {
          return yield* failReadiness(
            selected.lease,
            "The preview lease expired before readiness completed.",
          );
        }
        return started.lease;
      });
      return yield* operation.pipe(
        Effect.onError(() =>
          SynchronizedRef.get(leaseForCleanup).pipe(
            Effect.flatMap((lease) => (lease === null ? Effect.void : cleanupFailedLaunch(lease))),
          ),
        ),
      );
    },
  );

  const recover: PreviewHosting["Service"]["recover"] = Effect.fn("PreviewHosting.recover")(
    function* (input) {
      if (startupError !== null) return yield* startupError;
      const archived = yield* threadLocks.withLock(
        input.threadId,
        Effect.gen(function* () {
          if (!(yield* ownerIsArchived(input.threadId))) return false;
          yield* removeThreadLocked(input.threadId);
          return true;
        }),
      );
      if (archived) return null;
      const normalizedUrl = normalizeLocalHttpUrl(input.url);
      if (normalizedUrl === null) return null;
      const leases = yield* SynchronizedRef.get(leasesRef);
      const lease = leases.find(
        (entry) =>
          entry.threadId === input.threadId &&
          entry.id === input.leaseId &&
          entry.url === normalizedUrl,
      );
      if (lease === undefined) return null;
      if (lease.status === "expired") {
        yield* withLeaseLock(lease.id, expireLocked(lease));
        return null;
      }
      const ready = yield* ensureLeaseReady(lease.id, input.resource);
      return ready === null
        ? null
        : { ...ready.lease, ...(ready.restarted ? { restarted: true } : {}) };
    },
  );

  const list: PreviewHosting["Service"]["list"] = Effect.fn("PreviewHosting.list")(
    function* (threadId) {
      if (startupError !== null) return yield* startupError;
      const leases = yield* SynchronizedRef.get(leasesRef);
      return retainedLeases(leases, threadId);
    },
  );

  const subscribe: PreviewHosting["Service"]["subscribe"] = (listener) =>
    persistLock.withPermit(
      Effect.gen(function* () {
        if (startupError !== null) return yield* startupError;
        const summaries = yield* leaseSummaries(yield* SynchronizedRef.get(leasesRef));
        // Registration and the initial snapshot share the mutation lock so no
        // lease update can fall between them.
        yield* listener(summaries);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }),
    );

  const ownsTerminal: PreviewHosting["Service"]["ownsTerminal"] = Effect.fn(
    "PreviewHosting.ownsTerminal",
  )(function* (threadId, terminalId) {
    if (startupError !== null) return yield* startupError;
    const currentTime = yield* nowMillis;
    const leases = yield* SynchronizedRef.get(leasesRef);
    return leases.some(
      (lease) =>
        lease.threadId === threadId &&
        lease.terminalId === terminalId &&
        lease.status !== "expired" &&
        (isDemanded(lease) || idleExpiresAt(lease) > currentTime),
    );
  });

  const removeThreadLocked = Effect.fnUntraced(function* (
    threadId: string,
    leaseIds?: ReadonlySet<string>,
    leaseLocksHeld = false,
  ) {
    if (startupError !== null) return yield* startupError;
    const { owned, cancellation } = yield* persistLock.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* SynchronizedRef.get(leasesRef);
          const matches = (lease: PreviewHostingLease) =>
            lease.threadId === threadId && (leaseIds === undefined || leaseIds.has(lease.id));
          const owned = current.filter(matches);
          const next = current.map((lease) =>
            matches(lease) ? { ...lease, status: "expired" as const } : lease,
          );
          const cancellation = yield* (owned.length === 0 ? Effect.void : persistState(next)).pipe(
            Effect.result,
          );
          // Even a failed disk write must prevent an in-flight recovery from
          // restarting a preview while best-effort terminal cleanup runs.
          yield* SynchronizedRef.set(leasesRef, next);
          yield* publishLeases(next);
          yield* Queue.offer(wakeups, undefined);
          return { owned, cancellation };
        }),
      ),
    );
    const results = yield* Effect.forEach(
      owned,
      (lease) => {
        const remove = Effect.gen(function* () {
          const latest = yield* findLease(lease.id);
          if (latest === null || latest.threadId !== threadId) return;
          yield* closeOwnedTerminal(latest);
          yield* removeLease(latest.id);
        });
        return (leaseLocksHeld ? remove : withLeaseLock(lease.id, remove)).pipe(Effect.result);
      },
      { concurrency: "unbounded" },
    );
    if (cancellation._tag === "Failure") return yield* cancellation.failure;
    const failure = results.find((result) => result._tag === "Failure");
    if (failure?._tag === "Failure") return yield* failure.failure;
  });

  const removeThread: PreviewHosting["Service"]["removeThread"] = (threadId) =>
    threadLocks.withLock(threadId, removeThreadLocked(threadId));

  const cleanupArchivedThread: PreviewHosting["Service"]["cleanupArchivedThread"] = (
    threadId,
    closeTerminals,
  ) =>
    threadLocks.withLock(
      threadId,
      Effect.gen(function* () {
        if (!(yield* ownerIsArchived(threadId))) return;
        yield* removeThreadLocked(threadId);
        if (!(yield* ownerIsArchived(threadId))) return;
        yield* closeTerminals;
      }),
    );

  const removeThreadWorkspaceLocked = Effect.fn("PreviewHosting.removeThreadWorkspaceLocked")(
    function* (threadId: string, workspacePath: string) {
      if (startupError !== null) return yield* startupError;
      const root = yield* canonicalWorkspacePath(workspacePath).pipe(
        Effect.mapError(
          (cause) => new PreviewHostingError({ operation: "validate", statePath, threadId, cause }),
        ),
      );
      const owned = (yield* SynchronizedRef.get(leasesRef)).filter(
        (lease) => lease.threadId === threadId,
      );
      const matching = yield* Effect.forEach(owned, (lease) =>
        Effect.forEach(
          [lease.cwd, ...(lease.worktreePath === null ? [] : [lease.worktreePath])],
          canonicalWorkspacePath,
        ).pipe(
          Effect.map((candidates) =>
            candidates.some((candidate) => {
              const relative = path.relative(root, candidate);
              return (
                relative === "" ||
                (!relative.startsWith(`..${path.sep}`) &&
                  relative !== ".." &&
                  !path.isAbsolute(relative))
              );
            }),
          ),
          Effect.mapError(
            (cause) =>
              new PreviewHostingError({ operation: "validate", statePath, threadId, cause }),
          ),
        ),
      );
      yield* removeThreadLocked(
        threadId,
        new Set(owned.filter((_, index) => matching[index]).map((lease) => lease.id)),
        true,
      );
    },
  );

  const withThreadPreviewLocks: PreviewHosting["Service"]["withThreadPreviewLocks"] = (
    threadIds,
    use,
  ) => {
    const owners = [...new Set(threadIds)].sort();
    const withThreads = <A, E, R>(
      index: number,
      body: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      index === owners.length
        ? body
        : threadLocks.withLock(owners[index]!, withThreads(index + 1, body));
    return withThreads(
      0,
      Effect.gen(function* () {
        if (startupError !== null) return yield* startupError;
        const leases = (yield* SynchronizedRef.get(leasesRef))
          .filter((lease) => owners.includes(lease.threadId))
          .map((lease) => lease.id)
          .sort();
        const withLeases = <A, E, R>(
          index: number,
          body: Effect.Effect<A, E, R>,
        ): Effect.Effect<A, E, R> =>
          index === leases.length
            ? body
            : withLeaseLock(leases[index]!, withLeases(index + 1, body));
        return yield* withLeases(
          0,
          use((threadId, workspacePath) => {
            if (!owners.includes(threadId))
              return Effect.fail(
                new PreviewHostingError({ operation: "validate", statePath, threadId }),
              );
            return removeThreadWorkspaceLocked(threadId, workspacePath);
          }),
        );
      }),
    );
  };

  const stopThread: PreviewHosting["Service"]["stopThread"] = (threadId) =>
    threadLocks.withLock(
      threadId,
      Effect.gen(function* () {
        const previews = yield* removeThreadLocked(threadId).pipe(Effect.result);
        const shutdown = yield* terminals.shutdownThread(threadId).pipe(Effect.result);
        if (previews._tag === "Failure") return yield* previews.failure;
        if (shutdown._tag === "Failure") return yield* shutdown.failure;
      }),
    );

  const protectedWorkspacePaths: PreviewHosting["Service"]["protectedWorkspacePaths"] = Effect.fn(
    "PreviewHosting.protectedWorkspacePaths",
  )(function* () {
    if (startupError !== null) return yield* startupError;
    const paths = (yield* SynchronizedRef.get(leasesRef)).flatMap((lease) => [
      lease.cwd,
      ...(lease.worktreePath === null ? [] : [lease.worktreePath]),
    ]);
    // Cleanup candidates use real paths; retained contexts may contain aliases.
    const canonicalPaths = yield* Effect.forEach(paths, canonicalWorkspacePath, {
      concurrency: 4,
    }).pipe(
      Effect.mapError(
        (cause) => new PreviewHostingError({ operation: "validate", statePath, cause }),
      ),
    );
    return [...new Set(canonicalPaths)];
  });

  const protectedWorkspaceLeases: PreviewHosting["Service"]["protectedWorkspaceLeases"] = () =>
    startupError !== null ? Effect.fail(startupError) : SynchronizedRef.get(leasesRef);

  const expireDueLeases = Effect.fn("PreviewHosting.expireDueLeases")(function* () {
    const currentTime = yield* nowMillis;
    const due = (yield* SynchronizedRef.get(leasesRef)).filter(
      (lease) =>
        lease.status === "expired" ||
        lease.cleanupPending ||
        (lease.status !== "sleeping" && !isDemanded(lease) && idleExpiresAt(lease) <= currentTime),
    );
    yield* Effect.forEach(
      due,
      (lease) =>
        withLeaseLock(
          lease.id,
          Effect.gen(function* () {
            const reserved = yield* warmProcessGate.withPermit(reserveExpiryLocked(lease));
            // cleanupPending counts the process until its shutdown acknowledgment;
            // other leases and activity updates need not wait for that shutdown.
            if (reserved !== null) yield* completeExpiryLocked(reserved);
          }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to expire preview lease; cleanup will retry", {
              threadId: lease.threadId,
              terminalId: lease.terminalId,
              error: error.message,
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    return currentTime;
  });

  const pendingReconciliation = new Set(initialLeases.map((lease) => lease.threadId));
  const reconcileArchivedOwners = Effect.suspend(() =>
    Effect.forEach(
      [...pendingReconciliation],
      (threadId) =>
        threadLocks
          .withLock(
            threadId,
            Effect.gen(function* () {
              if (yield* ownerIsArchived(threadId)) yield* removeThreadLocked(threadId);
              pendingReconciliation.delete(threadId);
            }),
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to reconcile preview owner; cleanup will retry", {
                threadId,
                error: error.message,
              }),
            ),
          ),
      { concurrency: 4, discard: true },
    ),
  );
  const expiryWorker = Effect.forever(
    Effect.gen(function* () {
      yield* reconcileArchivedOwners;
      const checkedAt = yield* expireDueLeases();
      const now = yield* nowMillis;
      const leases = yield* SynchronizedRef.get(leasesRef);
      const activeExpiry = leases
        // Sleeping handoffs retain their recipe without scheduling more work.
        .filter(
          (lease) =>
            (lease.status === "active" || lease.status === "starting") &&
            !isDemanded(lease) &&
            idleExpiresAt(lease) > checkedAt,
        )
        .map(idleExpiresAt);
      const failedCleanupPending = leases.some(
        (lease) =>
          lease.status === "expired" ||
          lease.cleanupPending ||
          (lease.status !== "sleeping" && !isDemanded(lease) && idleExpiresAt(lease) <= now),
      );
      const activeDelayMs =
        activeExpiry.length === 0 ? undefined : Math.max(0, Math.min(...activeExpiry) - now);
      const delayMs =
        failedCleanupPending || pendingReconciliation.size > 0
          ? Math.min(EXPIRED_TERMINAL_RETRY_MS, activeDelayMs ?? EXPIRED_TERMINAL_RETRY_MS)
          : activeDelayMs;
      if (delayMs === undefined) {
        yield* Queue.take(wakeups);
      } else {
        yield* Effect.race(Effect.sleep(Duration.millis(delayMs)), Queue.take(wakeups));
      }
    }),
  );

  yield* reconcileArchivedOwners;
  yield* expireDueLeases();
  yield* Effect.forkScoped(expiryWorker);

  const recoverForBrowser: PreviewHosting["Service"]["recoverForBrowser"] = Effect.fn(
    "PreviewHosting.recoverForBrowser",
  )(function* (input) {
    const lease = yield* recover(input);
    if (lease === null) return null;
    const bootstrapToken = input.bootstrap
      ? yield* HostingAuth.prepareBrowserCredential(lease).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        )
      : undefined;
    return {
      ...toPreviewHostingLeaseSummary(lease),
      ...(lease.restarted ? { restarted: true } : {}),
      ...(bootstrapToken === undefined ? {} : { bootstrapToken }),
    };
  });

  const prepareNavigation: PreviewHosting["Service"]["prepareNavigation"] = Effect.fn(
    "PreviewHosting.prepareNavigation",
  )(function* (input) {
    if (input.url.length > PREVIEW_URL_MAX_LENGTH) return { managed: false };
    const target = URL.parse(input.url);
    if (target === null) return { managed: false };
    if (target.username !== "" || target.password !== "") return { managed: false };
    const normalized = normalizeLocalHttpUrl(input.url);
    const sharedHttps =
      input.browserUrl === undefined &&
      target.protocol === "https:" &&
      !isLoopbackHost(target.hostname) &&
      isPrivateNetworkHost(target.hostname);
    if (normalized === null && !sharedHttps) return { managed: false };
    // Preserve exact loopback origins. A first shared HTTPS destination is accepted
    // only after both descriptors identify the same owned development application.
    const candidates = (yield* list(input.threadId)).filter((lease) => {
      const local = new URL(lease.url);
      return (
        local.origin === target.origin ||
        (sharedHttps &&
          lease.browserAuth === "t3-dev" &&
          local.protocol === "http:" &&
          Number(local.port || 80) === Number(target.port || 443))
      );
    });
    // One owned listener may serve several paths; never guess between saved recipes.
    if (candidates.length !== 1) return { managed: false };
    const owned = candidates[0]!;
    const localTarget = new URL(target);
    const localOrigin = new URL(owned.url);
    localTarget.protocol = localOrigin.protocol;
    localTarget.host = localOrigin.host;
    const recovered = yield* recover({
      threadId: input.threadId,
      leaseId: PreviewHostingLeaseId.make(owned.id),
      url: owned.url,
    });
    if (recovered === null)
      return yield* new PreviewHostingError({ operation: "validate", statePath });
    const bootstrapToken = yield* HostingAuth.prepareBrowserCredential({
      ...recovered,
      browserUrl: input.browserUrl ?? (sharedHttps ? target.href : undefined),
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    return {
      managed: true,
      ...(recovered.runId === undefined ? {} : { runId: recovered.runId }),
      ...(recovered.restarted ? { restarted: true } : {}),
      ...(sharedHttps ? { localUrl: localTarget.href } : {}),
      ...(bootstrapToken === undefined ? {} : { bootstrapToken }),
    };
  });

  return PreviewHosting.of({
    setActivity,
    prepareNavigation,
    launch,
    recover,
    recoverForBrowser,
    list,
    subscribe,
    ownsTerminal,
    removeThread,
    cleanupArchivedThread,
    withThreadPreviewLocks,
    stopThread,
    protectedWorkspacePaths,
    protectedWorkspaceLeases,
  });
});

export const layer = Layer.effect(PreviewHosting, make);
