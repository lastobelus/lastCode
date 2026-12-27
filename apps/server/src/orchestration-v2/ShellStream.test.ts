import { describe, expect, it } from "@effect/vitest";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import { ProjectId, ThreadId, EventId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  OrchestrationV2ShellStreamItem as ShellStreamItemSchema,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  applyShellStreamWireOptions,
  bufferShellLiveStream,
  coalesceShellApplicationEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  diffThreadShell,
  guardShellChains,
  loadSubscriberShellSnapshot,
  omitIdleSubagentShells,
  omitOlderSettledShells,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shellStreamItemsFromResumeSnapshot,
  shouldPublishShellApplicationEvent,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
  attachRelatedThreadShellItems,
} from "./ShellStream.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "./ProjectionStore.ts";
import { applyShellStreamEvent } from "../../../../packages/client-runtime/src/state/shellReducer.ts";
import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";

const encodeShellItem = Schema.encodeSync(ShellStreamItemSchema);
const decodeShellItem = Schema.decodeSync(ShellStreamItemSchema);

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
    const rootTurn = (runId: string | null) =>
      ({
        event: { threadId: "child", type: "node.updated", payload: { kind: "root_turn", runId } },
      }) as ApplicationStoredEvent;
    // A provider-native subagent's runless root turn is its working state in the shell.
    expect(shouldPublishShellApplicationEvent(rootTurn(null), subagents)).toBe(true);
    expect(shouldPublishShellApplicationEvent(rootTurn("run:child"), subagents)).toBe(false);
    expect(
      shouldPublishShellApplicationEvent(stored("child", "runtime-request.updated"), subagents),
    ).toBe(true);
    expect(shouldPublishShellApplicationEvent(stored("child", "run.updated"), subagents)).toBe(
      true,
    );
    // Non-shell events skip full shell rebuilds for regular threads too, while shell-affecting variants pass.
    const parentEvent = (type: string, payload: object) =>
      ({ event: { threadId: "parent", type, payload } }) as ApplicationStoredEvent;
    expect(
      shouldPublishShellApplicationEvent(
        parentEvent("message.updated", { role: "assistant" }),
        subagents,
      ),
    ).toBe(false);
    expect(
      shouldPublishShellApplicationEvent(
        parentEvent("message.updated", { role: "user" }),
        subagents,
      ),
    ).toBe(true);
    expect(
      shouldPublishShellApplicationEvent(parentEvent("provider-turn.updated", {}), subagents),
    ).toBe(false);
    expect(
      shouldPublishShellApplicationEvent(
        parentEvent("node.updated", { kind: "root_turn", runId: "run:parent" }),
        subagents,
      ),
    ).toBe(false);
    expect(
      shouldPublishShellApplicationEvent(
        parentEvent("node.updated", { kind: "root_turn", runId: null }),
        subagents,
      ),
    ).toBe(true);
    expect(
      shouldPublishShellApplicationEvent(
        parentEvent("plan.updated", { kind: "todo_list" }),
        subagents,
      ),
    ).toBe(false);
    expect(
      shouldPublishShellApplicationEvent(
        parentEvent("plan.updated", { kind: "proposed_plan" }),
        subagents,
      ),
    ).toBe(true);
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

  it("drops idle children and dormant chains but keeps live ones and the chains above them", () => {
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
      // Idle, but the live grandchild walks through it to reach the root's badge.
      row("middle", "root"),
      row("grandchild", "middle", { activityRunStatus: "running" }),
      // Nothing below it is live, so the whole chain waits for a wake to send it.
      row("dormant", "root"),
      row("dormant-child", "dormant"),
    ];
    expect(omitIdleSubagentShells(threads).map((thread) => thread.id)).toEqual([
      "root",
      "running",
      "queued",
      "asking",
      "background",
      "cleanup",
      "middle",
      "grandchild",
    ]);
  });
});

describe("guardShellChains", () => {
  const thread = (id: string, parent: string | null, live = false) =>
    shellFixture({
      id: ThreadId.make(id),
      lineage: {
        parentThreadId: parent === null ? null : ThreadId.make(parent),
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: ThreadId.make("root"),
      },
      status: "completed",
      activityRunStatus: live ? "running" : null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
    });
  // root > upper > middle > child, and a direct child of the root.
  const root = thread("root", null);
  const upper = thread("upper", "root");
  const middle = thread("middle", "upper");
  const child = thread("child", "middle", true);
  const direct = thread("direct", "root", true);
  const snapshotOf = (
    snapshotSequence: number,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) =>
    ({
      kind: "snapshot",
      snapshot: { ...emptyShellSnapshot, snapshotSequence, threads },
    }) as const;
  const updated = (row: OrchestrationV2ThreadShell, sequence: number) =>
    ({ kind: "thread.updated", sequence, location: "active", thread: row }) as const;
  const run = (
    items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
    current: ReadonlyArray<OrchestrationV2ThreadShell> = [root, upper, middle, child, direct],
  ) =>
    Effect.gen(function* () {
      let loads = 0;
      const sent = yield* Stream.fromIterable(items).pipe(
        guardShellChains(
          Effect.sync(() => {
            loads++;
            return snapshotOf(120, current).snapshot;
          }),
        ),
        Stream.runCollect,
      );
      return {
        loads,
        sent: Array.from(sent, (item) =>
          item.kind === "snapshot"
            ? `snapshot@${item.snapshot.snapshotSequence}`
            : item.kind === "thread.updated"
              ? `${item.thread.id}@${item.sequence}`
              : item.kind,
        ),
      };
    });

  it.effect("sends a live child only after its chain, or a snapshot in its place", () =>
    Effect.gen(function* () {
      // A resume after filtered events: the completion marker may move the client's cursor to
      // their high water, so no sequence below the child is free for its chain.
      expect(yield* run([{ kind: "synchronized" }, updated(child, 111)])).toEqual({
        loads: 1,
        sent: ["synchronized", "snapshot@120"],
      });
      // A chain sent above the child in order needs nothing more, on every level. A resume
      // trusts the root, as clients did before subagent chains were trimmed.
      expect(yield* run([updated(upper, 3), updated(middle, 4), updated(child, 5)])).toEqual({
        loads: 0,
        sent: ["upper@3", "middle@4", "child@5"],
      });
      expect(yield* run([updated(direct, 5)])).toEqual({ loads: 0, sent: ["direct@5"] });
      // The live buffer moves an updated parent after its child. The snapshot covers both.
      expect(yield* run([updated(upper, 3), updated(child, 5), updated(middle, 6)])).toEqual({
        loads: 1,
        sent: ["upper@3", "snapshot@120"],
      });
      // After a snapshot the stream knows every row the client holds, so an older settled root it
      // left out is missing too. The chains a snapshot holds need no second one.
      expect(yield* run([snapshotOf(4, []), updated(direct, 5), updated(child, 121)])).toEqual({
        loads: 1,
        sent: ["snapshot@4", "snapshot@120", "child@121"],
      });
      // A removed ancestor must come back. The snapshot that cannot send it (it was archived)
      // ends the walk there, as on the client, and is not asked for again.
      const archived = [root, upper, child, direct];
      expect(
        yield* run(
          [
            snapshotOf(4, [root, upper, middle]),
            { kind: "thread.removed", sequence: 5, location: "active", threadId: middle.id },
            updated(child, 6),
            updated(child, 121),
          ],
          archived,
        ),
      ).toEqual({
        loads: 1,
        sent: ["snapshot@4", "thread.removed", "snapshot@120", "child@121"],
      });
    }),
  );

  it.effect("fails before the child's batch goes out when the snapshot does not load", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const exit = yield* Stream.make(updated(direct, 3), updated(child, 4)).pipe(
        guardShellChains(Effect.fail("snapshot failed")),
        Stream.runForEach((item) =>
          Effect.sync(() => sent.push(item.kind === "thread.updated" ? item.thread.id : item.kind)),
        ),
        Effect.exit,
      );
      expect(exit._tag).toBe("Failure");
      expect(sent).toEqual([]);
    }),
  );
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

  it.effect(
    "keeps older settled threads that were moved here or host remote tasks, and idle subagents that host them, when trimming",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const remoteParent = row("remote-parent", 40);
        const remoteChildParent = shellFixture({
          id: ThreadId.make("remote-child-parent"),
          projectId: ProjectId.make("project-a"),
          lineage: {
            parentThreadId: ThreadId.make("new-0"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("new-0"),
          },
          settledOverride: null,
          settledAt: null,
        });
        const idleChild = shellFixture({
          id: ThreadId.make("idle-child"),
          projectId: ProjectId.make("project-a"),
          lineage: {
            parentThreadId: ThreadId.make("new-0"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("new-0"),
          },
          settledOverride: null,
          settledAt: null,
        });
        const old = row("old", 30);
        const moved = row("thread:import:moved", 35);
        // Hidden from thread lists: neither counted nor among the 25 newest.
        const step = (id: string, settledDaysAgo: number) =>
          row(id, settledDaysAgo, {
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: ThreadId.make(id),
              workflowStep: true,
            },
          });
        // "late-step" is newer than the 25th listed thread, but not among the 25 newest settled.
        const steps = [step("new-step", 0), step("late-step", 2.35), step("old-step", 30)];
        const all = [...newest, ...steps, old, moved, remoteParent, remoteChildParent, idleChild];
        const { snapshot } = yield* loadSubscriberShellSnapshot({
          sql,
          listShellIndex: Effect.succeed(
            all.map((thread) => ({
              ...thread,
              pinnedAt: null,
              snoozedUntil: null,
              mayBeLive: false,
              hasRemoteTasks: thread.id.startsWith("remote-"),
            })),
          ),
          readThreads: (threadIds) =>
            Effect.succeed(
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: all.filter((thread) => threadIds?.includes(thread.id) ?? true),
                archivedThreads: [],
              }),
            ),
          listProjects: Effect.succeed([]),
          latestSequence: Effect.succeed(0),
          options: { omitIdleSubagents: true, omitOlderSettled: true },
        });
        expect(snapshot.threads.map((thread) => thread.id)).toEqual([
          ...newest.map((thread) => thread.id),
          "new-step",
          "thread:import:moved",
          "remote-parent",
          "remote-child-parent",
        ]);
        expect(snapshot.olderSettled?.counts).toEqual([{ projectId: "project-a", count: 3 }]);
        // Trimming full shells, as the HTTP snapshot does, keeps the same rows.
        expect(omit(all).threads.map((thread) => thread.id)).toContain("thread:import:moved");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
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

  it("omits duplicate project frames when resolved projects already carry repositoryIdentity", () => {
    const identity = {
      canonicalKey: "github.com/test/repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/test/repo.git",
      },
    };
    const snapshot = {
      ...emptyShellSnapshot,
      projects: [
        { id: "project-a", workspaceRoot: "/workspace/a", repositoryIdentity: identity },
        { id: "project-b", workspaceRoot: "/workspace/b", repositoryIdentity: null },
      ],
      threads: [shellFixture({})],
    } as unknown as OrchestrationV2ShellSnapshot;

    expect(
      shellStreamItemsFromInitialSnapshot({
        snapshot,
        resolvedRepositoryIdentityRoots: ["/workspace/a"],
      }),
    ).toEqual([{ kind: "snapshot", snapshot }]);

    const mixed = shellStreamItemsFromInitialSnapshot({
      snapshot,
      resolvedRepositoryIdentityRoots: ["/workspace/a", "/workspace/b"],
    });
    expect(mixed).toHaveLength(2);
    expect(mixed[1]).toMatchObject({
      kind: "snapshot",
      snapshot: {
        projects: [{ id: "project-b", workspaceRoot: "/workspace/b", repositoryIdentity: null }],
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: ["/workspace/b"],
    });

    const resumed = shellStreamItemsFromResumeSnapshot({
      snapshot,
      resolvedRepositoryIdentityRoots: ["/workspace/a"],
    });
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.resolvedRepositoryIdentityRoots).toEqual(["/workspace/a"]);
  });
});

describe("composeShellStreamWithEnrichment", () => {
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
    "keeps initial/resume resolution and real changes but drops repeats, even split across frames",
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
        const splitRepeat = {
          ...progressed,
          resolvedRepositoryIdentityRoots: ["/workspace/b"],
          snapshot: { ...progressed.snapshot, projects: [] },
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
          splitRepeat,
          repeated,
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
    | Exclude<
        OrchestrationV2ShellStreamItem,
        { readonly kind: "synchronized" | "snapshot-required" }
      >;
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

  it.effect("sends shell updates when runningSubagentCount changes during an active run", () =>
    Effect.gen(function* () {
      const sent = yield* run([
        updated(1, shell("a", { updatedAt: at(0) })),
        updated(2, shell("a", { updatedAt: at(100), runningSubagentCount: 2 })),
        updated(3, shell("a", { updatedAt: at(200), runningSubagentCount: 2 })),
        updated(4, shell("a", { updatedAt: at(300), runningSubagentCount: 1 })),
        updated(5, shell("a", { updatedAt: at(400) })),
      ]);
      expect(sent).toEqual([1, 2, 4, 5]);
    }),
  );

  it.effect("sends the next update after a removal or an authoritative snapshot", () =>
    Effect.gen(function* () {
      const sent = yield* run([
        updated(1, shell("a")),
        { kind: "thread.removed", sequence: 2, location: "active", threadId: ThreadId.make("a") },
        updated(3, shell("a")),
        // The snapshot replaced the client's rows, so the same row goes out again.
        { kind: "snapshot", snapshot: {} as OrchestrationV2ShellSnapshot },
        updated(4, shell("a")),
      ]);
      expect(sent).toEqual([1, 2, 3, -1, 4]);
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

describe("diffThreadShell and applyShellStreamWireOptions", () => {
  const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(ShellStreamItemSchema));
  const at = (ms: number) => DateTime.makeUnsafe(Date.parse("2026-10-01T00:00:00.000Z") + ms);
  const fullShell = (
    id: string,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ): OrchestrationV2ThreadShell => ({
    createdBy: "user",
    creationSource: "web",
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-a"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    latestRunBackgroundWake: false,
    activeRunId: null,
    activityRunStartedAt: null,
    activityRunStatus: null,
    blockedOnThreadWait: false,
    status: "running",
    lastError: null,
    lastErrorClass: null,
    lastErrorCode: null,
    usageLimitResetAt: null,
    pendingRuntimeRequest: null,
    pendingGuestMessageCount: 0,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    limitRecovery: null,
    pinnedAt: null,
    autoSettleDisabledAt: null,
    pinOrderKey: null,
    lastVisitedAt: null,
    opens: null,
    titleRegeneration: null,
    lastTitleRegeneration: null,
    deletedAt: null,
    ...overrides,
  });

  it("computes sparse diffs and returns null when keys become undefined or exceed the patch cap", () => {
    const base = fullShell("a");
    expect(diffThreadShell(base, fullShell("a"))).toEqual({});
    expect(
      diffThreadShell(
        base,
        fullShell("a", { itemCount: 2, visibleItemCount: 2, updatedAt: at(100) }),
      ),
    ).toEqual({
      itemCount: 2,
      visibleItemCount: 2,
      updatedAt: at(100),
    });

    const withOrderKey = fullShell("a", { activeOrderKey: "a0" });
    expect(diffThreadShell(withOrderKey, base)).toBeNull();

    const manyChanges = fullShell("a", {
      title: "New",
      runtimeMode: "approval-required",
      interactionMode: "plan",
      branch: "feat/x",
      worktreePath: "/tmp/wt",
      status: "completed",
      latestRunStopRequested: true,
      latestRunBackgroundWake: true,
      blockedOnThreadWait: true,
      hasActionableProposedPlan: true,
      itemCount: 9,
      visibleItemCount: 9,
      updatedAt: at(500),
    });
    expect(diffThreadShell(base, manyChanges)).toBeNull();
  });

  type Step = { readonly advanceMs: number } | OrchestrationV2ShellStreamItem;

  const runWithOptions = (
    steps: ReadonlyArray<Step>,
    options: {
      readonly compactShell?: boolean;
      readonly compactIds?: boolean;
      readonly acceptShellDeltas?: boolean;
    },
  ) =>
    applyShellStreamWireOptions(
      Stream.fromIterable(steps).pipe(
        Stream.mapEffect((step) =>
          "advanceMs" in step
            ? TestClock.adjust(Duration.millis(step.advanceMs)).pipe(Effect.as(null))
            : Effect.succeed(step),
        ),
        Stream.filter((item): item is OrchestrationV2ShellStreamItem => item !== null),
      ),
      options,
    ).pipe(
      Stream.runCollect,
      Effect.map((items) => Array.from(items)),
    );

  it.effect("preserves related rows and clears optional fields during compact delivery", () =>
    Effect.gen(function* () {
      const parent = fullShell("parent");
      const child = fullShell("child");
      const changedChild = fullShell("child", { title: "Changed child" });
      const relatedUpdate = {
        kind: "thread.updated" as const,
        sequence: 3,
        location: "active" as const,
        thread: parent,
        relatedThreads: [changedChild],
      };
      const relatedRemoval = {
        kind: "thread.updated" as const,
        sequence: 5,
        location: "active" as const,
        thread: parent,
        relatedRemovedThreadIds: [child.id],
      };
      const withCleanup = {
        ...parent,
        worktreeCleanup: {
          status: "deleting" as const,
          repositoryRoot: "/example/repository",
          worktreePath: "/example/worktree",
          startedAt: "2026-07-31T00:00:00.000Z",
        },
      };
      const rows = yield* runWithOptions(
        [
          { kind: "thread.updated", sequence: 1, location: "active", thread: parent },
          { kind: "thread.updated", sequence: 2, location: "active", thread: child },
          relatedUpdate,
          { kind: "thread.updated", sequence: 4, location: "active", thread: changedChild },
          relatedRemoval,
          { kind: "thread.updated", sequence: 6, location: "active", thread: changedChild },
          { kind: "thread.updated", sequence: 7, location: "active", thread: withCleanup },
          { kind: "thread.updated", sequence: 8, location: "active", thread: parent },
        ],
        { compactShell: true, acceptShellDeltas: true },
      );
      expect(rows).toEqual([
        {
          kind: "thread.updated",
          sequence: 1,
          location: "active",
          thread: parent,
          compactShell: true,
        },
        {
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: child,
          compactShell: true,
        },
        { ...relatedUpdate, compactShell: true },
        { ...relatedRemoval, compactShell: true },
        {
          kind: "thread.updated",
          sequence: 6,
          location: "active",
          thread: changedChild,
          compactShell: true,
        },
        {
          kind: "thread.patched",
          sequence: 7,
          location: "active",
          threadId: parent.id,
          patch: { worktreeCleanup: withCleanup.worktreeCleanup },
        },
        {
          kind: "thread.updated",
          sequence: 8,
          location: "active",
          thread: parent,
          compactShell: true,
        },
      ]);
    }),
  );

  it.effect(
    "emits thread.patched (>80% smaller), updatedAt-only patches, and cursor heartbeats after an authoritative snapshot",
    () =>
      Effect.gen(function* () {
        const a0 = fullShell("a");
        const a1 = fullShell("a", { itemCount: 2, visibleItemCount: 2, updatedAt: at(1_000) });
        const aUnchanged = fullShell("a", {
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(2_000),
        });
        const aFloorUpdatedAt = fullShell("a", {
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(7_000),
        });
        const aNoopAck = fullShell("a", {
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(7_000),
        });
        const aUpdatedAtAck = fullShell("a", {
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(7_500),
        });
        const aFloorIdentical = fullShell("a", {
          itemCount: 2,
          visibleItemCount: 2,
          updatedAt: at(7_500),
        });
        const aVisited = fullShell("a", {
          itemCount: 2,
          visibleItemCount: 2,
          lastVisitedAt: at(8_000),
          updatedAt: at(8_000),
        });

        const emitted = yield* runWithOptions(
          [
            {
              kind: "snapshot",
              snapshot: { ...emptyShellSnapshot, snapshotSequence: 1, threads: [a0] },
            },
            { kind: "thread.updated", sequence: 2, location: "active", thread: a1 },
            { advanceMs: 1_000 },
            { kind: "thread.updated", sequence: 3, location: "active", thread: aUnchanged },
            { advanceMs: 5_000 },
            { kind: "thread.updated", sequence: 4, location: "active", thread: aFloorUpdatedAt },
            {
              kind: "thread.updated",
              sequence: 5,
              location: "active",
              thread: aNoopAck,
              acknowledgesCommand: true,
            } as OrchestrationV2ShellStreamItem,
            {
              kind: "thread.updated",
              sequence: 6,
              location: "active",
              thread: aUpdatedAtAck,
              acknowledgesCommand: true,
            } as OrchestrationV2ShellStreamItem,
            { advanceMs: 5_000 },
            { kind: "thread.updated", sequence: 7, location: "active", thread: aFloorIdentical },
            { kind: "thread.updated", sequence: 8, location: "active", thread: aVisited },
          ],
          { compactShell: true, compactIds: true, acceptShellDeltas: true },
        );

        expect(emitted).toEqual([
          {
            kind: "snapshot",
            snapshot: { ...emptyShellSnapshot, snapshotSequence: 1, threads: [a0] },
            compactShell: true,
            idTable: true,
          },
          {
            kind: "thread.patched",
            sequence: 2,
            location: "active",
            threadId: a0.id,
            patch: { itemCount: 2, visibleItemCount: 2, updatedAt: at(1_000) },
          },
          {
            kind: "thread.patched",
            sequence: 4,
            location: "active",
            threadId: a0.id,
            patch: { updatedAt: at(7_000) },
          },
          { kind: "cursor", sequence: 5 },
          {
            kind: "thread.patched",
            sequence: 6,
            location: "active",
            threadId: a0.id,
            patch: { updatedAt: at(7_500) },
          },
          { kind: "cursor", sequence: 7 },
          {
            kind: "thread.patched",
            sequence: 8,
            location: "active",
            threadId: a0.id,
            patch: { lastVisitedAt: at(8_000), updatedAt: at(8_000) },
          },
        ]);

        const fullLegacyBytes = JSON.stringify(
          encodeStreamItem({ kind: "thread.updated", sequence: 2, location: "active", thread: a1 }),
        ).length;
        const patchBytes = JSON.stringify(encodeStreamItem(emitted[1]!)).length;
        const updatedAtPatchBytes = JSON.stringify(encodeStreamItem(emitted[2]!)).length;
        const cursorBytes = JSON.stringify(encodeStreamItem(emitted[3]!)).length;
        expect(patchBytes).toBeLessThan(fullLegacyBytes * 0.2);
        expect(updatedAtPatchBytes).toBeLessThan(fullLegacyBytes * 0.15);
        expect(cursorBytes).toBeLessThan(50);
      }),
  );

  it.effect("preserves project.updated updatedAt-only changes under compactShell", () =>
    Effect.gen(function* () {
      const decodeStreamItem = Schema.decodeUnknownEffect(
        Schema.toCodecJson(ShellStreamItemSchema),
      );
      const project = {
        id: ProjectId.make("project-a"),
        title: "Project A",
        workspaceRoot: "/workspace/a",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:05:00.000Z",
      };
      const emitted = yield* runWithOptions([{ kind: "project.updated", sequence: 2, project }], {
        compactShell: true,
        acceptShellDeltas: true,
      });
      const wire = JSON.parse(JSON.stringify(encodeStreamItem(emitted[0]!))) as Record<
        string,
        unknown
      >;
      expect(wire.compactShell).toBe(true);
      expect(yield* decodeStreamItem(wire)).toEqual({
        kind: "project.updated",
        sequence: 2,
        project,
      });
    }),
  );

  it.effect(
    "falls back to compact thread.updated when untracked, removed, or archived, and preserves legacy streams",
    () =>
      Effect.gen(function* () {
        const a0 = fullShell("a");
        const a1 = fullShell("a", { title: "Updated" });
        const a2 = fullShell("a", { title: "Recreated" });
        const archived = fullShell("a", { title: "Recreated", archivedAt: at(1_000) });

        const deltaItems = yield* runWithOptions(
          [
            { kind: "thread.updated", sequence: 1, location: "active", thread: a0 },
            { kind: "thread.updated", sequence: 2, location: "active", thread: a1 },
            { kind: "thread.removed", sequence: 3, location: "active", threadId: a0.id },
            { kind: "thread.updated", sequence: 4, location: "active", thread: a2 },
            { kind: "thread.updated", sequence: 5, location: "archive", thread: archived },
            { kind: "thread.updated", sequence: 6, location: "active", thread: a2 },
          ],
          { compactShell: true, acceptShellDeltas: true },
        );

        expect(deltaItems.map((item) => item.kind)).toEqual([
          "thread.updated",
          "thread.patched",
          "thread.removed",
          "thread.updated",
          "thread.updated",
          "thread.updated",
        ]);
        expect(deltaItems[0]).toMatchObject({ compactShell: true });
        expect(deltaItems[1]).toEqual({
          kind: "thread.patched",
          sequence: 2,
          location: "active",
          threadId: a0.id,
          patch: { title: "Updated" },
        });

        const legacyInput: ReadonlyArray<OrchestrationV2ShellStreamItem> = [
          {
            kind: "snapshot",
            snapshot: { ...emptyShellSnapshot, snapshotSequence: 1, threads: [a0] },
          },
          { kind: "thread.updated", sequence: 2, location: "active", thread: a1 },
        ];
        const legacyItems = yield* runWithOptions(legacyInput, {});
        expect(legacyItems).toEqual(legacyInput);
      }),
  );

  it.effect(
    "patches runningSubagentCount transitions and falls back to full compact thread.updated when cleared",
    () =>
      Effect.gen(function* () {
        const base = fullShell("subagent-parent");
        const withTwo = fullShell("subagent-parent", {
          runningSubagentCount: 2,
          updatedAt: at(1_000),
        });
        const withZero = fullShell("subagent-parent", {
          runningSubagentCount: 0,
          updatedAt: at(2_000),
        });
        const cleared = fullShell("subagent-parent", { updatedAt: at(3_000) });

        expect(diffThreadShell(base, withTwo)).toEqual({
          runningSubagentCount: 2,
          updatedAt: at(1_000),
        });
        expect(diffThreadShell(withTwo, withZero)).toEqual({
          runningSubagentCount: 0,
          updatedAt: at(2_000),
        });
        expect(diffThreadShell(withZero, cleared)).toBeNull();

        const emitted = yield* runWithOptions(
          [
            {
              kind: "snapshot",
              snapshot: { ...emptyShellSnapshot, snapshotSequence: 1, threads: [base] },
            },
            { kind: "thread.updated", sequence: 2, location: "active", thread: withTwo },
            { kind: "thread.updated", sequence: 3, location: "active", thread: withZero },
            { kind: "thread.updated", sequence: 4, location: "active", thread: cleared },
          ],
          { compactShell: true, compactIds: true, acceptShellDeltas: true },
        );

        expect(emitted).toEqual([
          {
            kind: "snapshot",
            snapshot: { ...emptyShellSnapshot, snapshotSequence: 1, threads: [base] },
            compactShell: true,
            idTable: true,
          },
          {
            kind: "thread.patched",
            sequence: 2,
            location: "active",
            threadId: base.id,
            patch: { runningSubagentCount: 2, updatedAt: at(1_000) },
          },
          {
            kind: "thread.patched",
            sequence: 3,
            location: "active",
            threadId: base.id,
            patch: { runningSubagentCount: 0, updatedAt: at(2_000) },
          },
          {
            kind: "thread.updated",
            sequence: 4,
            location: "active",
            thread: cleared,
            compactShell: true,
          },
        ]);
      }),
  );

  it.effect(
    "guardShellChains reload snapshots get compacted and seed sparse thread.patched deltas for waking children",
    () =>
      Effect.gen(function* () {
        const root = fullShell("root");
        const middle = fullShell("middle", {
          lineage: {
            parentThreadId: root.id,
            relationshipToParent: "subagent",
            rootThreadId: root.id,
          },
        });
        const wakingChild = fullShell("leaf", {
          status: "running",
          activityRunStatus: "running",
          lineage: {
            parentThreadId: middle.id,
            relationshipToParent: "subagent",
            rootThreadId: root.id,
          },
        });
        const nextChild = fullShell("leaf", {
          status: "running",
          activityRunStatus: "running",
          title: "Leaf progress",
          updatedAt: at(2_000),
          lineage: wakingChild.lineage,
        });

        const guarded = Stream.fromIterable<OrchestrationV2ShellStreamItem>([
          {
            kind: "snapshot",
            snapshot: { ...emptyShellSnapshot, snapshotSequence: 1, threads: [root] },
          },
          { kind: "thread.updated", sequence: 2, location: "active", thread: wakingChild },
          { kind: "thread.updated", sequence: 3, location: "active", thread: nextChild },
        ]).pipe(
          guardShellChains(
            Effect.succeed({
              ...emptyShellSnapshot,
              snapshotSequence: 2,
              threads: [root, middle, wakingChild],
            }),
          ),
        );

        const emitted = yield* applyShellStreamWireOptions(guarded, {
          compactShell: true,
          compactIds: true,
          acceptShellDeltas: true,
        }).pipe(Stream.runCollect);

        expect(emitted).toEqual([
          {
            kind: "snapshot",
            snapshot: { ...emptyShellSnapshot, snapshotSequence: 1, threads: [root] },
            compactShell: true,
            idTable: true,
          },
          {
            kind: "snapshot",
            snapshot: {
              ...emptyShellSnapshot,
              snapshotSequence: 2,
              threads: [root, middle, wakingChild],
            },
            compactShell: true,
            idTable: true,
          },
          {
            kind: "thread.patched",
            sequence: 3,
            location: "active",
            threadId: wakingChild.id,
            patch: { title: "Leaf progress", updatedAt: at(2_000) },
          },
        ]);
      }),
  );
});
