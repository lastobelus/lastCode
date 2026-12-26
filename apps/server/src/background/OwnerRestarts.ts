import {
  CommandId,
  GitRefName,
  MessageId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import {
  OwnerRestartError,
  type OwnerRestartArmInput,
  type OwnerRestartSummary,
  type OwnerRestartUpdateInput,
} from "@t3tools/contracts/ownerRestart";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import { UpdateDrainAdmissionError, UpdateDrainError } from "@t3tools/contracts/updateDrain";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { OwnerRestartCommit } from "../orchestration-v2/OwnerRestartCommit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OwnerActivity from "./OwnerActivity.ts";

const Launch = Schema.Struct({
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  workspacePath: TrimmedNonEmptyString,
  trackedWorkspacePaths: Schema.Array(TrimmedNonEmptyString),
  toolOverrides: Schema.optionalKey(ThreadToolOverrides),
  linkOrigin: Schema.optionalKey(OrchestrationV2LinkOrigin),
});
const decodeLaunch = Schema.decodeUnknownEffect(Schema.fromJsonString(Launch));
const encodeLaunch = Schema.encodeEffect(Schema.fromJsonString(Launch));
const decodeTrackedFolders = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ProjectTrackedFolder)),
);
const sameLaunch = Schema.toEquivalence(Launch);
const decodeSource = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const InstancesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeInstances = Schema.decodeUnknownSync(InstancesJson);
const encodeInstances = Schema.encodeEffect(InstancesJson);
const isOwnerRestartError = Schema.is(OwnerRestartError);
const isDrainAdmissionError = Schema.is(
  Schema.Union([UpdateDrainAdmissionError, UpdateDrainError]),
);

interface RestartRow {
  readonly id: string;
  readonly source_thread_id: string;
  readonly target_thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly launch_json: string;
  readonly required_instances_json: string;
  readonly requested_at_ms: number;
  readonly approved_revision: number | null;
  readonly generation: number;
  readonly state: OwnerRestartSummary["state"];
}

const isPending = (row: RestartRow) => row.state === "waiting" || row.state === "approved";
const summary = (row: RestartRow): OwnerRestartSummary => ({
  id: row.id,
  sourceThreadId: ThreadId.make(row.source_thread_id),
  targetThreadId: ThreadId.make(row.target_thread_id),
  title: row.title,
  ...(isPending(row) ? { prompt: row.prompt } : {}),
  requestedAtMs: row.requested_at_ms,
  state: row.state,
  requiredInstances: decodeInstances(row.required_instances_json),
});

export class OwnerRestarts extends Context.Service<
  OwnerRestarts,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<OwnerRestartSummary>, OwnerRestartError>;
    readonly arm: (
      input: OwnerRestartArmInput,
    ) => Effect.Effect<OwnerRestartSummary, OwnerRestartError>;
    readonly update: (
      input: OwnerRestartUpdateInput,
    ) => Effect.Effect<OwnerRestartSummary, OwnerRestartError>;
  }
>()("t3/background/OwnerRestarts") {}

const failure = (message: string) => new OwnerRestartError({ message });
const mapFailure = (message: string) =>
  Effect.mapError((cause: unknown) => (isOwnerRestartError(cause) ? cause : failure(message)));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const activity = yield* OwnerActivity.OwnerActivity;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const scheduler = yield* Scheduler.Scheduler;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;

  const find = (id: string) =>
    sql<RestartRow>`SELECT * FROM owner_restarts WHERE id = ${id}`.pipe(
      Effect.map((rows) => rows[0]),
    );
  // Use the writer's current projection so policy and workspace checks share the launch transaction.
  const sourceLaunch = Effect.fn("OwnerRestarts.sourceLaunch")(function* (id: string) {
    const [row] = yield* sql<{
      payload_json: string;
      workspace_root: string;
      tracked_folders_json: string | null;
    }>`
      SELECT source.payload_json, project.workspace_root, project.tracked_folders_json
      FROM orchestration_v2_projection_threads AS source
      JOIN projection_projects AS project ON project.project_id = source.project_id
      WHERE source.thread_id = ${id}
        AND source.deleted_at IS NULL AND source.archived_at IS NULL
        AND project.deleted_at IS NULL AND project.archived_at IS NULL
    `;
    if (row === undefined) return undefined;
    const source = yield* decodeSource(row.payload_json);
    if (
      source.archivePending?.status === "stopping" ||
      source.lineage.sideChat === true ||
      source.groupThread === true ||
      source.handoff?.state === "departing" ||
      source.handoff?.state === "departed"
    )
      return undefined;
    const folders = yield* decodeTrackedFolders(row.tracked_folders_json ?? "[]");
    return {
      projectId: source.projectId,
      launch: {
        modelSelection: source.modelSelection,
        runtimeMode: source.runtimeMode,
        interactionMode: source.interactionMode,
        branch: source.branch,
        worktreePath: source.worktreePath,
        workspacePath: source.worktreePath ?? row.workspace_root,
        trackedWorkspacePaths: folders.map(({ path }) => path).toSorted(),
        ...(source.toolOverrides === undefined ? {} : { toolOverrides: source.toolOverrides }),
        ...(source.linkOrigin === undefined ? {} : { linkOrigin: source.linkOrigin }),
      },
    };
  });

  const stillApplies = Effect.fn("OwnerRestarts.stillApplies")(function* (row: RestartRow) {
    const source = yield* sourceLaunch(row.source_thread_id);
    return (
      source !== undefined &&
      source.projectId === row.project_id &&
      sameLaunch(source.launch, yield* decodeLaunch(row.launch_json))
    );
  });

  const cancel = (id: string) =>
    sql`UPDATE owner_restarts SET state = 'cancelled', prompt = '', launch_json = ''
      WHERE id = ${id} AND state IN ('waiting', 'approved')`;

  const arm: OwnerRestarts["Service"]["arm"] = Effect.fn("OwnerRestarts.arm")(function* (input) {
    const id = yield* random.uuidV4();
    const threadId = ThreadId.make(yield* random.uuidV4());
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const snapshot = yield* activity.status();
        const requiredInstances = [...new Set(input.requiredInstances)];
        if (!snapshot.enabled || requiredInstances.length === 0) {
          return yield* failure(
            "Enable owner activity and select the clients this restart must wait for.",
          );
        }
        if (
          requiredInstances.some(
            (id) => !snapshot.instances.some((instance) => instance.instanceId === id),
          )
        ) {
          return yield* failure("Refresh the client list and choose reporting clients.");
        }
        const source = yield* sourceLaunch(input.sourceThreadId);
        if (source === undefined)
          return yield* failure("Choose an active conversation to restart.");
        const [pending] = yield* sql<RestartRow>`
          SELECT * FROM owner_restarts WHERE source_thread_id = ${input.sourceThreadId}
            AND state IN ('waiting', 'approved') LIMIT 1
        `;
        if (pending !== undefined) {
          if (pending.generation === snapshot.generation) {
            return yield* failure("This conversation already has a pending restart.");
          }
          yield* cancel(pending.id);
        }
        const encoded = yield* encodeLaunch(source.launch);
        const instancesJson = yield* encodeInstances(requiredInstances);
        const now = yield* Clock.currentTimeMillis;
        const [row] = yield* sql<RestartRow>`
          INSERT INTO owner_restarts VALUES (
            ${id}, ${input.sourceThreadId}, ${threadId}, ${source.projectId}, ${input.title}, ${input.prompt},
            ${encoded}, ${instancesJson}, ${now}, NULL, ${snapshot.generation},
            'waiting'
          ) RETURNING *
        `;
        return summary(row!);
      }),
    );
  }, mapFailure("Could not arm the restart."));

  const list: OwnerRestarts["Service"]["list"] = Effect.fn("OwnerRestarts.list")(function* () {
    const rows = yield* sql<RestartRow>`
      SELECT * FROM owner_restarts WHERE state IN ('waiting', 'approved')
      UNION ALL
      SELECT * FROM (
        SELECT * FROM owner_restarts WHERE state NOT IN ('waiting', 'approved')
        ORDER BY requested_at_ms DESC LIMIT 100
      )
    `;
    return rows
      .toSorted(
        (left, right) =>
          Number(isPending(right)) - Number(isPending(left)) ||
          right.requested_at_ms - left.requested_at_ms,
      )
      .map(summary);
  }, mapFailure("Could not read the restart list."));

  const eligible = Effect.fn("OwnerRestarts.eligible")(function* (row: RestartRow) {
    if (row.state === "approved") {
      const current = yield* activity.status();
      return (
        current.enabled &&
        current.generation === row.generation &&
        current.revision === row.approved_revision
      );
    }
    if (row.state !== "waiting") return false;
    return yield* activity.canProceed(
      decodeInstances(row.required_instances_json),
      row.requested_at_ms,
      row.generation,
    );
  });

  const start = Effect.fn("OwnerRestarts.start")(function* (row: RestartRow) {
    const {
      workspacePath: _workspacePath,
      trackedWorkspacePaths: _trackedWorkspacePaths,
      ...config
    } = yield* decodeLaunch(row.launch_json);
    const commandId = CommandId.make(`owner-restart:${row.id}`);
    const projectId = ProjectId.make(row.project_id);
    const threadId = ThreadId.make(row.target_thread_id);
    const sourceThreadId = ThreadId.make(row.source_thread_id);
    let deferred = false;
    const consume = Effect.gen(function* () {
      const current = yield* find(row.id);
      if (current === undefined || !(yield* eligible(current)) || !(yield* stillApplies(current))) {
        deferred = true;
        return false;
      }
      yield* sql`UPDATE owner_restarts SET state = 'launched', prompt = '', launch_json = ''
        WHERE id = ${row.id}`;
      return true;
    });
    const withProviderPolicy = <A, E, R>(commit: Effect.Effect<A, E, R>) =>
      settings.withSettingsSnapshot<A, E | OwnerRestartError, R>((current) =>
        resolveProjectProviderInstanceEnabled(current, projectId, config.modelSelection.instanceId)
          ? commit
          : Effect.fail(failure("The provider is no longer enabled for this project.")),
      );
    const message = {
      messageId: MessageId.make(`owner-restart:${row.id}:prompt`),
      text: row.prompt,
      attachments: [],
    };
    yield* threads
      .dispatchLaunch({
        claim: {
          ...config,
          type: "thread.create",
          commandId,
          threadId,
          projectId,
          title: row.title,
          titleRenamed: true,
          initialMessage: message,
          createdBy: "agent",
          creationSource: "server",
          creatorThreadId: sourceThreadId,
          groupedUnderThreadId: sourceThreadId,
        },
        initialMessage: {
          ...message,
          type: "message.dispatch",
          commandId: CommandId.make(`owner-restart:${row.id}:initial`),
          threadId,
          modelSelection: config.modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        },
      })
      .pipe(
        Effect.provideService(OwnerRestartCommit, {
          commandId,
          threadId,
          withProviderPolicy,
          consume,
        }),
        Effect.catch((cause) =>
          deferred ||
          (cause._tag === "OrchestratorDispatchError" && isDrainAdmissionError(cause.cause))
            ? Effect.void
            : sql`UPDATE owner_restarts SET state = 'failed', prompt = '', launch_json = ''
               WHERE id = ${row.id} AND state IN ('waiting', 'approved')`.pipe(
                Effect.andThen(
                  Effect.logWarning("Could not launch an owner restart", {
                    restartId: row.id,
                    cause,
                  }),
                ),
              ),
        ),
      );
  });

  const update: OwnerRestarts["Service"]["update"] = Effect.fn("OwnerRestarts.update")(function* (
    input,
  ) {
    const updated = yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* find(input.id);
        if (current === undefined) return yield* failure("This restart does not exist.");
        if (!isPending(current)) return current;
        if (input.action === "cancel") {
          yield* cancel(input.id);
          return { ...current, state: "cancelled" } as const;
        }
        const snapshot = yield* activity.status();
        if (!snapshot.enabled || current.generation !== snapshot.generation) {
          return yield* failure("The activity settings changed. Arm a new restart to continue.");
        }
        if (!(yield* stillApplies(current))) {
          yield* cancel(input.id);
          return { ...current, state: "cancelled" } as const;
        }
        const [approved] = yield* sql<RestartRow>`
          UPDATE owner_restarts SET state = 'approved', approved_revision = ${snapshot.revision}
          WHERE id = ${input.id} RETURNING *
        `;
        return approved!;
      }),
    );
    if (input.action === "approve" && updated.state === "approved") {
      yield* start(updated);
      return summary((yield* find(updated.id)) ?? updated);
    }
    return summary(updated);
  }, mapFailure("Could not update the restart."));

  const tick = Effect.gen(function* () {
    const rows = yield* sql<RestartRow>`
      SELECT * FROM owner_restarts WHERE state IN ('waiting', 'approved') ORDER BY requested_at_ms
    `;
    if (rows.length === 0) return;
    const snapshot = yield* activity.status();
    for (const row of rows) {
      if (
        !snapshot.enabled ||
        row.generation !== snapshot.generation ||
        !(yield* stillApplies(row))
      ) {
        yield* cancel(row.id);
      } else if (row.state === "approved" && row.approved_revision !== snapshot.revision) {
        yield* sql`
          UPDATE owner_restarts SET state = 'waiting', approved_revision = NULL
          WHERE id = ${row.id} AND state = 'approved' AND approved_revision = ${row.approved_revision}
        `;
      } else if (yield* eligible(row)) {
        yield* start(row);
      }
    }
  });
  yield* scheduler.register("owner-restarts", tick);
  return OwnerRestarts.of({ list, arm, update });
});

export const layer = Layer.effect(OwnerRestarts, make);
