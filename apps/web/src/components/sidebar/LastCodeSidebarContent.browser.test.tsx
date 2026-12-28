import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { act, render, type Screen } from "../../../test/render";
import { useEffect, type ComponentProps, type ReactNode } from "react";
import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { showTemporaryProjectsAtom } from "@t3tools/client-runtime/state/temporary-projects";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DndContext } from "@dnd-kit/core";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { useUiStateStore } from "../../uiStateStore";
import type { LastCodeSidebarProject } from "./LastCodeSidebarProject";
import { LastCodeSidebarContent } from "./LastCodeSidebarContent";
import { useLastCodeProjectThreads } from "./useLastCodeProjectThreads";
import { indexLastCodeSidebarThreads } from "./lastcodeSidebarProjects";
import { useLastCodeSidebarFamiliesStore } from "../lastcodeSidebarFamilies.store";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project, SidebarThreadSummary } from "../../types";
import {
  buildSidebarProjectPickerEntries,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { SidebarProvider } from "../ui/sidebar";
const mocks = vi.hoisted(() => ({
  manual: true,
  drag: null as ComponentProps<typeof DndContext> | null,
  animate: vi.fn(),
  props: null as ComponentProps<typeof LastCodeSidebarProject> | null,
}));
const settings = {
  sidebarThreadSortOrder: "created_at",
  sidebarThreadPreviewCount: 1,
  legacySidebarThreadGroupingStyle: "minimal",
  lastcodeSidebarFamilyStatusSubheaders: true,
  legacySidebarScale: "normal",
};
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select?: (settings: ClientSettings) => unknown) =>
    select ? select(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS,
  useClientSetting: (key: string) => {
    useUiStateStore((s) => s.projectOrder);
    return key === "sidebarProjectSortOrder"
      ? mocks.manual
        ? "manual"
        : "recent"
      : settings[key as keyof typeof settings];
  },
}));
vi.mock("@formkit/auto-animate", () => ({ autoAnimate: mocks.animate }));
// Keep real list wrappers and the persisted reorder store; replace only the sensor transport.
vi.mock("@dnd-kit/core", () => ({
  DndContext: (props: ComponentProps<typeof DndContext>) => {
    mocks.drag = props;
    return <div>{props.children}</div>;
  },
  PointerSensor: {},
  useSensor: () => ({}),
  useSensors: () => [],
  pointerWithin: () => [],
  closestCorners: () => [],
}));
vi.mock("@dnd-kit/sortable", () => ({
  defaultAnimateLayoutChanges: () => false,
  SortableContext: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  verticalListSortingStrategy: {},
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setActivatorNodeRef: () => {},
    setNodeRef: () => {},
    transform: null,
    transition: undefined,
    isDragging: false,
    isOver: false,
  }),
}));
// Real content, navigation order, list wrappers and project projection. Only transport/leaf UI is replaced.
vi.mock("./LastCodeSidebarProject", () => ({
  LastCodeSidebarProject: (props: ComponentProps<typeof LastCodeSidebarProject>) => {
    const rendering = useLastCodeProjectThreads(
      props.project,
      props.activeThreadKey,
      true,
      props.listExpanded,
      props.threadIndex,
    );
    return (
      <section data-project={props.project.projectKey}>
        {!props.threadsOnly && (
          <input aria-label={props.project.projectKey} defaultValue="original" />
        )}
        <button
          onClick={() => props.onListExpandedChange(props.project.projectKey, !props.listExpanded)}
        >
          {props.listExpanded ? "Show less" : "Show more"}
        </button>
        <output>{rendering.familyProjection.orderedThreadKeys.join(",")}</output>
        {rendering.familyProjection.renderedItems.map((item) =>
          item.type === "owner" ? (
            <span key={item.key} data-owner-group>
              {item.count}
            </span>
          ) : null,
        )}
        <span data-active>{props.activeThreadKey}</span>
      </section>
    );
  },
}));
vi.mock("./LastCodeSidebarSearch", () => ({
  LastCodeSidebarSearch: ({ projects }: { projects: readonly SidebarProjectSnapshot[] }) => {
    const entries = buildSidebarProjectPickerEntries({
      groups: projects,
      preferredProjectRef: null,
    });
    return (
      <output data-picker-projects>
        {entries.map(({ targetProject }) => targetProject.title).join(",")}
      </output>
    );
  },
}));
vi.mock("./LastCodeSidebarProjectToolbar", () => ({ LastCodeSidebarProjectToolbar: () => null }));
vi.mock("./ProjectSidebarDraftList", () => ({
  ProjectSidebarDraftList: () => <input aria-label="unsent draft" defaultValue="draft" />,
}));
vi.mock("./LastCodeSidebarDesktopNotice", () => ({ LastCodeSidebarDesktopNotice: () => null }));
vi.mock("./LastCodeSidebarConnectionNotice", () => ({
  LastCodeSidebarConnectionNotice: () => null,
}));
vi.mock("../../lib/openPullRequestLink", () => ({ useOpenPrLink: () => () => true }));
const environmentMetadata = {
  grouping: {
    primaryEnvironmentId: null,
    scratchWorkspaceRootsByEnvironmentId: new Map(),
    environmentLabelById: new Map(),
    desktopLocalEnvironmentIds: new Set(),
    wslEnvironmentIds: new Set(),
  },
  presentation: {
    projectEnvironments: {
      desktopLocalEnvironmentIds: new Set(),
      knownEnvironmentIds: new Set(),
      showLocalEnvironmentIcon: false,
    },
    providerEntriesByEnvironmentId: new Map(),
    environmentIconColors: {},
    providerBadgePreferences: { enabled: false, size: 50, transparency: 0 },
  },
};
vi.mock("./useLastCodeSidebarEnvironments", () => ({
  useLastCodeSidebarEnvironments: () => environmentMetadata,
}));
vi.mock("./useLastCodeSidebarRoute", () => ({
  useLastCodeSidebarRoute: () => ({
    routeThreadKey: fixture.route,
    routeThreadRef: null,
    terminalOpen: false,
  }),
}));
vi.mock("./useLastCodeSidebarShortcuts", () => ({
  useLastCodeSidebarShortcuts: (keys: readonly string[]) => {
    useEffect(() => {
      fixture.navigation = keys;
    }, [keys]);
    return {
      visibleThreadJumpLabelByKey: new Map(),
      newThreadShortcutLabel: null,
      commandPaletteShortcutLabel: null,
    };
  },
}));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => fixture.newThread }));
vi.mock("../../state/threads", () => ({
  useEnvironmentThread: (env: string, id: string) => {
    useEffect(() => {
      const key = `${env}:${id}`;
      fixture.prewarm.add(key);
      return () => {
        fixture.prewarm.delete(key);
      };
    }, [env, id]);
  },
}));
// Paging transport stays outside this loaded-row composition fixture.
vi.mock("../../state/olderSettledShelf", () => ({
  useOlderSettledShelf: () => ({
    hasMore: false,
    unloadedCount: () => 0,
    loading: false,
    failed: false,
    loadMore: () => {},
    retry: () => {},
  }),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => fixture.physicalProjects ?? [],
  useThreadShells: () => fixture.threadShells,
  useThreadShellsForProjectRefs: (
    refs: readonly { environmentId: EnvironmentId; projectId: ProjectId }[],
  ) =>
    fixture.threadShells.filter((t) =>
      refs.some((ref) => ref.environmentId === t.environmentId && ref.projectId === t.projectId),
    ),
}));
vi.mock("./useLastCodeHiddenThreadKeys", () => ({ useLastCodeHiddenThreadKeys: () => new Set() }));
vi.mock("./useLastCodeSidebarProjects", async (importOriginal) => {
  const source = await importOriginal<typeof import("./useLastCodeSidebarProjects")>();
  return {
    useLastCodeSidebarProjects: (
      ...input: Parameters<typeof source.useLastCodeSidebarProjects>
    ) => {
      const actual = source.useLastCodeSidebarProjects(...input);
      return fixture.physicalProjects
        ? actual
        : {
            sortedProjects: fixture.projects,
            pickerProjects: fixture.projects,
            temporarySection: null,
            orderedProjectKeys: orderedKeys,
            resolveProjectKey,
            index,
          };
    },
  };
});
function project(key: string, members: string[]): SidebarProjectSnapshot {
  const memberProjects = members.map((key, i) => ({
    id: ProjectId.make("collision"),
    environmentId: EnvironmentId.make(`env-${i}-${key}`),
    title: key,
    workspaceRoot: `/work/${key}`,
    physicalProjectKey: key,
    environmentLabel: key,
    repositoryIdentity: null,
    defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
    createdAt: "2026-03-09T10:00:00Z",
    updatedAt: "2026-03-09T10:00:00Z",
    scripts: [],
  }));
  return {
    ...memberProjects[0]!,
    projectKey: key,
    displayName: key,
    groupedProjectCount: members.length,
    environmentPresence: "remote-only",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    memberProjects,
    memberProjectRefs: memberProjects.map((m) => scopeProjectRef(m.environmentId, m.id)),
    remoteEnvironmentLabels: members,
    pinned: false,
    archived: false,
  };
}
const grouped = project("group", ["one", "two"]),
  other = project("other", ["three"]);
const orderedKeys = ["one", "two", "three"];
const defaultProjects = [grouped, other];
const threads = defaultProjects.flatMap((p) =>
  [0, 1, 2].map((i) =>
    makeThreadFixture({
      environmentId: p.environmentId,
      projectId: p.id,
      id: ThreadId.make(`thread-${i}`),
      createdAt: `2026-01-0${3 - i}T00:00:00Z`,
    }),
  ),
);
const resolveProjectKey = (ref: { environmentId: EnvironmentId; projectId: ProjectId }) =>
  defaultProjects.find((p) =>
    p.memberProjectRefs.some(
      (m) => m.environmentId === ref.environmentId && m.projectId === ref.projectId,
    ),
  )?.projectKey ?? "missing";
const index = indexLastCodeSidebarThreads(threads, resolveProjectKey);
const fixture = {
  projects: defaultProjects,
  physicalProjects: null as Project[] | null,
  threadShells: threads as SidebarThreadSummary[],
  route: null as string | null,
  navigation: [] as readonly string[],
  prewarm: new Set<string>(),
  newThread: async () => null,
};
async function show(screen: Screen) {
  await act(() => screen.rerender(<LastCodeSidebarContent />));
}
function section(container: HTMLElement, key: string) {
  return container.querySelector<HTMLElement>(`[data-project="${key}"]`)!;
}
function renderedKeys(container: HTMLElement) {
  return [...container.querySelectorAll("section output")].flatMap((o) =>
    o.textContent!.split(",").filter(Boolean),
  );
}

describe("content-owned expansion and navigation", () => {
  it("uses one expansion owner for real rendered order and root navigation without exceeding three prewarms", async () => {
    setup();
    await using screen = await render(null);

    await show(screen);
    expect(renderedKeys(screen.container)).toHaveLength(2);
    expect(fixture.navigation).toEqual(renderedKeys(screen.container));
    expect(fixture.prewarm.size).toBe(2);
    await act(() =>
      section(screen.container, "group").querySelector<HTMLButtonElement>("button")!.click(),
    );
    expect(renderedKeys(screen.container)).toHaveLength(4);
    expect(fixture.navigation).toEqual(renderedKeys(screen.container));
    expect(
      section(screen.container, "other").querySelector("output")!.textContent!.split(","),
    ).toHaveLength(1);
    expect(fixture.prewarm.size).toBe(3);
    expect([...fixture.prewarm]).toEqual(fixture.navigation.slice(0, 3));
    await act(() =>
      section(screen.container, "group").querySelector<HTMLButtonElement>("button")!.click(),
    );
    expect(renderedKeys(screen.container)).toHaveLength(2);
    expect(fixture.navigation).toEqual(renderedKeys(screen.container));
    expect(fixture.prewarm.size).toBe(2);
  });
  it("keeps expansion and the draft across real sort-mode remounts while project editor probes reset", async () => {
    setup();
    await using screen = await render(null);
    const { container } = screen;

    await show(screen);
    const editor = section(screen.container, "group").querySelector<HTMLInputElement>("input")!;
    const draft = container.querySelector<HTMLInputElement>('input[aria-label="unsent draft"]')!;
    editor.value = "editing";
    draft.value = "unsent";
    await act(() =>
      section(screen.container, "group").querySelector<HTMLButtonElement>("button")!.click(),
    );
    expect(section(screen.container, "group").querySelector("input")).toBe(editor);
    mocks.manual = false;
    // The mocked transport publishes a refresh; Content itself remains mounted with no props.
    await act(() => useUiStateStore.setState({ projectOrder: [] }));
    expect(section(screen.container, "group").querySelector("button")!.textContent).toBe(
      "Show less",
    );
    expect(section(screen.container, "group").querySelector("input")).not.toBe(editor);
    expect(container.querySelector('input[aria-label="unsent draft"]')).toBe(draft);
    expect(draft.value).toBe("unsent");
    expect(fixture.navigation).toEqual(renderedKeys(screen.container));
    expect(renderedKeys(screen.container)).toHaveLength(4);
  });
  it("hides temporary threads until requested and renders shared owners in one section", async () => {
    setup();
    const owner = threads[0]!;
    const temporary = [other, project("another", ["four"])].map((entry) => ({
      ...entry.memberProjects[0]!,
      temporary: true as const,
    }));
    fixture.physicalProjects = [grouped.memberProjects[0]!, ...temporary];
    const children = temporary.map((entry) =>
      makeThreadFixture({
        environmentId: entry.environmentId,
        projectId: entry.id,
        id: ThreadId.make("child"),
        creatorOrigin: {
          kind: "thread_launch",
          environmentId: owner.environmentId,
          threadId: owner.id,
          owned: true,
        },
      }),
    );
    fixture.threadShells = [owner, ...children];
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <LastCodeSidebarContent />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );
    const ownerKey = scopedThreadKey(scopeThreadRef(owner.environmentId, owner.id));
    const toggle = screen.getByRole("button", { name: "Temporary projects" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    const picker = screen.container.querySelector("[data-picker-projects]")!;
    expect(picker.textContent).toBe("one");
    expect(screen.container.querySelectorAll("[data-owner-group]")).toHaveLength(0);
    expect(renderedKeys(screen.container)).toEqual([ownerKey]);
    expect(fixture.navigation).toEqual(renderedKeys(screen.container));

    await act(() => registry.set(showTemporaryProjectsAtom, true));
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    expect(picker.textContent).toBe("one,three,four");
    expect(screen.container.querySelectorAll("section")).toHaveLength(2);
    expect(
      [...screen.container.querySelectorAll("[data-owner-group]")].map((row) => row.textContent),
    ).toEqual(["2"]);
    expect(fixture.navigation).toEqual(renderedKeys(screen.container));

    await toggle.click();
    expect(registry.get(showTemporaryProjectsAtom)).toBe(false);
    expect(picker.textContent).toBe("one");
    expect(renderedKeys(screen.container)).toEqual([ownerKey]);
    expect(fixture.navigation).toEqual([ownerKey]);
  });
  it("retains expansion through scoped route and collection refreshes", async () => {
    setup();
    await using screen = await render(null);

    await show(screen);
    await act(() =>
      section(screen.container, "group").querySelector<HTMLButtonElement>("button")!.click(),
    );
    const target = threads[4]!;
    fixture.route = scopedThreadKey(scopeThreadRef(target.environmentId, target.id));
    fixture.projects = [other, grouped];
    await act(() => useUiStateStore.setState({ projectOrder: [] }));
    expect(section(screen.container, "other").querySelector("[data-active]")!.textContent).toBe(
      fixture.route,
    );
    expect(section(screen.container, "group").querySelector("[data-active]")!.textContent).toBe("");
    expect(section(screen.container, "group").querySelector("button")!.textContent).toBe(
      "Show less",
    );
    expect(fixture.navigation).toEqual(renderedKeys(screen.container));
    await screen.unmount();
    expect(fixture.prewarm.size).toBe(0);
  });
});

function setup() {
  vi.clearAllMocks();
  mocks.manual = true;
  useUiStateStore.setState({
    projectOrder: [],
    projectExpandedById: {},
    threadLastVisitedAtById: {},
  });
  useLastCodeSidebarFamiliesStore.setState({ collapsedByKey: {} });
  fixture.projects = defaultProjects;
  fixture.physicalProjects = null;
  fixture.threadShells = threads;
  fixture.route = null;
  fixture.navigation = [];
  fixture.prewarm.clear();
}
