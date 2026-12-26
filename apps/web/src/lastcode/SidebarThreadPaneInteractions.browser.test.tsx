import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadStateAtom } from "~/state/threads";
import {
  answerRpc,
  emitThreadShellUpdate,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

const indicatorRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock("./SidebarThreadPaneIndicator", async (importOriginal) => {
  const [actual, { memo, use }] = await Promise.all([
    importOriginal<typeof import("./SidebarThreadPaneIndicator")>(),
    import("react"),
  ]);
  return {
    ...actual,
    SidebarThreadPaneIndicator: memo(function ProbeSidebarThreadPaneIndicator() {
      use(actual.SidebarThreadPaneHostContext);
      indicatorRenders.count += 1;
      return <actual.SidebarThreadPaneIndicator />;
    }),
  };
});

it("keeps the indicator stable, previews and downloads attachments, and hides tagged panes", async () => {
  await page.viewport(1480, 900);
  const main = threadWithHistory("attachment-pane-host", 1);
  const otherProject = { id: ProjectId.make("unrelated-pane-project"), title: "Other project" };
  const unrelated = { ...threadWithHistory("unrelated-pane-row", 1), projectId: otherProject.id };
  const history = threadWithHistory("attachment-pane-target", 1);
  const attachment = {
    type: "file",
    id: "fixture-panel-attachment",
    name: "notes.md",
    mimeType: "text/markdown",
    sizeBytes: 28,
  } as const;
  const target = {
    ...history,
    items: history.items.map((item) =>
      item.type === "user_message" ? { ...item, text: "", attachments: [attachment] } : item,
    ),
  };
  const hostRef = scopeThreadRef(ENVIRONMENT_ID, main.id);
  const mainUrl = `/${ENVIRONMENT_ID}/${main.id}`;
  const unlisted = { ...threadWithHistory("unlisted-pane-target", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([main, target, unrelated, unlisted], {
    extraProjects: [otherProject],
    settings: { hideTaggedThreads: true, hiddenThreadTags: ["hidden"] },
  });
  using _assetUrls = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
  );
  const fixtureContents = "This is the attached preview.";
  const fetchEnvironment = globalThis.fetch;
  using _asset = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    return url.pathname === "/api/assets/fake"
      ? Promise.resolve(new Response(fixtureContents))
      : fetchEnvironment(input, init);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    lastcodeSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [mainUrl] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const row = screen.getByTestId(`thread-row-${target.id}`);
  await userEvent.click(row, { button: "right" });
  await page.getByRole("menuitem", { name: "Open in side panel", exact: true }).click();
  await expect.element(row).toHaveAttribute("data-in-side-panel", "true");
  const pane = screen.getByTestId("connected-read-only-thread-pane");
  const preview = pane.getByRole("button", { name: "Preview notes.md", exact: true });
  await expect.element(preview).toBeVisible();

  const renders = indicatorRenders.count;
  expect(renders).toBeGreaterThan(0);
  const updated = { ...unrelated, title: "Updated unrelated thread" };
  await act(() => emitThreadShellUpdate(updated));
  await expect.element(screen.getByText(updated.title, { exact: true })).toBeVisible();
  expect(indicatorRenders.count).toBe(renders);

  const downloaded = Promise.withResolvers<{ readonly name: string; readonly url: string }>();
  using anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloaded.resolve({ name: this.download, url: this.href });
  });
  await preview.click();
  await expect.element(pane.getByText(fixtureContents, { exact: true })).toBeVisible();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, hostRef),
  ).toMatchObject({
    kind: "thread",
    threadId: target.id,
  });
  expect(anchorClick).not.toHaveBeenCalled();
  await expect.element(row).toHaveAttribute("data-in-side-panel", "true");
  const targetTab = screen.getByRole("button", { name: target.title, exact: true });
  await pane.getByRole("button", { name: "Close", exact: true }).click();
  await pane.getByRole("button", { name: "Download notes.md", exact: true }).click();
  expect(await downloaded.promise).toEqual({
    name: attachment.name,
    url: `${location.origin}/api/assets/fake`,
  });

  await preview.click();
  await expect.element(pane.getByText(fixtureContents, { exact: true })).toBeVisible();
  await act(() => emitThreadShellUpdate({ ...target, tags: ["hidden"] }));
  await expect.element(screen.getByText("This thread is no longer available.")).toBeVisible();
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(pane).not.toBeInTheDocument();
  await expect.element(targetTab).not.toBeInTheDocument();
  await expect.element(screen.getByText(fixtureContents, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText(attachment.name, { exact: true })).not.toBeInTheDocument();

  using _familyRead = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, () => Effect.never);
  const authorized = Promise.withResolvers<void>();
  using _threadRead = {
    [Symbol.dispose]: appAtomRegistry.subscribe(
      environmentThreadStateAtom(ENVIRONMENT_ID, unlisted.id),
      (state) => {
        if (AsyncResult.isSuccess(state) && state.value.authorization === "allowed") {
          authorized.resolve();
        }
      },
      { immediate: true },
    ),
  };
  await act(() => useRightPanelStore.getState().openThread(hostRef, unlisted.id));
  await authorized.promise;
  await expect.element(screen.getByText("Loading the thread…", { exact: true })).toBeVisible();
  await expect.element(pane).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe(mainUrl);
});
