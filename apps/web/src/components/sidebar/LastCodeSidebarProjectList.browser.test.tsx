import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { act, render } from "../../../test/render";
import { useState, type ComponentProps, type ReactNode } from "react";

import { describe, expect, it, vi } from "vite-plus/test";
import type { DndContext, DragEndEvent } from "@dnd-kit/core";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useUiStateStore } from "../../uiStateStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { LastCodeSidebarProject } from "./LastCodeSidebarProject";
import { LastCodeSidebarProjectList } from "./LastCodeSidebarProjectList";
const mocks = vi.hoisted(() => ({
  manual: true,
  drag: null as ComponentProps<typeof DndContext> | null,
  animate: vi.fn(),
  props: null as ComponentProps<typeof LastCodeSidebarProject> | null,
  settingListeners: new Set<() => void>(),
}));
vi.mock("~/hooks/useSettings", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useClientSettings: (select?: (settings: ClientSettings) => unknown) =>
      select ? select(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS,
    useClientSetting: () =>
      useSyncExternalStore(
        (listener) => {
          mocks.settingListeners.add(listener);
          return () => {
            mocks.settingListeners.delete(listener);
          };
        },
        () => (mocks.manual ? "manual" : "recent"),
      ),
  };
});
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
// A local editor probe isolates the real list's mount boundary, not project operation behavior.
vi.mock("./LastCodeSidebarProject", () => ({
  LastCodeSidebarProject: (props: ComponentProps<typeof LastCodeSidebarProject>) => {
    mocks.props = props;
    return (
      <>
        <input aria-label={props.project.projectKey} defaultValue="original" />
        <button onClick={() => props.onListExpandedChange(props.project.projectKey, true)}>
          {props.listExpanded ? "Expanded" : "Expand"}
        </button>
      </>
    );
  },
}));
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
function Harness({ projects = defaultProjects }: { projects?: readonly SidebarProjectSnapshot[] }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <LastCodeSidebarProjectList
      projects={projects}
      orderedProjectKeys={orderedKeys}
      activeRoute={{ projectKey: "group", threadKey: "env:thread" }}
      expandedLists={expanded}
      onExpandedChange={(key, value) =>
        setExpanded((current) => {
          const next = new Set(current);
          if (value) next.add(key);
          else next.delete(key);
          return next;
        })
      }
      jumpLabels={new Map()}
      newThread={{ handle: async () => null, shortcutLabel: null }}
    />
  );
}

function setup() {
  vi.clearAllMocks();
  mocks.manual = true;
  mocks.drag = null;
  mocks.props = null;
  mocks.settingListeners.clear();
  const previous = useUiStateStore.getState().projectOrder;
  useUiStateStore.setState({ projectOrder: [] });
  return {
    [Symbol.dispose]() {
      useUiStateStore.setState({ projectOrder: previous });
    },
  };
}
const endEvent = (active: string, over: string | null) =>
  ({ active: { id: active }, over: over ? { id: over } : null }) as DragEndEvent;
describe("project list ordering and mount ownership", () => {
  it("moves all exact physical members, guards the post-drag click, and cancels without reordering", async () => {
    using _store = setup();
    await using _screen = await render(<Harness />);
    const gestures = mocks.props!.gestures;
    await act(() =>
      mocks.drag!.onDragStart?.(
        {} as Parameters<NonNullable<ComponentProps<typeof DndContext>["onDragStart"]>>[0],
      ),
    );
    expect(gestures.dragInProgressRef.current).toBe(true);
    expect(gestures.suppressProjectClickAfterDragRef.current).toBe(true);
    await act(() => mocks.drag!.onDragEnd?.(endEvent("other", "group")));
    expect(useUiStateStore.getState().projectOrder).toEqual(["three", "one", "two"]);
    expect(gestures.dragInProgressRef.current).toBe(false);
    await act(() =>
      mocks.drag!.onDragCancel?.(
        {} as Parameters<NonNullable<ComponentProps<typeof DndContext>["onDragCancel"]>>[0],
      ),
    );
    expect(useUiStateStore.getState().projectOrder).toEqual(["three", "one", "two"]);
  });
  it("uses refreshed membership and ignores removed or missing drop targets", async () => {
    using _store = setup();
    await using screen = await render(<Harness />);
    const refreshed = project("group", ["one"]);
    await screen.rerender(<Harness projects={[refreshed, other]} />);
    await act(() => mocks.drag!.onDragEnd?.(endEvent("other", "missing")));
    expect(useUiStateStore.getState().projectOrder).toEqual([]);
    await act(() => mocks.drag!.onDragEnd?.(endEvent("other", null)));
    expect(useUiStateStore.getState().projectOrder).toEqual([]);
    await act(() => mocks.drag!.onDragEnd?.(endEvent("group", "other")));
    expect(useUiStateStore.getState().projectOrder).toEqual(["two", "three", "one"]);
  });
  it("retains editor DOM on ordinary refresh, remounts across sort modes, and keeps owner expansion", async () => {
    using _store = setup();
    await using screen = await render(<Harness />);
    const container = screen.container;
    const editor = container.querySelector<HTMLInputElement>('input[aria-label="group"]')!;
    editor.value = "in progress";
    await act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(container.querySelector('input[aria-label="group"]')).toBe(editor);
    expect(editor.value).toBe("in progress");
    mocks.manual = false;
    await act(() => mocks.settingListeners.forEach((listener) => listener()));
    const automaticEditor = container.querySelector<HTMLInputElement>('input[aria-label="group"]')!;
    expect(automaticEditor).not.toBe(editor);
    expect(automaticEditor.value).toBe("original");
    expect(container.querySelector("button")!.textContent).toBe("Expanded");
    expect(mocks.animate).toHaveBeenCalledTimes(1);
    await screen.rerender(<Harness />);
    expect(container.querySelector('input[aria-label="group"]')).toBe(automaticEditor);
    expect(mocks.animate).toHaveBeenCalledTimes(1);
  });
});
