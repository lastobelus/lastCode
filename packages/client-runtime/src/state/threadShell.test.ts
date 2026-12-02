import {
  EnvironmentId,
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { threadKey } from "./entities.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { isThreadWorking } from "./threadInbox.ts";
import {
  childThreadInputsTitle,
  createEnvironmentThreadShellAtoms,
  movedThreadCopyKeys,
  resolveListedAncestorThreadRef,
} from "./threadShell.ts";

const environmentId = EnvironmentId.make("environment-v2");
const remoteEnvironmentId = EnvironmentId.make("remote-environment-v2");
const otherProjectId = ProjectId.make("other-project");

function makeHarness(environmentIds: ReadonlyArray<EnvironmentId> = [environmentId]) {
  const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
  );
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      environmentIds.map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  return {
    registry: AtomRegistry.make(),
    snapshotAtom,
    catalogValueAtom,
    connectionPhaseAtom,
    threads: createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      connectionPhaseAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
    }),
  };
}

describe("v2 thread shell lists", () => {
  it("updates cached point and list reads on connection loss and recovery without changing runtime", () => {
    const { registry, threads, snapshotAtom, connectionPhaseAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const raw = {
      ...v2ThreadShell,
      status: "running" as const,
      activeRunId: RunId.make("run-disconnected"),
      latestRunId: RunId.make("run-disconnected"),
      pinnedAt: v2Now,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [raw] });
    const ref = { environmentId, threadId: raw.id };
    const reads = Atom.make((get) =>
      [
        get(threads.threadShellAtom(ref)),
        get(threads.quietThreadShellAtom(ref)),
        ...get(threads.threadShellsAtom),
        ...get(threads.quietThreadShellsAtom),
        ...get(threads.navigationThreadShellsAtom),
        ...get(
          threads.threadShellsForProjectRefsAtom([{ environmentId, projectId: raw.projectId }]),
        ),
      ].filter((thread) => thread?.environmentId === environmentId),
    );
    const dispose = registry.mount(reads);
    const before = registry.get(threads.threadShellAtom(ref));
    const other = registry.get(
      threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId }),
    );
    for (const phase of ["reconnecting", "error", "offline", "connecting", "connected"] as const) {
      registry.set(connectionPhaseAtom(environmentId), phase);
      expect(registry.get(reads)).toHaveLength(6);
      for (const thread of registry.get(reads)) {
        expect(thread).toMatchObject({
          connectionPhase: phase,
          pinnedAt: DateTime.formatIso(v2Now),
        });
        expect(thread?.runtime).toEqual(before?.runtime);
        expect(thread?.source).toBe(raw);
      }
      expect(
        registry.get(threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId })),
      ).toBe(other);
    }
    dispose();
    registry.dispose();
  });

  it("drops an open thread's point reads once its environment is removed", () => {
    const { registry, threads, catalogValueAtom } = makeHarness();
    const ref = { environmentId, threadId: v2ThreadShell.id };
    const reads = Atom.make((get) => ({
      shell: get(threads.threadShellAtom(ref)),
      quiet: get(threads.quietThreadShellAtom(ref)),
      listed: get(threads.threadShellsAtom).some((thread) => thread.id === ref.threadId),
    }));
    const dispose = registry.mount(reads);
    expect(registry.get(reads).quiet).not.toBeNull();

    // The open thread screen keeps the snapshot subscribed after the catalog drops the entry.
    registry.set(catalogValueAtom, { isReady: true, entries: new Map() });

    expect(registry.get(reads)).toEqual({ shell: null, quiet: null, listed: false });
    dispose();
    registry.dispose();
  });

  it("builds no child index while no child asks for input", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    let parentIdReads = 0;
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      lineage: {
        rootThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
        // Nothing is pending, so only the child index would read parent ids.
        get parentThreadId() {
          parentIdReads++;
          return v2ThreadShell.id;
        },
      },
    };
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: v2ThreadShell.id });
    const dispose = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [v2ThreadShell, child],
    });
    expect(registry.get(inputs)).toEqual([]);
    expect(parentIdReads).toBe(0);
    dispose();
    registry.dispose();
  });

  it("ignores a parent's Action in cached shells and later updates", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const action = {
      runId: "parent-ci",
      threadId: ThreadId.make("parent-action-owner"),
      projectId: v2ThreadShell.projectId,
      actionId: "quick-ci",
      actionName: "Run Quick CI",
      terminalId: "parent-ci-terminal",
      outcome: "running" as const,
      delivery: "armed" as const,
      startedAt: DateTime.formatIso(v2ThreadShell.createdAt),
      finishedAt: null,
      exitCode: null,
      exitSignal: null,
    };
    const ref = { environmentId, threadId: v2ThreadShell.id };
    const cached = { ...v2ThreadShell, actionResume: action };
    let snapshot: OrchestrationV2ShellSnapshot = { ...v2ShellSnapshot, threads: [cached] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const selected = threads.threadShellAtom(ref);
    const dispose = registry.mount(selected);
    try {
      expect(registry.get(selected)?.actionResume).toBeNull();
      snapshot = applyShellStreamEvent(snapshot, {
        kind: "thread.updated",
        location: "active",
        sequence: 1,
        thread: { ...cached },
      });
      registry.set(snapshotAtom(environmentId), snapshot);
      expect(registry.get(selected)?.actionResume).toBeNull();

      const owned = { ...action, threadId: v2ThreadShell.id };
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        threads: [{ ...v2ThreadShell, actionResume: owned }],
      });
      expect(registry.get(selected)?.actionResume).toEqual(owned);
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it("exposes native activity without an app run or provider thread", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const native = {
      ...v2ThreadShell,
      creationSource: "provider" as const,
      latestRunId: null,
      activeRunId: null,
      activeProviderThreadId: null,
      activityRunStatus: null,
      pendingBackgroundTasks: [],
      status: "running" as const,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [native] });
    const dispose = registry.mount(threads.threadShellsAtom);
    try {
      const presented = registry.get(threads.threadShellsAtom)[0];
      expect(presented?.runtime?.status).toBe("running");
      expect(presented?.runtime?.activeRunId).toBeNull();
      expect(presented?.latestRun).toBeNull();
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it.each(["ordinary", "subagent"] as const)(
    "omits copied parent annotations from %s shells and retains independent live note changes",
    (kind) => {
      const { registry, threads, snapshotAtom } = makeHarness();
      const parentId = ThreadId.make("parent");
      const annotation = {
        body: "Parent note",
        anchorMessageId: MessageId.make("parent-message"),
        createdAt: "2026-06-19T00:00:00.000Z",
        updatedAt: "2026-06-19T00:00:00.000Z",
        resolvedAt: "2026-06-19T00:00:00.000Z",
      };
      const child = {
        ...v2ThreadShell,
        annotation,
        ...(kind === "ordinary"
          ? { creatorThreadId: parentId, creatorGrouping: "independent" as const }
          : {
              lineage: {
                ...v2ThreadShell.lineage,
                parentThreadId: parentId,
                relationshipToParent: "subagent" as const,
              },
            }),
      };
      let snapshot: OrchestrationV2ShellSnapshot = { ...v2ShellSnapshot, threads: [child] };
      registry.set(snapshotAtom(environmentId), snapshot);
      const dispose = registry.mount(threads.threadShellsAtom);
      const selectedShellAtom = threads.threadShellAtom({ environmentId, threadId: child.id });
      const disposeSelection = registry.mount(selectedShellAtom);
      try {
        const before = registry.get(threads.threadShellsAtom)[0];
        expect(before?.annotation).toBeNull();
        expect(registry.get(selectedShellAtom)?.annotation).toBeNull();
        expect(before?.source.annotation).toBe(annotation);
        const updatedAt = "2026-06-21T00:00:00.000Z";
        for (const [index, resolvedAt] of [null, updatedAt, null].entries()) {
          const independent = { ...annotation, body: "Child note", updatedAt, resolvedAt };
          snapshot = applyShellStreamEvent(snapshot, {
            kind: "thread.updated",
            location: "active",
            sequence: index + 1,
            thread: { ...child, annotation: independent },
          });
          registry.set(snapshotAtom(environmentId), snapshot);
          expect(registry.get(threads.threadShellsAtom)[0]?.annotation).toEqual(independent);
          expect(registry.get(selectedShellAtom)?.annotation).toEqual(independent);
        }
      } finally {
        disposeSelection();
        dispose();
        registry.dispose();
      }
    },
  );

  it("preserves root notes, notes created with a child, and ambiguous annotation dates", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const annotation = {
      body: "Independent note",
      anchorMessageId: MessageId.make("own-message"),
      createdAt: "2026-06-19T00:00:00.000Z",
      updatedAt: "2026-06-19T00:00:00.000Z",
      resolvedAt: null,
    };
    const creatorThreadId = ThreadId.make("parent");
    const shells = [
      { ...v2ThreadShell, id: ThreadId.make("root"), annotation },
      {
        ...v2ThreadShell,
        id: ThreadId.make("same-time"),
        creatorThreadId,
        annotation: { ...annotation, createdAt: DateTime.formatIso(v2ThreadShell.createdAt) },
      },
      {
        ...v2ThreadShell,
        id: ThreadId.make("ambiguous-date"),
        creatorThreadId,
        annotation: { ...annotation, updatedAt: "invalid" },
      },
    ];
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: shells });
    const dispose = registry.mount(threads.threadShellsAtom);
    try {
      const presented = registry.get(threads.threadShellsAtom);
      for (const shell of shells) {
        expect(presented.find((value) => value.id === shell.id)?.annotation).toEqual(
          shell.annotation,
        );
      }
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it("updates creator placement from the shell stream while retaining environment and ordinary ownership", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const creator = ThreadId.make("creator:origin");
    const ordinary = {
      ...v2ThreadShell,
      createdBy: "agent" as const,
      creatorThreadId: creator,
      creatorGrouping: "grouped" as const,
    };
    const snapshot = { ...v2ShellSnapshot, threads: [ordinary] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    try {
      const before = registry.get(threads.navigationThreadShellsAtom)[0];
      expect(before?.creatorThreadId).toBe(creator);
      expect(before?.creatorGrouping).toBe("grouped");
      registry.set(
        snapshotAtom(environmentId),
        applyShellStreamEvent(snapshot, {
          kind: "thread.updated",
          location: "active",
          sequence: 1,
          thread: { ...ordinary, creatorGrouping: "independent" },
        }),
      );
      const after = registry.get(threads.navigationThreadShellsAtom)[0];
      expect(after?.creatorThreadId).toBe(creator);
      expect(after?.creatorGrouping).toBe("independent");
      expect(after?.environmentId).toBe(environmentId);
      expect(after?.lineage).toEqual(ordinary.lineage);
      expect(after?.source.createdBy).toBe("agent");
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it.each(["stopping", "failed"] as const)(
    "keeps a stranded native %s archive repair in navigation until its owner returns",
    (status) => {
      const { registry, threads, snapshotAtom } = makeHarness();
      const owner = {
        ...v2ThreadShell,
        archivedAt: DateTime.makeUnsafe("2026-10-07T00:00:00.000Z"),
      };
      const child = {
        ...v2ThreadShell,
        id: ThreadId.make("stranded-native"),
        creationSource: "provider" as const,
        lineage: {
          rootThreadId: owner.id,
          parentThreadId: owner.id,
          relationshipToParent: "subagent" as const,
        },
        archivePending: {
          threadId: owner.id,
          commandId: CommandId.make("repair-archive"),
          childDisposition: "stop_and_archive" as const,
          childThreadIds: [],
          archiveThreadIds: [],
          promoteThreadIds: [],
          status,
        },
      };
      const dispose = registry.mount(threads.navigationThreadShellsAtom);
      try {
        registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [owner, child] });
        expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual(
          [child.id],
        );
        registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [child] });
        expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual(
          [child.id],
        );
        registry.set(snapshotAtom(environmentId), {
          ...v2ShellSnapshot,
          threads: [v2ThreadShell, child],
        });
        expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual(
          [owner.id],
        );
        expect(registry.get(threads.threadShellsAtom)[1]?.lineage.independent).toBeUndefined();
        const nestedOwner = {
          ...child,
          archivePending: { ...child.archivePending, threadId: child.id },
        };
        const nestedChild = {
          ...nestedOwner,
          id: ThreadId.make("nested-participant"),
          lineage: { ...child.lineage, parentThreadId: nestedOwner.id },
        };
        registry.set(snapshotAtom(environmentId), {
          ...v2ShellSnapshot,
          threads: [v2ThreadShell, nestedOwner, nestedChild],
        });
        expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual(
          [owner.id, nestedOwner.id],
        );
      } finally {
        dispose();
        registry.dispose();
      }
    },
  );

  it("retains archived subagent cleanup recovery until the cleanup settles", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const recovery = {
      ...v2ThreadShell,
      id: ThreadId.make("archived-cleanup"),
      archivedAt: v2ThreadShell.updatedAt,
      deletedAt: v2ThreadShell.updatedAt,
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
      worktreeCleanup: {
        status: "deleting" as const,
        repositoryRoot: "/repo",
        worktreePath: "/repo-worktrees/recovery",
        startedAt: DateTime.formatIso(v2ThreadShell.updatedAt),
      },
    };
    let snapshot: OrchestrationV2ShellSnapshot = { ...v2ShellSnapshot, threads: [recovery] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    try {
      expect(registry.get(threads.navigationThreadShellsAtom)).toMatchObject([
        { id: recovery.id, archivedAt: DateTime.formatIso(recovery.archivedAt) },
      ]);
      snapshot = applyShellStreamEvent(snapshot, {
        kind: "thread.updated",
        location: "active",
        sequence: 1,
        thread: {
          ...recovery,
          worktreeCleanup: {
            ...recovery.worktreeCleanup,
            status: "failed",
            failedAt: DateTime.formatIso(recovery.updatedAt),
            error: "worktree is busy",
          },
        },
      });
      registry.set(snapshotAtom(environmentId), snapshot);
      expect(registry.get(threads.navigationThreadShellsAtom)[0]?.worktreeCleanup?.status).toBe(
        "failed",
      );
      registry.set(snapshotAtom(environmentId), {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({ ...thread, worktreeCleanup: null })),
      });
      expect(registry.get(threads.navigationThreadShellsAtom)).toEqual([]);
      expect(registry.get(threads.threadShellsAtom)[0]?.archivedAt).toBe(
        DateTime.formatIso(recovery.archivedAt),
      );
      registry.set(
        snapshotAtom(environmentId),
        applyShellStreamEvent(snapshot, {
          kind: "thread.removed",
          location: "active",
          sequence: 2,
          threadId: recovery.id,
        }),
      );
      expect(registry.get(threads.threadShellsAtom)).toEqual([]);
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it("preserves ordered reference arrays when a middle thread changes", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: ["a", "b", "c"].map((id) => ({ ...v2ThreadShell, id: ThreadId.make(id) })),
    };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.threadRefsAtom);
    const before = registry.get(threads.threadRefsAtom);
    registry.set(
      snapshotAtom(environmentId),
      applyShellStreamEvent(snapshot, {
        kind: "thread.updated",
        location: "active",
        sequence: 1,
        thread: { ...snapshot.threads[1]!, title: "Updated" },
      }),
    );
    expect(registry.get(threads.threadRefsAtom)).toBe(before);
    dispose();
    registry.dispose();
  });

  it("keeps navigation stable on hidden subagent updates and retains user forks", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const fork = {
      ...child,
      id: ThreadId.make("fork"),
      lineage: { ...child.lineage, relationshipToParent: "fork" as const },
    };
    const snapshot = { ...v2ShellSnapshot, threads: [root, child, fork] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const before = registry.get(threads.navigationThreadShellsAtom);
    expect(before.map((thread) => thread.id)).toEqual([root.id, fork.id]);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [root, { ...child, title: "Child streaming" }, fork],
    });
    expect(registry.get(threads.navigationThreadShellsAtom)).toBe(before);
    expect(registry.get(threads.threadShellsAtom)).toHaveLength(3);
    dispose();
    registry.dispose();
  });

  it("keeps a live subagent question inside the parent without flagging its thread", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input" as const,
        createdAt: v2Now,
      },
    };
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const dispose = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))
        ?.pendingSubagentRequest,
    ).toBeNull();
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...child, status: "queued" as const }],
    });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...child, status: "completed" as const, activityRunStatus: null }],
    });
    expect(registry.get(inputs)).toEqual([]);
    const { activityRunStatus: _omitted, ...legacyChild } = child;
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...legacyChild, status: "completed" as const }],
    });
    expect(registry.get(inputs)).toEqual([]);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    dispose();
    registry.dispose();
  });

  it("flags the parent while a live subagent waits on a secret card", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("secret-card"),
        kind: "user_input" as const,
        createdAt: v2Now,
        blocking: true,
        userOnly: true,
      },
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))
        ?.pendingSubagentRequest,
    ).toBe("user_input");
    registry.dispose();
  });

  it("rolls a side chat's questions and approvals up to its parent row", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const sideChat = {
      ...root,
      id: ThreadId.make("side-chat"),
      status: "running" as const,
      activityRunStatus: "running" as const,
      latestRunId: RunId.make("side-chat-run"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    };
    const request = { id: RuntimeRequestId.make("ask"), createdAt: v2Now };
    const parentRef = { environmentId, threadId: root.id };
    const parent = threads.threadShellAtom(parentRef);
    const inputs = threads.childThreadInputsAtom(parentRef);
    const disposeParent = registry.mount(parent);
    const disposeInputs = registry.mount(inputs);
    const disposeNavigation = registry.mount(threads.navigationThreadShellsAtom);
    const withRequest = (
      kind: "user_input" | "command",
      options: { readonly blocking?: boolean } = {},
    ) =>
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        threads: [
          root,
          {
            ...sideChat,
            pendingRuntimeRequest: {
              ...request,
              kind,
              ...(options.blocking === undefined ? {} : { blocking: options.blocking }),
            },
          },
        ],
      });

    withRequest("user_input");
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");
    expect(childThreadInputsTitle(registry.get(inputs))).toBe("Side chat needs input");
    expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual([
      root.id,
    ]);

    withRequest("user_input", { blocking: false });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");

    withRequest("command");
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(childThreadInputsTitle(registry.get(inputs))).toBe("Side chat needs approval");

    const helper = {
      ...sideChat,
      id: ThreadId.make("side-chat-helper"),
      creationSource: "mcp" as const,
      lineage: {
        ...sideChat.lineage,
        parentThreadId: sideChat.id,
        relationshipToParent: "subagent" as const,
        sideChat: false,
      },
      pendingRuntimeRequest: { ...request, kind: "command" as const },
    };
    const sideChats = threads.sideChatsAtom(parentRef);
    const disposeSideChats = registry.mount(sideChats);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, sideChat, helper],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(
      registry.get(sideChats).map((thread) => [thread.id, thread.pendingSubagentRequest]),
    ).toEqual([[sideChat.id, "approval"]]);

    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, sideChat] });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(registry.get(sideChats).map((thread) => thread.pendingSubagentRequest)).toEqual([null]);
    expect(registry.get(inputs)).toEqual([]);
    disposeSideChats();
    disposeNavigation();
    disposeInputs();
    disposeParent();
    registry.dispose();
  });

  it("brings a parent back from Working while a nested subagent waits for approval", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("review"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const grandchild = {
      ...child,
      id: ThreadId.make("review-helper"),
      lineage: { ...child.lineage, parentThreadId: child.id },
    };
    const root = {
      ...v2ThreadShell,
      latestRunId: RunId.make("root-run"),
      status: "completed" as const,
      pendingBackgroundTasks: [
        { taskId: "review", kind: "subagent" as const, childThreadId: child.id },
      ],
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    const parent = threads.threadShellAtom({ environmentId, threadId: root.id });
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const disposeParent = registry.mount(parent);
    const disposeInputs = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, grandchild],
    });
    expect(isThreadWorking(registry.get(parent)!)).toBe(true);

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, { ...grandchild, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(isThreadWorking(registry.get(parent)!)).toBe(false);
    const asking = registry.get(inputs);
    expect(asking.map((thread) => thread.id)).toEqual([grandchild.id]);
    expect(childThreadInputsTitle(asking)).toBe("Subagent needs approval");

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [
        root,
        { ...child, lineage: { ...child.lineage, independent: true } },
        { ...grandchild, pendingRuntimeRequest: approval },
      ],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(registry.get(inputs)).toEqual([]);
    const promotedRef = { environmentId, threadId: child.id };
    expect(registry.get(threads.threadShellAtom(promotedRef))?.pendingSubagentRequest).toBe(
      "approval",
    );

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, grandchild],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(isThreadWorking(registry.get(parent)!)).toBe(true);
    disposeInputs();
    disposeParent();
    registry.dispose();
  });

  it("lists a task a linked environment runs for a listed thread under that thread", () => {
    const { registry, threads, snapshotAtom, catalogValueAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const parent = v2ThreadShell;
    const task = {
      ...v2ThreadShell,
      id: ThreadId.make("remote-task"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      delegatedFrom: { environmentId, threadId: parent.id, title: parent.title },
    };
    const helper = {
      ...task,
      id: ThreadId.make("remote-helper"),
      delegatedFrom: undefined,
      lineage: {
        ...task.lineage,
        parentThreadId: task.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [parent] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, helper],
    });
    const parentRef = { environmentId, threadId: parent.id };
    const inputs = threads.childThreadInputsAtom(parentRef);
    const disposeNavigation = registry.mount(threads.navigationThreadShellsAtom);
    const disposeParent = registry.mount(threads.threadShellAtom(parentRef));
    const disposeInputs = registry.mount(inputs);
    const listed = () =>
      registry
        .get(threads.navigationThreadShellsAtom)
        .map((thread) => `${thread.environmentId}/${thread.id}`);
    expect(listed()).toEqual([`${environmentId}/${parent.id}`]);

    // The helper the task started there asks for approval: the parent here hears of it.
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, { ...helper, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
      "approval",
    );
    expect(registry.get(inputs).map((thread) => `${thread.environmentId}/${thread.id}`)).toEqual([
      `${remoteEnvironmentId}/${helper.id}`,
    ]);

    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        task,
        { ...helper, pendingRuntimeRequest: { ...approval, kind: "user_input" as const } },
      ],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBeNull();
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([helper.id]);

    // A secret card needs the user, so it still reaches the parent here.
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        task,
        {
          ...helper,
          pendingRuntimeRequest: { ...approval, kind: "user_input" as const, userOnly: true },
        },
      ],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
      "user_input",
    );

    // Promotion leaves the requester reference, but the task and its nested approvals belong here.
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        { ...task, lineage: { ...task.lineage, independent: true } },
        { ...helper, pendingRuntimeRequest: approval },
      ],
    });
    expect(listed()).toEqual([
      `${environmentId}/${parent.id}`,
      `${remoteEnvironmentId}/${task.id}`,
    ]);
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBeNull();
    expect(registry.get(inputs)).toEqual([]);

    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, helper],
    });

    // A task whose parent is gone there is listed on its own, as is one whose
    // parent's environment is switched off.
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [] });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    // Archiving the parent here leaves the task there unarchived, so it is listed on its own.
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...parent, archivedAt: v2Now }],
    });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [parent] });
    expect(listed()).toEqual([`${environmentId}/${parent.id}`]);
    const catalog = registry.get(catalogValueAtom);
    const entries = new Map(catalog.entries);
    entries.set(environmentId, { ...entries.get(environmentId)!, enabled: false });
    registry.set(catalogValueAtom, { ...catalog, entries });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    disposeInputs();
    disposeParent();
    disposeNavigation();
    registry.dispose();
  });

  it("brings an approval up a chain of tasks across three environments to its root", () => {
    const thirdEnvironmentId = EnvironmentId.make("third-environment-v2");
    const { registry, threads, snapshotAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
      thirdEnvironmentId,
    ]);
    const root = v2ThreadShell;
    const running = {
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
    };
    const task = {
      ...v2ThreadShell,
      ...running,
      id: ThreadId.make("remote-task"),
      delegatedFrom: { environmentId, threadId: root.id, title: root.title },
    };
    const nestedTask = {
      ...v2ThreadShell,
      ...running,
      id: ThreadId.make("third-task"),
      delegatedFrom: { environmentId: remoteEnvironmentId, threadId: task.id, title: task.title },
    };
    // A task the middle one delegates back to the root's own environment.
    const returningTask = {
      ...nestedTask,
      id: ThreadId.make("returning-task"),
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root] });
    registry.set(snapshotAtom(remoteEnvironmentId), { ...v2ShellSnapshot, threads: [task] });
    registry.set(snapshotAtom(thirdEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...nestedTask, pendingRuntimeRequest: approval }],
    });
    const rootRef = { environmentId, threadId: root.id };
    const taskRef = { environmentId: remoteEnvironmentId, threadId: task.id };
    const disposeRoot = registry.mount(threads.threadShellAtom(rootRef));
    const disposeTask = registry.mount(threads.threadShellAtom(taskRef));
    expect(registry.get(threads.threadShellAtom(taskRef))?.pendingSubagentRequest).toBe("approval");
    expect(registry.get(threads.threadShellAtom(rootRef))?.pendingSubagentRequest).toBe("approval");

    // Once it is answered, neither stays flagged.
    registry.set(snapshotAtom(thirdEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [nestedTask],
    });
    expect(registry.get(threads.threadShellAtom(rootRef))?.pendingSubagentRequest).toBeNull();

    // Environments that delegate to each other still settle on the root's flag.
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...returningTask, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(threads.threadShellAtom(rootRef))?.pendingSubagentRequest).toBe("approval");
    disposeTask();
    disposeRoot();
    registry.dispose();
  });

  it.each([
    { reason: "switched-off", state: { enabled: false } },
    {
      reason: "unsupported",
      state: { enabled: true, unsupportedReason: "Use a compatible client." },
    },
  ])("leaves $reason environments out of navigation until restored", ({ state }) => {
    const { registry, threads, catalogValueAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const environmentsOf = () =>
      new Set(registry.get(threads.navigationThreadShellsAtom).map((t) => t.environmentId));
    expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));

    const setRemotePaused = (paused: boolean) => {
      const catalog = registry.get(catalogValueAtom);
      const entries = new Map(catalog.entries);
      entries.set(remoteEnvironmentId, {
        ...entries.get(remoteEnvironmentId)!,
        ...(paused ? state : { enabled: true, unsupportedReason: undefined }),
      });
      registry.set(catalogValueAtom, { ...catalog, entries });
    };
    setRemotePaused(true);
    expect(environmentsOf()).toEqual(new Set([environmentId]));
    setRemotePaused(false);
    expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));
    dispose();
    registry.dispose();
  });

  it("preserves project memberships on updates and keeps the same thread separate per environment", () => {
    const harness = makeHarness([environmentId, remoteEnvironmentId]);
    const otherThread = {
      ...v2ThreadShell,
      id: ThreadId.make("other-thread"),
      projectId: otherProjectId,
    };
    const snapshot = { ...v2ShellSnapshot, threads: [v2ThreadShell, otherThread] };
    harness.registry.set(harness.snapshotAtom(environmentId), snapshot);
    const membershipAtom = harness.threads.environmentThreadRefsByProjectAtom(environmentId);
    const listAtom = harness.threads.threadShellsForProjectRefsAtom([
      { environmentId: remoteEnvironmentId, projectId: v2ThreadShell.projectId },
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = harness.registry.mount(listAtom);
    try {
      const membership = harness.registry.get(membershipAtom);
      const before = harness.registry.get(listAtom);
      expect(before).toHaveLength(2);
      expect(before[0]).not.toBe(before[1]);
      expect(before.map((thread) => thread.environmentId)).toEqual([
        remoteEnvironmentId,
        environmentId,
      ]);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [v2ThreadShell, { ...otherThread, title: "Changed elsewhere" }],
      });
      expect(harness.registry.get(membershipAtom)).toBe(membership);
      expect(harness.registry.get(listAtom)).toBe(before);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [{ ...v2ThreadShell, projectId: otherProjectId }, otherThread],
      });
      expect(harness.registry.get(listAtom)).toEqual([before[0]]);
      harness.registry.set(harness.snapshotAtom(remoteEnvironmentId), {
        ...v2ShellSnapshot,
        threads: [],
      });
      expect(harness.registry.get(listAtom)).toEqual([]);
    } finally {
      disposeList();
      harness.registry.dispose();
    }
  });

  it("keeps the quiet shell through streaming ticks and follows every change once the run stops", () => {
    const harness = makeHarness();
    const runId = RunId.make("streaming-run");
    const running: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    setThread(running, 1);
    const ref = { environmentId, threadId: v2ThreadShell.id };
    const quietAtom = harness.threads.quietThreadShellAtom(ref);
    const dispose = harness.registry.mount(quietAtom);
    try {
      const first = harness.registry.get(quietAtom);
      setThread({ ...running, updatedAt: at(1), itemCount: 4, visibleItemCount: 3 }, 2);
      expect(harness.registry.get(quietAtom)).toBe(first);
      expect(harness.registry.get(harness.threads.threadShellAtom(ref))?.itemCount).toBe(4);

      setThread({ ...running, updatedAt: at(2), itemCount: 5, title: "Renamed" }, 3);
      const renamed = harness.registry.get(quietAtom);
      expect(renamed?.title).toBe("Renamed");

      const stopped: OrchestrationV2ThreadShell = {
        ...running,
        activeRunId: null,
        status: "completed",
      };
      setThread({ ...stopped, title: "Renamed", updatedAt: at(3) }, 4);
      const completed = harness.registry.get(quietAtom);
      expect(completed).not.toBe(renamed);
      setThread({ ...stopped, title: "Renamed", updatedAt: at(4) }, 5);
      expect(harness.registry.get(quietAtom)?.updatedAt).toBe(DateTime.formatIso(at(4)));
      expect(harness.registry.get(quietAtom)).not.toBe(completed);
    } finally {
      dispose();
      harness.registry.dispose();
    }
  });

  it("keeps the quiet shell list through streaming ticks", () => {
    const harness = makeHarness();
    const runId = RunId.make("streaming-list-run");
    const running: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    setThread(running, 1);
    const listAtom = harness.threads.quietThreadShellsAtom;
    const dispose = harness.registry.mount(listAtom);
    try {
      const first = harness.registry.get(listAtom);
      expect(first).toHaveLength(1);
      setThread({ ...running, updatedAt: DateTime.add(v2Now, { seconds: 1 }), itemCount: 4 }, 2);
      expect(harness.registry.get(listAtom)).toBe(first);

      setThread({ ...running, title: "Renamed" }, 3);
      expect(harness.registry.get(listAtom)).not.toBe(first);
      expect(harness.registry.get(listAtom)[0]?.title).toBe("Renamed");
    } finally {
      dispose();
      harness.registry.dispose();
    }
  });
});

describe("movedThreadCopyKeys", () => {
  it("hides a moved thread's copy only where its continuation is listed too", () => {
    const box = EnvironmentId.make("environment-box");
    const elsewhere = EnvironmentId.make("environment-elsewhere");
    const departed = (id: string, to: EnvironmentId, threadId: string) => ({
      environmentId,
      id: ThreadId.make(id),
      handoff: {
        state: "departed" as const,
        handoffId: id,
        environmentId: to,
        label: "Box",
        threadId: ThreadId.make(threadId),
      },
    });
    const keys = movedThreadCopyKeys([
      departed("thread-followed", box, "thread-there"),
      departed("thread-out-of-reach", elsewhere, "thread-unlisted"),
      { environmentId: box, id: ThreadId.make("thread-there"), handoff: null },
    ]);
    expect([...keys]).toEqual([
      threadKey({ environmentId, threadId: ThreadId.make("thread-followed") }),
    ]);
  });
});

describe("resolveListedAncestorThreadRef", () => {
  type Thread = Parameters<typeof resolveListedAncestorThreadRef>[1][number];
  const otherEnvironmentId = EnvironmentId.make("environment-other");
  const ref = (environment: EnvironmentId, threadId: ThreadId) => ({
    environmentId: environment,
    threadId,
  });
  const listed = (
    id: string,
    environment = environmentId,
    overrides?: Partial<Thread>,
  ): Thread => ({
    id: ThreadId.make(id),
    environmentId: environment,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    archivedAt: null,
    delegatedFrom: null,
    ...overrides,
  });
  const subagentOf = (id: string, parentId: ThreadId, environment = environmentId) =>
    listed(id, environment, {
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });
  const rowOf = (threadId: ThreadId, environment: EnvironmentId, threads: readonly Thread[]) =>
    resolveListedAncestorThreadRef(ref(environment, threadId), threads);

  it("maps an open subagent to its nearest listed ancestor", () => {
    const root = listed("thread-root");
    const fork = listed("thread-fork", environmentId, {
      lineage: { rootThreadId: root.id, parentThreadId: root.id, relationshipToParent: "fork" },
    });
    const child = subagentOf("thread-child", root.id);
    const grandchild = subagentOf("thread-grandchild", child.id);
    const forkChild = subagentOf("thread-fork-child", fork.id);
    const orphan = subagentOf("thread-orphan", ThreadId.make("thread-missing"));
    const elsewhere = subagentOf("thread-elsewhere", root.id, otherEnvironmentId);
    const threads = [root, fork, child, grandchild, forkChild, orphan, elsewhere];

    expect(rowOf(child.id, environmentId, threads)).toEqual(ref(environmentId, root.id));
    expect(rowOf(grandchild.id, environmentId, threads)).toEqual(ref(environmentId, root.id));
    expect(rowOf(forkChild.id, environmentId, threads)).toEqual(ref(environmentId, fork.id));
    expect(rowOf(elsewhere.id, otherEnvironmentId, threads)).toEqual(
      ref(otherEnvironmentId, elsewhere.id),
    );
    expect(rowOf(orphan.id, environmentId, threads)).toEqual(ref(environmentId, orphan.id));
    const loopA = subagentOf("thread-loop-a", ThreadId.make("thread-loop-b"));
    const loopB = subagentOf("thread-loop-b", loopA.id);
    expect(rowOf(loopA.id, environmentId, [loopA, loopB])).toEqual(ref(environmentId, loopA.id));
  });

  it("maps an open task a linked environment delegated to its listed parent", () => {
    const parent = listed("thread-parent", remoteEnvironmentId);
    const task = listed("thread-task", environmentId, {
      delegatedFrom: { environmentId: remoteEnvironmentId, threadId: parent.id, title: "Parent" },
    });

    expect(rowOf(task.id, environmentId, [parent, task])).toEqual(
      ref(remoteEnvironmentId, parent.id),
    );
  });
});
