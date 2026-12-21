import {
  type ChatAttachment,
  type ChatFileAttachment,
  type ChatImageAttachment,
} from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";

export function isImageAttachment(attachment: ChatAttachment): attachment is ChatImageAttachment {
  return attachment.type === "image" || imageMimeType(attachment) !== null;
}

export function isFileAttachment(attachment: ChatAttachment): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

export function isMediaAttachment(attachment: ChatAttachment): boolean {
  return (
    isImageAttachment(attachment) ||
    (isFileAttachment(attachment) && videoMimeType(attachment) !== null)
  );
}
