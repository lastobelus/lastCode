import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId, ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { GitCommandError } from "@t3tools/contracts/git";
import { type VcsError, VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SuspensionRegistry from "../workspace/WorktreeSuspensionRegistry.ts";
import { withProjectRootLease } from "../workspace/projectRootLease.ts";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as EventStore from "../persistence/OrchestrationEventStore.ts";
import * as Terminal from "../terminal/Manager.ts";
import * as Vcs from "../vcs/VcsDriverRegistry.ts";
import * as LegacyImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Projection from "./ProjectionStore.ts";
import * as Project from "./ProjectStore.ts";
import * as Sessions from "./ProviderSessionManager.ts";
import * as PreviewHosting from "../preview/Hosting.ts";
import * as Threads from "./ThreadManagementService.ts";
import * as Cleanup from "./WorktreeCleanupService.ts";
import { OrchestratorDispatchError, type OrchestratorV2Error } from "./Orchestrator.ts";

type CleanupUpdate = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.worktree-cleanup.update" }
>;

const now = "2026-10-02T00:00:00.000Z";
const pending = (id: string, repositoryRoot = "/work/repo"): OrchestrationV2AppThread =>
  ({
    id: ThreadId.make(id),
    deletedAt: now,
    worktreePath: `/work/${id}`,
    worktreeCleanup: {
      status: "deleting",
      repositoryRoot,
      worktreePath: `/work/${id}`,
      startedAt: now,
    },
  }) as unknown as OrchestrationV2AppThread;

const makeHarness = Effect.fn(function* (
  initial: ReadonlyArray<OrchestrationV2AppThread>,
  remove?: (path: string) => Effect.Effect<void, GitCommandError>,
  beforeUpdate?: (command: CleanupUpdate) => Effect.Effect<void, OrchestratorV2Error>,
  resolve?: (cwd: string) => Effect.Effect<Vcs.VcsDriverHandle, VcsError>,
  removePreviews?: (
    threadId: ThreadId,
    append: (value: string) => Effect.Effect<void>,
  ) => Effect.Effect<void, PreviewHosting.PreviewHostingError | Terminal.TerminalError>,
  protectedPreviewPaths: ReadonlyArray<string> = [],
  protection: Effect.Effect<
    string | null,
    SuspensionRegistry.SuspensionRegistryError
  > = Effect.succeed(null),
  beforeThreadOwners: Effect.Effect<void> = Effect.void,
) {
  const state = yield* Ref.make(initial);
  const timeline = yield* Ref.make<ReadonlyArray<string>>([]);
  const projectRoots = yield* Ref.make<ReadonlyArray<OrchestrationProjectShell>>([]);
  const historicalOwners = yield* Ref.make<ReadonlyArray<LegacyImporter.LegacyV1WorktreeOwner>>([]);
  const updates = yield* Ref.make<ReadonlyArray<CleanupUpdate>>([]);
  const append = (value: string) => Ref.update(timeline, (values) => [...values, value]);
  const getThread = (threadId: ThreadId) =>
    Ref.get(state).pipe(Effect.map((rows) => rows.find((row) => row.id === threadId)!));
  const layer = Cleanup.layer.pipe(
    Layer.provide(
      Layer.mock(SuspensionRegistry.WorktreeSuspensionRegistry)({
        root: "/test/saved-workspaces",
        automaticProtection: () => protection,
        list: Effect.succeed([]),
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Projection.ProjectionStoreV2)({
          getThread,
          getWorktreeCleanupThreads: Ref.get(state).pipe(
            Effect.map((rows) => rows.filter((row) => row.worktreeCleanup != null)),
          ),
          getThreadRecords: ((threadId: ThreadId) =>
            getThread(threadId).pipe(
              Effect.map((thread) => ({
                thread,
                providerSessions: [{ id: ProviderSessionId.make(`session:${threadId}`) }],
              })),
            )) as Projection.ProjectionStoreV2Shape["getThreadRecords"],
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 2,
              snapshotSequence: 0,
              threads: [],
              archivedThreads: [],
            }),
          getThreadWorktreePaths: () => beforeThreadOwners.pipe(Effect.as([])),
        }),
        Layer.mock(Project.ProjectStoreV2)({ listShells: () => Ref.get(projectRoots) }),
        Layer.mock(Threads.ThreadManagementService)({
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "thread.worktree-cleanup.update")
                return yield* Effect.die("Unexpected command.");
              const current = yield* getThread(command.threadId);
              assert.deepStrictEqual(current.worktreeCleanup, command.expectedCleanup);
              yield* Ref.update(updates, (commands) => [...commands, command]);
              if (beforeUpdate !== undefined) yield* beforeUpdate(command);
              yield* append(`persist:${command.threadId}:${command.cleanup?.status ?? "complete"}`);
              yield* Ref.update(state, (rows) =>
                rows.map((row) =>
                  row.id === command.threadId ? { ...row, worktreeCleanup: command.cleanup } : row,
                ),
              );
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(Sessions.ProviderSessionManagerV2)({
          teardownThread: ({ threadId }) => append(`detach:${threadId}`),
        }),
        Layer.mock(PreviewHosting.PreviewHosting)({
          launch: () => Effect.die("Unexpected preview launch"),
          recover: () => Effect.die("Unexpected preview recovery"),
          list: () => Effect.succeed([]),
          ownsTerminal: () => Effect.succeed(false),
          removeThread: (threadId) =>
            removePreviews === undefined
              ? Effect.void
              : removePreviews(ThreadId.make(threadId), append),
          protectedWorkspacePaths: () => Effect.succeed(protectedPreviewPaths),
        }),
        Layer.mock(Terminal.TerminalManager)({
          close: ({ threadId }) => append(`terminal:${threadId}`),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          removeWorktree: ({ path, allowMissing, force }) =>
            Effect.gen(function* () {
              assert.equal(allowMissing, true);
              assert.equal(force, true);
              yield* append(`remove:${path}`);
              if (remove !== undefined) yield* remove(path);
            }),
        }),
        Layer.mock(EventStore.OrchestrationEventStore)({
          eventLogId: "worktree-cleanup-test",
          holdsCursor: ({ eventLogId }) => eventLogId === undefined,
        }),
        FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) }),
        Layer.mock(Vcs.VcsDriverRegistry)({
          resolve: ({ cwd }) =>
            resolve === undefined
              ? Effect.succeed({
                  kind: "git",
                  repository: { metadataPath: ".git" },
                } as unknown as Vcs.VcsDriverHandle)
              : resolve(cwd),
        }),
        Layer.mock(LegacyImporter.LegacyV1ThreadImporter)({
          worktreeOwners: Ref.get(historicalOwners),
          reconcileShells: append("import").pipe(
            Effect.as({ importedThreadCount: 0, importedMessageCount: 0 }),
          ),
        }),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { state, timeline, projectRoots, updates, historicalOwners, layer };
});

it.effect(
  "reads current historical owner protection without scheduling deletion or hydrating transcripts",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);
      yield* Effect.gen(function* () {
        const service = yield* Cleanup.WorktreeCleanupService;
        const owner = {
          threadId: "legacy-owner",
          projectId: "missing-project",
          branch: "old-branch",
          worktreePath: "/example/worktrees/old",
        };
        yield* Ref.set(harness.historicalOwners, [owner]);
        assert.deepStrictEqual(yield* service.historicalWorktreeOwners, [owner]);
        yield* Ref.set(harness.historicalOwners, []);
        assert.deepStrictEqual(yield* service.historicalWorktreeOwners, []);
        assert.deepStrictEqual(yield* Ref.get(harness.timeline), []);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("retries completion persistence with the same command before advancing the queue", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    let failOnce = true;
    const harness = yield* makeHarness(
      [pending("receipt-first"), pending("receipt-next")],
      undefined,
      (command) =>
        Effect.gen(function* () {
          if (command.threadId !== "receipt-first" || command.cleanup !== null || !failOnce) return;
          failOnce = false;
          yield* Deferred.succeed(failed, undefined);
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Transient persistence failure.",
          });
        }),
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* Deferred.await(failed);
      assert.isFalse((yield* Ref.get(harness.timeline)).includes("remove:/work/receipt-next"));
      yield* TestClock.adjust("1 second");
      yield* service.drain;
      const attempts = (yield* Ref.get(harness.updates)).filter(
        (command) => command.threadId === "receipt-first",
      );
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0]!.commandId, attempts[1]!.commandId);
      const entries = yield* Ref.get(harness.timeline);
      assert.equal(entries.filter((entry) => entry === "remove:/work/receipt-first").length, 1);
      assert.isTrue(
        entries.indexOf("persist:receipt-first:complete") <
          entries.indexOf("remove:/work/receipt-next"),
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("resumes tombstones and persists completion after provider teardown and removal", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness([pending("resume")]);
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      yield* service.reconcile;
      yield* service.drain;
      assert.deepStrictEqual(yield* Ref.get(harness.timeline), [
        "import",
        "detach:resume",
        "terminal:resume",
        "remove:/work/resume",
        "persist:resume:complete",
        "import",
      ]);
      assert.equal((yield* Ref.get(harness.state))[0]!.worktreeCleanup, null);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect.each(["held", "catalog-unavailable"] as const)(
  "retains worktree data before teardown when %s",
  (reason) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [pending("retained")],
        undefined,
        undefined,
        undefined,
        undefined,
        [],
        reason === "held"
          ? Effect.succeed("Keep workspace is enabled.")
          : Effect.fail(new SuspensionRegistry.SuspensionRegistryError({ operation: "read" })),
      );
      yield* Effect.gen(function* () {
        const service = yield* Cleanup.WorktreeCleanupService;
        yield* service.reconcile;
        yield* service.drain;
        const timeline = yield* Ref.get(harness.timeline);
        assert.isFalse(
          timeline.some(
            (entry) =>
              entry.startsWith("remove:") ||
              entry.startsWith("terminal:") ||
              entry.startsWith("detach:"),
          ),
        );
        assert.equal((yield* Ref.get(harness.state))[0]?.worktreeCleanup?.status, "failed");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.scoped),
);

it.effect("removes preview leases before closing terminals and deleting a worktree", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(
      [pending("preview-order")],
      undefined,
      undefined,
      undefined,
      (threadId, append) => append(`preview:${threadId}`),
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      assert.deepStrictEqual(yield* Ref.get(harness.timeline), [
        "import",
        "preview:preview-order",
        "detach:preview-order",
        "terminal:preview-order",
        "remove:/work/preview-order",
        "persist:preview-order:complete",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("does not close terminals or remove a worktree when preview cleanup fails", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(
      [pending("preview-stop-failed")],
      undefined,
      undefined,
      undefined,
      (threadId, append) =>
        append(`preview:${threadId}`).pipe(
          Effect.andThen(
            Effect.fail(
              new PreviewHosting.PreviewHostingError({
                operation: "persist",
                statePath: "/state/preview-hosting.json",
                cause: new Error("preview terminal did not stop"),
              }),
            ),
          ),
        ),
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      assert.deepStrictEqual(yield* Ref.get(harness.timeline), [
        "import",
        "preview:preview-stop-failed",
        "persist:preview-stop-failed:failed",
      ]);
      assert.equal((yield* Ref.get(harness.state))[0]!.worktreeCleanup?.status, "failed");
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("retains a worktree that still contains another thread's preview", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(
      [pending("preview-shared-worktree")],
      undefined,
      undefined,
      undefined,
      undefined,
      ["/work/preview-shared-worktree/src"],
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      const entries = yield* Ref.get(harness.timeline);
      assert.isTrue(entries.includes("detach:preview-shared-worktree"));
      assert.isTrue(entries.includes("terminal:preview-shared-worktree"));
      assert.isFalse(entries.includes("remove:/work/preview-shared-worktree"));
      assert.equal((yield* Ref.get(harness.state))[0]!.worktreeCleanup?.status, "failed");
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("persists removal failures and refuses a worktree that became a project root", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness([pending("protected")]);
    yield* Ref.set(harness.projectRoots, [
      { workspaceRoot: "/work/protected" } as OrchestrationProjectShell,
    ]);
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      const cleanup = (yield* Ref.get(harness.state))[0]!.worktreeCleanup;
      assert.equal(cleanup?.status, "failed");
      assert.isFalse(
        (yield* Ref.get(harness.timeline)).some((entry) => entry.startsWith("remove:")),
      );
      yield* service.reconcile;
      yield* service.drain;
      assert.equal(
        (yield* Ref.get(harness.timeline)).filter((entry) => entry.startsWith("detach:")).length,
        1,
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("retains a worktree containing a registered project root", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness([pending("nested-project")]);
    yield* Ref.set(harness.projectRoots, [
      { workspaceRoot: "/work/nested-project/src" } as OrchestrationProjectShell,
    ]);
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      assert.equal((yield* Ref.get(harness.state))[0]!.worktreeCleanup?.status, "failed");
      assert.isFalse((yield* Ref.get(harness.timeline)).includes("remove:/work/nested-project"));
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("retains a worktree containing an aliased missing project root", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-project-root-" });
    const root = yield* fs.realPath(temporary);
    const worktree = path.join(root, "checkout");
    const alias = path.join(root, "alias");
    yield* fs.makeDirectory(worktree);
    yield* fs.symlink(worktree, alias);
    const thread = pending("alias-project");
    const harness = yield* makeHarness([
      {
        ...thread,
        worktreePath: worktree,
        worktreeCleanup: { ...thread.worktreeCleanup!, worktreePath: worktree },
      },
    ]);
    yield* Ref.set(harness.projectRoots, [
      { workspaceRoot: path.join(alias, "missing") } as OrchestrationProjectShell,
    ]);
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      assert.equal((yield* Ref.get(harness.state))[0]!.worktreeCleanup?.status, "failed");
      assert.isFalse((yield* Ref.get(harness.timeline)).includes(`remove:${worktree}`));
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("rechecks recovery protection under the project-root lease before removal", () =>
  Effect.gen(function* () {
    const held = yield* Deferred.make<void>();
    const checked = yield* Deferred.make<void>();
    const reserved = yield* Deferred.make<void>();
    let checks = 0;
    let hasReservation = false;
    const harness = yield* makeHarness(
      [pending("nested-recovery")],
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      Effect.gen(function* () {
        checks++;
        const result = hasReservation ? "A nested recovery is reserved." : null;
        if (checks === 2) {
          yield* Deferred.succeed(checked, undefined);
          yield* Deferred.await(reserved);
        }
        return result;
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      const recovery = yield* withProjectRootLease(
        Effect.gen(function* () {
          yield* Deferred.succeed(held, undefined);
          yield* Deferred.await(checked);
          hasReservation = true;
          yield* Deferred.succeed(reserved, undefined);
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      yield* service.reconcile;
      yield* Fiber.join(recovery);
      yield* service.drain;
      assert.equal((yield* Ref.get(harness.state))[0]!.worktreeCleanup?.status, "failed");
      assert.isFalse((yield* Ref.get(harness.timeline)).includes("remove:/work/nested-recovery"));
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("rechecks project roots after a competing registration finishes", () =>
  Effect.gen(function* () {
    const registrationHeld = yield* Deferred.make<void>();
    const finishRegistration = yield* Deferred.make<void>();
    const ownersReached = yield* Deferred.make<void>();
    const registered = yield* Deferred.make<void>();
    const harness = yield* makeHarness(
      [pending("registration-first")],
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      Effect.succeed(null),
      Deferred.succeed(ownersReached, undefined).pipe(Effect.andThen(Deferred.await(registered))),
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      const registration = yield* withProjectRootLease(
        Effect.gen(function* () {
          yield* Deferred.succeed(registrationHeld, undefined);
          yield* Deferred.await(finishRegistration);
          yield* Ref.set(harness.projectRoots, [
            { workspaceRoot: "/work/registration-first/src" } as OrchestrationProjectShell,
          ]);
          yield* Deferred.succeed(registered, undefined);
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(registrationHeld);
      yield* service.reconcile;
      yield* Deferred.await(ownersReached);
      yield* Deferred.succeed(finishRegistration, undefined);
      yield* Fiber.join(registration);
      yield* service.drain;
      assert.equal((yield* Ref.get(harness.state))[0]!.worktreeCleanup?.status, "failed");
      assert.isFalse(
        (yield* Ref.get(harness.timeline)).includes("remove:/work/registration-first"),
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("holds the project-root lease through worktree removal", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const registered = yield* Deferred.make<boolean>();
    let removed = false;
    let registrationEntered = false;
    const harness = yield* makeHarness([pending("removal-first")], () =>
      Effect.gen(function* () {
        yield* Effect.forkIn(
          withProjectRootLease(
            Effect.gen(function* () {
              registrationEntered = true;
              yield* Deferred.succeed(registered, removed);
            }),
          ),
          scope,
          { startImmediately: true },
        );
        assert.isFalse(registrationEntered);
        removed = true;
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* service.drain;
      assert.isTrue(yield* Deferred.await(registered));
      assert.isNull((yield* Ref.get(harness.state))[0]!.worktreeCleanup);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("keeps one repository's queue ordered while another reaches cleanup", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const otherReady = yield* Deferred.make<void>();
    const harness = yield* makeHarness(
      [pending("first"), pending("second"), pending("other", "/work/other-repo")],
      (path) =>
        path === "/work/first"
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      undefined,
      undefined,
      (threadId) =>
        threadId === "other"
          ? Deferred.succeed(otherReady, undefined).pipe(Effect.asVoid)
          : Effect.void,
    );
    yield* Ref.set(harness.projectRoots, [{ workspaceRoot: "/work" } as OrchestrationProjectShell]);
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* Deferred.await(entered);
      yield* Deferred.await(otherReady);
      assert.isFalse((yield* Ref.get(harness.timeline)).includes("remove:/work/second"));
      const drain = yield* service.drain.pipe(Effect.forkChild);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drain);
      const entries = yield* Ref.get(harness.timeline);
      assert.isTrue(entries.includes("remove:/work/other"));
      assert.isTrue(
        entries.indexOf("persist:first:complete") < entries.indexOf("remove:/work/second"),
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("fails repository discovery without creating an alias removal queue", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const second = pending("alias-second", "/work/repo-alias");
    let failResolve = true;
    const harness = yield* makeHarness(
      [pending("alias-first"), second],
      (path) =>
        path === "/work/alias-first"
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      undefined,
      (cwd) =>
        cwd === "/work/repo-alias" && failResolve
          ? Effect.fail(
              new VcsUnsupportedOperationError({
                operation: "resolve",
                kind: "git",
                detail: "Temporary repository discovery failure.",
              }),
            )
          : Effect.succeed({
              kind: "git",
              repository: { metadataPath: "/work/common/.git" },
            } as unknown as Vcs.VcsDriverHandle),
    );
    yield* Effect.gen(function* () {
      const service = yield* Cleanup.WorktreeCleanupService;
      yield* service.reconcile;
      yield* Deferred.await(entered);
      assert.equal((yield* Ref.get(harness.state))[1]!.worktreeCleanup?.status, "failed");
      assert.isFalse((yield* Ref.get(harness.timeline)).includes("remove:/work/alias-second"));
      yield* Deferred.succeed(release, undefined);
      yield* service.drain;
      failResolve = false;
      yield* Ref.update(harness.state, (rows) =>
        rows.map((row) => (row.id === second.id ? second : row)),
      );
      yield* service.reconcile;
      yield* service.drain;
      const entries = yield* Ref.get(harness.timeline);
      assert.isTrue(
        entries.indexOf("persist:alias-first:complete") <
          entries.indexOf("remove:/work/alias-second"),
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);
