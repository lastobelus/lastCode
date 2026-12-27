import { mSource } from "gt-react-native";
import { describe, expect, it, vi } from "vite-plus/test";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { runThreadFeedMenuAction, threadFeedMenuForLink } from "./threadFeedFileContextMenu";

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: vi.fn() } }));
vi.mock("../../state/threads", () => ({ environmentThreadShells: { threadShellAtom: vi.fn() } }));

function fixtures() {
  const thread = { skills: [{ name: "check", path: "/repo/SKILL.md" }], workspaceRoot: "/repo" };
  const actions = {
    readHomeDirectory: () => undefined,
    resolveLinkedThread: vi.fn(() => null),
    deviceLoopbackUrl: vi.fn((): string | null => null),
    abortRequest: vi.fn(),
    startRequest: vi.fn(() => new AbortController().signal),
    openOnDevice: vi.fn(),
    openSkillInstructions: vi.fn(),
    onMarkdownLinkPress: vi.fn(),
    shareFileChip: vi.fn(),
    findFileLinkTarget: vi.fn(async () => "src/story.ts"),
    m: mSource,
    labels: {
      viewInstructions: () => "View instructions",
      copySkill: () => "Copy skill",
      thread: () => "Thread",
      openThread: () => "Open thread",
      copyLink: () => "Copy link",
      openOnDevice: () => "Open on this device",
    },
  };
  return { thread, actions };
}

describe("feed markdown context menu", () => {
  it("copies the skill token and opens the instructions without treating it as a file chip", () => {
    const { thread, actions } = fixtures();
    const href = "$check";
    expect(threadFeedMenuForLink(thread, actions, href)).toMatchObject({
      actions: [{ id: "open-skill", disabled: false }, { id: "copy-skill" }],
    });
    runThreadFeedMenuAction(thread, actions, { href, action: "copy-skill", reply: undefined });
    expect(copyTextWithHaptic).toHaveBeenLastCalledWith("$check");
    runThreadFeedMenuAction(thread, actions, { href, action: "open-skill", reply: undefined });
    expect(actions.openSkillInstructions).toHaveBeenCalledWith("/repo/SKILL.md");
    expect(actions.resolveLinkedThread).not.toHaveBeenCalled();
  });

  it("cancels the current lookup when opening a device-local link", () => {
    const { thread, actions } = fixtures();
    const href = "http://localhost:3000/";
    actions.deviceLoopbackUrl.mockReturnValue(href);
    runThreadFeedMenuAction(thread, actions, { href, action: "open-on-device", reply: undefined });
    expect(actions.abortRequest).toHaveBeenCalledOnce();
    expect(actions.openOnDevice).toHaveBeenCalledWith(href);
  });
});
