import { act, render as renderUi } from "../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { makeThreadFixture } from "../test-fixtures";
import { useUiStateStore } from "../uiStateStore";
const mocks = vi.hoisted(() => ({
  tracking: true,
  canOperate: true,
  deniedEnvironments: new Set<string>(),
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  failed: false,
  calls: [] as Array<{ kind: string; input: { threadId: string; visitedAt?: string } }>,
  toast: vi.fn(),
  unsupportedIds: new Set<string>(),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: (environmentId: string) =>
    mocks.canOperate && !mocks.deniedEnvironments.has(environmentId),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readThreadShell: (target: { threadId: string }) =>
    mocks.thread && {
      ...mocks.thread,
      id: target.threadId,
      latestRun: mocks.unsupportedIds.has(target.threadId) ? null : mocks.thread.latestRun,
    },
  readEnvironmentServerConfigLoaded: () => true,
}));
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const config = {
    environment: {
      capabilities: {
        get threadVisitedTracking() {
          return mocks.tracking ? true : undefined;
        },
      },
    },
  };
  return {
    ...(await original()),
    environmentServerConfigsAtom: Atom.make(
      new Map([
        ["environment-test", config],
        ["read-only", config],
      ]),
    ) as never,
  };
});
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: mocks.toast },
  stackedThreadToast: (value: unknown) => value,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (_command: unknown) =>
    async (payload: { environmentId: string; input: { threadId: string; visitedAt?: string } }) => {
      const kind = payload.input.visitedAt === undefined ? "unread" : "visit";
      mocks.calls.push({ kind, input: payload.input });
      if (mocks.failed) return AsyncResult.failure(Cause.fail(new Error("Connection unavailable")));
      if (!mocks.thread) return AsyncResult.success(undefined);
      const stamp =
        kind === "visit"
          ? payload.input.visitedAt!
          : new Date(Date.parse(mocks.thread.latestRun!.completedAt!) - 1).toISOString();
      mocks.thread = { ...mocks.thread, lastVisitedAt: stamp };
      return AsyncResult.success(undefined);
    },
}));
import { useMarkThreadVisited, useMarkThreadRead, useMarkThreadUnread } from "./useThreadActions";
import { markThreadsReadState, withThreadReadPermissions } from "./threadReadActions";
const initial = makeThreadFixture({
  updatedAt: "2026-01-01T00:01:00Z",
  lastVisitedAt: "2026-01-01T00:02:00Z",
  latestRun: {
    runId: RunId.make("done"),
    status: "completed",
    requestedAt: null,
    startedAt: null,
    completedAt: "2026-01-01T00:01:00Z",
    assistantMessageId: null,
  },
});
const ref = scopeThreadRef(initial.environmentId, initial.id),
  key = scopedThreadKey(ref);
const bulkRefs = [
  ref,
  scopeThreadRef(initial.environmentId, ThreadId.make("second")),
  scopeThreadRef(initial.environmentId, ThreadId.make("third")),
];
function Harness() {
  const acknowledge = useMarkThreadVisited();
  const read = useMarkThreadRead(),
    unread = useMarkThreadUnread();
  return (
    <>
      <button onClick={() => unread(ref)}>Mark unread</button>
      <button onClick={() => read(ref)}>Mark read</button>
      <button onClick={() => acknowledge(ref, initial.updatedAt)}>Acknowledge wake</button>
      <button onClick={() => markThreadsReadState(bulkRefs, unread)}>Bulk unread</button>
      <button onClick={() => markThreadsReadState(bulkRefs, read)}>Bulk read</button>
    </>
  );
}
async function setup() {
  await using stack = new AsyncDisposableStack();
  const previous = useUiStateStore.getState().threadLastVisitedAtById;
  stack.defer(() => {
    useUiStateStore.setState({ threadLastVisitedAtById: previous });
    vi.restoreAllMocks();
  });
  mocks.tracking = true;
  mocks.canOperate = true;
  mocks.deniedEnvironments.clear();
  mocks.failed = false;
  mocks.thread = initial;
  mocks.calls = [];
  mocks.toast.mockClear();
  mocks.unsupportedIds.clear();
  useUiStateStore.setState({ threadLastVisitedAtById: { [key]: initial.lastVisitedAt! } });
  const screen = stack.use(await renderUi(<Harness />));
  const { container } = screen;
  const action = async (label: string) =>
    act(async () => {
      [...container.querySelectorAll("button")].find((x) => x.textContent === label)!.click();
    });
  const owner = stack.move();
  return { action, [Symbol.asyncDispose]: () => owner.disposeAsync() };
}
describe("explicit read-state actions", () => {
  it("disables synced read actions and rejects a stale authorized menu after permission loss", async () => {
    await using fixture = await setup();
    const { action } = fixture;

    const items = [
      { id: "mark-read", label: "Mark read" },
      { id: "mark-unread", label: "Mark unread" },
      { id: "copy", label: "Copy" },
    ];
    expect(withThreadReadPermissions(items, [ref]).every((item) => !item.disabled)).toBe(true);
    mocks.canOperate = false;
    expect(withThreadReadPermissions(items, [ref]).map((item) => Boolean(item.disabled))).toEqual([
      true,
      true,
      false,
    ]);
    mocks.thread = { ...initial, lastVisitedAt: null };
    await action("Mark read");
    await action("Mark unread");
    expect(mocks.calls).toEqual([]);
    expect(mocks.toast).toHaveBeenCalledTimes(2);
  });
  it("keeps local read markers available on loaded read-only servers without visit tracking", async () => {
    await using fixture = await setup();
    const { action } = fixture;

    mocks.canOperate = false;
    mocks.tracking = false;
    const items = withThreadReadPermissions([{ id: "mark-read", label: "Mark read" }], [ref]);
    expect(items[0]?.disabled).toBe(false);
    await action("Mark unread");
    await action("Mark read");
    await action("Acknowledge wake");
    expect(mocks.calls).toEqual([]);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(useUiStateStore.getState().threadLastVisitedAtById[key]).toBe(
      "2026-01-01T00:01:00.000Z",
    );
  });
  it("disables a mixed bulk menu if any synced destination loses authority", async () => {
    await using _fixture = await setup();

    const denied = scopeThreadRef(EnvironmentId.make("read-only"), initial.id);
    mocks.deniedEnvironments.add(denied.environmentId);
    const items = withThreadReadPermissions(
      [{ id: "mark-unread", label: "Mark unread" }],
      [ref, denied],
    );
    expect(items[0]?.disabled).toBe(true);
  });
  it("marks supported bulk targets while counting only unsupported ones", async () => {
    await using fixture = await setup();
    const { action } = fixture;

    mocks.unsupportedIds.add(bulkRefs[1]!.threadId);
    await action("Bulk unread");
    expect(mocks.calls.map((x) => x.input.threadId)).toEqual([ref.threadId, bulkRefs[2]!.threadId]);
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: "1 of 3 threads have no completed reply yet." }),
    );
  });
  it.each(["Bulk unread", "Bulk read"])(
    "reports rejected %s once for distinct targets",
    async (label) => {
      await using fixture = await setup();
      const { action } = fixture;

      mocks.failed = true;
      mocks.thread = { ...initial, lastVisitedAt: null };
      useUiStateStore.setState({ threadLastVisitedAtById: {} });
      await action(label);
      expect(mocks.calls.map((x) => x.input.threadId)).toEqual(bulkRefs.map((x) => x.threadId));
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Read markers could not be saved",
          description: "3 of 3 read markers could not be saved. Reconnect and try again.",
        }),
      );
    },
  );
  it.each([true, false])(
    "skips already-acknowledged read markers with tracking=%s",
    async (tracking) => {
      await using fixture = await setup();
      const { action } = fixture;

      mocks.tracking = tracking;
      await action("Mark unread");
      await action("Mark read");
      const calls = [...mocks.calls];
      const state = useUiStateStore.getState();
      await action("Mark read");
      expect(mocks.calls).toEqual(calls);
      expect(useUiStateStore.getState()).toBe(state);
    },
  );
  it("reports unsupported bulk targets once", async () => {
    await using fixture = await setup();
    const { action } = fixture;

    mocks.thread = { ...initial, latestRun: null };
    await action("Bulk unread");
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: "3 of 3 threads have no completed reply yet." }),
    );
    expect(mocks.calls).toEqual([]);
  });
  it.each([true, false])(
    "does not acknowledge future replies using a fast client clock, tracking=%s",
    async (tracking) => {
      await using fixture = await setup();
      const { action } = fixture;

      mocks.tracking = tracking;
      vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:10:00Z"));
      mocks.thread = { ...initial, lastVisitedAt: "2026-01-01T00:00:00Z" };
      useUiStateStore.setState({ threadLastVisitedAtById: { [key]: "2026-01-01T00:00:00Z" } });
      await action("Mark read");
      const watermark = tracking
        ? mocks.thread!.lastVisitedAt
        : useUiStateStore.getState().threadLastVisitedAtById[key];
      expect(Date.parse(watermark!)).toBe(Date.parse(initial.updatedAt));
      const laterCompletion = "2026-01-01T00:02:00Z";
      mocks.thread = {
        ...mocks.thread!,
        updatedAt: laterCompletion,
        latestRun: { ...initial.latestRun!, completedAt: laterCompletion },
      };
      expect(Date.parse(mocks.thread.latestRun!.completedAt!)).toBeGreaterThan(
        Date.parse(watermark!),
      );
    },
  );
  it.each([true, false])(
    "supports read→unread→read with visited tracking=%s without a new reply",
    async (tracking) => {
      await using fixture = await setup();
      const { action } = fixture;

      mocks.tracking = tracking;
      await action("Mark unread");
      const unread = tracking
        ? mocks.thread!.lastVisitedAt
        : useUiStateStore.getState().threadLastVisitedAtById[key];
      expect(Date.parse(unread!)).toBe(Date.parse(initial.latestRun!.completedAt!) - 1);
      await action("Mark read");
      const read = tracking
        ? mocks.thread!.lastVisitedAt
        : useUiStateStore.getState().threadLastVisitedAtById[key];
      expect(Date.parse(read!)).toBeGreaterThanOrEqual(Date.parse(initial.updatedAt));
      expect(mocks.thread!.latestRun).toEqual(initial.latestRun);
      expect(mocks.calls.map((x) => x.kind)).toEqual(tracking ? ["unread", "visit"] : []);
    },
  );
  it.each([true, false])(
    "reports no completed reply instead of silently failing with tracking=%s",
    async (tracking) => {
      await using fixture = await setup();
      const { action } = fixture;

      mocks.tracking = tracking;
      mocks.thread = { ...initial, latestRun: null };
      await action("Mark unread");
      expect(mocks.calls).toEqual([]);
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Nothing to mark unread" }),
      );
      expect(useUiStateStore.getState().threadLastVisitedAtById[key]).toBe(initial.lastVisitedAt);
    },
  );
  it.each(["Mark unread", "Mark read"])(
    "reports rejected %s and leaves the existing marker intact",
    async (label) => {
      await using fixture = await setup();
      const { action } = fixture;

      mocks.failed = true;
      if (label === "Mark read") {
        mocks.thread = { ...initial, lastVisitedAt: null };
        useUiStateStore.setState({ threadLastVisitedAtById: {} });
      }
      await action(label);
      expect(mocks.thread!.lastVisitedAt).toBe(
        label === "Mark read" ? null : initial.lastVisitedAt,
      );
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Read marker could not be saved" }),
      );
    },
  );
  it("reads the newest completion at activation, and Mark read works with no completion", async () => {
    await using fixture = await setup();
    const { action } = fixture;

    mocks.thread = {
      ...initial,
      latestRun: { ...initial.latestRun!, completedAt: "2026-01-01T00:05:00Z" },
    };
    await action("Mark unread");
    expect(mocks.thread!.lastVisitedAt).toBe("2026-01-01T00:04:59.999Z");
    mocks.thread = { ...mocks.thread!, latestRun: null, lastVisitedAt: null };
    useUiStateStore.setState({ threadLastVisitedAtById: {} });
    await action("Mark read");
    expect(mocks.calls.at(-1)?.kind).toBe("visit");
  });
});
