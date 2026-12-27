import { describe, expect, it } from "vite-plus/test";

import { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";

import {
  resolveIncomingMessagePreview,
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
} from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });
});

describe("resolveIncomingMessagePreview", () => {
  it("uses a generated preview only for messages with known incoming attribution", () => {
    const message = {
      role: "user",
      createdBy: "agent" as const,
      text: "The build needs review.\nPreserve the release workflow.",
      incomingSummary: {
        status: "ready" as const,
        text: "Review build; preserve release workflow",
      },
    };
    expect(resolveIncomingMessagePreview(message)).toEqual({
      isIncoming: true,
      previewText: "Review build; preserve release workflow",
      pending: false,
      isSummary: true,
      canExpand: true,
    });
    expect(resolveIncomingMessagePreview({ ...message, createdBy: "user" })).toMatchObject({
      isIncoming: false,
      previewText: "The build needs review.",
      pending: false,
      isSummary: false,
    });
    expect(resolveIncomingMessagePreview({ ...message, role: "assistant" }).isIncoming).toBe(false);
    expect(
      resolveIncomingMessagePreview({ ...message, notification: { summary: "Native summary" } })
        .isIncoming,
    ).toBe(false);
  });

  it("keeps the original available during generation and after a failure", () => {
    const message = {
      role: "user",
      createdBy: "agent" as const,
      text: "Review the full release workflow before publishing anything. ".repeat(3),
    };
    expect(
      resolveIncomingMessagePreview({ ...message, incomingSummary: { status: "pending" } }),
    ).toMatchObject({
      previewText: message.text,
      pending: true,
      isSummary: false,
      canExpand: true,
    });
    expect(
      resolveIncomingMessagePreview({ ...message, incomingSummary: { status: "failed" } }),
    ).toMatchObject({
      previewText: message.text,
      pending: false,
      isSummary: false,
      canExpand: true,
    });
    expect(
      resolveIncomingMessagePreview({ ...message, text: "Review the release workflow" }).canExpand,
    ).toBe(false);
  });

  it("does not treat JSON content as sender metadata", () => {
    expect(
      resolveIncomingMessagePreview({ role: "user", text: '{"sender":"agent","subject":"Review"}' })
        .isIncoming,
    ).toBe(false);
  });

  it("keeps legacy automation attribution and removes its boilerplate preview", () => {
    expect(
      resolveIncomingMessagePreview({
        role: "user",
        createdBy: "agent",
        text: "[Triggered by schedule task: Build audit]\n\nReview the build.\nThen report failures.",
      }),
    ).toMatchObject({
      isIncoming: true,
      previewText: "Review the build.",
      pending: false,
      canExpand: true,
    });
  });
});
