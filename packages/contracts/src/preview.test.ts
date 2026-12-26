import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { PreviewEvent, PreviewOpenInput } from "./preview.ts";
import {
  PreviewAutomationMcpOpenInput,
  PreviewAutomationOpenInput,
  PreviewAutomationHost,
} from "./previewAutomation.ts";

const decodeMcpOpenInput = Schema.decodeUnknownSync(PreviewAutomationMcpOpenInput);
const decodeOpenInput = Schema.decodeUnknownSync(PreviewAutomationOpenInput);
const decodeAutomationHost = Schema.decodeUnknownSync(PreviewAutomationHost);

describe("PreviewAutomationOpenInput", () => {
  it("accepts either an explicit profile ID or an exact name", () => {
    expect(decodeOpenInput({ profileId: "work-id" })).toEqual({ profileId: "work-id" });
    expect(decodeOpenInput({ profileName: "Work" })).toEqual({ profileName: "Work" });
  });

  it("rejects conflicting profile selectors and blank selectors", () => {
    expect(() => decodeOpenInput({ profileId: "work-id", profileName: "Work" })).toThrow();
    expect(() => decodeOpenInput({ profileName: " " })).toThrow();
    expect(() => decodeOpenInput({ profileId: "" })).toThrow();
  });

  it.each([{ tabId: "existing" }, { reuseExistingTab: true }, { open: false }, { show: false }])(
    "rejects user-facing opens that reuse or hide a tab: %j",
    (options) => {
      expect(() => decodeOpenInput({ purpose: "user", ...options })).toThrow();
      expect(() => decodeMcpOpenInput({ purpose: "user", ...options })).toThrow();
    },
  );

  it("accepts an own-thread published document target", () => {
    expect(
      decodeMcpOpenInput({ target: { kind: "published-document", path: "report.html" } }),
    ).toEqual({
      target: { kind: "published-document", path: "report.html" },
    });
  });

  it("rejects ambiguous or desktop-hosted published document targets", () => {
    const target = { kind: "published-document", path: "report.html" };
    expect(() => decodeMcpOpenInput({ profileId: "work", profileName: "Work" })).toThrow();
    expect(() => decodeMcpOpenInput({ tabId: "tab", reuseExistingTab: false })).toThrow();
    expect(() => decodeMcpOpenInput({ target, url: "https://example.com" })).toThrow();
    expect(() => decodeMcpOpenInput({ target, browserHost: "desktop" })).toThrow();
    expect(() =>
      decodeMcpOpenInput({ target: { kind: "published-document", path: " " } }),
    ).toThrow();
    expect(() =>
      decodeMcpOpenInput({ target: { kind: "attachment", path: "report.html" } }),
    ).toThrow();
  });
});

describe("PreviewAutomationHost", () => {
  it("advertises native profile operations directly", () => {
    expect(
      decodeAutomationHost({
        clientId: "server-browser",
        environmentId: "environment-1",
        supportedOperations: ["profiles", "openWithProfile"],
      }),
    ).toMatchObject({ supportedOperations: ["profiles", "openWithProfile"] });
  });
});

const decodePreviewEvent = Schema.decodeUnknownSync(PreviewEvent);
const decodePreviewOpenInput = Schema.decodeUnknownSync(PreviewOpenInput);

describe("PreviewEvent focus", () => {
  it("retains background focus intent independently of visibility through the wire schemas", () => {
    const request = decodePreviewOpenInput({
      threadId: "t",
      runtime: "server",
      background: true,
    });
    expect(request.background).toBe(true);
    expect(request.reveal).toBeUndefined();
    const event = decodePreviewEvent({
      type: "opened",
      threadId: "t",
      tabId: "preview-t",
      createdAt: "2026-01-01T00:00:00.000Z",
      serverEpoch: "server-a",
      revision: 1,
      background: request.background,
      snapshot: {
        threadId: "t",
        tabId: "preview-t",
        runtime: "server",
        navStatus: { _tag: "Idle" },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(event.type).toBe("opened");
    if (event.type === "opened") {
      expect(event.background).toBe(true);
      expect(event.snapshot.reveal).toBeUndefined();
    }
  });

  it("carries originating selection through creation and rejects invalid revisions", () => {
    const focus = { clientId: "origin-client", userActionRevision: 7 };
    const request = decodePreviewOpenInput({ threadId: "t", focus });
    const event = decodePreviewEvent({
      type: "opened",
      threadId: "t",
      tabId: "preview-t",
      createdAt: "now",
      serverEpoch: "server-a",
      revision: 1,
      focus: request.focus,
      snapshot: {
        threadId: "t",
        tabId: "preview-t",
        navStatus: { _tag: "Idle" },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "now",
      },
    });
    expect(event).toMatchObject({ type: "opened", focus });
    for (const invalid of [
      { ...focus, clientId: " " },
      { ...focus, userActionRevision: -1 },
      { ...focus, userActionRevision: 0.5 },
    ]) {
      expect(() => decodePreviewOpenInput({ threadId: "t", focus: invalid })).toThrow();
    }
  });
});
