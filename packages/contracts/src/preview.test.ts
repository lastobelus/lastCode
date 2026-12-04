import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import { PreviewEvent, PreviewOpenInput, truncatePreviewTitle } from "./preview.ts";
import {
  PreviewAutomationHost,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationMcpOpenInput,
  PreviewAutomationOpenInput,
  PreviewAutomationPressInput,
  PreviewAutomationStatus,
  PreviewAutomationUploadInput,
  PreviewAutomationWaitForInput,
} from "./previewAutomation.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const decodeMcpOpenInput = Schema.decodeUnknownSync(PreviewAutomationMcpOpenInput);
const decodeOpenInput = Schema.decodeUnknownSync(PreviewAutomationOpenInput);
const decodeAutomationHost = Schema.decodeUnknownSync(PreviewAutomationHost);
const decodeAutomationStatus = Schema.decodeUnknownSync(PreviewAutomationStatus);
const decodePressInput = Schema.decodeUnknownSync(PreviewAutomationPressInput);
const decodeUploadInput = Schema.decodeUnknownSync(PreviewAutomationUploadInput);
const decodeWaitForInput = Schema.decodeUnknownSync(PreviewAutomationWaitForInput);
const encodeWaitForInput = Schema.encodeSync(PreviewAutomationWaitForInput);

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

  it("accepts legacy hosts and current operation advertisements", () => {
    expect(decodeAutomationHost({ clientId: "legacy", environmentId: "environment-1" })).toEqual({
      clientId: "legacy",
      environmentId: "environment-1",
    });
    expect(
      decodeAutomationHost({
        clientId: "current",
        environmentId: "environment-1",
        supportedOperations: ["status", "resize"],
      }).supportedOperations,
    ).toEqual(["status", "resize"]);
  });
});

describe("PreviewAutomationStatus", () => {
  it("accepts old hosts without viewport data and exposes it from current hosts", () => {
    const base = {
      available: true,
      visible: false,
      tabId: "preview-t",
      url: "https://example.com",
      title: "Example",
      loading: false,
    };
    expect(decodeAutomationStatus(base)).toEqual(base);
    expect(
      decodeAutomationStatus({
        ...base,
        viewportSetting: { _tag: "preset", presetId: "pixel-8", width: 412, height: 915 },
        viewport: { width: 412, height: 915 },
      }).viewport,
    ).toEqual({ width: 412, height: 915 });
  });
});

describe("PreviewAutomationUploadInput", () => {
  it("keeps trailing whitespace in upload paths", () => {
    expect(decodeUploadInput({ paths: ["/tmp/t3-upload/report.txt "] }).paths).toEqual([
      "/tmp/t3-upload/report.txt ",
    ]);
    expect(() => decodeUploadInput({ paths: [""] })).toThrow();
  });
});

describe("PreviewAutomationPressInput", () => {
  it("accepts the single-space key while rejecting empty and padded keys", () => {
    expect(decodePressInput({ key: " " })).toEqual({ key: " " });
    expect(decodePressInput({ key: " ", modifiers: ["Shift"] })).toEqual({
      key: " ",
      modifiers: ["Shift"],
    });
    expect(decodePressInput({ key: "Enter" })).toEqual({ key: "Enter" });
    for (const key of ["", "  ", "\t", " Enter ", " a", "a "]) {
      expect(() => decodePressInput({ key })).toThrow();
    }
  });
});

describe("PreviewAutomationWaitForInput", () => {
  it("keeps edge whitespace in wait text while rejecting blank text", () => {
    const input = { text: "READY ", timeoutMs: 60 };
    expect(decodeWaitForInput(input)).toEqual(input);
    expect(encodeWaitForInput(input)).toEqual(input);
    for (const text of ["", "   "]) {
      expect(() => decodeWaitForInput({ text })).toThrow();
    }
  });
});

describe("PreviewAutomationInvalidSelectorError", () => {
  const invalidSelector = (selectorKind: "locator" | "selector") =>
    new PreviewAutomationInvalidSelectorError({
      operation: "click",
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "session-1",
      providerInstanceId: ProviderInstanceId.make("claude"),
      clientId: "desktop",
      connectionId: "connection-1",
      requestId: "request-1",
      timeoutMs: 15_000,
      remoteTag: "Error",
      remoteMessageLength: 0,
      cause: null,
      selectorKind,
      selectorLength: 42,
    });

  it("tells agents which locator forms are accepted and where CSS goes", () => {
    const { message } = invalidSelector("locator");
    expect(message).toContain("aria-ref=");
    expect(message).toMatch(/role/);
    expect(message).toMatch(/text/);
    expect(message).toMatch(/CSS[^.]*\bselector\b/);
  });

  it("points an invalid CSS selector at the locator alternative", () => {
    const { message } = invalidSelector("selector");
    expect(message).toMatch(/CSS/);
    expect(message).toMatch(/\blocator\b/);
    expect(message).toContain("aria-ref=");
  });
});

describe("truncatePreviewTitle", () => {
  const flag = "\uD83C\uDDEF\uD83C\uDDF5";

  it("does not leave the first half of a flag", () => {
    expect(truncatePreviewTitle(`${"a".repeat(510)}${flag}END`)).toBe("a".repeat(510));
    expect(truncatePreviewTitle(`${"a".repeat(508)}${flag}END`)).toBe(`${"a".repeat(508)}${flag}`);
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
