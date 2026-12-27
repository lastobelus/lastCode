import { act, render, type Screen } from "../../../test/render";
import * as DateTime from "effect/DateTime";
import type { ReactNode } from "react";
import { CommandId, ProjectId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

const state = vi.hoisted(() => ({
  groups: [] as SidebarProjectSnapshot[],
  scope: null as unknown as {
    kind: "all" | "environment" | "project" | "checkout" | "unavailable";
    message?: string;
    reason?: string;
    environmentIds: ReadonlyArray<EnvironmentId>;
    members: ReadonlyArray<{
      id: string;
      environmentId: EnvironmentId;
      physicalProjectKey?: string;
    }>;
  },
  scopeReady: true,
  projectSnapshotsReady: true,
  disabledEnvironmentIds: [] as EnvironmentId[],
  configsReady: true,
  connectedEnvironmentIds: [] as EnvironmentId[],
  archive: {
    snapshots: [] as Array<{
      environmentId: EnvironmentId;
      snapshot: {
        projects: Array<{ id: string; title: string; workspaceRoot: string }>;
        threads: Array<OrchestrationV2ThreadShell>;
      };
    }>,
    error: null as string | null,
    isLoading: false,
    refresh: vi.fn(),
  },
  requestedEnvironmentIds: [] as EnvironmentId[],
  contextMenu: vi.fn(),
  unarchiveThread: vi.fn(),
  confirmAndDeleteThread: vi.fn(),
  showLinkedArchiveStatus: vi.fn(),
  linkedArchiveStatusEnabled: false,
}));

vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  SettingsScopeProvider: ({ children }: { children: ReactNode }) => children,
  useSettingsScope: () => ({
    groups: state.groups,
    scope: {
      ...state.scope,
      members: state.scope.members.map((member) => ({
        ...member,
        physicalProjectKey:
          member.physicalProjectKey ?? `${member.environmentId}:/repos/${member.id}`,
      })),
    },
    isReady: state.scopeReady,
    projectSnapshotsReady: state.projectSnapshotsReady,
    environments: state.scope.environmentIds.map((environmentId) => ({
      environmentId,
      connection: {
        phase: state.connectedEnvironmentIds.includes(environmentId) ? "connected" : "offline",
      },
      serverConfig: state.configsReady ? {} : null,
    })),
    connectedEnvironments: state.configsReady
      ? state.connectedEnvironmentIds.map((environmentId) => ({ environmentId }))
      : [],
  }),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useLocation: ({ select }: { select: (location: { hash: string }) => unknown }) =>
    select({ hash: "" }),
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [envA, envB].map((environmentId) => ({
      environmentId,
      entry: { enabled: !state.disabledEnvironmentIds.includes(environmentId) },
      connection: {
        phase: state.connectedEnvironmentIds.includes(environmentId) ? "connected" : "offline",
      },
    })),
  }),
}));

vi.mock("../../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: vi.fn(),
  useArchivedThreadSnapshots: (environmentIds: EnvironmentId[]) => {
    state.requestedEnvironmentIds = environmentIds;
    return {
      ...state.archive,
      snapshots: state.archive.snapshots.filter((entry) =>
        environmentIds.includes(entry.environmentId),
      ),
    };
  },
}));

vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    unarchiveThread: state.unarchiveThread,
    confirmAndDeleteThread: state.confirmAndDeleteThread,
  }),
}));

vi.mock("../../hooks/useLastCodeLinkedArchiveRecovery", () => ({
  LINKED_ARCHIVE_STATUS_ACTION: "linked-archive-status",
  linkedArchiveStatusMenuItem: () =>
    state.linkedArchiveStatusEnabled
      ? [{ id: "linked-archive-status", label: "Linked archive status" }]
      : [],
  useLastCodeLinkedArchiveRecovery: () => state.showLinkedArchiveStatus,
}));

vi.mock("../../localApi", () => ({
  ensureLocalApi: vi.fn(),
  readLocalApi: () => ({ contextMenu: { show: state.contextMenu } }),
}));

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: () => null,
}));

vi.mock("./settingsLayout", () => ({
  SettingsSearchTarget: ({ children }: { children: ReactNode }) => children,
  SettingsUnavailableGroup: () => null,
  useRelativeTimeTick: () => Date.now(),
  scrollToSettingsTarget: vi.fn(),
  PolicyTooltip: ({ children }: { children: ReactNode }) => children,
  SETTINGS_PICKER_TRIGGER_CLASSNAME: "",
  SettingResetButton: () => null,
  SettingsPageContainer: ({ children }: { children: ReactNode }) => (
    <div data-testid="settings-page">{children}</div>
  ),
  SettingsSection: ({ title, children }: { title: ReactNode; children: ReactNode }) => (
    <section data-title={title}>{children}</section>
  ),
  SettingsRow: ({ title, description, control, onContextMenu }: Record<string, unknown>) => (
    <div data-testid="settings-row" onContextMenu={onContextMenu as () => void}>
      <div data-testid="row-title">{title as ReactNode}</div>
      <div data-testid="row-description">{description as ReactNode}</div>
      {control as ReactNode}
    </div>
  ),
  useSettingsSearchTarget: () => vi.fn(),
  useSettingsSearchTargetId: () => null,
}));

import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";
import { SettingsScopeBoundary } from "../../routes/_chat.settings";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { resolveSettingsScope } from "./settingsScope";

const envA = "environment-a" as EnvironmentId;
const envB = "environment-b" as EnvironmentId;

function snapshot(
  environmentId: EnvironmentId,
  projects: Array<{ id: string; title: string; workspaceRoot?: string }>,
  threads: Array<{ id: string; projectId: string; title: string }>,
) {
  return {
    environmentId,
    snapshot: {
      projects: projects.map((project) => ({
        ...project,
        workspaceRoot: project.workspaceRoot ?? `/repos/${project.id}`,
      })),
      threads: threads.map(
        (thread, index) =>
          ({
            ...thread,
            id: ThreadId.make(thread.id),
            projectId: ProjectId.make(thread.projectId),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "example-model",
            },
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            lineage: {
              rootThreadId: ThreadId.make(thread.id),
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            activeProviderThreadId: null,
            latestRunId: null,
            activeRunId: null,
            status: "idle",
            pendingRuntimeRequest: null,
            latestVisibleMessage: null,
            itemCount: 1,
            visibleItemCount: 1,
            deletedAt: null,
            createdAt: DateTime.makeUnsafe(`2026-09-0${index + 1}T00:00:00.000Z`),
            updatedAt: DateTime.makeUnsafe(`2026-09-1${index + 1}T00:00:00.000Z`),
            archivedAt: DateTime.makeUnsafe(`2026-09-1${index + 1}T00:00:00.000Z`),
            settledOverride: null,
            settledAt: null,
            pullRequests: [],
            latestUserMessageAt: null,
            hasActionableProposedPlan: false,
          }) satisfies OrchestrationV2ThreadShell,
      ),
    },
  };
}

function scopedArchive() {
  return (
    <SettingsScopeBoundary pathname="/settings/archived">
      <ArchivedThreadsPanel />
    </SettingsScopeBoundary>
  );
}

async function renderPanel(children: ReactNode = scopedArchive()) {
  return render(children);
}

function text(panel: Screen): string {
  return Array.from(panel.container.querySelectorAll('[data-testid="row-title"]'))
    .map((node) => node.textContent)
    .join(" ");
}

describe("ArchivedThreadsPanel", () => {
  it.each(["same archive", "missing owner", "newer archive"] as const)(
    "restores and reviews the right family for %s",
    async (ownerArchive) => {
      setup();
      state.linkedArchiveStatusEnabled = true;

      const family: (typeof state.archive.snapshots)[number] = snapshot(
        envA,
        [{ id: "project-a", title: "Alpha" }],
        [
          { id: "parent", projectId: "project-a", title: "Family parent" },
          { id: "child", projectId: "project-a", title: "Family child" },
          { id: "separate", projectId: "project-a", title: "Earlier archive" },
        ],
      );
      const cohort = {
        threadId: ThreadId.make("parent"),
        commandId: CommandId.make("family-archive"),
      };
      family.snapshot.threads[0] = { ...family.snapshot.threads[0]!, archivedWith: cohort };
      family.snapshot.threads[1] = { ...family.snapshot.threads[1]!, archivedWith: cohort };
      if (ownerArchive === "missing owner") {
        family.snapshot.threads = family.snapshot.threads.filter(
          (thread) => thread.id !== "parent",
        );
      } else if (ownerArchive === "newer archive") {
        family.snapshot.threads[0] = {
          ...family.snapshot.threads[0]!,
          archivedWith: { ...cohort, commandId: CommandId.make("new-family-archive") },
        };
      }
      state.archive.snapshots = [family];
      state.unarchiveThread.mockResolvedValue(AsyncResult.success(undefined));
      await using renderer = await renderPanel();

      const hasFamily = ownerArchive === "same archive";
      expect(text(renderer)).toBe(
        hasFamily
          ? "Earlier archive Family parent Family child"
          : ownerArchive === "missing owner"
            ? "Earlier archive Family child"
            : "Earlier archive Family child Family parent",
      );
      const childRow = renderer.container.querySelectorAll('[data-testid="settings-row"]')[
        hasFamily ? 2 : 1
      ]!;
      const restore = childRow.querySelector<HTMLButtonElement>(
        'button[aria-label="Unarchive Family child"]',
      )!;
      const status = childRow.querySelector<HTMLButtonElement>(
        'button[aria-label="Linked archive status"]',
      );
      expect(status === null).toBe(hasFamily);
      const target = { environmentId: envA, threadId: hasFamily ? "parent" : "child" };

      state.contextMenu.mockResolvedValue("linked-archive-status");
      await act(async () => {
        childRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      expect(state.contextMenu.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "unarchive",
            label: hasFamily ? "Restore family" : "Unarchive",
          }),
          expect.objectContaining({ id: "linked-archive-status" }),
        ]),
      );
      expect(state.showLinkedArchiveStatus).toHaveBeenCalledExactlyOnceWith(target);

      await act(async () => {
        restore.click();
      });
      expect(state.unarchiveThread).toHaveBeenCalledExactlyOnceWith(target);
      expect(state.archive.refresh).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      name: "all environments",
      scope: { kind: "all" as const, environmentIds: [envA, envB], members: [] },
      shown: ["Alpha thread", "Hidden thread", "Beta thread"],
      hidden: [],
    },
    {
      name: "one environment",
      scope: { kind: "environment" as const, environmentIds: [envA], members: [] },
      shown: ["Alpha thread", "Hidden thread"],
      hidden: ["Beta thread"],
    },
    {
      name: "a project across environments",
      scope: {
        kind: "project" as const,
        environmentIds: [envA, envB],
        members: [
          { id: "project-a", environmentId: envA },
          { id: "project-b", environmentId: envB },
        ],
      },
      shown: ["Alpha thread", "Beta thread"],
      hidden: ["Hidden thread"],
    },
    {
      name: "one checkout",
      scope: {
        kind: "checkout" as const,
        environmentIds: [envB],
        members: [{ id: "project-b", environmentId: envB }],
      },
      shown: ["Beta thread"],
      hidden: ["Alpha thread", "Hidden thread"],
    },
  ])("shows archived threads for $name", async ({ scope, shown, hidden }) => {
    setup();

    state.scope = scope;
    state.connectedEnvironmentIds = scope.environmentIds;
    await using renderer = await renderPanel();

    const renderedText = text(renderer);

    expect(state.requestedEnvironmentIds).toEqual(scope.environmentIds);
    for (const title of shown) expect(renderedText).toContain(title);
    for (const title of hidden) expect(renderedText).not.toContain(title);
  });

  it.each([false, true])(
    "includes archived duplicate registrations in a scoped workspace (checkout=%s)",
    async (checkout) => {
      setup();

      const projects = [
        { id: "old", workspaceRoot: "/repos/alpha/", environmentId: envA },
        { id: "new", workspaceRoot: "/repos/alpha", environmentId: envA },
        { id: "other", workspaceRoot: "/repos/other", environmentId: envA },
        { id: "remote", workspaceRoot: "/repos/alpha", environmentId: envB },
      ].map((project, index) => ({
        ...project,
        id: ProjectId.make(project.id),
        title: project.id,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: `2026-09-0${index + 1}T00:00:00.000Z`,
      }));
      const groups = buildSidebarProjectSnapshots({
        projects,
        settings: { sidebarProjectGroupingMode: "separate", sidebarProjectGroupingOverrides: {} },
        primaryEnvironmentId: envA,
        resolveEnvironmentLabel: () => "Environment",
      });
      const group = groups.find((entry) =>
        entry.memberProjectRefs.some((ref) => ref.projectId === "old"),
      )!;
      state.groups = groups;
      expect(group.memberProjects.map((member) => member.id)).toEqual(["new"]);
      state.scope = resolveSettingsScope(
        {
          project: group.projectKey,
          machine: envA,
          ...(checkout ? { checkout: group.memberProjects[0]!.physicalProjectKey } : {}),
        },
        groups,
        [
          { environmentId: envA, label: "A" },
          { environmentId: envB, label: "B" },
        ],
      );
      state.archive.snapshots = [envA, envB].map((environmentId) =>
        snapshot(
          environmentId,
          projects.filter((project) => project.environmentId === environmentId),
          projects
            .filter((project) => project.environmentId === environmentId)
            .map((project) => ({
              id: `thread-${project.id}`,
              projectId: project.id,
              title: `Archive ${project.id}`,
            })),
        ),
      );
      await using renderer = await renderPanel();
      const renderedText = text(renderer);
      expect(renderedText).toContain("Archive old");
      expect(renderedText).toContain("Archive new");
      expect(renderedText).not.toContain("Archive other");
      expect(renderedText).not.toContain("Archive remote");
    },
  );

  it("keeps matching project IDs in different environments separate and sorts newest first", async () => {
    setup();

    state.archive.snapshots = [
      snapshot(
        envA,
        [{ id: "shared-id", title: "Alpha" }],
        [
          { id: "older", projectId: "shared-id", title: "Older Alpha" },
          { id: "newer", projectId: "shared-id", title: "Newer Alpha" },
        ],
      ),
      snapshot(
        envB,
        [{ id: "shared-id", title: "Beta" }],
        [{ id: "beta", projectId: "shared-id", title: "Beta thread" }],
      ),
    ];

    await using renderer = await renderPanel();
    const sections = Array.from(renderer.container.querySelectorAll("section"));
    expect(sections).toHaveLength(2);
    expect(
      sections.map((section) =>
        Array.from(section.querySelectorAll('[data-testid="row-title"]')).map(
          (node) => node.textContent,
        ),
      ),
    ).toEqual([["Newer Alpha", "Older Alpha"], ["Beta thread"]]);
  });

  it("queries only connected environments while preserving the selected scope", async () => {
    setup();

    state.scope = {
      kind: "project",
      environmentIds: [envA, envB],
      members: [
        { id: "project-a", environmentId: envA },
        { id: "project-b", environmentId: envB },
      ],
    };
    state.connectedEnvironmentIds = [envA];

    await using renderer = await renderPanel();

    const renderedText = text(renderer);

    expect(state.requestedEnvironmentIds).toEqual([envA]);
    expect(renderedText).toContain("Alpha thread");
    expect(renderedText).not.toContain("Beta thread");
  });

  it("loads archives from a connected environment before its server config arrives", async () => {
    setup();

    state.configsReady = false;
    state.scope = { kind: "environment", environmentIds: [envA], members: [] };
    state.connectedEnvironmentIds = [envA];
    state.archive.isLoading = true;
    state.archive.snapshots = [];
    await using renderer = await renderPanel();

    expect(state.requestedEnvironmentIds).toEqual([envA]);

    expect(text(renderer)).toContain("Loading archived threads");

    expect(renderer.container.textContent).not.toContain("No archived threads");

    state.archive.isLoading = false;
    state.archive.snapshots = [
      snapshot(
        envA,
        [{ id: "project-a", title: "Alpha" }],
        [{ id: "thread-a", projectId: "project-a", title: "Alpha thread" }],
      ),
    ];
    await renderer.rerender(scopedArchive());

    expect(text(renderer)).toContain("Alpha thread");
  });

  it.each([
    ["/settings/archived", false],
    ["/settings/threads", true],
  ] as const)(
    "keeps the reconnect notice for %s when connected=%s",
    async (pathname, connected) => {
      setup();

      state.scope = { kind: "environment", environmentIds: [envA], members: [] };
      state.configsReady = false;
      state.connectedEnvironmentIds = connected ? [envA] : [];
      await using renderer = await renderPanel(
        <SettingsScopeBoundary pathname={pathname}>
          <ArchivedThreadsPanel />
        </SettingsScopeBoundary>,
      );

      expect(renderer.container.querySelector("p")!.textContent).toContain("Reconnect");
      expect(state.requestedEnvironmentIds).toEqual([]);
    },
  );

  it.each(["all", "project", "checkout"] as const)(
    "shows unavailable archives for a disconnected %s scope, then recovers on connection",
    async (kind) => {
      setup();

      state.scope = {
        kind,
        environmentIds: [envA],
        members: [{ id: "project-a", environmentId: envA }],
      };
      state.connectedEnvironmentIds = [];
      await using renderer = await renderPanel();
      expect(state.requestedEnvironmentIds).toEqual([]);

      expect(text(renderer)).toContain("No connected environments");

      expect(renderer.container.textContent).not.toContain("No archived threads");
      expect(
        renderer.container.querySelector('[data-testid="row-description"]')!.textContent,
      ).toContain("Connect an environment in this scope to view archived threads.");

      state.connectedEnvironmentIds = [envA];
      await renderer.rerender(scopedArchive());

      expect(text(renderer)).toContain("Alpha thread");

      expect(text(renderer)).not.toContain("No connected environments");
    },
  );

  it.each(["project-missing", "checkout-missing"])(
    "does not reject a cached %s scope before live snapshots",
    async (reason) => {
      setup();

      state.scope = {
        kind: "unavailable",
        reason,
        message: "This project is no longer available.",
        environmentIds: [],
        members: [],
      };
      state.projectSnapshotsReady = false;
      await using renderer = await renderPanel();
      expect(renderer.container.querySelector("p")!.textContent).toBe("Loading archived threads");

      state.connectedEnvironmentIds = [envA];
      await renderer.rerender(scopedArchive());
      expect(renderer.container.querySelector("p")!.textContent).toContain("offline or syncing");
      expect(renderer.container.querySelector("p")!.textContent).not.toContain(
        "no longer available",
      );

      state.disabledEnvironmentIds = [envB];
      await renderer.rerender(scopedArchive());
      expect(renderer.container.querySelector("p")!.textContent).toBe("Loading archived threads");

      state.disabledEnvironmentIds = [envA, envB];
      await renderer.rerender(scopedArchive());
      expect(renderer.container.querySelector("p")!.textContent).toContain("offline or syncing");

      state.disabledEnvironmentIds = [];
      state.projectSnapshotsReady = true;
      await renderer.rerender(scopedArchive());
      expect(renderer.container.querySelector("p")!.textContent).toBe(
        "This project is no longer available.",
      );
    },
  );

  it("keeps a resolved project usable while another environment lacks a live snapshot", async () => {
    setup();

    state.scope = {
      kind: "project",
      environmentIds: [envA],
      members: [{ id: "project-a", environmentId: envA }],
    };
    state.projectSnapshotsReady = false;
    state.connectedEnvironmentIds = [envA];
    await using renderer = await renderPanel();
    expect(text(renderer)).toContain("Alpha thread");
  });

  it.each([true, false])(
    "waits for a saved project scope to resolve (exists=%s)",
    async (exists) => {
      setup();

      state.scope = {
        kind: "unavailable",
        environmentIds: [],
        members: [],
        message: "This project is no longer available.",
      };
      state.scopeReady = false;
      await using renderer = await renderPanel();

      expect(text(renderer)).toContain("Loading archived threads");
      expect(renderer.container.querySelectorAll("p")).toHaveLength(0);

      state.scopeReady = true;
      if (exists) {
        state.scope = {
          kind: "project",
          environmentIds: [envA],
          members: [{ id: "project-a", environmentId: envA }],
        };
      }
      await renderer.rerender(scopedArchive());
      if (exists) {
        await using renderer = await renderPanel();
        expect(text(renderer)).toContain("Alpha thread");
        expect(renderer.container.querySelectorAll("p")).toHaveLength(0);
      } else {
        expect(renderer.container.querySelector("p")!.textContent).toBe(
          "This project is no longer available.",
        );
      }
    },
  );

  it("waits for scope discovery before showing an empty archive", async () => {
    setup();

    state.scopeReady = false;
    state.connectedEnvironmentIds = [];
    state.archive.snapshots = [];
    await using renderer = await renderPanel();

    expect(text(renderer)).toContain("Loading archived threads");

    expect(renderer.container.textContent).not.toContain("No archived threads");

    state.scopeReady = true;
    state.connectedEnvironmentIds = [envA];
    await renderer.rerender(scopedArchive());

    expect(renderer.container.querySelector("h2")?.textContent).toBe("No archived threads");

    expect(text(renderer)).not.toContain("Loading archived threads");
  });

  it.each([
    [true, null, "Loading archived threads", "Checking connected environments."],
    [
      false,
      "Archive service unavailable",
      "Could not load archived threads",
      "Archive service unavailable",
    ],
  ] as const)(
    "renders empty state loading=%s error=%s",
    async (isLoading, error, title, description) => {
      setup();

      state.archive.snapshots = [];
      state.archive.isLoading = isLoading;
      state.archive.error = error;
      await using renderer = await renderPanel();

      expect(text(renderer)).toContain(title);
      expect(
        renderer.container.querySelector('[data-testid="row-description"]')!.textContent,
      ).toContain(description);
    },
  );

  it("shows how to use Archive after the connected scope loads with no archived threads", async () => {
    setup();
    state.archive.snapshots = [];
    await using renderer = await renderPanel();

    expect(renderer.container.querySelector("h2")?.textContent).toBe("No archived threads");
    expect(renderer.container.querySelector("p")?.textContent).toBe(
      "Threads you archive stay here and can be restored at any time.",
    );
    expect(renderer.container.textContent).toContain("Archive a thread");
    expect(renderer.container.textContent).toContain("Settled threads");
  });

  it("deletes with the complete environment snapshot even when project scope hides a checkout", async () => {
    setup();

    state.scope = {
      kind: "project",
      environmentIds: [envA],
      members: [{ id: "project-a", environmentId: envA }],
    };
    state.contextMenu.mockResolvedValue("delete");
    let markDeleteInvoked!: () => void;
    const deleteInvoked = new Promise<void>((resolve) => {
      markDeleteInvoked = resolve;
    });
    state.confirmAndDeleteThread.mockImplementation(() => {
      markDeleteInvoked();
      return Promise.resolve(AsyncResult.success(undefined));
    });
    await using renderer = await renderPanel();
    const visibleRow = Array.from(
      renderer.container.querySelectorAll('[data-testid="settings-row"]'),
    ).find(
      (row) => row.querySelector('[data-testid="row-title"]')?.textContent === "Alpha thread",
    )!;

    await act(async () => {
      visibleRow.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 20,
        }),
      );
      await deleteInvoked;
    });

    expect(state.confirmAndDeleteThread).toHaveBeenCalledWith(
      { environmentId: envA, threadId: "thread-a" },
      {
        archivedThreads: expect.arrayContaining([
          expect.objectContaining({ id: "thread-a", environmentId: envA }),
          expect.objectContaining({ id: "thread-hidden", environmentId: envA }),
        ]),
      },
    );
    expect(state.confirmAndDeleteThread.mock.calls[0]?.[1].archivedThreads).toHaveLength(2);
  });
});

function setup() {
  state.groups = [];
  state.scope = { kind: "all", environmentIds: [envA, envB], members: [] };
  state.scopeReady = true;
  state.projectSnapshotsReady = true;
  state.disabledEnvironmentIds = [];
  state.configsReady = true;
  state.connectedEnvironmentIds = [envA, envB];
  state.archive.snapshots = [
    snapshot(
      envA,
      [
        { id: "project-a", title: "Alpha" },
        { id: "project-hidden", title: "Hidden checkout" },
      ],
      [
        { id: "thread-a", projectId: "project-a", title: "Alpha thread" },
        { id: "thread-hidden", projectId: "project-hidden", title: "Hidden thread" },
      ],
    ),
    snapshot(
      envB,
      [{ id: "project-b", title: "Beta" }],
      [{ id: "thread-b", projectId: "project-b", title: "Beta thread" }],
    ),
  ];
  state.archive.error = null;
  state.archive.isLoading = false;
  state.archive.refresh.mockReset();
  state.contextMenu.mockReset();
  state.unarchiveThread.mockReset();
  state.confirmAndDeleteThread.mockReset();
  state.showLinkedArchiveStatus.mockReset();
  state.linkedArchiveStatusEnabled = false;
  state.requestedEnvironmentIds = [];
}
