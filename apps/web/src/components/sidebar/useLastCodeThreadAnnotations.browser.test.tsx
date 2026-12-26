import { act, render } from "../../../test/render";
import { useEffect, useState } from "react";

import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { makeThreadFixture } from "../../test-fixtures";
import { useLastCodeThreadAnnotations } from "./useLastCodeThreadAnnotations";
import "~/index.css";
const mocks = vi.hoisted(() => ({
  upsert: vi.fn<(value: unknown) => Promise<AtomCommandResult<unknown, unknown>>>(),
  resolve: vi.fn<(value: unknown) => Promise<AtomCommandResult<unknown, unknown>>>(),
  toast: vi.fn(),
  supported: true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  readEnvironmentSupportsThreadAnnotations: () => mocks.supported,
}));
vi.mock(import("../../state/threads"), async (original) => ({
  ...(await original()),
  threadEnvironment: { upsertAnnotation: "upsert", resolveAnnotation: "resolve" } as never,
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: string) =>
    command === "upsert" ? mocks.upsert : mocks.resolve,
}));
// Markdown rendering is outside this annotation editor/action fixture.
vi.mock("../ChatMarkdown", () => ({ default: () => null }));
vi.mock("../ui/toast", () => ({
  toastManager: { add: mocks.toast },
  stackedThreadToast: (value: unknown) => value,
}));
const annotation = {
  id: "sidebar-note",
  anchorMessageId: MessageId.make("anchor"),
  body: "Original",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
};
const first = makeThreadFixture({
  id: ThreadId.make("same-id"),
  environmentId: EnvironmentId.make("first-env"),
  annotation,
});
const second = { ...first, environmentId: EnvironmentId.make("second-env") };

function Harness({
  revision = 0,
  onActions,
}: {
  revision?: number;
  onActions: (value: ReturnType<typeof useLastCodeThreadAnnotations>["actions"]) => void;
}) {
  const annotations = useLastCodeThreadAnnotations();
  useEffect(() => {
    onActions(annotations.actions);
  }, [annotations.actions, onActions]);
  const [rowsVisible, setRowsVisible] = useState(true);
  return (
    <>
      <button onClick={() => setRowsVisible(!rowsVisible)}>
        {rowsVisible ? "Collapse" : "Expand"}
      </button>
      {rowsVisible && (
        <>
          <button onClick={() => annotations.actions.onEditAnnotation(first)}>Edit first</button>
          <button onClick={() => annotations.actions.onEditAnnotation(second)}>Edit second</button>
          <button
            onClick={() => annotations.actions.onEditAnnotation({ ...first, annotation: null })}
          >
            Annotate new
          </button>
          <button
            onClick={() =>
              annotations.actions.onEditAnnotation({
                ...first,
                annotation: { ...annotation, resolvedAt: annotation.updatedAt },
              })
            }
          >
            Annotate resolved
          </button>
        </>
      )}
      <button onClick={() => void annotations.actions.onSaveAnnotationBody(first, "Hover first")}>
        Hover first
      </button>
      <button onClick={() => void annotations.actions.onSaveAnnotationBody(second, "Hover second")}>
        Hover second
      </button>
      <button onClick={() => void annotations.actions.onResolveAnnotation(second)}>
        Resolve second
      </button>
      <span>{revision}</span>
      {annotations.editor}
    </>
  );
}

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(button).toBeDefined();
  await act(() => button!.click());
}
const textarea = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Thread annotation"]');
async function enter(value: string) {
  await userEvent.fill(textarea()!, value);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function setup() {
  vi.clearAllMocks();
  mocks.supported = true;
  mocks.upsert.mockResolvedValue(AsyncResult.success(undefined));
  mocks.resolve.mockResolvedValue(AsyncResult.success(undefined));
  let actions!: ReturnType<typeof useLastCodeThreadAnnotations>["actions"];
  const observe = (value: typeof actions) => {
    actions = value;
  };
  return {
    get actions() {
      return actions;
    },
    view: (revision = 0) => <Harness revision={revision} onActions={observe} />,
  };
}

describe("project-owned thread annotation editor", () => {
  it.each(["resolved", "new"])("starts a new annotation for a %s target", async (kind) => {
    const fixture = setup();
    await using _screen = await render(fixture.view());
    await click(`Annotate ${kind}`);
    expect(textarea()?.value).toBe("");
    await enter("Next follow-up");
    await click("Add annotation");
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith({
      environmentId: first.environmentId,
      input: { threadId: first.id, body: "Next follow-up", createNew: true },
    });
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });
  it("preserves a retained draft without sending it to an older server", async () => {
    const fixture = setup();
    await using _screen = await render(fixture.view());
    await click("Annotate new");
    await enter("Keep this new note draft");
    mocks.supported = false;
    await click("Add annotation");
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("Keep this new note draft");
    expect(mocks.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Annotations unavailable" }),
    );
  });
  it("keeps row actions stable while the project editor changes targets and saves the exact hover destination", async () => {
    const fixture = setup();
    await using _screen = await render(fixture.view());
    const original = fixture.actions;
    await click("Edit first");
    await enter("First draft");
    expect(fixture.actions).toBe(original);
    await click("Edit second");
    expect(fixture.actions).toBe(original);
    await click("Hover first");
    expect(mocks.upsert).toHaveBeenLastCalledWith({
      environmentId: first.environmentId,
      input: { threadId: first.id, body: "Hover first", annotationId: annotation.id },
    });
    expect(textarea()).not.toBeNull();
  });
  it("keeps the draft through project refresh and row collapse, then resets after cancel/reopen", async () => {
    const fixture = setup();
    await using screen = await render(fixture.view());
    await click("Edit first");
    await enter("Draft");
    await screen.rerender(fixture.view(1));
    await click("Collapse");
    expect(textarea()?.value).toBe("Draft");
    await click("Cancel");
    await expect.poll(textarea).toBeNull();
    await click("Expand");
    await click("Edit first");
    expect(textarea()?.value).toBe("Original");
  });
  it("retains failed drafts, suppresses interruption and closes only on success", async () => {
    const fixture = setup();
    await using _screen = await render(fixture.view());
    await click("Edit second");
    await enter("  New body  ");
    mocks.upsert.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Denied"))));
    await click("Save");
    expect(textarea()?.value).toBe("  New body  ");
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Failed to save annotation" }),
    );
    mocks.toast.mockClear();
    mocks.upsert.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await click("Save");
    expect(textarea()).not.toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
    await click("Save");
    await expect.poll(textarea).toBeNull();
    expect(mocks.upsert).toHaveBeenCalledWith({
      environmentId: second.environmentId,
      input: { threadId: second.id, body: "New body", annotationId: annotation.id },
    });
  });
  it("serializes hover/editor saves for one scoped thread while allowing the same ID in another environment", async () => {
    const fixture = setup();
    const pending = deferred<AtomCommandResult<unknown, unknown>>();
    mocks.upsert.mockReturnValueOnce(pending.promise);
    await using _screen = await render(fixture.view());
    await click("Hover first");
    await click("Edit first");
    await enter("Editor draft");
    await click("Save");
    expect(mocks.upsert).toHaveBeenCalledOnce();
    expect(textarea()?.value).toBe("Editor draft");
    await click("Hover second");
    expect(mocks.upsert).toHaveBeenCalledTimes(2);
    await act(async () => {
      pending.resolve(AsyncResult.success(undefined));
      await pending.promise;
    });
    await click("Save");
    expect(mocks.upsert).toHaveBeenCalledTimes(3);
    await expect.poll(textarea).toBeNull();
  });
  it("resolves the exact destination and reports returned failures without treating interruption as failure", async () => {
    const fixture = setup();
    await using _screen = await render(fixture.view());
    mocks.resolve.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Resolve denied"))),
    );
    await click("Resolve second");
    expect(mocks.resolve).toHaveBeenCalledWith({
      environmentId: second.environmentId,
      input: { threadId: second.id, annotationId: annotation.id },
    });
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Failed to resolve annotation" }),
    );
    mocks.toast.mockClear();
    mocks.resolve.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await click("Resolve second");
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
