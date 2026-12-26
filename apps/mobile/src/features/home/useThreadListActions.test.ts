import { makeThreadShellFixture } from "../../test-fixtures";
import type { resolveThreadArchiveFamily } from "./threadArchive";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadTitleRegenerationOutcome } from "@t3tools/contracts/threadTitle";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  connectedEnvironmentIds: [] as EnvironmentId[],
  pendingOrder: null as object | null,
  dropBusy: false,
  holdingRows: false,
  /** Rows a replay keeps held after the latest rows show. */
  heldReplay: false,
  failedAction: null as string | null,
  failedMessage: "Server rejected action",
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
  dialogs: [] as { onConfirm: () => void; onCancel?: () => void }[],
  alerts: [] as {
    title: string;
    buttons?: { text: string; onPress?: () => void }[];
  }[],
  afterRequest: undefined as (() => void) | undefined,
  unsettleValue: undefined as unknown,
  heldActions: new Map<string, Promise<void>>(),
  afterAlert: undefined as (() => void) | undefined,
}));

vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mSource };
});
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
  confirm: (dialog: { onConfirm: () => void; onCancel?: () => void }) => state.dialogs.push(dialog),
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
  const Atom = await import("effect/reactivity/Atom");
  return { environmentProjects: { projectAtom: Atom.family(() => Atom.make(null)) } };
});
vi.mock("../../state/atom-registry", async () => {
  const registry = (await import("effect/reactivity/AtomRegistry")).make();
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
  showLatestThreadRows: () => {
    state.holdingRows = state.heldReplay;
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
        "markUnread",
      ].map((action) => [
        action,
        async (request: {
          environmentId: string;
          input: { threadId: string; orderKey?: string };
        }) => {
          state.requests.push({ action, ...request });
          await state.heldActions.get(`${action}:${request.input.threadId}`);
          await state.heldActions.get(action);
          if (!state.scopes.get(request.environmentId)?.has(AuthOrchestrationOperateScope)) {
            return AsyncResult.failure(Cause.fail(new Error("Thread operation denied")));
          }
          if (action === state.failedAction)
            return AsyncResult.failure(Cause.fail(new Error(state.failedMessage)));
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
  state.failedMessage = "Server rejected action";
  state.titleOutcome = null;
  state.archivedRefreshes = [];
  state.onArchivedRefresh = undefined;
  state.pendingOrder = null;
  state.dropBusy = false;
  state.holdingRows = false;
  state.heldReplay = false;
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

    // Held rows can carry order keys the server has replaced. A move shows the latest rows
    // first, and waits while a replay still holds some back.
    state.holdingRows = true;
    state.heldReplay = true;
    expect(await useThreadListActions().moveThread(moved, "up")).toBe(false);
    expect(state.requests).toEqual([]);
    state.heldReplay = false;

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(true);
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "reorderPin", environmentId: primaryEnvironmentId }),
    ]);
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
});

describe("thread action undo", () => {
  it("rejects a concurrent archive request without sending another mutation", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    const first = actions.archiveThread(thread);
    expect(await actions.archiveThread(thread)).toBe(false);
    expect(await first).toBe(true);
    expect(state.requests.map(({ action }) => action)).toEqual(["archive"]);
    expect(state.archivedRefreshes).toEqual([primaryEnvironmentId]);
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

  it.each(["2099-01-01T09:00:00.000Z"])(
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

  // regression: #21401 restore archive and thread action undo
  it("does not offer undo for a failed action", async () => {
    state.failedAction = "settle";
    expect(await useThreadListActions().settleThread(makeThread())).toBe(false);
    expect(readThreadUndoNotice()).toBeNull();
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

describe("bulk thread actions", () => {
  it("settles multiple threads with one bulk undo notice and only undoes still-current threads", async () => {
    const actions = useThreadListActions();
    const first = makeThread({
      id: ThreadId.make("t-1"),
      title: "First",
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "a",
    });
    const second = makeThread({
      id: ThreadId.make("t-2"),
      title: "Second",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });

    expect(await actions.settleThreads([first, second])).toBe(2);
    const notice = readThreadUndoNotice();
    expect(notice).toMatchObject({ action: "Settled", count: 2 });

    // Invalidating the first thread via another settle/unsettle prevents bulk undo from reverting it.
    await actions.unsettleThread(first);
    state.requests = [];
    await notice!.undo();

    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "unsettle:t-2",
      "snooze:t-2",
    ]);
    expect(readThreadUndoNotice()).toBeNull();
  });

  it("snoozes and unpins multiple threads with bulk undo, skipping unauthorized environments", async () => {
    const actions = useThreadListActions();
    const allowedA = makeThread({
      id: ThreadId.make("a"),
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "m",
    });
    const allowedB = makeThread({
      id: ThreadId.make("b"),
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "n",
    });
    const denied = makeThread({
      id: ThreadId.make("denied"),
      environmentId: otherEnvironmentId,
    });

    expect(
      await actions.snoozeThreads([allowedA, allowedB, denied], "2099-01-01T09:00:00.000Z"),
    ).toBe(2);
    expect(readThreadUndoNotice()).toMatchObject({ action: "Snoozed", count: 2 });
    expect(state.alerts).toHaveLength(1);
    await readThreadUndoNotice()!.undo();
    expect(
      state.requests
        .filter(({ action }) => action === "unsnooze")
        .map(({ input }) => input.threadId)
        .toSorted(),
    ).toEqual(["a", "b"]);

    state.requests = [];
    expect(await actions.unpinThreads([allowedA, allowedB])).toBe(2);
    expect(readThreadUndoNotice()).toMatchObject({ action: "Unpinned", count: 2 });
    await readThreadUndoNotice()!.undo();
    expect(
      state.requests
        .filter(({ action }) => action === "pin")
        .map(({ input }) => `${input.threadId}:${input.orderKey}`)
        .toSorted(),
    ).toEqual(["a:m", "b:n"]);
  });

  it("confirms bulk delete, rechecks permissions, clears drafts, and reports deleted keys", async () => {
    const actions = useThreadListActions();
    const first = makeThread({ id: ThreadId.make("d-1"), title: "One" });
    const second = makeThread({
      id: ThreadId.make("d-2"),
      environmentId: otherEnvironmentId,
      title: "Two",
    });
    const draft = { text: "unsent", attachments: [] };
    appAtomRegistry.set(composerDraftsAtom, {
      "primary:d-1": draft,
      "other:d-2": draft,
      "primary:keep": draft,
    });

    // Grant both environments when the dialog opens, then revoke one before confirming once.
    state.scopes.get(otherEnvironmentId)!.add(AuthOrchestrationOperateScope);
    let resolvePartialSettled: ((keys: ReadonlySet<string>) => void) | undefined;
    const partialSettled = new Promise<ReadonlySet<string>>((resolve) => {
      resolvePartialSettled = resolve;
    });
    let partialDeleted: ReadonlySet<string> | undefined;
    actions.confirmDeleteThreads(
      [first, second],
      (keys) => {
        partialDeleted = keys;
      },
      (keys) => resolvePartialSettled?.(keys),
    );
    const firstDialog = state.dialogs.at(-1);
    expect(firstDialog?.onConfirm).toBeTypeOf("function");

    state.scopes.get(otherEnvironmentId)!.clear();
    firstDialog!.onConfirm();
    const firstDeletedKeys = await partialSettled;
    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "delete:d-1",
    ]);
    expect([...firstDeletedKeys]).toEqual(["primary:d-1"]);
    expect([...(partialDeleted ?? [])]).toEqual(["primary:d-1"]);
    expect(Object.keys(appAtomRegistry.get(composerDraftsAtom)).toSorted()).toEqual([
      "other:d-2",
      "primary:keep",
    ]);

    // All-denied confirmation releases the guard so a fresh confirmation dialog can retry.
    state.requests = [];
    const retryTarget = makeThread({ id: ThreadId.make("d-3"), title: "Three" });
    appAtomRegistry.set(composerDraftsAtom, {
      "primary:d-3": draft,
      "primary:keep": draft,
    });
    let resolveDeniedSettled: ((keys: ReadonlySet<string>) => void) | undefined;
    const deniedSettled = new Promise<ReadonlySet<string>>((resolve) => {
      resolveDeniedSettled = resolve;
    });
    actions.confirmDeleteThreads([retryTarget], undefined, (keys) => resolveDeniedSettled?.(keys));
    const deniedDialog = state.dialogs.at(-1);
    state.scopes.get(primaryEnvironmentId)!.clear();
    deniedDialog!.onConfirm();
    expect([...(await deniedSettled)]).toEqual([]);
    expect(state.requests).toEqual([]);

    state.scopes.get(primaryEnvironmentId)!.add(AuthOrchestrationOperateScope);
    let resolveRetrySettled: ((keys: ReadonlySet<string>) => void) | undefined;
    const retrySettled = new Promise<ReadonlySet<string>>((resolve) => {
      resolveRetrySettled = resolve;
    });
    actions.confirmDeleteThreads([retryTarget], undefined, (keys) => resolveRetrySettled?.(keys));
    const retryDialog = state.dialogs.at(-1);
    expect(retryDialog).not.toBe(deniedDialog);
    retryDialog!.onConfirm();
    const retryDeletedKeys = await retrySettled;
    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "delete:d-3",
    ]);
    expect([...retryDeletedKeys]).toEqual(["primary:d-3"]);
    expect(Object.keys(appAtomRegistry.get(composerDraftsAtom))).toEqual(["primary:keep"]);
  });

  it("restores prior unexpired snooze timestamps when undoing bulk snooze", async () => {
    const actions = useThreadListActions();
    const priorSnooze = "2099-01-01T08:00:00.000Z";
    const resnoozed = makeThread({
      id: ThreadId.make("already-snoozed"),
      snoozedUntil: priorSnooze,
    });
    const fresh = makeThread({ id: ThreadId.make("fresh") });

    expect(await actions.snoozeThreads([resnoozed, fresh], "2099-01-02T09:00:00.000Z")).toBe(2);
    state.requests = [];
    await readThreadUndoNotice()!.undo();

    expect(state.requests).toHaveLength(2);
    expect(state.requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "snooze",
          input: { threadId: resnoozed.id, snoozedUntil: priorSnooze },
        }),
        expect.objectContaining({
          action: "unsnooze",
          input: { threadId: fresh.id, reason: "user" },
        }),
      ]),
    );
  });

  it("falls back to unsnooze when restoring a prior snooze fails as no longer in the future", async () => {
    const actions = useThreadListActions();
    const priorSnooze = "2099-01-01T08:00:00.000Z";
    const resnoozed = makeThread({
      id: ThreadId.make("expiring-snooze"),
      snoozedUntil: priorSnooze,
    });

    expect(await actions.snoozeThreads([resnoozed], "2099-01-02T09:00:00.000Z")).toBe(1);
    state.requests = [];
    state.failedAction = "snooze";
    state.failedMessage = `Thread ${resnoozed.id} snooze wake time ${priorSnooze} is not in the future.`;
    await readThreadUndoNotice()!.undo();

    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "snooze:expiring-snooze",
      "unsnooze:expiring-snooze",
    ]);
    expect(state.alerts).toEqual([]);
  });

  it("skips already-unpinned live rows in unpinThreads and already-settled live rows in settleThreads", async () => {
    const actions = useThreadListActions();
    const stalePinned = makeThread({
      id: ThreadId.make("already-unpinned"),
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "a",
    });
    const stillPinned = makeThread({
      id: ThreadId.make("still-pinned"),
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "b",
    });
    state.shells = [{ ...stalePinned, pinnedAt: null, pinOrderKey: null }, stillPinned];

    expect(await actions.unpinThreads([stalePinned, stillPinned])).toBe(1);
    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "unpin:still-pinned",
    ]);
    state.requests = [];
    await readThreadUndoNotice()!.undo();
    expect(state.requests).toEqual([
      expect.objectContaining({
        action: "pin",
        input: { threadId: "still-pinned", orderKey: "b" },
      }),
    ]);

    state.requests = [];
    const unsettled = makeThread({ id: ThreadId.make("u-1") });
    const staleActive = makeThread({ id: ThreadId.make("s-1") });
    const liveSettledAndSnoozed = makeThread({
      id: ThreadId.make("s-1"),
      settledOverride: "settled",
      settledAt: "2026-09-02T00:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    state.shells = [unsettled, liveSettledAndSnoozed];
    expect(await actions.settleThreads([unsettled, staleActive])).toBe(1);
    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "settle:u-1",
    ]);
    state.requests = [];
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "unsettle:u-1",
    ]);

    state.requests = [];
    expect(await actions.settleThreads([staleActive])).toBe(0);
    expect(state.requests).toEqual([]);
    expect(readThreadUndoNotice()).toBeNull();
  });

  it("preserves newer undo notices when an older batch finishes late and retires conflicting unpin claims on snooze", async () => {
    const actions = useThreadListActions();
    const threadA = makeThread({
      id: ThreadId.make("race-a"),
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "a",
    });
    const threadB = makeThread({
      id: ThreadId.make("race-b"),
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "b",
    });
    const threadC = makeThread({ id: ThreadId.make("race-c") });

    // 1. Slow older unpin batch must not replace a newer snooze notice.
    let releaseSlowUnpin: (() => void) | undefined;
    state.heldActions.set(
      "unpin:race-b",
      new Promise<void>((resolve) => {
        releaseSlowUnpin = resolve;
      }),
    );
    const slowUnpin = actions.unpinThreads([threadA, threadB]);
    expect(await actions.snoozeThread(threadC, "2099-01-01T09:00:00.000Z")).toBe(true);
    expect(readThreadUndoNotice()?.action).toBe("Snoozed");

    releaseSlowUnpin!();
    expect(await slowUnpin).toBe(2);
    expect(readThreadUndoNotice()?.action).toBe("Snoozed");
    dismissThreadUndoNotice();
    state.heldActions.clear();

    // 2. Bulk snooze on A + C (with C still pending) retires A's Unpin claim while keeping B undoable.
    expect(await actions.unpinThreads([threadA, threadB])).toBe(2);
    const unpinNotice = readThreadUndoNotice();
    expect(unpinNotice).toMatchObject({ action: "Unpinned", count: 2 });

    let releaseSlowSnooze: (() => void) | undefined;
    state.heldActions.set(
      "snooze:race-c",
      new Promise<void>((resolve) => {
        releaseSlowSnooze = resolve;
      }),
    );
    const pendingSnooze = actions.snoozeThreads([threadA, threadC], "2099-01-01T09:00:00.000Z");
    state.requests = [];
    await unpinNotice!.undo();
    expect(state.requests.map(({ action, input }) => `${action}:${input.threadId}`)).toEqual([
      "pin:race-b",
    ]);

    releaseSlowSnooze!();
    expect(await pendingSnooze).toBe(2);
  });

  it("checks permissions and reports failures in markThreadsUnread", async () => {
    const actions = useThreadListActions();
    const completedRun = {
      runId: RunId.make("run-done"),
      status: "completed" as const,
      requestedAt: "2026-06-01T23:50:00.000Z",
      startedAt: "2026-06-01T23:50:00.000Z",
      completedAt: "2026-06-01T23:55:00.000Z",
      assistantMessageId: null,
    };
    const allowed = makeThread({ id: ThreadId.make("ok"), latestRun: completedRun });
    const denied = makeThread({
      id: ThreadId.make("denied"),
      environmentId: otherEnvironmentId,
      latestRun: completedRun,
    });

    expect(await actions.markThreadsUnread([allowed, denied])).toBe(1);
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "markUnread", input: { threadId: allowed.id } }),
    ]);
    expect(state.alerts.at(-1)?.title).toBe("Could not mark thread unread");

    state.alerts = [];
    state.failedAction = "markUnread";
    expect(await actions.markThreadsUnread([allowed])).toBe(0);
    expect(state.alerts.at(-1)?.title).toBe("Could not mark thread unread");
  });

  it("ignores concurrent bulk delete while confirmation or deletion is in flight", async () => {
    const actions = useThreadListActions();
    const first = makeThread({ id: ThreadId.make("dup-1"), title: "One" });

    let settledCount = 0;
    actions.confirmDeleteThreads([first], undefined, () => {
      settledCount += 1;
    });
    expect(state.dialogs).toHaveLength(1);

    // Second invocation while first dialog is open is ignored without opening another dialog.
    actions.confirmDeleteThreads([first], undefined, () => {
      settledCount += 1;
    });
    expect(state.dialogs).toHaveLength(1);
    expect(settledCount).toBe(1);

    // Cancelling releases the guard so a subsequent delete opens cleanly.
    state.dialogs[0]?.onCancel?.();
    expect(settledCount).toBe(2);

    actions.confirmDeleteThreads([first]);
    expect(state.dialogs).toHaveLength(2);
  });
});
