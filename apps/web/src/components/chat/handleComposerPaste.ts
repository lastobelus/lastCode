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
  handleImage?: () => boolean;
  handleText?: (paste: PastedComposerClipboard) => boolean;
}

type PasteRoutingActions = Pick<
  PasteActions,
  | "hasActiveThread"
  | "addFolders"
  | "addAttachments"
  | "reportImageNotReady"
  | "handleImage"
  | "handleText"
> & {
  beforeAttach?: () => void;
  afterAttachFiles?: (inserted: boolean) => void;
};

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
  if (attachFiles) return { attachFiles, imagesBesideText: [] };
  if (contextHasFiles) return { attachFiles: false, imagesBesideText: [] };
  const imagesBesideText = imagesToAttachBesidePastedText({
    files,
    plainText,
    bypassAutoAttachment,
    htmlHasImageAndText: html === "image-and-text" || (pastedContext && html === "only-image"),
  });
  return { attachFiles, imagesBesideText };
}

export function routeComposerPaste(
  clipboardData: DataTransfer,
  readClipboard: Parameters<ComposerPromptEditorProps["onPaste"]>[1],
  bypassAutoAttachment: boolean,
  actions: PasteRoutingActions,
): { handled: true } | { handled: false; paste: PastedComposerClipboard } {
  if (!bypassAutoAttachment && actions.handleImage?.()) return { handled: true };
  const { files, folders, unreadyImages } = splitTransferredFiles(clipboardData);
  if (clipboardImageNotReady({ types: clipboardData.types, files, folders, unreadyImages })) {
    actions.reportImageNotReady?.();
    return { handled: true };
  }

  const paste = readClipboard(bypassAutoAttachment);
  const disposition = classifyPaste(clipboardData, paste, files, {
    plainText: clipboardData.getData("text/plain"),
    bypassAutoAttachment,
    hasActiveThread: actions.hasActiveThread,
    hasFolders: folders.length > 0,
  });
  if (disposition.attachFiles) {
    actions.beforeAttach?.();
    if (folders.length) actions.addFolders(folders);
    if (files.length) {
      const attachment = actions.addAttachments(files, {
        skipImageInlineChip: bypassAutoAttachment,
      });
      if (actions.afterAttachFiles) void attachment.then(actions.afterAttachFiles);
    }
    return { handled: true };
  }

  const handled = !bypassAutoAttachment && actions.handleText?.(paste);
  if (disposition.imagesBesideText.length) {
    actions.beforeAttach?.();
    void actions.addAttachments(disposition.imagesBesideText);
  }
  return handled ? { handled: true } : { handled: false, paste };
}

export function handleComposerPaste(
  event: Pick<
    React.ClipboardEvent<HTMLElement>,
    "clipboardData" | "preventDefault" | "stopPropagation"
  >,
  readClipboard: Parameters<ComposerPromptEditorProps["onPaste"]>[1],
  actions: PasteActions,
) {
  const bypassAutoAttachment = consumePasteAsTextShortcut(actions.pasteAsTextShortcutUntilRef);
  const result = routeComposerPaste(
    event.clipboardData,
    readClipboard,
    bypassAutoAttachment,
    actions,
  );
  if (
    result.handled ||
    (!result.paste.context?.records.length &&
      actions.foldText(result.paste.text, bypassAutoAttachment))
  ) {
    event.preventDefault();
    event.stopPropagation();
  }
}
