import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  buildLastCodeThreadMenu,
  lastcodeThreadActionRequiresOperate,
  LASTCODE_THREAD_ACTION_POLICY,
  isLastCodeThreadActionId,
  parseLastCodeHandoffAction,
} from "./lastcodeThreadMenu";
import type { ThreadOwnershipAvailability } from "@t3tools/contracts/lastCodeThreadOwnership";

function input(): Parameters<typeof buildLastCodeThreadMenu>[0] {
  return {
    thread: {
      branch: "feature",
      persistent: false,
      archivePending: null,
    },
    parentThreadId: ThreadId.make("creator"),
    creator: { groupingEligible: true, canOpen: true },
    canAnnotate: true,
    hasActiveAnnotation: false,
    supportsPersistence: true,
    hasStoppableProcesses: true,
    projectSettingsKey: "project",
    handoffs: { entries: [{ id: "handoff-1", label: "Review" }], hasMore: true },
    canOperate: true,
  };
}

function menuInput(
  canOperate: boolean,
  persistent: boolean,
  grouped: boolean,
  optional: boolean,
): ReturnType<typeof input> {
  const data = input();
  return {
    ...data,
    canOperate,
    hasActiveAnnotation: optional,
    parentThreadId: grouped ? ThreadId.make("creator") : null,
    thread: {
      ...data.thread,
      persistent,
      archivePending: optional
        ? {
            status: "failed",
            threadId: ThreadId.make("thread"),
            commandId: CommandId.make("command"),
            error: "Rejected",
          }
        : null,
    },
    handoffs: optional ? data.handoffs : { entries: [], hasMore: false },
  };
}

describe("LastCode thread context menu", () => {
  it("offers edit and resolve instead of creation while an annotation is unresolved", () => {
    const menu = buildLastCodeThreadMenu({ ...input(), hasActiveAnnotation: true });
    expect(
      menu.filter((item) => item.id === "annotate" || item.id === "resolve-annotation"),
    ).toEqual([
      { id: "annotate", label: "Edit Annotation…", disabled: false },
      { id: "resolve-annotation", label: "Resolve Annotation…", disabled: false },
    ]);
  });
  it("classifies every static action emitted by the base menu across optional states", () => {
    const emitted = new Set<string>();
    const permissions = [true, false].flatMap((canOperate) =>
      [true, false].map((persistent) => ({ canOperate, persistent })),
    );
    const grouping = permissions.flatMap((permission) =>
      [true, false].map((grouped) => ({ ...permission, grouped })),
    );
    const ownershipStates: ThreadOwnershipAvailability[] = [
      null,
      { action: "promote", ownerHere: true, refusal: "in_flight" },
      { action: "return_to_owner", ownerHere: false, refusal: null },
    ];
    const cases = grouping.flatMap((group) =>
      [true, false].flatMap((optional) =>
        ownershipStates.map((ownership) => ({ ...group, optional, ownership })),
      ),
    );
    for (const { canOperate, persistent, grouped, optional, ownership } of cases) {
      const menu = buildLastCodeThreadMenu({
        ...menuInput(canOperate, persistent, grouped, optional),
        ownership,
      });
      if (ownership?.action === "promote") {
        expect(menu.find((item) => item.id === "promote")).toMatchObject({
          disabled: true,
          detail: expect.any(String),
        });
        expect(
          menu.some((item) => item.id === "creator-independent" || item.id === "creator-grouped"),
        ).toBe(false);
      }
      if (ownership?.action === "return_to_owner") {
        expect(menu.find((item) => item.id === "return-to-owner")).toMatchObject({
          disabled: !canOperate,
          detail: expect.any(String),
        });
      }
      for (const item of menu) {
        if (item.id.startsWith("handoff:")) continue;
        expect(isLastCodeThreadActionId(item.id), item.id).toBe(true);
        emitted.add(item.id);
        if (lastcodeThreadActionRequiresOperate(item.id) && !canOperate)
          expect(item.disabled, item.id).toBe(true);
      }
    }
    expect([...emitted].sort()).toEqual(
      Object.keys(LASTCODE_THREAD_ACTION_POLICY)
        // The workspace menu extension adds this action after the base menu is built.
        .filter((action) => action !== "archive-discard")
        .sort(),
    );
    for (const action of [null, "unknown", "constructor", "__proto__"]) {
      expect(isLastCodeThreadActionId(action)).toBe(false);
      expect(lastcodeThreadActionRequiresOperate(action)).toBe(false);
    }
  });
  it("parses dynamic handoff IDs separately without splitting their identity", () => {
    expect(parseLastCodeHandoffAction("handoff:remote:entry")).toEqual({
      kind: "entry",
      id: "remote:entry",
    });
    expect(parseLastCodeHandoffAction("handoff-show-all")).toEqual({ kind: "all" });
    expect(parseLastCodeHandoffAction(null)).toBeNull();
    expect(parseLastCodeHandoffAction("copy-path")).toBeNull();
  });
  it("applies the same destination permission policy after the menu closes", () => {
    for (const action of [
      "rename",
      "annotate",
      "resolve-annotation",
      "creator-independent",
      "creator-grouped",
      "mark-persistent",
      "disable-persistence",
      "stop-thread-processes",
      "dismiss-archive-failure",
      "delete",
      "archive-discard",
    ]) {
      expect(lastcodeThreadActionRequiresOperate(action), action).toBe(true);
    }
    for (const action of [
      null,
      "mark-unread",
      "mark-read",
      "open-creator",
      "copy-path",
      "copy-thread-id",
      "new-thread-on-branch",
      "project-settings",
      "handoff:handoff-1",
      "handoff-show-all",
    ]) {
      expect(lastcodeThreadActionRequiresOperate(action), String(action)).toBe(false);
    }
  });
  it("preserves section order, creator direction and handoff targets", () => {
    const menu = buildLastCodeThreadMenu(input());
    expect(menu.map((item) => item.id)).toEqual([
      "new-thread-on-branch",
      "rename",
      "annotate",
      "mark-unread",
      "mark-read",
      "creator-independent",
      "open-creator",
      "mark-persistent",
      "stop-thread-processes",
      "copy-path",
      "copy-thread-id",
      "project-settings",
      "handoffs-heading",
      "handoff:handoff-1",
      "handoff-show-all",
      "delete",
    ]);
    expect(menu.find((item) => item.id === "creator-independent")?.label).toBe("Move to top level");
    expect(menu.find((item) => item.id === "handoff:handoff-1")?.label).toBe("Review");
    expect(menu.at(-1)).toMatchObject({ destructive: true, separatorBefore: true });
  });

  it("disables mutations on a read-only destination while retaining navigation and copy", () => {
    const menu = buildLastCodeThreadMenu({ ...input(), canOperate: false });
    for (const id of [
      "rename",
      "annotate",
      "creator-independent",
      "mark-persistent",
      "stop-thread-processes",
      "delete",
    ]) {
      expect(menu.find((item) => item.id === id)?.disabled, id).toBe(true);
    }
    for (const id of [
      "mark-unread",
      "mark-read",
      "open-creator",
      "copy-path",
      "handoff:handoff-1",
    ]) {
      expect(menu.find((item) => item.id === id)?.disabled, id).not.toBe(true);
    }
  });

  it("keeps persistence protection independent of operate permission", () => {
    const data = input();
    const menu = buildLastCodeThreadMenu({ ...data, thread: { ...data.thread, persistent: true } });
    expect(menu.find((item) => item.id === "disable-persistence")?.disabled).not.toBe(true);
    expect(menu.find((item) => item.id === "delete")).toMatchObject({ disabled: true });
  });

  it("omits unavailable actions and disables No project settings without hiding handoff guidance", () => {
    const data = input();
    const menu = buildLastCodeThreadMenu({
      ...data,
      thread: { ...data.thread, branch: null },
      creator: { groupingEligible: false, canOpen: false },
      parentThreadId: null,
      canAnnotate: false,
      supportsPersistence: false,
      hasStoppableProcesses: false,
      projectSettingsKey: null,
      handoffs: { entries: [], hasMore: false },
    });
    expect(
      menu.some((item) =>
        [
          "annotate",
          "mark-persistent",
          "stop-thread-processes",
          "open-creator",
          "new-thread-on-branch",
        ].includes(item.id),
      ),
    ).toBe(false);
    expect(menu.find((item) => item.id === "project-settings")?.disabled).toBe(true);
    expect(menu.find((item) => item.id === "handoffs-empty")).toMatchObject({
      label: "No handoffs yet",
      disabled: true,
    });
  });
});
