// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- This browser and WebView transport runs without an Effect runtime.
import { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";
import {
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
  PreviewStreamHostSetup,
  type PreviewViewportSetting,
  PreviewThreadLinkIntent,
  type PreviewViewerAppearance,
} from "@t3tools/contracts/preview";
import { mSource, msg, type M } from "gt-i18n";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PREVIEW_STREAM_BASE_PATH = "/api/preview-stream";
const decodeThreadLinkIntent = Schema.decodeUnknownOption(PreviewThreadLinkIntent);
const decodeHostSetupPayload = Schema.decodeUnknownOption(PreviewStreamHostSetup);

function isPreviewStreamThreadLinkHref(href: unknown): href is string {
  return typeof href === "string" && parseThreadLinkHref(href) !== null;
}

export interface PreviewStreamViewport {
  readonly width: number;
  readonly height: number;
}

function isPreviewStreamViewport(
  message: Record<string, unknown>,
): message is Record<string, unknown> & PreviewStreamViewport {
  return typeof message.width === "number" && typeof message.height === "number";
}

export type PreviewStreamMouseButton = "none" | "left" | "middle" | "right";

const PREVIEW_STREAM_CONTROLLERS = [
  "agent",
  "you",
  "taking-control",
  "another-viewer",
  "unclaimed",
] as const;

export interface PreviewStreamControl {
  readonly canOperate: boolean;
  readonly controller: (typeof PREVIEW_STREAM_CONTROLLERS)[number];
  readonly generation: number;
  readonly dialog: null | {
    readonly dialogId?: string;
    readonly type: string;
    readonly message: string;
    readonly defaultValue: string;
    readonly authChallengeId?: string;
  };
}

export const previewStreamControlLabel = (
  control: PreviewStreamControl | null,
  resolve: M = mSource,
): string =>
  !control
    ? resolve(msg("Connecting..."))
    : !control.canOperate
      ? resolve(msg("Read-only"))
      : control.controller === "you"
        ? resolve(msg("You have control"))
        : control.controller === "taking-control"
          ? resolve(msg("Taking control…"))
          : control.controller === "agent"
            ? resolve(msg("Agent has control"))
            : control.controller === "another-viewer"
              ? resolve(msg("Another viewer has control"))
              : resolve(
                  msg({ context: "preview stream status, viewing without control" })`Watching`,
                );

const isPreviewStreamDialog = (value: unknown): value is PreviewStreamControl["dialog"] =>
  value === null ||
  (typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    "defaultValue" in value &&
    typeof value.defaultValue === "string" &&
    (!("dialogId" in value) || typeof value.dialogId === "string") &&
    (!("authChallengeId" in value) || typeof value.authChallengeId === "string"));

function isPreviewStreamControl(
  message: Record<string, unknown>,
): message is Record<string, unknown> & PreviewStreamControl {
  const { canOperate, controller, generation, dialog } = message;
  return (
    typeof canOperate === "boolean" &&
    PREVIEW_STREAM_CONTROLLERS.some((value) => value === controller) &&
    typeof generation === "number" &&
    isPreviewStreamDialog(dialog)
  );
}

/** Coordinates are page CSS px. */
export type PreviewStreamInput =
  | { readonly type: "takeControl" }
  | { readonly type: "releaseControl" }
  | {
      readonly type: "dialog";
      /** The dialog the person saw; another may have opened since. */
      readonly dialogId?: string | undefined;
      readonly accept: boolean;
      readonly promptText?: string;
      readonly authChallengeId?: string | undefined;
      readonly username?: string;
      readonly password?: string;
    }
  | { readonly type: "viewport"; readonly setting: PreviewViewportSetting }
  | {
      readonly type: "mouse";
      readonly action: "move" | "down" | "up";
      readonly x: number;
      readonly y: number;
      readonly button: PreviewStreamMouseButton;
      /** Pressed buttons: left 1, right 2, middle 4. */
      readonly buttons: number;
      readonly clickCount: number;
      readonly modifiers: number;
      readonly threadLinkInputAt?: number;
    }
  | {
      readonly type: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers: number;
    }
  | {
      readonly type: "key";
      readonly action: "down" | "up";
      readonly key: string;
      readonly code: string;
      /** Windows virtual key code (DOM `keyCode`); Enter, Backspace, and arrows need it. */
      readonly keyCode?: number;
      /** Only for printable keys without Ctrl or Meta. */
      readonly text?: string;
      readonly modifiers: number;
      readonly threadLinkInputAt?: number;
    }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "resize"; readonly width: number; readonly height: number }
  | { readonly type: "navigate"; readonly url: string }
  | { readonly type: "history"; readonly delta: -1 | 1 }
  | { readonly type: "reload"; readonly ignoreCache?: boolean }
  | { readonly type: "stopLoading" }
  | { readonly type: "probe"; readonly x: number; readonly y: number }
  | { readonly type: "selectMenu"; readonly id: string; readonly index: number };

export interface PreviewStreamDownload {
  readonly fileName: string;
  readonly sizeBytes: number;
  /** Authenticated with the stream's own access; cookie sessions must send credentials. */
  readonly url: string;
}

type PreviewStreamDownloadOffer = Pick<PreviewStreamDownload, "fileName" | "sizeBytes"> & {
  readonly id: string;
};

function isPreviewStreamDownloadOffer(
  message: Record<string, unknown>,
): message is Record<string, unknown> & PreviewStreamDownloadOffer {
  const { id, fileName, sizeBytes } = message;
  return typeof id === "string" && typeof fileName === "string" && typeof sizeBytes === "number";
}

export interface PreviewStreamFileChooser {
  readonly multiple: boolean;
  readonly accept: string;
  /** POST multipart `file` parts here; an empty form cancels the page's picker. */
  readonly uploadUrl: string;
  readonly credentials: boolean;
}

type PreviewStreamFileChooserOffer = Pick<PreviewStreamFileChooser, "multiple" | "accept"> & {
  readonly id: string;
};

function isPreviewStreamFileChooserOffer(
  message: Record<string, unknown>,
): message is Record<string, unknown> & PreviewStreamFileChooserOffer {
  const { id, multiple, accept } = message;
  return typeof id === "string" && typeof multiple === "boolean" && typeof accept === "string";
}

const previewStreamUploadUrl = (
  target: Pick<PreviewStreamTarget, "access" | "threadId" | "tabId">,
  chooser: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/upload?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      chooser,
    }).toString()}`,
    target.access,
  );

export async function uploadPreviewStreamFiles(
  chooser: PreviewStreamFileChooser,
  files: ReadonlyArray<Blob & { readonly name?: string }>,
): Promise<void> {
  const body = new FormData();
  for (const file of files) body.append("file", file, file.name ?? "file");
  const response = await fetch(chooser.uploadUrl, {
    method: "POST",
    body,
    credentials: chooser.credentials ? "include" : "omit",
  });
  if (!response.ok) throw new Error((await response.text()) || "The upload was refused.");
}

export const previewStreamDownloadUrl = (
  target: Pick<PreviewStreamTarget, "access" | "threadId" | "tabId">,
  id: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/download?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      id,
    }).toString()}`,
    target.access,
  );

/** A native select the controller pressed; answer with a `selectMenu` input. Box in page CSS px. */
export interface PreviewStreamSelectMenu {
  readonly id: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly disabled: boolean }>;
  readonly selectedIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const isSelectMenuOptions = (value: unknown): value is PreviewStreamSelectMenu["options"] =>
  Array.isArray(value) &&
  value.every(
    (option) =>
      typeof option === "object" &&
      option !== null &&
      typeof option.label === "string" &&
      typeof option.disabled === "boolean",
  );

function hasPreviewStreamPoint(
  message: Record<string, unknown>,
): message is Record<string, unknown> & { readonly x: number; readonly y: number } {
  return typeof message.x === "number" && typeof message.y === "number";
}

function isPreviewStreamSelectMenu(
  message: Record<string, unknown>,
): message is Record<string, unknown> & PreviewStreamSelectMenu {
  const { id, options, selectedIndex } = message;
  return (
    typeof id === "string" &&
    isSelectMenuOptions(options) &&
    typeof selectedIndex === "number" &&
    hasPreviewStreamPoint(message) &&
    isPreviewStreamViewport(message)
  );
}

export interface PreviewStreamProbe {
  readonly x: number;
  readonly y: number;
  readonly editable: boolean;
}

function isPreviewStreamProbe(
  message: Record<string, unknown>,
): message is Record<string, unknown> & PreviewStreamProbe {
  return hasPreviewStreamPoint(message) && typeof message.editable === "boolean";
}

export interface PreviewStreamPointer {
  readonly phase: "move" | "click";
  readonly x: number;
  readonly y: number;
  readonly sequence: number;
}

function isPreviewStreamPointer(
  message: Record<string, unknown>,
): message is Record<string, unknown> & PreviewStreamPointer {
  const { phase, sequence } = message;
  return (
    (phase === "move" || phase === "click") &&
    hasPreviewStreamPoint(message) &&
    typeof sequence === "number"
  );
}

export const previewStreamModifiers = (event: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): number =>
  (event.altKey ? 1 : 0) |
  (event.ctrlKey ? 2 : 0) |
  (event.metaKey ? 4 : 0) |
  (event.shiftKey ? 8 : 0);

export interface PreviewStreamTarget {
  readonly access: DeviceHubAccess;
  readonly threadId: string;
  readonly tabId: string;
  /** Viewer backing-store size in device px. The server never sends larger frames. */
  readonly maxWidth: number;
  readonly maxHeight: number;
  /** Passive viewers reduce their own access, including automatic control grants. */
  readonly interactive?: boolean;
  /** Starts with frame streaming paused while keeping viewer presence attached. */
  readonly paused?: boolean;
  readonly appearance?: {
    readonly current: () => PreviewViewerAppearance;
    readonly subscribe?: (listener: () => void) => () => void;
  };
}

export interface PreviewStreamEvents {
  readonly onFrame: (jpeg: ArrayBuffer) => void;
  readonly onViewport: (viewport: PreviewStreamViewport) => void;
  readonly onProbe?: (probe: PreviewStreamProbe) => void;
  readonly onPointer?: (pointer: PreviewStreamPointer) => void;
  readonly onControl?: (control: PreviewStreamControl) => void;
  readonly onClipboard?: (text: string) => void;
  readonly onDownload?: (download: PreviewStreamDownload) => void;
  readonly onThreadLink?: (href: string) => void;
  readonly onThreadLinkIntent?: (link: PreviewThreadLinkIntent) => void;
  readonly onPopup?: (tabId: string) => void;
  readonly onFileChooser?: (chooser: PreviewStreamFileChooser | null) => void;
  /** `null` when the page withdraws the menu or the connection that offered it ends. */
  readonly onSelectMenu?: (menu: PreviewStreamSelectMenu | null) => void;
  readonly onConnectedChange: (connected: boolean) => void;
  /** The upgrade was refused; refresh access and start a new client. */
  readonly onUnauthorized: () => void;
  readonly onGone?: () => void;
  readonly onHostSetup?: (setup: PreviewStreamHostSetup) => void;
  /** The server's browser cannot start; `reason` says why. */
  readonly onUnavailable?: (reason: string) => void;
}

export interface PreviewStreamClient {
  readonly send: (input: PreviewStreamInput) => boolean;
  readonly setPaused: (paused: boolean) => void;
  /**
   * Changes the frame size cap on the open connection, since reconnecting drops control.
   * False when the server cannot (an older one, or not connected yet): reconnect instead.
   */
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => boolean;
  readonly stop: () => void;
}

function parsePreviewStreamMessage(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string") return null;
  try {
    const message: unknown = JSON.parse(data);
    return typeof message === "object" && message !== null
      ? (message as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function classifyPreviewStreamClose(code: number, opened: boolean) {
  switch (code) {
    case 4404:
      return "gone";
    case PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE:
      return "hostSetup";
    case 1008:
    case 4401:
      return "unauthorized";
    case 1006:
      // Rejected upgrades surface as 1006 before open for both cookies and tickets.
      return opened ? "retry" : "unauthorized";
    default:
      return "retry";
  }
}

function canSendPreviewStreamInput(
  control: PreviewStreamControl | null,
  input: PreviewStreamInput,
): boolean {
  if (!control?.canOperate) return false;
  if (control.controller === "taking-control") {
    return input.type === "dialog" || input.type === "releaseControl";
  }
  return input.type === "takeControl" || control.controller === "you";
}

const ACK_MESSAGE = JSON.stringify({ type: "ack" });
const PAUSE_MESSAGE = JSON.stringify({ type: "pause" });
const RESUME_MESSAGE = JSON.stringify({ type: "resume" });
export function createPreviewStreamClient(
  target: PreviewStreamTarget,
  events: PreviewStreamEvents,
): PreviewStreamClient {
  let paused = target.paused === true;
  let maxWidth = Math.max(1, Math.round(target.maxWidth));
  let maxHeight = Math.max(1, Math.round(target.maxHeight));
  let frameCapSupported = false;
  const streamUrl = () => {
    const query = new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      maxWidth: String(maxWidth),
      maxHeight: String(maxHeight),
    });
    if (target.interactive === false) query.set("interactive", "false");
    if (paused) query.set("paused", "true");
    lastAppearance = target.appearance?.current();
    if (lastAppearance !== undefined) query.set("appearance", lastAppearance);
    return withDeviceHubQuery(`${target.access.wsBase}/ws?${query.toString()}`, target.access);
  };
  let stopped = false;
  let socket: WebSocket | null = null;
  let lastAppearance: PreviewViewerAppearance | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let control: PreviewStreamControl | null = null;
  let fileChooser: string | null = null;
  let selectMenu: string | null = null;
  // Older servers ignore pause; their latest frame paints on resume so an idle page is not stale.
  let pausedFrame: ArrayBuffer | null = null;

  const reportAppearance = () => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const appearance = target.appearance?.current();
    if (appearance === undefined || appearance === lastAppearance) return;
    lastAppearance = appearance;
    socket.send(JSON.stringify({ type: "appearance", appearance }));
  };
  const stopReporting = target.appearance?.subscribe?.(reportAppearance);

  // The server re-offers a picker still open, under a new id, when this viewer reattaches.
  const withdrawFileChooser = () => {
    if (fileChooser === null) return;
    fileChooser = null;
    events.onFileChooser?.(null);
  };
  // A menu's answer only reaches the server session that offered it.
  const withdrawSelectMenu = () => {
    if (selectMenu === null) return;
    selectMenu = null;
    events.onSelectMenu?.(null);
  };

  const handleFileChooserMessage = (
    type: "fileChooser" | "fileChooserClosed",
    payload: Record<string, unknown>,
  ) => {
    if (type === "fileChooserClosed") {
      if (payload.id === fileChooser) withdrawFileChooser();
      return;
    }
    if (!isPreviewStreamFileChooserOffer(payload)) return;
    const { id, multiple, accept } = payload;
    fileChooser = id;
    events.onFileChooser?.({
      multiple,
      accept,
      uploadUrl: previewStreamUploadUrl(target, id),
      credentials: target.access.credentials,
    });
  };

  const handleSelectMenuMessage = (
    type: "selectMenu" | "selectMenuClosed",
    payload: Record<string, unknown>,
  ) => {
    if (type === "selectMenuClosed") {
      if (payload.id === selectMenu) withdrawSelectMenu();
      return;
    }
    if (!isPreviewStreamSelectMenu(payload)) return;
    const { id, options, selectedIndex, x, y, width, height } = payload;
    selectMenu = id;
    events.onSelectMenu?.({ id, options, selectedIndex, x, y, width, height });
  };

  const offerDownload = (payload: Record<string, unknown>) => {
    if (!isPreviewStreamDownloadOffer(payload)) return;
    const { id, fileName, sizeBytes } = payload;
    events.onDownload?.({
      fileName,
      sizeBytes,
      url: previewStreamDownloadUrl(target, id),
    });
  };

  const forwardThreadLinkIntent = (payload: Record<string, unknown>) => {
    const link = Option.getOrNull(decodeThreadLinkIntent(payload));
    if (link && isPreviewStreamThreadLinkHref(link.href)) events.onThreadLinkIntent?.(link);
  };

  const forwardThreadLink = ({ href }: Record<string, unknown>) => {
    if (isPreviewStreamThreadLinkHref(href)) events.onThreadLink?.(href);
  };

  const forwardPopup = ({ tabId }: Record<string, unknown>) => {
    if (typeof tabId === "string") events.onPopup?.(tabId);
  };

  const forwardPointerMessage = (type: "pointer" | "probe", payload: Record<string, unknown>) => {
    if (type === "pointer") {
      if (!isPreviewStreamPointer(payload)) return;
      const { phase, x, y, sequence } = payload;
      events.onPointer?.({ phase, x, y, sequence });
    } else if (isPreviewStreamProbe(payload)) {
      const { x, y, editable } = payload;
      events.onProbe?.({ x, y, editable });
    }
  };

  const receiveFrame = (ws: WebSocket, frame: ArrayBuffer) => {
    failures = 0;
    ws.send(ACK_MESSAGE);
    // An empty message is the server timing the link by its ack.
    if (frame.byteLength === 0) return;
    if (paused) pausedFrame = frame;
    else events.onFrame(frame);
  };

  const receiveViewport = (payload: Record<string, unknown>) => {
    if (!isPreviewStreamViewport(payload)) return;
    const { width, height } = payload;
    failures = 0;
    events.onViewport({ width, height });
  };

  const receiveControl = (payload: Record<string, unknown>) => {
    if (!isPreviewStreamControl(payload)) return;
    const { canOperate, controller, generation, dialog } = payload;
    const nextControl = { canOperate, controller, generation, dialog };
    control = nextControl;
    events.onControl?.(nextControl);
  };

  const receiveClipboard = (payload: Record<string, unknown>) => {
    const { text } = payload;
    if (typeof text === "string") events.onClipboard?.(text);
  };

  const messageHandlers = new Map<string, (payload: Record<string, unknown>) => void>([
    ["fileChooser", (payload) => handleFileChooserMessage("fileChooser", payload)],
    ["fileChooserClosed", (payload) => handleFileChooserMessage("fileChooserClosed", payload)],
    ["selectMenu", (payload) => handleSelectMenuMessage("selectMenu", payload)],
    ["selectMenuClosed", (payload) => handleSelectMenuMessage("selectMenuClosed", payload)],
    ["pointer", (payload) => forwardPointerMessage("pointer", payload)],
    ["probe", (payload) => forwardPointerMessage("probe", payload)],
    ["clipboard", receiveClipboard],
    ["download", offerDownload],
    ["viewport", receiveViewport],
    ["control", receiveControl],
    ["threadLink", forwardThreadLink],
    ["threadLinkIntent", forwardThreadLinkIntent],
    ["popup", forwardPopup],
  ]);

  const dispatchMessage = (payload: Record<string, unknown>) => {
    if (typeof payload.type === "string") messageHandlers.get(payload.type)?.(payload);
  };

  const finishSocketClose = (
    event: CloseEvent,
    opened: boolean,
    hostSetup: PreviewStreamHostSetup | null,
    unavailable: string | null,
  ) => {
    if (event.code === PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE) {
      stopped = true;
      stopReporting?.();
      events.onUnavailable?.(unavailable ?? event.reason);
      return;
    }
    const outcome = classifyPreviewStreamClose(event.code, opened);
    if (outcome === "retry") {
      retryTimer = setTimeout(connect, Math.min(500 * 2 ** failures++, 10_000));
      return;
    }
    stopped = true;
    stopReporting?.();
    switch (outcome) {
      case "gone":
        events.onGone?.();
        break;
      case "hostSetup":
        events.onHostSetup?.(hostSetup ?? decodeHostSetup(parsePreviewStreamMessage(event.reason)));
        break;
      case "unauthorized":
        events.onUnauthorized();
        break;
    }
  };

  const listenToCurrentSocket = <Type extends keyof WebSocketEventMap>(
    ws: WebSocket,
    type: Type,
    listener: (event: WebSocketEventMap[Type]) => void,
  ) => {
    ws.addEventListener(type, (event) => {
      if (socket === ws) listener(event);
    });
  };

  const connect = () => {
    if (stopped) return;
    const connectedPaused = paused;
    frameCapSupported = false;
    const ws = new WebSocket(streamUrl());
    ws.binaryType = "arraybuffer";
    socket = ws;
    let opened = false;
    let hostSetup: PreviewStreamHostSetup | null = null;
    let unavailable: string | null = null;
    listenToCurrentSocket(ws, "open", () => {
      opened = true;
      if (paused !== connectedPaused) ws.send(paused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      reportAppearance();
      events.onConnectedChange(true);
    });
    listenToCurrentSocket(ws, "message", (event) => {
      if (event.data instanceof ArrayBuffer) {
        receiveFrame(ws, event.data);
        return;
      }
      const payload = parsePreviewStreamMessage(event.data);
      if (payload === null) return;
      if (payload.type === "frameCapSupported") {
        frameCapSupported = true;
      } else if (payload.type === "hostSetup") {
        hostSetup = decodeHostSetup(payload);
      } else if (payload.type === "unavailable" && typeof payload.message === "string") {
        unavailable = payload.message;
      } else {
        dispatchMessage(payload);
      }
    });
    listenToCurrentSocket(ws, "close", (event) => {
      socket = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      if (opened) events.onConnectedChange(false);
      if (stopped) return;
      finishSocketClose(event, opened, hostSetup, unavailable);
    });
    ws.addEventListener("error", () => ws.close());
  };

  connect();

  return {
    send: (input) => {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      if (!canSendPreviewStreamInput(control, input)) return false;
      socket.send(JSON.stringify(input));
      return true;
    },
    setPaused: (nextPaused) => {
      if (stopped || paused === nextPaused) return;
      paused = nextPaused;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(nextPaused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      }
      const frame = pausedFrame;
      pausedFrame = null;
      if (!nextPaused && frame) events.onFrame(frame);
    },
    setFrameCap: (nextWidth, nextHeight) => {
      nextWidth = Math.max(1, Math.round(nextWidth));
      nextHeight = Math.max(1, Math.round(nextHeight));
      if (stopped || (nextWidth === maxWidth && nextHeight === maxHeight)) return true;
      maxWidth = nextWidth;
      maxHeight = nextHeight;
      if (socket?.readyState !== WebSocket.OPEN || !frameCapSupported) return false;
      socket.send(JSON.stringify({ type: "frameCap", maxWidth, maxHeight }));
      return true;
    },
    stop: () => {
      if (!stopped) stopReporting?.();
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      const ws = socket;
      socket = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      ws?.close();
    },
  };
}

export interface PreviewFramePainter {
  readonly paint: (jpeg: ArrayBuffer) => void;
  readonly stop: () => void;
}

/** One decode at a time, keeping only the latest waiting frame for slow viewers. */
export function createPreviewFramePainter(
  canvas: HTMLCanvasElement,
  onPainted?: () => void,
): PreviewFramePainter {
  const context = canvas.getContext("2d");
  let stopped = false;
  let decoding = false;
  let waiting: ArrayBuffer | null = null;
  const paintBitmap = (bitmap: ImageBitmap) => {
    if (stopped || !context) {
      bitmap.close();
      return;
    }
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    onPainted?.();
  };
  const draw = (jpeg: ArrayBuffer) => {
    decoding = true;
    void createImageBitmap(new Blob([jpeg], { type: "image/jpeg" }))
      .then(paintBitmap)
      .catch(() => undefined)
      .finally(() => {
        decoding = false;
        const next = waiting;
        waiting = null;
        if (next && !stopped) draw(next);
      });
  };
  return {
    paint: (jpeg) => {
      if (stopped) return;
      if (decoding) waiting = jpeg;
      else draw(jpeg);
    },
    stop: () => {
      stopped = true;
      waiting = null;
    },
  };
}

const decodeHostSetup = (message: Record<string, unknown> | null): PreviewStreamHostSetup =>
  Option.getOrElse(decodeHostSetupPayload(message), () => ({
    need: "sandbox",
    command: "sudo npx t3 browser setup",
  }));

export const previewStreamHostSetupMessage = (
  setup: PreviewStreamHostSetup,
  resolve: M = mSource,
) =>
  setup.need === "sandbox"
    ? resolve(
        msg(
          "This server's host blocks the sandbox its browser runs in. Run this once on the host, then try again:",
        ),
      )
    : resolve(
        msg(
          "This server's host is missing libraries its browser needs. Run this once on the host, then try again:",
        ),
      );
