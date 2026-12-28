import { makeAssistantStreamingFilter } from "./assistantStreaming.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  type EventId,
  type NodeId,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { readMessageMediaSizes, readViewedImageSize } from "../assets/MessageMediaSizes.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import { ThreadViewers } from "./ThreadViewers.ts";
import { makeTurnUsageCheckpoints } from "./turnUsageCheckpoints.ts";
import { shouldPrepareBackgroundCompaction } from "./BackgroundCompaction.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { PROVIDER_STOP_REASON_SIGNAL } from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import {
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadRecoveryService from "./ThreadRecoveryService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import { userFacingDatabaseErrorMessage } from "./UserFacingErrors.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProviderUsageChecks } from "../usage/ProviderUsageChecks.ts";

export interface ProviderEventRoutingState {
  readonly ownedThreadIds: ReadonlySet<ThreadId>;
  // After root settlement, new children belong to the live run unless their coordinator still holds this run open.
  readonly rootTurnEnded: boolean;
  readonly workflowMemberParents: ReadonlyMap<ThreadId, ThreadId>;
  readonly ownedProviderThreadIds: ReadonlySet<ProviderThreadId>;
  readonly ownedProviderTurns: ReadonlyMap<ProviderTurnId, ProviderThreadId>;
  readonly inheritedBackgroundTurnItems: ReadonlyMap<TurnItemId, InheritedBackgroundTurnItemRoute>;
  readonly rootProviderTurnId: ProviderTurnId | null;
}

export interface ProviderEventRouteIdentity {
  readonly threadId: ThreadId;
  readonly runId: OrchestrationV2Run["id"];
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
}

export interface InheritedBackgroundTurnItemRoute {
  readonly id: TurnItemId;
  readonly runId: OrchestrationV2Run["id"];
  readonly nodeId: NodeId | null;
}

type ProviderTerminalEvent = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "turn.terminal" }
>;

function isTerminalProviderTurnStatus(status: OrchestrationV2ProviderTurn["status"]): boolean {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function isSettledSubagentStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

/** A provider-native subagent's turns arrive on its parent's run, but the parent agent started them. */
const NATIVE_SUBAGENT_TURN_ORIGIN: ProviderUsageAnalytics.ProviderTurnOrigin = {
  createdBy: "agent",
  creationSource: "provider",
  scheduled: false,
  subagent: true,
};

const backgroundCapableTurnItemTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

function isSettledTurnItemStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

function isSettledRunEligibleForInheritedBackground(status: OrchestrationV2Run["status"]): boolean {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

/** Use durable provider-thread lineage; sessions can host multiple threads. */
export function selectInheritedBackgroundTurnItems(input: {
  readonly threadId: ThreadId;
  readonly currentProviderThreadId: ProviderThreadId;
  readonly currentRunOrdinal: number;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): ReadonlyArray<InheritedBackgroundTurnItemRoute> {
  const settledPriorRunIds = new Set(
    input.runs
      .filter(
        (run) =>
          run.threadId === input.threadId &&
          run.ordinal < input.currentRunOrdinal &&
          isSettledRunEligibleForInheritedBackground(run.status),
      )
      .map((run) => run.id),
  );
  return input.turnItems.flatMap((turnItem) =>
    turnItem.threadId === input.threadId &&
    turnItem.providerThreadId === input.currentProviderThreadId &&
    turnItem.runId !== null &&
    settledPriorRunIds.has(turnItem.runId) &&
    backgroundCapableTurnItemTypes.has(turnItem.type) &&
    !isSettledTurnItemStatus(turnItem.status)
      ? [{ id: turnItem.id, runId: turnItem.runId, nodeId: turnItem.nodeId }]
      : [],
  );
}

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;

// Tool calls that only a live provider process can end.
const processBoundToolCallTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
]);

type WorktreeHandoffTool = {
  readonly item: OrchestrationV2TurnItem;
  readonly node: OrchestrationV2ExecutionNode | undefined;
};

type OpenRunOwnedSubagentProjection = {
  readonly subagents: ReadonlyMap<NodeId, OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyMap<NodeId, SubagentTurnItem>;
  readonly childTurnItems: ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>;
  readonly nodes: ReadonlyMap<NodeId, OrchestrationV2ExecutionNode>;
  readonly linkedChildThreadIds: ReadonlySet<ThreadId>;
};

export type UnsettledWork = {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
};

type RunOwnedSubagentTerminalStatus = Extract<
  OrchestrationV2Subagent["status"],
  "interrupted" | "failed" | "cancelled"
>;

function isOpenExecutionNodeStatus(status: OrchestrationV2ExecutionNode["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isRunOwnedSubagentTerminalStatus(
  status: ProviderTerminalEvent["status"],
): status is RunOwnedSubagentTerminalStatus {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

function streamedThreadId(event: ProviderAdapter.ProviderAdapterEvent): ThreadId | null {
  if (event.type === "message.updated") return event.message.threadId;
  if (event.type === "turn_item.updated") return event.turnItem.threadId;
  return null;
}

function childTurnsContinue(terminal: ProviderTerminalEvent): boolean {
  return (
    (terminal.status === "failed" || terminal.status === "interrupted") &&
    terminal.childTurnsContinue === true
  );
}

function emptyOpenRunOwnedSubagentProjection(): OpenRunOwnedSubagentProjection {
  return {
    subagents: new Map(),
    turnItems: new Map(),
    childTurnItems: new Map(),
    nodes: new Map(),
    linkedChildThreadIds: new Set(),
  };
}

function withLinkedChildThreadId(
  current: OpenRunOwnedSubagentProjection,
  childThreadId: ThreadId | null,
): OpenRunOwnedSubagentProjection {
  if (childThreadId === null || current.linkedChildThreadIds.has(childThreadId)) {
    return current;
  }
  const linkedChildThreadIds = new Set(current.linkedChildThreadIds);
  linkedChildThreadIds.add(childThreadId);
  return { ...current, linkedChildThreadIds };
}

export const cascadeTerminalizeRunOwnedSubagents = Effect.fn(
  "RunExecutionService.cascadeTerminalizeRunOwnedSubagents",
)(function* (input: {
  readonly run: OrchestrationV2Run;
  readonly open: OpenRunOwnedSubagentProjection;
  readonly status: RunOwnedSubagentTerminalStatus;
  readonly completedAt: DateTime.Utc;
  readonly allocateEventId: () => Effect.Effect<EventId, IdAllocator.IdAllocatorV2AllocationError>;
}): Effect.fn.Return<
  ReadonlyArray<OrchestrationV2DomainEvent>,
  IdAllocator.IdAllocatorV2AllocationError
> {
  const events: Array<OrchestrationV2DomainEvent> = [];
  // Prefer lifetime linkage over currently-open rows: subagent/turn-item
  // snapshots may terminalize before the linked child-thread node settles.
  const childThreadIds = new Set(input.open.linkedChildThreadIds);
  for (const item of [...input.open.subagents.values(), ...input.open.turnItems.values()]) {
    if (item.childThreadId !== null) {
      childThreadIds.add(item.childThreadId);
    }
  }
  const keys = new Set<NodeId>([
    ...input.open.subagents.keys(),
    ...input.open.turnItems.keys(),
    ...input.open.nodes.keys(),
  ]);
  for (const key of keys) {
    const subagent = input.open.subagents.get(key);
    if (subagent !== undefined && !isSettledSubagentStatus(subagent.status)) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        threadId: subagent.threadId,
        runId: input.run.id,
        nodeId: subagent.id,
        driver: subagent.driver,
        providerInstanceId: subagent.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...subagent,
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    const node = input.open.nodes.get(key);
    if (
      node !== undefined &&
      ((node.threadId === input.run.threadId && node.runId === input.run.id) ||
        childThreadIds.has(node.threadId)) &&
      isOpenExecutionNodeStatus(node.status)
    ) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "node.updated",
        threadId: node.threadId,
        runId: node.runId ?? input.run.id,
        nodeId: node.id,
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...node,
          status: input.status,
          completedAt: input.completedAt,
        },
      });
    }
    const turnItem = input.open.turnItems.get(key);
    if (
      turnItem !== undefined &&
      turnItem.runId === input.run.id &&
      !isSettledTurnItemStatus(turnItem.status)
    ) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: turnItem.threadId,
        runId: input.run.id,
        ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...turnItem,
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
  }
  for (const turnItem of input.open.childTurnItems.values()) {
    if (!childThreadIds.has(turnItem.threadId) || isSettledTurnItemStatus(turnItem.status)) {
      continue;
    }
    events.push({
      id: yield* input.allocateEventId(),
      type: "turn-item.updated",
      threadId: turnItem.threadId,
      runId: turnItem.runId ?? input.run.id,
      ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
      providerInstanceId: input.run.providerInstanceId,
      occurredAt: input.completedAt,
      payload: {
        ...turnItem,
        ...("streaming" in turnItem ? { streaming: false } : {}),
        status: input.status,
        completedAt: input.completedAt,
        updatedAt: input.completedAt,
      },
    });
  }
  return events;
});

const interruptLostToolCalls = Effect.fn("RunExecutionService.interruptLostToolCalls")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly toolCalls: Iterable<OrchestrationV2TurnItem>;
    readonly completedAt: DateTime.Utc;
    readonly allocateEventId: () => Effect.Effect<
      EventId,
      IdAllocator.IdAllocatorV2AllocationError
    >;
  }) {
    const events: Array<OrchestrationV2DomainEvent> = [];
    for (const toolCall of input.toolCalls) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: toolCall.threadId,
        runId: toolCall.runId ?? input.run.id,
        ...(toolCall.nodeId === null ? {} : { nodeId: toolCall.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...toolCall,
          status: "interrupted",
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    return events;
  },
);

function finalProviderThreadStatus(
  disposition: ProviderTerminalEvent["threadDisposition"],
): OrchestrationV2ProviderThread["status"] {
  return disposition === "broken" ? "error" : "idle";
}

export function makeProviderEventRoutingState(input: {
  readonly identity: ProviderEventRouteIdentity;
  readonly inheritedBackgroundTurnItems?: ReadonlyArray<InheritedBackgroundTurnItemRoute>;
  readonly providerTurnId: ProviderTurnId | null;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
}): ProviderEventRoutingState {
  return {
    ownedThreadIds: new Set([input.identity.threadId, ...(input.relatedThreadIds ?? [])]),
    rootTurnEnded: false,
    workflowMemberParents: new Map(),
    ownedProviderThreadIds: new Set([
      input.identity.providerThreadId,
      ...(input.relatedProviderThreadIds ?? []),
    ]),
    ownedProviderTurns:
      input.providerTurnId === null
        ? new Map()
        : new Map([[input.providerTurnId, input.identity.providerThreadId]]),
    inheritedBackgroundTurnItems: new Map(
      (input.inheritedBackgroundTurnItems ?? []).map((item) => [item.id, item]),
    ),
    rootProviderTurnId: input.providerTurnId,
  };
}

// The pump can run ahead of ingestion. Keep every possible child from the point it is
// announced, even across handoffs. The ordered router still checks ownership at consumption.
export function makeProviderSnapshotFilter(
  identity: ProviderEventRouteIdentity,
  relatedThreadIds: ReadonlyArray<ThreadId> = [],
  initialTurnId: ProviderTurnId | null = null,
) {
  const threads = new Set([identity.threadId, ...relatedThreadIds]);
  let rootTurnId = initialTurnId;
  let ended = false;
  const possibleOwner = (item: {
    readonly threadId: ThreadId;
    readonly runId: OrchestrationV2Run["id"] | null;
  }) => item.runId === identity.runId || threads.has(item.threadId);
  return (event: ProviderAdapter.ProviderAdapterEvent) => {
    // Once the root ends, even a rejected event can wake a pending background-work check.
    if (ended) return true;
    switch (event.type) {
      case "app_thread.created": {
        const parent = event.appThread.lineage.parentThreadId;
        if (parent !== null && threads.has(parent)) threads.add(event.appThread.id);
        break;
      }
      case "subagent.updated":
        if (event.subagent.runId === identity.runId && event.subagent.childThreadId !== null)
          threads.add(event.subagent.childThreadId);
        break;
      case "provider_turn.updated":
        if (event.providerTurn.runAttemptId === identity.attemptId)
          rootTurnId = event.providerTurn.id;
        break;
      case "turn.terminal":
        if (event.providerTurnId === rootTurnId) ended = true;
        break;
      case "message.updated":
        return possibleOwner(event.message);
      case "turn_item.updated":
        return possibleOwner(event.turnItem);
      case "node.updated":
        return possibleOwner(event.node);
      case "plan.updated":
        return possibleOwner(event.plan);
    }
    return true;
  };
}

export function routeProviderEvent(
  event: ProviderAdapter.ProviderAdapterEvent,
  input: ProviderEventRouteIdentity,
  state: ProviderEventRoutingState,
): readonly [boolean, ProviderEventRoutingState] {
  const ownsThread = (threadId: ThreadId): boolean => state.ownedThreadIds.has(threadId);
  const ownsChildThread = (threadId: ThreadId): boolean =>
    threadId !== input.threadId && ownsThread(threadId);
  const ownsRun = (runId: string | null): boolean => runId === input.runId;
  // ACP plan ids are session-scoped, so a turn can update a plan an earlier turn of this
  // thread reported. Only an active root turn adopts those rows, never a lingering run.
  const adoptsEarlierPlan = (threadId: ThreadId): boolean =>
    threadId === input.threadId && !state.rootTurnEnded;
  const addProviderThread = (providerThreadId: ProviderThreadId): ProviderEventRoutingState => ({
    ...state,
    ownedProviderThreadIds: new Set([...state.ownedProviderThreadIds, providerThreadId]),
  });
  const addProviderTurn = (
    providerTurnId: ProviderTurnId,
    providerThreadId: ProviderThreadId,
    root: boolean,
  ): ProviderEventRoutingState => ({
    ...state,
    ownedProviderTurns: new Map(state.ownedProviderTurns).set(providerTurnId, providerThreadId),
    rootProviderTurnId: root ? providerTurnId : state.rootProviderTurnId,
  });

  switch (event.type) {
    case "events.barrier":
      return [true, state];
    case "provider_session.updated":
      return [false, state];
    case "app_thread.created": {
      if (event.appThread.id === input.threadId) {
        return [true, state];
      }
      const isOwnedSubagent =
        event.appThread.lineage.relationshipToParent === "subagent" &&
        event.appThread.lineage.parentThreadId !== null &&
        ownsThread(event.appThread.lineage.parentThreadId) &&
        (!state.rootTurnEnded ||
          event.runId === input.runId ||
          state.workflowMemberParents.get(event.appThread.id) ===
            event.appThread.lineage.parentThreadId);
      if (!isOwnedSubagent) {
        return [false, state];
      }
      return [
        true,
        {
          ...state,
          ownedThreadIds: new Set([...state.ownedThreadIds, event.appThread.id]),
        },
      ];
    }
    case "thread_model_selection.updated":
      return [event.threadId === input.threadId, state];
    case "provider_thread.updated": {
      const belongs =
        state.ownedProviderThreadIds.has(event.providerThread.id) ||
        (event.providerThread.appThreadId !== null && ownsThread(event.providerThread.appThreadId));
      return belongs ? [true, addProviderThread(event.providerThread.id)] : [false, state];
    }
    case "provider_turn.updated": {
      const isRoot = event.providerTurn.runAttemptId === input.attemptId;
      const belongs =
        isRoot ||
        (event.providerTurn.providerThreadId !== input.providerThreadId &&
          state.ownedProviderThreadIds.has(event.providerTurn.providerThreadId)) ||
        state.ownedProviderTurns.has(event.providerTurn.id) ||
        (event.threadId !== undefined && ownsChildThread(event.threadId));
      return belongs
        ? [
            true,
            addProviderTurn(event.providerTurn.id, event.providerTurn.providerThreadId, isRoot),
          ]
        : [false, state];
    }
    case "node.updated": {
      const belongs =
        ownsRun(event.node.runId) ||
        ownsChildThread(event.node.threadId) ||
        ((event.node.kind === "todo_list" || event.node.kind === "plan") &&
          adoptsEarlierPlan(event.node.threadId)) ||
        // Adapters send an item's node before the item, whose settlement ends this route.
        (event.node.threadId === input.threadId &&
          state.inheritedBackgroundTurnItems
            .values()
            .some((item) => item.nodeId === event.node.id && item.runId === event.node.runId));
      if (!belongs || event.node.providerThreadId === null) {
        return [belongs, state];
      }
      return [true, addProviderThread(event.node.providerThreadId)];
    }
    case "subagent.updated": {
      const moved = event.subagent;
      if (
        moved.origin === "provider_native" &&
        moved.threadId === input.threadId &&
        moved.runId !== null &&
        !ownsRun(moved.runId) &&
        moved.childThreadId !== null &&
        ownsChildThread(moved.childThreadId)
      ) {
        const ownedThreadIds = new Set(state.ownedThreadIds);
        ownedThreadIds.delete(moved.childThreadId);
        const ownedProviderThreadIds = new Set(state.ownedProviderThreadIds);
        if (moved.providerThreadId !== null) ownedProviderThreadIds.delete(moved.providerThreadId);
        const ownedProviderTurns = new Map(state.ownedProviderTurns);
        for (const [turnId, threadId] of ownedProviderTurns) {
          if (threadId === moved.providerThreadId) ownedProviderTurns.delete(turnId);
        }
        return [false, { ...state, ownedThreadIds, ownedProviderThreadIds, ownedProviderTurns }];
      }
      const belongs = ownsRun(event.subagent.runId) || ownsChildThread(event.subagent.threadId);
      const coordinator = event.subagent;
      // Resumes reattribute child threads to the live run, which may not have observed their creation.
      const adopted =
        ownsRun(coordinator.runId) &&
        !state.rootTurnEnded &&
        isOrchestrationV2WorkActive(coordinator.status) &&
        coordinator.origin === "provider_native" &&
        coordinator.childThreadId !== null &&
        !ownsThread(coordinator.childThreadId)
          ? {
              ...state,
              ownedThreadIds: new Set([...state.ownedThreadIds, coordinator.childThreadId]),
            }
          : state;
      if (
        !ownsRun(coordinator.runId) ||
        coordinator.workflow === undefined ||
        coordinator.childThreadId === null
      ) {
        return [belongs, adopted];
      }
      const workflowMemberParents = new Map(state.workflowMemberParents);
      for (const member of coordinator.workflow.agents) {
        if (member.childThreadId !== undefined) {
          workflowMemberParents.set(member.childThreadId, coordinator.childThreadId);
        }
      }
      return [true, { ...adopted, workflowMemberParents }];
    }
    case "message.updated":
      return [ownsRun(event.message.runId) || ownsChildThread(event.message.threadId), state];
    case "steer.updated":
      return [ownsRun(event.runId), state];
    case "turn_item.updated": {
      if (
        ownsRun(event.turnItem.runId) ||
        ownsChildThread(event.turnItem.threadId) ||
        ((event.turnItem.type === "todo_list" || event.turnItem.type === "proposed_plan") &&
          adoptsEarlierPlan(event.turnItem.threadId))
      ) {
        return [true, state];
      }
      const inheritedRunId = state.inheritedBackgroundTurnItems.get(event.turnItem.id)?.runId;
      const isInheritedBackgroundItem =
        event.turnItem.threadId === input.threadId &&
        event.turnItem.runId !== null &&
        event.turnItem.runId === inheritedRunId &&
        backgroundCapableTurnItemTypes.has(event.turnItem.type);
      if (!isInheritedBackgroundItem) {
        return [false, state];
      }
      if (!isSettledTurnItemStatus(event.turnItem.status)) {
        return [true, state];
      }
      const inheritedBackgroundTurnItems = new Map(state.inheritedBackgroundTurnItems);
      inheritedBackgroundTurnItems.delete(event.turnItem.id);
      return [true, { ...state, inheritedBackgroundTurnItems }];
    }
    case "plan.updated":
      return [
        ownsRun(event.plan.runId) ||
          ownsChildThread(event.plan.threadId) ||
          adoptsEarlierPlan(event.plan.threadId),
        state,
      ];
    case "runtime_request.updated":
      return [
        (event.threadId !== undefined && ownsChildThread(event.threadId)) ||
          (event.runtimeRequest.providerTurnId !== null &&
            state.ownedProviderTurns.has(event.runtimeRequest.providerTurnId)),
        state,
      ];
    case "background_work.updated":
      return [state.ownedProviderTurns.has(event.providerTurnId), state];
    case "background_work.lost":
    case "command_output.delta":
    case "prompt_suggestion.updated":
      // The session manager handles these itself; runs never see them.
      return [false, state];
    case "turn.terminal":
      return event.providerTurnId === state.rootProviderTurnId
        ? [true, { ...state, rootTurnEnded: true }]
        : [false, state];
  }
}

export class RunExecutionStartError extends Schema.TaggedError<RunExecutionStartError>()(
  "RunExecutionStartError",
  {
    commandId: CommandId,
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to start orchestration V2 run execution ${this.runId}.`;
  }
}

const isProviderEventStreamError = Schema.is(ProviderAdapter.ProviderAdapterEventStreamError);

export class RunExecutionIngestError extends Schema.TaggedError<RunExecutionIngestError>()(
  "RunExecutionIngestError",
  {
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while ingesting orchestration V2 run execution ${this.runId}.`;
  }
}

const isRunExecutionIngestError = Schema.is(RunExecutionIngestError);

function hasUniqueViolation(cause: Cause.Cause<unknown>): boolean {
  const seen = new Set<unknown>();
  let value: unknown = Cause.squash(cause);
  while (Predicate.isObject(value) && !seen.has(value)) {
    seen.add(value);
    if (SqlError.isSqlError(value) && value.reason._tag === "UniqueViolation") return true;
    value = value.cause;
  }
  return false;
}

// SQLite's primary codes for BUSY, LOCKED, NOMEM, READONLY, IOERR, FULL and CANTOPEN: the storage
// refused the write, not the row, so the same write can succeed later.
const STORAGE_UNAVAILABLE_CODES: ReadonlySet<number> = new Set([5, 6, 7, 8, 10, 13, 14]);

function isStorageUnavailable(cause: Cause.Cause<unknown>): boolean {
  const seen = new Set<unknown>();
  let value: unknown = Cause.squash(cause);
  while (Predicate.isObject(value) && !seen.has(value)) {
    seen.add(value);
    // Extended result codes keep the primary code in their low byte.
    if (typeof value.errcode === "number" && STORAGE_UNAVAILABLE_CODES.has(value.errcode & 0xff))
      return true;
    value = value.cause;
  }
  return false;
}

export const RunExecutionServiceV2Error = Schema.Union([
  RunExecutionStartError,
  RunExecutionIngestError,
]);
export type RunExecutionServiceV2Error = typeof RunExecutionServiceV2Error.Type;

export interface RunExecutionServiceV2StartRootRunInput {
  readonly commandId: CommandId;
  readonly appThread: OrchestrationV2AppThread;
  readonly providerSessionId: ProviderSessionId;
  readonly session: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly checkpointScope: OrchestrationV2CheckpointScope;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly attemptId: RunAttemptId;
  /** Waits for a baseline started with `forkBaseline`; without it the run captures one itself. */
  readonly baseline?: Effect.Effect<void>;
  readonly providerTurnOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly resume?: boolean;
  readonly loadInheritedBackgroundTurnItems?: () => Effect.Effect<
    ReadonlyArray<InheritedBackgroundTurnItemRoute>,
    unknown
  >;
  /** Work can end between the snapshot in `providerThread` and the turn's start. */
  readonly loadPendingBackgroundTasks?: () => Effect.Effect<
    OrchestrationV2ProviderThread["pendingBackgroundTasks"]
  >;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly readLatestProviderTurnOrdinal?: ProviderAdapter.ProviderAdapterTurnInput["readLatestProviderTurnOrdinal"];
  readonly shouldStartProviderTurn?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
  readonly hasWorkspaceMoved?: () => Effect.Effect<boolean, never>;
  readonly loadWorktreeHandoffTool?: (
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<WorktreeHandoffTool | undefined>;
  /** Restores inline context handoffs if the provider drops this turn's prompt before persisting it. */
  readonly loadDroppedInlineHandoffs?: () => Effect.Effect<
    ReadonlyArray<OrchestrationV2ContextHandoff>,
    never
  >;
  /** Records actual native acceptance rather than merely scheduling a start. */
  readonly onMessageDelivery?: (delivered: boolean) => Effect.Effect<void>;
  /**
   * Stored rows of a thread's unsettled work. Work a dead runtime left is ended from these, since
   * Stop may have settled it after the snapshots this run holds.
   */
  readonly loadUnsettledWork?: (
    threadId: ThreadId,
    nodeIds: ReadonlyArray<NodeId>,
  ) => Effect.Effect<UnsettledWork, ProjectionStoreV2Error>;
  /**
   * Runs the turn in a fresh native session when its start found the native session gone,
   * returning that session's thread, or undefined to let the start fail.
   */
  readonly recoverLostNativeSession?: (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    error: ProviderAdapter.ProviderAdapterError,
  ) => Effect.Effect<
    OrchestrationV2ProviderThread | undefined,
    ProviderAdapter.ProviderAdapterError
  >;
  readonly message: ProviderAdapter.ProviderAdapterTurnMessage;
  /** Joins the write that stores the provider's turn, which then waits until the prompt is taken. */
  readonly onPromptAccepted?: Effect.Effect<
    void,
    EventSink.EventSinkV2Error | IdAllocator.IdAllocatorV2Error | ProjectionStoreV2Error
  >;
  readonly appOwnedTaskPrompt?: ProviderAdapter.ProviderAdapterTurnInput["appOwnedTaskPrompt"];
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
}

type RunBaselineInput = Pick<
  RunExecutionServiceV2StartRootRunInput,
  "appThread" | "run" | "checkpointScope"
> & { readonly sourceOrdinalWithinScope?: number | undefined };

export interface RunExecutionServiceV2Shape {
  readonly startRootRun: (
    input: RunExecutionServiceV2StartRootRunInput,
  ) => Effect.Effect<void, RunExecutionServiceV2Error>;
  /**
   * Starts the run's baseline capture on a child fiber so it overlaps provider session startup.
   * Pass the returned effect to `startRootRun`, which awaits it before prompting the provider.
   */
  readonly forkBaseline: (input: RunBaselineInput) => Effect.Effect<Effect.Effect<void>>;
}

export class RunExecutionServiceV2 extends Context.Service<
  RunExecutionServiceV2,
  RunExecutionServiceV2Shape
>()("t3/orchestration-v2/RunExecutionService/RunExecutionServiceV2") {}

export const layer: Layer.Layer<
  RunExecutionServiceV2,
  never,
  | DelegateLaunches.DelegateLaunches
  | CheckpointService.CheckpointServiceV2
  | ThreadViewers
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProjectionStore.ProjectionStoreV2
  | ServerSettings.ServerSettingsService
  | McpAppModelContext.McpAppModelContext
  | PreviewAgentActivity.PreviewAgentActivity
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
> = Layer.effect(
  RunExecutionServiceV2,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const checkpointService = yield* CheckpointService.CheckpointServiceV2;
    const viewers = yield* ThreadViewers;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const backgroundCompactionEnabled = serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.backgroundCompactionEnabled),
      Effect.orElseSucceed(() => true),
    );
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;
    const previewAgentActivity = yield* PreviewAgentActivity.PreviewAgentActivity;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const finalizationObserver = yield* RunFinalizationService.RunFinalizationObserver;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const recovery = yield* Effect.serviceOption(ThreadRecoveryService.ThreadRecoveryService);
    const usageChecks = yield* Effect.serviceOption(ProviderUsageChecks);

    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    // A stalled read (an unresponsive mount) must not hold the run's event stream.
    const readWithinDeadline = <A, E>(
      read: Effect.Effect<
        A,
        E,
        Path.Path | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >,
    ) =>
      read.pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        // Detached: a stuck file open finishes uninterruptibly, so the deadline waits on the join.
        Effect.forkDetach,
        Effect.flatMap((read) =>
          Fiber.join(read).pipe(
            Effect.timeoutOption("2 seconds"),
            Effect.tap((sizes) =>
              Option.isNone(sizes) ? Effect.forkDetach(Fiber.interrupt(read)) : Effect.void,
            ),
          ),
        ),
        Effect.map(Option.getOrUndefined),
      );
    const readMediaSizes = (markdown: string, workspaceRoot: string) =>
      readWithinDeadline(readMessageMediaSizes(markdown, workspaceRoot));

    const writeFinalRunEvents = Effect.fn("RunExecutionService.writeFinalRunEvents")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly checkpointScope: OrchestrationV2CheckpointScope;
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
        readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
        readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
        readonly openRunOwnedSubagents?: OpenRunOwnedSubagentProjection;
        readonly openRunOwnedSubagentsTerminal?: ProviderTerminalEvent;
        // Root turn snapshot written with the run when T3 ends the run itself.
        readonly abandonedProviderTurn?: OrchestrationV2ProviderTurn;
        // Stored root tool calls still open when the provider runtime was lost; nothing else ends them.
        readonly lostToolCalls?: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly handoffTool?: WorktreeHandoffTool;
        readonly restoredHandoffs?: ReadonlyArray<OrchestrationV2ContextHandoff>;
        readonly terminal: ProviderTerminalEvent;
        readonly completedAt?: DateTime.Utc;
        readonly recoveryReceipt?: ReadonlyArray<OrchestrationV2DomainEvent>;
        readonly backgroundSettlement?: ReadonlyArray<OrchestrationV2DomainEvent>;
        readonly backgroundProviderSessionId?: ProviderSessionId;
        readonly clearPendingBackgroundTasks?: boolean;
        readonly failureItemPersisted: boolean;
        readonly refreshAfterTurn: Effect.Effect<void>;
        readonly writeIfRunCurrent?: {
          readonly activeAttemptId: RunAttemptId;
          readonly expectedStatus: OrchestrationV2Run["status"];
          readonly unlessInterruptRequested?: boolean;
        };
      }) {
        const completedAt = input.completedAt ?? (yield* DateTime.now);
        const finalizedAttempt: OrchestrationV2RunAttempt = {
          ...input.attempt,
          status: input.terminal.status,
          completedAt,
        };
        const allocateEventId = () => idAllocator.allocate.event({ threadId: input.run.threadId });
        const buildRestoredHandoffEvents = () =>
          input.terminal.promptDropped === true &&
          input.restoredHandoffs !== undefined &&
          input.restoredHandoffs.length > 0
            ? Effect.forEach(input.restoredHandoffs, (handoff) =>
                Effect.map(allocateEventId(), (id) => ({
                  id,
                  type: "context-handoff.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: completedAt,
                  payload: { ...handoff, updatedAt: completedAt },
                })),
              )
            : Effect.succeed([]);
        const shouldFinalizeRun =
          input.shouldFinalizeRun === undefined ? true : yield* input.shouldFinalizeRun();
        if (!shouldFinalizeRun) {
          const restoredHandoffEvents = yield* buildRestoredHandoffEvents();
          const unpairedInterruptEvents =
            input.terminal.status === "interrupted" &&
            (input.hasUnpairedRunInterruptRequest === undefined
              ? false
              : yield* input.hasUnpairedRunInterruptRequest())
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      reason:
                        input.loadRunInterruptReason === undefined
                          ? undefined
                          : yield* input.loadRunInterruptReason(),
                      completedAt,
                    }),
                  },
                ]
              : [];
          const earlyEvents = [...unpairedInterruptEvents, ...restoredHandoffEvents];
          if (earlyEvents.length > 0) {
            yield* eventSink.writeWithEffects({
              effects: [],
              events: earlyEvents,
            });
            yield* input.refreshAfterTurn;
          }
          return false;
        }
        // A provider can announce a running turn and then reject the prompt.
        if (input.terminal.promptDropped && input.run.restartContinuationOfRunId !== undefined) {
          yield* Effect.logWarning("orchestration-v2.restart-continuation.prompt-dropped", {
            threadId: input.run.threadId,
            sourceRunId: input.run.restartContinuationOfRunId,
            runId: input.run.id,
          });
        }
        const reason =
          input.terminal.status === "interrupted"
            ? ((input.loadRunInterruptReason === undefined
                ? undefined
                : yield* input.loadRunInterruptReason()) ?? input.terminal.reason)
            : undefined;
        const open = input.openRunOwnedSubagents ?? emptyOpenRunOwnedSubagentProjection();
        const hasOpenSubagentProjection =
          open.subagents.size > 0 ||
          open.turnItems.size > 0 ||
          open.childTurnItems.size > 0 ||
          open.nodes.size > 0;
        const subagentTerminal = input.openRunOwnedSubagentsTerminal ?? input.terminal;
        const cascadedSubagentEvents =
          input.backgroundSettlement === undefined &&
          isRunOwnedSubagentTerminalStatus(subagentTerminal.status) &&
          !childTurnsContinue(subagentTerminal) &&
          hasOpenSubagentProjection
            ? yield* cascadeTerminalizeRunOwnedSubagents({
                run: input.run,
                open,
                status: subagentTerminal.status,
                completedAt,
                allocateEventId,
              })
            : [];
        // The run settles now; turn-end checkpoint capture follows on this thread's effect lane.
        const persistedStatus = input.terminal.status;
        // Use the committed ownership when Actions, watches, or delegated deliveries change during the turn.
        const {
          delegatedCompletion: _delegatedCompletion,
          actionObligations: _actionObligations,
          pullRequestWatchObligations: _watchObligations,
          pullRequestWatchContinuation: _watchContinuation,
          ...runWithoutConcurrentObligations
        } = input.run;
        const finalizedRun: OrchestrationV2Run = {
          ...runWithoutConcurrentObligations,
          status: persistedStatus,
          completedAt,
          ...(input.terminal.status === "completed" && input.terminal.permissionDenied === true
            ? { permissionDenied: true as const }
            : {}),
        };
        const finalizedRootNode: OrchestrationV2ExecutionNode = {
          ...input.rootNode,
          status: persistedStatus,
          completedAt,
          checkpointScopeId: input.checkpointScope.id,
        };
        const finalizedProviderThread: OrchestrationV2ProviderThread = {
          ...input.providerThread,
          status: finalProviderThreadStatus(input.terminal.threadDisposition),
          ...(input.clearPendingBackgroundTasks
            ? { pendingBackgroundTasks: [], owedBackgroundResults: [] }
            : {}),
          updatedAt: completedAt,
        };
        const restoredHandoffEvents = yield* buildRestoredHandoffEvents();
        // Detaching can interrupt the tool before it can report success. Commit its outcome
        // with the handoff run so a racing Stop rejects both updates together.
        const handoffEvents: Array<OrchestrationV2DomainEvent> = [];
        if (input.handoffTool !== undefined) {
          const { item, node } = input.handoffTool;
          const common = {
            threadId: input.run.threadId,
            runId: input.run.id,
            providerInstanceId: input.run.providerInstanceId,
            occurredAt: completedAt,
          };
          if (node !== undefined) {
            handoffEvents.push({
              ...common,
              id: yield* allocateEventId(),
              type: "node.updated",
              nodeId: node.id,
              payload: { ...node, status: "completed", completedAt },
            });
          }
          handoffEvents.push({
            ...common,
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            payload: { ...item, status: "completed", completedAt, updatedAt: completedAt },
          });
        }
        const runEventId = yield* allocateEventId();
        const nodeEventId = yield* allocateEventId();
        const providerThreadEventId = yield* allocateEventId();
        const checkpointCaptureCommandId = CommandId.make(
          `command:effect:checkpoint.capture:${input.run.id}`,
        );
        // Every settled run, failed or stopped included, captures a rollback point for the next message; enqueue before later starts on this effect lane.
        const finalization = {
          // Codex updates its roster on the session stream, independently of this run's snapshot.
          ...(input.providerThread.driver === "codex" && !input.clearPendingBackgroundTasks
            ? { preserveProviderBackgroundRosterFor: providerThreadEventId }
            : {}),
          // Stored usage is never older than this run's snapshot, and a report that arrived
          // after the turn settled may only be in the store.
          keepStoredContextUsage: true,
          effects: [
            {
              id: `effect:checkpoint.capture:${input.run.id}`,
              commandId: checkpointCaptureCommandId,
              threadId: input.run.threadId,
              request: {
                type: "checkpoint.capture" as const,
                runId: input.run.id,
                scopeId: input.checkpointScope.id,
              },
            },
          ],
          events: [
            ...(input.recoveryReceipt ?? []),
            ...(input.backgroundSettlement ?? []),
            // Terminalize open run-owned subagent rows before the root run
            // settles so projections never keep a forever-running subagent card.
            ...cascadedSubagentEvents,
            ...handoffEvents,
            ...(yield* interruptLostToolCalls({
              run: input.run,
              toolCalls: input.lostToolCalls ?? [],
              completedAt,
              allocateEventId,
            })),
            ...(input.abandonedProviderTurn === undefined
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "provider-turn.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: input.abandonedProviderTurn,
                  },
                ]),
            {
              id: yield* allocateEventId(),
              type: "run-attempt.updated" as const,
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedAttempt,
            },
            ...(input.terminal.status === "interrupted"
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      reason,
                      completedAt,
                    }),
                  },
                ]
              : []),
            // Codex reports a hook that stops the turn as completed; keep its reason visible.
            ...(input.terminal.status === "completed" && input.terminal.reason !== undefined
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: {
                      id: idAllocator.derive.runSignalTurnItem({
                        runId: input.run.id,
                        signal: PROVIDER_STOP_REASON_SIGNAL,
                      }),
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      providerThreadId: input.providerThread.id,
                      providerTurnId: input.rootNode.providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: input.run.ordinal * 100 + 98,
                      status: "completed" as const,
                      title: "Stopped by the provider",
                      startedAt: completedAt,
                      completedAt,
                      updatedAt: completedAt,
                      type: "system_notice" as const,
                      level: "warning" as const,
                      message: input.terminal.reason,
                    },
                  },
                ]
              : []),
            ...(input.terminal.status === "failed" && !input.failureItemPersisted
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeProviderFailureTurnItem({
                      ...(input.terminal.failureItemId === undefined
                        ? {}
                        : { id: input.terminal.failureItemId }),
                      driver: input.terminal.driver,
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      providerThreadId: input.terminal.providerThreadId,
                      providerTurnId: input.terminal.providerTurnId,
                      itemOrdinal: input.terminal.failureItemOrdinal,
                      failure: input.terminal.failure,
                      occurredAt: completedAt,
                    }),
                  },
                ]
              : []),
            {
              id: runEventId,
              type: "run.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRun,
            },
            {
              id: nodeEventId,
              type: "node.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRootNode,
            },
            {
              id: providerThreadEventId,
              type: "provider-thread.updated",
              threadId: input.run.threadId,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedProviderThread,
            },
            ...restoredHandoffEvents,
          ],
        } satisfies Parameters<typeof eventSink.writeWithEffects>[0];
        if (input.writeIfRunCurrent !== undefined) {
          const result = yield* eventSink.writeIfRunCurrent({
            threadId: input.run.threadId,
            runId: input.run.id,
            activeAttemptId: input.writeIfRunCurrent.activeAttemptId,
            expectedStatus: input.writeIfRunCurrent.expectedStatus,
            ...(input.writeIfRunCurrent.unlessInterruptRequested === true
              ? {
                  unlessInterruptRequested: {
                    requestId: idAllocator.derive.runSignalTurnItem({
                      runId: input.run.id,
                      signal: "interrupt-request",
                    }),
                    resultId: idAllocator.derive.runSignalTurnItem({
                      runId: input.run.id,
                      signal: "interrupt-result",
                    }),
                  },
                }
              : {}),
            ...finalization,
            // A failed attempt can leave a steer waiting forever ahead of its checkpoint.
            ...(persistedStatus === "failed"
              ? {
                  cancelUnsettledEffects: {
                    effectTypes: ["provider-turn.steer"],
                    reason: `Run ${input.run.id} failed during steer delivery.`,
                  },
                }
              : {}),
            guardPendingRequestCancellations: true,
            ...(input.backgroundSettlement === undefined ||
            input.backgroundProviderSessionId === undefined
              ? {}
              : {
                  guardRecoveredBackground: {
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    providerThreadId: input.providerThread.id,
                    providerSessionId: input.backgroundProviderSessionId,
                    eventIds: [
                      ...input.backgroundSettlement.map((event) => event.id),
                      providerThreadEventId,
                    ],
                  },
                }),
          });
          if (!result.committed) {
            if (restoredHandoffEvents.length > 0) {
              yield* eventSink.writeWithEffects({
                effects: [],
                events: restoredHandoffEvents,
              });
              yield* input.refreshAfterTurn;
            }
            return false;
          }
        } else {
          yield* eventSink.writeWithEffects(finalization);
        }
        yield* turnAnalytics.runSettled({
          runId: input.run.id,
          status: input.terminal.status,
          completedAt,
          childrenRunning:
            input.backgroundSettlement === undefined &&
            hasOpenSubagentProjection &&
            cascadedSubagentEvents.length === 0,
          ...(input.terminal.failure == null
            ? {}
            : {
                failureClass: input.terminal.failure.class,
                failureCode: input.terminal.failure.code,
              }),
        });
        yield* input.refreshAfterTurn;
        return true;
      },
    );

    const captureRunBaseline = Effect.fn("RunExecutionService.captureBaseline")(function* (
      input: RunBaselineInput,
    ) {
      // Side chats share the parent's worktree; a snapshot would capture the parent's edits.
      if (input.appThread.lineage.sideChat === true) return;
      yield* checkpointService
        .captureBaseline({
          scope: input.checkpointScope,
          ordinalWithinScope: Math.max(0, input.run.ordinal - 1),
          sourceOrdinalWithinScope: input.sourceOrdinalWithinScope,
          thread: input.appThread,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  "orchestration V2 checkpoint baseline capture failed; starting provider without a baseline",
                  { runId: input.run.id, cause },
                ),
          ),
        );
    });

    return RunExecutionServiceV2.of({
      forkBaseline: (input) =>
        captureRunBaseline(input).pipe(
          Effect.forkChild({ startImmediately: true }),
          Effect.map(Fiber.join),
        ),
      startRootRun: Effect.fn("RunExecutionService.startRootRun")(function* (input) {
        const rootTurnOrigin: ProviderUsageAnalytics.ProviderTurnOrigin = {
          createdBy: input.message.createdBy,
          creationSource: input.message.creationSource,
          scheduled: input.message.scheduledTaskId !== undefined,
          subagent: input.appThread.lineage.relationshipToParent === "subagent",
        };
        return yield* guardEventReaderStartup(function* (startup) {
          // Startup failure and stream shutdown can report the same attempt.
          const refreshAfterTurn = yield* Effect.cached(
            finalizationObserver.refreshAfterTurn(input.appThread.projectId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to refresh pull requests after run termination", {
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  cause,
                }),
              ),
            ),
          );
          const failedProviderTurnId =
            input.attempt.providerTurnId ??
            idAllocator.derive.providerTurn({
              driver: input.providerThread.driver,
              nativeTurnId: `failed:${input.attempt.id}`,
            });
          const makeFailedTerminalEvent = (
            failure: OrchestrationV2ProviderFailure,
            failureItemOrdinal: number,
          ): ProviderTerminalEvent => ({
            type: "turn.terminal",
            driver: input.providerThread.driver,
            providerThreadId: input.providerThread.id,
            providerTurnId: failedProviderTurnId,
            runOrdinal: input.run.ordinal,
            failureItemOrdinal,
            status: "failed",
            failure,
            threadDisposition: "reusable",
          });
          const loadProviderThread = Effect.gen(function* () {
            if (input.loadPendingBackgroundTasks === undefined) return input.providerThread;
            const pendingBackgroundTasks = yield* input.loadPendingBackgroundTasks();
            return { ...input.providerThread, pendingBackgroundTasks };
          });
          const responseStreamingMode = yield* Effect.gen(function* () {
            const responseStreamingMode = yield* serverSettings.getSettings.pipe(
              Effect.map(
                (settings) =>
                  resolveProjectSettings(settings, input.appThread.projectId).settings
                    .responseStreamingMode,
              ),
            );
            yield* input.baseline ?? captureRunBaseline(input);
            if (
              input.shouldStartProviderTurn !== undefined &&
              !(yield* input.shouldStartProviderTurn())
            ) {
              yield* input.onMessageDelivery?.(false) ?? Effect.void;
              return null;
            }
            return responseStreamingMode;
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                if (Cause.hasInterruptsOnly(cause)) {
                  return yield* Effect.failCause(cause);
                }
                yield* Effect.logError("orchestration V2 run preparation failed", {
                  runId: input.run.id,
                  cause,
                });
                yield* input.onMessageDelivery?.(false) ?? Effect.void;
                yield* writeFinalRunEvents({
                  run: input.run,
                  rootNode: input.rootNode,
                  checkpointScope: input.checkpointScope,
                  providerThread: yield* loadProviderThread,
                  attempt: input.attempt,
                  terminal: makeFailedTerminalEvent(
                    makeProviderFailure({
                      cause: Cause.squash(cause),
                      message: "Run preparation failed.",
                      class: "unknown",
                    }),
                    input.providerTurnOrdinal * 100 + 1,
                  ),
                  failureItemPersisted: false,
                  refreshAfterTurn,
                  writeIfRunCurrent: {
                    activeAttemptId: input.attemptId,
                    expectedStatus: "running",
                  },
                });
                return null;
              }),
            ),
            Effect.mapError(
              (cause) =>
                new RunExecutionStartError({
                  commandId: input.commandId,
                  runId: input.run.id,
                  cause,
                }),
            ),
          );
          if (responseStreamingMode === null) {
            return;
          }
          const recordQuotaExhaustion = Option.isSome(usageChecks)
            ? yield* usageChecks.value.bindRun(input.run.providerInstanceId)
            : undefined;
          const recoveryIdentity = {
            threadId: input.run.threadId,
            runId: input.run.id,
            attemptId: input.attempt.id,
          };
          const recoveryService =
            Option.isSome(recovery) && input.session.inspectTurn !== undefined
              ? recovery.value
              : undefined;
          const markSuspect =
            recoveryService
              ?.suspect(recoveryIdentity)
              .pipe(
                Effect.mapError(
                  (cause) => new RunExecutionIngestError({ runId: input.run.id, cause }),
                ),
              ) ?? Effect.void;
          const consumerStopped = yield* Ref.make(false);
          const terminalEvent = yield* Ref.make<ProviderTerminalEvent | null>(null);
          const terminalObservedAt = yield* Ref.make<DateTime.Utc | null>(null);
          const latestTurnItemOrdinal = yield* Ref.make(input.providerTurnOrdinal * 100);
          const latestProviderThread = yield* Ref.make(input.providerThread);
          const latestRootProviderTurn = yield* Ref.make<OrchestrationV2ProviderTurn | null>(null);
          // Later root turns in one attempt are provider continuations, such as Codex goal turns.
          let firstRootProviderTurnId: ProviderTurnId | undefined;
          const analyticsContext = {
            runId: input.run.id,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimePolicy.runtimeMode,
            interactionMode: input.runtimePolicy.interactionMode,
            origin: rootTurnOrigin,
            ...(input.run.restartContinuationOfRunId === undefined
              ? {}
              : { restartContinuation: true }),
          } satisfies ProviderUsageAnalytics.ProviderTurnAnalyticsContext;
          if (input.attempt.reason === "initial") {
            yield* turnAnalytics.runStarted({
              runId: input.run.id,
              driver: input.providerThread.driver,
              context: { ...analyticsContext, segment: "initial" },
            });
          }
          const routeIdentity: ProviderEventRouteIdentity = {
            threadId: input.run.threadId,
            runId: input.run.id,
            attemptId: input.attempt.id,
            providerThreadId: input.providerThread.id,
          };
          // The accepted run is already projected before this reader is acquired,
          // and provider start happens only after the consumer owns its lifetime.
          const eventSubscription =
            input.session.subscribeEvents === undefined
              ? { events: input.session.events, close: Effect.void }
              : yield* startup.acquire(
                  input.session.subscribeEvents(
                    input.session.providerSession.capabilities.sessions
                      .supportsMultipleProviderThreadsPerSession
                      ? makeProviderSnapshotFilter(
                          routeIdentity,
                          input.relatedThreadIds,
                          input.attempt.providerTurnId,
                        )
                      : undefined,
                  ),
                );
          const inheritedBackgroundTurnItems = yield* (
            input.loadInheritedBackgroundTurnItems?.() ?? Effect.succeed([])
          ).pipe(
            Effect.onError(() => eventSubscription.close),
            Effect.mapError(
              (cause) =>
                new RunExecutionStartError({
                  commandId: input.commandId,
                  runId: input.run.id,
                  cause,
                }),
            ),
          );
          const inheritedBackgroundTurnItemsById = new Map(
            inheritedBackgroundTurnItems.map((item) => [item.id, item.runId]),
          );
          const eventRouting = yield* Ref.make<ProviderEventRoutingState>(
            makeProviderEventRoutingState({
              identity: routeIdentity,
              inheritedBackgroundTurnItems,
              providerTurnId: input.attempt.providerTurnId,
              ...(input.relatedThreadIds === undefined
                ? {}
                : { relatedThreadIds: input.relatedThreadIds }),
              ...(input.relatedProviderThreadIds === undefined
                ? {}
                : { relatedProviderThreadIds: input.relatedProviderThreadIds }),
            }),
          );
          const rootTerminalSeen = yield* Ref.make(false);
          const rootRunFinalized = yield* Ref.make(false);
          const providerThreadOwnerLost = yield* Ref.make(false);
          const pendingBackgroundProviderTurns = new Set<ProviderTurnId>();
          const activeChildProviderTurns = yield* Ref.make<ReadonlySet<ProviderTurnId>>(new Set());
          const activeChildSubagents = yield* Ref.make<ReadonlyMap<NodeId, ThreadId>>(new Map());
          const activeBackgroundTurnItems = yield* Ref.make<
            ReadonlySet<OrchestrationV2TurnItem["id"]>
          >(new Set(inheritedBackgroundTurnItemsById.keys()));
          const openRunOwnedSubagents = yield* Ref.make(emptyOpenRunOwnedSubagentProjection());
          // Open tool calls on the root thread, to end from their stored rows if the runtime is lost.
          const openRootToolCalls = new Set<TurnItemId>();
          // The last stored root snapshot still reports background work, by flag or task roster.
          let rootSnapshotPendingWork = false;
          // Owned child threads whose last snapshot reported pending work, such as a queued native
          // continuation. Unlike the root's, these must hold the stream past owner loss.
          const childSnapshotPendingWork = new Set<ProviderThreadId>();
          let rootTurnOwnershipChecked = false;
          const promptAccepted = yield* Deferred.make<boolean>();
          const usage = makeTurnUsageCheckpoints();
          // The turn and threshold whose background compaction trigger was last stored at once.
          let compactionTrigger: string | undefined;
          const assistantStreaming = makeAssistantStreamingFilter(responseStreamingMode);
          // Set when ingestion ends or finalization settles the run's open items, which a later
          // streaming snapshot must not reopen.
          let idleFlushClosed = false;
          // Adapters report the ended turn before their turn.terminal. A continuation turn that starts
          // running makes this false again.
          const rootTurnReportedEnded = Effect.gen(function* () {
            if ((yield* Ref.get(terminalEvent)) !== null) return true;
            const turn = yield* Ref.get(latestRootProviderTurn);
            return turn !== null && isTerminalProviderTurnStatus(turn.status);
          });
          const eventArrivals = yield* Queue.sliding<void>(1);
          // From the first held write on, later events of this stream can be stale when stored too.
          let writesDelayed = false;
          const retryStorageUnavailable = <A, E, R>(
            write: Effect.Effect<A, E, R>,
            logMessage: string,
            retryDelayMs = 1_000,
          ): Effect.Effect<A, E, R> =>
            write.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause) && isStorageUnavailable(cause),
                (cause) =>
                  Effect.gen(function* () {
                    // One warning per held write: repeating it would flood the same full disk.
                    if (retryDelayMs === 1_000) {
                      yield* Effect.logWarning(logMessage, {
                        runId: input.run.id,
                        retrying: true,
                        cause,
                      });
                    }
                    writesDelayed = true;
                    yield* Effect.raceFirst(
                      Effect.sleep(Duration.millis(retryDelayMs)),
                      Queue.take(eventArrivals),
                    );
                    return yield* retryStorageUnavailable(
                      write,
                      logMessage,
                      Math.min(retryDelayMs * 2, 30_000),
                    );
                  }),
              ),
            );
          const openRootBackgroundTurnItems = yield* Ref.make<
            ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>
          >(new Map());
          const recoveredBackgroundDrain = yield* Ref.make(false);
          const activeSubscription =
            yield* Ref.make<ProviderAdapter.ProviderAdapterEventSubscription>(eventSubscription);
          const drainRequested = yield* Ref.make(false);
          const drainObserved = yield* Ref.make<
            ProviderAdapter.ProviderBackgroundWorkObservation | "unobserved"
          >("unobserved");
          const hydrateBackgroundProjection = Effect.gen(function* () {
            {
              // Reload saved rows: recording can commit an item before its
              // lifecycle tracker fails, and a child can finish or be resumed
              // independently while this reader is stopped.
              const source = yield* projections.getThreadRecords(
                input.run.threadId,
                ["nodes", "subagents", "turnItems", "providerThreads"],
                { turnItemRunId: input.run.id },
              );
              let open = emptyOpenRunOwnedSubagentProjection();
              const rootItems = new Map<TurnItemId, OrchestrationV2TurnItem>();
              const parentNodeIds = new Set<NodeId>();
              const ownedThreadIds = new Set<ThreadId>();
              const ownedProviderThreadIds = new Set<ProviderThreadId>();
              for (const subagent of source.subagents) {
                if (
                  subagent.threadId !== input.run.threadId ||
                  subagent.runId !== input.run.id ||
                  subagent.origin !== "provider_native" ||
                  subagent.providerInstanceId !== input.run.providerInstanceId ||
                  (subagent.providerThreadId !== null &&
                    !source.providerThreads.some(
                      (thread) =>
                        thread.id === subagent.providerThreadId &&
                        thread.providerSessionId === input.providerSessionId,
                    ))
                )
                  continue;
                parentNodeIds.add(subagent.id);
                if (subagent.providerThreadId !== null)
                  ownedProviderThreadIds.add(subagent.providerThreadId);
                open = withLinkedChildThreadId(open, subagent.childThreadId);
                if (!isSettledSubagentStatus(subagent.status))
                  open = {
                    ...open,
                    subagents: new Map(open.subagents).set(subagent.id, subagent),
                  };
              }
              for (const item of source.turnItems) {
                if (item.threadId !== input.run.threadId || item.runId !== input.run.id) continue;
                if (item.type === "subagent") {
                  if (
                    item.origin !== "provider_native" ||
                    item.providerInstanceId !== input.run.providerInstanceId ||
                    (item.providerThreadId !== null &&
                      !source.providerThreads.some(
                        (thread) =>
                          thread.id === item.providerThreadId &&
                          thread.providerSessionId === input.providerSessionId,
                      )) ||
                    (source.subagents.some((subagent) => subagent.id === item.subagentId) &&
                      !parentNodeIds.has(item.subagentId))
                  )
                    continue;
                  parentNodeIds.add(item.subagentId);
                  open = withLinkedChildThreadId(open, item.childThreadId);
                  if (!isSettledTurnItemStatus(item.status))
                    open = {
                      ...open,
                      turnItems: new Map(open.turnItems).set(item.subagentId, item),
                    };
                } else if (
                  (item.type === "command_execution" || item.type === "dynamic_tool") &&
                  !isSettledTurnItemStatus(item.status)
                ) {
                  rootItems.set(item.id, item);
                }
              }
              for (const node of source.nodes) {
                if (
                  node.threadId === input.run.threadId &&
                  node.runId === input.run.id &&
                  node.kind === "subagent" &&
                  parentNodeIds.has(node.id) &&
                  isOpenExecutionNodeStatus(node.status)
                ) {
                  open = { ...open, nodes: new Map(open.nodes).set(node.id, node) };
                }
              }
              for (const childThreadId of open.linkedChildThreadIds) {
                const child = yield* projections.getThreadRecords(childThreadId, [
                  "runs",
                  "nodes",
                  "turnItems",
                  "providerThreads",
                ]);
                const hasIndependentRun = child.runs.some(
                  (run) => run.id !== input.run.id && run.startedAt !== null,
                );
                if (!hasIndependentRun) ownedThreadIds.add(childThreadId);
                const ownedNodeIds = new Set<NodeId>();
                const ownedProviderThread = (
                  providerThreadId: ProviderThreadId | null | undefined,
                ) =>
                  providerThreadId === null ||
                  providerThreadId === undefined ||
                  child.providerThreads.some(
                    (thread) =>
                      thread.id === providerThreadId &&
                      thread.providerSessionId === input.providerSessionId,
                  );
                for (const node of child.nodes) {
                  if (
                    node.threadId === childThreadId &&
                    ownedProviderThread(node.providerThreadId) &&
                    (node.runId === input.run.id ||
                      // Native child roots have no local parent node. Their
                      // durable native subagent link and session establish
                      // ownership; a separately started child run revokes it.
                      (!hasIndependentRun && node.runId === null))
                  ) {
                    ownedNodeIds.add(node.id);
                    if (node.providerThreadId !== null)
                      ownedProviderThreadIds.add(node.providerThreadId);
                    if (isOpenExecutionNodeStatus(node.status))
                      open = { ...open, nodes: new Map(open.nodes).set(node.id, node) };
                  }
                }
                for (const item of child.turnItems) {
                  if (
                    item.threadId === childThreadId &&
                    !isSettledTurnItemStatus(item.status) &&
                    ownedProviderThread(item.providerThreadId) &&
                    (item.runId === input.run.id ||
                      (!hasIndependentRun &&
                        item.runId === null &&
                        item.nodeId !== null &&
                        ownedNodeIds.has(item.nodeId)))
                  ) {
                    open = {
                      ...open,
                      childTurnItems: new Map(open.childTurnItems).set(item.id, item),
                    };
                  }
                }
              }
              yield* Ref.set(openRunOwnedSubagents, open);
              yield* Ref.set(openRootBackgroundTurnItems, rootItems);
              // A native child can commit before lifecycle tracking fails.
              // Restore only saved links from this session before consuming
              // its queued completion events; separately started children
              // keep their own readers.
              yield* Ref.update(eventRouting, (state) => ({
                ...state,
                ownedThreadIds: new Set([...state.ownedThreadIds, ...ownedThreadIds]),
                ownedProviderThreadIds: new Set([
                  ...state.ownedProviderThreadIds,
                  ...ownedProviderThreadIds,
                ]),
              }));
            }
          });
          const makeBackgroundSettlement = Effect.gen(function* () {
            yield* hydrateBackgroundProjection;
            const completedAt = yield* DateTime.now;
            const events = [
              ...(yield* cascadeTerminalizeRunOwnedSubagents({
                run: input.run,
                open: yield* Ref.get(openRunOwnedSubagents),
                // These outcomes were lost with the reader. Preserve the root's
                // confirmed result without inventing command or child results.
                status: "interrupted",
                completedAt,
                allocateEventId: () => idAllocator.allocate.event({ threadId: input.run.threadId }),
              })),
            ];
            for (const turnItem of (yield* Ref.get(openRootBackgroundTurnItems)).values()) {
              if (
                turnItem.threadId !== input.run.threadId ||
                turnItem.runId !== input.run.id ||
                isSettledTurnItemStatus(turnItem.status)
              ) {
                continue;
              }
              events.push({
                id: yield* idAllocator.allocate.event({ threadId: input.run.threadId }),
                type: "turn-item.updated",
                threadId: input.run.threadId,
                runId: input.run.id,
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                providerInstanceId: input.run.providerInstanceId,
                occurredAt: completedAt,
                payload: {
                  ...turnItem,
                  status: "interrupted",
                  completedAt,
                  updatedAt: completedAt,
                },
              });
            }
            return events;
          });
          const forgetSettledBackground = Effect.gen(function* () {
            yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
            yield* Ref.set(openRootBackgroundTurnItems, new Map());
            yield* Ref.set(activeChildProviderTurns, new Set());
            yield* Ref.set(activeChildSubagents, new Map());
            yield* Ref.update(
              activeBackgroundTurnItems,
              (current) =>
                new Set([...current].filter((id) => inheritedBackgroundTurnItemsById.has(id))),
            );
          });
          const inspectBackgroundWork = Effect.gen(function* () {
            const probe = input.session.hasPendingBackgroundWorkForThread;
            if (probe === undefined) return "unknown" as const;
            // A failed probe is unknown. Only an authoritative thread-scoped
            // negative can settle rows while the shared runtime is still live.
            return yield* probe(yield* Ref.get(latestProviderThread), {
              includeSubagents: true,
            }).pipe(
              Effect.map((pending) => (pending ? ("pending" as const) : ("drained" as const))),
              Effect.catchCause(() => Effect.succeed("unknown" as const)),
            );
          });
          const settleRecoveredBackground = Effect.fn(
            "RunExecutionService.settleRecoveredBackground",
          )(function* (runtimeReleased = false, drainConfirmed = false) {
            if (!runtimeReleased && !drainConfirmed) return;
            const events = yield* makeBackgroundSettlement;
            const providerThread = yield* Ref.get(latestProviderThread);
            if (
              events.length === 0 &&
              (providerThread.pendingBackgroundTasks?.length ?? 0) === 0 &&
              (providerThread.owedBackgroundResults?.length ?? 0) === 0
            ) {
              yield* forgetSettledBackground;
              return;
            }
            const now = yield* DateTime.now;
            const clearedProviderThread = {
              ...providerThread,
              pendingBackgroundTasks: [],
              owedBackgroundResults: [],
              updatedAt: now,
            };
            const rosterEventId = yield* idAllocator.allocate.event({
              threadId: input.run.threadId,
            });
            const result = yield* eventSink.writeIfProviderThreadOwner({
              providerThreadId: input.providerThread.id,
              runId: input.run.id,
              activeAttemptId: input.attempt.id,
              expectedLastRunOrdinal: input.run.ordinal,
              guardRecoveredBackground: {
                threadId: input.run.threadId,
                runId: input.run.id,
                providerThreadId: input.providerThread.id,
                providerSessionId: input.providerSessionId,
                eventIds: [...events.map((event) => event.id), rosterEventId],
              },
              events: [
                ...events,
                {
                  id: rosterEventId,
                  type: "provider-thread.updated",
                  threadId: input.run.threadId,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: now,
                  payload: clearedProviderThread,
                },
              ],
            });
            if (result.committed) {
              yield* Ref.set(latestProviderThread, clearedProviderThread);
              yield* forgetSettledBackground;
            } else {
              yield* Ref.set(providerThreadOwnerLost, true);
            }
          });
          const workspaceHandedOff = Effect.suspend(() =>
            input.shouldFinalizeRun === undefined || input.hasWorkspaceMoved === undefined
              ? Effect.succeed(false)
              : input.hasWorkspaceMoved(),
          );
          const finalizeRootRun = Effect.fn("RunExecutionService.finalizeRootRun")(function* (
            terminal: ProviderTerminalEvent,
            completedAt: DateTime.Utc,
            recoveryReceipt?: ReadonlyArray<OrchestrationV2DomainEvent>,
            settleBackground = false,
            abandonedProviderTurn?: OrchestrationV2ProviderTurn,
          ) {
            if (yield* Ref.get(rootRunFinalized)) {
              return;
            }
            const providerThread = yield* Ref.get(latestProviderThread);
            const deferBackgroundSettlement =
              !settleBackground && (yield* Ref.get(recoveredBackgroundDrain));
            if (deferBackgroundSettlement) yield* hydrateBackgroundProjection;
            const openSubagents = yield* Ref.get(openRunOwnedSubagents);
            const backgroundSettlement = settleBackground
              ? yield* makeBackgroundSettlement
              : undefined;
            const writeTerminal = Effect.fnUntraced(
              function* (settledTerminal: ProviderTerminalEvent) {
                const completingHandoff =
                  terminal.status === "interrupted" && settledTerminal.status === "completed";
                const handoffTool =
                  completingHandoff && input.loadWorktreeHandoffTool !== undefined
                    ? yield* input.loadWorktreeHandoffTool(terminal.providerTurnId)
                    : undefined;
                const restoredHandoffs =
                  settledTerminal.promptDropped === true &&
                  input.loadDroppedInlineHandoffs !== undefined
                    ? yield* input.loadDroppedInlineHandoffs()
                    : undefined;
                const accepted = yield* writeFinalRunEvents({
                  run: input.run,
                  rootNode: input.rootNode,
                  checkpointScope: input.checkpointScope,
                  providerThread,
                  attempt: input.attempt,
                  ...(input.shouldFinalizeRun === undefined
                    ? {}
                    : {
                        shouldFinalizeRun: input.shouldFinalizeRun,
                        // Stop may commit between the ownership read and this
                        // terminal write. Gate the events and checkpoint together.
                        writeIfRunCurrent: {
                          activeAttemptId: input.attempt.id,
                          expectedStatus: "running" as const,
                          unlessInterruptRequested: completingHandoff,
                        },
                      }),
                  ...(input.hasUnpairedRunInterruptRequest === undefined
                    ? {}
                    : {
                        hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
                      }),
                  ...(input.loadRunInterruptReason === undefined
                    ? {}
                    : { loadRunInterruptReason: input.loadRunInterruptReason }),
                  openRunOwnedSubagents: deferBackgroundSettlement
                    ? emptyOpenRunOwnedSubagentProjection()
                    : openSubagents,
                  ...(backgroundSettlement !== undefined
                    ? {
                        backgroundSettlement,
                        backgroundProviderSessionId: input.providerSessionId,
                        clearPendingBackgroundTasks: true,
                      }
                    : {}),
                  openRunOwnedSubagentsTerminal: terminal,
                  ...(handoffTool === undefined ? {} : { handoffTool }),
                  ...(abandonedProviderTurn === undefined ? {} : { abandonedProviderTurn }),
                  ...(restoredHandoffs === undefined ? {} : { restoredHandoffs }),
                  terminal: settledTerminal,
                  completedAt,
                  failureItemPersisted: settledTerminal.status === "failed",
                  ...(recoveryReceipt !== undefined
                    ? {
                        recoveryReceipt,
                        writeIfRunCurrent: {
                          activeAttemptId: input.attempt.id,
                          expectedStatus: "running" as const,
                          unlessInterruptRequested: completingHandoff,
                        },
                      }
                    : {}),
                  refreshAfterTurn,
                });
                if (
                  accepted &&
                  recordQuotaExhaustion !== undefined &&
                  settledTerminal.status === "failed" &&
                  settledTerminal.failure.class === "usage_limit" &&
                  settledTerminal.failure.resetAt
                ) {
                  yield* recordQuotaExhaustion({
                    selection: input.modelSelection,
                    resetsAt: settledTerminal.failure.resetAt,
                  });
                }
                return accepted;
              },
              (effect) =>
                effect.pipe(
                  Effect.mapError(
                    (cause) => new RunExecutionIngestError({ runId: input.run.id, cause }),
                  ),
                ),
            );
            // A workspace handoff detaches the session and stops the turn that asked
            // for it: the run completes, while its native subagents still settle
            // as interrupted. The completed write refuses in the same transaction
            // as a stored Stop request, so a racing Stop stays authoritative.
            const settle = Effect.gen(function* () {
              const handedOff = terminal.status === "interrupted" && (yield* workspaceHandedOff);
              if (!handedOff || !(yield* writeTerminal({ ...terminal, status: "completed" }))) {
                yield* writeTerminal(terminal);
              }
            });
            // Recovery already owns retries and finalizes under the thread command lock.
            if (recoveryReceipt !== undefined) {
              yield* settle;
            } else {
              yield* retryStorageUnavailable(
                settle,
                "orchestration V2 root run finalization write failed",
              );
            }
            if (
              !deferBackgroundSettlement &&
              isRunOwnedSubagentTerminalStatus(terminal.status) &&
              !childTurnsContinue(terminal)
            ) {
              yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
              idleFlushClosed = true;
            }
            if (settleBackground) {
              yield* Ref.update(latestProviderThread, (thread) => ({
                ...thread,
                pendingBackgroundTasks: [],
                owedBackgroundResults: [],
              }));
              yield* forgetSettledBackground;
            }
            yield* Ref.set(rootRunFinalized, true);
            // Persistence (or confirmed supersession) now owns this outcome.
            // Keep evidence when finalization fails, and acknowledge only this
            // exact turn so an older reader cannot discard a newer terminal.
            yield* (
              input.session.acknowledgeTurnTerminal?.({
                providerThreadId: terminal.providerThreadId,
                providerTurnId: terminal.providerTurnId,
              }) ?? Effect.void
            );
            yield* recoveryService?.completed(recoveryIdentity) ?? Effect.void;
          });
          // The stored rows of the work this run still tracks as open on the given threads.
          const loadTrackedWork = Effect.fn("RunExecutionService.loadTrackedWork")(function* (
            threadIds: Iterable<ThreadId>,
          ) {
            const open = yield* Ref.get(openRunOwnedSubagents);
            const subagents = new Map<NodeId, OrchestrationV2Subagent>();
            const nodes = new Map<NodeId, OrchestrationV2ExecutionNode>();
            const turnItems = new Map<TurnItemId, OrchestrationV2TurnItem>();
            if (input.loadUnsettledWork === undefined) return { subagents, nodes, turnItems };
            const trackedItemIds = new Set<TurnItemId>([
              ...openRootToolCalls.keys(),
              ...open.childTurnItems.keys(),
              ...[...open.turnItems.values()].map((item) => item.id),
            ]);
            for (const threadId of new Set(threadIds)) {
              const stored = yield* input.loadUnsettledWork(
                threadId,
                [...open.nodes.values(), ...open.subagents.values()]
                  .filter((record) => record.threadId === threadId)
                  .map((record) => record.id),
              );
              for (const subagent of stored.subagents) {
                if (open.subagents.has(subagent.id) && !isSettledSubagentStatus(subagent.status)) {
                  subagents.set(subagent.id, subagent);
                }
              }
              for (const node of stored.nodes) {
                if (open.nodes.has(node.id) && isOpenExecutionNodeStatus(node.status)) {
                  nodes.set(node.id, node);
                }
              }
              for (const item of stored.turnItems) {
                if (trackedItemIds.has(item.id) && !isSettledTurnItemStatus(item.status)) {
                  turnItems.set(item.id, item);
                }
              }
            }
            return { subagents, nodes, turnItems };
          });
          const loadLostRootToolCalls = loadTrackedWork([input.run.threadId]).pipe(
            Effect.map(({ turnItems }) =>
              [...turnItems.values()].filter((item) => openRootToolCalls.has(item.id)),
            ),
          );
          // Subagents and tool calls that outlived the root run die with the provider runtime. Stop
          // can settle them meanwhile, so each write holds only while its stored row is unchanged.
          const endWorkLostAfterRootRun = Effect.fn("RunExecutionService.endWorkLostAfterRootRun")(
            function* (completedAt: DateTime.Utc) {
              if (yield* input.session.isShuttingDown ?? Effect.succeed(false)) return;
              const terminal = yield* Ref.get(terminalEvent);
              if (terminal !== null && input.session.inspectTurn !== undefined) {
                const inspection = yield* input.session
                  .inspectTurn({
                    providerThread: yield* Ref.get(latestProviderThread),
                    providerTurnId: terminal.providerTurnId,
                  })
                  .pipe(
                    Effect.catchCauseIf(
                      (cause) => !Cause.hasInterruptsOnly(cause),
                      () => Effect.succeed({ status: "unknown" as const }),
                    ),
                  );
                if (
                  inspection.status === "released" ||
                  (inspection.status === "terminal" && inspection.runtimeReleased === true)
                ) {
                  // Confirmed release settles recovered rows under their session and owner guards;
                  // stream failure alone uses the stored-row process-loss cleanup below.
                  yield* settleRecoveredBackground(true);
                  return;
                }
              }
              const allocateEventId = () =>
                idAllocator.allocate.event({ threadId: input.run.threadId });
              const open = yield* Ref.get(openRunOwnedSubagents);
              const stored = yield* loadTrackedWork([
                input.run.threadId,
                ...[
                  ...open.subagents.values(),
                  ...open.nodes.values(),
                  ...open.childTurnItems.values(),
                ].map((record) => record.threadId),
              ]);
              for (const subagent of stored.subagents.values()) {
                const subagentItemId = open.turnItems.get(subagent.id)?.id;
                const subagentItem =
                  subagentItemId === undefined ? undefined : stored.turnItems.get(subagentItemId);
                const events = yield* cascadeTerminalizeRunOwnedSubagents({
                  run: input.run,
                  open: {
                    subagents: new Map([[subagent.id, subagent]]),
                    turnItems: new Map(
                      subagentItem?.type === "subagent" ? [[subagent.id, subagentItem]] : [],
                    ),
                    childTurnItems: new Map(
                      [...stored.turnItems].filter(
                        ([id, item]) =>
                          open.childTurnItems.has(id) && item.threadId === subagent.childThreadId,
                      ),
                    ),
                    nodes: new Map(
                      [...stored.nodes].filter(
                        ([id, node]) =>
                          id === subagent.id || node.threadId === subagent.childThreadId,
                      ),
                    ),
                    linkedChildThreadIds: new Set(
                      subagent.childThreadId === null ? [] : [subagent.childThreadId],
                    ),
                  },
                  status: "failed",
                  completedAt,
                  allocateEventId,
                });
                yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
              }
              for (const toolCall of stored.turnItems.values()) {
                if (!openRootToolCalls.has(toolCall.id)) continue;
                yield* eventSink.writeIfTurnItemUnchanged({
                  expected: toolCall,
                  events: yield* interruptLostToolCalls({
                    run: input.run,
                    toolCalls: [toolCall],
                    completedAt,
                    allocateEventId,
                  }),
                });
              }
              yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
              openRootToolCalls.clear();
            },
            (effect) =>
              effect.pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning(
                      "orchestration V2 failed to end work lost with the provider runtime",
                      { runId: input.run.id, cause },
                    ),
                ),
                Effect.mapError((cause) =>
                  isRunExecutionIngestError(cause)
                    ? cause
                    : new RunExecutionIngestError({ runId: input.run.id, cause }),
                ),
              ),
          );
          // Runs for every provider event, including streamed text updates; avoid a per-event span.
          const trackChildLifecycle = Effect.fnUntraced(function* (
            event: ProviderAdapter.ProviderAdapterEvent,
            deliverable: boolean,
          ) {
            const routing = yield* Ref.get(eventRouting);
            if (event.type === "provider_turn.updated") {
              const isRoot =
                event.providerTurn.runAttemptId === input.attempt.id ||
                event.providerTurn.id === routing.rootProviderTurnId;
              if (!isRoot) {
                yield* Ref.update(activeChildProviderTurns, (current) => {
                  const next = new Set(current);
                  if (isTerminalProviderTurnStatus(event.providerTurn.status)) {
                    next.delete(event.providerTurn.id);
                  } else {
                    next.add(event.providerTurn.id);
                  }
                  return next;
                });
              }
            }
            if (event.type === "subagent.updated") {
              const belongsToRootRun = event.subagent.runId === input.run.id;
              const belongsToOwnedChildThread =
                event.subagent.threadId !== input.run.threadId &&
                routing.ownedThreadIds.has(event.subagent.threadId);
              if (belongsToRootRun || belongsToOwnedChildThread) {
                yield* Ref.update(activeChildSubagents, (current) => {
                  const next = new Map(current);
                  if (isSettledSubagentStatus(event.subagent.status)) {
                    next.delete(event.subagent.id);
                  } else {
                    next.set(event.subagent.id, event.subagent.threadId);
                  }
                  return next;
                });
              }
              // Preserve childThreadId linkage for the root-run lifetime even after the subagent
              // row terminalizes, so open child-thread nodes can still be proven linked on a
              // later root interrupt. A provider records nested native subagents on the child
              // thread, runless; they die with this run too.
              if (
                belongsToRootRun ||
                (belongsToOwnedChildThread &&
                  event.subagent.runId === null &&
                  event.subagent.origin === "provider_native")
              ) {
                yield* Ref.update(openRunOwnedSubagents, (current) => {
                  const withLink = withLinkedChildThreadId(current, event.subagent.childThreadId);
                  const subagents = new Map(withLink.subagents);
                  if (isSettledSubagentStatus(event.subagent.status)) {
                    subagents.delete(event.subagent.id);
                  } else {
                    subagents.set(event.subagent.id, event.subagent);
                  }
                  return { ...withLink, subagents };
                });
              }
            }
            if (event.type === "node.updated") {
              const belongsToRootSubagent =
                event.node.kind === "subagent" && event.node.runId === input.run.id;
              const belongsToOwnedChildThread =
                event.node.threadId !== input.run.threadId &&
                routing.ownedThreadIds.has(event.node.threadId);
              if (
                !belongsToRootSubagent &&
                !(
                  belongsToOwnedChildThread &&
                  (event.node.runId === null || event.node.runId === input.run.id)
                )
              ) {
                return;
              }
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const nodes = new Map(current.nodes);
                if (isOpenExecutionNodeStatus(event.node.status)) {
                  nodes.set(event.node.id, event.node);
                } else {
                  nodes.delete(event.node.id);
                }
                return { ...current, nodes };
              });
            }
            if (event.type === "turn_item.updated") {
              const belongsToRootRun = event.turnItem.runId === input.run.id;
              const belongsToOwnedChildThread =
                event.turnItem.threadId !== input.run.threadId &&
                routing.ownedThreadIds.has(event.turnItem.threadId);
              const belongsToInheritedBackgroundItem =
                event.turnItem.threadId === input.run.threadId &&
                event.turnItem.runId !== null &&
                inheritedBackgroundTurnItemsById.get(event.turnItem.id) === event.turnItem.runId;
              if (
                belongsToRootRun &&
                event.turnItem.threadId === input.run.threadId &&
                (event.turnItem.type === "command_execution" ||
                  event.turnItem.type === "dynamic_tool")
              ) {
                yield* Ref.update(openRootBackgroundTurnItems, (current) => {
                  const next = new Map(current);
                  if (isSettledTurnItemStatus(event.turnItem.status)) {
                    next.delete(event.turnItem.id);
                  } else {
                    next.set(event.turnItem.id, event.turnItem);
                  }
                  return next;
                });
              }
              if (
                backgroundCapableTurnItemTypes.has(event.turnItem.type) &&
                (belongsToRootRun || belongsToOwnedChildThread || belongsToInheritedBackgroundItem)
              ) {
                yield* Ref.update(activeBackgroundTurnItems, (current) => {
                  const next = new Set(current);
                  if (isSettledTurnItemStatus(event.turnItem.status)) {
                    next.delete(event.turnItem.id);
                  } else {
                    next.add(event.turnItem.id);
                  }
                  return next;
                });
                if (
                  event.turnItem.threadId === input.run.threadId &&
                  processBoundToolCallTypes.has(event.turnItem.type)
                ) {
                  if (isSettledTurnItemStatus(event.turnItem.status)) {
                    openRootToolCalls.delete(event.turnItem.id);
                  } else {
                    openRootToolCalls.add(event.turnItem.id);
                  }
                }
              }
              if (
                belongsToOwnedChildThread &&
                (event.turnItem.runId === null || belongsToRootRun) &&
                deliverable
              ) {
                yield* Ref.update(openRunOwnedSubagents, (current) => {
                  const childTurnItems = new Map(current.childTurnItems);
                  if (isSettledTurnItemStatus(event.turnItem.status)) {
                    childTurnItems.delete(event.turnItem.id);
                  } else {
                    childTurnItems.set(event.turnItem.id, event.turnItem);
                  }
                  return { ...current, childTurnItems };
                });
              }
              if (belongsToRootRun && event.turnItem.type === "subagent") {
                const subagentItem = event.turnItem;
                yield* Ref.update(openRunOwnedSubagents, (current) => {
                  const withLink = withLinkedChildThreadId(current, subagentItem.childThreadId);
                  const turnItems = new Map(withLink.turnItems);
                  if (isSettledTurnItemStatus(subagentItem.status)) {
                    turnItems.delete(subagentItem.subagentId);
                  } else {
                    turnItems.set(subagentItem.subagentId, subagentItem);
                  }
                  return { ...withLink, turnItems };
                });
              }
            }
          });
          const agentTurnsSettled = Effect.gen(function* () {
            if (!(yield* Ref.get(rootTerminalSeen))) {
              return false;
            }
            const terminal = yield* Ref.get(terminalEvent);
            if (
              terminal !== null &&
              terminal.status !== "completed" &&
              !childTurnsContinue(terminal)
            ) {
              return true;
            }
            if (pendingBackgroundProviderTurns.size > 0) {
              return false;
            }
            const childProviderTurns = yield* Ref.get(activeChildProviderTurns);
            if (childProviderTurns.size > 0) {
              return false;
            }
            const childSubagents = yield* Ref.get(activeChildSubagents);
            return childSubagents.size === 0;
          });
          // Claude background Bash has no turn-item projection. Use only the
          // thread-scoped probe: session-wide pending work (siblings, wake
          // buffers, session subagents) must not pin this root subscription.
          const threadHasPendingBackgroundWork = Effect.gen(function* () {
            // The live probe reads adapter state, which can be ahead of the events consumed here.
            if (rootSnapshotPendingWork) {
              return true;
            }
            if (input.session.hasPendingBackgroundWorkForThread === undefined) {
              return false;
            }
            return yield* input.session
              .hasPendingBackgroundWorkForThread(yield* Ref.get(latestProviderThread))
              .pipe(Effect.catchCause(() => Effect.succeed(false)));
          });
          const shouldStopProviderEventIngestion = Effect.gen(function* () {
            if (!(yield* Ref.get(rootTerminalSeen))) return false;
            if (yield* Ref.get(recoveredBackgroundDrain)) {
              const observation = yield* Ref.get(drainObserved);
              // Empty lifecycle refs cannot establish an outcome: a row can
              // commit before its tracker fails. Unknown keeps this reader.
              if (observation === "pending" || observation === "unknown") return false;
              if (observation === "unobserved") {
                const subscription = yield* Ref.get(activeSubscription);
                if (subscription.requestDrain !== undefined && !(yield* Ref.get(drainRequested))) {
                  yield* Ref.set(drainRequested, true);
                  yield* subscription.requestDrain({
                    observe: inspectBackgroundWork,
                    after: (captured) =>
                      Ref.set(drainObserved, captured).pipe(
                        Effect.andThen(Ref.set(drainRequested, false)),
                      ),
                  });
                }
                return false;
              }
              // The publication permit and fanout order this marker after completion and earlier ingestion.
              // A drained provider may publish nothing else; retry in consumer order, rereading rows and ownership.
              yield* Effect.gen(function* () {
                // Intentional shutdown leaves remaining work to startup recovery.
                if (yield* input.session.isShuttingDown ?? Effect.succeed(false)) return;
                const settlement = yield* Effect.exit(settleRecoveredBackground(false, true));
                if (Exit.isSuccess(settlement) || Cause.hasInterruptsOnly(settlement.cause))
                  return yield* settlement;
                yield* Effect.logWarning("Recovered background recording will be retried", {
                  runId: input.run.id,
                  cause: settlement.cause,
                });
                // SQL commit failures can be defects; retry every failure
                // except interruption, as provider-session release recording does.
                return yield* Effect.fail(settlement.cause);
              }).pipe(
                // oxlint-disable-next-line t3code/no-unbounded-retry -- Settle in provider event order until success, shutdown, or interruption.
                Effect.retry({
                  schedule: Schedule.exponential("1 second").pipe(
                    Schedule.modifyDelay(({ duration }) =>
                      Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                    ),
                  ),
                }),
              );
              return true;
            }
            if (!(yield* agentTurnsSettled)) {
              return false;
            }
            const terminal = yield* Ref.get(terminalEvent);
            if (
              terminal !== null &&
              terminal.status !== "completed" &&
              !childTurnsContinue(terminal)
            ) {
              // A failed turn can leave background work running in a live provider process.
              return (
                terminal.status !== "failed" ||
                (yield* Ref.get(providerThreadOwnerLost)) ||
                !(yield* threadHasPendingBackgroundWork)
              );
            }
            // Newly owned items depend on adapters emitting a non-terminal event before the root
            // terminal. Owner loss (a newer run claimed lastRunOrdinal) must not close this stream
            // while these sets are non-empty: turn_item.updated writes are not ownership-gated, so
            // late completions still land.
            const backgroundItems = yield* Ref.get(activeBackgroundTurnItems);
            if (backgroundItems.size > 0 || childSnapshotPendingWork.size > 0) {
              return false;
            }
            if (yield* Ref.get(providerThreadOwnerLost)) {
              return true;
            }
            return !(yield* threadHasPendingBackgroundWork);
          });
          // Held text writes nothing, so its item would take a position only
          // when finally written, behind every item that began after it.
          const reservedHeldTurnItemIds = new Set<TurnItemId>();
          if (recoveryService !== undefined) {
            yield* recoveryService.register({
              ...recoveryIdentity,
              inspect: Effect.gen(function* () {
                // A terminal buffered behind legitimate database work is not a stale run.
                // Only reconcile after this attempt's event consumer has stopped.
                if (!(yield* Ref.get(consumerStopped))) return { status: "active" as const };
                const turnId = (yield* Ref.get(eventRouting)).rootProviderTurnId;
                if (turnId === null) return { status: "unknown" as const };
                return yield* input.session.inspectTurn!({
                  providerThread: yield* Ref.get(latestProviderThread),
                  providerTurnId: turnId,
                });
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ThreadRecoveryService.ThreadRecoveryError({
                      threadId: input.run.threadId,
                      cause,
                    }),
                ),
              ),
              finalize: (terminal, receipt, { runtimeReleased }) =>
                guardEventReaderStartup(function* (recoveredStartup) {
                  // Subscribe before probing/finalizing so recovery buffers completions for the retained drain.
                  // Recovery rechecks the running run under its command lock; the earlier shell snapshot
                  // already blocks readers acquired after admission's first runtime snapshot.
                  const resumedSubscription = !runtimeReleased
                    ? input.session.subscribeEvents === undefined
                      ? { events: input.session.events, close: Effect.void }
                      : yield* recoveredStartup.acquire(input.session.subscribeEvents())
                    : undefined;
                  const observedAt =
                    (yield* Ref.get(terminalEvent))?.providerTurnId === terminal.providerTurnId
                      ? yield* Ref.get(terminalObservedAt)
                      : null;
                  const completedAt = observedAt ?? (yield* DateTime.now);
                  const terminalEvents = yield* providerEventIngestor
                    .normalize({
                      providerSessionId: input.providerSessionId,
                      providerInstanceId: input.run.providerInstanceId,
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      event: terminal,
                      observedAt: completedAt,
                    })
                    .pipe(Effect.onError(() => resumedSubscription?.close ?? Effect.void));
                  yield* Ref.update(
                    eventRouting,
                    (state) => routeProviderEvent(terminal, routeIdentity, state)[1],
                  );
                  yield* Ref.set(terminalEvent, terminal);
                  yield* Ref.set(terminalObservedAt, completedAt);
                  yield* Ref.set(rootTerminalSeen, true);
                  yield* Ref.set(recoveredBackgroundDrain, true);
                  yield* finalizeRootRun(
                    terminal,
                    completedAt,
                    [...receipt, ...terminalEvents],
                    runtimeReleased,
                  ).pipe(Effect.onError(() => resumedSubscription?.close ?? Effect.void));
                  if (resumedSubscription !== undefined) {
                    yield* Ref.set(activeSubscription, resumedSubscription);
                    yield* Ref.set(drainObserved, "unobserved");
                    yield* Ref.set(drainRequested, false);
                    yield* Ref.set(consumerStopped, false);
                    idleFlushClosed =
                      !(yield* Ref.get(recoveredBackgroundDrain)) &&
                      isRunOwnedSubagentTerminalStatus(terminal.status) &&
                      !childTurnsContinue(terminal);
                    yield* recoveredStartup.fork(consumeProviderEvents(resumedSubscription));
                    yield* scheduleIdleFlush;
                    // Recovery holds the source command lock. Queue the drain
                    // separately, without waiting for its ingestion under that
                    // same lock, and always start the buffered reader first.
                    yield* shouldStopProviderEventIngestion.pipe(Effect.forkDetach);
                  }
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ThreadRecoveryService.ThreadRecoveryError({
                        threadId: input.run.threadId,
                        cause,
                      }),
                  ),
                ),
            });
          }
          // Ends once the root turn and the children it drives settle. Background commands such
          // as a dev server keep this consumer alive afterwards and must not pin preview focus.
          const endPreviewActivity = yield* previewAgentActivity.begin(input.run.threadId);
          // Per-event routing and lifecycle bookkeeping share the run's tracing boundary.
          // A finished reply records its images' sizes once, so clients reserve their space on
          // first render instead of resizing rows as each asset URL arrives.
          const withMessageMediaSizes = Effect.fnUntraced(function* (
            event: ProviderAdapter.ProviderAdapterEvent,
          ) {
            if (
              event.type === "message.updated" &&
              event.message.role === "assistant" &&
              !event.message.streaming &&
              event.message.mediaSizes === undefined
            ) {
              const mediaSizes = yield* readMediaSizes(
                event.message.text,
                input.checkpointScope.cwd,
              );
              return mediaSizes === undefined
                ? event
                : { ...event, message: { ...event.message, mediaSizes } };
            }
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              !event.turnItem.streaming &&
              event.turnItem.mediaSizes === undefined
            ) {
              const mediaSizes = yield* readMediaSizes(
                event.turnItem.text,
                input.checkpointScope.cwd,
              );
              return mediaSizes === undefined
                ? event
                : { ...event, turnItem: { ...event.turnItem, mediaSizes } };
            }
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.status === "completed" &&
              event.turnItem.viewedImagePath !== undefined &&
              event.turnItem.viewedImageDimensions === undefined
            ) {
              const viewedImageDimensions = yield* readWithinDeadline(
                readViewedImageSize(event.turnItem.viewedImagePath, input.checkpointScope.cwd),
              );
              return viewedImageDimensions
                ? { ...event, turnItem: { ...event.turnItem, viewedImageDimensions } }
                : event;
            }
            return event;
          });
          const routeEvent = Effect.fnUntraced(function* (
            event: ProviderAdapter.ProviderAdapterEvent,
          ) {
            const previous = yield* Ref.get(eventRouting);
            const [accepted, routing] = routeProviderEvent(event, routeIdentity, previous);
            yield* Ref.set(eventRouting, routing);
            if (
              event.type === "subagent.updated" &&
              event.subagent.childThreadId !== null &&
              previous.ownedThreadIds.has(event.subagent.childThreadId) &&
              !routing.ownedThreadIds.has(event.subagent.childThreadId)
            ) {
              const moved = event.subagent;
              const detached = yield* Ref.modify(openRunOwnedSubagents, (current) => {
                const subagentIds = new Set([moved.id]);
                for (const subagent of current.subagents.values()) {
                  if (subagent.threadId === moved.childThreadId) subagentIds.add(subagent.id);
                }
                const childTurnItems = new Map(
                  [...current.childTurnItems].filter(
                    ([, item]) => item.threadId !== moved.childThreadId,
                  ),
                );
                const turnItems = new Map(current.turnItems);
                turnItems.delete(moved.id);
                const detachedItems = new Set(
                  [...current.childTurnItems.values(), ...current.turnItems.values()]
                    .filter(
                      (item) => item.threadId === moved.childThreadId || item.nodeId === moved.id,
                    )
                    .map((item) => item.id),
                );
                return [
                  { itemIds: detachedItems, subagentIds },
                  {
                    subagents: new Map(
                      [...current.subagents].filter(([id]) => !subagentIds.has(id)),
                    ),
                    turnItems,
                    childTurnItems,
                    nodes: new Map(
                      [...current.nodes].filter(
                        ([id, node]) => id !== moved.id && node.threadId !== moved.childThreadId,
                      ),
                    ),
                    linkedChildThreadIds: new Set(
                      [...current.linkedChildThreadIds].filter((id) => id !== moved.childThreadId),
                    ),
                  },
                ];
              });
              yield* Ref.update(
                activeChildSubagents,
                (current) =>
                  new Map(
                    [...current].filter(
                      ([id, threadId]) =>
                        !detached.subagentIds.has(id) && threadId !== moved.childThreadId,
                    ),
                  ),
              );
              yield* Ref.update(
                activeChildProviderTurns,
                (current) =>
                  new Set([...current].filter((id) => routing.ownedProviderTurns.has(id))),
              );
              for (const id of pendingBackgroundProviderTurns) {
                if (!routing.ownedProviderTurns.has(id)) {
                  pendingBackgroundProviderTurns.delete(id);
                }
              }
              // Routing now rejects the moved thread's snapshots, so none would clear its entry.
              for (const id of childSnapshotPendingWork) {
                if (!routing.ownedProviderThreadIds.has(id)) childSnapshotPendingWork.delete(id);
              }
              yield* Ref.update(
                activeBackgroundTurnItems,
                (current) => new Set([...current].filter((id) => !detached.itemIds.has(id))),
              );
            }
            return { event, accepted };
          });
          const timedRetries = new Map<string, number>();
          // Once the provider has reported the root turn ended (or the run has finalized), a transient
          // storage outage holds the stream in order instead of failing a completed turn or
          // stranding children it still tracks; after finalization, permanent write errors are skipped.
          // Untraced: wraps every delivered provider event.
          const outliveFailedWrite = Effect.fnUntraced(function* <E, R>(
            write: Effect.Effect<number, E, R>,
          ) {
            const finalized = yield* Ref.get(rootRunFinalized);
            if (!finalized && !(yield* rootTurnReportedEnded)) {
              return yield* write;
            }
            const logMessage = finalized
              ? "orchestration V2 provider event write failed after its run ended"
              : "orchestration V2 terminal event write failed";
            return yield* retryStorageUnavailable(write, logMessage).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause) && finalized,
                (cause) =>
                  Effect.logWarning(logMessage, {
                    runId: input.run.id,
                    retrying: false,
                    cause,
                  }).pipe(Effect.as(0)),
              ),
            );
          });
          // Per-event ingestion avoids adding a span for every provider snapshot.
          const storeDelivered = Effect.fnUntraced(function* (
            event: ProviderAdapter.ProviderAdapterEvent,
            deliveredEvent: ProviderAdapter.ProviderAdapterEvent,
            threadCommandLockHeld = false,
          ) {
            const rootTerminalAlreadySeen = yield* Ref.get(rootTerminalSeen);
            const isRootProviderThreadUpdate =
              event.type === "provider_thread.updated" &&
              event.providerThread.id === input.providerThread.id;
            const nativeChildTurn =
              event.type === "provider_turn.updated" &&
              event.providerTurn.providerThreadId !== input.providerThread.id;
            // A root turn may report only its turn.terminal, which the ingestor turns into its update.
            const rootProviderTurnId =
              event.type === "turn.terminal"
                ? event.providerTurnId
                : event.type === "provider_turn.updated" && !nativeChildTurn
                  ? event.providerTurn.id
                  : undefined;
            firstRootProviderTurnId ??= rootProviderTurnId;
            const observedAt =
              event.type === "turn.terminal" ? yield* Ref.get(terminalObservedAt) : null;
            const storedEvents = yield* providerEventIngestor.ingestNormalized({
              analyticsContext: nativeChildTurn
                ? {
                    ...analyticsContext,
                    origin: NATIVE_SUBAGENT_TURN_ORIGIN,
                    segment: "native_child",
                  }
                : {
                    ...analyticsContext,
                    segment:
                      rootProviderTurnId !== undefined &&
                      rootProviderTurnId !== firstRootProviderTurnId
                        ? "continuation"
                        : input.attempt.reason,
                  },
              providerSessionId: input.providerSessionId,
              providerInstanceId: input.run.providerInstanceId,
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              event: deliveredEvent,
              ...(observedAt === null ? {} : { observedAt }),
              ...(writesDelayed ? { keepLaterEnd: true } : {}),
              ...(threadCommandLockHeld ? { threadCommandLockHeld: true as const } : {}),
              ...(isRootProviderThreadUpdate
                ? rootTerminalAlreadySeen
                  ? {
                      writeIfProviderThreadOwner: {
                        providerThreadId: input.providerThread.id,
                        runId: input.run.id,
                        activeAttemptId: input.attempt.id,
                        expectedLastRunOrdinal: input.run.ordinal,
                      },
                    }
                  : {
                      writeIfRunCurrent: {
                        runId: input.run.id,
                        activeAttemptId: input.attempt.id,
                        expectedStatus: "running" as const,
                      },
                    }
                : {}),
            });
            if (
              event.type === "turn.terminal" ||
              (event.type === "turn_item.updated" && event.turnItem.type === "error")
            ) {
              for (const { event: stored } of storedEvents) {
                if (stored.type === "turn-item.updated" && stored.payload.type === "error") {
                  const cooldown = "modelCooldown" in event ? event.modelCooldown : undefined;
                  // The ingestor fills a missing reset from the hub's routes for this model.
                  const hubReset =
                    event.type === "turn.terminal" &&
                    event.status === "failed" &&
                    !event.failure.resetAt
                      ? stored.payload.failure.resetAt
                      : undefined;
                  const modelCooldown =
                    hubReset && (!cooldown?.resetAt || hubReset > cooldown.resetAt)
                      ? { resetAt: hubReset, accountResetAt: cooldown?.accountResetAt }
                      : cooldown;
                  yield* launches.observe(input.run.providerInstanceId, stored.payload, {
                    timedRetries,
                    isUsageLoginCurrent: input.session.isUsageLoginCurrent,
                    model:
                      (event.type === "turn_item.updated" && event.retryModel) ||
                      input.run.modelSelection.model,
                    rateLimited: "rateLimited" in event && event.rateLimited === true,
                    modelCooldown: modelCooldown
                      ? { ...modelCooldown, model: input.run.modelSelection.model }
                      : undefined,
                  });
                }
              }
            }
            if (
              isRootProviderThreadUpdate &&
              rootTerminalAlreadySeen &&
              storedEvents.length === 0
            ) {
              yield* Ref.set(providerThreadOwnerLost, true);
            }
            return storedEvents.length;
          });
          const ingestDelivered = (...events: Parameters<typeof storeDelivered>) =>
            outliveFailedWrite(storeDelivered(...events));
          // Routing can mark the turn ended before its final checkpoint commits. Keep the
          // snapshot available to the failed-run transaction until ingestion succeeds.
          let flushingUsage: OrchestrationV2ProviderTurn | undefined;
          const flushUsage = Effect.fnUntraced(function* (
            update: NonNullable<ReturnType<typeof usage.finish>>,
          ) {
            flushingUsage = update.providerTurn;
            yield* ingestDelivered(update, update);
            flushingUsage = undefined;
          });
          // The timer only wakes ingestion. The flush runs as an ingestion step outside any provider
          // batch, so it stays ordered with routing and snapshots, and a write has committed when
          // it returns.
          const idleFlushTicks = yield* Queue.sliding<{
            readonly type: "idle_flush";
            readonly at: number | "view";
          }>(1);
          let idleFlushWake:
            | {
                readonly at: number;
                readonly watchesUsage: boolean;
                readonly fiber: Fiber.Fiber<void>;
              }
            | undefined;
          const scheduleIdleFlush = Effect.suspend(() => {
            const at = Math.min(assistantStreaming.nextIdleFlushAt() ?? Infinity, usage.dueAt());
            const watchesUsage = usage.dueAt() !== Infinity;
            if (
              idleFlushClosed ||
              at === Infinity ||
              (idleFlushWake !== undefined &&
                idleFlushWake.at <= at &&
                (!watchesUsage || idleFlushWake.watchesUsage))
            )
              return Effect.void;
            const previous = idleFlushWake?.fiber;
            return Effect.gen(function* () {
              if (previous !== undefined) yield* Fiber.interrupt(previous);
              const now = DateTime.toEpochMillis(yield* DateTime.now);
              const timer = Effect.sleep(Duration.millis(Math.max(0, at - now))).pipe(
                Effect.as(at),
              );
              const wake = watchesUsage
                ? Effect.raceFirst(
                    timer,
                    viewers.whenViewed(input.run.threadId).pipe(Effect.as("view" as const)),
                  )
                : timer;
              const fiber = yield* wake.pipe(
                Effect.flatMap((scheduled) =>
                  Queue.offer(idleFlushTicks, { type: "idle_flush", at: scheduled }),
                ),
                Effect.asVoid,
                Effect.forkDetach,
              );
              idleFlushWake = { at, watchesUsage, fiber };
            });
          });
          const closeIdleFlush = Effect.suspend(() => {
            idleFlushClosed = true;
            const wake = idleFlushWake;
            idleFlushWake = undefined;
            return wake === undefined ? Effect.void : Fiber.interrupt(wake.fiber);
          });
          // Per-tick ingestion avoids adding a span for every idle wake.
          const flushIdleSnapshots = Effect.fnUntraced(function* (wokeAt: number | "view") {
            // A tick means its timer slept until `wokeAt`, but the wall clock can still read up
            // to a millisecond earlier; trusting it would keep the finished wake and never re-arm.
            const now = Math.max(
              DateTime.toEpochMillis(yield* DateTime.now),
              wokeAt === "view" ? 0 : wokeAt,
            );
            // Another event may have replaced this timer while the wake was queued.
            if (idleFlushWake) yield* Fiber.interrupt(idleFlushWake.fiber);
            idleFlushWake = undefined;
            if (idleFlushClosed) return;
            const pending =
              wokeAt === "view" || viewers.isViewed(input.run.threadId)
                ? usage.finish()
                : usage.takeDue(now);
            if (pending) yield* flushUsage(pending);
            const rootSettled = yield* Ref.get(rootRunFinalized);
            for (const event of assistantStreaming.takeIdleFlushes(now)) {
              // Settling the root run closed its messages; only children may still stream.
              if (rootSettled && streamedThreadId(event) === input.run.threadId) continue;
              // The held text's child may have been handed to another run since it arrived.
              if (!routeProviderEvent(event, routeIdentity, yield* Ref.get(eventRouting))[0])
                continue;
              // A failed write fails ingestion like any provider write.
              yield* ingestDelivered(event, event);
              yield* trackChildLifecycle(event, true);
            }
            yield* scheduleIdleFlush;
          });
          const ingestEvent = Effect.fnUntraced(function* ({
            event,
            accepted,
          }: {
            event: ProviderAdapter.ProviderAdapterEvent;
            accepted: boolean;
          }) {
            if (!accepted) return;
            if (event.type === "events.barrier") {
              yield* event.after;
              return;
            }
            yield* Ref.set(drainObserved, "unobserved");
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            if (event.type === "turn.terminal") {
              yield* Ref.set(terminalEvent, event);
              const endedTurn = yield* Ref.get(latestRootProviderTurn);
              // This event may have waited behind the held write of the ended turn.
              const heldSince =
                writesDelayed && endedTurn?.id === event.providerTurnId
                  ? endedTurn.completedAt
                  : null;
              yield* Ref.set(terminalObservedAt, heldSince ?? DateTime.makeUnsafe(now));
              const pending = usage.finish();
              if (pending) yield* flushUsage(pending);
            }
            if (
              event.type === "provider_turn.updated" &&
              event.providerTurn.runAttemptId === input.attempt.id &&
              event.providerTurn.providerThreadId === input.providerThread.id
            ) {
              yield* Ref.set(latestRootProviderTurn, event.providerTurn);
              // BackgroundCompactionService starts from committed running-turn usage. A held
              // threshold crossing could otherwise go unseen until the turn has ended.
              const tokenUsage = event.providerTurn.tokenUsage;
              let crossesCompactionTrigger = false;
              if (
                input.session.prepareCompaction !== undefined &&
                event.providerTurn.status === "running" &&
                tokenUsage !== undefined &&
                (yield* backgroundCompactionEnabled)
              ) {
                const nativeThreadId = (yield* Ref.get(latestProviderThread)).nativeThreadRef
                  ?.nativeId;
                const threshold =
                  tokenUsage.autoCompactThreshold ??
                  (nativeThreadId == null
                    ? undefined
                    : yield* (
                        input.session.compactionThreshold?.(nativeThreadId) ?? Effect.undefined
                      ));
                const trigger = shouldPrepareBackgroundCompaction(tokenUsage, threshold)
                  ? `${event.providerTurn.id}:${threshold}`
                  : undefined;
                crossesCompactionTrigger = trigger !== undefined && trigger !== compactionTrigger;
                compactionTrigger = trigger;
              }
              const immediate = viewers.isViewed(input.run.threadId) || crossesCompactionTrigger;
              const { flush, hold } = usage.offer(event, now, immediate);
              if (flush) yield* flushUsage(flush);
              if (hold) return yield* scheduleIdleFlush;
            }
            let storedEventCount = 0;
            const deliveredEvent = assistantStreaming.filter(event, now);
            const startedRootTurn =
              event.type === "provider_turn.updated" &&
              event.providerTurn.runAttemptId === input.attempt.id &&
              event.providerTurn.providerThreadId === input.providerThread.id &&
              !isTerminalProviderTurnStatus(event.providerTurn.status) &&
              !rootTurnOwnershipChecked
                ? event.providerTurn
                : undefined;
            const shouldStartProviderTurn = input.shouldStartProviderTurn;
            if (deliveredEvent && startedRootTurn !== undefined && shouldStartProviderTurn) {
              rootTurnOwnershipChecked = true;
              const { onPromptAccepted } = input;
              // Some providers report the turn before a send that can still be refused.
              if (onPromptAccepted && !(yield* Deferred.await(promptAccepted))) return;
              // Stop plans under this lock from stored turns. Storing the first turn and rechecking
              // the attempt under it means Stop either saw the turn or already settled the run.
              // If the read keeps failing, fail ingestion after storing the turn. The next start
              // finds the turn by its row and waits for it to stop.
              const storeTurn = Effect.all([
                ingestDelivered(event, deliveredEvent, true),
                shouldStartProviderTurn().pipe(Effect.retry({ times: 2 }), Effect.exit),
              ]);
              const [stored, ownership] = yield* threadCommands.withLock(
                input.run.threadId,
                onPromptAccepted === undefined
                  ? storeTurn
                  : eventSink.withProviderBatch(
                      Effect.tap(storeTurn, ([, ownership]) =>
                        Exit.isSuccess(ownership) && ownership.value
                          ? onPromptAccepted
                          : Effect.void,
                      ),
                    ),
              );
              storedEventCount = stored;
              if (!(yield* ownership)) {
                // Steering also supersedes an attempt. Only a recorded Stop should end its children.
                const closeSession =
                  input.session.closeSessionOnStop === true &&
                  (yield* input.loadRunInterruptReason?.() ?? Effect.undefined) !== undefined;
                yield* Effect.gen(function* () {
                  if ((yield* Ref.get(terminalEvent)) !== null) return;
                  yield* input.session.interruptTurn({
                    providerThread: yield* Ref.get(latestProviderThread),
                    providerTurnId: startedRootTurn.id,
                    ...(closeSession ? { requestRuntimeRestart: true } : {}),
                  });
                }).pipe(
                  // The run is already settled, so another Stop cannot reach this turn.
                  Effect.retry({ times: 2, schedule: Schedule.spaced("15 seconds") }),
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    (cause) =>
                      Effect.logWarning(
                        "orchestration V2 failed to interrupt a provider turn that started after Stop",
                        { runId: input.run.id, cause },
                      ),
                  ),
                  Effect.forkIn(scope),
                );
              } else if (
                input.run.restartContinuationOfRunId !== undefined &&
                startedRootTurn.status === "running"
              ) {
                yield* Effect.logInfo("orchestration-v2.restart-continuation.started", {
                  threadId: input.run.threadId,
                  sourceRunId: input.run.restartContinuationOfRunId,
                  runId: input.run.id,
                });
              }
            } else if (deliveredEvent) {
              storedEventCount = yield* ingestDelivered(event, deliveredEvent);
            } else if (
              event.type === "turn_item.updated" &&
              (event.turnItem.type === "assistant_message" ||
                event.turnItem.type === "reasoning") &&
              event.turnItem.streaming &&
              !reservedHeldTurnItemIds.has(event.turnItem.id)
            ) {
              yield* outliveFailedWrite(
                turnItemPositions.allocate({
                  threadId: event.turnItem.threadId,
                  turnItemId: event.turnItem.id,
                  runId: event.turnItem.runId,
                }),
              );
              reservedHeldTurnItemIds.add(event.turnItem.id);
            }
            if (event.type === "provider_thread.updated") {
              if (event.providerThread.id === input.providerThread.id && storedEventCount > 0) {
                yield* Ref.set(latestProviderThread, event.providerThread);
                rootSnapshotPendingWork =
                  event.pendingBackgroundWork === true ||
                  (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
              } else if (event.providerThread.id !== input.providerThread.id) {
                if (event.pendingBackgroundWork === true) {
                  childSnapshotPendingWork.add(event.providerThread.id);
                } else if (event.pendingBackgroundWork === false) {
                  childSnapshotPendingWork.delete(event.providerThread.id);
                }
              }
            }
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.providerTurnId === (yield* Ref.get(eventRouting)).rootProviderTurnId
            ) {
              yield* Ref.update(latestTurnItemOrdinal, (current) =>
                Math.max(current, event.turnItem.ordinal),
              );
            }
            if (event.type === "turn.terminal") {
              yield* Ref.set(rootTerminalSeen, true);
              yield* launches.finish(input.attempt.id, event.status === "completed");
              yield* finalizeRootRun(
                event,
                (yield* Ref.get(terminalObservedAt)) ?? DateTime.makeUnsafe(now),
              );
            }
            if (event.type === "background_work.updated") {
              if (event.pending) {
                pendingBackgroundProviderTurns.add(event.providerTurnId);
              } else {
                pendingBackgroundProviderTurns.delete(event.providerTurnId);
              }
            }
            yield* trackChildLifecycle(event, deliveredEvent !== null);
            yield* scheduleIdleFlush;
          });
          const consumeProviderEvents = (
            eventSubscription: ProviderAdapter.ProviderAdapterEventSubscription,
          ): Effect.Effect<void, RunExecutionIngestError> =>
            eventSink
              .consumeProviderEvents(
                eventSubscription.events.pipe(
                  Stream.chunks,
                  Stream.tap(() => Queue.offer(eventArrivals, undefined)),
                  Stream.flattenArray,
                  // Merge the provider's chunks before image reads split them into events, so an
                  // idle wake cannot interrupt a group of final snapshots already in flight.
                  Stream.merge(Stream.fromQueue(idleFlushTicks), { haltStrategy: "left" }),
                  Stream.mapEffect((event) =>
                    Effect.gen(function* () {
                      return event.type === "idle_flush"
                        ? event
                        : yield* withMessageMediaSizes(event);
                    }),
                  ),
                ),
                (event) =>
                  (event.type === "idle_flush"
                    ? flushIdleSnapshots(event.at)
                    : Effect.gen(function* () {
                        yield* ingestEvent(yield* routeEvent(event));
                      })
                  ).pipe(
                    Effect.catchCause((cause) =>
                      Ref.get(rootRunFinalized).pipe(
                        Effect.flatMap((finalized) =>
                          finalized && !Cause.hasInterruptsOnly(cause)
                            ? Effect.logWarning(
                                "Post-terminal background event could not be recorded; retaining its reader",
                                { runId: input.run.id, cause },
                              ).pipe(Effect.andThen(Ref.set(recoveredBackgroundDrain, true)))
                            : Effect.failCause(cause),
                        ),
                      ),
                    ),
                    Effect.mapError((cause) =>
                      isRunExecutionIngestError(cause)
                        ? cause
                        : new RunExecutionIngestError({ runId: input.run.id, cause }),
                    ),
                  ),
                Effect.gen(function* () {
                  if (yield* agentTurnsSettled) yield* endPreviewActivity;
                  return yield* shouldStopProviderEventIngestion;
                }).pipe(
                  Effect.mapError(
                    (cause) => new RunExecutionIngestError({ runId: input.run.id, cause }),
                  ),
                ),
                // A streamed snapshot the filter will hold back writes nothing, so it stays out of
                // the shared commit. Only a hint: ingestion decides again when the snapshot runs.
                // Untraced: it runs for every snapshot.
                Effect.fnUntraced(function* (
                  event: ProviderAdapter.ProviderAdapterEvent | { readonly type: "idle_flush" },
                ) {
                  if (event.type === "idle_flush") return false;
                  // A write that may be held must not hold the shared commit with it.
                  if (yield* rootTurnReportedEnded) return false;
                  // Tool lifecycles commit as worker mutations. Waiting on the stream's
                  // earlier items here also keeps starts and completions in order.
                  if (event.type === "node.updated" && event.node.kind === "tool_call")
                    return false;
                  if (event.type === "turn_item.updated") {
                    if (
                      processBoundToolCallTypes.has(event.turnItem.type) &&
                      (isSettledTurnItemStatus(event.turnItem.status) ||
                        !(yield* Ref.get(activeBackgroundTurnItems)).has(event.turnItem.id))
                    )
                      return false;
                    // Completing an inherited item revokes its route. A later replay must not
                    // coalesce away that transition when unrelated snapshots no longer intervene.
                    if (
                      inheritedBackgroundTurnItemsById.has(event.turnItem.id) &&
                      isSettledTurnItemStatus(event.turnItem.status)
                    )
                      return false;
                    // The first held snapshot of a turn item still reserves its position.
                    if (!reservedHeldTurnItemIds.has(event.turnItem.id)) return true;
                  }
                  return !assistantStreaming.holds(
                    event,
                    DateTime.toEpochMillis(yield* DateTime.now),
                  );
                }),
                { threadId: input.run.threadId, delegated: isDelegatedAppThread(input.appThread) },
                // Message and turn-item ingestion takes thread locks. Waiting for those inside a
                // batch deadlocks commands that hold a thread lock while awaiting the commit barrier.
                (event) => event.type === "node.updated" || event.type === "plan.updated",
              )
              .pipe(
                Effect.mapError((cause) =>
                  isRunExecutionIngestError(cause)
                    ? cause
                    : new RunExecutionIngestError({ runId: input.run.id, cause }),
                ),
                Effect.ensuring(closeIdleFlush),
                Effect.flatMap(() =>
                  Effect.gen(function* () {
                    const terminal = yield* Ref.get(terminalEvent);
                    if (terminal === null) {
                      if (recoveryService === undefined) {
                        return yield* new RunExecutionIngestError({
                          runId: input.run.id,
                          cause: new ProviderAdapter.ProviderAdapterEventStreamError({
                            driver: input.providerThread.driver,
                            providerSessionId: input.providerSessionId,
                            raisedByT3: true,
                            cause: "Provider event stream ended without a root terminal.",
                          }),
                        });
                      }
                      // Recovery can keep the run open after its launch observation ends.
                      yield* launches.finish(input.attempt.id, false);
                      yield* Ref.set(consumerStopped, true);
                      yield* markSuspect;
                      return;
                    }
                    yield* finalizeRootRun(
                      terminal,
                      (yield* Ref.get(terminalObservedAt)) ?? (yield* DateTime.now),
                    );
                  }),
                ),
                Effect.catchCauseIf(
                  (cause) => recoveryService !== undefined || !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.gen(function* () {
                      const terminal = yield* Ref.get(terminalEvent);
                      if (!Cause.hasInterruptsOnly(cause)) {
                        yield* launches.finish(input.attempt.id, terminal?.status === "completed");
                      }
                      const failureObservedAt = yield* DateTime.now;
                      const completedAt = (yield* Ref.get(terminalObservedAt)) ?? failureObservedAt;
                      const routing = yield* Ref.get(eventRouting);
                      const rootProviderTurn = yield* Ref.get(latestRootProviderTurn);
                      const squashed = Cause.squash(cause);
                      // An exclusive session closes when its thread detaches, and no terminal
                      // follows. The process is gone, so a handoff settles here with no interrupt.
                      if (
                        isRunExecutionIngestError(squashed) &&
                        isProviderEventStreamError(squashed.cause) &&
                        squashed.cause.detachedThreadId === input.run.threadId &&
                        (yield* workspaceHandedOff)
                      ) {
                        const handedOff = yield* finalizeRootRun(
                          {
                            type: "turn.terminal",
                            driver: input.providerThread.driver,
                            providerThreadId: input.providerThread.id,
                            providerTurnId: routing.rootProviderTurnId ?? failedProviderTurnId,
                            runOrdinal: input.run.ordinal,
                            status: "interrupted",
                            failure: null,
                            threadDisposition: "reusable",
                          },
                          failureObservedAt,
                          undefined,
                          false,
                          rootProviderTurn === null ||
                            isTerminalProviderTurnStatus(rootProviderTurn.status)
                            ? undefined
                            : {
                                ...rootProviderTurn,
                                status: "interrupted",
                                completedAt: failureObservedAt,
                              },
                        ).pipe(
                          Effect.as(true),
                          Effect.catchCauseIf(
                            (settleCause) => !Cause.hasInterruptsOnly(settleCause),
                            (settleCause) =>
                              Effect.logWarning(
                                "orchestration V2 failed to settle a run after its workspace handoff",
                                { runId: input.run.id, cause: settleCause },
                              ).pipe(Effect.as(false)),
                          ),
                        );
                        if (handedOff) {
                          // Any other open tools died with the process.
                          yield* endWorkLostAfterRootRun(failureObservedAt);
                          return;
                        }
                      }
                      // An adapter fails its stream when its runtime is gone. A failed write, or a session T3
                      // released or saw end, leaves work that can still report or that the releaser settles.
                      const runtimeLost =
                        isRunExecutionIngestError(squashed) &&
                        isProviderEventStreamError(squashed.cause) &&
                        squashed.cause.raisedByT3 !== true;
                      const recoveryEffect =
                        recoveryService !== undefined && Cause.hasInterruptsOnly(cause)
                          ? recoveryService.completed(recoveryIdentity)
                          : recoveryService !== undefined
                            ? Ref.get(rootRunFinalized).pipe(
                                Effect.flatMap((finalized) =>
                                  finalized
                                    ? Effect.logWarning(
                                        "Post-terminal provider event ingestion failed",
                                        {
                                          runId: input.run.id,
                                          cause,
                                        },
                                      ).pipe(
                                        Effect.andThen(
                                          runtimeLost
                                            ? endWorkLostAfterRootRun(failureObservedAt)
                                            : Effect.void,
                                        ),
                                      )
                                    : Effect.logWarning(
                                        "Provider event recording stopped; retaining the attempt for recovery",
                                        { runId: input.run.id, cause },
                                      ).pipe(
                                        Effect.andThen(Ref.set(consumerStopped, true)),
                                        Effect.andThen(markSuspect),
                                      ),
                                ),
                              )
                            : Effect.gen(function* () {
                                yield* Effect.logWarning(
                                  "orchestration V2 provider event ingestion failed",
                                  {
                                    runId: input.run.id,
                                    cause,
                                  },
                                );
                                if (yield* Ref.get(rootRunFinalized)) {
                                  if (runtimeLost)
                                    yield* endWorkLostAfterRootRun(failureObservedAt);
                                  return;
                                }
                                const providerThread = yield* Ref.get(latestProviderThread);
                                const routing = yield* Ref.get(eventRouting);
                                const latestTurn = yield* Ref.get(latestRootProviderTurn);
                                // A terminal provider update can omit counters and rely on the preceding write.
                                const rootProviderTurn =
                                  flushingUsage?.tokenUsage &&
                                  latestTurn?.id === flushingUsage.id &&
                                  !latestTurn.tokenUsage
                                    ? { ...latestTurn, tokenUsage: flushingUsage.tokenUsage }
                                    : latestTurn;
                                const rootTerminalPersisted = yield* Ref.get(rootTerminalSeen);
                                const pendingTurn = flushingUsage ?? usage.finish()?.providerTurn;
                                // The turn the provider ended, when its stored row may still be running.
                                const endedTurn =
                                  terminal === null
                                    ? null
                                    : pendingTurn?.id === terminal.providerTurnId
                                      ? pendingTurn
                                      : !rootTerminalPersisted &&
                                          rootProviderTurn?.id === terminal.providerTurnId &&
                                          !isTerminalProviderTurnStatus(rootProviderTurn.status)
                                        ? rootProviderTurn
                                        : null;
                                // Stop background work too; the failed consumer cannot persist terminal events.
                                const abandonedProviderTurn =
                                  routing.rootProviderTurnId !== null && !routing.rootTurnEnded
                                    ? yield* input.session
                                        .interruptTurn({
                                          providerThread,
                                          providerTurnId: routing.rootProviderTurnId,
                                          requestRuntimeRestart: true,
                                        })
                                        .pipe(
                                          Effect.as(true),
                                          // A closing adapter's fiber can exit interrupted without interrupting this consumer.
                                          Effect.catchCause((interruptCause) =>
                                            Effect.logWarning(
                                              "orchestration V2 failed to interrupt turn after ingestion failure",
                                              { runId: input.run.id, cause: interruptCause },
                                            ).pipe(Effect.as(false)),
                                          ),
                                          Effect.map((interrupted) => {
                                            // Replay even a snapshot that superseded held counters before its
                                            // write failed. A failed interrupt must leave a live turn retryable.
                                            if (
                                              !interrupted ||
                                              rootProviderTurn === null ||
                                              isTerminalProviderTurnStatus(rootProviderTurn.status)
                                            ) {
                                              return rootProviderTurn;
                                            }
                                            return {
                                              ...rootProviderTurn,
                                              status: "interrupted" as const,
                                              completedAt: failureObservedAt,
                                            };
                                          }),
                                        )
                                    : terminal !== null && endedTurn !== null
                                      ? {
                                          ...endedTurn,
                                          status: terminal.status,
                                          completedAt,
                                          ...(terminal.promptDropped
                                            ? { promptDropped: true as const }
                                            : {}),
                                        }
                                      : null;
                                const latestItemOrdinal = yield* Ref.get(latestTurnItemOrdinal);
                                const openSubagents = yield* Ref.get(openRunOwnedSubagents);
                                const droppedPrompt =
                                  terminal?.promptDropped === true ||
                                  rootProviderTurn?.promptDropped === true;
                                const recoveredHandoffs =
                                  droppedPrompt && input.loadDroppedInlineHandoffs !== undefined
                                    ? yield* input.loadDroppedInlineHandoffs()
                                    : undefined;
                                const lostToolCalls = runtimeLost
                                  ? yield* loadLostRootToolCalls.pipe(
                                      Effect.catchCauseIf(
                                        (loadCause) => !Cause.hasInterruptsOnly(loadCause),
                                        (loadCause) =>
                                          Effect.logWarning(
                                            "orchestration V2 failed to read tool calls lost with the provider runtime",
                                            { runId: input.run.id, cause: loadCause },
                                          ).pipe(Effect.as([])),
                                      ),
                                    )
                                  : [];
                                let nextRetryWarningAt = failureObservedAt;
                                const failedTerminal = makeFailedTerminalEvent(
                                  makeProviderFailure({
                                    cause: squashed,
                                    message:
                                      knownProviderFailureMessage(squashed) ??
                                      userFacingDatabaseErrorMessage(squashed),
                                    class: "unknown",
                                  }),
                                  latestItemOrdinal + 1,
                                );
                                const settledTerminal = {
                                  ...(terminal ?? failedTerminal),
                                  ...(droppedPrompt ? { promptDropped: true as const } : {}),
                                };
                                const writeFailedRun = (snapshot: typeof abandonedProviderTurn) =>
                                  writeFinalRunEvents({
                                    run: input.run,
                                    rootNode: input.rootNode,
                                    checkpointScope: input.checkpointScope,
                                    providerThread,
                                    attempt: input.attempt,
                                    writeIfRunCurrent: {
                                      activeAttemptId: input.attempt.id,
                                      expectedStatus: "running",
                                    },
                                    openRunOwnedSubagents: openSubagents,
                                    // The subscription closes, so no child can settle later even when the root reported success.
                                    openRunOwnedSubagentsTerminal: failedTerminal,
                                    ...(snapshot === null
                                      ? {}
                                      : { abandonedProviderTurn: snapshot }),
                                    ...(recoveredHandoffs === undefined
                                      ? {}
                                      : { restoredHandoffs: recoveredHandoffs }),
                                    lostToolCalls,
                                    completedAt,
                                    terminal: settledTerminal,
                                    failureItemPersisted:
                                      terminal !== null &&
                                      terminal.status === "failed" &&
                                      rootTerminalPersisted,
                                    refreshAfterTurn,
                                  });
                                yield* writeFailedRun(abandonedProviderTurn).pipe(
                                  // A unique violation repeats on every retry, and the turn snapshot is the one
                                  // row keyed by provider data: settle without it, and stop if that still collides.
                                  Effect.catchCauseIf(
                                    (writeCause) =>
                                      abandonedProviderTurn !== null &&
                                      hasUniqueViolation(writeCause),
                                    () => writeFailedRun(null),
                                  ),
                                  // Storage failures can be defects; retry both failure channels.
                                  Effect.catchCause((writeCause) =>
                                    Effect.gen(function* () {
                                      if (Cause.hasInterruptsOnly(writeCause)) {
                                        return yield* Effect.failCause(writeCause);
                                      }
                                      const now = yield* DateTime.now;
                                      if (
                                        DateTime.isGreaterThanOrEqualTo(now, nextRetryWarningAt)
                                      ) {
                                        yield* Effect.logWarning(
                                          "orchestration V2 run failure finalization retry",
                                          {
                                            runId: input.run.id,
                                            attemptId: input.attempt.id,
                                            cause: writeCause,
                                          },
                                        );
                                        // Persistent storage failures must not flood the same disk.
                                        nextRetryWarningAt = DateTime.add(now, { minutes: 10 });
                                      }
                                      return yield* Effect.fail(writeCause);
                                    }),
                                  ),
                                  // oxlint-disable-next-line t3code/no-unbounded-retry -- a failed run must reach its terminal write; forked in the service scope, so only shutdown ends it
                                  Effect.retry({
                                    schedule: Schedule.exponential("1 second").pipe(
                                      Schedule.modifyDelay(({ duration }) =>
                                        Effect.succeed(
                                          Duration.min(duration, Duration.seconds(30)),
                                        ),
                                      ),
                                    ),
                                    while: (failure) =>
                                      !(Cause.isCause(failure) && hasUniqueViolation(failure)),
                                  }),
                                  // Startup may cancel the consumer and fail its own terminal
                                  // write. Only service shutdown or the atomic gate ends recovery.
                                  Effect.forkIn(scope),
                                  Effect.flatMap(Fiber.join),
                                  Effect.asVoid,
                                );
                              }).pipe(
                                Effect.mapError(
                                  (cause) =>
                                    new RunExecutionIngestError({ runId: input.run.id, cause }),
                                ),
                              );
                      return yield* recoveryEffect;
                    }),
                ),
                Effect.ensuring(
                  Effect.gen(function* () {
                    if (!(yield* Ref.get(rootRunFinalized))) return;
                    // Startup recovery owns intentional server shutdown: it
                    // cancels the saved work and records the next-turn note.
                    // A stale subscription ending normally after unexpected
                    // release still needs the guarded settlement below.
                    if (yield* input.session.isShuttingDown ?? Effect.succeed(false)) return;
                    const terminal = yield* Ref.get(terminalEvent);
                    if (terminal === null) return;
                    const inspection = yield* (
                      input.session.inspectTurn?.({
                        providerThread: yield* Ref.get(latestProviderThread),
                        providerTurnId: terminal.providerTurnId,
                      }) ?? Effect.succeed({ status: "unknown" as const })
                    ).pipe(Effect.catchCause(() => Effect.succeed({ status: "unknown" as const })));
                    yield* settleRecoveredBackground(
                      inspection.status === "released" ||
                        (inspection.status === "terminal" && inspection.runtimeReleased === true),
                    );
                  }).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Recovered background projection could not settle", {
                        runId: input.run.id,
                        cause,
                      }),
                    ),
                  ),
                ),
                Effect.ensuring(endPreviewActivity),
                Effect.ensuring(eventSubscription.close),
                Effect.mapError((cause) =>
                  isRunExecutionIngestError(cause)
                    ? cause
                    : new RunExecutionIngestError({ runId: input.run.id, cause }),
                ),
              );
          const providerEventFiber = yield* startup.fork(consumeProviderEvents(eventSubscription));

          // A provider turn is a sign that the session is still alive. Keep
          // its already-issued MCP credential valid even when the agent goes
          // a long time between browser-tool calls.
          const touchMcpCredential = McpSessionRegistry.touchActiveMcpThread(
            input.run.threadId,
          ).pipe(
            Effect.ignoreCause({
              log: true,
              message: "Failed to refresh MCP credential liveness.",
            }),
          );
          yield* touchMcpCredential;
          const appContext = yield* McpAppModelContext.forProvider(
            mcpAppModelContext,
            input.run.threadId,
          );
          const providerThread = yield* loadProviderThread;
          yield* Ref.update(latestProviderThread, (latest) =>
            latest === input.providerThread ? providerThread : latest,
          );
          // Check after the context read: ingestion can settle the run while
          // it awaits. A failed ownership read fails the start below.
          const shouldStart =
            input.shouldStartProviderTurn === undefined
              ? Exit.succeed(true)
              : yield* Effect.exit(input.shouldStartProviderTurn());
          if (Exit.isSuccess(shouldStart) && !shouldStart.value) {
            yield* startup.stop;
            yield* input.onMessageDelivery?.(false) ?? Effect.void;
            return;
          }

          const turnInput = {
            appThread: input.appThread,
            threadId: input.run.threadId,
            runId: input.run.id,
            runOrdinal: input.run.ordinal,
            providerTurnOrdinal: input.providerTurnOrdinal,
            ...(input.nativeThreadHasTurns === undefined
              ? {}
              : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
            ...(input.run.restartContinuationOfRunId === undefined
              ? {}
              : {
                  restartContinuationOfRunId: input.run.restartContinuationOfRunId,
                }),
            attemptId: input.attemptId,
            rootNodeId: input.rootNode.id,
            providerThread,
            message: input.message,
            modelSelection: input.modelSelection,
            runtimePolicy: input.runtimePolicy,
            ...(input.appOwnedTaskPrompt === undefined
              ? {}
              : { appOwnedTaskPrompt: input.appOwnedTaskPrompt }),
            ...(appContext.length === 0 ? {} : { appContext }),
            ...(input.readLatestProviderTurnOrdinal === undefined
              ? {}
              : { readLatestProviderTurnOrdinal: input.readLatestProviderTurnOrdinal }),
          };

          const compact =
            input.message.attachments.length === 0 &&
            input.message.text.trim().toLowerCase() === "/compact";
          const { message: _message, ...resumeInput } = turnInput;
          const startTurn =
            input.resume === true
              ? (input.session.resumeTurn?.({
                  ...resumeInput,
                  messageId: input.message.messageId,
                }) ??
                Effect.andThen(
                  input.onMessageDelivery?.(false) ?? Effect.void,
                  Effect.fail(
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: input.session.driver,
                      threadId: input.run.threadId,
                      providerThreadId: input.providerThread.id,
                      runId: input.run.id,
                      cause: new ProviderAdapter.ProviderResumeUnsupportedError({
                        driver: input.session.driver,
                        providerThreadId: input.providerThread.id,
                      }),
                    }),
                  ),
                ))
              : compact
                ? (input.session.compactThread?.(turnInput) ??
                  Effect.andThen(
                    input.onMessageDelivery?.(false) ?? Effect.void,
                    Effect.fail(
                      new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: input.session.driver,
                        threadId: input.run.threadId,
                        providerThreadId: input.providerThread.id,
                        runId: input.run.id,
                        cause: new ProviderAdapter.ProviderCompactionUnsupportedError({
                          driver: input.session.driver,
                          providerThreadId: input.providerThread.id,
                        }),
                      }),
                    ),
                  ))
                : input.session
                    .startTurn(turnInput)
                    .pipe(
                      Effect.catch((error) =>
                        input.recoverLostNativeSession === undefined
                          ? Effect.fail(error)
                          : input
                              .recoverLostNativeSession(turnInput, error)
                              .pipe(
                                Effect.flatMap((recovered) =>
                                  recovered === undefined
                                    ? Effect.fail(error)
                                    : Ref.set(latestProviderThread, recovered),
                                ),
                              ),
                      ),
                    );
          yield* Effect.andThen(
            shouldStart.pipe(
              Effect.tapError(() => input.onMessageDelivery?.(false) ?? Effect.void),
            ),
            startTurn,
          ).pipe(
            // An interrupted send may have arrived, so only an error counts as a refusal.
            Effect.onExit((exit) =>
              Deferred.succeed(
                promptAccepted,
                Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause),
              ),
            ),
            Effect.tap(() => launches.accepted(input.attempt.id)),
            Effect.tap(() => input.onMessageDelivery?.(true) ?? Effect.void),
            // Wait for acceptance so abandoned startup cannot leave a refresher
            // on the already-detached ingestion fiber.
            Effect.tap(() =>
              Fiber.await(providerEventFiber).pipe(
                Effect.raceFirst(touchMcpCredential.pipe(Effect.delay("1 hour"), Effect.forever)),
                Effect.forkDetach,
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("orchestration V2 provider turn start failed", {
                runId: input.run.id,
                cause,
              }).pipe(
                Effect.andThen(launches.finish(input.attempt.id, false)),
                Effect.andThen(startup.stop),
                Effect.andThen(Ref.get(latestProviderThread)),
                Effect.flatMap((providerThread) =>
                  Ref.get(latestTurnItemOrdinal).pipe(
                    Effect.flatMap((latestItemOrdinal) =>
                      Ref.get(openRunOwnedSubagents).pipe(
                        Effect.flatMap((openSubagents) =>
                          writeFinalRunEvents({
                            run: input.run,
                            rootNode: input.rootNode,
                            checkpointScope: input.checkpointScope,
                            providerThread,
                            attempt: input.attempt,
                            writeIfRunCurrent: {
                              activeAttemptId: input.attempt.id,
                              expectedStatus: "running",
                            },
                            openRunOwnedSubagents: openSubagents,
                            terminal: makeFailedTerminalEvent(
                              makeProviderFailure({
                                cause: Cause.squash(cause),
                                class: Exit.isFailure(shouldStart) ? "unknown" : "provider_error",
                              }),
                              latestItemOrdinal + 1,
                            ),
                            failureItemPersisted: false,
                            refreshAfterTurn,
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
                Effect.mapError(
                  (writeCause) =>
                    new RunExecutionStartError({
                      commandId: input.commandId,
                      runId: input.run.id,
                      cause: { start: cause, write: writeCause },
                    }),
                ),
              ),
            ),
          );
        });
      }),
    } satisfies RunExecutionServiceV2Shape);
  }),
);
// Acquisition and consumer handoff must install their failure cleanup before
// becoming interruptible. Successful startup transfers ownership to the reader;
// failed startup joins its interruption before releasing ingestion evidence.
function guardEventReaderStartup<Y extends Effect.Effect<unknown, unknown, unknown>, A>(
  start: (guard: {
    stop: Effect.Effect<void>;
    acquire: <E, R>(
      subscription: Effect.Effect<ProviderAdapter.ProviderAdapterEventSubscription, E, R>,
    ) => Effect.Effect<ProviderAdapter.ProviderAdapterEventSubscription, E, R>;
    fork: <E, R>(
      consumer: Effect.Effect<void, E, R>,
    ) => Effect.Effect<Fiber.Fiber<void, E>, never, R>;
  }) => Generator<Y, A, never>,
) {
  return Effect.suspend(() => {
    let close: Effect.Effect<void> = Effect.void;
    let interrupt: Effect.Effect<void> = Effect.void;
    // A fiber interrupted before its first evaluation never installs its own
    // ensuring(close), so startup must also close explicitly after joining it.
    const stop = Effect.suspend(() => interrupt.pipe(Effect.andThen(close)));
    return Effect.gen(() =>
      start({
        stop,
        acquire: (subscription) =>
          subscription.pipe(
            Effect.tap((reader) =>
              Effect.sync(() => {
                close = reader.close;
              }),
            ),
            Effect.uninterruptible,
          ),
        fork: (consumer) =>
          consumer.pipe(
            Effect.interruptible,
            Effect.forkDetach({ startImmediately: true }),
            Effect.tap((fiber) =>
              Effect.sync(() => {
                interrupt = Fiber.interrupt(fiber);
              }),
            ),
            Effect.uninterruptible,
          ),
      }),
    ).pipe(Effect.onError(() => stop));
  });
}
