import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";
import { handleComposerPaste } from "./handleComposerPaste";

it("pastes an image beside copied thread text without folding the thread reference into a file", () => {
  const clipboardData = new DataTransfer();
  const file = new File(["image"], "image.png", { type: "image/png" });
  clipboardData.items.add(file);
  clipboardData.setData("text/plain", "thread link");
  clipboardData.setData("text/html", '<img src="image.png">');
  const ref = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const event = { clipboardData, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  const addAttachments = vi.fn(async () => true);
  const foldText = vi.fn(() => true);
  handleComposerPaste(
    event,
    () => ({
      text: "thread link",
      context: { source: ref, version: 1, records: [threadContextRecord(ref, "Discussion")] },
      hasCopiedContext: true,
    }),
    {
      hasActiveThread: true,
      pasteAsTextShortcutUntilRef: { current: 0 },
      addFolders: vi.fn(),
      addAttachments,
      foldText,
    },
  );
  expect(addAttachments).toHaveBeenCalledWith([file]);
  expect(foldText).not.toHaveBeenCalled();
  expect(event.preventDefault).not.toHaveBeenCalled();
});
