import { makeThreadShellFixture } from "../../test-fixtures";
import type { resolveThreadArchiveFamily } from "./threadArchive";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ThreadTitleRegenerationOutcome,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  connectedEnvironmentIds: [] as EnvironmentId[],
  pendingOrder: null as object | null,
  dropBusy: false,
  holdingRows: false,
  failedAction: null as string | null,
  titleOutcome: null as ThreadTitleRegenerationOutcome | null,
  archivedRefreshes: [] as string[],
  onArchivedRefresh: undefined as (() => void) | undefined,
  scopes: new Map<string, Set<string>>(),
  shells: [] as EnvironmentThreadShell[],
  archiveFamily: undefined as Parameters<typeof resolveThreadArchiveFamily>[0] | undefined,
  archiveFamilyError: undefined as Error | undefined,
  archiveMutationError: undefined as Error | undefined,
  archiveFamilyReads: [] as { environmentId: string; input: { threadId: string } }[],
  archiveSupport: true as boolean | undefined,
  alertMessages: [] as string[],
  requests: [] as {
    action: string;
    environmentId: string;
    input: { threadId: string; orderKey?: string; snoozedUntil?: string; reason?: string };
  }[],
  dialogs: [] as { onConfirm: () => void }[],
  alerts: [] as {
    title: string;
    buttons?: { text: string; onPress?: () => void }[];
  }[],
  afterRequest: undefined as (() => void) | undefined,
  unsettleValue: undefined as unknown,
  heldActions: new Map<string, Promise<void>>(),
  afterAlert: undefined as (() => void) | undefined,
}));

const reviewThread = vi.hoisted(() => vi.fn());
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => reviewThread,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: vi.fn().mockReturnValue("ask-id") }));
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("../../lib/useStableCallback", () => ({
  useStableCallback: (callback: unknown) => callback,
}));
vi.mock("expo-haptics", () => ({
  impactAsync: async () => {},
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string, message: string, buttons?: { text: string; onPress?: () => void }[]) => {
    state.alerts.push({ title, buttons });
    state.alertMessages.push(message);
    state.afterAlert?.();
  },
  confirm: (dialog: { onConfirm: () => void }) => state.dialogs.push(dialog),
}));
vi.mock("../archive/useArchivedThreadSnapshots", () => ({
  refreshArchivedThreadsForEnvironment: (environmentId: string) => {
    state.archivedRefreshes.push(environmentId);
    state.onArchivedRefresh?.();
  },
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readEnvironmentScopeDenied: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) !== true,
}));
vi.mock("../../state/presentation", () => ({
  connectedEnvironmentIdsAtom: "connected-environments",
}));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: "server-configs",
}));
vi.mock("../../state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectAtom: Atom.family(() => Atom.make(null)) } };
});
vi.mock("../../state/atom-registry", async () => {
  const registry = (await import("effect/reactivity")).AtomRegistry.make();
  const stub = {
    set: (_atom: string, value: boolean) => {
      state.dropBusy = value;
    },
    get: (atom: string) =>
      atom === "connected-environments"
        ? state.connectedEnvironmentIds
        : atom === "thread-drop-busy"
          ? state.dropBusy
          : atom === "steady-shells-holding"
            ? state.holdingRows
            : atom === "thread-shells"
              ? state.shells
              : atom === "queued-thread-keys" ||
                  atom === "pending-sync" ||
                  atom === "annotation-hidden-thread-keys"
                ? new Set<string>()
                : new Map(
                    [...state.scopes.keys()].map((environmentId) => [
                      environmentId,
                      {
                        environment: {
                          capabilities: {
                            threadSettlement: true,
                            threadArchiveFamilies: true,
                            threadArchiveFamiliesV2: state.archiveSupport,
                            threadSnooze: true,
                            threadPinning: true,
                            threadPinReorder: true,
                            threadTitleRegeneration: true,
                          },
                        },
                      },
                    ]),
                  ),
  };
  // Real atoms such as composerDraftsAtom go to a real registry; strings are stubbed state.
  return {
    appAtomRegistry: {
      get: (atom: unknown) =>
        typeof atom === "string"
          ? stub.get(atom)
          : registry.get(atom as Parameters<typeof registry.get>[0]),
      set: (atom: unknown, value: unknown) =>
        typeof atom === "string"
          ? stub.set(atom, value as boolean)
          : registry.set(atom as Parameters<typeof registry.set>[0], value),
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === "archive-family"
      ? async (request: { environmentId: string; input: { threadId: string } }) => {
          state.archiveFamilyReads.push(request);
          if (!state.scopes.get(request.environmentId)?.has(AuthOrchestrationOperateScope)) {
            return AsyncResult.failure(Cause.fail(new Error("Thread operation denied")));
          }
          return state.archiveFamilyError === undefined
            ? AsyncResult.success(
                state.archiveFamily ??
                  makeArchiveDecision([
                    state.shells.find(
                      (thread) =>
                        thread.id === request.input.threadId &&
                        thread.environmentId === request.environmentId,
                    ) ??
                      makeThread({
                        id: ThreadId.make(request.input.threadId),
                        environmentId: EnvironmentId.make(request.environmentId),
                      }),
                  ]),
              )
            : AsyncResult.failure(Cause.fail(state.archiveFamilyError));
        }
      : command,
}));
vi.mock("../../state/use-thread-outbox", () => ({ queuedThreadKeysAtom: "queued-thread-keys" }));
vi.mock("../../state/thread-order", () => ({
  threadDropBusyAtom: "thread-drop-busy",
  getPendingThreadOrder: () => state.pendingOrder,
  beginPendingThreadOrder: () => {
    state.pendingOrder = {};
    return {
      isPending: () => state.pendingOrder !== null,
      complete: () => {
        state.pendingOrder = null;
      },
      cancel: () => {
        state.pendingOrder = null;
      },
    };
  },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    threadShellsAtom: "thread-shells",
    navigationThreadShellsAtom: "thread-shells",
  },
  steadyNavigationThreadShellsAtom: "thread-shells",
  steadyAnnotationHiddenThreadKeysAtom: "annotation-hidden-thread-keys",
  steadyShellsHoldingAtom: "steady-shells-holding",
  threadEnvironment: {
    pendingSyncAtom: () => "pending-sync",
    loadArchiveFamily: "archive-family",
    ...Object.fromEntries(
      [
        "archive",
        "unarchive",
        "delete",
        "settle",
        "unsettle",
        "snooze",
        "unsnooze",
        "pin",
        "unpin",
        "reorderPin",
        "reorderActive",
        "updateMetadata",
        "regenerateTitle",
      ].map((action) => [
        action,
        async (request: {
          environmentId: string;
          input: { threadId: string; orderKey?: string };
        }) => {
          state.requests.push({ action, ...request });
          await state.heldActions.get(action);
          if (!state.scopes.get(request.environmentId)?.has(AuthOrchestrationOperateScope)) {
            return AsyncResult.failure(Cause.fail(new Error("Thread operation denied")));
          }
          if (action === state.failedAction)
            return AsyncResult.failure(Cause.fail(new Error("Server rejected action")));
          state.afterRequest?.();
          if (action === "archive" && state.archiveMutationError)
            return AsyncResult.failure(Cause.fail(state.archiveMutationError));
          return AsyncResult.success(
            action === "regenerateTitle"
              ? state.titleOutcome
              : action === "unsettle"
                ? state.unsettleValue
                : undefined,
          );
        },
      ]),
    ),
  },
}));

import { appAtomRegistry } from "../../state/atom-registry";
import { composerDraftsAtom } from "../../state/use-composer-drafts";
import { dismissThreadUndoNotice, readThreadUndoNotice } from "./thread-undo-notice";
import { useThreadListActions } from "./useThreadListActions";

const primaryEnvironmentId = EnvironmentId.make("primary");
const otherEnvironmentId = EnvironmentId.make("other");

function makeThread(input: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return makeThreadShellFixture({
    id: ThreadId.make("thread"),
    title: "Thread",
    environmentId: primaryEnvironmentId,
    projectId: ProjectId.make("project"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
    ...input,
  });
}

function makeArchiveDecision(
  threads: EnvironmentThreadShell[],
  children: EnvironmentThreadShell[] = [],
  options: Partial<Parameters<typeof resolveThreadArchiveFamily>[0]> = {},
): Parameters<typeof resolveThreadArchiveFamily>[0] {
  return {
    threads,
    children,
    childThreadIds: children.map((child) => child.id),
    promotableChildThreadIds: [],
    keptThreadIds: [],
    activeChildThreadIds: [],
    activeThreadIds: [],
    unreadThreadIds: [],
    protectedChildThreadIds: [],
    nativeStopCount: 0,
    requiresConfirmation: false,
    canPromote: false,
    canStopAndArchive: true,
    activeChildren: [],
    activeThreads: [],
    unreadThreads: [],
    protectedChildren: [],
    ...options,
  };
}

const mutationCases = [
  ["archiveThread", "archive"],
  ["settleThread", "settle"],
  ["unsettleThread", "unsettle"],
  ["snoozeThread", "snooze"],
  ["unsnoozeThread", "unsnooze"],
  ["pinThread", "pin"],
  ["unpinThread", "unpin"],
  ["regenerateThreadTitle", "regenerateTitle"],
] as const;

beforeEach(() => {
  state.connectedEnvironmentIds = [primaryEnvironmentId, otherEnvironmentId];
  state.failedAction = null;
  state.titleOutcome = null;
  state.archivedRefreshes = [];
  state.onArchivedRefresh = undefined;
  state.pendingOrder = null;
  state.dropBusy = false;
  state.holdingRows = false;
  state.scopes = new Map([
    [primaryEnvironmentId, new Set([AuthOrchestrationOperateScope])],
    [otherEnvironmentId, new Set<string>()],
  ]);
  state.requests = [];
  state.shells = [];
  state.archiveFamily = undefined;
  state.archiveFamilyError = undefined;
  state.archiveMutationError = undefined;
  state.archiveFamilyReads = [];
  state.archiveSupport = true;
  state.alertMessages = [];
  state.dialogs = [];
  state.alerts = [];
  state.afterRequest = undefined;
  state.unsettleValue = undefined;
  state.heldActions = new Map();
  state.afterAlert = undefined;
});

afterEach(() => {
  dismissThreadUndoNotice();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("reports a failed title generation as unsuccessful and allows another request", async () => {
  const actions = useThreadListActions();
  const thread = makeThread();
  state.titleOutcome = { status: "failed", message: "Model unavailable" };
  expect(await actions.regenerateThreadTitle(thread)).toBe(false);

  state.titleOutcome = { status: "renamed" };
  expect(await actions.regenerateThreadTitle(thread)).toBe(true);
});

describe("archive family reads", () => {
  const workingRuntime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "codex",
    lastError: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it.each([
    ["Stop active threads & archive", "stop_and_archive"],
    ["Cancel", null],
  ])(
    "asks before stopping a working owner with idle children: %s",
    async (buttonText, disposition) => {
      const root = makeThread({ runtime: workingRuntime });
      const child = makeThread({
        id: ThreadId.make("idle-child"),
        lineage: {
          rootThreadId: root.id,
          parentThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      state.shells = [root];
      state.archiveFamily = makeArchiveDecision([root, child], [child], {
        activeThreadIds: [root.id],
        activeThreads: [root],
        requiresConfirmation: true,
      });
      const archiving = useThreadListActions().archiveThread(root);
      await vi.waitFor(() => expect(state.alerts[0]?.buttons).toBeDefined());
      expect(state.archiveFamilyReads).toHaveLength(1);
      expect(state.requests).toEqual([]);
      expect(state.alertMessages[0]).toContain("Thread · Working");
      expect(state.alerts[0]?.buttons?.map(({ text }) => text)).toEqual([
        "Cancel",
        "Review",
        "Stop active threads & archive",
      ]);
      state.alerts[0]!.buttons!.find((button) => button.text === buttonText)!.onPress!();
      await archiving;
      expect(state.requests).toEqual(
        disposition === null
          ? []
          : [
              expect.objectContaining({
                action: "archive",
                input: {
                  threadId: root.id,
                  childDisposition: disposition,
                  expectedChildThreadIds: [child.id],
                },
              }),
            ],
      );
    },
  );

  it.each([
    ["Stop active threads & archive", "stop_and_archive"],
    ["Cancel", null],
  ])(
    "uses the authoritative working owner despite locally idle state: %s",
    async (buttonText, disposition) => {
      const local = makeThread({ title: "Stale title", runtime: null });
      const owner = { ...local, title: "Authoritative title", runtime: workingRuntime };
      const child = makeThread({
        id: ThreadId.make("idle-child"),
        lineage: {
          rootThreadId: owner.id,
          parentThreadId: owner.id,
          relationshipToParent: "subagent",
        },
      });
      state.shells = [local];
      state.archiveFamily = makeArchiveDecision([owner, child], [child], {
        activeThreadIds: [owner.id],
        activeThreads: [owner],
        requiresConfirmation: true,
      });
      const archiving = useThreadListActions().archiveThread(local);
      await vi.waitFor(() => expect(state.alerts[0]?.buttons).toBeDefined());
      expect(state.alerts[0]?.title).toContain("Authoritative title");
      expect(state.requests).toEqual([]);
      state.alerts[0]!.buttons!.find((button) => button.text === buttonText)!.onPress!();
      await archiving;
      expect(state.requests).toEqual(
        disposition === null
          ? []
          : [
              expect.objectContaining({
                action: "archive",
                input: {
                  threadId: owner.id,
                  childDisposition: disposition,
                  expectedChildThreadIds: [child.id],
                },
              }),
            ],
      );
    },
  );

  it("archives the authoritative idle standalone owner despite locally running state", async () => {
    const local = makeThread({ runtime: workingRuntime });
    state.shells = [local];
    state.archiveFamily = makeArchiveDecision([{ ...local, runtime: null }]);
    await useThreadListActions().archiveThread(local);
    expect(state.requests).toEqual([
      expect.objectContaining({
        action: "archive",
        input: {
          threadId: local.id,
          childDisposition: "archive_if_idle",
          expectedChildThreadIds: [],
        },
      }),
    ]);
    expect(state.alerts).toEqual([]);
  });

  it("archives idle owned children without granting stop consent", async () => {
    const root = makeThread();
    const child = makeThread({
      id: ThreadId.make("idle-child"),
      lineage: { rootThreadId: root.id, parentThreadId: root.id, relationshipToParent: "subagent" },
    });
    state.shells = [root];
    state.archiveFamily = makeArchiveDecision([root, child], [child]);
    await useThreadListActions().archiveThread(root);
    expect(state.alerts).toEqual([]);
    expect(state.requests).toEqual([
      expect.objectContaining({
        action: "archive",
        input: {
          threadId: root.id,
          childDisposition: "archive_if_idle",
          expectedChildThreadIds: [child.id],
        },
      }),
    ]);
  });

  it.each(["dismissed", "replaced"] as const)(
    "preserves the displayed failure when fresh mobile shells are %s",
    async (change) => {
      const owner = makeThread({ id: ThreadId.make("owner") });
      const pending = {
        threadId: owner.id,
        commandId: CommandId.make("observed-failure"),
        status: "failed" as const,
      };
      const displayedChild = makeThread({
        id: ThreadId.make("failed-child"),
        archivePending: pending,
        lineage: {
          rootThreadId: owner.id,
          parentThreadId: owner.id,
          relationshipToParent: "subagent",
        },
      });
      const latestChild = {
        ...displayedChild,
        archivePending:
          change === "dismissed"
            ? null
            : { ...pending, commandId: CommandId.make("newer-failure") },
      };
      state.shells = [owner, latestChild];
      state.archiveFamily = makeArchiveDecision([owner, latestChild], [latestChild]);
      state.archiveMutationError = new Error("This failed archive changed.");
      const rejected = new Promise<void>((resolve) => {
        state.afterAlert = resolve;
      });
      useThreadListActions().archiveThread(displayedChild);
      await rejected;
      expect(state.archiveFamilyReads).toEqual([
        { environmentId: owner.environmentId, input: { threadId: owner.id } },
      ]);
      expect(state.requests).toEqual([
        expect.objectContaining({
          action: "archive",
          input: {
            threadId: owner.id,
            childDisposition: "archive_if_idle",
            expectedChildThreadIds: [latestChild.id],
            expectedArchiveCommandId: pending.commandId,
          },
        }),
      ]);
      expect(state.alertMessages).toEqual(["This failed archive changed."]);
    },
  );

  it("reports newly active family rejection without resubmitting stop consent", async () => {
    const root = makeThread();
    const child = makeThread({
      id: ThreadId.make("idle-child"),
      lineage: { rootThreadId: root.id, parentThreadId: root.id, relationshipToParent: "subagent" },
    });
    state.shells = [root];
    state.archiveFamily = makeArchiveDecision([root, child], [child]);
    state.archiveMutationError = new Error(
      "This family now has work that needs attention. Review the archive choices again.",
    );
    await useThreadListActions().archiveThread(root);
    expect(state.requests).toEqual([
      expect.objectContaining({
        action: "archive",
        input: {
          threadId: root.id,
          childDisposition: "archive_if_idle",
          expectedChildThreadIds: [child.id],
        },
      }),
    ]);
    await vi.waitFor(() =>
      expect(state.alertMessages[0]).toContain("Review the archive choices again"),
    );
    expect(state.archiveFamilyReads).toHaveLength(1);
  });

  it("refreshes membership and asks for new consent after a failed native archive", async () => {
    const root = makeThread();
    const first = makeThread({ id: ThreadId.make("first-child"), title: "First child" });
    const added = makeThread({ id: ThreadId.make("added-child"), title: "Added child" });
    state.archiveFamily = makeArchiveDecision([root, first], [first], {
      activeThreadIds: [first.id],
      activeThreads: [first],
      requiresConfirmation: true,
    });
    state.archiveMutationError = new Error("The family changed. Review the archive choices again.");
    const actions = useThreadListActions();
    actions.archiveThread(root);
    await vi.waitFor(() => expect(state.alerts[0]?.buttons).toBeDefined());
    expect(
      state.alerts[0]!.buttons!.some((button) => button.text === "Keep running separately"),
    ).toBe(false);
    state.alerts[0]!.buttons!.find((button) => button.text === "Stop active threads & archive")!
      .onPress!();
    await vi.waitFor(() => expect(state.alerts[1]?.title).toBe("Could not archive thread"));
    expect(state.requests[0]?.input).toEqual({
      threadId: root.id,
      childDisposition: "stop_and_archive",
      expectedChildThreadIds: [first.id],
    });

    state.archiveMutationError = undefined;
    state.archiveFamily = makeArchiveDecision([root, first, added], [first, added], {
      activeThreadIds: [first.id, added.id],
      activeThreads: [first, added],
      requiresConfirmation: true,
    });
    actions.archiveThread(root);
    await vi.waitFor(() => expect(state.alerts[2]?.buttons).toBeDefined());
    expect(state.archiveFamilyReads).toHaveLength(2);
    expect(state.requests).toHaveLength(1);
    expect(state.alertMessages[2]).toContain("Added child · Working");
    expect(state.alerts[2]?.buttons?.map(({ text }) => text)).toEqual([
      "Cancel",
      "Review",
      "Stop active threads & archive",
    ]);
    state.alerts[2]!.buttons!.find((button) => button.text === "Stop active threads & archive")!
      .onPress!();
    await vi.waitFor(() => expect(state.requests).toHaveLength(2));
    expect(state.requests[1]?.input).toEqual({
      threadId: root.id,
      childDisposition: "stop_and_archive",
      expectedChildThreadIds: [first.id, added.id],
    });
  });

  it("reviews an unread owner without consenting to stop newly active work", async () => {
    const root = makeThread();
    const child = makeThread({
      id: ThreadId.make("idle-child"),
      lineage: {
        rootThreadId: root.id,
        parentThreadId: root.id,
        relationshipToParent: "subagent",
      },
    });
    state.shells = [root];
    state.archiveFamily = makeArchiveDecision([root, child], [child], {
      unreadThreadIds: [root.id],
      unreadThreads: [root],
      requiresConfirmation: true,
    });
    const archiving = useThreadListActions().archiveThread(root);
    await vi.waitFor(() => expect(state.alerts[0]?.buttons).toBeDefined());
    expect(state.requests).toEqual([]);
    expect(state.alertMessages[0]).toContain("Thread · Unread");
    expect(state.alerts[0]?.buttons?.map(({ text }) => text)).toEqual([
      "Cancel",
      "Review",
      "Archive unread threads",
    ]);
    state.alerts[0]!.buttons!.find((button) => button.text === "Archive unread threads")!
      .onPress!();
    await archiving;
    expect(state.requests).toEqual([
      expect.objectContaining({
        action: "archive",
        input: {
          threadId: root.id,
          childDisposition: "archive_after_review",
          expectedChildThreadIds: [child.id],
        },
      }),
    ]);
  });

  it("offers review without archive for protected family members", async () => {
    const root = makeThread();
    const protectedChild = makeThread({ id: ThreadId.make("persistent-child"), persistent: true });
    state.archiveFamily = makeArchiveDecision([root, protectedChild], [protectedChild], {
      protectedChildThreadIds: [protectedChild.id],
      protectedChildren: [protectedChild],
      requiresConfirmation: true,
      canPromote: false,
      canStopAndArchive: false,
    });
    useThreadListActions().archiveThread(root);
    await vi.waitFor(() => expect(state.alerts[0]?.buttons).toBeDefined());
    expect(state.requests).toEqual([]);
    expect(state.alerts[0]?.buttons?.map(({ text }) => text)).toEqual(["Close", "Review"]);
    expect(state.alertMessages[0]).toMatch(/persistent|protected/i);
    state.alerts[0]!.buttons![0]!.onPress!();
    expect(state.requests).toEqual([]);
  });

  it.each(["missing", "persistent"] as const)(
    "blocks archive when the authoritative owner is %s",
    async (kind) => {
      const local = makeThread();
      state.shells = [local];
      state.archiveFamily = makeArchiveDecision(
        kind === "missing" ? [] : [{ ...local, persistent: true }],
      );
      await useThreadListActions().archiveThread(local);
      expect(state.requests).toEqual([]);
      expect(state.alertMessages[0]).toContain(
        kind === "missing" ? "owner is no longer available" : "persistent protection",
      );
    },
  );

  it.each(["none", "fork", "independent"] as const)(
    "confirms working standalone archive after the family read: %s",
    async (kind) => {
      const root = makeThread({ runtime: workingRuntime });
      const unrelated = makeThread({
        id: ThreadId.make("unowned-child"),
        lineage: {
          rootThreadId: root.id,
          parentThreadId: root.id,
          relationshipToParent: kind === "fork" ? "fork" : "subagent",
          ...(kind === "independent" ? { independent: true } : {}),
        },
      });
      state.shells = [root];
      state.archiveFamily = makeArchiveDecision(kind === "none" ? [root] : [root, unrelated], [], {
        activeThreadIds: [root.id],
        activeThreads: [root],
        requiresConfirmation: true,
      });
      const archiving = useThreadListActions().archiveThread(root);
      await vi.waitFor(() => expect(state.alerts[0]?.buttons).toBeDefined());
      expect(state.archiveFamilyReads).toHaveLength(1);
      expect(state.requests).toEqual([]);
      expect(state.alertMessages[0]).toContain("Thread · Working");
      expect(state.alerts[0]?.buttons?.map(({ text }) => text)).toEqual([
        "Cancel",
        "Review",
        "Stop active threads & archive",
      ]);
      state.alerts[0]!.buttons!.find((button) => button.text === "Stop active threads & archive")!
        .onPress!();
      await archiving;
      expect(state.requests).toEqual([
        expect.objectContaining({
          action: "archive",
          input: {
            threadId: root.id,
            childDisposition: "stop_and_archive",
            expectedChildThreadIds: [],
          },
        }),
      ]);
    },
  );

  it.each([undefined, false])(
    "requires a server update before querying legacy-only archive families (V2=%s)",
    async (support) => {
      state.archiveSupport = support;
      await useThreadListActions().archiveThread(makeThread());
      expect(state.archiveFamilyReads).toEqual([]);
      expect(state.requests).toEqual([]);
      expect(state.alerts[0]?.title).toBe("Server update required");
      expect(state.alertMessages[0]).toContain("Update this environment's server");
    },
  );
  it("confirms a live descendant reached through an inactive owner", async () => {
    const root = makeThread();
    const intermediate = makeThread({
      id: ThreadId.make("inactive-owner"),
      archivedAt: "2026-09-02T00:00:00.000Z",
      lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "subagent" },
    });
    const descendant = makeThread({
      id: ThreadId.make("live-descendant"),
      hasPendingApprovals: true,
      lineage: {
        parentThreadId: intermediate.id,
        rootThreadId: root.id,
        relationshipToParent: "subagent",
      },
    });
    state.shells = [root, descendant];
    state.archiveFamily = makeArchiveDecision([root, intermediate, descendant], [descendant], {
      activeThreadIds: [descendant.id],
      activeThreads: [descendant],
      requiresConfirmation: true,
      activeChildren: [descendant],
      activeChildThreadIds: [descendant.id],
    });
    const archiving = useThreadListActions().archiveThread(root);
    await vi.waitFor(() => expect(state.alerts[0]?.buttons).toBeDefined());
    expect(state.requests).toEqual([]);
    state.alerts[0]!.buttons!.find((button) => button.text === "Stop active threads & archive")!
      .onPress!();
    await archiving;
    expect(state.archiveFamilyReads).toEqual([
      { environmentId: root.environmentId, input: { threadId: root.id } },
    ]);
    expect(state.requests).toEqual([
      expect.objectContaining({
        action: "archive",
        environmentId: root.environmentId,
        input: {
          threadId: root.id,
          childDisposition: "stop_and_archive",
          expectedChildThreadIds: [descendant.id],
        },
      }),
    ]);
  });

  it("reports a failed family read and dispatches nothing", async () => {
    state.archiveFamilyError = new Error("Family unavailable");
    await useThreadListActions().archiveThread(makeThread());
    expect(state.requests).toEqual([]);
    expect(state.alerts).toEqual([{ title: "Could not archive thread", buttons: undefined }]);
  });
});

describe("thread action lifecycle", () => {
  it("blocks duplicate submissions until the first action finishes and then permits another", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    const first = actions.settleThread(thread);

    await expect(actions.settleThread(thread)).resolves.toBe(false);
    await expect(first).resolves.toBe(true);
    expect(state.requests).toHaveLength(1);

    await expect(actions.settleThread(thread)).resolves.toBe(true);
    expect(state.requests).toHaveLength(2);
  });

  it("propagates thrown action errors and releases the thread for retry", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    const error = new Error("Unexpected transport failure");
    state.afterRequest = () => {
      throw error;
    };

    await expect(actions.settleThread(thread)).rejects.toBe(error);
    state.afterRequest = undefined;

    await expect(actions.settleThread(thread)).resolves.toBe(true);
    expect(state.requests).toHaveLength(2);
  });
});

describe("thread list operation permissions", () => {
  it.each(mutationCases)(
    "%s rejects a retained callback after its environment loses permission",
    async (handler) => {
      const actions = useThreadListActions();
      state.scopes.get(primaryEnvironmentId)!.clear();

      await actions[handler](makeThread(), "2099-01-01T00:00:00.000Z");

      expect(state.requests).toEqual([]);
    },
  );

  it.each(mutationCases)("%s requires the target environment's permission", async (handler) => {
    await useThreadListActions()[handler](
      makeThread({ environmentId: otherEnvironmentId }),
      "2099-01-01T00:00:00.000Z",
    );

    expect(state.requests).toEqual([]);
  });

  it("rechecks permission after a retained delete confirmation, then clears the draft", async () => {
    const draft = { text: "unsent", attachments: [] };
    appAtomRegistry.set(composerDraftsAtom, { "primary:thread": draft, "primary:other": draft });
    useThreadListActions().confirmDeleteThread(makeThread());
    const confirm = state.dialogs[0]?.onConfirm;
    expect(confirm).toBeTypeOf("function");
    state.scopes.get(primaryEnvironmentId)!.clear();

    await confirm!();

    expect(state.requests).toEqual([]);
    expect(Object.keys(appAtomRegistry.get(composerDraftsAtom))).toContain("primary:thread");

    state.scopes.get(primaryEnvironmentId)!.add(AuthOrchestrationOperateScope);
    const deleted = new Promise<void>((resolve) => (state.onArchivedRefresh = resolve));
    confirm!();
    await deleted;

    expect(state.requests).toEqual([expect.objectContaining({ action: "delete" })]);
    expect(Object.keys(appAtomRegistry.get(composerDraftsAtom))).toEqual(["primary:other"]);
  });
});

describe("pinned thread operation permissions", () => {
  it("checks every materialization target before writing any keys", async () => {
    const moved = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z" });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("other-thread"),
        environmentId: otherEnvironmentId,
        pinnedAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-02T00:00:00.000Z",
      }),
    ];

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(false);
    expect(state.requests).toEqual([]);
  });

  it("moves a keyed thread past a read-only neighbor without writing that neighbor", async () => {
    const moved = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z", pinOrderKey: "m" });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("other-thread"),
        environmentId: otherEnvironmentId,
        pinnedAt: "2026-09-02T00:00:00.000Z",
        pinOrderKey: "g",
      }),
    ];

    // Rows that wait to show can hold order keys the server has replaced.
    state.holdingRows = true;
    expect(await useThreadListActions().moveThread(moved, "up")).toBe(false);
    expect(state.requests).toEqual([]);
    state.holdingRows = false;

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(true);
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "reorderPin", environmentId: primaryEnvironmentId }),
    ]);
  });

  it("rechecks permission between materialization writes", async () => {
    const moved = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z" });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("other-thread"),
        pinnedAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-02T00:00:00.000Z",
      }),
    ];
    state.afterRequest = () => state.scopes.get(primaryEnvironmentId)!.clear();

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(false);
    expect(state.requests).toHaveLength(1);
  });
});

describe("thread reorder connection availability", () => {
  const offlineNeighborCase = (pinnedAt: string | null) => {
    const moved = makeThread({ pinnedAt });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("offline-neighbor"),
        environmentId: otherEnvironmentId,
        createdAt: "2026-09-02T00:00:00.000Z",
        pinnedAt,
      }),
    ];
    state.scopes.get(otherEnvironmentId)?.add(AuthOrchestrationOperateScope);
    state.connectedEnvironmentIds = [primaryEnvironmentId];
    return moved;
  };

  it("rejects pinned materialization involving a cached capable offline neighbor", async () => {
    const moved = offlineNeighborCase("2026-09-02T00:00:00.000Z");

    const { moveThread } = useThreadListActions();
    expect(await moveThread(moved, "up")).toBe(false);
    expect(state.requests).toEqual([]);

    state.connectedEnvironmentIds = [primaryEnvironmentId, otherEnvironmentId];

    expect(await moveThread(moved, "up")).toBe(true);
    expect(state.requests).toHaveLength(2);
    expect(new Set(state.requests.map(({ environmentId }) => environmentId))).toEqual(
      new Set([primaryEnvironmentId, otherEnvironmentId]),
    );
  });

  it("moves an active thread past a cached offline neighbor by writing only itself", async () => {
    const moved = offlineNeighborCase(null);

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(true);
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "reorderActive", environmentId: primaryEnvironmentId }),
    ]);
  });

  it.each(["active", "pinned"] as const)(
    "uses the latest connection state in a retained %s move callback",
    async (section) => {
      const moved = makeThread({
        pinnedAt: section === "pinned" ? "2026-09-02T00:00:00.000Z" : null,
        pinOrderKey: section === "pinned" ? "m" : null,
        activeOrderKey: section === "active" ? "m" : null,
      });
      state.shells = [
        moved,
        makeThread({
          id: ThreadId.make("offline-neighbor"),
          environmentId: otherEnvironmentId,
          pinnedAt: moved.pinnedAt,
          pinOrderKey: section === "pinned" ? "g" : null,
          activeOrderKey: section === "active" ? "g" : null,
        }),
      ];
      const { moveThread } = useThreadListActions();
      state.connectedEnvironmentIds = [];

      expect(await moveThread(moved, "up")).toBe(false);
      expect(state.requests).toEqual([]);

      state.connectedEnvironmentIds = [primaryEnvironmentId];

      expect(await moveThread(moved, "up")).toBe(true);
      expect(state.requests).toEqual([
        expect.objectContaining({
          action: section === "pinned" ? "reorderPin" : "reorderActive",
          environmentId: primaryEnvironmentId,
        }),
      ]);
    },
  );
});

describe("thread action undo", () => {
  it.each([
    ["settleThread", "settle", "Settled", "unsettle"],
    ["snoozeThread", "snooze", "Snoozed", "unsnooze"],
  ] as const)(
    "%s keeps the successful request's undo when a duplicate is rejected",
    async (handler, action, notice, inverse) => {
      const actions = useThreadListActions();
      const thread = makeThread();
      const first = actions[handler](thread, "2099-01-01T09:00:00.000Z");

      expect(await actions[handler](thread, "2099-01-01T09:00:00.000Z")).toBe(false);
      expect(await first).toBe(true);
      expect(state.requests.map(({ action }) => action)).toEqual([action]);
      expect(readThreadUndoNotice()?.action).toBe(notice);
      await readThreadUndoNotice()!.undo();
      expect(state.requests.map(({ action }) => action)).toEqual([action, inverse]);
    },
  );

  it("re-snoozes a thread whose queued snooze an offline settle replaced", async () => {
    const snoozedUntil = "2099-01-01T09:00:00.000Z";
    const thread = makeThread({ pinnedAt: "2026-01-01T00:00:00.000Z", snoozedUntil });
    state.shells = [thread];
    await useThreadListActions().settleThread(thread);
    // Cancelling the queued settle also drops the snooze it replaced on the device.
    state.shells = [{ ...thread, snoozedUntil: null }];
    state.unsettleValue = { sequence: 0, cancelledOnDevice: true };
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["settle", "unsettle", "snooze"]);
    expect(state.requests[2]?.input.snoozedUntil).toBe(snoozedUntil);
  });

  it("keeps the latest unpin undo after concurrent unpin requests", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    expect(await Promise.all([actions.unpinThread(thread), actions.unpinThread(thread)])).toEqual([
      true,
      true,
    ]);
    expect(readThreadUndoNotice()?.action).toBe("Unpinned");
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin", "unpin", "pin"]);
  });

  it("rejects a concurrent archive request without sending another mutation", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    const first = actions.archiveThread(thread);
    expect(await actions.archiveThread(thread)).toBe(false);
    expect(await first).toBe(true);
    expect(state.requests.map(({ action }) => action)).toEqual(["archive"]);
    expect(state.archivedRefreshes).toEqual([primaryEnvironmentId]);
  });

  it("sends a different action while one is pending for the same thread", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    const settleResponse = Promise.withResolvers<void>();
    state.heldActions.set("settle", settleResponse.promise);

    const pending = [
      actions.settleThread(thread),
      actions.unsettleThread(thread),
      actions.settleThread(thread),
    ];
    settleResponse.resolve();

    expect(await Promise.all(pending)).toEqual([true, true, true]);
    expect(state.requests.map(({ action }) => action)).toEqual(["settle", "unsettle", "settle"]);
  });

  it("restores pin placement and snooze after settling, only once", async () => {
    const thread = makeThread({
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "m",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    expect(await useThreadListActions().settleThread(thread)).toBe(true);
    const undo = readThreadUndoNotice()!.undo;
    expect(readThreadUndoNotice()?.action).toBe("Settled");
    await undo();
    await undo();
    expect(state.requests.map(({ action }) => action)).toEqual([
      "settle",
      "unsettle",
      "pin",
      "snooze",
    ]);
    expect(state.requests[2]?.input).toEqual({ threadId: thread.id, orderKey: "m" });
    expect(state.requests[3]?.input).toEqual({
      threadId: thread.id,
      snoozedUntil: thread.snoozedUntil,
    });
    expect(readThreadUndoNotice()).toBeNull();
  });

  // regression: #21401 restore archive and thread action undo
  it("wakes a snoozed thread through the undo action", async () => {
    const thread = makeThread();
    await useThreadListActions().snoozeThread(thread, "2099-01-01T09:00:00.000Z");
    expect(readThreadUndoNotice()?.action).toBe("Snoozed");
    await readThreadUndoNotice()!.undo();
    expect(state.requests.at(-1)).toMatchObject({
      action: "unsnooze",
      environmentId: thread.environmentId,
      input: { threadId: thread.id, reason: "user" },
    });
  });

  it.each([null, "2099-01-01T09:00:00.000Z", "2000-01-01T09:00:00.000Z"])(
    "restores an unpinned thread's previous position and unexpired snooze (%s)",
    async (snoozedUntil) => {
      const thread = makeThread({
        pinnedAt: "2026-09-02T00:00:00.000Z",
        pinOrderKey: "m",
        snoozedUntil,
      });
      await useThreadListActions().unpinThread(thread);
      expect(readThreadUndoNotice()?.action).toBe("Unpinned");
      await readThreadUndoNotice()!.undo();
      // 2099 is the unexpired case; 2000 has long passed.
      const restoresSnooze = snoozedUntil === "2099-01-01T09:00:00.000Z";
      expect(state.requests.map(({ action }) => action)).toEqual(
        restoresSnooze ? ["unpin", "pin", "snooze"] : ["unpin", "pin"],
      );
      expect(state.requests[1]).toMatchObject({
        action: "pin",
        input: { threadId: thread.id, orderKey: "m" },
      });
      if (restoresSnooze) {
        expect(state.requests[2]).toMatchObject({
          action: "snooze",
          environmentId: thread.environmentId,
          input: { threadId: thread.id, snoozedUntil },
        });
      }
    },
  );

  it("restores a pin saved without an order key instead of moving it to the top", async () => {
    const thread = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z", pinOrderKey: null });
    state.shells = [
      thread,
      makeThread({
        id: ThreadId.make("arranged"),
        pinnedAt: "2026-09-03T00:00:00.000Z",
        pinOrderKey: "m",
      }),
    ];
    await useThreadListActions().unpinThread(thread);
    await readThreadUndoNotice()!.undo();
    expect(state.requests[1]).toMatchObject({ action: "pin" });
    expect(state.requests[1]?.input).toEqual({ threadId: thread.id });
  });

  it.each(["settleThread", "unpinThread"] as const)(
    "%s plans its undo from the live row when the list holds an older one",
    async (handler) => {
      const held = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z", pinOrderKey: "m" });
      const live = makeThread({
        pinnedAt: "2026-09-02T00:00:00.000Z",
        pinOrderKey: "t",
        snoozedUntil: "2099-01-01T09:00:00.000Z",
      });
      state.shells = [live];
      await useThreadListActions()[handler](held);
      await readThreadUndoNotice()!.undo();
      expect(state.requests.slice(-2)).toMatchObject([
        { action: "pin", input: { threadId: live.id, orderKey: "t" } },
        { action: "snooze", input: { threadId: live.id, snoozedUntil: live.snoozedUntil } },
      ]);
    },
  );

  // regression: #21401 restore archive and thread action undo
  it("does not restore snooze if undoing an unpin fails", async () => {
    const thread = makeThread({
      pinnedAt: "2026-09-02T00:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    await useThreadListActions().unpinThread(thread);
    state.failedAction = "pin";
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin", "pin"]);
  });

  it("invalidates a retained undo when another hook pins the thread", async () => {
    const thread = makeThread();
    await useThreadListActions().unpinThread(thread);
    const undo = readThreadUndoNotice()!.undo;
    await useThreadListActions().pinThread(thread);
    await undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin", "pin"]);
    expect(readThreadUndoNotice()).toBeNull();
  });

  // regression: #21401 restore archive and thread action undo
  it("does not offer undo for a failed action", async () => {
    state.failedAction = "settle";
    expect(await useThreadListActions().settleThread(makeThread())).toBe(false);
    expect(readThreadUndoNotice()).toBeNull();
  });

  it("stops restoring after a failed inverse command", async () => {
    const thread = makeThread({
      pinnedAt: "2026-09-02T00:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    await useThreadListActions().settleThread(thread);
    state.failedAction = "unsettle";
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["settle", "unsettle"]);
    expect(state.alerts.at(-1)?.title).toBe("Could not un-settle thread");
  });

  it("rechecks the destination permission before undoing", async () => {
    await useThreadListActions().unpinThread(makeThread());
    state.scopes.get(primaryEnvironmentId)!.clear();
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin"]);
  });

  // regression: #21401 restore archive and thread action undo
  it("expires undo after five seconds", async () => {
    vi.useFakeTimers();
    await useThreadListActions().unpinThread(makeThread());
    const undo = readThreadUndoNotice()!.undo;
    vi.advanceTimersByTime(5_000);
    expect(readThreadUndoNotice()).toBeNull();
    await undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin"]);
  });

  it("keeps the earlier Undo until archiving succeeds", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    await actions.settleThread(thread);
    state.failedAction = "archive";
    expect(await actions.archiveThread(thread)).toBe(false);
    expect(readThreadUndoNotice()?.action).toBe("Settled");

    state.failedAction = null;
    expect(await actions.archiveThread(thread)).toBe(true);
    expect(readThreadUndoNotice()).toBeNull();
  });

  // regression: #21401 restore archive and thread action undo
  it("refreshes the archive after archiving on a settlement-capable server", async () => {
    await useThreadListActions().archiveThread(makeThread());
    expect(state.requests.map(({ action }) => action)).toEqual(["archive"]);
    expect(state.archivedRefreshes).toEqual([primaryEnvironmentId]);
  });
});

describe("thread archive guard", () => {
  it("keeps active provider runs out of the archive without stop consent", async () => {
    const thread = makeThread({
      runtime: {
        status: "running",
        activeRunId: RunId.make("active-run"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-09-02T00:00:00.000Z",
      },
    });
    state.archiveFamily = makeArchiveDecision([thread], [], {
      activeThreadIds: [thread.id],
      activeThreads: [thread],
      requiresConfirmation: true,
    });
    state.afterAlert = () => {
      expect(state.requests).toEqual([]);
      expect(state.alerts.at(-1)?.buttons?.map(({ text }) => text)).toEqual([
        "Cancel",
        "Review",
        "Stop active threads & archive",
      ]);
      state.alerts.at(-1)!.buttons![0]!.onPress!();
    };
    expect(await useThreadListActions().archiveThread(thread)).toBe(false);
    expect(state.requests).toEqual([]);
    expect(state.archivedRefreshes).toEqual([]);
    expect(state.alerts.at(-1)?.title).toBe('Archive "Thread"?');

    // A list can hold a row from before the run started.
    state.shells = [thread];
    expect(await useThreadListActions().archiveThread(makeThread())).toBe(false);
    expect(state.requests).toEqual([]);
  });
});
