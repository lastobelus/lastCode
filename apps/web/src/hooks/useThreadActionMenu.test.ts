import type { ThreadRuntimeSummary } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  offline: new Set<string>(),
  linkedArchiveAvailable: false,
  serverConfigLoaded: true,
  visitedTracking: true,
  effects: [] as string[],
  latestRun: null as { readonly status: string; readonly completedAt: string | null } | null,
  completed: deferred<void>(),
  runtime: null as ThreadRuntimeSummary | null,
  archivePendingStatus: null as "stopping" | "failed" | null,
  dismissalRequests: [] as unknown[][],
  archiveRequests: [] as unknown[][],
  persistent: false,
  show: vi.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
      position: { x: number; y: number },
    ) => Promise<ThreadActionMenuId | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("../components/customSnoozeDialogStore", () => ({
  requestCustomSnooze: async () => ({ snoozedUntil: "2099-01-02T00:00:00Z" }),
}));
vi.mock("../components/ThreadGroupDialog", () => ({
  joinableGroups: () => [],
  openThreadGroupDialog: vi.fn(),
  ungrouped: vi.fn(),
  useSetThreadGroups: () => vi.fn(),
}));
vi.mock("./useWorktreeSuspensionActions", () => ({
  useWorktreeSuspensionActions: () => ({ menuItems: () => [], run: async () => false }),
}));
vi.mock("./useLastCodeLinkedArchiveRecovery", () => ({
  LINKED_ARCHIVE_STATUS_ACTION: "linked-archive-status",
  linkedArchiveStatusMenuItem: () =>
    state.linkedArchiveAvailable
      ? [{ id: "linked-archive-status", label: "Linked archive status" }]
      : [],
  useLastCodeLinkedArchiveRecovery: () => async () => recordEffect("linked-archive"),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("../threadPopoutActions", () => ({ popOutThread: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: async () => recordEffect("project-settings") }),
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.granted.has(environmentId),
  readEnvironmentScopeDenied: (environmentId: string) =>
    !state.granted.has(environmentId) && !state.offline.has(environmentId),
}));
vi.mock("../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const config = {
    environment: {
      capabilities: {
        get threadVisitedTracking() {
          return state.visitedTracking;
        },
      },
    },
  };
  return { environmentServerConfigsAtom: Atom.make(new Map([["secondary", config]])) };
});
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => state.serverConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readEnvironmentSupportsPersistence: () => true,
  readThreadShell: () => ({
    id: "thread",
    environmentId: "secondary",
    projectId: "project",
    title: "Thread",
    branch: "main",
    worktreePath: null,
    lineage: { relationshipToParent: null },
    runtime: state.runtime,
    archivePending:
      state.archivePendingStatus === null
        ? null
        : {
            status: state.archivePendingStatus,
            threadId: "original-owner",
            commandId: "observed-failure",
          },
    persistent: state.persistent,
    latestRun: state.latestRun,
  }),
  readProjects: () => [{ id: "project", environmentId: "secondary" }],
}));
vi.mock("../state/threadWorkspace", () => ({
  openThreadWorkspaceDialog: () => recordEffect("move-workspace"),
  canMoveThreadWorkspace: ({ environmentId }: { environmentId: string }) =>
    state.granted.has(environmentId),
}));
vi.mock("../state/threadHandoff", () => ({
  openThreadHandoffDialog: () => {},
  readCanMoveThreads: () => false,
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "primary" }));
vi.mock("../state/threads", () => ({ threadEnvironment: { updateMetadata: "metadata" } }));
vi.mock("../state/terminal", () => ({ terminalEnvironment: { close: "close" } }));
vi.mock("../state/terminalSessions", () => ({ useThreadRunningTerminalIds: () => [] }));
vi.mock("../state/previewHosting", () => ({
  usePreviewProcessControlsSupported: () => false,
  useThreadPreviewLeases: () => [],
  useStopThreadProcesses: () => vi.fn(),
}));
vi.mock("../handoffs/handoffsStore", () => ({ useThreadHandoffs: () => [] }));
vi.mock("../handoffs/useOpenHandoff", () => ({ useOpenHandoff: () => vi.fn() }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => {
    recordEffect("metadata");
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.show, close: () => {} },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "project",
  derivePhysicalProjectKey: () => "project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../sidebarProjectGrouping", () => ({
  buildPhysicalToLogicalProjectKeyMap: () => new Map(),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadUnread: () => recordEffect("mark-unread"),
    }),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: () => state.completed.resolve() },
}));
vi.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  pickSnoozePreset: (presets: ReadonlyArray<{ readonly id: string }>, id: string) =>
    presets.find((preset) => preset.id === id),
  snoozeWakeDescription: () => "later",
}));
vi.mock("./useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: () => recordEffect("copy") }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => recordEffect("draft"),
}));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      confirmThreadDelete: true,
      confirmThreadArchive: true,
      handoffsMenuLimit: 7,
      timestampFormat: "12-hour",
    }),
}));
vi.mock("./useThreadActions", () => ({
  canTurnThreadIntoProject: () => false,
  useThreadActions: () => ({
    unarchiveThread: async (...args: unknown[]) => {
      state.dismissalRequests.push(args);
      recordEffect("dismissal");
      return AsyncResult.success(undefined);
    },
    ...Object.fromEntries(
      [
        "markThreadUnread",
        "markThreadRead",
        "settleThread",
        "unsettleThread",
        "snoozeThread",
        "unsnoozeThread",
        "pinThread",
        "confirmAndUnpinThread",
        "archiveThread",
        "deleteThread",
        "confirmAndDeleteThread",
      ].map((action) => [
        action,
        async (...args: unknown[]) => {
          if (action === "archiveThread") state.archiveRequests.push(args);
          recordEffect(
            action === "markThreadUnread"
              ? "mark-unread"
              : action === "markThreadRead"
                ? "mark-read"
                : action === "confirmAndDeleteThread"
                  ? "deleteThread"
                  : action,
          );
          return AsyncResult.success(undefined);
        },
      ]),
    ),
  }),
}));

import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { useThreadActionMenu } from "./useThreadActionMenu";

const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const createMenu = (options: { readonly onFind?: (threadRef: typeof target) => void } = {}) =>
  useThreadActionMenu({
    threadRef: target,
    projectCwd: "/project",
    onStartRename: () => recordEffect("rename"),
    onFind: options.onFind,
    canShareWithGuest: false,
  });

beforeEach(() => {
  state.serverConfigLoaded = true;
  state.visitedTracking = true;
  state.granted = new Set(["primary"]);
  state.offline.clear();
  state.linkedArchiveAvailable = false;
  state.effects = [];
  state.latestRun = { status: "completed", completedAt: "2026-03-09T10:00:00.000Z" };
  state.completed = deferred<void>();
  state.runtime = null;
  state.archivePendingStatus = null;
  state.dismissalRequests = [];
  state.archiveRequests = [];
  state.persistent = false;
  state.show.mockReset().mockResolvedValue(null);
});

describe("thread menu permissions", () => {
  it("disables synced read markers for a denied destination environment", () => {
    state.latestRun = { status: "completed", completedAt: "2026-01-01T00:00:00.000Z" };
    createMenu().openMenu(position);
    const items = state.show.mock.calls[0]![0];
    expect(items.find((item) => item.id === "mark-read")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "mark-unread")?.disabled).toBe(true);
  });

  it.each(["delete", "dismiss-archive-failure"] as const)(
    "%s rechecks after the native menu closes",
    async (action) => {
      state.granted.add("secondary");
      state.archivePendingStatus = "failed";
      const choice = deferred<ThreadActionMenuId | null>();
      state.show.mockReturnValue(choice.promise);
      createMenu().openMenu(position);
      const displayed = state.show.mock.calls[0]![0].find((item) => item.id === action);
      expect(displayed).toBeDefined();
      expect(displayed?.disabled).not.toBe(true);
      state.granted.delete("secondary");
      choice.resolve(action);
      await state.completed.promise;
      expect(state.effects).toEqual([]);
    },
  );

  it.each([
    ["mark-unread", "mark-unread"],
    ["mark-read", "mark-read"],
  ] as const)("keeps %s available without task permission", async (action, effect) => {
    state.serverConfigLoaded = false;
    state.visitedTracking = false;
    state.latestRun = { status: "completed", completedAt: "2026-01-01T00:00:00.000Z" };
    state.show.mockResolvedValue(action);
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual([effect]);
  });
  it("admits an offline settle from the shared menu and rechecks a later denial", async () => {
    state.offline.add("secondary");
    const menu = createMenu().readMenu();
    expect(menu?.items.find((item) => item.id === "settle")).toBeDefined();
    expect(menu?.items.find((item) => item.id === "settle")?.disabled).not.toBe(true);
    expect(menu?.items.find((item) => item.id === "pin")?.disabled).toBe(true);
    await menu?.run("settle");
    expect(state.effects).toEqual(["settleThread"]);

    state.offline.delete("secondary");
    await menu?.run("settle");
    expect(state.effects).toEqual(["settleThread"]);
  });

  it("routes linked archive status through the shared menu runner", async () => {
    state.linkedArchiveAvailable = true;
    const menu = createMenu().readMenu();
    expect(menu?.items.find((item) => item.id === "linked-archive-status")?.disabled).not.toBe(
      true,
    );
    await menu?.run("linked-archive-status");
    expect(state.effects).toEqual(["linked-archive"]);
  });
});

describe("thread menu mark unread", () => {
  it.each(["interrupted", "cancelled"])(
    "rechecks a %s run after opening the menu",
    async (status) => {
      const menu = createMenu().readMenu();
      expect(menu?.items.some((item) => item.id === "mark-unread")).toBe(true);
      state.latestRun = { status, completedAt: "2026-01-01T00:00:00.000Z" };

      await menu?.run("mark-unread");

      expect(state.effects).toEqual([]);
    },
  );
});

describe("thread menu archive retries", () => {
  it("preserves the displayed retry attempt when the failure is dismissed while the native menu is open", async () => {
    state.granted.add("secondary");
    state.archivePendingStatus = "failed";
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.archivePendingStatus = null;
    choice.resolve("archive");
    await state.completed.promise;
    expect(state.archiveRequests).toEqual([
      [
        { environmentId: "secondary", threadId: "thread" },
        expect.objectContaining({ expectedArchiveCommandId: "observed-failure" }),
      ],
    ]);
  });
  it("dismisses the original owner's observed failure even if state changes while the menu is open", async () => {
    state.granted.add("secondary");
    state.archivePendingStatus = "failed";
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.archivePendingStatus = "stopping";
    choice.resolve("dismiss-archive-failure");
    await state.completed.promise;
    expect(state.dismissalRequests).toEqual([
      [
        { environmentId: "secondary", threadId: "original-owner" },
        { expectedArchiveCommandId: "observed-failure" },
      ],
    ]);
  });
  const nativeRuntime: ThreadRuntimeSummary = {
    status: "running",
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };

  it("routes active work and failed native shutdown through the archive family handler", async () => {
    state.granted.add("secondary");
    state.runtime = nativeRuntime;
    const menu = createMenu();
    menu.openMenu(position);
    expect(state.show.mock.calls[0]![0].find((item) => item.id === "archive")?.disabled).not.toBe(
      true,
    );

    state.archivePendingStatus = "stopping";
    menu.openMenu(position);
    expect(state.show.mock.calls[1]![0].find((item) => item.id === "archive")?.disabled).not.toBe(
      true,
    );

    state.archivePendingStatus = "failed";
    state.show.mockResolvedValue("archive");
    menu.openMenu(position);
    await state.completed.promise;
    expect(state.show.mock.calls[2]![0].find((item) => item.id === "archive")?.disabled).not.toBe(
      true,
    );
    expect(state.effects).toEqual(["archiveThread"]);
  });

  it("keeps a protected native thread's failed archive retry disabled", () => {
    state.granted.add("secondary");
    state.runtime = nativeRuntime;
    state.archivePendingStatus = "failed";
    state.persistent = true;
    createMenu().openMenu(position);
    expect(state.show.mock.calls[0]![0].find((item) => item.id === "archive")?.disabled).toBe(true);
  });
});

describe("thread menu settle", () => {
  it("settles through the sidebar so it can move to the next thread", async () => {
    state.granted.add("secondary");
    const settled: unknown[] = [];
    const unregister = registerSettleAndAdvance((threadRef) => {
      settled.push(threadRef);
      recordEffect("settle-and-advance");
    });
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    unregister();
    expect(state.effects).toEqual(["settle-and-advance"]);
    expect(settled).toEqual([target]);
  });

  it("settles in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["settleThread"]);
  });
});

describe("thread menu snooze", () => {
  it.each([
    ["snooze:hour", "2099-01-01T00:00:00Z"],
    ["snooze:custom", "2099-01-02T00:00:00Z"],
  ] as const)(
    "%s snoozes through the sidebar so it can move to the next thread",
    async (action, snoozedUntil) => {
      state.granted.add("secondary");
      const snoozed: unknown[] = [];
      const unregister = registerSnoozeAndAdvance((threadRef, choice) => {
        snoozed.push([threadRef, choice.snoozedUntil]);
        recordEffect("snooze-and-advance");
      });
      state.show.mockResolvedValue(action);
      createMenu().openMenu(position);
      await state.completed.promise;
      unregister();
      expect(state.effects).toEqual(["snooze-and-advance"]);
      expect(snoozed).toEqual([[target, snoozedUntil]]);
    },
  );

  it("snoozes in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("snooze:hour");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["snoozeThread"]);
  });
});
