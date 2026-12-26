import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { useClosedViewStore } from "~/closedViewStore";
import { reopenClosedView } from "~/reopenClosedView";
import {
  migratePersistedRightPanelState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";

it("preserves scoped tab identity through restore and reopen when thread IDs repeat", async () => {
  const host = scopeThreadRef(EnvironmentId.make("host"), ThreadId.make("host-thread"));
  const sharedId = ThreadId.make("shared-thread");
  const first = scopeThreadRef(EnvironmentId.make("first"), sharedId);
  const second = scopeThreadRef(EnvironmentId.make("second"), sharedId);
  const panels = useRightPanelStore.getState();
  const panelState = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, host);
  using _reset = {
    [Symbol.dispose]: () => {
      useRightPanelStore.setState(useRightPanelStore.getInitialState());
      useClosedViewStore.setState(useClosedViewStore.getInitialState());
    },
  };

  panels.openThread(host, sharedId);
  panels.openConnectedThread(host, first);
  panels.openConnectedThread(host, second);
  panels.openConnectedThread(host, first);
  expect(panelState().surfaces).toMatchObject([
    { kind: "thread", threadId: sharedId },
    { kind: "connected-thread", target: first },
    { kind: "connected-thread", target: second },
  ]);
  const firstTab = panelState().surfaces[1]!;
  expect(panelState().activeSurfaceId).toBe(firstTab.id);

  const savedPanel = JSON.parse(
    JSON.stringify({ byThreadKey: useRightPanelStore.getState().byThreadKey }),
  );
  useRightPanelStore.setState(migratePersistedRightPanelState(savedPanel));
  expect(panelState().surfaces[1]).toEqual(firstTab);
  expect(panelState().activeSurfaceId).toBe(firstTab.id);

  panels.closeSurface(host, firstTab.id);
  const { name, storage } = useClosedViewStore.persist.getOptions();
  const savedHistory = await storage!.getItem(name!);
  await storage!.setItem(name!, { ...savedHistory!, version: 0 });
  await useClosedViewStore.persist.rehydrate();
  const closed = useClosedViewStore.getState().entries[0]!;
  expect(closed).toMatchObject({ threadRef: host, surface: firstTab });
  expect(
    await reopenClosedView(closed, {
      workspaceAvailable: false,
      openPreview: async () => {
        throw new Error("Reopening a thread must not start a preview session");
      },
    }),
  ).toBe(true);
  expect(panelState().surfaces.at(-1)).toEqual(firstTab);
  expect(panelState().activeSurfaceId).toBe(firstTab.id);
  expect(Object.keys(useRightPanelStore.getState().byThreadKey)).toEqual([scopedThreadKey(host)]);
});
