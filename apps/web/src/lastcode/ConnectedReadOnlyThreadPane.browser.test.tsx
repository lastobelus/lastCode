import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
} from "@t3tools/contracts/orchestrationV2";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator, type LocatorSelectors } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { environmentThreadStateAtom } from "~/state/threads";
import {
  assistantItem,
  answerRpc,
  cacheThreadFixture,
  dispatchedCommands,
  emitThreadEvent,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// A thread whose first work item hides a second one behind a deferred-work cursor.
function deferredWorkThread() {
  const history = threadWithHistory("ordinary-pane-target", 1);
  const run = history.runs[0]!;
  const template = assistantItem(run, { id: "work-template", ordinal: 1, text: "" });
  const work = {
    ...template,
    id: TurnItemId.make("pane-work-1"),
    type: "command_execution" as const,
    input: "echo first work item",
  };
  const restoredWork = {
    ...work,
    id: TurnItemId.make("pane-work-2"),
    ordinal: 2,
    input: "echo restored work item",
  };
  const cursor = "deferred-work-cursor";
  const target = {
    ...history,
    items: [
      history.items[0]!,
      { ...work, deferredWork: { cursor, itemCount: 2, lastOrdinal: restoredWork.ordinal } },
      { ...history.items[1]!, ordinal: 3 },
    ],
  };
  return { target, run, work, restoredWork, cursor };
}

// Answers the deferred-work history read with `restoredWork` and reports the requested URL.
function stubWorkHistory(target: { readonly id: string }, restoredWork: { readonly id: string }) {
  const request = Promise.withResolvers<URL>();
  const fetchWithFixture = globalThis.fetch;
  const stub = stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!url.pathname.endsWith("/history")) return fetchWithFixture(input, init);
    request.resolve(url);
    return Promise.resolve(
      Response.json({
        snapshotSequence: 0,
        items: [
          {
            position: 2,
            visibility: "local",
            sourceThreadId: target.id,
            sourceItemId: restoredWork.id,
            item: restoredWork,
          },
        ],
        nextCursor: null,
        hasMoreHistory: false,
      }),
    );
  });
  return { request: request.promise, [Symbol.dispose]: () => stub[Symbol.dispose]() };
}

// Resolves with the thread's loaded state once `matches` accepts it.
function waitForThreadState(
  threadId: Parameters<typeof environmentThreadStateAtom>[1],
  matches: (state: EnvironmentThreadState) => boolean,
) {
  const loaded = Promise.withResolvers<EnvironmentThreadState>();
  const unsubscribe = appAtomRegistry.subscribe(
    environmentThreadStateAtom(ENVIRONMENT_ID, threadId),
    (state) => {
      if (AsyncResult.isSuccess(state) && matches(state.value)) loaded.resolve(state.value);
    },
    { immediate: true },
  );
  return { loaded: loaded.promise, [Symbol.dispose]: unsubscribe };
}

type ThreadStateAtom = ReturnType<typeof environmentThreadStateAtom>;
type HostRef = ReturnType<typeof scopeThreadRef>;

const UNAVAILABLE_MESSAGE = "This thread is no longer available.";

function activeSurface(hostRef: HostRef) {
  return selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, hostRef);
}

async function chooseFromContextMenu(target: Locator, item: string) {
  await userEvent.click(target, { button: "right" });
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

// Waits for the message first so the pane check runs against the unavailable state.
async function expectUnavailable(screen: LocatorSelectors, pane: Locator) {
  await expect.element(screen.getByText(UNAVAILABLE_MESSAGE)).toBeVisible();
  await expect.element(pane).not.toBeInTheDocument();
}

// Serves the auth session without the orchestration read scope.
function revokeReadScope() {
  const fetchEnvironment = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const response = await fetchEnvironment(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname !== "/api/auth/session") return response;
    return Response.json({
      ...(await response.json()),
      scopes: AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationReadScope),
    });
  });
}

function loadedProjection(threadState: ThreadStateAtom) {
  const detail = appAtomRegistry.get(threadState);
  if (!AsyncResult.isSuccess(detail) || Option.isNone(detail.value.data)) {
    throw new Error("Thread detail did not load");
  }
  return detail.value.data.value;
}

type PaneView = { readonly screen: LocatorSelectors; readonly pane: Locator };

// Unfolds the deferred work and waits for the page it fetches to reach the thread state.
async function expectDeferredWorkLoads(
  pane: Locator,
  { target, work, restoredWork, cursor }: ReturnType<typeof deferredWorkThread>,
  workRequest: Promise<URL>,
) {
  using restoredPage = waitForThreadState(target.id, (state) =>
    Option.exists(state.data, (projection) =>
      projection.visibleTurnItems.some((row) => row.sourceItemId === restoredWork.id),
    ),
  );
  const fold = pane.getByRole("button", { name: /^Worked for/ });
  await fold.click();
  await expect.element(fold).toHaveAttribute("aria-expanded", "true");
  const historyUrl = await workRequest;
  expect(historyUrl.pathname).toBe(`/api/orchestration/threads/${target.id}/history`);
  expect(Object.fromEntries(historyUrl.searchParams)).toMatchObject({
    cursor,
    view: "work",
    throughEntryId: work.id,
  });
  await restoredPage.loaded;
  await expect.element(fold).toHaveAttribute("aria-busy", "false");
}

// Refreshes `atom` while `deny` is in place, expects the pane to hide, then refreshes it again.
async function expectHiddenWhileDenied(
  { screen, pane }: PaneView,
  atom: Parameters<typeof appAtomRegistry.refresh>[0],
  deny: () => Disposable,
) {
  {
    using _deny = deny();
    await act(() => appAtomRegistry.refresh(atom));
    await expectUnavailable(screen, pane);
  }
  await act(() => appAtomRegistry.refresh(atom));
}

// Opens a disk-cached thread whose subscription stays pending, then denies it.
async function expectDiskCacheWaitsForAuthorization(
  { screen, pane }: PaneView,
  hostRef: HostRef,
  cachedId: Parameters<typeof environmentThreadStateAtom>[1],
  denial: EnvironmentAuthorizationError,
) {
  const reply = Deferred.makeUnsafe<never, EnvironmentAuthorizationError>();
  using _denyDiskCache = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeThread, () =>
    Stream.fromEffect(Deferred.await(reply)),
  );
  using readFromDisk = waitForThreadState(cachedId, (state) => Option.isSome(state.data));
  await act(() => useRightPanelStore.getState().openThread(hostRef, cachedId));
  expect((await readFromDisk.loaded).authorization).toBeUndefined();
  expect(activeSurface(hostRef)).toMatchObject({ kind: "thread", threadId: cachedId });
  await expect.element(pane).not.toBeInTheDocument();
  await expect.element(screen.getByText(UNAVAILABLE_MESSAGE)).not.toBeInTheDocument();
  await act(() => Deferred.doneUnsafe(reply, Effect.fail(denial)));
  await expectUnavailable(screen, pane);
}

it("opens an unrelated thread from the LastCode sidebar and follows it without a composer", async () => {
  await page.viewport(1480, 900);
  const main = threadWithHistory("main-pane-host", 1);
  const deferredWork = deferredWorkThread();
  const { target, run, restoredWork } = deferredWork;
  // Keep this out of the sidebar's detail prewarmer so its first read starts from disk.
  const cached = {
    ...threadWithHistory("disk-cached-pane-target", 1),
    olderSettled: true as const,
  };
  const restored = {
    ...threadWithHistory("restored-ordinary-pane", 1),
    olderSettled: true as const,
  };
  const hostRef = scopeThreadRef(ENVIRONMENT_ID, main.id);
  const mainUrl = `/${ENVIRONMENT_ID}/${main.id}`;
  using _environment = installFakeEnvironment([main, target, restored, cached]);
  using workHistory = stubWorkHistory(target, restoredWork);
  using _familyRead = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, () =>
    Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "Family lookup failed" })),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    lastcodeSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [mainUrl] }));
  useRightPanelStore.getState().openThread(hostRef, restored.id);
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const pane = screen.getByTestId("connected-read-only-thread-pane");
  await expect.element(pane.getByText(`Answer 0 for ${restored.id}.`)).toBeVisible();
  const restoredTab = screen.getByRole("button", { name: restored.title, exact: true });
  await expect.element(restoredTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(pane.getByRole("textbox")).not.toBeInTheDocument();

  const row = screen.getByTestId(`thread-row-${target.id}`);
  await chooseFromContextMenu(row, "Open in side panel");

  await expect.element(pane.getByText(`Answer 0 for ${target.id}.`, { exact: true })).toBeVisible();
  await expect.element(row).toHaveAttribute("data-in-side-panel", "true");
  await expect.element(pane.getByRole("textbox")).not.toBeInTheDocument();
  const mainEditor = screen.getByRole("textbox", { name: `Message ${main.title}`, exact: true });
  await expect.element(mainEditor).toBeVisible();
  expect(router.state.location.pathname).toBe(mainUrl);

  await expectDeferredWorkLoads(pane, deferredWork, workHistory.request);

  const update = assistantItem(run, {
    id: `${target.id}-assistant-0`,
    ordinal: 3,
    text: "A live update",
    streaming: true,
  });
  await act(() => emitThreadEvent(target.id, { type: "turn-item.updated", payload: update }));
  await expect.element(pane.getByText("A live update", { exact: true })).toBeVisible();

  const toggle = screen.getByRole("button", { name: "Toggle right panel", exact: true });
  await toggle.click();
  await expect.element(row).not.toHaveAttribute("data-in-side-panel");
  await toggle.click();
  await expect.element(row).toHaveAttribute("data-in-side-panel", "true");

  await pane.getByRole("link", { name: target.title, exact: true }).click();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${target.title}`, exact: true }))
    .toBeVisible();
  expect(activeSurface(hostRef)).toMatchObject({ kind: "thread", threadId: target.id });

  const fullChatUpdate = assistantItem(run, {
    id: update.id,
    ordinal: update.ordinal,
    text: "Updated in the full chat",
  });
  await act(() =>
    emitThreadEvent(target.id, { type: "turn-item.updated", payload: fullChatUpdate }),
  );
  await expect.element(screen.getByText(fullChatUpdate.text, { exact: true })).toBeVisible();
  await act(() => router.history.back());
  await expect.element(mainEditor).toBeVisible();
  await expect.element(pane.getByText(fullChatUpdate.text, { exact: true })).toBeVisible();
  await expect.element(row).toHaveAttribute("data-in-side-panel", "true");
  expect(router.state.location.pathname).toBe(mainUrl);

  await restoredTab.click();
  await expect.element(pane.getByText(`Answer 0 for ${restored.id}.`)).toBeVisible();
  await expect.element(row).not.toHaveAttribute("data-in-side-panel");

  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const threadState = environmentThreadStateAtom(ENVIRONMENT_ID, restored.id);
  const subscriptionDenied = new EnvironmentAuthorizationError({
    requiredScope: AuthOrchestrationReadScope,
    message: "Thread subscription denied",
  });
  const view = { screen, pane };
  await expectHiddenWhileDenied(view, threadState, () =>
    answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeThread, () => Stream.fail(subscriptionDenied)),
  );
  await expect.element(pane.getByText(`Answer 0 for ${restored.id}.`)).toBeVisible();

  await expectHiddenWhileDenied(view, session, revokeReadScope);
  await expect.element(pane.getByText(`Answer 0 for ${restored.id}.`)).toBeVisible();

  const projection = loadedProjection(threadState);
  await act(() =>
    emitThreadEvent(restored.id, {
      type: "thread.deleted",
      payload: { ...projection.thread, deletedAt: DateTime.nowUnsafe() },
    }),
  );
  await expectUnavailable(screen, pane);

  await cacheThreadFixture(cached);
  await expectDiskCacheWaitsForAuthorization(view, hostRef, cached.id, subscriptionDenied);

  const targetTab = screen.getByRole("button", { name: target.title, exact: true });
  await targetTab.click();
  await expect.element(row).toHaveAttribute("data-in-side-panel", "true");
  await screen.getByRole("button", { name: `Close ${target.title}`, exact: true }).click();
  await expect.element(row).not.toHaveAttribute("data-in-side-panel");
  expect(activeSurface(hostRef)).not.toMatchObject({ kind: "thread", threadId: target.id });
  expect(dispatchedCommands().some((command) => command.type === "thread.delete")).toBe(false);

  await chooseFromContextMenu(row, "Open in side panel");
  await chooseFromContextMenu(targetTab, "Open in main view");
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${target.title}`, exact: true }))
    .toBeVisible();
  await expect.element(row).not.toHaveAttribute("data-in-side-panel");
});
