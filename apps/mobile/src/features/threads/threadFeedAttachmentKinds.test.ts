import { describe, expect, it } from "vite-plus/test";
import {
  isFileAttachment,
  isImageAttachment,
  isMediaAttachment,
} from "./threadFeedAttachmentKinds";

const file = { type: "file" as const, id: "file", name: "file", sizeBytes: 24 };

describe("feed attachment kinds", () => {
  it("retains image MIME detection for file attachments", () => {
    const photo = { ...file, mimeType: "image/png" };
    expect(isImageAttachment(photo)).toBe(true);
    expect(isFileAttachment(photo)).toBe(true);
    expect(isMediaAttachment(photo)).toBe(true);
  });

  it("treats video and image as standalone media and leaves other files in the bubble", () => {
    expect(isMediaAttachment({ ...file, mimeType: "video/mp4" })).toBe(true);
    expect(isMediaAttachment({ ...file, mimeType: "application/pdf" })).toBe(false);
    expect(isImageAttachment({ ...file, type: "image", mimeType: "image/png" })).toBe(true);
  });
});
