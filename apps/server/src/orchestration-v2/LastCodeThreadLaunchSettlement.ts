import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  SettleThreadLaunchError,
  type SettleThreadLaunchInput,
  type SettleThreadLaunchResult,
} from "@t3tools/contracts/threadLaunchSettlement";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";

import type { CommandReceiptStoreV2Shape } from "./CommandReceiptStore.ts";
import type { EventStoreV2Shape } from "./EventStore.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import type { ProjectStoreV2 } from "./ProjectStore.ts";

export type SettleThreadLaunch = (
  input: SettleThreadLaunchInput,
  localEnvironmentId: EnvironmentId,
) => Effect.Effect<SettleThreadLaunchResult, SettleThreadLaunchError>;

export function makeSettleThreadLaunch({
  sql,
  commandReceipts,
  eventStore,
  projectionStore,
  projectStore,
}: {
  sql: SqlClient.SqlClient;
  commandReceipts: CommandReceiptStoreV2Shape;
  eventStore: EventStoreV2Shape;
  projectionStore: ProjectionStoreV2Shape;
  projectStore: ProjectStoreV2["Service"];
}): SettleThreadLaunch {
  return Effect.fn("LastCodeThreadLaunchSettlement.settle")(function* (
    input: SettleThreadLaunchInput,
    localEnvironmentId: EnvironmentId,
  ) {
    const { commandId, threadId, projectId, environmentId } = input;
    if (environmentId !== localEnvironmentId) {
      return yield* new SettleThreadLaunchError({
        message: "Launch belongs to another environment.",
      });
    }
    const prefix = `bridge:${threadId}:`;
    if (!commandId.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(commandId.slice(prefix.length))) {
      return yield* new SettleThreadLaunchError({
        message: "Invalid bridge launch command identity.",
      });
    }

    const conflict = () =>
      new SettleThreadLaunchError({ message: "The reserved launch could not be matched." });
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [cancelled] = yield* sql<{
            readonly commandId: string;
            readonly projectId: string;
            readonly environmentId: string;
          }>`
          SELECT command_id AS "commandId", project_id AS "projectId", environment_id AS "environmentId"
          FROM lastcode_thread_launch_cancellations WHERE thread_id = ${threadId}
        `;
          if (cancelled !== undefined) {
            if (
              cancelled.commandId !== commandId ||
              cancelled.projectId !== projectId ||
              cancelled.environmentId !== environmentId
            )
              return yield* conflict();
            return { ...input, state: "cancelled" } satisfies SettleThreadLaunchResult;
          }

          const project = yield* projectStore.get(projectId);
          if (Option.isNone(project)) {
            return yield* new SettleThreadLaunchError({ message: "Launch project was not found." });
          }
          const receipt = Option.getOrUndefined(yield* commandReceipts.getByCommandId(commandId));
          if (
            receipt === undefined
              ? Option.isSome(yield* commandReceipts.getProjectByCommandId(commandId))
              : receipt.commandType !== "thread.create" || receipt.threadId !== threadId
          )
            return yield* conflict();

          const thread = yield* projectionStore.findThread(threadId);
          if (receipt?.status === "accepted") {
            if (
              thread === null ||
              thread.id !== threadId ||
              thread.projectId !== projectId ||
              thread.deletedAt !== null ||
              thread.handoff?.state === "departing" ||
              thread.handoff?.state === "departed" ||
              receipt.error !== null
            )
              return yield* conflict();
            const events = yield* eventStore
              .read({ threadId, eventType: "thread.created", limit: 2 })
              .pipe(Stream.runCollect);
            const [created] = events;
            if (
              events.length !== 1 ||
              created?.commandId !== commandId ||
              created.sequence > receipt.resultSequence ||
              created.event.type !== "thread.created" ||
              created.event.payload.id !== threadId ||
              created.event.payload.projectId !== projectId
            )
              return yield* conflict();
            return { ...input, state: "created" } satisfies SettleThreadLaunchResult;
          }

          if (thread !== null) return yield* conflict();
          const history = yield* sql`
          SELECT 1 FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
          UNION ALL
          SELECT 1 FROM orchestration_command_receipts
            WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId} AND status != 'rejected'
          UNION ALL
          SELECT 1 FROM projection_threads WHERE thread_id = ${threadId}
          LIMIT 1
        `;
          if (history.length > 0) return yield* conflict();

          yield* sql`
          INSERT INTO lastcode_thread_launch_cancellations (thread_id, command_id, project_id, environment_id)
          VALUES (${threadId}, ${commandId}, ${projectId}, ${environmentId})
        `;
          return { ...input, state: "cancelled" } satisfies SettleThreadLaunchResult;
        }),
      )
      .pipe(
        Effect.catchIf(
          (cause) => cause._tag !== "SettleThreadLaunchError",
          (cause) =>
            Effect.logWarning("Could not settle bridge thread launch", cause).pipe(
              Effect.andThen(
                new SettleThreadLaunchError({ message: "Could not settle the launch." }),
              ),
            ),
        ),
      );
  });
}
