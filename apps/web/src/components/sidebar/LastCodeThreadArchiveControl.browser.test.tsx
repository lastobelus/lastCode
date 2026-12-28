import { act, render, stubGlobal } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, CommandId } from "@t3tools/contracts/baseSchemas";
import { makeThreadFixture } from "../../test-fixtures";
import type { LastCodeThreadActions } from "./LastCodeThreadActions";
import { archiveLastCodeThread } from "./LastCodeThreadArchiveControl";
import { LastCodeThreadMetadataControls } from "./LastCodeThreadMetadataControls";
import { useLastCodeThreadDetails } from "./useLastCodeThreadDetails";
import { useLastCodeThreadEditing } from "./useLastCodeThreadEditing";
import { activateSidebarRowFromKeyboard } from "./sidebarRowKeyboard";
const mocks = vi.hoisted(() => ({
  archive: vi.fn<LastCodeThreadActions["archiveThread"]>(),
  confirm: true,
  canOperate: true,
  persistent: false,
  archivePending: null as ReturnType<typeof makeThreadFixture>["archivePending"],
  toast: vi.fn(),
  navigation: vi.fn(),
}));
vi.mock("./LastCodeThreadActions", () => ({
  useLastCodeThreadActions: () => ({ archiveThread: mocks.archive }),
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSetting: () => true,
  useClientSettings: (select: (settings: { confirmThreadArchive: boolean }) => unknown) =>
    select({ confirmThreadArchive: mocks.confirm }),
}));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => mocks.canOperate }));
vi.mock("../../state/entities", () => ({
  readThreadShell: () => ({ persistent: mocks.persistent, archivePending: mocks.archivePending }),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: mocks.toast },
  stackedThreadToast: (value: unknown) => value,
}));
vi.mock("../ThreadStatusIndicators", () => ({
  ThreadWorktreeIndicator: () => <span>Worktree</span>,
}));
vi.mock("./SidebarEnvironmentIcon", () => ({ ConnectedSidebarEnvironmentIcon: () => null }));
const thread = makeThreadFixture({
  environmentId: EnvironmentId.make("remote-member"),
  id: ThreadId.make("ordinary"),
  title: "Ordinary",
});
const ref = scopeThreadRef(thread.environmentId, thread.id);
function Harness({
  allowed = true,
  displayedThread = thread,
}: {
  allowed?: boolean;
  displayedThread?: typeof thread;
}) {
  const { archiveTarget, capabilities } = useLastCodeThreadEditing();
  const lifetime = useLastCodeThreadDetails(ref, capabilities, false);
  return (
    <li
      onMouseLeave={lifetime.handleMouseLeave}
      onKeyDown={(event) => {
        activateSidebarRowFromKeyboard(event, mocks.navigation);
      }}
    >
      <LastCodeThreadMetadataControls
        thread={displayedThread}
        identity={{
          showsThreadEnvironmentIcon: true,
          threadEnvironmentLabel: "Remote",
          environmentIconColor: undefined,
          providerEntry: null,
          modelInstanceId: thread.modelSelection.instanceId,
          showInstanceBadge: false,
          modelLabel: "Model",
        }}
        preferences={{ enabled: false, size: 50, transparency: 0 }}
        jumpLabel={null}
        highlighted={false}
        archive={{
          allowed,
          confirmationRequested: archiveTarget === scopedThreadKey(ref),
          editing: capabilities,
        }}
        annotationHandle={lifetime.annotationPopoverHandle}
      >
        <button>Process control</button>
      </LastCodeThreadMetadataControls>
      <button onClick={() => capabilities.cancelArchiveConfirmation(ref)}>Cancel</button>
    </li>
  );
}
function setup() {
  using stack = new DisposableStack();
  vi.clearAllMocks();
  mocks.confirm = true;
  mocks.canOperate = true;
  mocks.persistent = false;
  mocks.archivePending = null;
  mocks.archive.mockResolvedValue(AsyncResult.success<undefined, never>(undefined));
  let frames: FrameRequestCallback[] = [];
  stack.use(
    stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
      frames.push(fn);
      return frames.length;
    }),
  );
  stack.use(stubGlobal("cancelAnimationFrame", vi.fn()));
  const resources = stack.move();
  return {
    async flushFocus() {
      const pending = frames;
      frames = [];
      await act(() => pending.forEach((fn) => fn(0)));
    },
    [Symbol.dispose]: () => resources.dispose(),
  };
}
async function renderArchive() {
  const screen = await render(<Harness />, { router: false });
  const button = (label: string) =>
    screen.container.querySelector<HTMLButtonElement>(`button[aria-label="${label} Ordinary"]`)!;
  return Object.assign(screen, {
    button,
    click: (label: string) => act(() => button(label).click()),
  });
}
describe("row-local archive control", () => {
  it("cancels confirmation on row mouse leave and keeps the process control mounted", async () => {
    using fixture = setup();
    await using screen = await renderArchive();
    const { button, click, container } = screen;
    const process = [...container!.querySelectorAll("button")].find(
      (button) => button.textContent === "Process control",
    );
    await click("Archive");
    await act(() =>
      container!
        .querySelector("li")!
        .dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })),
    );
    expect(button("Confirm archive")).toBeNull();
    expect(button("Archive")).not.toBeNull();
    expect(
      [...container!.querySelectorAll("button")].find(
        (button) => button.textContent === "Process control",
      ),
    ).toBe(process);
    expect(mocks.archive).not.toHaveBeenCalled();
    await click("Archive");
    await fixture.flushFocus();
    expect(document.activeElement).toBe(button("Confirm archive"));
  });
  it("updates denied archive presentation without resetting the independent editing target", async () => {
    using fixture = setup();
    await using screen = await renderArchive();
    const { button, click } = screen;
    await click("Archive");
    await screen.rerender(<Harness allowed={false} />);
    expect(button("Archive")).toBeNull();
    expect(button("Confirm archive")).toBeNull();
    expect(mocks.archive).not.toHaveBeenCalled();
    await screen.rerender(<Harness />);
    await fixture.flushFocus();
    expect(document.activeElement).toBe(button("Confirm archive"));
    await click("Confirm archive");
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith(ref, { confirmed: true });
  });
  it("focuses inline confirmation and submits only the exact confirmed destination", async () => {
    using fixture = setup();
    await using screen = await renderArchive();
    const { button, click } = screen;
    await click("Archive");
    expect(mocks.archive).not.toHaveBeenCalled();
    await fixture.flushFocus();
    expect(document.activeElement).toBe(button("Confirm archive"));
    await click("Confirm archive");
    expect(mocks.archive).toHaveBeenCalledWith(ref, { confirmed: true });
    expect(button("Archive")).not.toBeNull();
  });
  it("cancels its target and allows a fresh confirmation", async () => {
    using fixture = setup();
    await using screen = await renderArchive();
    const { button, click, container } = screen;
    await click("Archive");
    await fixture.flushFocus();
    await act(() =>
      [...container!.querySelectorAll("button")].find((x) => x.textContent === "Cancel")!.click(),
    );
    expect(container!.querySelector('[aria-label="Confirm archive Ordinary"]')).toBeNull();
    expect(mocks.archive).not.toHaveBeenCalled();
    await click("Archive");
    await fixture.flushFocus();
    expect(document.activeElement).toBe(button("Confirm archive"));
  });
  it("keeps nested Enter from navigating while click activates archive", async () => {
    using _fixture = setup();
    await using screen = await renderArchive();
    const { button, click } = screen;
    const control = button("Archive");
    await act(() =>
      control.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      ),
    );
    expect(mocks.navigation).not.toHaveBeenCalled();
    await click("Archive");
    await click("Confirm archive");
    expect(mocks.archive).toHaveBeenCalledOnce();
  });
  it("uses the shared ordinary/family confirmation path when inline confirmation is disabled", async () => {
    using _fixture = setup();
    mocks.confirm = false;
    await using screen = await renderArchive();
    const { click, container } = screen;
    await click("Archive");
    expect(mocks.archive).toHaveBeenCalledWith(ref);
    expect(container!.querySelector('[aria-label="Confirm archive Ordinary"]')).toBeNull();
  });
  it("rejects revoked permissions before opening and again before confirmed mutation", async () => {
    using _fixture = setup();
    await using screen = await renderArchive();
    const { click, container } = screen;
    mocks.canOperate = false;
    await click("Archive");
    expect(container!.querySelector('[aria-label="Confirm archive Ordinary"]')).toBeNull();
    mocks.canOperate = true;
    await click("Archive");
    mocks.canOperate = false;
    await click("Confirm archive");
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(container!.querySelector('[aria-label="Confirm archive Ordinary"]')).toBeNull();
  });
  it("retains the displayed archive attempt when inline confirmation outlives its replacement", async () => {
    using _fixture = setup();
    const observed = {
      status: "failed" as const,
      threadId: ThreadId.make("archived-owner"),
      commandId: CommandId.make("displayed-attempt"),
    };
    mocks.archivePending = observed;
    await using screen = await render(
      <Harness displayedThread={{ ...thread, archivePending: observed }} />,
      { router: false },
    );
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>('[aria-label="Archive Ordinary"]')!.click(),
    );
    const replacement = { ...observed, commandId: CommandId.make("replacement-attempt") };
    mocks.archivePending = replacement;
    await screen.rerender(<Harness displayedThread={{ ...thread, archivePending: replacement }} />);
    await act(() =>
      screen.container
        .querySelector<HTMLButtonElement>('[aria-label="Confirm archive Ordinary"]')!
        .click(),
    );
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith(
      scopeThreadRef(thread.environmentId, observed.threadId),
      { confirmed: true, expectedArchiveCommandId: observed.commandId },
    );
  });
  it("rereads persistence at execution and reports the remedy without mutation", async () => {
    using _fixture = setup();
    await using screen = await renderArchive();
    const { click } = screen;
    await click("Archive");
    mocks.persistent = true;
    await click("Confirm archive");
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Persistent thread not archived" }),
    );
  });
  it("reports ordinary failures but does not report interruption", async () => {
    using _fixture = setup();
    mocks.archive.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Denied"))));
    await archiveLastCodeThread(ref, false, mocks.archive);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Failed to archive thread", description: "Denied" }),
    );
    mocks.toast.mockClear();
    mocks.archive.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await archiveLastCodeThread(ref, true, mocks.archive);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
