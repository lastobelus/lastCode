import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ThreadTagQueryInput,
  ThreadTagQueryResult,
} from "@t3tools/contracts/threadTagDiscovery";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { SidebarProvider } from "../../components/ui/sidebar";
import { tagMatches, useTagFilterStore } from "./state";
import { TagSidebarResults } from "./TagSidebar";
import { tagResultShells } from "./query";
import { readyAsksTotal, useReadyAsksFilter } from "../openDocket/sidebar/readyAsks";

const archiveActions = vi.hoisted(() => ({ unarchiveThread: vi.fn(), loadArchive: vi.fn() }));
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({ unarchiveThread: archiveActions.unarchiveThread }),
}));
vi.mock("../../lib/archivedThreadsState", () => ({
  loadArchivedThreadsForEnvironment: archiveActions.loadArchive,
}));

vi.mock("../../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));
vi.mock("~/connection/catalog", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("~/connection/catalog")>();
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map(),
      }),
    },
  };
});
vi.mock("../openDocket/openDocketAtoms", async () => {
  const { Atom } = await import("effect/reactivity");
  const ready = Atom.family((_id: EnvironmentId) => Atom.make(new Map<ThreadId, number>()));
  return {
    openDocketAtoms: {
      ready,
      readyCount: (ref: ScopedThreadRef) =>
        Atom.map(ready(ref.environmentId), (counts) => counts.get(ref.threadId) ?? 0),
    },
  };
});
vi.mock("../../state/entities", async () => {
  return {
    useProjects: () => [],
    useQuietThreadShell: () => null,
    useQuietThreadShells: () => [],
  };
});
vi.mock("../../components/sidebar/useLastCodeThreadStatus", () => ({
  useLastCodeThreadStatus: () => null,
}));
vi.mock("../../components/sidebar/LastCodeThreadStatusLabel", () => ({
  LastCodeThreadStatusLabel: () => null,
}));
vi.mock("../../state/queries", async () => {
  const { EnvironmentId, MessageId, ThreadId } = await import("@t3tools/contracts/baseSchemas");
  return {
    useThreadSearch: (_ids: unknown, query: string) => ({
      matches:
        query === "body phrase" || query === "archive phrase" || query === "partial phrase"
          ? [
              {
                environmentId: EnvironmentId.make("local"),
                threadId: ThreadId.make(query === "archive phrase" ? "archive" : "second"),
                messageId: MessageId.make("message"),
              },
            ]
          : [],
      query,
      isPending: false,
      failed: query === "search failed",
      partialFailure: query === "partial phrase",
    }),
  };
});
vi.mock("../../components/chat/threadFindStore", () => ({
  openThreadFindOnQuery: vi.fn(),
  findForMessageMatch: (match: { messageId: string }, query: string) => ({
    messageId: match.messageId,
    query,
  }),
}));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: vi.fn(),
  useClientSetting: () => ({}),
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      hiddenThreadTagsAtom: Atom.family((_id: EnvironmentId) =>
        Atom.make<readonly string[] | null>(null),
      ),
    },
  };
});
vi.mock("../../state/shell", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { EMPTY_SHELL_STATE, createEnvironmentSnapshotAtom } =
    await import("@t3tools/client-runtime/state/shell");
  const snapshot = Atom.family((_id: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(null),
  );
  const stateAtom = Atom.family((id: EnvironmentId) =>
    Atom.map(snapshot(id), (value) =>
      AsyncResult.success({ ...EMPTY_SHELL_STATE, snapshot: Option.fromNullishOr(value) }),
    ),
  );
  const stateValueAtom = Atom.family((id: EnvironmentId) =>
    Atom.map(stateAtom(id), (state) => AsyncResult.getOrElse(state, () => EMPTY_SHELL_STATE)),
  );
  return {
    snapshot,
    environmentShell: { stateAtom, stateValueAtom },
    environmentSnapshotAtom: createEnvironmentSnapshotAtom(stateAtom),
  };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const { EnvironmentId } = await import("@t3tools/contracts/baseSchemas");
  const { createEnvironmentThreadShellAtoms, createThreadFamilyAtoms } =
    await import("@t3tools/client-runtime/state/threads");
  const { EnvironmentRegistry, PrimaryConnectionTarget } =
    await import("@t3tools/client-runtime/connection");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const { environmentShell } = await import("../../state/shell");
  const { serverEnvironment } = await import("../../state/server");
  const runtime = Atom.runtime(
    Layer.succeed(
      EnvironmentRegistry.EnvironmentRegistry,
      {} as (typeof EnvironmentRegistry.EnvironmentRegistry)["Service"],
    ),
  );
  const threadFamilies = createThreadFamilyAtoms(runtime, environmentShell.stateAtom);
  const threadGroupsEnabled = Atom.make(false);
  const entries = new Map(
    ["local", "remote"].map((id) => {
      const environmentId = EnvironmentId.make(id);
      return [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: id,
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          enabled: true,
          profile: Option.none(),
        },
      ];
    }),
  );
  return {
    threadFamilies,
    environmentThreadShells: createEnvironmentThreadShellAtoms({
      catalogValueAtom: Atom.make({ isReady: true, entries }),
      connectionPhaseAtom: () => Atom.make("connected" as const),
      snapshotAtom: threadFamilies.snapshotAtom,
      shellStateAtom: environmentShell.stateValueAtom,
      threadFamilyAtom: threadFamilies.familyAtom,
      threadGroupsEnabledAtom: () => threadGroupsEnabled,
      hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
    }),
  };
});
vi.mock("./state", async () => {
  const { create } = await import("zustand");
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts/baseSchemas");
  const { makeThreadFixture } = await import("../../test-fixtures");
  const { hiddenThreadKeys } = await import("@t3tools/shared/threadTags");
  const emptyPage = Atom.make(
    AsyncResult.success({ snapshotSequence: 0, threads: [], nextCursor: null }),
  );
  const pages = Atom.family((key: string) => {
    const { archived, cursor = 0, uiVisibility } = JSON.parse(key) as ThreadTagQueryInput;
    const title = archived
      ? "Archived match"
      : cursor === 0
        ? "First active page"
        : "Second active page";
    const data = {
      snapshotSequence: 0,
      threads: archived
        ? cursor > 0
          ? []
          : [makeThreadFixture({ id: ThreadId.make("archive"), title }).source]
        : cursor === 0
          ? Array.from(
              { length: 100 },
              (_, index) =>
                makeThreadFixture({
                  id: ThreadId.make(`first-${index}`),
                  title: index === 0 ? title : `Other match ${index}`,
                  branch: index === 0 ? "fix/spacing" : null,
                }).source,
            )
          : [
              {
                ...makeThreadFixture({ id: ThreadId.make("second"), title }).source,
                groupedUnderThreadId: ThreadId.make("private-parent"),
              },
              {
                ...makeThreadFixture({
                  id: ThreadId.make("private"),
                  title: "Private tagged thread",
                }).source,
                tags: ["Work", "private"],
              },
              {
                ...makeThreadFixture({
                  id: ThreadId.make("zz-visible-child"),
                  title: "Visible delegated child",
                }).source,
                delegatedFrom: {
                  environmentId: EnvironmentId.make("remote"),
                  threadId: ThreadId.make("visible-parent"),
                  title: "Visible parent",
                },
              },
            ],
      nextCursor: !archived && cursor === 0 ? 100 : null,
    };
    if (uiVisibility) {
      const hidden = hiddenThreadKeys(
        [
          {
            environmentId: uiVisibility.environmentId,
            threads: data.threads,
            hiddenTags: uiVisibility.hiddenTags,
          },
        ],
        new Set(uiVisibility.hiddenThreadKeys),
        new Set(uiVisibility.loadedThreadKeys),
        uiVisibility.hidingAnywhere,
      );
      data.threads = data.threads.filter(
        (thread) => !hidden.has(`${uiVisibility.environmentId}\u0000${thread.id}`),
      );
    }
    return Atom.make<AsyncResult.AsyncResult<ThreadTagQueryResult, Error>>(
      AsyncResult.success(data),
    );
  });
  return {
    useTagFilterStore: create<{
      tag: string | null;
      archived: boolean;
      select: (tag: string | null) => void;
      setArchived: (archived: boolean) => void;
    }>((set) => ({
      tag: null,
      archived: false,
      select: (tag) => set({ tag }),
      setArchived: (archived) => set({ archived }),
    })),
    useTagEnvironmentIds: () => [EnvironmentId.make("local"), EnvironmentId.make("remote")],
    tagMatches: ({ environmentId, input }: { environmentId: EnvironmentId; input: unknown }) =>
      environmentId === "local" ? pages(JSON.stringify(input)) : emptyPage,
  };
});

it("restarts pagination when another control changes the archive scope", async () => {
  useTagFilterStore.setState({ tag: "Work", archived: false });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <TagSidebarResults tag="Work" />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("First active page")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Next", exact: true }));
  await expect.element(screen.getByText("Second active page")).toBeVisible();
  await act(() => useTagFilterStore.getState().setArchived(true));
  await expect.element(screen.getByText("Archived match")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Unarchive Archived match" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Previous", exact: true }))
    .not.toBeInTheDocument();
  await act(() => useTagFilterStore.getState().setArchived(false));
  await expect.element(screen.getByText("First active page")).toBeVisible();
});

it("restores an archived match through the existing action and retains its message jump", async () => {
  useTagFilterStore.setState({ tag: "Work", archived: true });
  const { makeThreadFixture } = await import("../../test-fixtures");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts/baseSchemas");
  const environmentId = EnvironmentId.make("local");
  const threadId = ThreadId.make("archive");
  const fixture = makeThreadFixture({ id: threadId, environmentId, title: "Archived match" });
  archiveActions.loadArchive.mockResolvedValueOnce([fixture]);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const activePage = tagMatches({
    environmentId,
    input: { tag: "Work", archived: false, cursor: 0, limit: 100 },
  }) as Atom.Writable<AsyncResult.AsyncResult<ThreadTagQueryResult, Error>>;
  using _activePage = { [Symbol.dispose]: registry.mount(activePage) };
  archiveActions.unarchiveThread.mockImplementationOnce(async () => {
    registry.set(
      activePage,
      AsyncResult.success({
        snapshotSequence: 0,
        threads: [fixture.source],
        nextCursor: null,
      }),
    );
    return AsyncResult.success(undefined);
  });
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <TagSidebarResults tag="Work" />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
  await userEvent.fill(
    screen.getByRole("searchbox", { name: "Search tagged threads" }),
    "archive phrase",
  );
  await userEvent.click(screen.getByRole("button", { name: "Unarchive Archived match" }));
  await expect.element(screen.getByRole("link", { name: /Archived match/ })).toBeVisible();
  await userEvent.click(screen.getByRole("link", { name: /Archived match/ }));
  const { openThreadFindOnQuery } = await import("../../components/chat/threadFindStore");
  await vi.waitFor(() =>
    expect(openThreadFindOnQuery).toHaveBeenCalledWith(expect.any(String), {
      messageId: "message",
      query: "archive phrase",
    }),
  );
  expect(archiveActions.unarchiveThread).toHaveBeenCalledWith({ environmentId, threadId });
});

it("searches the complete tagged set and keeps message-only jump targets", async () => {
  useTagFilterStore.setState({ tag: "Work", archived: false });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <TagSidebarResults tag="Work" />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
  await userEvent.fill(screen.getByRole("searchbox", { name: "Search tagged threads" }), "spacing");
  await expect.element(screen.getByText("First active page")).toBeVisible();
  await expect.element(screen.getByText("Other match 1", { exact: true })).not.toBeInTheDocument();
  await userEvent.fill(
    screen.getByRole("searchbox", { name: "Search tagged threads" }),
    "body phrase",
  );
  await expect.element(screen.getByText("Second active page")).toBeVisible();
  await expect.element(screen.getByText("First active page")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("link", { name: /Second active page/ }));
  const { openThreadFindOnQuery } = await import("../../components/chat/threadFindStore");
  expect(openThreadFindOnQuery).toHaveBeenCalledWith(expect.any(String), {
    messageId: "message",
    query: "body phrase",
  });
  await userEvent.fill(
    screen.getByRole("searchbox", { name: "Search tagged threads" }),
    "partial phrase",
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Could not search every connection. Results may be incomplete.");
  await expect.element(screen.getByRole("link", { name: /Second active page/ })).toBeVisible();
  await userEvent.fill(
    screen.getByRole("searchbox", { name: "Search tagged threads" }),
    "search failed",
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Couldn't search thread messages");
  await expect.element(screen.getByText("No matching threads.")).not.toBeInTheDocument();
});

it("withholds previously visible archived results while a privacy refresh is pending or failed", async () => {
  useTagFilterStore.setState({ tag: "Work", archived: true });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const { serverEnvironment } = await import("../../state/server");
  const { EnvironmentId } = await import("@t3tools/contracts/baseSchemas");
  registry.set(
    serverEnvironment.hiddenThreadTagsAtom(EnvironmentId.make("remote")) as Atom.Writable<
      readonly string[] | null
    >,
    ["private"],
  );
  const environmentId = EnvironmentId.make("local");
  const page = tagMatches({
    environmentId,
    input: {
      tag: "Work",
      archived: true,
      cursor: 0,
      limit: 100,
      uiVisibility: {
        environmentId,
        hiddenTags: null,
        hiddenThreadKeys: [],
        loadedThreadKeys: [],
        hidingAnywhere: true,
      },
    },
  }) as Atom.Writable<AsyncResult.AsyncResult<ThreadTagQueryResult, Error>>;
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <TagSidebarResults tag="Work" />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Archived match")).toBeVisible();
  const previous = registry.get(page);
  if (!AsyncResult.isSuccess(previous)) throw new Error("Expected a settled archived page");
  await act(() => registry.set(page, AsyncResult.waiting(previous)));
  await expect.element(screen.getByText("Archived match")).not.toBeInTheDocument();
  await act(() =>
    registry.set(
      page,
      AsyncResult.failure(Cause.fail(new Error("Unavailable")), {
        previousSuccess: Option.some(previous),
      }),
    ),
  );
  await expect.element(screen.getByText("Archived match")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("alert")).toBeVisible();
});

it("loads tagged rows into the sidebar without reading them back into the privacy query", async () => {
  useTagFilterStore.setState({ tag: "Work", archived: false });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const { serverEnvironment } = await import("../../state/server");
  const { threadFamilies } = await import("../../state/threads");
  const { snapshot: rawSnapshot } = await vi.importMock<{
    snapshot: (id: EnvironmentId) => Atom.Writable<OrchestrationV2ShellSnapshot | null>;
  }>("../../state/shell");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts/baseSchemas");
  const { makeThreadFixture } = await import("../../test-fixtures");
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const snapshot = (
    threads: OrchestrationV2ShellSnapshot["threads"],
  ): OrchestrationV2ShellSnapshot => ({
    schemaVersion: 1,
    snapshotSequence: 0,
    projects: [],
    threads,
    archivedThreads: [],
  });
  registry.set(
    rawSnapshot(local),
    snapshot([
      { ...makeThreadFixture({ id: ThreadId.make("private-parent") }).source, tags: ["private"] },
    ]),
  );
  registry.set(
    rawSnapshot(remote),
    snapshot([makeThreadFixture({ id: ThreadId.make("visible-parent") }).source]),
  );
  registry.set(
    serverEnvironment.hiddenThreadTagsAtom(local) as Atom.Writable<readonly string[] | null>,
    ["private"],
  );
  const queryKey = JSON.stringify({
    environmentIds: [local, remote],
    tag: "Work",
    archived: false,
  });
  const read = tagResultShells(JSON.stringify({ queryKey, environmentId: local }));
  using _rows = { [Symbol.dispose]: threadFamilies.mountRows(registry, local, "tag-rows", read) };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <TagSidebarResults tag="Work" />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Next", exact: true }));
  await expect.element(screen.getByText("Second active page")).toBeVisible();
  await expect.element(screen.getByText("Private tagged thread")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Visible delegated child")).toBeVisible();
  expect(registry.get(threadFamilies.snapshotAtom(local))?.threads.map(({ id }) => id)).toContain(
    "zz-visible-child",
  );
});

function ReadyCount() {
  return <output aria-label="Ready count">{useAtomValue(readyAsksTotal)}</output>;
}

it("counts a hidden ready thread and reveals it with a badge only while filtering ready asks", async () => {
  useTagFilterStore.setState({ tag: "Work", archived: false });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using _filter = { [Symbol.dispose]: () => useReadyAsksFilter.getState().setActive(false) };
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts/baseSchemas");
  const { environmentCatalog } = await import("~/connection/catalog");
  const { openDocketAtoms } = await import("../openDocket/openDocketAtoms");
  const { serverEnvironment } = await import("../../state/server");
  const { snapshot } = await vi.importMock<{
    snapshot: (id: EnvironmentId) => Atom.Writable<OrchestrationV2ShellSnapshot | null>;
  }>("../../state/shell");
  const { makeThreadFixture } = await import("../../test-fixtures");
  const local = EnvironmentId.make("local");
  const threadId = ThreadId.make("private");
  registry.set(snapshot(local), {
    schemaVersion: 1,
    snapshotSequence: 0,
    projects: [],
    threads: [{ ...makeThreadFixture({ id: threadId }).source, tags: ["Work", "private"] }],
    archivedThreads: [],
  });
  const catalog = environmentCatalog.catalogValueAtom as Atom.Writable<{
    isReady: boolean;
    entries: ReadonlyMap<EnvironmentId, unknown>;
  }>;
  registry.set(catalog, { isReady: true, entries: new Map([[local, null]]) });
  registry.set(
    openDocketAtoms.ready(local) as Atom.Writable<ReadonlyMap<ThreadId, number>>,
    new Map([[threadId, 2]]),
  );
  registry.set(
    serverEnvironment.hiddenThreadTagsAtom(local) as Atom.Writable<readonly string[] | null>,
    ["private"],
  );

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <ReadyCount />
        <TagSidebarResults tag="Work" />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("status", { name: "Ready count" })).toHaveTextContent("2");
  await expect.element(screen.getByText("Private tagged thread")).not.toBeInTheDocument();
  await act(() => useReadyAsksFilter.getState().setActive(true));
  await expect.element(screen.getByText("Private tagged thread")).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "2 asks ready for you" })).toBeVisible();
  await expect.element(screen.getByText("Visible delegated child")).not.toBeInTheDocument();
  await act(() => useReadyAsksFilter.getState().setActive(false));
  await expect.element(screen.getByText("Private tagged thread")).not.toBeInTheDocument();
});
