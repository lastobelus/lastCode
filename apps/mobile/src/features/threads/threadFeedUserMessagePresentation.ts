import type { ChatAttachment } from "@t3tools/contracts";
import {
  resolveUserMessageFileCards,
  type resolveUserMessagePresentation,
} from "@t3tools/client-runtime/user-message";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type { ThreadFeedRow } from "./pending-thread-feed";
import { isImageAttachment, isMediaAttachment } from "./threadFeedAttachmentKinds";

// Virtualization remounts old rows; only newly created content should replay an entrance.
const FRESH_ENTRY_WINDOW_MS = 3_000;
export function isFreshTimestamp(input: string): boolean {
  const timestamp = Date.parse(input);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ENTRY_WINDOW_MS;
}

export function userMessageAttachments(
  entry: Extract<ThreadFeedRow, { type: "message" }>,
  input: {
    readonly presentation: ReturnType<typeof resolveUserMessagePresentation>;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly incoming: boolean;
    readonly folded: boolean;
  },
) {
  const { message } = entry;
  const { presentation, attachments, incoming, folded } = input;
  const referenceIds = new Set(
    collectComposerContextReferences(message.text).map((reference) => reference.contextId),
  );
  const inlineAttachmentIds = new Set(
    message.context?.records.flatMap((record) =>
      "attachmentId" in record && referenceIds.has(record.contextId) ? [record.attachmentId] : [],
    ),
  );
  const standaloneMedia = !incoming && !folded && presentation.attribution !== "guest";
  const mediaAttachments = standaloneMedia ? attachments.filter(isMediaAttachment) : [];
  const visibleAttachments = attachments.filter(
    (attachment) =>
      !(standaloneMedia && isMediaAttachment(attachment)) &&
      (isImageAttachment(attachment) || !inlineAttachmentIds.has(attachment.id)),
  );
  const pendingAttachments = entry.pendingMessage?.attachments ?? [];
  const pendingMedia = standaloneMedia ? pendingAttachments.filter(isMediaAttachment) : [];
  const pendingBubbleAttachments = standaloneMedia
    ? pendingAttachments.filter(
        (attachment) => !isMediaAttachment(attachment) && !inlineAttachmentIds.has(attachment.id),
      )
    : pendingAttachments;
  const fileCards = standaloneMedia
    ? resolveUserMessageFileCards({
        text: presentation.text,
        attachments: attachments.length > 0 ? attachments : pendingAttachments,
        context: message.context,
      })
    : null;
  const hasBubble =
    incoming ||
    (fileCards === null &&
      (folded ||
        presentation.text.trim().length > 0 ||
        visibleAttachments.length + pendingBubbleAttachments.length > 0));
  return {
    inlineAttachmentIds,
    mediaAttachments,
    visibleAttachments,
    pendingAttachments,
    pendingMedia,
    pendingBubbleAttachments,
    fileCards,
    hasBubble,
  };
}
