import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { ThreadTagQueryInput, ThreadTagQueryResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { SidebarProvider } from "../../components/ui/sidebar";
import { tagMatches, useTagFilterStore } from "./state";
import { TagSidebarResults } from "./TagSidebar";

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
  const { EnvironmentId, MessageId, ThreadId } = await import("@t3tools/contracts");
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
  return { serverEnvironment: { hiddenThreadTagsAtom: Atom.family(() => Atom.make(null)) } };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    threadFamilies: { mountRows: () => () => {} },
    environmentThreadShells: {
      hiddenThreadKeysAtom: Atom.make(new Set<string>()),
      threadRefsAtom: Atom.make([]),
      anyEnvironmentHidingAtom: Atom.make(false),
    },
  };
});
vi.mock("./state", async () => {
  const { create } = await import("zustand");
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts");
  const { makeThreadFixture } = await import("../../test-fixtures");
  const { hiddenThreadKeys } = await import("@t3tools/shared/threadTags");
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
    useTagEnvironmentIds: () => [EnvironmentId.make("local")],
    tagMatches: ({ input }: { input: unknown }) => pages(JSON.stringify(input)),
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
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts");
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
  const { environmentThreadShells } = await import("../../state/threads");
  const { EnvironmentId } = await import("@t3tools/contracts");
  registry.set(environmentThreadShells.anyEnvironmentHidingAtom as Atom.Writable<boolean>, true);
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

it("applies real privacy keys to tagged results", async () => {
  useTagFilterStore.setState({ tag: "Work", archived: false });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const { serverEnvironment } = await import("../../state/server");
  const { environmentThreadShells } = await import("../../state/threads");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts");
  const { makeThreadFixture } = await import("../../test-fixtures");
  const { hiddenThreadKeys } = await import("@t3tools/shared/threadTags");
  registry.set(
    environmentThreadShells.threadRefsAtom as Atom.Writable<
      readonly import("@t3tools/contracts").ScopedThreadRef[]
    >,
    [{ environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("visible-parent") }],
  );
  registry.set(
    environmentThreadShells.hiddenThreadKeysAtom as Atom.Writable<ReadonlySet<string>>,
    hiddenThreadKeys([
      {
        environmentId: EnvironmentId.make("local"),
        threads: [
          {
            ...makeThreadFixture({ id: ThreadId.make("private-parent") }).source,
            tags: ["private"],
          },
        ],
        hiddenTags: ["private"],
      },
    ]),
  );
  registry.set(
    serverEnvironment.hiddenThreadTagsAtom(EnvironmentId.make("local")) as Atom.Writable<
      readonly string[] | null
    >,
    ["private"],
  );
  registry.set(environmentThreadShells.anyEnvironmentHidingAtom as Atom.Writable<boolean>, true);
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
});
