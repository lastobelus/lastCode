import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { Profiler, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { MarkdownThreadLink } from "./MarkdownThreadLink";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

const HERE = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("here"));
const panel = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, HERE);

type TestCatalogEntry = { readonly target: { readonly label: string } };
type TestCatalogState = {
  readonly isReady: boolean;
  readonly entries: ReadonlyMap<EnvironmentId, TestCatalogEntry>;
};
type TestConnectionPhase = "connected" | "disconnected" | "reconnecting";
type TestPeerLink = { readonly environmentId: EnvironmentId; readonly label: string };

const makeCatalogEntries = (
  entries: ReadonlyArray<readonly [string, string]>,
): ReadonlyMap<EnvironmentId, TestCatalogEntry> =>
  new Map(entries.map(([id, label]) => [EnvironmentId.make(id), { target: { label } }]));

const makePhases = (
  entries: ReadonlyArray<readonly [string, TestConnectionPhase]>,
): ReadonlyMap<EnvironmentId, TestConnectionPhase> =>
  new Map(entries.map(([id, phase]) => [EnvironmentId.make(id), phase]));

type Shell = Pick<OrchestrationV2ThreadShell, "id" | "title" | "projectId" | "lineage"> & {
  readonly environmentId: EnvironmentId;
};

const state = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    reply: null as unknown,
    linkedLinksAtom: null as Atom.Writable<
      AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
    > | null,
    catalogAtom: null as Atom.Writable<TestCatalogState> | null,
    phasesAtom: null as Atom.Writable<ReadonlyMap<EnvironmentId, TestConnectionPhase>> | null,
    threadRefsAtom: Atom.make<ReadonlyArray<ScopedThreadRef>>([]).pipe(Atom.keepAlive),
    threadShellAtom: Atom.family((_key: string) =>
      Atom.make<Shell | null>(null).pipe(Atom.keepAlive),
    ),
  };
});
vi.mock(import("../../state/threads"), () => ({
  environmentThreadShells: {
    threadRefsAtom: state.threadRefsAtom,
    quietThreadShellAtom: (ref: ScopedThreadRef) =>
      state.threadShellAtom(JSON.stringify([ref.environmentId, ref.threadId])),
    threadShellAtom: (ref: ScopedThreadRef) =>
      state.threadShellAtom(JSON.stringify([ref.environmentId, ref.threadId])),
  } as never,
}));
vi.mock(import("../../state/entities"), async () => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom } = await import("effect/reactivity");
  const emptyRefs = Atom.make<ReadonlyArray<ScopedThreadRef>>([]);
  return {
    // oxlint-disable-next-line typescript/no-useless-default-assignment -- matches the optional hook argument
    useThreadRefs: (enabled = true) => useAtomValue(enabled ? state.threadRefsAtom : emptyRefs),
    readThreadShell: () => null,
    useProject: (ref) =>
      ref?.projectId === "essay-project" ? ({ title: "Essays" } as never) : null,
  };
});
vi.mock(import("../../connection/catalog"), async (importOriginal) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const catalogAtom = EffectAtom.make<TestCatalogState>({ isReady: true, entries: new Map() }).pipe(
    EffectAtom.keepAlive,
  );
  state.catalogAtom = catalogAtom;
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogAtom as never,
    },
  };
});
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const phasesAtom = EffectAtom.make<ReadonlyMap<EnvironmentId, TestConnectionPhase>>(
    new Map(),
  ).pipe(EffectAtom.keepAlive);
  state.phasesAtom = phasesAtom;
  const connectionPhaseAtom = EffectAtom.family((environmentId: EnvironmentId) =>
    EffectAtom.make((get) => {
      const catalog = get(state.catalogAtom!);
      if (!catalog.entries.has(environmentId)) return undefined;
      return get(phasesAtom).get(environmentId);
    }),
  );
  const serverConfigsAtom = EffectAtom.make(
    new Map([
      [EnvironmentId.make("environment"), { environment: { capabilities: { peerLinks: true } } }],
    ]),
  );
  return {
    ...actual,
    useEnvironmentPresentation: () =>
      ({
        isReady: true,
        presentation: {
          connection: { phase: "connected" },
          serverConfig: { environment: { capabilities: { universalThreadReferences: true } } },
        },
      }) as never,
    environmentPresentations: {
      ...actual.environmentPresentations,
      connectionPhaseAtom: connectionPhaseAtom as never,
      serverConfigsAtom: serverConfigsAtom as never,
    },
  };
});
vi.mock(import("@t3tools/client-runtime/state/peerLinks"), async (importOriginal) => {
  const { AsyncResult: EffectAsyncResult, Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const linkedLinksAtom = EffectAtom.make<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
  >(EffectAsyncResult.success({ links: [] })).pipe(EffectAtom.keepAlive);
  state.linkedLinksAtom = linkedLinksAtom;
  return {
    ...actual,
    createPeerLinkEnvironmentAtoms: (() => ({
      list: () => linkedLinksAtom,
      names: () => linkedLinksAtom,
      refreshNamesLacking: () => undefined,
    })) as never,
  };
});
vi.mock(import("../../state/environments"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // The click rule reads the client setting, whose module asks for these.
    useEnvironments: (() => []) as never,
    usePrimaryEnvironment: (() => null) as never,
  };
});
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/queries"), () => ({
  useThreadSearch: () => ({
    matches: [],
    query: "",
    isPending: false,
    isSettled: false,
    failed: false,
    mentionCandidates: [],
    mentionResolvedEnvironments: [],
  }),
}));
vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => (
    <span role="img" aria-label="Essays project icon">
      P
    </span>
  ),
}));
vi.mock(import("../ThreadChipHoverCard"), () => ({ ThreadChipHoverCard: () => <span /> }));
vi.mock(import("../contextChipParts"), () => ({
  UnresolvedChip: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: { threadLinkMetadata: () => state.reply } as never,
}));

function setup() {
  const reply = Atom.make<
    AsyncResult.AsyncResult<Record<string, { title: string; projectId: ProjectId | null }>, string>
  >(AsyncResult.initial());
  const registry = AtomRegistry.make();
  state.reply = reply;
  registry.set(state.linkedLinksAtom!, AsyncResult.success({ links: [] }));
  registry.set(state.catalogAtom!, {
    isReady: true,
    entries: makeCatalogEntries([
      ["environment", "Here"],
      ["remote", "Remote"],
      ["saved-vm", "Saved VM"],
    ]),
  });
  registry.set(
    state.phasesAtom!,
    makePhases([
      ["environment", "connected"],
      ["remote", "connected"],
      ["saved-vm", "disconnected"],
    ]),
  );
  useRightPanelStore.setState({ byThreadKey: {} });
  const remote: Shell = {
    environmentId: EnvironmentId.make("remote"),
    id: ThreadId.make("older-thread"),
    title: "Remote thread",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("older-thread"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  const remoteRef = { environmentId: remote.environmentId, threadId: remote.id };
  registry.set(state.threadRefsAtom, [remoteRef]);
  registry.set(
    state.threadShellAtom(JSON.stringify([remoteRef.environmentId, remoteRef.threadId])),
    remote,
  );
  return { reply, registry };
}

async function renderThreadLink(ui: ReactNode) {
  const root = createRootRoute({ component: () => ui });
  const index = createRoute({ getParentRoute: () => root, path: "/" });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const thread = createRoute({
    getParentRoute: () => chat,
    path: "$environmentId/$threadId",
  });
  const linkedThread = createRoute({
    getParentRoute: () => chat,
    path: "linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
  });
  const router = createRouter({
    routeTree: root.addChildren([index, chat.addChildren([thread, linkedThread])]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    disableGlobalCatchBoundary: true,
  });
  await router.load();
  return Object.assign(
    await render(<RouterProvider router={router} />, {
      // The chip validates its destination against the matching thread route.
      router: false,
    }),
    { router },
  );
}

it.each([
  { legacy: false, encoded: false },
  { legacy: true, encoded: false },
  { legacy: true, encoded: true },
])(
  "resolves an unloaded thread with its icon and the correct destination, %j",
  async ({ legacy, encoded }) => {
    const { reply, registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const environmentId = EnvironmentId.make("environment");
    const linkTarget = parseThreadLinkHref(
      legacy
        ? `t3-thread://v1/${encoded ? "older%2Dthread" : "older-thread"}`
        : "t3-thread://v2/environment/older-thread",
    )!;
    const { threadId } = linkTarget;
    await using screen = await renderThreadLink(
      <RegistryContext value={registry}>
        <MarkdownThreadLink environmentId={environmentId} link={linkTarget} label={null} />
      </RegistryContext>,
    );
    await expect
      .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
      .toBeVisible();
    await act(() => registry.set(reply, AsyncResult.failure(Cause.fail("offline"))));
    await expect
      .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
      .toBeVisible();
    await act(() =>
      registry.set(
        reply,
        AsyncResult.success({
          [threadId]: { title: "Older essay", projectId: ProjectId.make("essay-project") },
          ...(encoded
            ? {
                "older-thread": {
                  title: "Decoded essay",
                  projectId: ProjectId.make("essay-project"),
                },
              }
            : {}),
        }),
      ),
    );
    const link = screen.getByRole("link", { name: "Thread, Older essay" });
    await expect.element(link).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "Essays project icon" })).toBeVisible();
    await link.click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(
        `/environment/${encodeURIComponent(threadId)}`,
      ),
    );
    if (encoded) {
      await act(() =>
        registry.set(
          reply,
          AsyncResult.success({
            "older-thread": { title: "Decoded essay", projectId: ProjectId.make("essay-project") },
          }),
        ),
      );
      const decoded = screen.getByRole("link", { name: "Thread, Decoded essay" });
      await expect.element(decoded).toBeVisible();
      await decoded.click();
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe("/environment/older-thread"),
      );
    }
    await act(() => registry.set(reply, AsyncResult.success({})));
    if (legacy) {
      const remote = screen.getByRole("link", { name: "Thread, Remote thread" });
      await expect.element(remote).toBeVisible();
      await remote.click();
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe("/remote/older-thread"),
      );
    } else {
      await expect
        .element(screen.getByText("Thread no longer available", { exact: true }))
        .toBeVisible();
    }
  },
);

it.for([{ name: "a machine only this environment links to", linkedId: "linked-vm" }])(
  "opens a thread on $name as a read through the link",
  async ({ linkedId }) => {
    const { registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(
      state.linkedLinksAtom!,
      AsyncResult.success({
        links: [{ environmentId: EnvironmentId.make(linkedId), label: "fs-17" }],
      }),
    );
    const environmentId = EnvironmentId.make("environment");
    const link = { environmentId: EnvironmentId.make(linkedId), threadId: ThreadId.make("there") };
    await using screen = await renderThreadLink(
      <RegistryContext value={registry}>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </RegistryContext>,
    );
    const chip = screen.getByRole("button", { name: "Thread, Thread on fs-17" });
    await chip.click();
    const surface = linkedThreadSurface({
      viaEnvironmentId: environmentId,
      ...link,
      label: "fs-17",
      title: null,
    });
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: surface.id,
      surfaces: [surface],
    });
    await chip.click();
    expect(panel().surfaces).toHaveLength(1);
    expect(screen.router?.state.location.pathname).toBe("/");
    // The modifier reads it on the main screen instead, through the same environment.
    await chip.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/linked/environment/${linkedId}/there`),
    );
    expect(panel().surfaces).toHaveLength(1);
  },
);

it("skips re-renders on unrelated environment changes while tracking its target environment", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(
    state.linkedLinksAtom!,
    AsyncResult.success({
      links: [{ environmentId: EnvironmentId.make("saved-vm"), label: "Saved VM (remote)" }],
    }),
  );
  const cached: Shell = {
    environmentId: EnvironmentId.make("saved-vm"),
    id: ThreadId.make("there"),
    title: "Saved thread",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("there"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  registry.set(state.threadShellAtom(JSON.stringify([cached.environmentId, cached.id])), cached);
  let renders = 0;
  const environmentId = EnvironmentId.make("environment");
  const link = {
    environmentId: EnvironmentId.make("saved-vm"),
    threadId: ThreadId.make("there"),
  };
  await using screen = await renderThreadLink(
    <RegistryContext value={registry}>
      <Profiler
        id="markdown-thread-link"
        onRender={() => {
          renders += 1;
        }}
      >
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </Profiler>
    </RegistryContext>,
  );

  // Saved but disconnected, with a peer link: starts as a read-only linked button.
  await expect.element(screen.getByRole("button", { name: "Thread, Saved thread" })).toBeVisible();
  renders = 0;

  // An unrelated environment is added, then connects.
  await act(() => {
    registry.set(state.catalogAtom!, {
      isReady: true,
      entries: makeCatalogEntries([
        ["environment", "Here"],
        ["remote", "Remote"],
        ["saved-vm", "Saved VM"],
        ["other-env", "Other"],
      ]),
    });
  });
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "disconnected"],
        ["other-env", "connected"],
      ]),
    );
  });
  // Target environment transitions between two non-connected phases: still disconnected.
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "reconnecting"],
      ]),
    );
  });
  expect(renders).toBe(0);

  // Target environment connects: switches from linked read button to direct thread link.
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "connected"],
      ]),
    );
  });
  await expect.element(screen.getByRole("link", { name: "Thread, Saved thread" })).toBeVisible();
  expect(renders).toBeGreaterThan(0);
});

it("becomes unreachable when its target environment is removed", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const link = {
    environmentId: EnvironmentId.make("saved-vm"),
    threadId: ThreadId.make("there"),
  };
  await using screen = await renderThreadLink(
    <RegistryContext value={registry}>
      <MarkdownThreadLink environmentId={environmentId} threadRef={HERE} link={link} label={null} />
    </RegistryContext>,
  );

  // Saved in catalog (no peer links, metadata lookup still pending): stays a thread link.
  await expect.element(screen.getByRole("link", { name: "Thread, Thread" })).toBeVisible();

  // Removed from catalog: becomes unreachable and renders the unresolved chip.
  await act(() => {
    registry.set(state.catalogAtom!, {
      isReady: true,
      entries: makeCatalogEntries([
        ["environment", "Here"],
        ["remote", "Remote"],
      ]),
    });
  });
  await expect
    .element(screen.getByRole("link", { name: "Thread, Thread" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByText("Thread on another machine", { exact: true }))
    .toBeVisible();
});

it("opens a linked machine's thread directly once this client is connected to it", async () => {
  const { registry, reply } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(
    state.linkedLinksAtom!,
    AsyncResult.success({
      links: [{ environmentId: EnvironmentId.make("saved-vm"), label: "fs-17" }],
    }),
  );
  registry.set(
    state.phasesAtom!,
    makePhases([
      ["environment", "connected"],
      ["remote", "connected"],
      ["saved-vm", "connected"],
    ]),
  );
  registry.set(reply, AsyncResult.success({ there: { title: "Fix the build", projectId: null } }));
  await using screen = await renderThreadLink(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={EnvironmentId.make("environment")}
        threadRef={HERE}
        link={parseThreadLinkHref("t3-thread://v2/saved-vm/there")!}
        label={null}
      />
    </RegistryContext>,
  );
  await expect.element(screen.getByText("Fix the build")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  await screen.getByRole("link", { name: "Thread, Fix the build" }).click();
  await vi.waitFor(() => expect(screen.router.state.location.pathname).toBe("/saved-vm/there"));
});
