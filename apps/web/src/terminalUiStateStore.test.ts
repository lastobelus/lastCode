import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "./terminalUiStateStore";
import { DEFAULT_THREAD_TERMINAL_ID } from "./types";
import type { ProjectScript } from "@t3tools/contracts/project";
import {
  EMPTY_TERMINAL_SESSION_STATE,
  type KnownTerminalSession,
} from "@t3tools/client-runtime/state/terminal";
import { selectProjectScriptTerminal } from "./projectScripts";

const THREAD_ID = ThreadId.make("thread-1");
const THREAD_REF = scopeThreadRef(EnvironmentId.make("environment-a"), THREAD_ID);
const OTHER_THREAD_REF = scopeThreadRef(EnvironmentId.make("environment-b"), THREAD_ID);
const layout = () =>
  selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    THREAD_REF,
  );

const ORDINARY_ACTION = {
  id: "check",
  name: "Check",
  command: "echo ready",
  icon: "test",
  runOnWorktreeCreate: false,
} satisfies ProjectScript;

function selectOrdinaryActionTerminal(
  threadRef = THREAD_REF,
  sessions: ReadonlyArray<KnownTerminalSession> = [],
) {
  const store = useTerminalUiStateStore.getState();
  const ui = selectThreadTerminalUiState(store.terminalUiStateByThreadKey, threadRef);
  return selectProjectScriptTerminal({
    script: ORDINARY_ACTION,
    baseTerminalId: ui.activeTerminalId,
    existingTerminalIds: ui.terminalIds,
    pendingTerminalLinkProfiles:
      store.pendingTerminalLinkProfilesByThreadKey[scopedThreadKey(threadRef)],
    baseTerminalLinkProfileName: sessions.find(
      (session) => session.target.terminalId === ui.activeTerminalId,
    )?.state.terminalLinkProfileName,
    isBaseTerminalBusy: false,
    preferNewTerminal: false,
    canReuseTerminal: true,
    canReadTerminal: true,
    allocateTerminalId: () => "ordinary-terminal",
  });
}

function knownSession(threadRef = THREAD_REF, terminalId = "named-terminal", profileName?: string) {
  return {
    target: { ...threadRef, terminalId },
    state: {
      ...EMPTY_TERMINAL_SESSION_STATE,
      ...(profileName === undefined ? {} : { terminalLinkProfileName: profileName }),
    },
  };
}

describe("terminalUiStateStore actions", () => {
  beforeEach(() => {
    useTerminalUiStateStore.persist.clearStorage();
    useTerminalUiStateStore.setState({
      terminalUiStateByThreadKey: {},
      serverObservationsByThreadKey: {},
      suppressedTerminalIdsByThreadKey: {},
      pendingTerminalLinkProfilesByThreadKey: {},
    });
  });

  it("resets to default and clears persisted entry when closing the last terminal", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "terminal-only");
    store.closeTerminal(THREAD_REF, "terminal-only");

    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[scopedThreadKey(THREAD_REF)],
    ).toBeUndefined();
    expect(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds,
    ).toEqual([]);
  });

  it("keeps a valid active terminal after closing an active split terminal", () => {
    const store = useTerminalUiStateStore.getState();
    store.splitTerminal(THREAD_REF, "terminal-2");
    store.splitTerminal(THREAD_REF, "terminal-3");
    store.closeTerminal(THREAD_REF, "terminal-3");

    const terminalUiState = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      THREAD_REF,
    );
    expect(terminalUiState.activeTerminalId).toBe("terminal-2");
    expect(terminalUiState.terminalIds).toEqual(["terminal-2"]);
    expect(terminalUiState.terminalGroups).toEqual([
      { id: "group-terminal-2", terminalIds: ["terminal-2"] },
    ]);
  });

  it("keeps an immediate ordinary Action out of a named Action before metadata arrives", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "idle-terminal");
    const named = selectProjectScriptTerminal({
      script: { ...ORDINARY_ACTION, terminalLinkProfileName: "Work account" },
      baseTerminalId: "idle-terminal",
      existingTerminalIds: ["idle-terminal"],
      isBaseTerminalBusy: false,
      preferNewTerminal: false,
      canReuseTerminal: true,
      canReadTerminal: true,
      allocateTerminalId: () => "unused",
    });
    store.newTerminal(THREAD_REF, named.terminalId, named.terminalLinkProfileName);

    // No server metadata or running-process update has been delivered.
    const ordinary = selectOrdinaryActionTerminal();
    expect(ordinary).toEqual({ createNewTerminal: true, terminalId: "ordinary-terminal" });
    expect(ordinary.terminalId).not.toBe(named.terminalId);
  });

  it("hands profile protection to matching metadata without removing the live terminal", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "named-terminal", "Work account");
    store.confirmPendingTerminalLinkProfiles(THREAD_REF, []);
    store.confirmPendingTerminalLinkProfiles(THREAD_REF, [knownSession()]);
    store.confirmPendingTerminalLinkProfiles(THREAD_REF, [
      knownSession(THREAD_REF, "named-terminal", "Other account"),
    ]);
    expect(selectOrdinaryActionTerminal().createNewTerminal).toBe(true);

    const sessions = [knownSession(THREAD_REF, "named-terminal", "Work account")];
    const before = useTerminalUiStateStore.getState().terminalUiStateByThreadKey;
    store.confirmPendingTerminalLinkProfiles(THREAD_REF, sessions);
    expect(useTerminalUiStateStore.getState().pendingTerminalLinkProfilesByThreadKey).toEqual({});
    expect(useTerminalUiStateStore.getState().terminalUiStateByThreadKey).toBe(before);
    expect(selectOrdinaryActionTerminal(THREAD_REF, sessions).createNewTerminal).toBe(true);
  });

  it("releases a failed allocation without clearing another pending Action or terminal UI", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "live-terminal", "Work account");
    store.newTerminal(THREAD_REF, "failed-terminal", "Other account");
    const before = useTerminalUiStateStore.getState().terminalUiStateByThreadKey;
    store.releasePendingTerminalLinkProfile(THREAD_REF, "failed-terminal");
    expect(useTerminalUiStateStore.getState().terminalUiStateByThreadKey).toBe(before);
    expect(useTerminalUiStateStore.getState().pendingTerminalLinkProfilesByThreadKey).toEqual({
      [scopedThreadKey(THREAD_REF)]: { "live-terminal": "Work account" },
    });
    expect(selectOrdinaryActionTerminal()).toEqual({
      createNewTerminal: false,
      terminalId: "failed-terminal",
    });
    store.setActiveTerminal(THREAD_REF, "live-terminal");
    expect(selectOrdinaryActionTerminal().createNewTerminal).toBe(true);
  });

  it("keeps pending intent and confirmation isolated by thread and environment", () => {
    const store = useTerminalUiStateStore.getState();
    const otherThread = scopeThreadRef(THREAD_REF.environmentId, ThreadId.make("thread-2"));
    store.newTerminal(THREAD_REF, "named-terminal", "Work account");
    store.newTerminal(OTHER_THREAD_REF, "named-terminal");
    store.newTerminal(otherThread, "named-terminal");
    store.confirmPendingTerminalLinkProfiles(THREAD_REF, [
      knownSession(OTHER_THREAD_REF, "named-terminal", "Work account"),
      knownSession(otherThread, "named-terminal", "Work account"),
    ]);
    expect(selectOrdinaryActionTerminal().createNewTerminal).toBe(true);
    expect(selectOrdinaryActionTerminal(OTHER_THREAD_REF).createNewTerminal).toBe(false);
    expect(selectOrdinaryActionTerminal(otherThread).createNewTerminal).toBe(false);
    store.releasePendingTerminalLinkProfile(OTHER_THREAD_REF, "named-terminal");
    expect(selectOrdinaryActionTerminal().createNewTerminal).toBe(true);
  });

  it("keeps unconfirmed allocations through partial metadata reconciliation", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "named-terminal", "Work account");
    store.reconcileTerminalIds(THREAD_REF, ["named-terminal"]);
    store.reconcileTerminalIds(THREAD_REF, ["other-terminal"]);
    const ui = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      THREAD_REF,
    );
    expect(ui.terminalIds).toEqual(["named-terminal", "other-terminal"]);
    expect(selectOrdinaryActionTerminal().createNewTerminal).toBe(true);
  });

  it("still reuses an idle ordinary terminal with no pending profile", () => {
    useTerminalUiStateStore.getState().newTerminal(THREAD_REF, "idle-terminal");
    expect(selectOrdinaryActionTerminal()).toEqual({
      createNewTerminal: false,
      terminalId: "idle-terminal",
    });
  });

  it.each(["close", "clear", "remove", "orphan"])(
    "drops pending intent on explicit %s cleanup",
    (cleanup) => {
      const store = useTerminalUiStateStore.getState();
      store.newTerminal(THREAD_REF, "named-terminal", "Work account");
      store.newTerminal(OTHER_THREAD_REF, "other-terminal", "Other account");
      if (cleanup === "close") store.closeTerminal(THREAD_REF, "named-terminal");
      if (cleanup === "clear") store.clearTerminalUiState(THREAD_REF);
      if (cleanup === "remove") store.removeTerminalUiState(THREAD_REF);
      if (cleanup === "orphan")
        store.removeOrphanedTerminalUiStates(new Set([scopedThreadKey(OTHER_THREAD_REF)]));
      expect(useTerminalUiStateStore.getState().pendingTerminalLinkProfilesByThreadKey).toEqual({
        [scopedThreadKey(OTHER_THREAD_REF)]: { "other-terminal": "Other account" },
      });
    },
  );

  it("does not import a closed panel terminal from stale metadata", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "term-2");
    store.closeTerminal(THREAD_REF, "term-1");

    store.reconcileTerminalIds(THREAD_REF, ["term-1", "term-2"]);

    expect(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds,
    ).toEqual(["term-2"]);

    store.newTerminal(THREAD_REF, "term-1");
    expect(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds,
    ).toEqual(["term-2", "term-1"]);
  });

  it("drops terminals the server stops reporting but keeps ones it has not reported yet", () => {
    const store = useTerminalUiStateStore.getState();
    store.setTerminalOpen(THREAD_REF, true);
    store.newTerminal(THREAD_REF, "term-2");
    store.newTerminal(THREAD_REF, "term-3");
    const terminalIds = () =>
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds;

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID, "term-2"]);
    expect(terminalIds()).toEqual([DEFAULT_THREAD_TERMINAL_ID, "term-2", "term-3"]);

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID]);
    expect(terminalIds()).toEqual([DEFAULT_THREAD_TERMINAL_ID, "term-3"]);
  });

  it("preserves a vertical split while the terminals reattach to a restarted server", () => {
    const store = useTerminalUiStateStore.getState();
    const firstSnapshot = "manager-1";
    const restartSnapshot = "manager-2";
    store.setTerminalOpen(THREAD_REF, true);
    store.splitTerminalVertical(THREAD_REF, "split");
    const beforeRestart = layout();

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID, "split"], firstSnapshot);
    store.reconcileTerminalIds(THREAD_REF, [], restartSnapshot);
    expect(layout()).toEqual(beforeRestart);

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], restartSnapshot);
    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID, "split"], restartSnapshot);
    expect(layout()).toEqual(beforeRestart);

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], restartSnapshot);
    expect(layout().terminalIds).toEqual([DEFAULT_THREAD_TERMINAL_ID]);
  });

  it.each([["unmounts right after the close", false]])(
    "keeps a reopened terminal when the drawer %s",
    (_case, staleReconcile) => {
      const store = useTerminalUiStateStore.getState();
      store.setTerminalOpen(THREAD_REF, true);
      store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "manager-1");
      store.closeTerminal(THREAD_REF, DEFAULT_THREAD_TERMINAL_ID);
      if (staleReconcile) {
        store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "manager-1");
      }
      // The drawer is gone now, so nothing reconciles the server dropping the terminal.
      store.ensureTerminal(THREAD_REF, DEFAULT_THREAD_TERMINAL_ID, { open: true });
      store.reconcileTerminalIds(THREAD_REF, [], "manager-1");

      expect(layout().terminalOpen).toBe(true);
      expect(layout().terminalIds).toEqual([DEFAULT_THREAD_TERMINAL_ID]);
    },
  );

  it("keeps the terminal drawers another browser tab saved or removed after this tab loaded", async () => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    const openTab = async () => {
      vi.resetModules();
      return (await import("./terminalUiStateStore")).useTerminalUiStateStore;
    };
    const refB = scopeThreadRef(EnvironmentId.make("environment-a"), ThreadId.make("thread-2"));
    const saved = async (ref: typeof THREAD_REF) =>
      (await openTab()).getState().terminalUiStateByThreadKey[scopedThreadKey(ref)];
    try {
      const first = await openTab();
      const second = await openTab();
      first.getState().setTerminalOpen(THREAD_REF, true);
      first.getState().splitTerminal(THREAD_REF, "terminal-2");
      first.getState().setTerminalHeight(THREAD_REF, 420);
      second.getState().setTerminalOpen(refB, true);
      expect(await saved(THREAD_REF)).toMatchObject({
        terminalHeight: 420,
        terminalIds: [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"],
      });
      expect((await saved(refB))?.terminalOpen).toBe(true);

      // The second tab never held this thread's drawer.
      second.getState().removeTerminalUiState(THREAD_REF);
      expect(await saved(THREAD_REF)).toBeUndefined();
      expect((await saved(refB))?.terminalOpen).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it.each(["the closing tab", "the tab with the older listing"])(
    "drops a closed terminal after a reload when %s saved last",
    async (last) => {
      vi.stubGlobal("window", { localStorage: createMemoryStorage() });
      const openTab = async () => {
        vi.resetModules();
        return (await import("./terminalUiStateStore")).useTerminalUiStateStore;
      };
      const both = [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"];
      try {
        const seed = (await openTab()).getState();
        seed.setTerminalOpen(THREAD_REF, true);
        seed.splitTerminal(THREAD_REF, "terminal-2");
        seed.reconcileTerminalIds(THREAD_REF, both, "snapshot-1");
        const closing = (await openTab()).getState();
        const stale = (await openTab()).getState();

        closing.closeTerminal(THREAD_REF, "terminal-2");
        if (last === "the closing tab") stale.setTerminalHeight(THREAD_REF, 510);
        // The server confirms the close. The drawer already matches, so only the listing changes.
        closing.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "snapshot-1");
        if (last !== "the closing tab") stale.setTerminalHeight(THREAD_REF, 510);

        const reloaded = await openTab();
        reloaded
          .getState()
          .reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "snapshot-1");
        expect(
          reloaded.getState().terminalUiStateByThreadKey[scopedThreadKey(THREAD_REF)],
        ).toMatchObject({ terminalHeight: 510, terminalIds: [DEFAULT_THREAD_TERMINAL_ID] });
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    },
  );
});
