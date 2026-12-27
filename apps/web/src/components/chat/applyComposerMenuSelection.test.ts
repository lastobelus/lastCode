import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { applyComposerMenuSelection } from "./applyComposerMenuSelection";
import type { ComposerCommandItem } from "./ComposerCommandMenu";

const environmentId = EnvironmentId.make("environment");
function selection() {
  return {
    value: "@doc tail",
    trigger: { kind: "path", query: "doc", rangeStart: 0, rangeEnd: 4 },
    environmentId,
    gitCwd: "/repo",
    items: [],
    replace: vi.fn(() => true),
    clearHighlight: vi.fn(),
    openModelPicker: vi.fn(),
    openAnnotation: vi.fn(),
    canAnnotate: () => true,
    sideChatDisabled: false,
    onFreshSession: vi.fn(),
    onUsageLimitsCommand: vi.fn(),
    addReview: vi.fn(),
    addThread: vi.fn(),
    addEnvironment: vi.fn(),
  } satisfies Parameters<typeof applyComposerMenuSelection>[1];
}

it("ignores stale file results, then replaces the matched query and its trailing space", () => {
  const state = selection();
  const file = {
    id: "file",
    type: "path",
    pathKind: "file",
    path: "docs/readme.txt",
    label: "readme.txt",
    description: "",
    searchTarget: { environmentId, cwd: "/old", query: "doc" },
  } satisfies ComposerCommandItem;
  applyComposerMenuSelection(file, state);
  expect(state.replace).not.toHaveBeenCalled();
  applyComposerMenuSelection(
    { ...file, searchTarget: { ...file.searchTarget, cwd: "/repo" } },
    state,
  );
  expect(state.replace).toHaveBeenCalledWith(0, 5, "[readme.txt](docs/readme.txt) ", {
    expectedText: "@doc ",
  });
  expect(state.clearHighlight).toHaveBeenCalledOnce();
});

it("commits a thread chip only when the editor accepts its text", () => {
  const state = selection();
  const thread = {
    id: "thread",
    type: "thread",
    thread: { environmentId, threadId: ThreadId.make("thread") },
    label: "Discussion",
    description: "",
  } satisfies ComposerCommandItem;
  state.replace.mockReturnValueOnce(false);
  applyComposerMenuSelection(thread, state);
  expect(state.addThread).not.toHaveBeenCalled();
  expect(state.clearHighlight).not.toHaveBeenCalled();
  applyComposerMenuSelection(thread, state);
  expect(state.addThread).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "thread",
      title: "Discussion",
      threadId: thread.thread.threadId,
    }),
  );
  expect(state.addThread.mock.invocationCallOrder[0]).toBeLessThan(
    state.clearHighlight.mock.invocationCallOrder[0]!,
  );
});

it("leaves the editor unfocused when a model command opens its picker", () => {
  const state = selection();
  applyComposerMenuSelection(
    { type: "slash-command", command: "model", id: "model", label: "Model", description: "" },
    {
      ...state,
      value: "/model",
      trigger: { kind: "slash-command", rangeStart: 0, rangeEnd: 6, query: "model" },
    },
  );
  expect(state.replace).toHaveBeenCalledWith(0, 6, "", {
    expectedText: "/model",
    focusEditorAfterReplace: false,
  });
  expect(state.openModelPicker).toHaveBeenCalledOnce();
});
