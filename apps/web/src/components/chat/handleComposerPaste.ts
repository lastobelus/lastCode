import type { ComposerPromptEditorProps } from "../ComposerPromptEditorTiptap";
import type { PastedComposerClipboard } from "../composerInlineTokenPaste";
import {
  clipboardHtmlImageContent,
  clipboardImageNotReady,
  imagesToAttachBesidePastedText,
  shouldHandleComposerAttachmentPaste,
} from "./composerAttachmentFiles";
import type { useComposerAttachmentIntake } from "./useComposerAttachmentIntake";
import { consumePasteAsTextShortcut } from "./useComposerPlainTextPaste";
import { splitTransferredFiles } from "./workspaceFileDrop";

interface PasteActions {
  hasActiveThread: boolean;
  pasteAsTextShortcutUntilRef: { current: number };
  addFolders: (folders: File[]) => void;
  addAttachments: ReturnType<typeof useComposerAttachmentIntake>["addComposerAttachments"];
  foldText: ReturnType<typeof useComposerAttachmentIntake>["foldPastedText"];
  reportImageNotReady?: () => void;
}

function classifyPaste(
  clipboard: DataTransfer,
  paste: PastedComposerClipboard,
  files: File[],
  input: {
    plainText: string;
    bypassAutoAttachment: boolean;
    hasActiveThread: boolean;
    hasFolders: boolean;
  },
) {
  const pastedContext = Boolean(paste.context?.records.length);
  // The copied draft already carries these attachments as context records.
  const contextHasFiles = paste.context?.records.some(
    (record) => record.kind === "image" || record.kind === "file",
  );
  const { plainText, bypassAutoAttachment, hasActiveThread } = input;
  const canAttachFiles = !contextHasFiles && hasActiveThread && files.length > 0;
  const html =
    canAttachFiles && plainText.length > 0
      ? clipboardHtmlImageContent(clipboard.getData("text/html"))
      : "none";
  const attachFiles =
    input.hasFolders ||
    (canAttachFiles &&
      !pastedContext &&
      shouldHandleComposerAttachmentPaste({
        files,
        plainText,
        bypassAutoAttachment,
        htmlIsOnlyImage: html === "only-image",
      }));
  if (attachFiles) return { attachFiles, imagesBesideText: [], foldText: false };
  if (contextHasFiles) return { attachFiles: false, imagesBesideText: [], foldText: false };
  const imagesBesideText = imagesToAttachBesidePastedText({
    files,
    plainText,
    bypassAutoAttachment,
    htmlHasImageAndText: html === "image-and-text" || (pastedContext && html === "only-image"),
  });
  return { attachFiles, imagesBesideText, foldText: !pastedContext };
}

export function handleComposerPaste(
  event: Pick<
    React.ClipboardEvent<HTMLElement>,
    "clipboardData" | "preventDefault" | "stopPropagation"
  >,
  readClipboard: Parameters<ComposerPromptEditorProps["onPaste"]>[1],
  actions: PasteActions,
) {
  const { files, folders, unreadyImages } = splitTransferredFiles(event.clipboardData);
  if (clipboardImageNotReady({ types: event.clipboardData.types, files, folders, unreadyImages })) {
    event.preventDefault();
    event.stopPropagation();
    actions.reportImageNotReady?.();
    return;
  }
  const plainText = event.clipboardData.getData("text/plain");
  const bypassAutoAttachment = consumePasteAsTextShortcut(actions.pasteAsTextShortcutUntilRef);
  const paste = readClipboard(bypassAutoAttachment);
  const disposition = classifyPaste(event.clipboardData, paste, files, {
    plainText,
    bypassAutoAttachment,
    hasActiveThread: actions.hasActiveThread,
    hasFolders: folders.length > 0,
  });
  if (disposition.attachFiles) {
    event.preventDefault();
    event.stopPropagation();
    if (folders.length) actions.addFolders(folders);
    if (files.length)
      void actions.addAttachments(files, { skipImageInlineChip: bypassAutoAttachment });
    return;
  }
  if (disposition.imagesBesideText.length)
    void actions.addAttachments(disposition.imagesBesideText);
  if (disposition.foldText && actions.foldText(paste.text, bypassAutoAttachment)) {
    event.preventDefault();
    event.stopPropagation();
  }
}
