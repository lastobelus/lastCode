import {
  CommandId,
  EnvironmentId,
  ProjectId,
  NodeId,
  RunId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { LinkedArchivePreview } from "@t3tools/contracts/lastCodePeerArchive";
import { OrchestrationV2ThreadShellJson } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  consultThreadArchiveAgent,
  THREAD_ARCHIVE_CONSULTATION_BUSY_MESSAGE,
  THREAD_ARCHIVE_CONSULTATION_UNAVAILABLE_MESSAGE,
  archivePreviewSelection,
  archiveRetryThreadId,
  getArchiveRecoveryRows,
  presentThreadArchive,
  buildThreadArchiveConfirmation,
  buildLinkedArchiveRecoveries,
  requiresThreadArchiveConfirmation,
} from "./threadArchive.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const base = presentThreadShell(EnvironmentId.make("environment-test"), v2ThreadShell);

describe("archive confirmation", () => {
  const child = { ...base, id: ThreadId.make("child"), title: "Review implementation" };
  const family = {
    threads: [base, child],
    children: [child],
    activeThreadIds: [],
    unreadThreadIds: [child.id],
    protectedChildThreadIds: [],
    canStopAndArchive: true,
  };
  it("warns about unread replies without consenting to stop newly active work", () => {
    const confirmation = buildThreadArchiveConfirmation(family);
    expect(confirmation.confirmLabel).toBe("Archive unread threads");
    expect(confirmation.disposition).toBe("archive_after_review");
    expect(confirmation.threads).toEqual([{ thread: child, label: "Unread" }]);
    expect(confirmation.description).toContain("Replies stay in archived history");
  });
  it("lists an active owner and dual-status child once", () => {
    const confirmation = buildThreadArchiveConfirmation({
      ...family,
      activeThreadIds: [base.id, child.id],
    });
    expect(confirmation.disposition).toBe("stop_and_archive");
    expect(confirmation.threads.map(({ label }) => label)).toEqual(["Working", "Working · Unread"]);
    expect(confirmation.description).toContain("cancels pending approvals and queued messages");
  });
  it("blocks the whole operation for a protected child", () => {
    const confirmation = buildThreadArchiveConfirmation({
      ...family,
      threads: [base, { ...child, persistent: true }],
      protectedChildThreadIds: [child.id],
      canStopAndArchive: false,
    });
    expect(confirmation.blocked).toBe(true);
    expect(confirmation.threads[0]?.label).toBe("Persistent");
    expect(confirmation.description).toContain("can't be archived");
  });
  it("keeps bulk project names in sync with consent and scopes duplicates by environment", () => {
    const scratch = {
      projectId: ProjectId.make("scratch"),
      title: "Scratch",
      threadIds: [base.id],
      requiresTypedIn: false,
    };
    const typedIn = {
      projectId: ProjectId.make("typed-in"),
      title: "Typed in",
      threadIds: [child.id],
      requiresTypedIn: true,
    };
    const archivePreview = {
      environmentId: base.environmentId,
      threads: [],
      typedInThreadIds: [child.id],
      temporaryProjects: [scratch, typedIn],
    };
    const remote = {
      ...archivePreview,
      environmentId: EnvironmentId.make("remote"),
      temporaryProjects: [{ ...scratch, title: "Remote scratch" }],
    };
    const bulk = {
      ...family,
      activeThreadIds: [base.id],
      bulkPreviews: [archivePreview, archivePreview, remote].map((archivePreview) => ({
        archivePreview,
        threads: family.threads,
      })),
    };
    const selection = { archivePreview, keptThreadIds: [child.id] };
    expect(archivePreviewSelection(selection).expectedTemporaryProjects).toEqual([
      { projectId: scratch.projectId, threadIds: scratch.threadIds },
    ]);
    expect(archivePreviewSelection(selection, true).expectedTemporaryProjects).toEqual([
      { projectId: scratch.projectId, threadIds: scratch.threadIds },
      { projectId: typedIn.projectId, threadIds: typedIn.threadIds },
    ]);
    const defaultConfirmation = buildThreadArchiveConfirmation(bulk);
    expect(defaultConfirmation.description).not.toContain(
      "Unread replies stay in archived history",
    );
    expect(defaultConfirmation.description).not.toContain("Unarchiving reopens history");
    expect(defaultConfirmation.temporaryProjects.map(({ title }) => title)).toEqual([
      "Scratch",
      "Remote scratch",
    ]);
    expect(
      buildThreadArchiveConfirmation(bulk, undefined, true).temporaryProjects.map(
        ({ title }) => title,
      ),
    ).toEqual(["Scratch", "Typed in", "Remote scratch"]);
  });

  it("groups linked inventory by machine and keeps remote threads open", () => {
    const environmentId = EnvironmentId.make("linked-machine");
    const remoteWork = ThreadId.make("remote-work");
    const writtenIn = ThreadId.make("remote-written-in");
    const protectedId = ThreadId.make("remote-protected");
    const linkedArchivePreview: readonly LinkedArchivePreview[] = [
      {
        environmentId,
        label: "Build machine",
        status: "ready",
        inventory: {
          environmentId,
          threads: [remoteWork, writtenIn, protectedId].map((threadId) => ({
            threadId,
            title: threadId,
            projectId: base.projectId,
          })),
          typedInThreadIds: [writtenIn],
          activeThreadIds: [writtenIn],
          unreadThreadIds: [remoteWork],
          protectedThreadIds: [protectedId],
          keptThreadIds: [writtenIn, protectedId],
        },
      },
      {
        environmentId: EnvironmentId.make("offline-machine"),
        label: "Offline machine",
        status: "pending",
        reason: "offline",
      },
      {
        environmentId: EnvironmentId.make("denied-machine"),
        label: "Denied machine",
        status: "blocked",
        reason: "denied",
      },
      {
        environmentId: EnvironmentId.make("old-machine"),
        label: "Old machine",
        status: "blocked",
        reason: "unsupported",
      },
    ];
    const linked = { ...family, unreadThreadIds: [], linkedArchivePreview };
    const ready = linkedArchivePreview[0];
    if (ready?.status !== "ready") throw new Error("Expected a ready fixture");
    const empty = { ...ready, inventory: { ...ready.inventory, threads: [] } };
    expect(
      requiresThreadArchiveConfirmation({
        requiresConfirmation: false,
        linkedArchivePreview: [empty],
      }),
    ).toBe(false);
    expect(
      requiresThreadArchiveConfirmation({
        requiresConfirmation: false,
        linkedArchivePreview: [empty, ...linkedArchivePreview.slice(1)],
      }),
    ).toBe(true);
    expect(
      requiresThreadArchiveConfirmation({
        requiresConfirmation: false,
        linkedArchivePreview: [ready],
      }),
    ).toBe(true);
    const bulk = { ...linked, bulkPreviews: [linked, linked] };
    const defaultConfirmation = buildThreadArchiveConfirmation(bulk);
    expect(defaultConfirmation.canIncludeTypedIn).toBe(false);
    expect(defaultConfirmation.confirmLabel).toBe("Archive threads");
    expect(defaultConfirmation.disposition).toBe("archive_if_idle");
    expect(defaultConfirmation.description).toContain("Threads on linked machines will stay open.");
    expect(defaultConfirmation.linkedMachines.map(({ label }) => label)).toEqual([
      "Build machine",
      "Offline machine",
      "Denied machine",
      "Old machine",
    ]);
    expect(defaultConfirmation.linkedMachines[0]?.threads.map(({ label }) => label)).toEqual([
      "Keep open · Unread",
      "Keep open · Working · You wrote in this thread",
      "Keep open · Persistent",
    ]);
    expect(defaultConfirmation.linkedMachines[1]?.warnings).toEqual(["Pending · Offline"]);
    expect(defaultConfirmation.linkedMachines[2]?.warnings).toEqual(["Blocked · Access denied"]);
    expect(defaultConfirmation.linkedMachines[3]?.warnings).toEqual([
      "Blocked · Update this machine to review its threads",
    ]);
    expect(
      archivePreviewSelection({ ...linked, keptThreadIds: [] }).linkedArchiveSelection?.[0],
    ).toEqual({ environmentId, label: "Build machine", status: "blocked", reason: "unsupported" });

    const selectedPeerThread = { ...base, environmentId, id: remoteWork };
    const overlappingId = { ...base, id: writtenIn };
    const mixedSelection = buildThreadArchiveConfirmation({
      ...bulk,
      threads: [...bulk.threads, selectedPeerThread, overlappingId],
      bulkPreviews: [linked, { threads: [selectedPeerThread, overlappingId] }],
    });
    expect(mixedSelection.description).not.toContain("Threads on linked machines will stay open.");
    expect(mixedSelection.threads).toEqual(
      [base, child, selectedPeerThread, overlappingId].map((thread) => ({
        thread,
        label: "Archive",
        showLocation: true,
      })),
    );
    expect(mixedSelection.linkedMachines[0]?.threads.map(({ label }) => label)).toEqual([
      "Archive · Unread",
      "Keep open · Working · You wrote in this thread",
      "Keep open · Persistent",
    ]);
  });

  it("ships only the linked cohorts shown for the selected consent and signals a required stop", () => {
    const environmentId = EnvironmentId.make("linked-machine");
    const idle = ThreadId.make("linked-idle");
    const active = ThreadId.make("linked-active");
    const defaultCohorts = [
      {
        anchorThreadId: idle,
        selectedThreadIds: [idle],
        childDisposition: "archive_if_idle" as const,
        typedIn: [],
      },
    ];
    const includingTypedInCohorts = [
      ...defaultCohorts,
      {
        anchorThreadId: active,
        selectedThreadIds: [active],
        childDisposition: "stop_and_archive" as const,
        typedIn: [{ threadId: active, latestHumanMessageAt: base.createdAt }],
      },
    ];
    const peer = {
      environmentId,
      label: "Build machine",
      status: "ready",
      inventory: {
        environmentId,
        threads: [idle, active].map((threadId) => ({
          threadId,
          title: threadId,
          projectId: base.projectId,
        })),
        typedInThreadIds: [active],
        activeThreadIds: [active],
        unreadThreadIds: [],
        protectedThreadIds: [],
        keptThreadIds: [active],
        archiveChoices: { defaultCohorts, includingTypedInCohorts },
      },
    } satisfies LinkedArchivePreview;
    const linked = {
      ...family,
      unreadThreadIds: [],
      keptThreadIds: [child.id],
      archivePreview: {
        environmentId: base.environmentId,
        typedInThreadIds: [],
        threads: [base, child].map(({ id, title, projectId }) => ({
          threadId: id,
          title,
          projectId,
        })),
      },
      linkedArchivePreview: [peer],
    };
    for (const includeTypedIn of [false, true]) {
      const confirmation = buildThreadArchiveConfirmation(linked, undefined, includeTypedIn);
      expect(confirmation.canIncludeTypedIn).toBe(true);
      expect(confirmation.active).toBe(includeTypedIn);
      expect(confirmation.disposition).toBe(
        includeTypedIn ? "stop_and_archive" : "archive_after_review",
      );
      expect(confirmation.threads[1]?.label).toBe("Keep open");
      expect(confirmation.linkedMachines[0]?.threads.map(({ label }) => label)).toEqual([
        "Archive",
        `${includeTypedIn ? "Archive" : "Keep open"} · Working · You wrote in this thread`,
      ]);
      expect(archivePreviewSelection(linked, includeTypedIn)).toEqual({
        expectedArchiveThreadIds: [base.id],
        linkedArchiveSelection: [
          {
            environmentId,
            label: peer.label,
            status: "ready",
            cohorts: includeTypedIn ? includingTypedInCohorts : defaultCohorts,
          },
        ],
      });
    }

    const operation = {
      sourceArchiveCommandId: CommandId.make("first-archive"),
      archivedAt: "2026-01-01T00:00:00.000Z",
      operation: "archive",
      machines: [{ environmentId, label: peer.label, status: "pending", reason: "offline" }],
    } as const;
    const [retry] = buildLinkedArchiveRecoveries({
      ...linked,
      linkedArchiveOperations: [operation],
    });
    expect(retry?.machines[0]?.status).toBe("Pending · Offline");
    expect(retry?.canRetry).toBe(true);
    expect(retry?.selection(true)).toEqual([]);
    const [review, restore] = buildLinkedArchiveRecoveries({
      ...linked,
      linkedArchiveOperations: [
        {
          ...operation,
          machines: [{ environmentId, label: peer.label, status: "review" }],
        },
        {
          ...operation,
          operation: "restore",
          sourceArchiveCommandId: CommandId.make("prior-archive"),
        },
      ],
    });
    expect(review?.canRetry).toBe(true);
    expect(review?.selection(false)).toEqual([
      { environmentId, label: peer.label, status: "ready", cohorts: defaultCohorts },
    ]);
    expect(restore?.sourceArchiveCommandId).toBe("prior-archive");
    expect(restore?.selection(true)).toEqual([]);
  });
});
const encodeShell = Schema.encodeSync(OrchestrationV2ThreadShellJson);
const decodeShell = Schema.decodeSync(OrchestrationV2ThreadShellJson);
const pending = {
  threadId: base.id,
  commandId: CommandId.make("archive-family"),
  childDisposition: "stop_and_archive" as const,
  childThreadIds: [],
  archiveThreadIds: [base.id],
  promoteThreadIds: [],
  status: "stopping" as const,
};
const action = {
  runId: "action-test",
  threadId: base.id,
  projectId: ProjectId.make("project-test"),
  actionId: "wait-for-pr",
  actionName: "Wait for PR",
  terminalId: "action-terminal",
  outcome: "running" as const,
  delivery: "pending" as const,
  startedAt: "2026-10-07T00:00:00.000Z",
  finishedAt: null,
  exitCode: null,
  exitSignal: null,
};

describe("durable archive presentation", () => {
  it.each(["stopping", "failed"] as const)(
    "surfaces the %s nested operation owner while retaining its descendants underneath it",
    (status) => {
      const ownerId = ThreadId.make("nested-owner");
      const owner = {
        ...base,
        id: ownerId,
        lineage: {
          rootThreadId: base.id,
          parentThreadId: base.id,
          relationshipToParent: "subagent" as const,
        },
        archivePending: { ...pending, threadId: ownerId, status },
      };
      const child = {
        ...owner,
        id: ThreadId.make("nested-child"),
        lineage: { ...owner.lineage, parentThreadId: ownerId },
      };
      expect([...getArchiveRecoveryRows([base, owner, child])]).toEqual([owner]);
      expect(owner.lineage).not.toHaveProperty("independent");
      expect(child.lineage).not.toHaveProperty("independent");
    },
  );
  it.each(["stopping", "failed"] as const)(
    "surfaces %s owned participants only when their archive owner is unavailable",
    (status) => {
      const child = {
        ...base,
        id: ThreadId.make("stranded-native"),
        lineage: {
          rootThreadId: base.id,
          parentThreadId: base.id,
          relationshipToParent: "subagent" as const,
        },
        archivePending: { ...pending, status },
      };
      expect([...getArchiveRecoveryRows([base, child])]).toEqual([]);
      expect([...getArchiveRecoveryRows([child])]).toEqual([child]);
      expect([
        ...getArchiveRecoveryRows([{ ...base, archivedAt: action.startedAt }, child]),
      ]).toEqual([child]);
      expect([
        ...getArchiveRecoveryRows([{ ...base, deletedAt: action.startedAt }, child]),
      ]).toEqual([child]);
      expect([...getArchiveRecoveryRows([{ ...child, archivePending: null }])]).toEqual([]);
      expect([...getArchiveRecoveryRows([{ ...child, deletedAt: action.startedAt }])]).toEqual([]);
      expect([...getArchiveRecoveryRows([{ ...child, archivedAt: action.startedAt }])]).toEqual([]);
      expect(child.lineage).not.toHaveProperty("independent");
    },
  );
  it("does not let an active same-id owner in another environment hide a stranded repair", () => {
    const child = {
      ...base,
      id: ThreadId.make("stranded-native"),
      lineage: {
        rootThreadId: base.id,
        parentThreadId: base.id,
        relationshipToParent: "subagent" as const,
      },
      archivePending: { ...pending, status: "failed" as const },
    };
    const foreignOwner = { ...base, environmentId: EnvironmentId.make("other-environment") };
    expect([...getArchiveRecoveryRows([foreignOwner, child])]).toEqual([child]);
  });
  it("retries a failed participant through the original operation owner without treating stopping as a retry", () => {
    const childId = ThreadId.make("native-child");
    const child = {
      ...base,
      id: childId,
      archivedAt: null,
      archivePending: { ...pending, status: "failed" as const },
    };
    expect(archiveRetryThreadId(child)).toBe(base.id);
    expect(
      archiveRetryThreadId({ ...child, archivePending: { ...pending, status: "stopping" } }),
    ).toBe(childId);
    expect(archiveRetryThreadId({ ...child, archivePending: null })).toBe(childId);
  });
  it.each(["stopping", "failed"] as const)(
    "restores %s presentation from a decoded shell without initiating client state",
    (status) => {
      const shell = decodeShell(
        encodeShell({
          ...v2ThreadShell,
          archivePending: {
            ...pending,
            status,
            error: status === "failed" ? "Provider shutdown timed out." : undefined,
          },
        }),
      );
      const displayed = presentThreadArchive(
        presentThreadShell(EnvironmentId.make("environment-test"), shell),
      );
      expect(displayed?.label).toBe(status === "failed" ? "Archive failed" : "Archiving…");
      if (status === "failed") {
        expect(displayed?.description).toContain("Provider shutdown timed out.");
        expect(displayed?.description).toContain("some work may have stopped");
        expect(displayed?.description).toContain("Archive again to retry");
      }
    },
  );
  it("clears the archive indication after the server clears the pending operation", () => {
    expect(presentThreadArchive({ archivePending: null })).toBeNull();
  });
});

describe("archive consultation", () => {
  const owner = { ...base, id: ThreadId.make("interactive-owner") };
  const work = { ...base, id: ThreadId.make("native-work"), title: "Implementation" };
  const familyRef = { environmentId: base.environmentId, threadId: base.id };
  const target = {
    ownerThreadId: owner.id,
    ownerTitle: "Coordinator",
    work: [
      {
        threadId: work.id,
        taskId: NodeId.make("task"),
        runId: RunId.make("run"),
        attemptId: RunAttemptId.make("attempt"),
      },
    ],
  };

  it("refreshes execution ownership and queues one question with scoped identities and the owner's modes", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const inspect = vi
      .fn()
      .mockResolvedValue({ threads: [base, work], consultationTargets: [target] });
    const readOwner = vi.fn().mockReturnValue(owner);
    let id = 0;
    const input = {
      familyRef,
      ownerThreadId: owner.id,
      inspect,
      readOwner,
      randomId: () => `new-id-${++id}`,
      send,
    };
    expect(await consultThreadArchiveAgent(input)).toBeNull();
    expect(await consultThreadArchiveAgent(input)).toBeNull();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(readOwner).toHaveBeenCalledWith({
      environmentId: base.environmentId,
      threadId: owner.id,
    });
    expect(send).toHaveBeenCalledTimes(2);
    const [first, second] = send.mock.calls.map(([value]) => value);
    expect(first).toMatchObject({
      environmentId: base.environmentId,
      input: {
        threadId: owner.id,
        dispatchMode: "queue",
        runtimeMode: owner.runtimeMode,
        interactionMode: owner.interactionMode,
      },
    });
    expect(first.input.commandId).not.toBe(second.input.commandId);
    expect(first.input.message.messageId).not.toBe(second.input.message.messageId);
    expect(first.input).not.toHaveProperty("modelSelection");
    for (const identity of [
      base.environmentId,
      base.id,
      owner.id,
      work.id,
      "task",
      "run",
      "attempt",
      "Implementation",
    ])
      expect(first.input.message.text).toContain(identity);
    expect(first.input.message.text).toContain("Do not archive this family");
    expect(first.input.message).toMatchObject({ role: "user", attachments: [] });
  });

  it.each(["busy", "unavailable", "missing", "self", "missing-owner", "archived-owner"] as const)(
    "keeps %s work available for review without dispatching a question",
    async (state) => {
      const send = vi.fn();
      const consultation =
        state === "self"
          ? { ...target, work: [{ threadId: owner.id }] }
          : state === "busy" || state === "unavailable"
            ? { ...target, unavailableReason: state }
            : target;
      const result = await consultThreadArchiveAgent({
        familyRef,
        ownerThreadId: owner.id,
        inspect: async () => ({
          threads: [base, work],
          ...(state === "missing" ? {} : { consultationTargets: [consultation] }),
        }),
        readOwner: () =>
          state === "missing-owner"
            ? null
            : state === "archived-owner"
              ? { ...owner, archivedAt: base.createdAt }
              : owner,
        randomId: () => {
          throw new Error("Must not allocate a paid action");
        },
        send,
      });
      expect(result).toBe(
        state === "busy"
          ? THREAD_ARCHIVE_CONSULTATION_BUSY_MESSAGE
          : THREAD_ARCHIVE_CONSULTATION_UNAVAILABLE_MESSAGE,
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("does not consult a stale owner after inspection maps the work to a different agent", async () => {
    const send = vi.fn();
    expect(
      await consultThreadArchiveAgent({
        familyRef,
        ownerThreadId: owner.id,
        inspect: async () => ({
          threads: [base, work],
          consultationTargets: [{ ...target, ownerThreadId: base.id }],
        }),
        readOwner: () => owner,
        randomId: () => "unused",
        send,
      }),
    ).toBe(THREAD_ARCHIVE_CONSULTATION_UNAVAILABLE_MESSAGE);
    expect(send).not.toHaveBeenCalled();
  });
});
