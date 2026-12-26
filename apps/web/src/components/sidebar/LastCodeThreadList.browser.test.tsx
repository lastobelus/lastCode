import { act, render } from "../../../test/render";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { makeThreadFixture } from "../../test-fixtures";
import { projectLastCodeSidebarFamilies } from "../lastcodeSidebarFamilies.logic";
import { useLastCodeSidebarFamiliesStore } from "../lastcodeSidebarFamilies.store";
import {
  LastCodeThreadFamilyDisclosure,
  LastCodeThreadFamilySummary,
} from "./LastCodeThreadFamily";
import { LastCodeThreadList } from "./LastCodeThreadList";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
const mocks = vi.hoisted(() => ({
  subheaders: true,
  navigate: vi.fn(async () => {}),
  expansion: vi.fn(),
  animate: vi.fn(),
}));
vi.mock("@formkit/auto-animate", () => ({ autoAnimate: mocks.animate }));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select?: (settings: ClientSettings) => unknown) =>
    select ? select(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS,
  useClientSetting: (key: string) =>
    key === "lastcodeStatusIcons"
      ? {}
      : key === "legacySidebarThreadGroupingStyle"
        ? "typed-groups"
        : key === "lastcodeSidebarFamilyStatusSubheaders"
          ? mocks.subheaders
          : false,
}));
vi.mock("../ThreadStatusIndicators", () => ({ ThreadStatusLabel: () => null }));
const parent = makeThreadFixture({
  id: ThreadId.make("parent"),
  environmentId: EnvironmentId.make("first"),
  title: "Parent",
});
const child = makeThreadFixture({
  ...parent,
  id: ThreadId.make("child"),
  title: "Child",
  lineage: { rootThreadId: parent.id, parentThreadId: parent.id, relationshipToParent: "subagent" },
});
const other = makeThreadFixture({ ...parent, id: ThreadId.make("other"), title: "Other" });
function Harness({
  selectedChild = false,
  projectExpanded = true,
  empty = false,
  subheaders = true,
  olderSettled,
}: {
  selectedChild?: boolean;
  projectExpanded?: boolean;
  empty?: boolean;
  subheaders?: boolean;
  olderSettled?: {
    hasMore: boolean;
    loading: boolean;
    failed: boolean;
    loadMore: () => void;
    retry: () => void;
  };
}) {
  const [expanded, setExpanded] = useState(false);
  const collapsedByKey = useLastCodeSidebarFamiliesStore((s) => s.collapsedByKey);
  const familyProjection = projectLastCodeSidebarFamilies({
    threads: empty ? [] : [parent, child, other],
    collapsedByKey,
    activeThreadKey: selectedChild
      ? scopedThreadKey(scopeThreadRef(child.environmentId, child.id))
      : null,
    projectExpanded,
    previewCount: 1,
    listExpanded: expanded,
    groupingStyle: "typed-groups",
    showFamilyStatusSubheaders: subheaders,
    statusForThread: () => null,
  });
  return (
    <LastCodeThreadList
      scale={100}
      {...(olderSettled === undefined ? {} : { olderSettled })}
      projection={{ familyProjection, hiddenThreadStatus: null }}
      projectExpanded={projectExpanded}
      listExpanded={expanded}
      onListExpandedChange={(value) => {
        mocks.expansion(value);
        setExpanded(value);
      }}
      navigateToThread={mocks.navigate}
      renderRow={(family) => (
        <li>
          <LastCodeThreadFamilyDisclosure
            family={family}
            renameTarget={false}
            navigateToThread={mocks.navigate}
          />
          <span>{family.thread.title}</span>
          <LastCodeThreadFamilySummary family={family} display="inline" />
          <LastCodeThreadFamilySummary family={family} display="line" />
          <input aria-label={`Draft ${family.thread.title}`} defaultValue="retained" />
        </li>
      )}
    />
  );
}

const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === text)!;
const named = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll("button")].find((b) =>
    b.getAttribute("aria-label")?.startsWith(name),
  )!;
function setup() {
  vi.clearAllMocks();
  mocks.subheaders = true;
  const previous = useLastCodeSidebarFamiliesStore.getState().collapsedByKey;
  useLastCodeSidebarFamiliesStore.setState({
    collapsedByKey: { [scopedThreadKey(scopeThreadRef(parent.environmentId, parent.id))]: false },
  });
  return {
    [Symbol.dispose]() {
      useLastCodeSidebarFamiliesStore.setState({ collapsedByKey: previous });
    },
  };
}

describe("project thread list composition", () => {
  it("switches to compact parent counts without hiding children behind an invisible subagent group", async () => {
    using _store = setup();
    useLastCodeSidebarFamiliesStore.setState({
      collapsedByKey: {
        [scopedThreadKey(scopeThreadRef(parent.environmentId, parent.id))]: false,
        [scopedThreadKey(scopeThreadRef(parent.environmentId, parent.id)) + ":subagents"]: false,
      },
    });
    await using screen = await render(<Harness />);
    const container = screen.container;
    const draft = container.querySelector<HTMLInputElement>('input[aria-label="Draft Parent"]')!;
    draft.value = "still editing";
    await act(() => named(container, "Collapse subagents of Parent").click());
    expect(container.textContent).not.toContain("Child");
    mocks.subheaders = false;
    await screen.rerender(<Harness subheaders={false} />);
    expect(container.textContent).toContain("Child");
    expect(container.textContent).toContain("+1");
    expect(named(container, "Expand subagents")).toBeUndefined();
    expect(named(container, "Collapse subagents")).toBeUndefined();
    expect(container.querySelector('input[aria-label="Draft Parent"]')).toBe(draft);
    expect(draft.value).toBe("still editing");
    expect(mocks.navigate).not.toHaveBeenCalled();
    await act(() => named(container, "Collapse children of Parent").click());
    expect(container.textContent).not.toContain("Child");
    expect(container.textContent).toContain("+1");
    await act(() => named(container, "Expand children of Parent").click());
    expect(container.textContent).toContain("Child");
    mocks.subheaders = true;
    await screen.rerender(<Harness />);
    expect(container.textContent).not.toContain("Child");
    expect(named(container, "Expand subagents of Parent")).toBeDefined();
  });
  it("keeps selected ancestry in compact mode and uses the parent disclosure for route return", async () => {
    using _store = setup();
    mocks.subheaders = false;
    await using screen = await render(<Harness selectedChild subheaders={false} />);
    const container = screen.container;
    await act(() => named(container, "Collapse children and return to Parent").click());
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
      scopeThreadRef(parent.environmentId, parent.id),
    );
    expect(container.textContent).toContain("Child");
    expect(container.textContent).toContain("+1");
    await screen.rerender(<Harness subheaders={false} />);
    expect(container.textContent).not.toContain("Child");
  });
  it("changes preview expansion in its owner without remounting the retained family row", async () => {
    using _store = setup();
    await using screen = await render(<Harness />);
    const container = screen.container;
    const draft = container.querySelector<HTMLInputElement>('input[aria-label="Draft Parent"]')!;
    draft.value = "in progress";
    expect(container.textContent).not.toContain("Other");
    await act(() => button(container, "Show more").click());
    expect(container.textContent).toContain("Other");
    expect(container.querySelector('input[aria-label="Draft Parent"]')).toBe(draft);
    expect(draft.value).toBe("in progress");
    await act(() => button(container, "Show less").click());
    expect(container.textContent).not.toContain("Other");
    expect(container.querySelector('input[aria-label="Draft Parent"]')).toBe(draft);
    expect(mocks.expansion.mock.calls).toEqual([[true], [false]]);
    expect(mocks.animate).toHaveBeenCalledTimes(1);
  });
  it("uses the real typed subagent disclosure and returns a selected child to its parent", async () => {
    using _store = setup();
    await using screen = await render(<Harness selectedChild />);
    const container = screen.container;
    await act(() => named(container, "Collapse subagents and return to Parent").click());
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
      scopeThreadRef(parent.environmentId, parent.id),
    );
    // The selected path stays visible until the owner's route reaches the parent.
    expect(container.textContent).toContain("Child");
    await screen.rerender(<Harness />);
    expect(container.textContent).not.toContain("Child");
    expect(named(container, "Expand subagents of Parent")).toBeDefined();
    await act(() => named(container, "Expand subagents of Parent").click());
    expect(container.textContent).toContain("Child");
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
  });
  it("keeps a selected family visible under a collapsed project without showing expansion controls", async () => {
    using _store = setup();
    await using screen = await render(<Harness selectedChild projectExpanded={false} />);
    const container = screen.container;
    expect(container.textContent).toContain("Parent");
    expect(container.textContent).toContain("Child");
    expect(button(container, "Show more")).toBeUndefined();
    expect(button(container, "Show less")).toBeUndefined();
  });
  it("browses an omitted-only project in bounded steps and can collapse it again", async () => {
    using _store = setup();
    const loadMore = vi.fn();
    const retry = vi.fn();
    const olderSettled = { hasMore: true, loading: false, failed: false, loadMore, retry };
    await using screen = await render(<Harness empty olderSettled={olderSettled} />);
    expect(screen.container.textContent).not.toContain("No threads yet");
    await expect
      .element(screen.getByRole("button", { name: "Show more", exact: true }))
      .toBeVisible();
    await act(() => button(screen.container, "Show more").click());
    await expect.element(screen.getByRole("button", { name: "Load older threads" })).toBeVisible();
    await act(() => button(screen.container, "Load older threads").click());
    expect(loadMore).toHaveBeenCalledTimes(1);
    await screen.rerender(<Harness empty olderSettled={{ ...olderSettled, loading: true }} />);
    await expect.element(screen.getByRole("button", { name: "Loading…" })).toBeDisabled();
    await screen.rerender(<Harness empty olderSettled={{ ...olderSettled, failed: true }} />);
    await act(() => button(screen.container, "Retry").click());
    expect(retry).toHaveBeenCalledTimes(1);
    await act(() => button(screen.container, "Show less").click());
    await expect
      .element(screen.getByRole("button", { name: "Show more", exact: true }))
      .toBeVisible();
    expect(loadMore).toHaveBeenCalledTimes(1);
  });
  it("shows an empty project only while expanded", async () => {
    using _store = setup();
    await using screen = await render(<Harness empty />);
    const container = screen.container;
    expect(container.textContent).toBe("No threads yet");
    await screen.rerender(<Harness empty projectExpanded={false} />);
    expect(container.textContent).toBe("");
  });
});
