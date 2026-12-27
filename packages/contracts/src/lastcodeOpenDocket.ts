import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import { ChatAttachmentId } from "./chatAttachment.ts";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import {
  EnvironmentId,
  isNonBlank,
  IsoDateTime,
  MessageId,
  PositiveInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderApprovalDecision } from "./providerPolicy.ts";

export const LastCodeOpenDocketAskId = TrimmedNonEmptyString.check(Schema.isMaxLength(16)).pipe(
  Schema.brand("LastCodeOpenDocketAskId"),
);
export type LastCodeOpenDocketAskId = typeof LastCodeOpenDocketAskId.Type;

const OPEN_DOCKET_DETAIL_MAX_CHARS = 4_000;

export const LastCodeOpenDocketReply = Schema.Struct({
  askId: LastCodeOpenDocketAskId,
  askVersion: PositiveInt,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  question: Schema.optionalKey(
    Schema.Struct({
      detail: Schema.optionalKey(
        Schema.String.check(Schema.isMaxLength(OPEN_DOCKET_DETAIL_MAX_CHARS)),
      ),
      detailVersion: Schema.optionalKey(PositiveInt),
    }),
  ),
});

export const OPEN_DOCKET_NOTICE_ID_PREFIX = "open-docket:";

export const LastCodeOpenDocketTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(56),
  Schema.makeFilter((value) =>
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ? "An ask title must be one line." : true,
  ),
);
export const LastCodeOpenDocketDetail = TrimmedNonEmptyString.check(
  Schema.isMaxLength(OPEN_DOCKET_DETAIL_MAX_CHARS),
);
export const LastCodeOpenDocketNote = TrimmedNonEmptyString.check(Schema.isMaxLength(1_000));

export const LastCodeOpenDocketAgentState = Schema.Literals(["ready", "waiting"]);
export const LastCodeOpenDocketState = Schema.Literals([
  "draft",
  "ready",
  "waiting",
  "resolved",
  "done",
  "dismissed",
  "dropped",
]);
export type LastCodeOpenDocketState = typeof LastCodeOpenDocketState.Type;

export const LastCodeOpenDocketAction = Schema.Literals(["done", "dismiss", "undo"]);
export type LastCodeOpenDocketAction = typeof LastCodeOpenDocketAction.Type;
export const LastCodeOpenDocketOutcome = Schema.Literals([
  "answered",
  "no-longer-needed",
  "drop-draft",
]);

export const LastCodeOpenDocketChangeKind = Schema.Literals([
  "opened",
  "updated",
  "ready",
  "waiting",
  "resolved",
  "done",
  "dismissed",
  "undone",
  "dropped",
  "request-answered",
]);
export type LastCodeOpenDocketChangeKind = typeof LastCodeOpenDocketChangeKind.Type;

export const LastCodeOpenDocketRequestStatus = Schema.Literals([
  "pending",
  "answered",
  "expired",
  "cancelled",
  "unavailable",
]);
export type LastCodeOpenDocketRequestStatus = typeof LastCodeOpenDocketRequestStatus.Type;

const LinkedRequest = Schema.Struct({
  id: RuntimeRequestId,
  status: LastCodeOpenDocketRequestStatus,
  decision: Schema.NullOr(ProviderApprovalDecision),
});

export const LastCodeOpenDocketRequestLink = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  threadId: ThreadId,
  environmentLabel: Schema.NullOr(Schema.String),
  threadTitle: Schema.NullOr(Schema.String),
  // Null means the first readable pending set has yet to be captured.
  requests: Schema.NullOr(Schema.Array(LinkedRequest)),
});
export type LastCodeOpenDocketRequestLink = typeof LastCodeOpenDocketRequestLink.Type;

export const OPEN_DOCKET_PEER_REQUESTS_ROUTE = "/api/lastcode/peer/ask-requests";
export const OpenDocketPeerRequestsInput = Schema.Struct({
  threadId: ThreadId,
  requestIds: Schema.NullOr(Schema.Array(RuntimeRequestId)),
});
export type OpenDocketPeerRequestsInput = typeof OpenDocketPeerRequestsInput.Type;
export const OpenDocketPeerRequestsResult = Schema.Struct({
  threadTitle: Schema.NullOr(Schema.String),
  requests: Schema.Array(LinkedRequest),
});
export type OpenDocketPeerRequestsResult = typeof OpenDocketPeerRequestsResult.Type;

export const LastCodeOpenDocketSummary = Schema.Struct({
  id: LastCodeOpenDocketAskId,
  version: PositiveInt,
  state: LastCodeOpenDocketState,
  blocking: Schema.Boolean,
  source: Schema.Literals(["agent", "detector"]),
  title: LastCodeOpenDocketTitle,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type LastCodeOpenDocketSummary = typeof LastCodeOpenDocketSummary.Type;

export const LastCodeOpenDocketListedAsk = Schema.Struct({
  ...LastCodeOpenDocketSummary.fields,
  notificationFailed: Schema.Boolean,
  replyPending: Schema.optionalKey(Schema.Boolean),
  requestLink: Schema.optionalKey(LastCodeOpenDocketRequestLink),
  linkReason: Schema.optionalKey(
    Schema.Struct({
      detail: Schema.String,
      unblocks: Schema.NullOr(Schema.String),
    }),
  ),
});
export type LastCodeOpenDocketListedAsk = typeof LastCodeOpenDocketListedAsk.Type;

export const LastCodeOpenDocketListing = Schema.Struct({
  supportsAskReplies: Schema.optionalKey(Schema.Boolean),
  supportsAskQuestions: Schema.optionalKey(Schema.Boolean),
  asks: Schema.Array(LastCodeOpenDocketListedAsk),
  closedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  historyRevision: Schema.String,
  hasUndeliveredNotice: Schema.Boolean,
});
export type LastCodeOpenDocketListing = typeof LastCodeOpenDocketListing.Type;

const ReadyEntry = Schema.Struct({
  threadId: ThreadId,
  readyCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type LastCodeOpenDocketReadyEntry = typeof ReadyEntry.Type;
const ReadyUpdate = Schema.Union([
  Schema.TaggedStruct("snapshot", { entries: Schema.Array(ReadyEntry) }),
  Schema.TaggedStruct("replacement", ReadyEntry.fields),
]);
export type LastCodeOpenDocketReadyUpdate = typeof ReadyUpdate.Type;

const NotificationStatus = Schema.Literals(["owed", "sent", "not-delivered"]);
export type LastCodeOpenDocketNotification = typeof NotificationStatus.Type;

export const LastCodeOpenDocketChange = Schema.Struct({
  version: PositiveInt,
  actor: Schema.Literals(["agent", "owner", "detector", "system"]),
  kind: LastCodeOpenDocketChangeKind,
  previousState: Schema.NullOr(LastCodeOpenDocketState),
  messageId: Schema.NullOr(MessageId),
  note: Schema.NullOr(Schema.String),
  requestAnswers: Schema.optionalKey(Schema.Array(LinkedRequest)),
  createdAt: IsoDateTime,
  notification: Schema.NullOr(NotificationStatus),
});
export type LastCodeOpenDocketChange = typeof LastCodeOpenDocketChange.Type;

const OriginMessage = Schema.Struct({ id: MessageId, text: Schema.String, createdAt: IsoDateTime });
const OriginTrigger = Schema.Struct({
  ...OriginMessage.fields,
  sender: Schema.Literals(["owner", "child-callback", "scheduled-task", "system"]),
  senderTitle: Schema.NullOr(Schema.String),
  isChildThread: Schema.optionalKey(Schema.Boolean),
  attachments: Schema.Array(Schema.Struct({ id: ChatAttachmentId, name: Schema.String })),
  canJumpToMessage: Schema.Boolean,
});
export const LastCodeOpenDocketOrigin = Schema.Struct({
  runId: RunId,
  askVersion: Schema.optionalKey(PositiveInt),
  detail: Schema.String,
  unblocks: Schema.NullOr(Schema.String),
  waitsOn: Schema.optionalKey(Schema.NullOr(Schema.String)),
  trigger: Schema.NullOr(OriginTrigger),
  response: Schema.NullOr(OriginMessage),
  missingTrigger: Schema.Boolean,
  missingResponse: Schema.Boolean,
  changes: Schema.Array(LastCodeOpenDocketChange),
});
export type LastCodeOpenDocketOrigin = typeof LastCodeOpenDocketOrigin.Type;

export const LastCodeOpenDocketThreadInput = Schema.Struct({ threadId: ThreadId });
export const LastCodeOpenDocketOriginInput = Schema.Struct({ askId: LastCodeOpenDocketAskId });
export const LastCodeOpenDocketActInput = Schema.Struct({
  askId: LastCodeOpenDocketAskId,
  action: LastCodeOpenDocketAction,
  expectedVersion: PositiveInt,
});
export type LastCodeOpenDocketActInput = typeof LastCodeOpenDocketActInput.Type;
export const LastCodeOpenDocketActResult = Schema.Struct({
  ask: LastCodeOpenDocketSummary,
  notification: Schema.NullOr(NotificationStatus),
});
export type LastCodeOpenDocketActResult = typeof LastCodeOpenDocketActResult.Type;

export class LastCodeOpenDocketError extends Schema.TaggedError<LastCodeOpenDocketError>()(
  "LastCodeOpenDocketError",
  {
    message: Schema.String,
    current: Schema.optionalKey(LastCodeOpenDocketSummary),
  },
) {}

export const LastCodeOpenDocketAgentInput = Schema.Struct({
  action: Schema.Literals(["open", "update", "resolve"]),
  askId: Schema.optionalKey(LastCodeOpenDocketAskId),
  title: Schema.optionalKey(LastCodeOpenDocketTitle).annotate({
    description: "One line, at most 56 bytes.",
  }),
  detail: Schema.optionalKey(LastCodeOpenDocketDetail).annotate({
    description: "Required to open: what the owner needs to know to act.",
  }),
  unblocks: Schema.optionalKey(Schema.NullOr(LastCodeOpenDocketNote)).annotate({
    description: "What the owner's answer lets you do next, shown with the ask.",
  }),
  waitsOn: Schema.optionalKey(Schema.NullOr(LastCodeOpenDocketNote)),
  state: Schema.optionalKey(LastCodeOpenDocketAgentState).annotate({
    description:
      "ready: the owner can act now. waiting: something must happen first; say what in waitsOn.",
  }),
  blocking: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "True if your work stops until the owner acts. Done or a confirmed linked answer messages you.",
  }),
  asStated: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(isNonBlank, Schema.isMaxLength(1_000))),
  ).annotate({
    description:
      "Your report's sentence for this ask, verbatim, so T3 Code does not draft a duplicate from it.",
  }),
  note: Schema.optionalKey(LastCodeOpenDocketNote).annotate({
    description: "Why the ask changed, shown in its history.",
  }),
  outcome: Schema.optionalKey(LastCodeOpenDocketOutcome),
  requestThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)).annotate({
    description: "Thread with the pending approval. Use null to unlink on update.",
  }),
  requestEnvironmentId: Schema.optionalKey(EnvironmentId).annotate({
    description: "Environment of requestThreadId, when it is not this environment.",
  }),
  requestId: Schema.optionalKey(RuntimeRequestId).annotate({
    description:
      "One pending request to link. Omit it to link every approval pending in requestThreadId the first time that thread can be read.",
  }),
});
export type LastCodeOpenDocketAgentInput = typeof LastCodeOpenDocketAgentInput.Type;

export const LastCodeOpenDocketAgentResult = Schema.Struct({
  asks: Schema.Array(
    Schema.Struct({
      id: LastCodeOpenDocketAskId,
      state: LastCodeOpenDocketState,
      title: LastCodeOpenDocketTitle,
    }),
  ),
});
export type LastCodeOpenDocketAgentResult = typeof LastCodeOpenDocketAgentResult.Type;

export const OPEN_DOCKET_RPC_METHODS = {
  subscribe: "openDocket.subscribe",
  subscribeReady: "openDocket.subscribeReady",
  history: "openDocket.history",
  origin: "openDocket.origin",
  act: "openDocket.act",
} as const;

const OpenDocketRpcError = Schema.Union([LastCodeOpenDocketError, EnvironmentAuthorizationError]);

export const OPEN_DOCKET_RPCS = [
  Rpc.make(OPEN_DOCKET_RPC_METHODS.subscribe, {
    payload: LastCodeOpenDocketThreadInput,
    success: LastCodeOpenDocketListing,
    error: OpenDocketRpcError,
    stream: true,
  }),
  Rpc.make(OPEN_DOCKET_RPC_METHODS.subscribeReady, {
    payload: Schema.Struct({}),
    success: ReadyUpdate,
    error: OpenDocketRpcError,
    stream: true,
  }),
  Rpc.make(OPEN_DOCKET_RPC_METHODS.history, {
    payload: LastCodeOpenDocketThreadInput,
    success: Schema.Array(LastCodeOpenDocketListedAsk),
    error: OpenDocketRpcError,
  }),
  Rpc.make(OPEN_DOCKET_RPC_METHODS.origin, {
    payload: LastCodeOpenDocketOriginInput,
    success: LastCodeOpenDocketOrigin,
    error: OpenDocketRpcError,
  }),
  Rpc.make(OPEN_DOCKET_RPC_METHODS.act, {
    payload: LastCodeOpenDocketActInput,
    success: LastCodeOpenDocketActResult,
    error: OpenDocketRpcError,
  }),
] as const;

export const OPEN_DOCKET_RPC_READ_SCOPES = {
  [OPEN_DOCKET_RPC_METHODS.subscribe]: AuthOrchestrationReadScope,
  [OPEN_DOCKET_RPC_METHODS.subscribeReady]: AuthOrchestrationReadScope,
  [OPEN_DOCKET_RPC_METHODS.history]: AuthOrchestrationReadScope,
  [OPEN_DOCKET_RPC_METHODS.origin]: AuthOrchestrationReadScope,
} as const;

export const OPEN_DOCKET_RPC_WRITE_SCOPES = {
  [OPEN_DOCKET_RPC_METHODS.act]: AuthOrchestrationOperateScope,
} as const;

export const OPEN_DOCKET_RPC_AGGREGATES = {
  [OPEN_DOCKET_RPC_METHODS.subscribe]: "orchestration",
  [OPEN_DOCKET_RPC_METHODS.subscribeReady]: "orchestration",
  [OPEN_DOCKET_RPC_METHODS.history]: "orchestration",
  [OPEN_DOCKET_RPC_METHODS.origin]: "orchestration",
  [OPEN_DOCKET_RPC_METHODS.act]: "orchestration",
} as const;
