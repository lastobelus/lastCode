import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NonBlankString,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import {
  EnvironmentHttpApi,
  ThreadWaitHandle,
  type ThreadWaitResult,
} from "@t3tools/contracts/environmentHttp";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2Command,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import {
  DurationFromString,
  type CliAuthLocationFlags,
  resolveThreadInspectionConfig,
} from "./config.ts";
import {
  listProjectThreads,
  makeSettlementCommand,
  outputSchemaFlag,
  sendMcpThreadMessage,
  threadConfigureCommand,
  threadShowCommand,
  threadStartCommand,
  ThreadUsageError,
  reportThreadErrors,
  threadCapacityCommand,
} from "./threadMcp.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { callingAgentThreadForStateDir } from "./lastCodeCliAgent.ts";
import { presentThreadReadRun, readOfflineThreadProjection } from "./threadReadRun.ts";

export {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadToolFailedError,
  type ThreadTools,
  ThreadUsageError,
  withThreadTools,
} from "./threadMcp.ts";

export interface ThreadCliMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly runId: string | null;
  readonly streaming: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadCliActivity {
  readonly id: string;
  readonly kind: string;
  readonly tone: string;
  readonly summary: string;
  readonly runId: string | null;
  readonly createdAt: string;
  readonly payload?: unknown;
}

type ThreadCliProjection = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "turnItems"
  | "providerThreads"
  | "providerSessions"
  | "providerTurns"
>;

const THREAD_READ_DEFAULT_TURN_LIMIT = 5;
const THREAD_READ_MAX_TURN_LIMIT = 20;
export const THREAD_LIST_MAX_RESULTS = 50;
export const THREAD_AMBIGUOUS_CANDIDATE_MAX_RESULTS = 20;
export const THREAD_TRANSCRIPT_MAX_CHARS = 64_000;
export const THREAD_ACTIVITY_MAX_RESULTS = 200;
const THREAD_WAIT_MAX_TIMEOUT_MS = 600_000;

export class ThreadCliError extends Schema.TaggedError<ThreadCliError>()("ThreadCliError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `LastCode thread ${this.operation} failed.`;
  }
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isThreadCliError = Schema.is(ThreadCliError);

const ThreadIdentity = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
});
const ThreadProject = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  workspaceRoot: Schema.String,
});
const ThreadWorkspace = Schema.Struct({
  root: Schema.String,
  branch: Schema.NullOr(Schema.String),
});
const ThreadProvider = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  instanceId: Schema.optional(Schema.String),
  status: Schema.NullOr(Schema.String),
  codexThreadId: Schema.optional(Schema.String),
});

export const ThreadCurrentResult = Schema.Struct({
  kind: Schema.Literal("current"),
  ...ThreadIdentity.fields,
  home: Schema.String,
  project: ThreadProject,
  workspace: ThreadWorkspace,
  provider: ThreadProvider,
});

export const ThreadListResult = Schema.Struct({
  kind: Schema.Literal("list"),
  environmentId: Schema.String,
  threadsTruncated: Schema.optional(Schema.Boolean),
  originalThreadCount: Schema.optional(Schema.Number),
  threads: Schema.Array(
    Schema.Struct({
      ...ThreadIdentity.fields,
      title: Schema.String,
      persistent: Schema.Boolean,
      lifecycle: Schema.String,
      project: ThreadProject,
      workspace: ThreadWorkspace,
      provider: ThreadProvider,
      updatedAt: Schema.String,
    }),
  ),
});

export const ThreadReadResult = Schema.Struct({
  kind: Schema.Literal("read"),
  ...ThreadIdentity.fields,
  archived: Schema.optional(Schema.Literal(true)),
  title: Schema.String,
  persistent: Schema.Boolean,
  lifecycle: Schema.String,
  project: ThreadProject,
  workspace: ThreadWorkspace,
  provider: ThreadProvider,
  latestRun: Schema.Unknown,
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      role: Schema.String,
      text: Schema.String,
      runId: Schema.NullOr(Schema.String),
      streaming: Schema.Boolean,
      createdAt: Schema.String,
      updatedAt: Schema.String,
    }),
  ),
  activities: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      tone: Schema.String,
      summary: Schema.String,
      runId: Schema.NullOr(Schema.String),
      createdAt: Schema.String,
    }),
  ),
  textTruncated: Schema.Boolean,
  originalTextChars: Schema.optional(Schema.Number),
  activitiesTruncated: Schema.Boolean,
  originalActivityCount: Schema.optional(Schema.Number),
});
export const ThreadSendAcceptedResult = Schema.Struct({
  kind: Schema.Literal("accepted"),
  ...ThreadIdentity.fields,
  messageId: Schema.String,
});
const decodeThreadCurrentResult = Schema.decodeUnknownEffect(ThreadCurrentResult);
const decodeThreadListResult = Schema.decodeUnknownEffect(ThreadListResult);
const decodeThreadReadResult = Schema.decodeUnknownEffect(ThreadReadResult);
const decodeThreadSendAcceptedResult = Schema.decodeUnknownEffect(ThreadSendAcceptedResult);
const decodeThreadSendMessage = Schema.decodeUnknownEffect(
  TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
);
const decodeThreadWaitTimeoutMs = Schema.decodeUnknownEffect(
  Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: THREAD_WAIT_MAX_TIMEOUT_MS }),
  ),
);
const decodeThreadWaitDuration = Schema.decodeUnknownEffect(DurationFromString);
const decodeThreadWaitHandleString = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ThreadWaitHandle),
  { onExcessProperty: "error" },
);

const isAuthoritativeWaitFailure = (cause: unknown) => {
  if (typeof cause !== "object" || cause === null || !("_tag" in cause)) return false;
  return [
    "EnvironmentRequestInvalidError",
    "EnvironmentScopeRequiredError",
    "EnvironmentResourceNotFoundError",
    "EnvironmentInternalError",
    "EnvironmentAuthInvalidError",
  ].includes(String(cause._tag));
};
export const isAuthoritativeDispatchFailure = (cause: unknown) => {
  if (typeof cause !== "object" || cause === null || !("_tag" in cause)) return false;
  return [
    "EnvironmentRequestInvalidError",
    "EnvironmentScopeRequiredError",
    "EnvironmentResourceNotFoundError",
    "EnvironmentAuthInvalidError",
    "EnvironmentInternalError",
  ].includes(String(cause._tag));
};

export class ThreadSendTargetError extends Schema.TaggedError<ThreadSendTargetError>()(
  "ThreadSendTargetError",
  {
    reason: Schema.Literals(["not-found", "ambiguous"]),
    identifier: Schema.String,
    candidates: Schema.optional(Schema.Array(Schema.String)),
    candidatesTruncated: Schema.optional(Schema.Boolean),
    originalCandidateCount: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    if (this.reason === "not-found") {
      return this.identifier.length === 0
        ? "A non-blank LastCode thread id or prefix is required."
        : `LastCode thread '${this.identifier}' was not found.`;
    }
    const candidates = this.candidates ?? [];
    const suffix = this.candidatesTruncated
      ? ` (showing ${candidates.length} of ${this.originalCandidateCount})`
      : "";
    return `LastCode thread prefix '${this.identifier}' is ambiguous: ${candidates.join(", ")}${suffix}.`;
  }
}

export class ThreadSendMessageError extends Schema.TaggedError<ThreadSendMessageError>()(
  "ThreadSendMessageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return `--message must contain text and be at most ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS} characters.`;
  }
}

export class ThreadSendServerUnavailableError extends Schema.TaggedError<ThreadSendServerUnavailableError>()(
  "ThreadSendServerUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The owning LastCode server is not available; thread send has no offline fallback.";
  }
}

export class ThreadDispatchUnknownError extends Schema.TaggedError<ThreadDispatchUnknownError>()(
  "ThreadDispatchUnknownError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "LastCode could not confirm whether the tracked message dispatch was accepted.";
  }
}
const isThreadDispatchUnknownError = Schema.is(ThreadDispatchUnknownError);

export const retryAmbiguousTrackedDispatch = <R>(
  dispatch: Effect.Effect<void, ThreadCliError | ThreadDispatchUnknownError, R>,
) => dispatch.pipe(Effect.catchTags({ ThreadDispatchUnknownError: () => dispatch }));

export type ThreadTargetResolution<T = OrchestrationV2ThreadShell> =
  | { readonly kind: "resolved"; readonly thread: T }
  | {
      readonly kind: "ambiguous";
      readonly identifier: string;
      readonly candidates: string[];
      readonly candidatesTruncated?: boolean;
      readonly originalCandidateCount?: number;
    }
  | { readonly kind: "not-found"; readonly identifier: string };

const isActiveThreadShell = (thread: OrchestrationV2ThreadShell) =>
  thread.archivedAt === null && thread.deletedAt === null;

export function resolveThreadTarget(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  identifier: string,
): ThreadTargetResolution {
  const normalized = identifier.trim();
  if (normalized.length === 0) return { kind: "not-found", identifier: normalized };
  const exact = threads.find((thread) => thread.id === normalized);
  if (exact) {
    return isActiveThreadShell(exact)
      ? { kind: "resolved", thread: exact }
      : { kind: "not-found", identifier: normalized };
  }
  const matches = threads.filter(
    (thread) => isActiveThreadShell(thread) && thread.id.startsWith(normalized),
  );
  if (matches.length === 1) return { kind: "resolved", thread: matches[0]! };
  if (matches.length > 1) {
    const candidates = matches
      .map(({ id }) => id)
      .toSorted()
      .slice(0, THREAD_AMBIGUOUS_CANDIDATE_MAX_RESULTS);
    const candidatesTruncated = matches.length > candidates.length;
    return {
      kind: "ambiguous",
      identifier: normalized,
      candidates,
      ...(candidatesTruncated
        ? { candidatesTruncated: true, originalCandidateCount: matches.length }
        : {}),
    };
  }
  return { kind: "not-found", identifier: normalized };
}

export const resolveActiveThreadTarget = Effect.fn("ThreadCli.resolveActiveThreadTarget")(
  function* (
    source: ThreadTargetSource,
    identifier: string,
  ): Effect.fn.Return<ThreadTargetResolution, ThreadCliError> {
    const normalized = identifier.trim();
    const resolution = resolveThreadTarget(source.shell.threads, normalized);
    if (
      resolution.kind === "not-found" ||
      (resolution.kind === "resolved" && resolution.thread.id === normalized)
    ) {
      return resolution;
    }
    // The roster omits archived threads and deleted IDs whose cleanup has finished.
    return (yield* source.hasThreadRecord(ThreadId.make(normalized)))
      ? { kind: "not-found", identifier: normalized }
      : resolution;
  },
);

export function validateThreadTurnLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > THREAD_READ_MAX_TURN_LIMIT) {
    throw new Error(`--turn-limit must be an integer from 1 to ${THREAD_READ_MAX_TURN_LIMIT}.`);
  }
  return value;
}

const requestIdForActivity = (activity: ThreadCliActivity) => {
  if (typeof activity.payload !== "object" || activity.payload === null) return null;
  const requestId = (activity.payload as Record<string, unknown>).requestId;
  return typeof requestId === "string" ? requestId : null;
};

const isStaleRequestFailure = (activity: ThreadCliActivity) => {
  if (
    activity.kind !== "provider.approval.respond.failed" &&
    activity.kind !== "provider.user-input.respond.failed"
  ) {
    return false;
  }
  if (typeof activity.payload !== "object" || activity.payload === null) return false;
  const detail = (activity.payload as Record<string, unknown>).detail;
  if (typeof detail !== "string") return false;
  const normalized = detail.toLowerCase();
  return (
    normalized.includes("stale pending approval request") ||
    normalized.includes("unknown pending approval request") ||
    normalized.includes("unknown pending permission request") ||
    normalized.includes("stale pending user-input request") ||
    normalized.includes("unknown pending user-input request") ||
    normalized.includes("unknown pending user input request") ||
    normalized.includes("unknown pending codex user input request")
  );
};

const pinnedRequestActivityIndexes = (activities: ReadonlyArray<ThreadCliActivity>) => {
  const openRequests = new Map<string, number>();
  for (const [index, activity] of activities.entries()) {
    const requestId = requestIdForActivity(activity);
    if (requestId === null) continue;
    if (activity.kind === "approval.requested" || activity.kind === "user-input.requested") {
      openRequests.set(requestId, index);
    } else if (
      activity.kind === "approval.resolved" ||
      activity.kind === "user-input.resolved" ||
      isStaleRequestFailure(activity)
    ) {
      openRequests.delete(requestId);
    }
  }
  return new Set(openRequests.values());
};

export function boundThreadPresentation(
  messages: ReadonlyArray<ThreadCliMessage>,
  activities: ReadonlyArray<ThreadCliActivity>,
) {
  const pinnedActivityIndexes = pinnedRequestActivityIndexes(activities);
  const rankedActivities = activities
    .map((activity, index) => ({ index, createdAt: activity.createdAt }))
    .toSorted(
      (left, right) => right.createdAt.localeCompare(left.createdAt) || right.index - left.index,
    );
  const rankedPinnedActivities = rankedActivities.filter(({ index }) =>
    pinnedActivityIndexes.has(index),
  );
  const selectedActivityIndexes = new Set(
    [
      ...rankedPinnedActivities,
      ...rankedActivities.filter(({ index }) => !pinnedActivityIndexes.has(index)),
    ]
      .slice(0, THREAD_ACTIVITY_MAX_RESULTS)
      .map(({ index }) => index),
  );
  const selectedActivities = activities
    .map((activity, originalIndex) => ({ activity, originalIndex }))
    .filter(({ originalIndex }) => selectedActivityIndexes.has(originalIndex));
  const originalTextChars =
    messages.reduce((total, message) => total + message.text.length, 0) +
    activities.reduce((total, activity) => total + activity.summary.length, 0);
  const messageChars = messages.map(() => 0);
  const activityChars = selectedActivities.map(() => 0);
  let remaining = THREAD_TRANSCRIPT_MAX_CHARS;
  const content = [
    ...messages.map((message, index) => ({
      kind: "message" as const,
      index,
      timestamp: message.updatedAt,
      length: message.text.length,
      pinned: false,
    })),
    ...selectedActivities.map(({ activity, originalIndex }, index) => ({
      kind: "activity" as const,
      index,
      timestamp: activity.createdAt,
      length: activity.summary.length,
      pinned: pinnedActivityIndexes.has(originalIndex),
    })),
  ].toSorted(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) ||
      right.timestamp.localeCompare(left.timestamp) ||
      (left.kind === right.kind ? right.index - left.index : left.kind === "activity" ? -1 : 1),
  );
  for (const item of content) {
    const take = Math.min(item.length, remaining);
    if (item.kind === "message") messageChars[item.index] = take;
    else activityChars[item.index] = take;
    remaining -= take;
  }
  const boundedMessages = messages.map((message, index) => ({
    ...message,
    text: message.text.slice(message.text.length - messageChars[index]!),
  }));
  const boundedActivities = selectedActivities.map(({ activity }, index) => ({
    ...activity,
    summary: activity.summary.slice(activity.summary.length - activityChars[index]!),
  }));
  const emittedTextChars = THREAD_TRANSCRIPT_MAX_CHARS - remaining;
  const activitiesTruncated = activities.length > selectedActivities.length;
  return {
    messages: boundedMessages,
    activities: boundedActivities,
    textTruncated: originalTextChars > emittedTextChars,
    ...(originalTextChars > emittedTextChars ? { originalTextChars } : {}),
    activitiesTruncated,
    ...(activitiesTruncated ? { originalActivityCount: activities.length } : {}),
  };
}

export const boundTranscriptMessages = (messages: ReadonlyArray<ThreadCliMessage>) =>
  boundThreadPresentation(messages, []);

export function threadLifecycle(
  thread: OrchestrationV2ThreadShell,
  options: { readonly now: string },
): string {
  if (thread.pendingRuntimeRequest !== null) return "pending-input";
  if (thread.snoozedUntil != null) {
    const wakeAt = DateTime.toEpochMillis(thread.snoozedUntil);
    const now = Date.parse(options.now);
    if (wakeAt > now) {
      const snoozedAt = thread.snoozedAt == null ? null : DateTime.toEpochMillis(thread.snoozedAt);
      const raisedByError =
        thread.status === "failed" &&
        (snoozedAt === null || DateTime.toEpochMillis(thread.updatedAt) > snoozedAt);
      const raisedByCompletion =
        snoozedAt !== null &&
        thread.status === "completed" &&
        thread.latestRunCompletedAt != null &&
        DateTime.toEpochMillis(thread.latestRunCompletedAt) > snoozedAt;
      if (!raisedByError && !raisedByCompletion) return "snoozed";
    }
  }
  if (
    ["preparing", "queued", "starting", "running", "waiting"].includes(
      thread.activityRunStatus ?? thread.status,
    ) ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0
  )
    return "working";
  if (thread.settledOverride === "settled" || thread.settledAt !== null) return "settled";
  return "active";
}

function projectForThread(
  snapshot: OrchestrationV2ShellSnapshot,
  thread: Pick<OrchestrationV2ThreadShell, "id" | "projectId">,
): OrchestrationProjectShell {
  const project = snapshot.projects.find(({ id }) => id === thread.projectId);
  if (!project)
    throw new Error(`Project '${thread.projectId}' for thread '${thread.id}' was not found.`);
  return project;
}

function projectOutput(project: OrchestrationProjectShell) {
  return { id: project.id, title: project.title, workspaceRoot: project.workspaceRoot };
}

function workspaceOutput(
  project: OrchestrationProjectShell,
  thread: Pick<OrchestrationV2ThreadShell, "worktreePath" | "branch">,
) {
  return { root: thread.worktreePath ?? project.workspaceRoot, branch: thread.branch };
}

function providerOutput(
  thread: Pick<OrchestrationV2ThreadShell, "activeProviderThreadId" | "providerInstanceId"> &
    Partial<Pick<OrchestrationV2ThreadShell, "status">>,
  projection?: ThreadCliProjection,
) {
  const providerThread = projection?.providerThreads.find(
    ({ id }) => id === thread.activeProviderThreadId,
  );
  const session = projection?.providerSessions.find(
    ({ id }) => id === providerThread?.providerSessionId,
  );
  return {
    name: providerThread?.driver ?? null,
    instanceId: thread.providerInstanceId,
    status: session?.status ?? thread.status ?? null,
    ...(providerThread?.driver === "codex" && providerThread.nativeThreadRef?.nativeId
      ? { codexThreadId: providerThread.nativeThreadRef.nativeId }
      : {}),
  };
}

interface ThreadTargetSource {
  readonly shell: OrchestrationV2ShellSnapshot;
  readonly hasThreadRecord: (threadId: ThreadId) => Effect.Effect<boolean, ThreadCliError>;
}

export interface ThreadReadSource extends ThreadTargetSource {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly home: string;
  readonly getThread: (
    threadId: ThreadId,
    turnLimit: number,
  ) => Effect.Effect<ThreadCliProjection | null, ThreadCliError>;
}

export interface ThreadSendSource {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly resolveTarget: (
    identifier: string,
  ) => Effect.Effect<
    ThreadTargetResolution<Pick<OrchestrationV2ThreadShell, "id" | "activeRunId">>,
    ThreadCliError
  >;
  readonly dispatch: (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
  ) => Effect.Effect<unknown, ThreadCliError | ThreadDispatchUnknownError>;
}

export const sendThreadOutput = Effect.fn("sendThreadOutput")(function* (
  source: ThreadSendSource,
  input: {
    readonly identifier: string;
    readonly message: string;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly steerNative?: boolean;
    readonly trackRequestCorrelation?: true;
    readonly rejectWaitForThreadId?: ThreadId;
  },
) {
  const resolution = yield* source.resolveTarget(input.identifier);
  if (resolution.kind !== "resolved") {
    return yield* new ThreadSendTargetError({
      reason: resolution.kind,
      identifier: resolution.identifier,
      ...(resolution.kind === "ambiguous"
        ? {
            candidates: resolution.candidates,
            ...(resolution.candidatesTruncated ? { candidatesTruncated: true } : {}),
            ...(resolution.originalCandidateCount !== undefined
              ? { originalCandidateCount: resolution.originalCandidateCount }
              : {}),
          }
        : {}),
    });
  }
  if (
    input.rejectWaitForThreadId !== undefined &&
    resolution.thread.id === input.rejectWaitForThreadId
  ) {
    return yield* new ThreadCliError({
      operation: "live send wait",
      cause: new Error(
        "Cannot use --wait when sending to the current thread because its queued turn cannot start until this command exits. Send without --wait instead.",
      ),
    });
  }
  const message = yield* decodeThreadSendMessage(input.message).pipe(
    Effect.mapError((cause) => new ThreadSendMessageError({ cause })),
  );
  const activeRunId = resolution.thread.activeRunId;
  if (input.steerNative && activeRunId == null) {
    return yield* new ThreadCliError({
      operation: "native steering",
      cause: new Error("The target thread has no active run to steer."),
    });
  }
  yield* source.dispatch({
    type: "message.dispatch",
    commandId: input.commandId,
    threadId: resolution.thread.id,
    messageId: input.messageId,
    text: message,
    attachments: [],
    dispatchMode:
      input.steerNative && activeRunId != null
        ? { type: "steer_active_native", targetRunId: activeRunId }
        : { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "server",
  });
  return yield* decodeThreadSendAcceptedResult({
    kind: "accepted",
    environmentId: source.descriptor.environmentId,
    threadId: resolution.thread.id,
    messageId: input.messageId,
  });
});

export const currentThreadOutput = Effect.fn("currentThreadOutput")(function* (
  source: ThreadReadSource,
  context?: { readonly threadId?: string | undefined; readonly home?: string | undefined },
) {
  if (context === undefined) {
    const env = yield* HostProcess.Environment;
    context = { threadId: env.T3CODE_THREAD_ID, home: env.T3CODE_HOME };
  }
  const currentId = context.threadId?.trim();
  if (!currentId) {
    return yield* new ThreadCliError({
      operation: "current context lookup",
      cause: new Error("Current LastCode thread context is unavailable."),
    });
  }
  const contextHome = context.home?.trim();
  if (contextHome && contextHome !== source.home) {
    return yield* new ThreadCliError({
      operation: "current context lookup",
      cause: new Error(`Current LastCode home '${contextHome}' does not match '${source.home}'.`),
    });
  }
  const target = source.shell.threads.find(
    (thread) => thread.id === currentId && isActiveThreadShell(thread),
  );
  if (!target) {
    return yield* new ThreadCliError({
      operation: "current context lookup",
      cause: new Error(`Current LastCode thread '${currentId}' was not found.`),
    });
  }
  const project = projectForThread(source.shell, target);
  const detail = yield* source.getThread(target.id, 1);
  if (detail === null) {
    return yield* new ThreadCliError({
      operation: "current context lookup",
      cause: new Error(`Current LastCode thread '${currentId}' was not found.`),
    });
  }
  return yield* decodeThreadCurrentResult({
    kind: "current",
    environmentId: source.descriptor.environmentId,
    threadId: target.id,
    home: source.home,
    project: projectOutput(project),
    workspace: workspaceOutput(project, target),
    provider: providerOutput(target, detail),
  });
});

export const listThreadsOutput = Effect.fn("listThreadsOutput")(function* (
  source: ThreadReadSource,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const sortedThreads = source.shell.threads
    .filter(isActiveThreadShell)
    .sort(
      (left, right) =>
        Number(right.persistent === true) - Number(left.persistent === true) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
        left.id.localeCompare(right.id),
    );
  const threadsTruncated = sortedThreads.length > THREAD_LIST_MAX_RESULTS;
  return yield* decodeThreadListResult({
    kind: "list",
    environmentId: source.descriptor.environmentId,
    ...(threadsTruncated
      ? { threadsTruncated: true, originalThreadCount: sortedThreads.length }
      : {}),
    threads: sortedThreads.slice(0, THREAD_LIST_MAX_RESULTS).map((thread) => {
      const project = projectForThread(source.shell, thread);
      return {
        environmentId: source.descriptor.environmentId,
        threadId: thread.id,
        title: thread.title,
        persistent: thread.persistent === true,
        lifecycle: threadLifecycle(thread, { now }),
        project: projectOutput(project),
        workspace: workspaceOutput(project, thread),
        provider: providerOutput(thread),
        updatedAt: DateTime.formatIso(thread.updatedAt),
      };
    }),
  });
});

type ThreadCliTurnItem = ThreadCliProjection["turnItems"][number];

function activitySummary(item: ThreadCliTurnItem): string {
  if (item.type === "approval_request") return item.prompt ?? item.title ?? "Approval requested";
  if (item.type === "user_input_request") {
    return item.questions.map((question) => question.question).join("\n");
  }
  if ("text" in item) return String(item.text);
  if ("message" in item) return String(item.message);
  if ("summary" in item) return String(item.summary);
  if ("input" in item) return String(item.input);
  if ("markdown" in item) return String(item.markdown);
  return item.title ?? item.type.replaceAll("_", " ");
}

function presentActivity(item: ThreadCliTurnItem): ThreadCliActivity {
  const pending = item.status === "pending" || item.status === "waiting";
  let kind = item.type as string;
  if (item.type === "approval_request") kind = `approval.${pending ? "requested" : "resolved"}`;
  if (item.type === "user_input_request") kind = `user-input.${pending ? "requested" : "resolved"}`;
  return {
    id: item.id,
    kind,
    tone: item.status === "failed" ? "error" : pending && "requestId" in item ? "approval" : "tool",
    summary: activitySummary(item),
    runId: item.runId,
    createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
    ...("requestId" in item ? { payload: { requestId: item.requestId } } : {}),
  };
}

function projectThreadCliPresentation(projection: ThreadCliProjection, turnLimit: number) {
  const selectedRuns = projection.runs
    .toSorted((left, right) => right.ordinal - left.ordinal)
    .slice(0, turnLimit);
  const runIds = new Set(selectedRuns.map(({ id }) => id));
  const messages = projection.messages
    .filter(({ runId }) => runId === null || runIds.has(runId))
    .map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      runId: message.runId,
      streaming: message.streaming,
      createdAt: DateTime.formatIso(message.createdAt),
      updatedAt: DateTime.formatIso(message.updatedAt),
    }));
  const activities = projection.turnItems
    .filter(
      (item) =>
        item.type !== "user_message" &&
        item.type !== "assistant_message" &&
        (item.runId === null || runIds.has(item.runId)),
    )
    .map(presentActivity);
  return {
    latestRun: presentThreadReadRun(selectedRuns[0], projection.providerTurns),
    ...boundThreadPresentation(messages, activities),
  };
}

export const readThreadOutput = Effect.fn("readThreadOutput")(function* (
  source: ThreadReadSource,
  identifier: string,
  turnLimitInput: number,
) {
  const normalized = identifier.trim();
  const { environmentId } = source.descriptor;
  const notFound = { kind: "not-found" as const, identifier: normalized, environmentId };
  if (normalized.length === 0) return notFound;

  const turnLimit = validateThreadTurnLimit(turnLimitInput);
  const exact = yield* source.getThread(ThreadId.make(normalized), turnLimit);
  const resolution =
    exact === null
      ? yield* resolveActiveThreadTarget(source, normalized)
      : resolveThreadTarget(source.shell.threads, normalized);
  if (exact === null && resolution.kind !== "resolved") return { ...resolution, environmentId };

  const target = resolution.kind === "resolved" ? resolution.thread : undefined;
  const detail =
    exact ??
    (target && target.id !== normalized ? yield* source.getThread(target.id, turnLimit) : null);
  if (detail === null || detail.thread.deletedAt !== null) return notFound;
  const archived = detail.thread.archivedAt !== null;
  if (archived && exact === null) return notFound;

  const shellThread = target?.id === detail.thread.id ? target : undefined;
  const thread = shellThread ?? detail.thread;
  const project = projectForThread(source.shell, thread);
  const presentation = projectThreadCliPresentation(detail, turnLimit);
  return yield* decodeThreadReadResult({
    kind: "read",
    environmentId,
    threadId: thread.id,
    ...(archived ? { archived: true } : {}),
    title: thread.title,
    persistent: thread.persistent === true,
    lifecycle: archived
      ? "archived"
      : shellThread === undefined
        ? "active"
        : threadLifecycle(shellThread, { now: DateTime.formatIso(yield* DateTime.now) }),
    project: projectOutput(project),
    workspace: workspaceOutput(project, thread),
    provider: providerOutput(thread, detail),
    latestRun: presentation.latestRun,
    messages: presentation.messages,
    activities: presentation.activities.map(({ id, kind, tone, summary, runId, createdAt }) => ({
      id,
      kind,
      tone,
      summary,
      runId,
      createdAt,
    })),
    textTruncated: presentation.textTruncated,
    ...(presentation.originalTextChars !== undefined
      ? { originalTextChars: presentation.originalTextChars }
      : {}),
    activitiesTruncated: presentation.activitiesTruncated,
    ...(presentation.originalActivityCount !== undefined
      ? { originalActivityCount: presentation.originalActivityCount }
      : {}),
  });
});

// Inspection never initializes, migrates, or writes either database.
const ThreadCliOfflineRuntimeLive = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        return NodeSqliteClient.layer({ filename: config.dbPath, readonly: true });
      }),
    ),
  ),
);

const threadRecordLookupError = (cause: unknown) =>
  new ThreadCliError({ operation: "exact thread lookup", cause });

const hasThreadRecord = Effect.fn("ThreadCli.hasThreadRecord")((threadId: ThreadId) =>
  ProjectionStore.ProjectionStoreV2.use((store) => store.findThread(threadId)).pipe(
    Effect.map((thread) => thread !== null),
  ),
);

const hasLocalThreadRecord = Effect.fn("ThreadCli.hasLocalThreadRecord")(
  (config: ServerConfig.ServerConfig["Service"], threadId: ThreadId) =>
    hasThreadRecord(threadId).pipe(
      Effect.provide(ThreadCliOfflineRuntimeLive.pipe(Layer.provide(ServerConfig.layer(config)))),
      Effect.mapError(threadRecordLookupError),
    ),
);

const THREAD_CLI_LIVE_TIMEOUT = Duration.seconds(3);
// A send has no offline fallback, and the server drops a dispatch whose client hangs up.
// Accepting a message into a very large thread can take several seconds.
const THREAD_CLI_SEND_TIMEOUT = Duration.seconds(30);
export const withThreadSendTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.timeout(effect, THREAD_CLI_SEND_TIMEOUT);
const makeLiveClient = (origin: string) =>
  HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });

const resolveLiveSendTarget = Effect.fn("ThreadCli.resolveLiveSendTarget")(function* (
  orchestration: Effect.Success<ReturnType<typeof makeLiveClient>>["orchestration"],
  headers: Parameters<typeof orchestration.threadSendTarget>[0]["headers"],
  config: ServerConfig.ServerConfig["Service"],
  identifier: string,
): Effect.fn.Return<
  ThreadTargetResolution<Pick<OrchestrationV2ThreadShell, "id" | "activeRunId">>,
  ThreadCliError
> {
  const normalized = identifier.trim();
  const notFound = { kind: "not-found", identifier: normalized } as const;
  if (normalized.length === 0) return notFound;

  const lookupError = (cause: unknown) =>
    new ThreadCliError({ operation: "live send target lookup", cause });
  const exact = yield* orchestration
    .threadSendTarget({ params: { threadId: ThreadId.make(normalized) }, headers })
    .pipe(
      Effect.timeout(THREAD_CLI_LIVE_TIMEOUT),
      Effect.catchTags({
        EnvironmentResourceNotFoundError: (cause) =>
          cause.reason === "thread_not_found" ? Effect.succeed(null) : Effect.fail(cause),
      }),
      Effect.mapError(lookupError),
    );
  if (exact !== null) return exact.active ? { kind: "resolved", thread: exact } : notFound;

  const shell = yield* orchestration
    .shellSnapshot({ headers, query: {} })
    .pipe(Effect.timeout(THREAD_CLI_LIVE_TIMEOUT), Effect.mapError(lookupError));
  if ("resumable" in shell) return yield* lookupError(shell);
  return yield* resolveActiveThreadTarget(
    { shell, hasThreadRecord: (threadId) => hasLocalThreadRecord(config, threadId) },
    normalized,
  );
});

const readEnvironmentId = Effect.fn("readThreadCliEnvironmentId")(function* (
  config: ServerConfig.ServerConfig["Service"],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const value = (yield* fileSystem.readFileString(config.environmentIdPath)).trim();
  if (value.length === 0) {
    return yield* new ThreadCliError({
      operation: "environment identity read",
      cause: new Error("The active home has no environment identity."),
    });
  }
  return EnvironmentId.make(value);
});

export const withReadSession = <A, E, R>(
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  run: (token: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    auth.issueSession({ scopes: [AuthOrchestrationReadScope], label: "lastcode thread cli" }),
    ({ token }) => run(token),
    ({ sessionId }) => auth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
  );

export const withSendSession = <A, E, R>(
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  cliSenderThreadId: ThreadId | undefined,
  run: (token: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    auth.issueSession({
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      label: "lastcode thread cli",
      ttl: Duration.minutes(2),
      cliSenderThreadId: cliSenderThreadId ?? null,
    }),
    ({ token }) => run(token),
    ({ sessionId }) => auth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
  );

const tryRunLiveThreadRead = Effect.fn("tryRunLiveThreadRead")(function* (
  config: ServerConfig.ServerConfig["Service"],
  minimumLogLevel: ServerConfig.ServerConfig["Service"]["logLevel"],
  run: (source: ThreadReadSource) => Effect.Effect<unknown, ThreadCliError>,
) {
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) return Option.none<unknown>();
  const client = yield* makeLiveClient(runtimeState.value.origin);
  const descriptorResult = yield* Effect.result(
    client.metadata.descriptor().pipe(Effect.timeout(THREAD_CLI_LIVE_TIMEOUT)),
  );
  if (descriptorResult._tag === "Failure") return Option.none<unknown>();
  const [EnvironmentAuth, ThreadCliAuth] = yield* Effect.promise(() =>
    Promise.all([import("../auth/EnvironmentAuth.ts"), import("./threadCliAuth.ts")]),
  );
  const attempted = yield* Effect.result(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      return yield* withReadSession(auth, (token) =>
        Effect.gen(function* () {
          const headers = {
            authorization: `Bearer ${token}`,
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          } as const;
          const sourceResult = yield* Effect.result(
            client.orchestration
              .shellSnapshot({ headers, query: {} })
              .pipe(Effect.timeout(THREAD_CLI_LIVE_TIMEOUT)),
          );
          if (sourceResult._tag === "Failure" || "resumable" in sourceResult.success) {
            return { kind: "unavailable" as const };
          }
          const output = yield* Effect.result(
            run({
              descriptor: descriptorResult.success,
              home: config.baseDir,
              shell: sourceResult.success,
              hasThreadRecord: (threadId) => hasLocalThreadRecord(config, threadId),
              getThread: (threadId, _turnLimit) =>
                client.orchestration.threadSnapshot({ params: { threadId }, headers }).pipe(
                  Effect.timeout(THREAD_CLI_LIVE_TIMEOUT),
                  Effect.map(({ projection }) => projection),
                  Effect.catchTags({
                    EnvironmentResourceNotFoundError: (cause) =>
                      cause.reason === "thread_not_found"
                        ? Effect.succeed(null)
                        : Effect.fail(cause),
                  }),
                  Effect.mapError(
                    (cause) => new ThreadCliError({ operation: "live detail read", cause }),
                  ),
                ),
            }),
          );
          return { kind: "ran" as const, output };
        }).pipe(Effect.timeout(THREAD_CLI_LIVE_TIMEOUT)),
      );
    }).pipe(
      Effect.provide(
        ThreadCliAuth.layer.pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
        ),
      ),
    ),
  );
  if (attempted._tag === "Success" && attempted.success.kind === "ran") {
    if (attempted.success.output._tag === "Failure") return yield* attempted.success.output.failure;
    return Option.some(attempted.success.output.success);
  }
  return Option.none<unknown>();
});

const runThreadRead = Effect.fn("runThreadRead")(function* (
  flags: CliAuthLocationFlags & { readonly json: boolean },
  run: (source: ThreadReadSource) => Effect.Effect<unknown, ThreadCliError>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const resolveConfig = resolveThreadInspectionConfig(flags, logLevel);
  const config = yield* flags.json
    ? resolveConfig.pipe(Effect.provideService(References.MinimumLogLevel, "Error"))
    : resolveConfig;
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const live = yield* tryRunLiveThreadRead(config, minimumLogLevel, run).pipe(
      Effect.provide(FetchHttpClient.layer),
    );
    if (Option.isSome(live)) {
      return yield* Console.log(yield* encodeJson(live.value));
    }

    const offlineLayer = ThreadCliOfflineRuntimeLive.pipe(
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
    );
    return yield* Effect.gen(function* () {
      const query = yield* ProjectionStore.ProjectionStoreV2;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const shell = {
        ...(yield* query.getShellSnapshot()),
        projects: yield* projects.listShells(),
      };
      const environmentId = yield* readEnvironmentId(config);
      const source: ThreadReadSource = {
        descriptor: {
          environmentId,
          label: "offline",
          platform: { os: "unknown", arch: "other" },
          serverVersion: "offline",
          capabilities: { repositoryIdentity: true },
        },
        home: config.baseDir,
        shell,
        hasThreadRecord: (threadId) =>
          hasThreadRecord(threadId).pipe(
            Effect.provideService(ProjectionStore.ProjectionStoreV2, query),
            Effect.mapError(threadRecordLookupError),
          ),
        getThread: (threadId, turnLimit) =>
          readOfflineThreadProjection(query, threadId, turnLimit).pipe(
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
            }),
            Effect.mapError(
              (cause) => new ThreadCliError({ operation: "offline detail read", cause }),
            ),
          ),
      };
      const output = yield* run(source);
      yield* Console.log(yield* encodeJson(output));
    }).pipe(Effect.provide(offlineLayer));
  }).pipe(Effect.provideService(References.MinimumLogLevel, minimumLogLevel));
});

const runThreadSend = Effect.fn("runThreadSend")(function* (
  flags: CliAuthLocationFlags & { readonly json: boolean },
  identifier: string,
  message: string,
  waitForCompletion: boolean,
  timeoutMs: number,
  steerNative: boolean,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const resolveConfig = resolveThreadInspectionConfig(flags, logLevel);
  const config = yield* flags.json
    ? resolveConfig.pipe(Effect.provideService(References.MinimumLogLevel, "Error"))
    : resolveConfig;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadSendServerUnavailableError({
      cause: new Error("The active home has no recorded server runtime."),
    });
  }
  const client = yield* makeLiveClient(runtimeState.value.origin);
  const descriptor = yield* client.metadata.descriptor().pipe(
    Effect.timeout(THREAD_CLI_LIVE_TIMEOUT),
    Effect.mapError((cause) => new ThreadSendServerUnavailableError({ cause })),
  );
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  const currentThreadId = yield* callingAgentThreadForStateDir(config.stateDir);

  const [EnvironmentAuth, ThreadCliAuth] = yield* Effect.promise(() =>
    Promise.all([import("../auth/EnvironmentAuth.ts"), import("./threadCliAuth.ts")]),
  );
  return yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    let waitHandle: ThreadWaitHandle | undefined;
    const dispatched = yield* Effect.result(
      withSendSession(auth, currentThreadId, (token) =>
        Effect.gen(function* () {
          const headers = {
            authorization: `Bearer ${token}`,
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          } as const;
          const random = yield* SecureRandom.SecureRandom;
          const commandId = CommandId.make(
            yield* random
              .uuidV4()
              .pipe(
                Effect.mapError(
                  (cause) => new ThreadCliError({ operation: "send command id generation", cause }),
                ),
              ),
          );
          const messageId = MessageId.make(
            yield* random
              .uuidV4()
              .pipe(
                Effect.mapError(
                  (cause) => new ThreadCliError({ operation: "send message id generation", cause }),
                ),
              ),
          );
          return yield* sendThreadOutput(
            {
              descriptor,
              resolveTarget: (identifier) =>
                resolveLiveSendTarget(client.orchestration, headers, config, identifier),
              dispatch: (command) => {
                waitHandle = {
                  kind: "wait-handle",
                  environmentId: descriptor.environmentId,
                  threadId: command.threadId,
                  messageId,
                };
                const dispatch = client.orchestration
                  .dispatch({
                    headers,
                    payload: command,
                  } as Parameters<typeof client.orchestration.dispatch>[0])
                  .pipe(
                    withThreadSendTimeout,
                    Effect.asVoid,
                    Effect.mapError((cause) =>
                      waitForCompletion && !isAuthoritativeDispatchFailure(cause)
                        ? new ThreadDispatchUnknownError({ cause })
                        : new ThreadCliError({ operation: "live send dispatch", cause }),
                    ),
                  );
                return waitForCompletion ? retryAmbiguousTrackedDispatch(dispatch) : dispatch;
              },
            },
            {
              identifier,
              message,
              commandId,
              messageId,
              steerNative,
              ...(waitForCompletion ? { trackRequestCorrelation: true as const } : {}),
              ...(waitForCompletion && currentThreadId
                ? { rejectWaitForThreadId: currentThreadId }
                : {}),
            },
          );
        }),
      ),
    );
    if (dispatched._tag === "Failure") {
      const recoveryHandle = waitHandle;
      if (
        waitForCompletion &&
        recoveryHandle !== undefined &&
        isThreadDispatchUnknownError(dispatched.failure)
      ) {
        yield* Console.error(`LASTCODE_WAIT_HANDLE=${yield* encodeJson(recoveryHandle)}`);
        return yield* Console.log(
          yield* encodeJson({ kind: "dispatch-unknown", waitHandle: recoveryHandle }),
        );
      }
      return yield* dispatched.failure;
    }
    const acceptedWaitHandle = waitHandle;
    if (!waitForCompletion || acceptedWaitHandle === undefined) {
      return yield* Console.log(yield* encodeJson(dispatched.success));
    }
    yield* Console.error(`LASTCODE_WAIT_HANDLE=${yield* encodeJson(acceptedWaitHandle)}`);
    const waitResult = yield* withReadSession(auth, (token) =>
      Effect.result(
        client.orchestration
          .waitThread({
            headers: {
              authorization: `Bearer ${token}`,
              [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
            },
            payload: { waitHandle: acceptedWaitHandle, timeoutMs },
          })
          .pipe(Effect.timeout(`${timeoutMs + 5_000} millis`)),
      ),
    );
    if (waitResult._tag === "Failure" && isAuthoritativeWaitFailure(waitResult.failure)) {
      return yield* new ThreadCliError({ operation: "live wait", cause: waitResult.failure });
    }
    return yield* Console.log(
      yield* encodeJson(
        waitResult._tag === "Success"
          ? waitResult.success
          : { kind: "transport-unknown", waitHandle: acceptedWaitHandle },
      ),
    );
  }).pipe(
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      ThreadCliAuth.layer.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

const runThreadWait = Effect.fn("runThreadWait")(function* (
  flags: CliAuthLocationFlags & { readonly json: boolean },
  rawHandle: string,
  timeoutMs: number,
) {
  const waitHandle = yield* decodeThreadWaitHandleString(rawHandle).pipe(
    Effect.mapError((cause) => new ThreadCliError({ operation: "wait handle decoding", cause })),
  );
  const logLevel = yield* GlobalFlag.LogLevel;
  const resolveConfig = resolveThreadInspectionConfig(flags, logLevel);
  const config = yield* flags.json
    ? resolveConfig.pipe(Effect.provideService(References.MinimumLogLevel, "Error"))
    : resolveConfig;
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadSendServerUnavailableError({
      cause: new Error("The active home has no recorded server runtime."),
    });
  }
  const client = yield* makeLiveClient(runtimeState.value.origin);
  const descriptor = yield* client.metadata.descriptor().pipe(
    Effect.timeout(THREAD_CLI_LIVE_TIMEOUT),
    Effect.mapError((cause) => new ThreadSendServerUnavailableError({ cause })),
  );
  if (descriptor.environmentId !== waitHandle.environmentId) {
    return yield* new ThreadCliError({
      operation: "wait environment validation",
      cause: new Error(
        `Wait handle belongs to '${waitHandle.environmentId}', not '${descriptor.environmentId}'.`,
      ),
    });
  }
  const currentThreadId = yield* callingAgentThreadForStateDir(config.stateDir);
  const waitingOnCurrentThread = currentThreadId === waitHandle.threadId;
  const [EnvironmentAuth, ThreadCliAuth] = yield* Effect.promise(() =>
    Promise.all([import("../auth/EnvironmentAuth.ts"), import("./threadCliAuth.ts")]),
  );
  return yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const result = yield* withReadSession(auth, (token) =>
      Effect.result(
        client.orchestration
          .waitThread({
            headers: {
              authorization: `Bearer ${token}`,
              [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
            },
            payload: { waitHandle, timeoutMs: waitingOnCurrentThread ? 1 : timeoutMs },
          })
          .pipe(Effect.timeout(`${(waitingOnCurrentThread ? 1 : timeoutMs) + 5_000} millis`)),
      ),
    );
    if (result._tag === "Failure" && isAuthoritativeWaitFailure(result.failure)) {
      return yield* new ThreadCliError({ operation: "live wait", cause: result.failure });
    }
    if (
      result._tag === "Success" &&
      isPendingCurrentThreadWait(waitHandle, result.success, currentThreadId)
    ) {
      return yield* new ThreadCliError({
        operation: "live wait",
        cause: new Error(
          "Cannot wait for a pending request in the current thread because its queued turn cannot start until this command exits.",
        ),
      });
    }
    yield* Console.log(
      yield* encodeJson(
        result._tag === "Success" ? result.success : { kind: "transport-unknown", waitHandle },
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      ThreadCliAuth.layer.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

export function isPendingCurrentThreadWait(
  waitHandle: ThreadWaitHandle,
  result: ThreadWaitResult,
  currentThreadId: string | undefined,
) {
  return currentThreadId === waitHandle.threadId && result.kind === "timed-out";
}

const threadJsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON output."),
  Flag.withDefault(false),
);

const threadLocationFlags = {
  baseDir: Flag.String("base-dir").pipe(Flag.optional),
  stateDir: Flag.String("state-dir").pipe(
    Flag.withDescription("Explicit active state directory (used by the generated wrapper)."),
    Flag.optional,
  ),
} as const;

const currentCommand = Command.make("current", {
  ...threadLocationFlags,
  json: threadJsonFlag,
}).pipe(
  Command.withDescription("Identify the current LastCode thread."),
  Command.withHandler((flags) =>
    runThreadRead(flags, (source) =>
      currentThreadOutput(source).pipe(
        Effect.mapError((cause) =>
          isThreadCliError(cause)
            ? cause
            : new ThreadCliError({ operation: "current output encoding", cause }),
        ),
      ),
    ),
  ),
);

const listCommand = Command.make("list", {
  ...threadLocationFlags,
  json: threadJsonFlag,
  project: Flag.String("project").pipe(
    Flag.withSchema(NonBlankString),
    Flag.withDescription(
      "List a live project's threads by id or path instead of this environment's active threads.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("List active threads in this LastCode environment."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.project)) {
        return yield* listProjectThreads({ ...flags, project: flags.project.value });
      }
      return yield* runThreadRead(flags, (source) =>
        listThreadsOutput(source).pipe(
          Effect.mapError(
            (cause) => new ThreadCliError({ operation: "list output encoding", cause }),
          ),
        ),
      );
    }),
  ),
);

const readCommand = Command.make("read", {
  ...threadLocationFlags,
  json: threadJsonFlag,
  thread: Argument.String("thread").pipe(
    Argument.withDescription("Exact active or archived thread ID, or unique active thread prefix."),
  ),
  turnLimit: Flag.Int("turn-limit").pipe(
    Flag.withDescription(`Recent user-turn window (1-${THREAD_READ_MAX_TURN_LIMIT}).`),
    Flag.withDefault(THREAD_READ_DEFAULT_TURN_LIMIT),
  ),
}).pipe(
  Command.withDescription(
    'Read a bounded recent transcript. An exact archived ID returns kind: "read" with archived: true.',
  ),
  Command.withHandler((flags) =>
    runThreadRead(flags, (source) =>
      readThreadOutput(source, flags.thread, flags.turnLimit).pipe(
        Effect.mapError((cause) =>
          isThreadCliError(cause)
            ? cause
            : new ThreadCliError({ operation: "read output encoding", cause }),
        ),
      ),
    ),
  ),
);

const sendCommand = Command.make("send", {
  ...threadLocationFlags,
  json: threadJsonFlag,
  thread: Argument.String("thread").pipe(
    Argument.withDescription("Exact LastCode thread id or unambiguous id prefix."),
  ),
  message: Flag.String("message").pipe(
    Flag.withDescription(
      "User-directed message to send with stable LastCode JSON and tracked wait support.",
    ),
    Flag.optional,
  ),
  outputSchema: outputSchemaFlag,
  positionalMessage: Argument.String("message").pipe(
    Argument.withDescription(
      "Queue a message through MCP, or - to read stdin; --wait prints the final reply.",
    ),
    Argument.optional,
  ),
  wait: Flag.Boolean("wait").pipe(
    Flag.withDescription(
      "Wait for tracked JSON with --message, or the agent's reply with a positional message.",
    ),
    Flag.withDefault(false),
  ),
  fresh: Flag.Boolean("fresh").pipe(
    Flag.withDescription(
      "Start a new provider session without the thread's earlier context, like /clear in the composer.",
    ),
    Flag.withDefault(false),
  ),
  steerNative: Flag.Boolean("steer-native").pipe(
    Flag.withDescription(
      "Deliver to the active turn without interrupting, restarting, or queuing.",
    ),
    Flag.withDefault(false),
  ),
  timeout: Flag.String("timeout").pipe(
    Flag.withDescription("Maximum wait duration (for example, '10 minutes')."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Send a user-directed message to one live thread."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.message) === Option.isSome(flags.positionalMessage)) {
        return yield* new ThreadUsageError({
          detail:
            "Pass exactly one message: --message <text> for tracked LastCode JSON, or a positional message for MCP reply output.",
        });
      }
      if (Option.isSome(flags.message) && Option.isSome(flags.outputSchema)) {
        return yield* new ThreadUsageError({
          detail: "--output-schema requires a positional message.",
        });
      }
      if (Option.isSome(flags.positionalMessage)) {
        if (flags.steerNative || Option.isSome(flags.timeout)) {
          return yield* new ThreadUsageError({
            detail: "--steer-native and --timeout require --message <text>.",
          });
        }
        return yield* sendMcpThreadMessage({ ...flags, message: flags.positionalMessage.value });
      }
      if (flags.fresh) {
        return yield* new ThreadUsageError({
          detail: "--fresh requires a positional message.",
        });
      }
      const message = Option.getOrThrow(flags.message);
      const timeoutMs = yield* decodeThreadWaitDuration(
        Option.getOrElse(flags.timeout, () => "10 minutes"),
      ).pipe(Effect.map(Duration.toMillis), Effect.flatMap(decodeThreadWaitTimeoutMs));
      return yield* runThreadSend(
        flags,
        flags.thread,
        message,
        flags.wait,
        timeoutMs,
        flags.steerNative,
      );
    }).pipe(reportThreadErrors, Effect.provide(FetchHttpClient.layer)),
  ),
);

const waitCommand = Command.make("wait", {
  ...threadLocationFlags,
  json: threadJsonFlag,
  waitHandle: Argument.String("wait-handle").pipe(
    Argument.withDescription("Compact JSON wait handle returned by send --wait."),
  ),
  timeout: Flag.String("timeout").pipe(
    Flag.withDescription("Maximum wait duration (for example, '10 minutes')."),
    Flag.withDefault("10 minutes"),
  ),
}).pipe(
  Command.withDescription("Resume waiting for one exact tracked thread request."),
  Command.withHandler((flags) =>
    decodeThreadWaitDuration(flags.timeout).pipe(
      Effect.map(Duration.toMillis),
      Effect.flatMap(decodeThreadWaitTimeoutMs),
      Effect.flatMap((timeoutMs) => runThreadWait(flags, flags.waitHandle, timeoutMs)),
      Effect.provide(FetchHttpClient.layer),
    ),
  ),
);

export const threadCommand = Command.make("thread").pipe(
  Command.withDescription("Inspect, start, and message LastCode threads."),
  Command.withSubcommands([
    threadCapacityCommand,
    currentCommand,
    listCommand,
    readCommand,
    sendCommand,
    waitCommand,
    threadStartCommand,
    threadShowCommand,
    threadConfigureCommand,
    makeSettlementCommand("settle"),
    makeSettlementCommand("unsettle"),
  ]),
);
