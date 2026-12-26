import * as Schema from "effect/Schema";

import { PreviewAutomationProfiles } from "./previewAutomation.ts";
import {
  PreviewViewportSetting,
  PreviewZoomFactor,
  PreviewThreadLink,
  PreviewThreadLinkIntent,
} from "./preview.ts";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Native browser CDP transport. The primary backend uses inherited file
 * descriptors; remote environments use authenticated command/event RPCs.
 * Every remote connection owns a distinct desktop host ID and its tab keys.
 * The server runs automation; Electron relays only its own tab debugger.
 */

/** Adapter-only input attribution, stripped before dispatch to Chromium. */
export const DESKTOP_BROWSER_INPUT_SOURCE_PARAM = "__t3InputSource";

const TabKey = {
  threadId: TrimmedNonEmptyString,
  tabId: TrimmedNonEmptyString,
};
const RootAttempt = {
  ...TabKey,
  rootId: TrimmedNonEmptyString,
  requestId: TrimmedNonEmptyString,
  profileId: TrimmedNonEmptyString,
};

const SurfaceViewport = Schema.Struct({
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
});
const SurfaceResponse = {
  requestId: Schema.String,
  viewport: Schema.NullOr(SurfaceViewport),
  reason: Schema.optionalKey(Schema.Literals(["guest-unavailable", "layout-timeout"])),
};
const SurfaceRequest = {
  type: Schema.Literal("surface"),
  ...TabKey,
  requestId: Schema.String,
  leaseId: Schema.String,
  action: Schema.Literals(["acquire", "release"]),
  viewport: Schema.optionalKey(PreviewViewportSetting),
  viewportSize: Schema.optionalKey(SurfaceViewport),
  zoomFactor: Schema.optionalKey(PreviewZoomFactor),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
};

/** Native renderer readiness, shared by the local and remote browser transports. */
export const DesktopBrowserSurfaceRequest = Schema.Struct({
  ...SurfaceRequest,
  runtimeTabId: Schema.String,
});
export type DesktopBrowserSurfaceRequest = typeof DesktopBrowserSurfaceRequest.Type;
export const DesktopBrowserSurfaceResponse = Schema.Struct(SurfaceResponse);
export type DesktopBrowserSurfaceResponse = typeof DesktopBrowserSurfaceResponse.Type;

/** A physical desktop owns admission and unloading; a wake never changes the selected tab. */
export const DesktopBrowserRendererRequest = Schema.Struct({
  ...TabKey,
  environmentId: Schema.String,
  desktopHostId: Schema.String,
  action: Schema.Literals(["wake", "unload"]),
});
export type DesktopBrowserRendererRequest = typeof DesktopBrowserRendererRequest.Type;

/** Selected renderer Browser slot; the native host checks actual window visibility. */
export const DesktopBrowserPresentationInput = Schema.Struct({
  runtimeTabId: Schema.String,
  presented: Schema.Boolean,
  rendering: Schema.optionalKey(Schema.Boolean),
});
export type DesktopBrowserPresentationInput = typeof DesktopBrowserPresentationInput.Type;

export const DESKTOP_BROWSER_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;
export const DESKTOP_BROWSER_DOWNLOAD_CHUNK_BYTES = 192 * 1024;

export const DesktopBrowserEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("threadLink"), ...TabKey, ...PreviewThreadLink.fields }),
  Schema.Struct({
    type: Schema.Literal("threadLinkIntent"),
    ...TabKey,
    ...PreviewThreadLinkIntent.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("dormant"),
    ...TabKey,
    rootId: Schema.optionalKey(Schema.String),
    popupId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("rootAccepted"), ...RootAttempt, accepted: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("rootCreated"),
    ...TabKey,
    requestId: TrimmedNonEmptyString,
    profileId: TrimmedNonEmptyString,
    rootId: Schema.NullOr(TrimmedNonEmptyString),
    reason: Schema.optionalKey(Schema.Literals(["guest-unavailable", "profile-unavailable"])),
  }),
  Schema.Struct({ type: Schema.Literal("rootClosed"), ...TabKey, rootId: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("rootPresence"),
    ...TabKey,
    rootId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
    present: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("rootCloseCanceled"),
    ...TabKey,
    rootId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
  }),
  /** An actual child window opened by this source tab, awaiting a server tab identity. */
  Schema.Struct({
    type: Schema.Literal("popupCreated"),
    ...TabKey,
    popupId: TrimmedNonEmptyString,
    boundTabId: Schema.optionalKey(TrimmedNonEmptyString),
    url: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("popupClosed"), ...TabKey, popupId: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("popupPresence"),
    ...TabKey,
    popupId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
    present: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("popupCloseCanceled"),
    ...TabKey,
    popupId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("surfaceReady"), ...TabKey, ...SurfaceResponse }),
  Schema.Struct({
    type: Schema.Literal("resolvedUrl"),
    requestId: Schema.String,
    url: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("download"),
    ...TabKey,
    guid: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{1,128}$/)),
    offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    data: Schema.String.check(Schema.isMaxLength((DESKTOP_BROWSER_DOWNLOAD_CHUNK_BYTES * 4) / 3)),
    done: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("profiles"),
    requestId: Schema.String,
    profiles: Schema.NullOr(PreviewAutomationProfiles),
    supportsNativeRoots: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("attached"),
    ...TabKey,
    /** Advertised by native hosts that acknowledge rendering leases. */
    supportsNativeSurface: Schema.optionalKey(Schema.Boolean),
    presented: Schema.optionalKey(Schema.Boolean),
    rendering: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("presentation"), ...TabKey, presented: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("rendering"), ...TabKey, active: Schema.Boolean }),
  /** Its `<webview>` went away: closed, crashed, swapped, or devtools took the debugger. */
  Schema.Struct({ type: Schema.Literal("detached"), ...TabKey }),
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /**
   * The tab's page failed to load. The desktop starts a tab's first load before
   * the server connects, so the server cannot always observe the failure itself.
   */
  Schema.Struct({
    type: Schema.Literal("loadFailed"),
    ...TabKey,
    url: Schema.String,
    code: Schema.Int,
    description: Schema.String,
  }),
  /** Its `<webview>` started or stopped being on screen in a desktop window. */
  Schema.Struct({ type: Schema.Literal("shown"), ...TabKey, shown: Schema.Boolean }),
  /** The desktop app's own recorder, which can film a tab that is not on screen, started or stopped. */
  Schema.Struct({ type: Schema.Literal("recording"), ...TabKey, recording: Schema.Boolean }),
]);
export type DesktopBrowserEvent = typeof DesktopBrowserEvent.Type;

export const DesktopBrowserCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("threadLink"), ...TabKey, ...PreviewThreadLink.fields }),
  Schema.Struct({
    type: Schema.Literal("threadLinkIntent"),
    ...TabKey,
    ...PreviewThreadLinkIntent.fields,
  }),
  Schema.Struct({ type: Schema.Literal("wake"), ...TabKey }),
  /** Authoritative root requests for this owner; older epochs and omitted requests are retired. */
  Schema.Struct({
    type: Schema.Literal("reconcileRoots"),
    serverEpoch: TrimmedNonEmptyString,
    retainedRootRequestIds: Schema.Array(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("probeRoot"),
    ...TabKey,
    rootId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
  }),
  /** Checks one existing native identity without changing or closing its window. */
  Schema.Struct({
    type: Schema.Literal("probePopup"),
    ...TabKey,
    popupId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("acceptRoot"), ...RootAttempt }),
  Schema.Struct({ type: Schema.Literal("publishRoot"), ...RootAttempt }),
  /** Create one permanent hidden native page, independent of the shared renderer window. */
  Schema.Struct({
    type: Schema.Literal("createRoot"),
    ...TabKey,
    serverEpoch: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
    profileId: TrimmedNonEmptyString,
    url: Schema.String,
    viewport: Schema.optionalKey(PreviewViewportSetting),
  }),
  Schema.Struct({
    type: Schema.Literal("cancelRootCreation"),
    ...TabKey,
    requestId: TrimmedNonEmptyString,
    profileId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("closeRoot"),
    ...TabKey,
    rootId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
  }),
  /** Retire an explicitly closed offline tab when its desktop reconnects. */
  Schema.Struct({ type: Schema.Literal("discardRoot"), ...TabKey, rootId: TrimmedNonEmptyString }),
  /** Bind the existing child window; never create another page for it. */
  Schema.Struct({
    type: Schema.Literal("bindPopup"),
    ...TabKey,
    openerTabId: TrimmedNonEmptyString,
    popupId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("closePopup"),
    ...TabKey,
    popupId: TrimmedNonEmptyString,
    /** Retained across transport retries; a new deliberate close uses a new ID. */
    requestId: TrimmedNonEmptyString,
  }),
  Schema.Struct(SurfaceRequest),
  Schema.Struct({
    type: Schema.Literal("resolveUrl"),
    requestId: Schema.String,
    url: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("announce") }),
  Schema.Struct({ type: Schema.Literal("disconnect") }),
  Schema.Struct({ type: Schema.Literal("profiles"), requestId: Schema.String }),
  /** One CDP message for the tab's relay. */
  Schema.Struct({
    type: Schema.Literal("cdp"),
    ...TabKey,
    message: Schema.String,
    inputSource: Schema.optionalKey(Schema.Literal("viewer")),
  }),
  /** The server stopped driving this tab, so the relay can drop its sessions. */
  Schema.Struct({ type: Schema.Literal("release"), ...TabKey }),
  Schema.Struct({
    type: Schema.Literal("pointer"),
    ...TabKey,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /** The size a streamed viewer asks for; the page takes it only while no desktop window shows it. */
  Schema.Struct({
    type: Schema.Literal("viewerSize"),
    ...TabKey,
    size: Schema.NullOr(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  }),
  /** Whether an agent turn runs on the thread, so the tabs it uses stay focused between steps. */
  Schema.Struct({
    type: Schema.Literal("turn"),
    threadId: TrimmedNonEmptyString,
    active: Schema.Boolean,
  }),
]);
export type DesktopBrowserCommand = typeof DesktopBrowserCommand.Type;

export class DesktopBrowserTransportError extends Schema.TaggedError<DesktopBrowserTransportError>()(
  "DesktopBrowserTransportError",
  {
    reason: Schema.Literals([
      "host-unavailable",
      "at-capacity",
      "download-transfer-failed",
      "layout-timeout",
      "guest-unavailable",
      "profile-unavailable",
      "surface-unsupported",
      "root-unsupported",
      "close-canceled",
    ]),
  },
) {
  override get message(): string {
    if (this.reason === "at-capacity")
      return "The desktop browser is at capacity while its previews are in use. This preview is saved; retry after another preview becomes inactive.";
    if (this.reason === "root-unsupported")
      return "This desktop app cannot create the native browser pages required by this server. Update the desktop app to a compatible release to run browser automation.";
    if (this.reason === "profile-unavailable")
      return "The selected native browser profile is unavailable.";
    if (this.reason === "close-canceled")
      return "The native browser window canceled the close request.";
    if (this.reason === "surface-unsupported")
      return "This desktop app does not support the browser rendering protocol required by this server. Update the desktop app to a compatible release to run browser automation.";
    if (this.reason === "layout-timeout")
      return "The desktop browser did not finish applying its viewport before the readiness deadline.";
    if (this.reason === "guest-unavailable")
      return "The desktop browser surface is not attached or stopped rendering.";
    return this.reason === "host-unavailable"
      ? "The selected desktop browser host is unavailable."
      : "The desktop browser download could not be transferred to this environment.";
  }
}

export const DesktopBrowserHostInput = Schema.Struct({ desktopHostId: TrimmedNonEmptyString });
export const DesktopBrowserEventInput = Schema.Struct({
  desktopHostId: TrimmedNonEmptyString,
  event: DesktopBrowserEvent,
});
export const DesktopBrowserCommandInput = Schema.Struct({
  desktopHostId: TrimmedNonEmptyString,
  command: DesktopBrowserCommand,
});
