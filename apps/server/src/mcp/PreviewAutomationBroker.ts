import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_AUTOMATION_V1_OPERATIONS,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationControlReason,
  PreviewAutomationExecutionError,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  PreviewAutomationProfileError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationMalformedResponseError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationRemoteUnavailableError,
  PreviewAutomationAvailabilityReason,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingTooLargeError,
  PreviewAutomationRecordingDeadlineExpiredError,
  PreviewAutomationRequestQueueClosedError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationTimeoutError,
  PreviewAutomationTimeoutDetail,
  PreviewAutomationUnsupportedClientError,
  type PreviewAutomationError,
  type PreviewAutomationOperation,
  type PreviewAutomationHost,
  type PreviewAutomationHostFocus,
  type PreviewAutomationResponse,
  type PreviewAutomationStreamEvent,
} from "@t3tools/contracts/previewAutomation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as McpInvocationContext from "./McpInvocationContext.ts";

const HOST_RESPONSE_GRACE_MS = 1_000;

// Carry an explicit preview_open reveal through navigation only on the in-process host.
export const explicitReveal = Symbol("explicitReveal");

export interface PreviewAutomationInvokeInput {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly operation: PreviewAutomationOperation;
  readonly input: unknown;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs?: number;
  /** Background metadata reads must not change the agent's current tab. */
  readonly updateCurrentTab?: boolean;
  readonly onTargetTab?: (tabId: PreviewTabId | undefined) => void;
}

export interface PreviewAutomationConnectOptions {
  readonly preferred?: boolean;
  /**
   * Evict an unanswered foreground request's host (default: true). The trusted
   * in-process browser disables this so one slow operation cannot disconnect
   * its shared host and abort work in other sessions.
   */
  readonly disconnectOnTimeout?: boolean;
}

export class PreviewAutomationBroker extends Context.Service<
  PreviewAutomationBroker,
  {
    readonly connect: (
      host: PreviewAutomationHost,
      options?: PreviewAutomationConnectOptions,
    ) => Effect.Effect<Stream.Stream<PreviewAutomationStreamEvent>>;
    readonly focusHost: (host: PreviewAutomationHostFocus) => Effect.Effect<void>;
    readonly respond: (
      response: PreviewAutomationResponse,
    ) => Effect.Effect<void, PreviewAutomationError>;
    /** Run in-process host work only while its invocation is still live. */
    readonly runRequest: <E, R>(
      request: {
        readonly clientId: string;
        readonly connectionId: string;
        readonly requestId: string;
      },
      execute: (remainingTimeoutMs: number) => Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, E, R>;
    readonly invoke: <A = unknown>(
      request: PreviewAutomationInvokeInput,
    ) => Effect.Effect<A, PreviewAutomationError>;
  }
>()("t3/mcp/PreviewAutomationBroker") {}

interface ClientConnection {
  readonly clientId: string;
  readonly connectionId: string;
  readonly environmentId: PreviewAutomationHost["environmentId"];
  readonly supportedOperations: ReadonlySet<PreviewAutomationOperation>;
  readonly focused: boolean;
  readonly preferred: boolean;
  readonly disconnectOnTimeout: boolean;
  readonly liveTabs: NonNullable<PreviewAutomationHostFocus["liveTabs"]>;
  readonly focusOrder: number;
  readonly queue: Queue.Queue<PreviewAutomationStreamEvent, Cause.Done>;
}

interface PendingRequest {
  readonly queue: ClientConnection["queue"];
  readonly deferred: Deferred.Deferred<unknown, PreviewAutomationError>;
  readonly retired: Deferred.Deferred<void>;
  readonly deadlineMs?: number;
  readonly context: PreviewAutomationRequestErrorContext;
}

/** A lease belongs to this exact connectionId/queue; replacing the host invalidates it. */
interface HostAssignment {
  readonly clientId: ClientConnection["clientId"];
  readonly connectionId: ClientConnection["connectionId"];
  readonly queue: ClientConnection["queue"];
  readonly tabId?: PreviewTabId | undefined;
  /** An answer that only reports a tab is outdated when its request is older than this. */
  readonly tabSequence?: number;
  /** Newest request where the agent opened or named the tab itself. */
  readonly pickSequence?: number;
  /** Closed or missing tabs; requests older than the number cannot bring them back. */
  readonly goneTabs?: ReadonlyMap<PreviewTabId, number>;
}

interface PreviewAutomationRequestErrorContext {
  readonly operation: PreviewAutomationOperation;
  readonly environmentId: McpInvocationContext.McpInvocationScope["environmentId"];
  readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  readonly providerSessionId: string;
  readonly providerInstanceId: McpInvocationContext.McpThreadCaller["providerInstanceId"];
  readonly clientId: string;
  readonly connectionId: ClientConnection["connectionId"];
  readonly requestId: string;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs: number;
  readonly selectorKind?: "locator" | "selector";
  readonly selectorLength?: number;
}

interface BrokerState {
  readonly clients: ReadonlyMap<string, ClientConnection>;
  readonly assignments: ReadonlyMap<string, HostAssignment>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  readonly requestSequence: number;
  readonly focusSequence: number;
}

const removeConnectionFromState = (
  current: BrokerState,
  clientId: string,
  queue: ClientConnection["queue"],
): { readonly state: BrokerState; readonly disconnected: ReadonlyArray<PendingRequest> } => {
  const clients = new Map(current.clients);
  const assignments = new Map(current.assignments);
  const pending = new Map(current.pending);
  const disconnected: PendingRequest[] = [];
  if (current.clients.get(clientId)?.queue === queue) clients.delete(clientId);
  for (const [assignmentKey, assignment] of assignments) {
    if (assignment.queue === queue) assignments.delete(assignmentKey);
  }
  for (const [requestId, entry] of pending) {
    if (entry.queue !== queue) continue;
    pending.delete(requestId);
    disconnected.push(entry);
  }
  return {
    state: { ...current, clients, assignments, pending },
    disconnected,
  };
};

const selectorDiagnosticsFromInput = (
  input: unknown,
): Pick<PreviewAutomationRequestErrorContext, "selectorKind" | "selectorLength"> => {
  if (typeof input !== "object" || input === null) return {};
  if ("locator" in input && typeof input.locator === "string") {
    return { selectorKind: "locator", selectorLength: input.locator.length };
  }
  if ("selector" in input && typeof input.selector === "string") {
    return { selectorKind: "selector", selectorLength: input.selector.length };
  }
  return {};
};

/** Codex/OpenCode share sessions across threads; include thread id to isolate tabs and ownership. */
const hostAssignmentKey = (scope: McpInvocationContext.McpThreadInvocationScope): string =>
  `${scope.environmentId}\u0000${scope.thread.providerSessionId}\u0000${scope.thread.threadId}`;

const isPreviewTabId = Schema.is(PreviewTabId);
const decodeControlReason = Schema.decodeUnknownOption(PreviewAutomationControlReason);
const decodeAvailabilityReason = Schema.decodeUnknownOption(
  Schema.Struct({ reason: PreviewAutomationAvailabilityReason }),
);

const readResultTabId = (result: unknown): PreviewTabId | null | undefined => {
  if (typeof result !== "object" || result === null || !("tabId" in result)) return undefined;
  const tabId = result.tabId;
  return tabId === null || isPreviewTabId(tabId) ? tabId : undefined;
};

const supportsOperation = (
  connection: ClientConnection,
  operation: PreviewAutomationOperation,
): boolean => connection.supportedOperations.has(operation);

type RemoteDetailKind = "null" | "array" | "object" | "string" | "number" | "boolean";

function remoteDetailKind(detail: unknown): RemoteDetailKind {
  if (detail === null) return "null";
  if (Array.isArray(detail)) return "array";
  switch (typeof detail) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "object";
  }
}

const readRemoteTimeoutMs = (detail: unknown): number | undefined => {
  if (typeof detail !== "object" || detail === null || !("timeoutMs" in detail)) return undefined;
  const timeoutMs = detail.timeoutMs;
  return typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : undefined;
};

const readRemoteReason = (detail: unknown): string | undefined =>
  typeof detail === "object" &&
  detail !== null &&
  "reason" in detail &&
  typeof detail.reason === "string"
    ? detail.reason
    : undefined;

const MAX_REASON_CHARS = 500;

const truncateReason = (reason: string): string => {
  const last = reason.charCodeAt(MAX_REASON_CHARS - 1);
  const next = reason.charCodeAt(MAX_REASON_CHARS);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return reason.slice(0, splitsPair ? MAX_REASON_CHARS - 1 : MAX_REASON_CHARS);
};
const decodeTimeoutDetail = Schema.decodeUnknownOption(PreviewAutomationTimeoutDetail);

const classifyResponseError = (
  context: PreviewAutomationRequestErrorContext,
  error: NonNullable<PreviewAutomationResponse["error"]>,
): PreviewAutomationError => {
  const remoteDiagnostics = {
    remoteTag: error._tag,
    remoteMessageLength: error.message.length,
    ...(error.detail === undefined ? {} : { remoteDetailKind: remoteDetailKind(error.detail) }),
    cause: error,
  };
  switch (error._tag) {
    case "PreviewAutomationProfileError": {
      const detail = error.detail;
      if (
        typeof detail === "object" &&
        detail !== null &&
        "reason" in detail &&
        (detail.reason === "unknown" ||
          detail.reason === "ambiguous" ||
          detail.reason === "tab-mismatch") &&
        "detail" in detail &&
        typeof detail.detail === "string"
      ) {
        return new PreviewAutomationProfileError({ reason: detail.reason, detail: detail.detail });
      }
      return new PreviewAutomationMalformedResponseError(context);
    }
    case "PreviewAutomationRecordingDesktopUpdateRequiredError":
      return new PreviewAutomationRecordingDesktopUpdateRequiredError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationRecordingTooLargeError":
      return new PreviewAutomationRecordingTooLargeError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationRecordingDeadlineExpiredError":
      return new PreviewAutomationRecordingDeadlineExpiredError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationRecordingTransferError":
      return new PreviewAutomationRecordingTransferError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationNoAvailableHostError":
      return new PreviewAutomationNoAvailableHostError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationUnsupportedClientError":
      return new PreviewAutomationUnsupportedClientError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationTabNotFoundError":
      return new PreviewAutomationTabNotFoundError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationTimeoutError": {
      const remoteTimeoutMs = readRemoteTimeoutMs(error.detail);
      const detail = decodeTimeoutDetail(error.detail);
      const remoteReason = readRemoteReason(error.detail);
      return new PreviewAutomationTimeoutError({
        ...context,
        ...remoteDiagnostics,
        ...(context.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID && remoteReason !== undefined
          ? { reason: truncateReason(remoteReason) }
          : {}),
        ...(remoteTimeoutMs === undefined
          ? {}
          : { timeoutMs: Math.min(context.timeoutMs, remoteTimeoutMs) }),
        ...(Option.isSome(detail) ? { pendingStages: detail.value.pendingStages } : {}),
      });
    }
    case "PreviewAutomationControlInterruptedError": {
      const reason = decodeControlReason(error.detail);
      return new PreviewAutomationControlInterruptedError({
        ...context,
        ...remoteDiagnostics,
        ...(Option.isSome(reason) ? { reason: reason.value } : {}),
      });
    }
    case "PreviewAutomationInvalidSelectorError": {
      const staleRef =
        typeof error.detail === "object" &&
        error.detail !== null &&
        "staleRef" in error.detail &&
        error.detail.staleRef === true;
      return new PreviewAutomationInvalidSelectorError({
        ...context,
        ...remoteDiagnostics,
        ...(staleRef ? { staleRef } : {}),
      });
    }
    case "PreviewAutomationTargetNotEditableError": {
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const remoteSelectorKind =
        detail &&
        "selectorKind" in detail &&
        (detail.selectorKind === "focused-element" ||
          detail.selectorKind === "locator" ||
          detail.selectorKind === "selector")
          ? detail.selectorKind
          : undefined;
      const remoteSelectorLength =
        detail &&
        "selectorLength" in detail &&
        typeof detail.selectorLength === "number" &&
        Number.isInteger(detail.selectorLength) &&
        detail.selectorLength >= 0
          ? detail.selectorLength
          : undefined;
      return new PreviewAutomationTargetNotEditableError({
        ...context,
        ...remoteDiagnostics,
        ...(remoteSelectorKind === undefined && context.selectorKind === undefined
          ? {}
          : { selectorKind: remoteSelectorKind ?? context.selectorKind }),
        ...(remoteSelectorLength === undefined && context.selectorLength === undefined
          ? {}
          : { selectorLength: remoteSelectorLength ?? context.selectorLength }),
      });
    }
    case "PreviewAutomationResultTooLargeError": {
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const maximumBytes =
        detail &&
        "maximumBytes" in detail &&
        typeof detail.maximumBytes === "number" &&
        Number.isInteger(detail.maximumBytes) &&
        detail.maximumBytes > 0
          ? detail.maximumBytes
          : undefined;
      return new PreviewAutomationResultTooLargeError({
        ...context,
        ...remoteDiagnostics,
        ...(maximumBytes === undefined ? {} : { maximumBytes }),
      });
    }
    case "PreviewAutomationUnavailableError":
    case "PreviewAutomationRemoteUnavailableError": {
      const detail = decodeAvailabilityReason(error.detail);
      return new PreviewAutomationRemoteUnavailableError({
        ...context,
        ...remoteDiagnostics,
        ...(Option.isSome(detail) ? { reason: detail.value.reason } : {}),
      });
    }
    default:
      return new PreviewAutomationExecutionError({
        ...context,
        ...remoteDiagnostics,
        ...(context.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID
          ? { reason: truncateReason(error.message) }
          : {}),
      });
  }
};

export const make = Effect.gen(function* PreviewAutomationBrokerMake() {
  const random = yield* SecureRandom.SecureRandom;
  const state = yield* SynchronizedRef.make<BrokerState>({
    clients: new Map(),
    assignments: new Map(),
    pending: new Map(),
    requestSequence: 0,
    focusSequence: 0,
  });

  const closeConnection = Effect.fn("PreviewAutomationBroker.closeConnection")(function* (
    queue: ClientConnection["queue"],
    disconnected: ReadonlyArray<PendingRequest>,
    completeStream = false,
  ) {
    if (completeStream) {
      // Close the evicted generation's RPC stream so a responsive desktop can re-register.
      yield* Queue.clear(queue);
      yield* Queue.end(queue);
    } else {
      // Replaced registrations must not reconnect and displace their successor.
      yield* Queue.shutdown(queue);
    }
    yield* Effect.forEach(
      disconnected,
      ({ deferred, context }) =>
        Deferred.fail(deferred, new PreviewAutomationClientDisconnectedError(context)),
      { discard: true },
    );
  });

  const disconnect = Effect.fn("PreviewAutomationBroker.disconnect")(function* (
    clientId: string,
    queue: ClientConnection["queue"],
    completeStream = false,
  ) {
    yield* SynchronizedRef.modifyEffect(state, (current) => {
      if (current.clients.get(clientId)?.queue !== queue) {
        return Effect.succeed([undefined, current] as const);
      }
      const removed = removeConnectionFromState(current, clientId, queue);
      return closeConnection(queue, removed.disconnected, completeStream).pipe(
        Effect.as([undefined, removed.state] as const),
      );
    });
  });

  const acquireConnection = Effect.fn("PreviewAutomationBroker.acquireConnection")(function* (
    host: PreviewAutomationHost,
    options: PreviewAutomationConnectOptions | undefined,
  ) {
    const clientId = host.clientId;
    const queue = yield* Queue.unbounded<PreviewAutomationStreamEvent, Cause.Done>();
    const connectionId = yield* random.uuidV4();
    yield* Queue.offer(queue, { type: "connected", connectionId });
    const connection: ClientConnection = {
      clientId,
      connectionId,
      environmentId: host.environmentId,
      supportedOperations: new Set(host.supportedOperations ?? PREVIEW_AUTOMATION_V1_OPERATIONS),
      focused: false,
      preferred: options?.preferred ?? false,
      disconnectOnTimeout: options?.disconnectOnTimeout ?? true,
      liveTabs: [],
      focusOrder: 0,
      queue,
    };
    const registration = yield* SynchronizedRef.modify(state, (current) => {
      const previousConnection = current.clients.get(clientId);
      const removed = previousConnection
        ? removeConnectionFromState(current, clientId, previousConnection.queue)
        : { state: current, disconnected: [] };
      const clients = new Map(removed.state.clients);
      const focusSequence = removed.state.focusSequence + 1;
      const registeredConnection = { ...connection, focusOrder: focusSequence };
      clients.set(clientId, registeredConnection);
      return [
        {
          previousConnection,
          disconnected: removed.disconnected,
          registeredConnection,
        },
        { ...removed.state, clients, focusSequence },
      ] as const;
    });
    if (registration.previousConnection) {
      yield* closeConnection(registration.previousConnection.queue, registration.disconnected);
    }
    return registration.registeredConnection;
  });

  const connect: PreviewAutomationBroker["Service"]["connect"] = Effect.fn(
    "PreviewAutomationBroker.connect",
  )((host, options) =>
    Effect.succeed(
      Stream.unwrap(
        Effect.acquireRelease(acquireConnection(host, options), (connection) =>
          disconnect(connection.clientId, connection.queue),
        ).pipe(Effect.map((connection) => Stream.fromQueue(connection.queue))),
      ),
    ),
  );

  const focusHost: PreviewAutomationBroker["Service"]["focusHost"] = Effect.fn(
    "PreviewAutomationBroker.focusHost",
  )(function* (host) {
    yield* SynchronizedRef.update(state, (current) => {
      const currentHost = current.clients.get(host.clientId);
      if (
        !currentHost ||
        currentHost.environmentId !== host.environmentId ||
        currentHost.connectionId !== host.connectionId
      ) {
        return current;
      }
      const clients = new Map(current.clients);
      const focusSequence = host.focused ? current.focusSequence + 1 : current.focusSequence;
      clients.set(host.clientId, {
        ...currentHost,
        focused: host.focused,
        liveTabs: host.liveTabs ?? currentHost.liveTabs,
        focusOrder: host.focused ? focusSequence : currentHost.focusOrder,
      });
      return { ...current, clients, focusSequence };
    });
  });

  const respond: PreviewAutomationBroker["Service"]["respond"] = Effect.fn(
    "PreviewAutomationBroker.respond",
  )(function* (response) {
    const pending = yield* SynchronizedRef.modify(state, (current) => {
      const entry = current.pending.get(response.requestId);
      if (
        !entry ||
        entry.context.clientId !== response.clientId ||
        entry.context.connectionId !== response.connectionId
      ) {
        return [undefined, current] as const;
      }
      const next = new Map(current.pending);
      next.delete(response.requestId);
      return [entry, { ...current, pending: next }] as const;
    });
    if (!pending) return;
    if (response.ok) {
      yield* Deferred.succeed(pending.deferred, response.result);
    } else {
      yield* Deferred.fail(
        pending.deferred,
        response.error
          ? classifyResponseError(pending.context, response.error)
          : new PreviewAutomationMalformedResponseError(pending.context),
      );
    }
  });

  const runRequest: PreviewAutomationBroker["Service"]["runRequest"] = Effect.fn(
    "PreviewAutomationBroker.runRequest",
  )(function* <E, R>(
    request: {
      readonly clientId: string;
      readonly connectionId: string;
      readonly requestId: string;
    },
    execute: (remainingTimeoutMs: number) => Effect.Effect<void, E, R>,
  ): Effect.fn.Return<void, E, R> {
    // Queue delivery can wake the host before dispatch commits the deadline.
    // Read under the same lock as dispatch so the guard sees the complete entry.
    const current = yield* SynchronizedRef.modify(state, (current) => [current, current] as const);
    const pending = current.pending.get(request.requestId);
    if (
      !pending ||
      pending.context.clientId !== request.clientId ||
      pending.context.connectionId !== request.connectionId ||
      current.clients.get(request.clientId)?.queue !== pending.queue ||
      pending.deadlineMs === undefined
    ) {
      return;
    }
    const deadlineMs = pending.deadlineMs;
    // Retirement interrupts host work, while execution failures keep their
    // error channel. Interruption aborts the host's native signal so its
    // dispatcher can revoke actions that have not started yet.
    yield* Effect.raceFirst(
      Deferred.await(pending.retired),
      Effect.gen(function* () {
        const live = yield* SynchronizedRef.modify(state, (current) => [current, current] as const);
        const remainingTimeoutMs = deadlineMs - (yield* Clock.currentTimeMillis);
        if (live.pending.get(request.requestId) !== pending || remainingTimeoutMs <= 0) return;
        yield* execute(remainingTimeoutMs);
      }),
    );
  });

  const invoke = Effect.fn("PreviewAutomationBroker.invoke")(function* <A = unknown>(
    input: Parameters<PreviewAutomationBroker["Service"]["invoke"]>[0],
  ): Effect.fn.Return<A, PreviewAutomationError> {
    const deferred = yield* Deferred.make<unknown, PreviewAutomationError>();
    const retired = yield* Deferred.make<void>();
    const acquireRoute = SynchronizedRef.modify(state, (current) => {
      const assignments = new Map(
        Array.from(current.assignments).filter(([, assignment]) => {
          const connection = current.clients.get(assignment.clientId);
          return (
            connection?.connectionId === assignment.connectionId &&
            connection.queue === assignment.queue
          );
        }),
      );
      const assignmentKey = hostAssignmentKey(input.scope);
      const assigned = assignments.get(assignmentKey);
      const assignedConnection = assigned ? current.clients.get(assigned.clientId) : undefined;
      const hasLiveAssignment = assignedConnection?.environmentId === input.scope.environmentId;
      // Pin interactions to one desktop runtime so cookie/DOM state cannot jump between hosts.
      const ownsTargetTab = (host: ClientConnection, visibleOnly = false) =>
        host.liveTabs.some(
          (tab) =>
            tab.threadId === input.scope.thread.threadId &&
            (!visibleOnly || tab.visible === true) &&
            (input.tabId === undefined || tab.tabId === input.tabId),
        );
      const connection =
        hasLiveAssignment && supportsOperation(assignedConnection, input.operation)
          ? assignedConnection
          : hasLiveAssignment
            ? undefined
            : Array.from(current.clients.values())
                .filter(
                  (host) =>
                    host.environmentId === input.scope.environmentId &&
                    supportsOperation(host, input.operation),
                )
                .sort(
                  (left, right) =>
                    Number(input.tabId !== undefined && ownsTargetTab(right)) -
                      Number(input.tabId !== undefined && ownsTargetTab(left)) ||
                    Number(right.preferred) - Number(left.preferred) ||
                    Number(ownsTargetTab(right, true)) - Number(ownsTargetTab(left, true)) ||
                    Number(ownsTargetTab(right)) - Number(ownsTargetTab(left)) ||
                    Number(right.focused) - Number(left.focused) ||
                    right.focusOrder - left.focusOrder,
                )[0];
      if (!connection) {
        if (!hasLiveAssignment) assignments.delete(assignmentKey);
        return [undefined, { ...current, assignments }] as const;
      }
      // First open may install Chromium for ten minutes; keep it alive without replaying effects.
      const timeoutMs =
        input.timeoutMs ??
        ((input.operation === "open" || input.operation === "openWithProfile") &&
        connection.preferred
          ? 660_000
          : 15_000);
      const canReuseAssignedTab =
        assigned !== undefined &&
        assigned.connectionId === connection.connectionId &&
        assigned.queue === connection.queue;
      if (!canReuseAssignedTab) {
        assignments.set(assignmentKey, {
          clientId: connection.clientId,
          connectionId: connection.connectionId,
          queue: connection.queue,
        });
      }

      const requestSequence = current.requestSequence;
      const requestId = `preview-${requestSequence}`;
      const tabId = input.tabId ?? (canReuseAssignedTab ? assigned.tabId : undefined);
      const selectorDiagnostics = selectorDiagnosticsFromInput(input.input);
      const context: PreviewAutomationRequestErrorContext = {
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.thread.threadId,
        providerSessionId: input.scope.thread.providerSessionId,
        providerInstanceId: input.scope.thread.providerInstanceId,
        clientId: connection.clientId,
        connectionId: connection.connectionId,
        requestId,
        ...(tabId === undefined ? {} : { tabId }),
        timeoutMs,
        ...selectorDiagnostics,
      };
      const pending = new Map(current.pending);
      pending.set(requestId, { queue: connection.queue, deferred, retired, context });
      return [
        { connection, requestId, requestContext: context, requestSequence },
        { ...current, assignments, pending, requestSequence: current.requestSequence + 1 },
      ] as const;
    });
    // Install cleanup with registration, including interruption before delivery.
    return yield* Effect.acquireUseRelease(
      acquireRoute,
      (route) =>
        Effect.gen(function* () {
          if (!route) {
            return yield* new PreviewAutomationNoAvailableHostError({
              operation: input.operation,
              environmentId: input.scope.environmentId,
              threadId: input.scope.thread.threadId,
              providerSessionId: input.scope.thread.providerSessionId,
              providerInstanceId: input.scope.thread.providerInstanceId,
            });
          }
          const { connection, requestId, requestContext, requestSequence } = route;
          const { timeoutMs } = requestContext;
          input.onTargetTab?.(requestContext.tabId);
          const awaitResponse = Effect.fn("PreviewAutomationBroker.awaitResponse")(function* () {
            const deadlineMs = yield* SynchronizedRef.modifyEffect(state, (current) => {
              // Serialize generation checks and offers with queue closure; routes can outlive eviction.
              if (
                current.clients.get(connection.clientId)?.queue !== connection.queue ||
                !current.pending.has(requestId)
              ) {
                return Effect.succeed([undefined, current] as const);
              }
              return Effect.gen(function* () {
                // Remote hosts start their own timer after delivery; give their timeout
                // response time to arrive. In-process work keeps its original budget.
                const responseTimeoutMs =
                  connection.disconnectOnTimeout && input.updateCurrentTab !== false
                    ? timeoutMs + HOST_RESPONSE_GRACE_MS
                    : timeoutMs;
                const deadlineMs = (yield* Clock.currentTimeMillis) + responseTimeoutMs;
                const pending = new Map(current.pending);
                pending.set(requestId, {
                  queue: connection.queue,
                  deferred,
                  retired,
                  context: requestContext,
                  deadlineMs,
                });
                const offered = yield* Queue.offer(connection.queue, {
                  type: "request",
                  connectionId: connection.connectionId,
                  request: {
                    requestId,
                    threadId: input.scope.thread.threadId,
                    tabId: requestContext.tabId,
                    tabIdExplicit: input.tabId !== undefined,
                    agentSessionId: hostAssignmentKey(input.scope),
                    operation: input.operation,
                    input: input.input,
                    timeoutMs,
                  },
                });
                return [offered ? deadlineMs : undefined, { ...current, pending }] as const;
              });
            });
            if (deadlineMs === undefined) {
              const completion = yield* Deferred.poll(deferred);
              if (Option.isSome(completion)) {
                return (yield* completion.value) as A;
              }
              return yield* new PreviewAutomationRequestQueueClosedError(requestContext);
            }
            const remainingTimeoutMs = Math.max(0, deadlineMs - (yield* Clock.currentTimeMillis));
            const result = yield* Deferred.await(deferred).pipe(
              Effect.timeoutOption(remainingTimeoutMs),
            );
            return yield* Option.match(result, {
              // The enclosing operation owns the span for this inline handler.
              onNone: Effect.fnUntraced(function* () {
                // In-process hosts stay registered so slow work cannot abort other sessions.
                // Never replay possibly applied actions; slow metadata reads must not evict the host.
                if (connection.disconnectOnTimeout && input.updateCurrentTab !== false) {
                  yield* disconnect(connection.clientId, connection.queue, true);
                }
                return yield* new PreviewAutomationTimeoutError(requestContext);
              }),
              onSome: (value) => Effect.succeed(value as A),
            });
          });
          const assignmentKey = hostAssignmentKey(input.scope);
          const updateAssignment = (
            update: (assignment: HostAssignment, nextSequence: number) => HostAssignment,
          ) =>
            SynchronizedRef.update(state, (current) => {
              const assignment = current.assignments.get(assignmentKey);
              if (
                !assignment ||
                assignment.connectionId !== connection.connectionId ||
                assignment.queue !== connection.queue
              ) {
                return current;
              }
              const assignments = new Map(current.assignments);
              assignments.set(assignmentKey, update(assignment, current.requestSequence));
              return { ...current, assignments };
            });
          // The newest pick wins in any answer order; it also outdates every report asked before it landed.
          const rememberCurrentTab = (tabId: PreviewTabId | null) =>
            updateAssignment((assignment, nextSequence) => {
              const isPick =
                tabId !== null &&
                (input.operation === "open" ||
                  (input.tabId !== undefined && input.operation !== "status"));
              const newest = isPick ? assignment.pickSequence : assignment.tabSequence;
              const goneAt = tabId === null ? undefined : assignment.goneTabs?.get(tabId);
              if (Math.max(newest ?? 0, goneAt ?? 0) > requestSequence) return assignment;
              return {
                ...assignment,
                tabId: tabId ?? undefined,
                ...(isPick
                  ? { tabSequence: nextSequence, pickSequence: requestSequence }
                  : { tabSequence: requestSequence }),
              };
            });
          const forgetTab = (tabId: PreviewTabId) =>
            updateAssignment((assignment, nextSequence) => ({
              ...assignment,
              goneTabs: new Map(assignment.goneTabs).set(tabId, nextSequence),
              ...(assignment.tabId === tabId ? { tabId: undefined } : {}),
            }));
          const result = yield* awaitResponse().pipe(
            Effect.catchTags({
              PreviewAutomationTabNotFoundError: Effect.fnUntraced(function* (error) {
                if (error.tabId === undefined) return yield* error;
                if (input.updateCurrentTab !== false) yield* forgetTab(error.tabId);
                if (input.tabId !== undefined) return yield* error;
                // The tab came from the assignment, so do not name it.
                const { tabId: _tabId, ...fields } = error;
                return yield* new PreviewAutomationTabNotFoundError({
                  ...fields,
                  cause: error.cause,
                });
              }),
            }),
          );
          if (input.updateCurrentTab === false) return result;
          const responseTabId = readResultTabId(result);
          const resultTabId = responseTabId === undefined ? input.tabId : responseTabId;
          if (
            requestContext.tabId !== undefined &&
            (input.operation === "close" || responseTabId === null)
          ) {
            // The tab is gone: it never becomes current again, and if it was current, none is.
            yield* forgetTab(requestContext.tabId);
          } else if (input.operation !== "close" && resultTabId !== undefined) {
            yield* rememberCurrentTab(resultTabId);
          }
          return result;
        }),
      (route) =>
        Effect.gen(function* () {
          yield* SynchronizedRef.update(state, (current) => {
            if (!route || !current.pending.has(route.requestId)) return current;
            const pending = new Map(current.pending);
            pending.delete(route.requestId);
            return { ...current, pending };
          });
          // respond/disconnect may have removed the map entry already. The
          // invocation still owns retirement on every exit, including interruption.
          yield* Deferred.succeed(retired, undefined);
        }),
    );
  });

  return PreviewAutomationBroker.of({ connect, focusHost, respond, runRequest, invoke });
}).pipe(Effect.withSpan("PreviewAutomationBroker.make"));

export const layer = Layer.effect(PreviewAutomationBroker, make);
