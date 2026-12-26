import { act, render, type Screen } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import {
  scopeThreadRef,
  scopeProjectRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { ProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { HandoffEntry } from "../../handoffs/handoffsStore";
import type { LastCodeThreadActions } from "./LastCodeThreadActions";
import type { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { makeThreadFixture } from "../../test-fixtures";
import { useLastCodeBulkThreadMenu } from "./useLastCodeBulkThreadMenu";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useLastCodeThreadMenu } from "./useLastCodeThreadMenu";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { useRightPanelStore } from "../../rightPanelStore";
import { OPEN_SIDEBAR_THREAD_IN_PANEL } from "../../lastcode/sidebarThreadPaneAction";

const mocks = vi.hoisted(() => ({
  menu: vi.fn<
    (
      items: readonly ContextMenuItem<string>[],
      position?: { x: number; y: number },
    ) => Promise<string | null>
  >(),
  confirm: vi.fn(async () => true),
  canOperate: true,
  connectedIds: [] as string[],
  deniedEnvironment: null as string | null,
  readProject: vi.fn(() => undefined),
  shell: vi.fn(),
  hiddenThreads: new Set<string>(),
  handoffs: [] as HandoffEntry[],
  metadata: vi.fn<(value: unknown) => Promise<AtomCommandResult<unknown, unknown>>>(),
  unread: vi.fn(),
  read: vi.fn(),
  archive: vi.fn<LastCodeThreadActions["archiveThreads"]>(),
  persistence: vi.fn<LastCodeThreadActions["setThreadPersistence"]>(),
  unarchive: vi.fn<LastCodeThreadActions["unarchiveThread"]>(),
  delete: vi.fn<LastCodeThreadActions["deleteThread"]>(),
  stop: vi.fn(async () => {}),
  copy: vi.fn(),
  navigate: vi.fn(async (_value: unknown) => {}),
  route: { pathname: "/", params: {} as Record<string, string> },
  navigateThread: vi.fn(async () => {}),
  openHandoff: vi.fn(async () => {}),
  openPanel: vi.fn(),
  closeMobile: vi.fn(),
  rename: vi.fn(),
  annotate: vi.fn(),
  newThread: vi.fn<ReturnType<typeof useNewThreadHandler>>(async () => null),
  toast: vi.fn(),
  settings: {
    handoffsMenuLimit: 1,
    confirmThreadDelete: true,
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  } as ProjectGroupingSettings & { handoffsMenuLimit: number; confirmThreadDelete: boolean },
}));
vi.mock("./LastCodeThreadActions", () => ({
  useLastCodeThreadActions: () => ({
    archiveThreads: mocks.archive,
    markThreadUnread: mocks.unread,
    markThreadRead: mocks.read,
    setThreadPersistence: mocks.persistence,
    unarchiveThread: mocks.unarchive,
    deleteThread: mocks.delete,
    confirmAndDeleteThread: mocks.delete,
    archiveThread: mocks.archive,
  }),
}));
vi.mock("../../hooks/useWorktreeSuspensionActions", () => ({
  useWorktreeSuspensionActions: () => ({ menuItems: () => [], run: async () => false }),
}));
vi.mock("../../hooks/useLastCodeLinkedArchiveRecovery", () => ({
  LINKED_ARCHIVE_STATUS_ACTION: "linked-archive-status",
  linkedArchiveStatusMenuItem: () => [],
  useLastCodeLinkedArchiveRecovery: () => async () => {},
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ contextMenu: { show: mocks.menu }, dialogs: { confirm: mocks.confirm } }),
}));
vi.mock("../../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readProject: mocks.readProject,
  readThreadShell: mocks.shell,
  readEnvironmentSupportsThreadAnnotations: () => true,
  readEnvironmentSupportsPersistence: () => true,
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (environmentId: string) =>
    mocks.canOperate && environmentId !== mocks.deniedEnvironment,
}));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentSummaries: { connectedEnvironmentIdsAtom: Atom.make(mocks.connectedIds) } };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: Atom.make(
      new Map([
        ["remote-member", { environment: { capabilities: { threadVisitedTracking: true } } }],
      ]),
    ),
  };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    threadEnvironment: { updateMetadata: "update" },
    environmentThreadShells: { hiddenThreadKeysAtom: Atom.make(mocks.hiddenThreads) },
  };
});
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => mocks.metadata,
  ORCHESTRATION_OPERATE_DENIED_MESSAGE: "Read-only environment",
}));
vi.mock("../../state/previewHosting", () => ({ useStopThreadProcesses: () => mocks.stop }));
vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => mocks.settings,
  useClientSettings: (select: (settings: typeof mocks.settings) => unknown) =>
    select(mocks.settings),
}));
vi.mock("~/hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: mocks.copy }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({
    navigate: mocks.navigate,
    get state() {
      return { matches: [{ params: mocks.route.params }] };
    },
    get latestLocation() {
      return { pathname: mocks.route.pathname };
    },
  }),
}));
vi.mock("../ui/sidebar", () => ({
  useSidebar: () => ({ isMobile: true, setOpenMobile: mocks.closeMobile }),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: mocks.toast },
  stackedThreadToast: (value: unknown) => value,
}));
vi.mock("../../handoffs/handoffsStore", () => ({
  readThreadHandoffs: () => mocks.handoffs,
  updateHandoffBrowserTitle: vi.fn(),
}));
vi.mock("../../handoffs/handoffMenu", () => ({
  describeHandoff: (entry: HandoffEntry) => ({ entry, label: entry.title ?? entry.id }),
}));
vi.mock("../../handoffs/useOpenHandoff", () => ({ useOpenHandoff: () => mocks.openHandoff }));
const env = EnvironmentId.make("remote-member"),
  id = ProjectId.make("same-project");
const member: SidebarProjectGroupMember = {
  id,
  environmentId: env,
  title: "Remote",
  workspaceRoot: "/workspace/remote",
  physicalProjectKey: "remote-member:physical",
  environmentLabel: "Remote",
  repositoryIdentity: null,
  defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  scripts: [],
};
const representative = {
  ...member,
  environmentId: EnvironmentId.make("local-member"),
  workspaceRoot: "/workspace/local",
  physicalProjectKey: "local-member:physical",
};
const project: SidebarProjectSnapshot = {
  ...representative,
  projectKey: "group",
  displayName: "Group",
  groupedProjectCount: 2,
  environmentPresence: "mixed",
  allRemoteMembersAreDesktopLocal: false,
  allRemoteMembersAreWsl: false,
  memberProjects: [representative, member],
  memberProjectRefs: [scopeProjectRef(representative.environmentId, id), scopeProjectRef(env, id)],
  remoteEnvironmentLabels: ["Remote"],
  pinned: false,
  archived: false,
};
const baseThread = makeThreadFixture({
  id: ThreadId.make("same-thread"),
  environmentId: env,
  projectId: id,
  branch: "feature",
  latestUserMessageAt: "2026-01-01T00:00:00Z",
  creatorThreadId: ThreadId.make("creator"),
  creatorGrouping: "grouped",
});
const thread = { ...baseThread, source: { ...baseThread.source, createdBy: "agent" as const } };
const ref = scopeThreadRef(env, thread.id);
const fixture = { currentThread: thread, pending: null as Promise<void> | null };

function Harness() {
  const show = useLastCodeThreadMenu(
    project,
    () => fixture.currentThread,
    mocks.rename,
    mocks.annotate,
    mocks.navigateThread,
    mocks.newThread,
  );
  return (
    <button
      onClick={() => {
        fixture.pending = show(ref, { x: 10, y: 20 }, true);
      }}
    >
      Menu
    </button>
  );
}
function BulkHarness() {
  const show = useLastCodeBulkThreadMenu();
  return (
    <button
      onClick={() => {
        fixture.pending = show({ x: 10, y: 20 });
      }}
    >
      Menu
    </button>
  );
}

async function show(screen: Screen, bulk = false) {
  await act(() => screen.rerender(bulk ? <BulkHarness /> : <Harness />));
}
async function select(container: HTMLElement, action: string | null) {
  mocks.menu.mockResolvedValueOnce(action);
  await act(async () => {
    container!.querySelector<HTMLButtonElement>("button")!.click();
    await fixture.pending;
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
describe("thread menu binding and scoped targets", () => {
  it("opens beside the captured chat and rechecks the route, read access, target and hidden tags", async () => {
    setup();
    const host = { ...baseThread, id: ThreadId.make("main-thread") };
    const hostRef = scopeThreadRef(env, host.id);
    const openThread = vi
      .spyOn(useRightPanelStore.getState(), "openThread")
      .mockImplementation(() => {});
    using _restore = { [Symbol.dispose]: () => openThread.mockRestore() };
    const setHost = () => {
      mocks.hiddenThreads.clear();
      mocks.route.pathname = `/${env}/${host.id}`;
      mocks.route.params = { environmentId: env, threadId: host.id };
      mocks.canOperate = true;
      mocks.shell.mockImplementation((target) => (target.threadId === host.id ? host : thread));
    };
    setHost();
    await using screen = await render(null, { router: false });
    await show(screen);
    await select(screen.container, OPEN_SIDEBAR_THREAD_IN_PANEL);
    expect(mocks.menu.mock.calls.at(-1)?.[0].map(({ id }) => id)).toContain(
      OPEN_SIDEBAR_THREAD_IN_PANEL,
    );
    expect(openThread).toHaveBeenCalledExactlyOnceWith(hostRef, thread.id);

    for (const invalidate of [
      () => {
        mocks.route.pathname = "/settings";
      },
      () => {
        mocks.canOperate = false;
      },
      () => {
        mocks.shell.mockImplementation((target) => (target.threadId === host.id ? host : null));
      },
      () => {
        mocks.hiddenThreads.add(threadKey(ref));
      },
    ]) {
      setHost();
      const menu = deferred<string | null>();
      mocks.menu.mockReturnValueOnce(menu.promise);
      await act(() => screen.container.querySelector<HTMLButtonElement>("button")!.click());
      await vi.waitFor(() => expect(mocks.menu.mock.results.at(-1)?.value).toBe(menu.promise));
      invalidate();
      await act(async () => {
        menu.resolve(OPEN_SIDEBAR_THREAD_IN_PANEL);
        await fixture.pending;
      });
    }
    expect(openThread).toHaveBeenCalledTimes(1);
  });
  it("uses the target environment even when the main chat has the same thread ID", async () => {
    setup();
    const hostRef = scopeThreadRef(representative.environmentId, thread.id);
    const host = { ...baseThread, environmentId: hostRef.environmentId };
    mocks.route.pathname = `/${hostRef.environmentId}/${hostRef.threadId}`;
    mocks.route.params = { environmentId: hostRef.environmentId, threadId: hostRef.threadId };
    mocks.shell.mockImplementation((target) => (target.environmentId === env ? thread : host));
    const openThread = vi
      .spyOn(useRightPanelStore.getState(), "openConnectedThread")
      .mockImplementation(() => {});
    using _restore = { [Symbol.dispose]: () => openThread.mockRestore() };
    await using screen = await render(null, { router: false });
    await show(screen);

    mocks.connectedIds.push(env);
    await select(screen.container, OPEN_SIDEBAR_THREAD_IN_PANEL);
    expect(openThread).toHaveBeenCalledExactlyOnceWith(hostRef, ref);

    for (const invalidate of [
      () => {
        mocks.deniedEnvironment = env;
      },
      () => {
        mocks.connectedIds.length = 0;
      },
    ]) {
      const menu = deferred<string | null>();
      mocks.menu.mockReturnValueOnce(menu.promise);
      await act(() => screen.container.querySelector<HTMLButtonElement>("button")!.click());
      await vi.waitFor(() => expect(mocks.menu.mock.results.at(-1)?.value).toBe(menu.promise));
      expect(mocks.menu.mock.calls.at(-1)?.[0].map(({ id }) => id)).toContain(
        OPEN_SIDEBAR_THREAD_IN_PANEL,
      );
      invalidate();
      await act(async () => {
        menu.resolve(OPEN_SIDEBAR_THREAD_IN_PANEL);
        await fixture.pending;
      });
      mocks.deniedEnvironment = null;
    }
    expect(openThread).toHaveBeenCalledTimes(1);
  });
  it("copies the clicked member path and carries its environment and branch into new thread creation", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });

    await show(screen);
    await select(screen.container, "copy-path");
    expect(mocks.copy).toHaveBeenCalledWith(member.workspaceRoot, { path: member.workspaceRoot });
    expect(mocks.readProject).toHaveBeenCalledWith(scopeProjectRef(env, id));
    await select(screen.container, "new-thread-on-branch");
    expect(mocks.newThread).toHaveBeenCalledWith(scopeProjectRef(env, id), {
      branch: "feature",
      worktreePath: null,
      envMode: "local",
      startFromOrigin: false,
    });
    expect(mocks.closeMobile).not.toHaveBeenCalled();
  });
  it("checks permission again after a deferred menu closes, leaving readonly navigation available", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });
    const { container } = screen;

    await show(screen);
    const menu = deferred<string | null>();
    mocks.menu.mockReturnValueOnce(menu.promise);
    await act(() => container!.querySelector<HTMLButtonElement>("button")!.click());
    mocks.canOperate = false;
    await act(async () => {
      menu.resolve("mark-persistent");
      await fixture.pending;
    });
    expect(mocks.persistence).not.toHaveBeenCalled();
    await select(screen.container, "project-settings");
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/projects/$projectKey",
      params: { projectKey: project.projectKey },
    });
    const items = mocks.menu.mock.calls.at(-1)![0];
    expect(items.find((item) => item.id === "mark-unread")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "mark-read")?.disabled).toBe(true);
  });
  it("routes handoff IDs with colons from the menu snapshot without normal selection navigation", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });

    const handoff: HandoffEntry = {
      id: "remote:entry",
      target: { kind: "file", path: "/workspace/remote/readme.md" },
      title: "Read",
      lastOpenedAt: 0,
      sequence: 1,
    };
    mocks.handoffs = [handoff];
    await show(screen);
    await select(screen.container, "handoff:remote:entry");
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: thread.id },
    });
    expect(mocks.openHandoff).toHaveBeenCalledWith(ref, handoff);
    expect(mocks.navigateThread).not.toHaveBeenCalled();
    await select(screen.container, "handoff-show-all");
    expect(mocks.openPanel).toHaveBeenCalledWith(ref, "handoffs");
  });
  it("uses explicit placement for the existing grouping control and retains the scoped creator", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });

    await show(screen);
    for (const placement of [
      {},
      {
        creatorGrouping: "independent" as const,
        groupedUnderThreadId: ThreadId.make("destination-c"),
      },
    ]) {
      fixture.currentThread = { ...thread, ...placement };
      await select(screen.container, "creator-independent");
      const items = mocks.menu.mock.lastCall![0];
      expect(items.find((item) => item.id === "creator-independent")?.label).toBe(
        "Move to top level",
      );
      expect(items.some((item) => item.id === "creator-grouped")).toBe(false);
      expect(mocks.metadata).toHaveBeenLastCalledWith({
        environmentId: env,
        input: { threadId: thread.id, groupedUnderThreadId: null },
      });
      expect(fixture.currentThread.creatorThreadId).toBe(thread.creatorThreadId);
    }
    fixture.currentThread = { ...thread, groupedUnderThreadId: null };
    await select(screen.container, "creator-grouped");
    expect(mocks.menu.mock.lastCall![0].find((item) => item.id === "creator-grouped")?.label).toBe(
      "Group with creator thread",
    );
    expect(mocks.menu.mock.lastCall![0].some((item) => item.id === "creator-independent")).toBe(
      false,
    );
    expect(mocks.metadata).toHaveBeenLastCalledWith({
      environmentId: env,
      input: { threadId: thread.id, groupedUnderThreadId: ThreadId.make("creator") },
    });
    await select(screen.container, "open-creator");
    expect(mocks.navigateThread).toHaveBeenCalledWith(
      scopeThreadRef(env, ThreadId.make("creator")),
    );
  });
  it("passes the pending archive command identity and reports new-thread failures", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });

    fixture.currentThread = {
      ...thread,
      archivePending: {
        threadId: ThreadId.make("archive-owner"),
        commandId: CommandId.make("archive-command"),
        status: "failed",
      },
    };
    await show(screen);
    await select(screen.container, "dismiss-archive-failure");
    expect(mocks.unarchive).toHaveBeenCalledWith(
      scopeThreadRef(env, ThreadId.make("archive-owner")),
      { expectedArchiveCommandId: CommandId.make("archive-command") },
    );
    mocks.newThread.mockRejectedValueOnce(new Error("Creation failed"));
    await select(screen.container, "new-thread-on-branch");
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not create thread", description: "Creation failed" }),
    );
  });
  it("ignores cancelled, unknown and disabled guidance IDs", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });

    await show(screen);
    for (const action of [null, "unknown", "constructor", "handoffs-heading", "handoffs-empty"])
      await select(screen.container, action);
    expect(mocks.newThread).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.metadata).not.toHaveBeenCalled();
  });
});

describe("bulk menu selection snapshot", () => {
  it("disables synced read actions when the selected destination is read-only", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });

    useThreadSelectionStore.getState().toggleThread(scopedThreadKey(ref));
    mocks.canOperate = false;
    await show(screen, true);
    await select(screen.container, null);
    const items = mocks.menu.mock.calls.at(-1)![0];
    expect(items.find((item) => item.id === "mark-unread")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "mark-read")?.disabled).toBe(true);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.unread).not.toHaveBeenCalled();
  });
  it.each(["mark-read", "mark-unread"] as const)(
    "applies %s to the original selection and preserves later selection",
    async (action) => {
      // Navigation is mocked; this hook does not need a router provider.
      await using screen = await render(null, { router: false });
      const { container } = screen;

      setup();

      const firstKey = scopedThreadKey(ref),
        laterRef = scopeThreadRef(env, ThreadId.make("later")),
        laterKey = scopedThreadKey(laterRef);
      mocks.shell.mockImplementation((target) =>
        target.threadId === thread.id ? thread : { ...thread, id: laterRef.threadId },
      );
      useThreadSelectionStore.getState().toggleThread(firstKey);
      await show(screen, true);
      const menu = deferred<string | null>();
      mocks.menu.mockReturnValueOnce(menu.promise);
      await act(() => container!.querySelector<HTMLButtonElement>("button")!.click());
      await act(() => useThreadSelectionStore.getState().toggleThread(laterKey));
      await act(async () => {
        menu.resolve(action);
        await fixture.pending;
      });
      if (action === "mark-read") expect(mocks.read).toHaveBeenCalledExactlyOnceWith(ref, false);
      else expect(mocks.unread).toHaveBeenCalledExactlyOnceWith(ref, false);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        firstKey,
        laterKey,
      ]);
    },
  );
  it("retains selection and does not acknowledge anything when a bulk menu is cancelled", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });

    const key = scopedThreadKey(ref);
    useThreadSelectionStore.getState().toggleThread(key);
    await show(screen, true);
    await select(screen.container, null);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.unread).not.toHaveBeenCalled();
    expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([key]);
  });
  it("clears original excluded keys after full archive success while retaining later selection", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });
    const { container } = screen;

    const cleanup = makeThreadFixture({
      id: ThreadId.make("cleanup"),
      environmentId: env,
      worktreeCleanup: {
        status: "deleting",
        repositoryRoot: "/workspace/example",
        worktreePath: "/workspace/example-worktree",
        startedAt: "2026-01-01T00:00:00Z",
      },
    });
    const cleanupKey = scopedThreadKey(scopeThreadRef(env, cleanup.id));
    const missingKey = scopedThreadKey(scopeThreadRef(env, ThreadId.make("missing")));
    const firstKey = scopedThreadKey(ref);
    const laterKey = scopedThreadKey(scopeThreadRef(env, ThreadId.make("later")));
    mocks.shell.mockImplementation((target) =>
      target.threadId === thread.id ? thread : target.threadId === cleanup.id ? cleanup : null,
    );
    const selection = useThreadSelectionStore.getState();
    for (const key of [firstKey, cleanupKey, missingKey]) selection.toggleThread(key);
    await show(screen, true);
    const menu = deferred<string | null>();
    mocks.menu.mockReturnValueOnce(menu.promise);
    await act(() => container!.querySelector<HTMLButtonElement>("button")!.click());
    expect(mocks.menu.mock.calls[0]?.[0].find((item) => item.id === "archive")?.label).toBe(
      "Archive (1)",
    );
    await act(() => selection.toggleThread(laterKey));
    await act(async () => {
      menu.resolve("archive");
      await fixture.pending;
    });
    expect(mocks.archive).toHaveBeenCalledWith([{ threadKey: firstKey, threadRef: ref, thread }]);
    expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([laterKey]);
  });
  it("preserves selection when permission is revoked while the bulk menu is open", async () => {
    setup();
    // Navigation is mocked; this hook does not need a router provider.
    await using screen = await render(null, { router: false });
    const { container } = screen;

    const key = scopedThreadKey(ref);
    useThreadSelectionStore.getState().toggleThread(key);
    await show(screen, true);
    const menu = deferred<string | null>();
    mocks.menu.mockReturnValueOnce(menu.promise);
    await act(() => container!.querySelector<HTMLButtonElement>("button")!.click());
    mocks.canOperate = false;
    await act(async () => {
      menu.resolve("delete");
      await fixture.pending;
    });
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([key]);
  });
});

function setup() {
  mocks.hiddenThreads.clear();
  mocks.connectedIds.length = 0;
  mocks.deniedEnvironment = null;
  mocks.route.pathname = "/";
  mocks.route.params = {};
  useRightPanelStore.setState({ open: mocks.openPanel });
  fixture.pending = null;
  vi.clearAllMocks();
  useThreadSelectionStore.getState().clearSelection();
  mocks.archive.mockResolvedValue({
    archivedThreadKeys: [],
    mutationFailure: null,
    followupFailures: [],
  });
  fixture.currentThread = thread;
  mocks.canOperate = true;
  mocks.handoffs = [];
  mocks.menu.mockResolvedValue(null);
  mocks.settings.confirmThreadDelete = true;
  mocks.confirm.mockResolvedValue(true);
  mocks.metadata.mockResolvedValue(AsyncResult.success(undefined));
  mocks.newThread.mockResolvedValue(null);
  mocks.persistence.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  mocks.unarchive.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  mocks.delete.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  mocks.shell.mockImplementation((target) =>
    target.threadId === ThreadId.make("creator")
      ? makeThreadFixture({
          id: target.threadId,
          environmentId: target.environmentId,
          projectId: id,
        })
      : fixture.currentThread,
  );
}
