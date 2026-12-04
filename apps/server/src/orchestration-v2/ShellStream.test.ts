import { describe, expect, it } from "@effect/vitest";
import type {
  ApplicationStoredEvent,
  OrchestrationV2StoredEvent,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import {
  OrchestrationV2ShellStreamItem as ShellItemSchema,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  activeShellRowsForSubscriber,
  attachRelatedThreadShellItems,
  bufferShellLiveStream,
  coalesceShellApplicationEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  omitIdleSubagentShells,
  omitOlderSettledShells,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shouldPublishShellApplicationEvent,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
} from "./ShellStream.ts";
import { applyShellStreamEvent } from "../../../../packages/client-runtime/src/state/shellReducer.ts";
import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";

const encodeShellItem = Schema.encodeSync(ShellItemSchema);
const decodeShellItem = Schema.decodeSync(ShellItemSchema);

function thread(sequence: number, id: string): ApplicationStoredEvent {
  return { sequence, event: { threadId: id } } as ApplicationStoredEvent;
}

const emptyShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 0,
  projects: [],
  threads: [],
  archivedThreads: [],
} as OrchestrationV2ShellSnapshot;

describe("subagent shell events", () => {
  const stored = (threadId: string, type: string, itemType = "command_execution") =>
    ({ event: { threadId, type, payload: { type: itemType } } }) as ApplicationStoredEvent;

  it("keeps regular threads and subagent state changes while omitting subagent transcript updates", () => {
    const subagents = new Set(["child"]);
    expect(
      shouldPublishShellApplicationEvent(stored("parent", "turn-item.updated"), subagents),
    ).toBe(true);
    expect(
      shouldPublishShellApplicationEvent(stored("child", "turn-item.updated"), subagents),
    ).toBe(false);
    for (const itemType of ["secret_request", "link_request", "user_message"]) {
      expect(
        shouldPublishShellApplicationEvent(
          stored("child", "turn-item.updated", itemType),
          subagents,
        ),
      ).toBe(true);
    }
    expect(shouldPublishShellApplicationEvent(stored("child", "node.updated"), subagents)).toBe(
      false,
    );
    expect(
      shouldPublishShellApplicationEvent(stored("child", "runtime-request.updated"), subagents),
    ).toBe(true);
    expect(shouldPublishShellApplicationEvent(stored("child", "run.updated"), subagents)).toBe(
      true,
    );
  });

  it("tracks subagents created after the subscription starts", () => {
    const subagents = new Set<string>();
    const created = {
      event: {
        threadId: "new-child",
        type: "thread.created",
        payload: { lineage: { relationshipToParent: "subagent" } },
      },
    } as ApplicationStoredEvent;
    expect(shouldPublishShellApplicationEvent(created, subagents)).toBe(true);
    expect(
      shouldPublishShellApplicationEvent(stored("new-child", "message.updated"), subagents),
    ).toBe(false);
    expect(
      shouldPublishShellApplicationEvent(stored("new-child", "thread.deleted"), subagents),
    ).toBe(true);
    expect(subagents.has("new-child")).toBe(true);
  });
});

it.effect("coalesces a slow shell subscriber by identity and location in sequence order", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<
      Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>,
      Cause.Done
    >();
    const drained = yield* Deferred.make<void>();
    const shell = shellFixture({ id: ThreadId.make("same"), title: "Before" });
    const project = {
      id: ProjectId.make("same"),
      title: "Before",
      workspaceRoot: "/workspace/same",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-09-01T00:00:00Z",
      updatedAt: "2026-09-01T00:00:00Z",
    };
    const initial = {
      kind: "thread.updated" as const,
      sequence: 1,
      location: "active" as const,
      thread: shell,
    };
    const updates = [
      { kind: "project.updated", sequence: 2, project },
      { ...initial, sequence: 3 },
      { ...initial, sequence: 4, location: "archive" },
      { ...initial, sequence: 5, thread: { ...shell, id: ThreadId.make("other") } },
      {
        kind: "project.updated",
        sequence: 6,
        project: { ...project, id: ProjectId.make("other") },
      },
      { kind: "project.removed", sequence: 7, projectId: project.id },
      { kind: "thread.removed", sequence: 8, location: "active", threadId: shell.id },
      { kind: "project.updated", sequence: 9, project: { ...project, title: "Recreated" } },
      { ...initial, sequence: 10, thread: { ...shell, title: "Recreated" } },
      { kind: "thread.removed", sequence: 11, location: "archive", threadId: shell.id },
    ] satisfies Array<Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>>;
    const pull = yield* Stream.toPull(
      bufferShellLiveStream(
        Stream.fromQueue(input).pipe(Stream.ensuring(Deferred.succeed(drained, undefined))),
        { maxItems: 6, maxSerializedBytes: 1_500 },
      ),
    );
    yield* Queue.offer(input, initial);
    expect(yield* pull).toEqual([initial]);
    yield* Queue.offerAll(input, updates);
    yield* Queue.end(input);
    // Finish producing the burst while the first batch is still awaiting its ACK.
    yield* Deferred.await(drained);
    expect(yield* pull).toEqual([updates[3], updates[4], updates[7], updates[8], updates[9]]);
  }),
);

describe("coalesceShellApplicationEvents", () => {
  it("retains both native refresh targets without retaining the transcript payload", () => {
    expect(
      toShellApplicationEvent(
        storedThreadEvent(7, "parent", {
          type: "subagent.updated",
          payload: {
            origin: "provider_native",
            childThreadId: ThreadId.make("native-child"),
            transcript: "x".repeat(1024 * 1024),
          },
        }),
      ),
    ).toEqual({ ...thread(7, "parent"), relatedThreadId: "native-child" });
  });
  it.each([
    { origin: "app_owned", childThreadId: "app-child" },
    { origin: "provider_native", childThreadId: null },
    { origin: "provider_native", childThreadId: "parent" },
  ])("retains only the parent target for $origin / $childThreadId", (payload) => {
    expect(
      toShellApplicationEvent(
        storedThreadEvent(7, "parent", { type: "subagent.updated", payload }),
      ),
    ).toEqual(thread(7, "parent"));
  });
  it("coalesces native targets independently without losing newer child or parent events", () => {
    const native = (sequence: number) =>
      toShellApplicationEvent(
        storedThreadEvent(sequence, "parent", {
          type: "subagent.updated",
          payload: { origin: "provider_native", childThreadId: "native-child" },
        }),
      );
    expect(coalesceShellApplicationEvents([native(7), thread(8, "native-child")])).toEqual([
      thread(7, "parent"),
      thread(8, "native-child"),
    ]);
    expect(coalesceShellApplicationEvents([native(7), thread(8, "parent")])).toEqual([
      thread(7, "native-child"),
      thread(8, "parent"),
    ]);
    expect(coalesceShellApplicationEvents([native(7), native(8)])).toEqual([
      thread(8, "parent"),
      thread(8, "native-child"),
    ]);
    expect(coalesceShellApplicationEvents([thread(6, "native-child"), native(7)])).toEqual([
      thread(7, "parent"),
      thread(7, "native-child"),
    ]);
  });
});

describe("atomic native shell refresh", () => {
  const parentId = ThreadId.make("parent");
  const childId = ThreadId.make("native-child");
  const parent = {
    ...v2ThreadShell,
    id: parentId,
    updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"),
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
  };
  const child = {
    ...v2ThreadShell,
    id: childId,
    status: "running" as const,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
  };
  const sibling = { ...v2ThreadShell, id: ThreadId.make("unrelated") };
  const native = toShellApplicationEvent(
    storedThreadEvent(7, parentId, {
      type: "subagent.updated",
      payload: { origin: "provider_native", childThreadId: childId },
    }),
  );
  const refresh = (shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>) =>
    attachRelatedThreadShellItems(
      coalesceShellApplicationEvents([thread(6, childId), native]).map((stored) => {
        if ("aggregateKind" in stored) throw new Error("Expected thread refresh");
        return shellStreamItemFromThreadShell({
          stored,
          shell: shells.get(stored.event.threadId) ?? null,
        });
      }),
    );
  const initial: OrchestrationV2ShellSnapshot = {
    ...v2ShellSnapshot,
    threads: [
      { ...parent, updatedAt: v2ThreadShell.updatedAt },
      { ...child, status: "idle" as const },
      sibling,
    ],
  };
  it("applies both shells at one sequence while retaining unrelated rows and replay idempotence", () => {
    const items = refresh(
      new Map<ThreadId, OrchestrationV2ThreadShell>([
        [parentId, parent],
        [childId, child],
      ]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.kind === "thread.updated" && items[0].thread.id).toBe(parentId);
    const decoded = items.map((item) => decodeShellItem(encodeShellItem(item)));
    const next = decoded.reduce((snapshot, item) => {
      if (
        item.kind === "snapshot" ||
        item.kind === "synchronized" ||
        item.kind === "snapshot-required"
      )
        throw new Error("Expected delta");
      return applyShellStreamEvent(snapshot, item);
    }, initial);
    expect(next.threads).toEqual([parent, child, sibling]);
    expect(next.projects).toBe(initial.projects);
    expect(next.snapshotSequence).toBe(7);
    expect(items.reduce(applyShellStreamEvent, next)).toBe(next);
  });
  it.each([null, { ...child, archivedAt: v2ThreadShell.createdAt }])(
    "refreshes the parent and removes a missing or archived native child: %j",
    (unavailableChild) => {
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([[parentId, parent]]);
      if (unavailableChild) shells.set(childId, unavailableChild);
      const next = refresh(shells).reduce(applyShellStreamEvent, initial);
      expect(next.threads).toEqual([parent, sibling]);
      expect(next.snapshotSequence).toBe(7);
    },
  );
  it("removes an archived parent and still updates its stranded child atomically", () => {
    const items = refresh(
      new Map<ThreadId, OrchestrationV2ThreadShell>([
        [parentId, { ...parent, archivedAt: parent.createdAt }],
        [childId, child],
      ]),
    );
    expect(items[0]?.kind).toBe("thread.removed");
    const next = items.reduce(applyShellStreamEvent, initial);
    expect(next.threads).toEqual([child, sibling]);
    expect(next.snapshotSequence).toBe(7);
  });
});

function storedThreadEvent(
  sequence: number,
  threadId: string,
  event: Record<string, unknown> = {},
): OrchestrationV2StoredEvent {
  return { sequence, event: { threadId, ...event } } as OrchestrationV2StoredEvent;
}

function shellFixture(overrides: Partial<OrchestrationV2ThreadShell>): OrchestrationV2ThreadShell {
  return { id: "thread-a", archivedAt: null, ...overrides } as OrchestrationV2ThreadShell;
}

describe("omitIdleSubagentShells", () => {
  const row = (
    id: string,
    parent: string | null,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shellFixture({
      id: ThreadId.make(id),
      lineage: {
        parentThreadId: parent === null ? null : ThreadId.make(parent),
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: ThreadId.make("root"),
      },
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      ...overrides,
    });

  it("drops idle leaf children but keeps live ones and the middle of nested chains", () => {
    const threads = [
      row("root", null),
      row("idle", "root"),
      row("running", "root", { activityRunStatus: "running" }),
      row("queued", "root", { status: "queued" }),
      row("asking", "root", {
        pendingRuntimeRequest: {
          id: "request" as never,
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(0),
        },
      }),
      row("background", "root", {
        pendingBackgroundTasks: [{ kind: "subagent" } as never],
      }),
      row("cleanup", "root", {
        worktreeCleanup: {
          status: "deleting",
          repositoryRoot: "/example/repository",
          worktreePath: "/example/worktree",
          startedAt: "2026-07-31T00:00:00.000Z",
        },
      }),
      // Idle, but a woken grandchild walks through it to reach the root's badge.
      row("middle", "root"),
      row("grandchild", "middle"),
    ];
    expect(omitIdleSubagentShells(threads).map((thread) => thread.id)).toEqual([
      "root",
      "running",
      "queued",
      "asking",
      "background",
      "cleanup",
      "middle",
    ]);
  });

  it("still filters the transcript events of omitted children for a subscriber that opts in", () => {
    const threads = [row("root", null), row("idle", "root")];
    const omitted = activeShellRowsForSubscriber(threads, true);
    expect(omitted.threads.map((thread) => thread.id)).toEqual(["root"]);
    expect(
      shouldPublishShellApplicationEvent(
        {
          event: {
            threadId: "idle",
            type: "turn-item.updated",
            payload: { type: "command_execution" },
          },
        } as ApplicationStoredEvent,
        omitted.subagentThreadIds,
      ),
    ).toBe(false);
  });
});

describe("omitOlderSettledShells", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = DateTime.makeUnsafe(100 * DAY);
  const row = (
    id: string,
    settledDaysAgo: number | null,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shellFixture({
      id: ThreadId.make(id),
      projectId: ProjectId.make(id.startsWith("b-") ? "project-b" : "project-a"),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make(id),
      },
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      settledOverride: settledDaysAgo === null ? null : "settled",
      settledAt:
        settledDaysAgo === null ? null : DateTime.makeUnsafe(100 * DAY - settledDaysAgo * DAY),
      ...overrides,
    });
  const newest = Array.from({ length: 25 }, (_, index) => row(`new-${index}`, index / 10));
  const omit = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    omitOlderSettledShells({ threads, snapshotSequence: 7, now });

  it("keeps the 25 newest settled threads and counts the rest per project", () => {
    const sideChat = row("side-chat", 0, {
      lineage: {
        parentThreadId: ThreadId.make("new-0"),
        relationshipToParent: "fork",
        rootThreadId: ThreadId.make("new-0"),
        sideChat: true,
      },
    });
    const result = omit([
      ...newest,
      sideChat,
      row("old", 30),
      row("b-old", 40),
      row("unsettled", null),
    ]);
    expect(result.threads.map((thread) => thread.id)).toEqual([
      ...newest.map((thread) => thread.id),
      "side-chat",
      "unsettled",
    ]);
    expect(result.olderSettled).toEqual({
      before: DateTime.formatIso(DateTime.makeUnsafe(100 * DAY - 2.4 * DAY)),
      asOfSequence: 7,
      counts: [
        { projectId: "project-a", count: 1 },
        { projectId: "project-b", count: 1 },
      ],
    });
  });

  it("keeps threads tied with the 25th newest", () => {
    const result = omit([...newest, row("tie", 2.4), row("older", 2.5)]);
    expect(result.threads.map((thread) => thread.id).slice(25)).toEqual(["tie"]);
  });

  it("omits nothing with fewer than 25 settled threads, however old", () => {
    const old = Array.from({ length: 5 }, (_, index) => row(`old-${index}`, 300 + index));
    const result = omit(old);
    expect(result.threads).toEqual(old);
    expect(result.olderSettled.counts).toEqual([]);
  });

  it("keeps older rows that are snoozed, live, or above a kept subagent or side chat, and still counts them", () => {
    const threads = [
      ...newest,
      row("snoozed", 30, { snoozedUntil: DateTime.makeUnsafe(101 * DAY) }),
      row("woke", 30, { snoozedUntil: DateTime.makeUnsafe(99 * DAY) }),
      row("running", 30, { activityRunStatus: "running" }),
      row("parent", 30),
      shellFixture({
        id: ThreadId.make("child"),
        projectId: ProjectId.make("project-a"),
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("parent"),
        },
        settledOverride: null,
        settledAt: null,
      }),
      row("side-chat-parent", 30),
      row("side-chat", null, {
        lineage: {
          parentThreadId: ThreadId.make("side-chat-parent"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("side-chat-parent"),
          sideChat: true,
        },
      }),
    ];
    const result = omit(threads);
    expect(result.threads.map((thread) => thread.id).slice(25)).toEqual([
      "snoozed",
      "running",
      "parent",
      "child",
      "side-chat-parent",
      "side-chat",
    ]);
    expect(result.olderSettled.counts).toEqual([{ projectId: "project-a", count: 5 }]);
  });

  // Clients list a task delegated from a linked environment under its parent there, so an older
  // one counted here and dropped from the shell is a Settled row "Show N more" never shows.
  it("does not count an older task delegated from a linked environment as a Settled row", () => {
    const delegated = row("delegated", 30, {
      delegatedFrom: {
        environmentId: "environment-a",
        threadId: ThreadId.make("parent-elsewhere"),
        title: "Parent",
      },
    } as Partial<OrchestrationV2ThreadShell>);
    const result = omit([...newest, delegated]);
    expect(result.olderSettled.counts).toEqual([]);
    expect(result.threads.map((thread) => thread.id)).toContain("delegated");
  });
});

describe("shellStreamItemFromThreadShell", () => {
  it("puts archived cleanup tombstones in active recovery without changing archivedAt", () => {
    const shell = shellFixture({
      archivedAt: "2026-07-30T00:00:00.000Z" as never,
      deletedAt: "2026-07-31T00:00:00.000Z" as never,
      worktreeCleanup: {
        status: "deleting",
        repositoryRoot: "/example/repository",
        worktreePath: "/example/worktree",
        startedAt: "2026-07-31T00:00:00.000Z",
      },
    });
    expect(
      shellStreamItemFromThreadShell({ stored: storedThreadEvent(4, "thread-a"), shell }),
    ).toEqual({ kind: "thread.updated", sequence: 4, location: "active", thread: shell });
  });
});

describe("archive snapshot cleanup visibility", () => {
  it.effect("removes archived tombstones on deletion and on a coalesced cleanup failure", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-a");
      const instanceId = ProviderInstanceId.make("codex");
      const thread = {
        id: threadId,
        projectId: ProjectId.make("archive-cleanup"),
        title: "Archive cleanup",
        createdBy: "user" as const,
        creationSource: "web" as const,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "example-model" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: now,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
      };
      yield* projections.apply({
        id: EventId.make("archive-create"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      expect(
        (yield* projections.getShellSnapshot({ location: "archive" })).archivedThreads.map(
          ({ id }) => id,
        ),
      ).toEqual([threadId]);
      for (const type of ["thread.deleted", "thread.metadata-updated"] as const) {
        yield* projections.apply({
          id: EventId.make(type),
          type,
          threadId,
          occurredAt: now,
          payload: {
            ...thread,
            deletedAt: now,
            worktreeCleanup: {
              status: "failed",
              repositoryRoot: "/example/repository",
              worktreePath: "/example/worktree",
              startedAt: DateTime.formatIso(now),
              failedAt: DateTime.formatIso(now),
              error: "Busy worktree",
            },
          },
        });
        expect(
          (yield* projections.getShellSnapshot({ location: "archive" })).archivedThreads,
        ).toEqual([]);
        expect(
          (yield* projections.getShellSnapshot({ location: "active" })).threads.map(({ id }) => id),
        ).toEqual([threadId]);
      }
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );
});

describe("shellStreamItemsFromInitialSnapshot", () => {
  it("keeps thread rows out of the metadata-only enrichment frame", () => {
    const snapshot = {
      ...emptyShellSnapshot,
      projects: [
        { id: "project-a", workspaceRoot: "/workspace/a" },
        { id: "project-b", workspaceRoot: "/workspace/b" },
      ],
      threads: [shellFixture({})],
      archivedThreads: [shellFixture({ id: ThreadId.make("thread-archived"), archivedAt: null })],
    } as unknown as OrchestrationV2ShellSnapshot;

    const items = shellStreamItemsFromInitialSnapshot({
      snapshot,
      resolvedRepositoryIdentityRoots: ["/workspace/a"],
    });

    expect(items[0]).toEqual({ kind: "snapshot", snapshot });
    expect(items[1]).toMatchObject({
      kind: "snapshot",
      snapshot: {
        projects: [{ id: "project-a", workspaceRoot: "/workspace/a" }],
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: ["/workspace/a"],
    });
    expect(JSON.stringify(items[1]).length).toBeLessThan(JSON.stringify(items[0]).length);
  });
});

describe("composeShellStreamWithEnrichment", () => {
  it.effect("preserves pending repository resolutions while an enrichment ACK is withheld", () =>
    Effect.gen(function* () {
      // Match ProjectEnrichmentService's sliding notifications and the WS batching path.
      const changes = yield* Effect.acquireRelease(
        PubSub.sliding<{ readonly workspaceRoot: string }>(256),
        PubSub.shutdown,
      );
      const subscription = yield* PubSub.subscribe(changes);
      const pull = yield* Stream.toPull(
        composeShellStreamWithEnrichment({
          initial: Stream.empty,
          tail: Stream.empty,
          enrichment: Stream.fromSubscription(subscription).pipe(
            Stream.groupedWithin(64, Duration.millis(25)),
            Stream.map((changes) =>
              shellStreamItemFromEnrichmentRefresh({
                snapshot: emptyShellSnapshot,
                changes,
              }),
            ),
          ),
        }),
      );

      const firstRoots = Array.from({ length: 64 }, (_, index) => `/workspace/first-${index}`);
      yield* PubSub.publishAll(
        changes,
        firstRoots.map((workspaceRoot) => ({ workspaceRoot })),
      );
      expect(yield* pull).toMatchObject([{ resolvedRepositoryIdentityRoots: firstRoots }]);

      // The next completion can be batched before the client acknowledges the first.
      yield* PubSub.publish(changes, { workspaceRoot: "/workspace/pending" });
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(25));
      const laterRoots = Array.from({ length: 256 }, (_, index) => `/workspace/later-${index}`);
      yield* PubSub.publishAll(
        changes,
        laterRoots.map((workspaceRoot) => ({ workspaceRoot })),
      );

      const resumed = yield* Stream.fromPull(Effect.succeed(pull)).pipe(
        Stream.takeUntil(
          (item) => item.resolvedRepositoryIdentityRoots?.includes("/workspace/later-255") ?? false,
        ),
        Stream.runCollect,
      );
      expect(resumed.flatMap((item) => item.resolvedRepositoryIdentityRoots ?? [])).toEqual([
        "/workspace/pending",
        ...laterRoots,
      ]);
    }),
  );

  it.effect("keeps a merged shell batch charged while the client withholds its ACK", () =>
    Effect.gen(function* () {
      const update = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const initial = {
        kind: "thread.removed" as const,
        sequence: 1,
        location: "active" as const,
        threadId: ThreadId.make("thread-a"),
      };
      const pull = yield* Stream.toPull(
        composeShellStreamWithEnrichment({
          initial: Stream.empty,
          tail: bufferShellLiveStream(
            Stream.concat(
              Stream.succeed(initial),
              Stream.fromEffect(Deferred.await(update)).pipe(
                Stream.map(() => ({ ...initial, sequence: 2 })),
              ),
            ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
            { maxItems: 1 },
          ),
          enrichment: Stream.empty,
        }),
      );
      expect(yield* pull).toEqual([initial]);
      // Let the merge producer run while the client still withholds its ACK.
      yield* Effect.yieldNow;
      yield* Deferred.succeed(update, undefined);
      yield* Deferred.await(closed);
      const result = yield* Stream.fromPull(Effect.succeed(pull)).pipe(
        Stream.runDrain,
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure._tag).toBe("LiveStreamBufferError");
    }),
  );

  it.effect(
    "emits every initial item before enrichment even when enrichment is already ready",
    () =>
      Effect.gen(function* () {
        const initialSnapshot = {
          ...emptyShellSnapshot,
          snapshotSequence: 5,
        } as OrchestrationV2ShellSnapshot;
        const enrichmentSnapshot = {
          ...emptyShellSnapshot,
          snapshotSequence: 10,
        } as OrchestrationV2ShellSnapshot;

        const initialItems = shellStreamItemsFromInitialSnapshot({
          snapshot: initialSnapshot,
          resolvedRepositoryIdentityRoots: ["/workspace/a"],
        });
        const enrichment = Stream.make(
          shellStreamItemFromEnrichmentRefresh({
            snapshot: enrichmentSnapshot,
            changes: [{ workspaceRoot: "/workspace/b" }],
          }),
        );
        const tail = Stream.make(
          { kind: "synchronized" as const },
          {
            kind: "project.removed" as const,
            sequence: 6,
            projectId: "project-a",
          },
        );

        const items = Array.from(
          yield* composeShellStreamWithEnrichment({
            initial: Stream.fromIterable(initialItems),
            tail,
            enrichment,
          }).pipe(Stream.runCollect),
        );

        expect(items.slice(0, initialItems.length)).toEqual(initialItems);

        const enrichmentIndex = items.findIndex(
          (item) =>
            item.kind === "snapshot" &&
            "resolvedRepositoryIdentityRoots" in item &&
            item.resolvedRepositoryIdentityRoots?.includes("/workspace/b"),
        );
        expect(enrichmentIndex).toBeGreaterThanOrEqual(initialItems.length);

        for (let index = 0; index < initialItems.length; index++) {
          expect(items[index]).toEqual(initialItems[index]);
        }
      }),
  );
});

describe("dedupeShellEnrichment", () => {
  const project = {
    id: ProjectId.make("project-a"),
    title: "A project",
    workspaceRoot: "/workspace/a",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
  };
  const initial = {
    kind: "snapshot" as const,
    snapshot: { ...emptyShellSnapshot, projects: [project] },
  };
  const marked = { ...initial, resolvedRepositoryIdentityRoots: [project.workspaceRoot] };

  it.effect(
    "keeps initial/resume resolution and real changes but drops sequence-only repeats",
    () =>
      Effect.gen(function* () {
        const repeated = {
          ...marked,
          snapshot: { ...marked.snapshot, snapshotSequence: 10, projects: [{ ...project }] },
        };
        const progressed = {
          ...repeated,
          resolvedRepositoryIdentityRoots: [project.workspaceRoot, "/workspace/b"],
        };
        const changed = {
          ...progressed,
          snapshot: { ...progressed.snapshot, projects: [{ ...project, title: "Renamed" }] },
        };
        const items = yield* Stream.make(
          initial,
          marked,
          repeated,
          progressed,
          changed,
          changed,
        ).pipe(dedupeShellEnrichment, Stream.runCollect);
        expect(items).toEqual([initial, marked, progressed, changed]);
        const resumed = Stream.make(marked, repeated).pipe(dedupeShellEnrichment);
        expect(yield* Stream.runCollect(resumed)).toEqual([marked]);
        expect(yield* Stream.runCollect(resumed)).toEqual([marked]);
      }),
  );

  it.effect("keeps authoritative snapshots and invalidates metadata after project deltas", () =>
    Effect.gen(function* () {
      const removed = { kind: "project.removed" as const, projectId: project.id, sequence: 2 };
      const updated = { kind: "project.updated" as const, project, sequence: 3 };
      const withThreads = {
        ...marked,
        snapshot: { ...marked.snapshot, threads: [shellFixture({})] },
      };
      const values = [
        initial,
        initial,
        marked,
        removed,
        marked,
        updated,
        marked,
        withThreads,
        withThreads,
      ];
      expect(
        yield* Stream.fromIterable(values).pipe(dedupeShellEnrichment, Stream.runCollect),
      ).toEqual(values);
    }),
  );

  it.effect(
    "deduplicates across thread deltas without dropping those deltas or identity clears",
    () =>
      Effect.gen(function* () {
        const delta = {
          kind: "thread.removed" as const,
          threadId: ThreadId.make("thread-a"),
          location: "active" as const,
          sequence: 2,
        };
        const resolved = {
          ...marked,
          snapshot: {
            ...marked.snapshot,
            projects: [
              {
                ...project,
                repositoryIdentity: {
                  canonicalKey: "github.com/test/repo",
                  locator: {
                    source: "git-remote" as const,
                    remoteName: "origin",
                    remoteUrl: "https://github.com/test/repo.git",
                  },
                },
              },
            ],
          },
        };
        expect(
          yield* Stream.make(marked, delta, marked, resolved, marked).pipe(
            dedupeShellEnrichment,
            Stream.runCollect,
          ),
        ).toEqual([marked, delta, resolved, marked]);
      }),
  );
});

describe("skipUnchangedThreadShells", () => {
  const at = (ms: number) => DateTime.makeUnsafe(Date.parse("2026-10-01T00:00:00.000Z") + ms);
  const shell = (
    id: string,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ): OrchestrationV2ThreadShell => ({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-a"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    branch: null,
    status: "running",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestUserMessageAt: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  });
  type Step =
    | { readonly advanceMs: number }
    | Exclude<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" | "synchronized" }>;
  const updated = (sequence: number, thread: OrchestrationV2ThreadShell): Step => ({
    kind: "thread.updated",
    sequence,
    location: "active",
    thread,
  });
  const run = (steps: ReadonlyArray<Step>) =>
    Stream.fromIterable(steps).pipe(
      Stream.mapEffect((step) =>
        "advanceMs" in step
          ? TestClock.adjust(Duration.millis(step.advanceMs)).pipe(Effect.as(null))
          : Effect.succeed(step),
      ),
      Stream.filter((item) => item !== null),
      skipUnchangedThreadShells,
      Stream.runCollect,
      Effect.map((items) => Array.from(items, (item) => ("sequence" in item ? item.sequence : -1))),
    );

  it.effect("sends the next update after a removal", () =>
    Effect.gen(function* () {
      const sent = yield* run([
        updated(1, shell("a")),
        { kind: "thread.removed", sequence: 2, location: "active", threadId: ThreadId.make("a") },
        updated(3, shell("a")),
      ]);
      expect(sent).toEqual([1, 2, 3]);
    }),
  );

  const projected = (events: ReadonlyArray<readonly [number, string]>) =>
    coalesceShellApplicationEvents(
      events.map(([sequence, type]) =>
        toShellApplicationEvent({
          sequence,
          event: { threadId: ThreadId.make("a"), type },
        } as ApplicationStoredEvent),
      ),
    ).map((stored) =>
      "event" in stored
        ? shellStreamItemFromThreadShell({ stored, shell: shell("a", { pinnedAt: null }) })
        : updated(stored.sequence, shell("a")),
    );

  it.effect(
    "sends a repeated no-op unpin acknowledgement coalesced with later transcript chatter",
    () =>
      Effect.gen(function* () {
        const sent = yield* run([
          ...projected([[1, "turn-item.updated"]]),
          ...projected([
            [2, "thread.unpinned"],
            [3, "turn-item.updated"],
          ]),
          ...projected([[4, "turn-item.updated"]]),
        ]);
        expect(sent).toEqual([1, 3]);
      }),
  );

  it.effect(
    "forwards related changes despite an unchanged parent and updates the child cache",
    () =>
      Effect.gen(function* () {
        const sent = yield* run([
          updated(1, shell("parent")),
          updated(2, shell("child")),
          {
            kind: "thread.updated",
            sequence: 3,
            location: "active",
            thread: shell("parent"),
            relatedThreads: [shell("child", { status: "idle" })],
          },
          updated(4, shell("child", { status: "idle" })),
          {
            kind: "thread.updated",
            sequence: 5,
            location: "active",
            thread: shell("parent"),
            relatedRemovedThreadIds: [ThreadId.make("child")],
          },
          updated(6, shell("child", { status: "idle" })),
        ]);
        expect(sent).toEqual([1, 2, 3, 5, 6]);
      }),
  );
});
