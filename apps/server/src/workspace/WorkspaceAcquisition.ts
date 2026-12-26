import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  resolveWorkspaceLeaseRoot,
  withSharedWorkspaceLease,
  withWorkspaceLease,
} from "./workspaceLease.ts";

export class WorkspaceUnavailableError extends Schema.TaggedError<WorkspaceUnavailableError>()(
  "WorkspaceUnavailableError",
  {
    reason: Schema.Literals([
      "busy",
      "blocked",
      "discarded",
      "snapshot-unavailable",
      "owner-changed",
      "destination-occupied",
      "permission-denied",
    ]),
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "busy":
        return "The workspace is being saved or restored. Try again when it finishes.";
      case "discarded":
        return "The saved workspace was discarded. Create a fresh worktree to continue.";
      case "snapshot-unavailable":
        return this.detail === undefined
          ? "The saved workspace cannot be verified. Its recovery data has been retained."
          : `${this.detail} Recovery data has been retained. Review the workspace's repository and ownership before retrying.`;
      case "owner-changed":
        return "Workspace ownership changed. Review the saved workspace before continuing.";
      case "destination-occupied":
        return "The restore destination is occupied. Choose another managed location.";
      case "permission-denied":
        return "This connection cannot restore the workspace.";
      case "blocked":
        return "The workspace needs recovery before commands can run.";
    }
  }
}

export interface WorkspaceAcquisitionInput {
  readonly path: string;
  readonly threadId?: ThreadId;
  readonly purpose:
    | "provider"
    | "terminal"
    | "action"
    | "setup"
    | "preview"
    | "git"
    | "git-mutation"
    | "checkpoint"
    | "file-write"
    | "editor";
}

export interface AcquiredWorkspace {
  readonly path: string;
  readonly branch: string | null;
  readonly restored: boolean;
}

type AcquireWorkspace = (
  input: WorkspaceAcquisitionInput,
) => Effect.Effect<AcquiredWorkspace, WorkspaceUnavailableError>;

type WorkspaceLeaseMode = "shared" | "exclusive";

interface WorkspaceAcquisitionOptions<E, R> {
  readonly exclusive?: boolean;
  readonly requiresExclusive?: (workspace: AcquiredWorkspace) => Effect.Effect<boolean, E, R>;
}

type WithAcquiredWorkspace = <A, E, R, CheckError = never, CheckContext = never>(
  input: WorkspaceAcquisitionInput,
  use: (workspace: AcquiredWorkspace, mode: WorkspaceLeaseMode) => Effect.Effect<A, E, R>,
  options?: WorkspaceAcquisitionOptions<CheckError, CheckContext>,
) => Effect.Effect<A, WorkspaceUnavailableError | E | CheckError, R | CheckContext>;

interface WorkspaceAcquisitionLeases {
  readonly tryActive: (
    input: WorkspaceAcquisitionInput,
    workspaceRoot: string,
  ) => Effect.Effect<AcquiredWorkspace | null, WorkspaceUnavailableError>;
  readonly withExclusive?: <A, E, R>(
    input: WorkspaceAcquisitionInput,
    use: (workspace: AcquiredWorkspace) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, WorkspaceUnavailableError | E, R>;
}

export class WorkspaceAcquisition extends Context.Service<
  WorkspaceAcquisition,
  {
    readonly acquire: AcquireWorkspace;
    readonly withAcquiredWorkspace: WithAcquiredWorkspace;
    readonly install: (
      handler: AcquireWorkspace,
      leases?: WorkspaceAcquisitionLeases,
    ) => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceAcquisition") {}

const make = Effect.gen(function* () {
  // The recovery service needs orchestration, whose provider services also acquire
  // workspaces. This port breaks that construction cycle without admitting work
  // before the application has installed its durable recovery handler.
  const handler = yield* Deferred.make<{
    readonly acquire: AcquireWorkspace;
    readonly leases: WorkspaceAcquisitionLeases | undefined;
  }>();
  const acquire = Effect.fn("WorkspaceAcquisition.acquire")(function* (
    input: WorkspaceAcquisitionInput,
  ) {
    return yield* (yield* Deferred.await(handler)).acquire(input);
  });
  const runWithAcquiredWorkspace: WithAcquiredWorkspace = Effect.fn(
    "WorkspaceAcquisition.withAcquiredWorkspace",
  )(function* <A, E, R, CheckError, CheckContext>(
    input: WorkspaceAcquisitionInput,
    use: (workspace: AcquiredWorkspace, mode: WorkspaceLeaseMode) => Effect.Effect<A, E, R>,
    options?: WorkspaceAcquisitionOptions<CheckError, CheckContext>,
  ) {
    const { acquire, leases } = yield* Deferred.await(handler);
    if (options?.exclusive !== true && leases !== undefined) {
      const shared = yield* withSharedWorkspaceLease(input.path, (root) =>
        Effect.gen(function* () {
          const workspace = yield* leases.tryActive(input, root);
          if (
            workspace === null ||
            (yield* resolveWorkspaceLeaseRoot(workspace.path)) !== root ||
            (yield* options?.requiresExclusive?.(workspace) ?? Effect.succeed(false))
          )
            return Option.none<A>();
          return Option.some(yield* use(workspace, "shared"));
        }),
      );
      if (Option.isSome(shared)) return shared.value;
    }

    // A shared attempt ends before recovery takes an exclusive lease. Hold the
    // requested path and the acquired path through the caller's operation.
    const useExclusive = (workspace: AcquiredWorkspace) =>
      withWorkspaceLease(
        workspace.path,
        Effect.suspend(() => use(workspace, "exclusive")),
      );
    return yield* withWorkspaceLease(
      input.path,
      leases?.withExclusive?.(input, useExclusive) ??
        acquire(input).pipe(Effect.flatMap(useExclusive)),
    );
  });
  const install = Effect.fn("WorkspaceAcquisition.install")(function* (
    acquire: AcquireWorkspace,
    leases?: WorkspaceAcquisitionLeases,
  ) {
    yield* Deferred.succeed(handler, { acquire, leases });
  });
  return WorkspaceAcquisition.of({
    acquire,
    withAcquiredWorkspace: runWithAcquiredWorkspace,
    install,
  });
});

/** Acquire and use a workspace within one lease scope. */
export const withAcquiredWorkspace = <A, E, R, CheckError = never, CheckContext = never>(
  service: WorkspaceAcquisition["Service"],
  input: WorkspaceAcquisitionInput,
  use: (workspace: AcquiredWorkspace, mode: WorkspaceLeaseMode) => Effect.Effect<A, E, R>,
  options?: WorkspaceAcquisitionOptions<CheckError, CheckContext>,
): Effect.Effect<A, WorkspaceUnavailableError | E | CheckError, R | CheckContext> =>
  service.withAcquiredWorkspace(input, use, options);

export const layer = Layer.effect(WorkspaceAcquisition, make);
