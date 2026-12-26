// oxlint-disable effecttsgo/node-builtin-import -- Bridges Playwright's WebSocket transport to the desktop's fds.
/** Playwright needs a CDP WebSocket; the secret loopback endpoint relays desktop debugger frames over bootstrap fds. */
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import {
  DESKTOP_BROWSER_DOWNLOAD_MAX_BYTES,
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  DesktopBrowserTransportError,
  type DesktopBrowserEvent as DesktopBrowserEventType,
  type DesktopBrowserCommand as DesktopBrowserCommandType,
  DESKTOP_BROWSER_INPUT_SOURCE_PARAM,
} from "@t3tools/contracts/desktopBrowser";
import type {
  PreviewViewportSetting,
  PreviewThreadLinkIntent,
  PreviewZoomFactor,
} from "@t3tools/contracts/preview";
import type {
  PreviewAutomationLoadError,
  PreviewAutomationProfiles,
} from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as ServerConfig from "../config.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const decodeEvent = Schema.decodeUnknownEffect(DesktopBrowserEvent);
const decodeCdpEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.String,
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const decodeTabKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(DesktopBrowserCommand));

export interface DesktopTabKey {
  readonly threadId: string;
  readonly tabId: string;
  readonly desktopHostId?: string | undefined;
}

const keyOf = ({ threadId, tabId, desktopHostId = "local" }: DesktopTabKey) =>
  JSON.stringify([desktopHostId, threadId, tabId]);

export class DesktopBrowserChannel extends Context.Service<
  DesktopBrowserChannel,
  {
    readonly available: boolean;
    readonly resolveUrl: (input: {
      readonly desktopHostId: string;
      readonly threadId: string;
      readonly url: string;
    }) => Effect.Effect<string | null>;
    readonly getProfiles: (input: {
      readonly threadId: string;
      readonly agentSessionId: string;
      readonly desktopHostId?: string;
    }) => Effect.Effect<
      | (PreviewAutomationProfiles & {
          readonly desktopHostId: string;
          readonly supportsNativeRoots: boolean;
        })
      | null
    >;
    readonly subscribeCommands: (
      owner: string,
      desktopHostId: string,
    ) => Stream.Stream<DesktopBrowserCommandType, DesktopBrowserTransportError>;
    readonly receiveEvent: (
      owner: string,
      desktopHostId: string,
      event: DesktopBrowserEventType,
    ) => Effect.Effect<void, DesktopBrowserTransportError>;
    /** Subscribe before checking so concurrent attaches cannot be missed. */
    readonly awaitAttached: (key: DesktopTabKey, timeout: Duration.Input) => Effect.Effect<boolean>;
    readonly detached: Stream.Stream<DesktopTabKey>;
    readonly dormant: Stream.Stream<
      DesktopTabKey & { readonly rootId?: string; readonly popupId?: string }
    >;
    readonly attached: Stream.Stream<DesktopTabKey>;
    /** Authenticated host registrations, including hosts already connected at subscription. */
    readonly connectedHosts: Stream.Stream<string>;
    readonly isAttached: (key: DesktopTabKey) => Effect.Effect<boolean>;
    /** Whether a desktop window draws the tab on screen, which no streamed viewer counts. */
    readonly isShown: (key: DesktopTabKey, ifUnknown?: boolean) => boolean;
    /** Whether the desktop app itself records the tab, which it can do while the tab is hidden. */
    readonly isRecording: (key: DesktopTabKey) => boolean;
    /** Resolves true once the tab is shown, or false on timeout. */
    readonly awaitShown: (key: DesktopTabKey, timeout: Duration.Input) => Effect.Effect<boolean>;
    /** A load failure the desktop saw, possibly before the server connected to the tab. */
    readonly loadFailure: (key: DesktopTabKey) => PreviewAutomationLoadError | undefined;
    /** Synchronous registry lookup so presentation and tab registration cannot interleave. */
    readonly isPresented: (key: DesktopTabKey) => boolean;
    readonly awaitPresented: (
      key: DesktopTabKey,
      timeout: Duration.Input,
    ) => Effect.Effect<boolean>;
    readonly isRendering: (key: DesktopTabKey) => boolean;
    readonly presentations: Stream.Stream<DesktopTabKey>;
    readonly popups: Stream.Stream<
      DesktopTabKey & { readonly popupId: string; readonly url: string }
    >;
    readonly closedPopups: Stream.Stream<DesktopTabKey & { readonly popupId: string }>;
    /** Checks the native registry without changing the window or requiring its announcement. */
    readonly probePopup: (
      key: DesktopTabKey,
      popupId: string,
    ) => Effect.Effect<boolean, DesktopBrowserTransportError>;
    readonly closedRoots: Stream.Stream<DesktopTabKey & { readonly rootId: string }>;
    readonly probeRoot: (
      key: DesktopTabKey,
      rootId: string,
    ) => Effect.Effect<boolean, DesktopBrowserTransportError>;
    readonly reconcileRoots: (desktopHostId: string, serverEpoch: string) => Effect.Effect<void>;
    readonly createRoot: (
      key: DesktopTabKey,
      input: {
        readonly serverEpoch: string;
        readonly profileId: string;
        readonly url: string;
        readonly viewport?: PreviewViewportSetting;
      },
    ) => Effect.Effect<string, DesktopBrowserTransportError>;
    readonly acceptRoot: (
      key: DesktopTabKey,
      rootId: string,
    ) => Effect.Effect<void, DesktopBrowserTransportError>;
    readonly publishRoot: (
      key: DesktopTabKey,
      rootId: string,
    ) => Effect.Effect<void, DesktopBrowserTransportError>;
    readonly closeRoot: (
      key: DesktopTabKey,
      rootId: string,
      options?: { readonly discardIfOffline?: boolean },
    ) => Effect.Effect<"closed" | "discarded", DesktopBrowserTransportError>;
    /** Ends offline ownership; reconnect reconciliation destroys the relinquished native page. */
    readonly discardRoot: (key: DesktopTabKey, rootId: string) => Effect.Effect<void>;
    /** Discards this creation attempt before its tab is published; a page cannot veto it. */
    readonly cancelRootCreation: (key: DesktopTabKey, rootId: string) => Effect.Effect<void>;
    readonly bindPopup: (
      key: DesktopTabKey,
      input: { readonly popupId: string; readonly openerTabId: string },
    ) => Effect.Effect<void, DesktopBrowserTransportError>;
    readonly closePopup: (
      key: DesktopTabKey,
      popupId: string,
    ) => Effect.Effect<void, DesktopBrowserTransportError>;
    /** Keeps a native guest paintable until the matching lease is released. */
    readonly surface: (
      key: DesktopTabKey,
      input: {
        readonly leaseId: string;
        readonly action: "acquire" | "release";
        readonly viewport?: PreviewViewportSetting;
        readonly viewportSize?: { readonly width: number; readonly height: number };
        readonly zoomFactor?: PreviewZoomFactor;
        readonly timeoutMs?: number;
      },
      timeoutMs?: number,
    ) => Effect.Effect<
      { readonly width: number; readonly height: number } | null,
      DesktopBrowserTransportError
    >;
    readonly endpoint: (key: DesktopTabKey) => Effect.Effect<string, never, Scope.Scope>;
    readonly openThreadLink: (
      key: DesktopTabKey,
      href: string,
      intent?: PreviewThreadLinkIntent["intent"],
    ) => Effect.Effect<void>;
    readonly pointer: (
      key: DesktopTabKey,
      pointer: { readonly phase: "move" | "click"; readonly x: number; readonly y: number },
    ) => Effect.Effect<void>;
    readonly viewerSize: (
      key: DesktopTabKey,
      size: { readonly width: number; readonly height: number } | null,
    ) => Effect.Effect<void>;
    /** Never fails. A failed write means a broken channel; the next backend starts with no turns. */
    readonly turn: (threadId: string, active: boolean) => Effect.Effect<void>;
  }
>()("t3/preview/DesktopBrowserChannel") {}

export const makeFromInput = Effect.fn("DesktopBrowserChannel.makeFromInput")(function* <
  E = never,
>(local?: {
  readonly input: Stream.Stream<Uint8Array, Error>;
  readonly writeLine: (line: string) => Effect.Effect<void, E>;
}) {
  const changes = yield* PubSub.unbounded<{ key: DesktopTabKey; attached: boolean }>();
  // Missing reports protect desktop tabs until the renderer explicitly marks them hidden.
  const shownTabs = new Map<string, boolean>();
  const recordingTabs = new Set<string>();
  const shownReports = yield* PubSub.unbounded<string>();
  const loadFailures = new Map<string, PreviewAutomationLoadError>();
  const attachedTabs = new Map<
    string,
    DesktopTabKey & { supportsNativeSurface: boolean; presented: boolean; rendering: boolean }
  >();
  const presentations = yield* PubSub.unbounded<DesktopTabKey>();
  const connectedHosts = yield* PubSub.unbounded<string>();
  const popups = yield* PubSub.unbounded<
    DesktopTabKey & { readonly popupId: string; readonly url: string }
  >();
  const closedPopups = yield* PubSub.unbounded<DesktopTabKey & { readonly popupId: string }>();
  const closedRoots = yield* PubSub.unbounded<DesktopTabKey & { readonly rootId: string }>();
  const dormant = yield* PubSub.unbounded<
    DesktopTabKey & { readonly rootId?: string; readonly popupId?: string }
  >();
  const roots = new Map<
    string,
    {
      readonly key: DesktopTabKey;
      readonly rootId: string;
      readonly requestId: string;
      readonly profileId: string;
      accepted: boolean;
      published: boolean;
    }
  >();
  const rootCreateRequests = new Map<
    string,
    {
      readonly key: DesktopTabKey;
      readonly profileId: string;
      acknowledged: boolean;
      created: boolean;
      active: boolean;
      readonly deferred: Deferred.Deferred<string, DesktopBrowserTransportError>;
    }
  >();
  const rootAcceptRequests = new Map<
    string,
    {
      readonly key: DesktopTabKey;
      readonly rootId: string;
      readonly profileId: string;
      readonly deferred: Deferred.Deferred<void, DesktopBrowserTransportError>;
    }
  >();
  // Creation can finish after its caller times out or disconnects. Cancel that exact attempt.
  const abandonedRootRequests = new Map<
    string,
    { readonly key: DesktopTabKey; readonly profileId: string }
  >();
  const popupAnnouncements = new Map<
    string,
    DesktopTabKey & { readonly popupId: string; readonly url: string }
  >();
  const popupIdOf = (key: DesktopTabKey, popupId: string) => JSON.stringify([keyOf(key), popupId]);
  const nativeIdOf = (key: DesktopTabKey, kind: "popup" | "root", nativeId: string) =>
    JSON.stringify([keyOf(key), kind, nativeId]);
  // Native vetoes survive a dropped connection. A transport retry is the same close attempt.
  const nativeProbeRequests = new Map<
    string,
    {
      readonly key: DesktopTabKey;
      readonly kind: "popup" | "root";
      readonly nativeId: string;
      readonly deferred: Deferred.Deferred<boolean, DesktopBrowserTransportError>;
    }
  >();
  const nativeCloseAttempts = new Map<string, string>();
  const canceledNativeCloses = new Set<string>();
  const nativeCloseRequests = new Map<
    string,
    {
      readonly key: DesktopTabKey;
      readonly requestId: string;
      readonly deferred: Deferred.Deferred<void, DesktopBrowserTransportError>;
    }
  >();
  const profileRequests = new Map<
    string,
    Deferred.Deferred<
      (PreviewAutomationProfiles & { readonly supportsNativeRoots: boolean }) | null
    >
  >();
  /** CDP frames from the desktop, per tab, for the endpoint connected to it. */
  const inbound = new Map<string, Queue.Queue<string>>();
  const writeLock = yield* Semaphore.make(1);

  const localAvailable = local !== undefined;
  const hosts = new Map<
    string,
    { owner: string; queue: Queue.Queue<DesktopBrowserCommandType>; lock: Semaphore.Semaphore }
  >();
  const profileOwners = new Map<string, string>();
  const urlRequests = new Map<
    string,
    { desktopHostId: string; deferred: Deferred.Deferred<string | null> }
  >();
  const downloadDirectories = new Map<string, string>();
  const downloadOffsets = new Map<string, Map<string, number>>();
  const completedDownloads = new Map<string, Set<string>>();
  const failedDownloads = new Map<string, Set<string>>();
  const surfaceRequests = new Map<
    string,
    {
      key: DesktopTabKey;
      deferred: Deferred.Deferred<
        { readonly width: number; readonly height: number } | null,
        DesktopBrowserTransportError
      >;
    }
  >();

  const command = (
    message: DesktopBrowserCommandType | (() => DesktopBrowserCommandType),
    desktopHostId = "local",
  ) => {
    // Evaluate inventory snapshots at dispatch, behind the local write lock,
    // so a newer creation cannot overtake an older reconciliation snapshot.
    const currentMessage = () => (typeof message === "function" ? message() : message);
    if (desktopHostId !== "local") {
      const host = hosts.get(desktopHostId);
      return host
        ? Effect.suspend(() => Queue.offer(host.queue, currentMessage()).pipe(Effect.asVoid))
        : Effect.void;
    }
    if (local === undefined) return Effect.void;
    return writeLock.withPermits(1)(
      Effect.suspend(() =>
        encodeCommand(currentMessage()).pipe(
          Effect.flatMap((line) => local.writeLine(`${line}\n`)),
          Effect.catchCause((cause) =>
            Effect.logWarning("desktop browser command failed", { cause }),
          ),
        ),
      ),
    );
  };

  const failSurfaceRequests = (id: string) =>
    Effect.forEach(
      [...surfaceRequests.values()].filter((pending) => keyOf(pending.key) === id),
      (pending) =>
        Deferred.fail(
          pending.deferred,
          new DesktopBrowserTransportError({ reason: "guest-unavailable" }),
        ),
      { discard: true },
    );

  const handleEvent = (
    desktopHostId: string,
    event: DesktopBrowserEventType,
  ): Effect.Effect<void, DesktopBrowserTransportError> => {
    if (event.type === "resolvedUrl") {
      const pending = urlRequests.get(event.requestId);
      return pending?.desktopHostId === desktopHostId
        ? Deferred.succeed(pending.deferred, event.url).pipe(Effect.asVoid)
        : Effect.void;
    }
    if (event.type === "profiles") {
      const pending = profileRequests.get(event.requestId);
      return pending && profileOwners.get(event.requestId) === desktopHostId
        ? Deferred.succeed(
            pending,
            event.profiles === null
              ? null
              : { ...event.profiles, supportsNativeRoots: event.supportsNativeRoots === true },
          ).pipe(Effect.asVoid)
        : Effect.void;
    }
    const key = { threadId: event.threadId, tabId: event.tabId, desktopHostId };
    const id = keyOf(key);
    if (event.type === "rootCreated") {
      const pending = rootCreateRequests.get(event.requestId);
      const abandoned = abandonedRootRequests.get(event.requestId);
      if (pending?.active && keyOf(pending.key) === id && pending.profileId === event.profileId) {
        pending.acknowledged = true;
        if (event.rootId === null || event.reason)
          return Deferred.fail(
            pending.deferred,
            new DesktopBrowserTransportError({ reason: event.reason ?? "guest-unavailable" }),
          ).pipe(Effect.asVoid);
        pending.created = true;
        roots.set(id, {
          key,
          rootId: event.rootId,
          requestId: event.requestId,
          profileId: event.profileId,
          accepted: false,
          published: false,
        });
        return Deferred.succeed(pending.deferred, event.rootId).pipe(Effect.asVoid);
      }
      if (abandoned && keyOf(abandoned.key) === id && abandoned.profileId === event.profileId) {
        if (event.rootId === null) abandonedRootRequests.delete(event.requestId);
        else
          return command(
            {
              type: "cancelRootCreation",
              threadId: key.threadId,
              tabId: key.tabId,
              requestId: event.requestId,
              profileId: event.profileId,
            },
            desktopHostId,
          );
      }
      return Effect.void;
    }
    if (event.type === "rootAccepted") {
      const pending = rootAcceptRequests.get(event.requestId);
      const root = roots.get(id);
      if (
        !pending ||
        keyOf(pending.key) !== id ||
        pending.rootId !== event.rootId ||
        pending.profileId !== event.profileId ||
        root?.rootId !== event.rootId ||
        root.requestId !== event.requestId ||
        root.profileId !== event.profileId
      )
        return Effect.void;
      if (!event.accepted)
        return Deferred.fail(
          pending.deferred,
          new DesktopBrowserTransportError({ reason: "guest-unavailable" }),
        ).pipe(Effect.asVoid);
      root.accepted = true;
      return Deferred.succeed(pending.deferred, undefined).pipe(Effect.asVoid);
    }
    if (event.type === "surfaceReady") {
      const pending = surfaceRequests.get(event.requestId);
      if (!pending || keyOf(pending.key) !== id) return Effect.void;
      return (
        event.reason
          ? Deferred.fail(
              pending.deferred,
              new DesktopBrowserTransportError({ reason: event.reason }),
            )
          : Deferred.succeed(pending.deferred, event.viewport)
      ).pipe(Effect.asVoid);
    }
    switch (event.type) {
      case "loadFailed":
        loadFailures.set(id, {
          url: event.url.slice(0, 2048),
          code: event.code,
          description: event.description,
        });
        return Effect.void;
      case "shown":
        shownTabs.set(id, event.shown);
        return event.shown ? PubSub.publish(shownReports, id).pipe(Effect.asVoid) : Effect.void;
      case "recording":
        if (event.recording) recordingTabs.add(id);
        else recordingTabs.delete(id);
        return Effect.void;
      case "dormant": {
        if (event.rootId !== undefined) {
          const root = roots.get(id);
          if (!root || root.rootId !== event.rootId || !root.published) return Effect.void;
          roots.delete(id);
        }
        if (event.popupId !== undefined) {
          for (const [announcementId, popup] of popupAnnouncements) {
            if (
              popup.popupId === event.popupId &&
              (popup.desktopHostId ?? "local") === desktopHostId
            )
              popupAnnouncements.delete(announcementId);
          }
        }
        return PubSub.publish(dormant, {
          ...key,
          ...(event.rootId === undefined ? {} : { rootId: event.rootId }),
          ...(event.popupId === undefined ? {} : { popupId: event.popupId }),
        }).pipe(Effect.asVoid);
      }
      case "rootPresence":
      case "popupPresence": {
        const kind = event.type === "rootPresence" ? "root" : "popup";
        const nativeId = event.type === "rootPresence" ? event.rootId : event.popupId;
        const pending = nativeProbeRequests.get(event.requestId);
        if (
          !pending ||
          keyOf(pending.key) !== id ||
          pending.kind !== kind ||
          pending.nativeId !== nativeId
        )
          return Effect.void;
        nativeProbeRequests.delete(event.requestId);
        if (!event.present) {
          const closeId = nativeIdOf(key, kind, nativeId);
          nativeCloseAttempts.delete(closeId);
          canceledNativeCloses.delete(closeId);
          if (kind === "popup") popupAnnouncements.delete(popupIdOf(key, nativeId));
          else if (roots.get(id)?.rootId === nativeId) roots.delete(id);
          const closing = nativeCloseRequests.get(closeId);
          nativeCloseRequests.delete(closeId);
          return (closing ? Deferred.succeed(closing.deferred, undefined) : Effect.void).pipe(
            Effect.andThen(Deferred.succeed(pending.deferred, false)),
            Effect.asVoid,
          );
        }
        return Deferred.succeed(pending.deferred, true).pipe(Effect.asVoid);
      }
      case "threadLink":
      case "threadLinkIntent":
        return Effect.void;
      case "popupCreated": {
        // A bound child outlives its source window and may re-announce on reconnect.
        if (
          !attachedTabs.has(id) &&
          !(event.boundTabId && attachedTabs.has(keyOf({ ...key, tabId: event.boundTabId })))
        )
          return Effect.void;
        const popup = { ...key, popupId: event.popupId, url: event.url };
        popupAnnouncements.set(popupIdOf(key, event.popupId), popup);
        return PubSub.publish(popups, popup).pipe(Effect.asVoid);
      }
      case "rootCloseCanceled":
      case "popupCloseCanceled": {
        const id =
          event.type === "popupCloseCanceled"
            ? nativeIdOf(key, "popup", event.popupId)
            : nativeIdOf(key, "root", event.rootId);
        if (nativeCloseAttempts.get(id) !== event.requestId) return Effect.void;
        nativeCloseAttempts.delete(id);
        const pending = nativeCloseRequests.get(id);
        if (pending) nativeCloseRequests.delete(id);
        else canceledNativeCloses.add(id);
        return pending
          ? Deferred.fail(
              pending.deferred,
              new DesktopBrowserTransportError({ reason: "close-canceled" }),
            ).pipe(Effect.asVoid)
          : Effect.void;
      }
      case "rootClosed":
      case "popupClosed": {
        const closeId =
          event.type === "popupClosed"
            ? nativeIdOf(key, "popup", event.popupId)
            : nativeIdOf(key, "root", event.rootId);
        if (event.type === "rootClosed" && roots.get(id)?.rootId !== event.rootId)
          return Effect.void;
        if (event.type === "popupClosed") popupAnnouncements.delete(popupIdOf(key, event.popupId));
        else if (roots.get(id)?.rootId === event.rootId) roots.delete(id);
        nativeCloseAttempts.delete(closeId);
        canceledNativeCloses.delete(closeId);
        const pending = nativeCloseRequests.get(closeId);
        nativeCloseRequests.delete(closeId);
        return (pending ? Deferred.succeed(pending.deferred, undefined) : Effect.void).pipe(
          Effect.andThen(
            event.type === "popupClosed"
              ? PubSub.publish(closedPopups, { ...key, popupId: event.popupId })
              : PubSub.publish(closedRoots, { ...key, rootId: event.rootId }),
          ),
          Effect.asVoid,
        );
      }
      case "presentation": {
        const tab = attachedTabs.get(id);
        if (!tab || tab.presented === event.presented) return Effect.void;
        tab.presented = event.presented;
        return PubSub.publish(presentations, key).pipe(Effect.asVoid);
      }
      case "rendering": {
        const tab = attachedTabs.get(id);
        if (!tab || tab.rendering === event.active) return Effect.void;
        tab.rendering = event.active;
        return PubSub.publish(presentations, key).pipe(Effect.asVoid);
      }
      case "download": {
        const directory = downloadDirectories.get(id);
        const offsets = downloadOffsets.get(id) ?? new Map<string, number>();
        const offset = offsets.get(event.guid) ?? 0;
        // A remote host may only write the current connection's download, in
        // the directory requested by Playwright, with bounded ordered chunks.
        const bytes = Buffer.from(event.data, "base64");
        if (
          !directory ||
          failedDownloads.get(id)?.has(event.guid) ||
          !attachedTabs.has(id) ||
          !/^[a-zA-Z0-9-]{1,128}$/.test(event.guid) ||
          event.offset !== offset ||
          bytes.toString("base64") !== event.data ||
          offset + bytes.length > DESKTOP_BROWSER_DOWNLOAD_MAX_BYTES
        ) {
          return Effect.fail(
            new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
          );
        }
        return Effect.tryPromise({
          try: async () => {
            await NodeFSP.mkdir(directory, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(directory, event.guid), bytes, {
              flag: offset === 0 ? "w" : "a",
            });
            if (event.done) {
              offsets.delete(event.guid);
              const completed = completedDownloads.get(id) ?? new Set<string>();
              completed.add(event.guid);
              completedDownloads.set(id, completed);
            } else offsets.set(event.guid, offset + bytes.length);
            downloadOffsets.set(id, offsets);
          },
          catch: () => new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
        });
      }
      case "cdp": {
        const queue = inbound.get(id);
        if (!queue) return Effect.void;
        const decoded = decodeCdpEvent(event.message);
        if (
          desktopHostId !== "local" &&
          Option.isSome(decoded) &&
          decoded.value.method === "Browser.downloadProgress" &&
          decoded.value.params?.state === "completed"
        ) {
          const guid = decoded.value.params.guid;
          if (typeof guid !== "string" || !completedDownloads.get(id)?.has(guid)) {
            return Queue.offer(
              queue,
              encodeJson({
                ...decoded.value,
                params: { ...decoded.value.params, state: "canceled" },
              }),
            ).pipe(Effect.asVoid);
          }
        }
        return Queue.offer(queue, event.message).pipe(Effect.asVoid);
      }
      case "attached": {
        // A replacement or re-announcement must not inherit the previous guest's capability or lease.
        const pending = failSurfaceRequests(id);
        attachedTabs.set(id, {
          ...key,
          supportsNativeSurface: event.supportsNativeSurface === true,
          presented: event.presented === true,
          rendering: event.rendering === true,
        });
        return pending.pipe(
          Effect.andThen(PubSub.publish(changes, { key, attached: true })),
          Effect.andThen(PubSub.publish(presentations, key)),
          Effect.asVoid,
        );
      }
      case "detached": {
        attachedTabs.delete(id);
        shownTabs.delete(id);
        recordingTabs.delete(id);
        loadFailures.delete(id);
        downloadDirectories.delete(id);
        downloadOffsets.delete(id);
        completedDownloads.delete(id);
        failedDownloads.delete(id);
        const queue = inbound.get(id);
        return failSurfaceRequests(id).pipe(
          Effect.andThen(queue ? Queue.shutdown(queue) : Effect.void),
          Effect.andThen(PubSub.publish(changes, { key, attached: false })),
          Effect.andThen(PubSub.publish(presentations, key)),
          Effect.asVoid,
        );
      }
    }
  };

  const probeNative = Effect.fn("DesktopBrowserChannel.probeNative")(function* (
    key: DesktopTabKey,
    kind: "popup" | "root",
    nativeId: string,
  ) {
    const desktopHostId = key.desktopHostId ?? "local";
    if (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId))
      return yield* new DesktopBrowserTransportError({ reason: "host-unavailable" });
    const requestId = NodeCrypto.randomUUID();
    const deferred = yield* Deferred.make<boolean, DesktopBrowserTransportError>();
    nativeProbeRequests.set(requestId, { key, kind, nativeId, deferred });
    return yield* command(
      kind === "root"
        ? {
            type: "probeRoot",
            threadId: key.threadId,
            tabId: key.tabId,
            rootId: nativeId,
            requestId,
          }
        : {
            type: "probePopup",
            threadId: key.threadId,
            tabId: key.tabId,
            popupId: nativeId,
            requestId,
          },
      desktopHostId,
    ).pipe(
      Effect.andThen(Deferred.await(deferred)),
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" })),
      }),
      Effect.ensuring(Effect.sync(() => nativeProbeRequests.delete(requestId))),
    );
  });

  const releaseHost = Effect.fn("DesktopBrowserChannel.releaseHost")(function* (
    desktopHostId: string,
  ) {
    for (const [requestId, pending] of nativeProbeRequests)
      if (pending.key.desktopHostId === desktopHostId) {
        nativeProbeRequests.delete(requestId);
        yield* Deferred.fail(
          pending.deferred,
          new DesktopBrowserTransportError({ reason: "host-unavailable" }),
        );
      }
    for (const [requestId, pending] of rootAcceptRequests)
      if ((pending.key.desktopHostId ?? "local") === desktopHostId) {
        rootAcceptRequests.delete(requestId);
        yield* Deferred.fail(
          pending.deferred,
          new DesktopBrowserTransportError({ reason: "host-unavailable" }),
        );
      }
    for (const [requestId, pending] of rootCreateRequests)
      if ((pending.key.desktopHostId ?? "local") === desktopHostId) {
        if (pending.acknowledged) continue;
        pending.active = false;
        rootCreateRequests.delete(requestId);
        abandonedRootRequests.set(requestId, { key: pending.key, profileId: pending.profileId });
        yield* Deferred.fail(
          pending.deferred,
          new DesktopBrowserTransportError({ reason: "host-unavailable" }),
        );
      }
    for (const [id, pending] of nativeCloseRequests)
      if (pending.key.desktopHostId === desktopHostId) {
        // A replacement connection must never join its predecessor's failed acknowledgment.
        nativeCloseRequests.delete(id);
        yield* Deferred.fail(
          pending.deferred,
          new DesktopBrowserTransportError({ reason: "host-unavailable" }),
        );
      }
    for (const [id, popup] of popupAnnouncements)
      if (popup.desktopHostId === desktopHostId) popupAnnouncements.delete(id);
    for (const id of loadFailures.keys()) {
      const key = decodeTabKey(id);
      if (Option.isSome(key) && key.value[0] === desktopHostId) loadFailures.delete(id);
    }
    for (const key of attachedTabs.values()) {
      if (key.desktopHostId === desktopHostId) {
        yield* handleEvent(desktopHostId, {
          type: "detached",
          threadId: key.threadId,
          tabId: key.tabId,
        });
      }
    }
    for (const pending of urlRequests.values()) {
      if (pending.desktopHostId === desktopHostId) yield* Deferred.succeed(pending.deferred, null);
    }
    for (const [requestId, host] of profileOwners) {
      const pending = profileRequests.get(requestId);
      if (host === desktopHostId && pending) yield* Deferred.succeed(pending, null);
    }
  });

  if (local !== undefined) {
    yield* local.input.pipe(
      Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
      Stream.mapEffect((value) => decodeEvent(value).pipe(Effect.option)),
      Stream.runForEach((decoded) =>
        Option.isSome(decoded) ? handleEvent("local", decoded.value) : Effect.void,
      ),
      Effect.catchCause((cause) => Effect.logWarning("desktop browser channel stopped", { cause })),
      Effect.ensuring(
        Effect.sync(() => {
          for (const id of shownTabs.keys()) {
            const key = decodeTabKey(id);
            if (Option.isSome(key) && key.value[0] === "local") shownTabs.delete(id);
          }
          for (const id of recordingTabs) {
            const key = decodeTabKey(id);
            if (Option.isSome(key) && key.value[0] === "local") recordingTabs.delete(id);
          }
          for (const id of loadFailures.keys()) {
            const key = decodeTabKey(id);
            if (Option.isSome(key) && key.value[0] === "local") loadFailures.delete(id);
          }
        }),
      ),
      Effect.forkScoped,
    );
  }

  const relayFrame = (key: DesktopTabKey, message: string) => {
    let inputSource: "viewer" | undefined;
    if (
      message.includes(DESKTOP_BROWSER_INPUT_SOURCE_PARAM) ||
      (key.desktopHostId && key.desktopHostId !== "local")
    ) {
      try {
        const frame = JSON.parse(message) as {
          method?: string;
          params?: Record<string, unknown>;
        };
        if (frame.method?.startsWith("Input.") && frame.params) {
          if (frame.params[DESKTOP_BROWSER_INPUT_SOURCE_PARAM] === "viewer") inputSource = "viewer";
          if (DESKTOP_BROWSER_INPUT_SOURCE_PARAM in frame.params) {
            delete frame.params[DESKTOP_BROWSER_INPUT_SOURCE_PARAM];
            message = JSON.stringify(frame);
          }
        }
        if (
          key.desktopHostId &&
          key.desktopHostId !== "local" &&
          frame.method === "Browser.setDownloadBehavior"
        ) {
          const directory = frame.params?.downloadPath;
          if (
            typeof directory === "string" &&
            NodePath.isAbsolute(directory) &&
            frame.params?.behavior !== "deny"
          ) {
            downloadDirectories.set(keyOf(key), directory);
          } else downloadDirectories.delete(keyOf(key));
        }
      } catch {
        /* Malformed CDP frames are handled by the desktop relay. */
      }
    }
    return command(
      {
        type: "cdp",
        threadId: key.threadId,
        tabId: key.tabId,
        message,
        ...(inputSource ? { inputSource } : {}),
      },
      key.desktopHostId,
    );
  };

  const endpoint = Effect.fn("DesktopBrowserChannel.endpoint")(function* (key: DesktopTabKey) {
    const id = keyOf(key);
    const secret = NodeCrypto.randomBytes(24).toString("base64url");
    const server = yield* NodeSocketServer.makeWebSocket({
      host: "127.0.0.1",
      port: 0,
      path: `/${secret}`,
    }).pipe(Effect.orDie);
    const queue = yield* Queue.unbounded<string>();
    inbound.set(id, queue);
    // A detach before this registration shut down no queue, so check again.
    if (!attachedTabs.has(id)) {
      inbound.delete(id);
      return yield* Effect.die("The desktop tab detached before the server connected.");
    }
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (inbound.get(id) === queue) {
          inbound.delete(id);
          downloadDirectories.delete(id);
        }
        yield* Queue.shutdown(queue);
        yield* command(
          { type: "release", threadId: key.threadId, tabId: key.tabId },
          key.desktopHostId,
        );
      }),
    );
    // The relay serves one Playwright connection; a second would see the first's sessions.
    let connected = false;
    yield* server
      .run((socket) =>
        Effect.gen(function* () {
          if (connected) return;
          connected = true;
          const writer = yield* socket.writer;
          const reader = yield* socket.reader;
          // A detach shuts the queue down. Ending here closes the socket, so Playwright's
          // pending commands fail instead of waiting forever for the tab to answer.
          const toPlaywright = Stream.fromQueue(queue).pipe(
            Stream.runForEach((message) => writer.write(message)),
            Effect.exit,
          );
          const decoder = new TextDecoder();
          const toDesktop = reader.pull.pipe(
            Effect.flatMap((frames) =>
              Effect.forEach(
                frames,
                (frame) =>
                  relayFrame(key, typeof frame === "string" ? frame : decoder.decode(frame)),
                { discard: true },
              ),
            ),
            Effect.forever,
          );
          return yield* Effect.raceFirst(toPlaywright, toDesktop);
        }).pipe(Effect.scoped, Effect.ignore),
      )
      .pipe(Effect.forkScoped);
    const address = server.address;
    if (address._tag !== "InetAddressV4") return yield* Effect.die("Unexpected relay address.");
    return `ws://127.0.0.1:${address.port}/${secret}`;
  });

  const isShown = (key: DesktopTabKey, ifUnknown = true) => shownTabs.get(keyOf(key)) ?? ifUnknown;
  const isPresented = (key: DesktopTabKey) => attachedTabs.get(keyOf(key))?.presented === true;

  const discardRoot = (key: DesktopTabKey, rootId: string) =>
    Effect.suspend(() => {
      const root = roots.get(keyOf(key));
      if (root?.rootId !== rootId) return Effect.void;
      roots.delete(keyOf(key));
      const id = nativeIdOf(key, "root", rootId);
      nativeCloseAttempts.delete(id);
      canceledNativeCloses.delete(id);
      return command(
        { type: "discardRoot", threadId: key.threadId, tabId: key.tabId, rootId },
        key.desktopHostId,
      );
    });

  const closeNative = Effect.fnUntraced(function* (
    key: DesktopTabKey,
    kind: "popup" | "root",
    nativeId: string,
  ) {
    const desktopHostId = key.desktopHostId ?? "local";
    const id = nativeIdOf(key, kind, nativeId);
    if (canceledNativeCloses.delete(id))
      return yield* new DesktopBrowserTransportError({ reason: "close-canceled" });
    const requestId = nativeCloseAttempts.get(id) ?? NodeCrypto.randomUUID();
    nativeCloseAttempts.set(id, requestId);
    if (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId))
      return yield* new DesktopBrowserTransportError({ reason: "host-unavailable" });
    const pending = nativeCloseRequests.get(id);
    if (pending) return yield* Deferred.await(pending.deferred);
    const deferred = yield* Deferred.make<void, DesktopBrowserTransportError>();
    const request = { key, requestId, deferred };
    nativeCloseRequests.set(id, request);
    return yield* command(
      {
        threadId: key.threadId,
        tabId: key.tabId,
        requestId,
        ...(kind === "popup"
          ? { type: "closePopup" as const, popupId: nativeId }
          : { type: "closeRoot" as const, rootId: nativeId }),
      },
      desktopHostId,
    ).pipe(
      Effect.andThen(Deferred.await(deferred)),
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" })),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (nativeCloseRequests.get(id) === request) nativeCloseRequests.delete(id);
        }).pipe(
          Effect.andThen(
            Deferred.fail(
              deferred,
              new DesktopBrowserTransportError({ reason: "host-unavailable" }),
            ),
          ),
        ),
      ),
    );
  });

  return DesktopBrowserChannel.of({
    get available() {
      return localAvailable || hosts.size > 0;
    },
    subscribeCommands: (owner, desktopHostId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (desktopHostId === "local" || hosts.has(desktopHostId)) {
            return yield* new DesktopBrowserTransportError({ reason: "host-unavailable" });
          }
          const queue = yield* Queue.unbounded<DesktopBrowserCommandType>();
          const lock = yield* Semaphore.make(1);
          const host = { owner, queue, lock };
          hosts.set(desktopHostId, host);
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              if (hosts.get(desktopHostId) !== host) return;
              hosts.delete(desktopHostId);
              yield* releaseHost(desktopHostId).pipe(Effect.ignore);
              yield* Queue.shutdown(queue);
            }),
          );
          yield* Queue.offer(queue, { type: "announce" });
          // Publication retires creation cancellation even if the transport vanished at commit.
          for (const root of roots.values())
            if (root.published && (root.key.desktopHostId ?? "local") === desktopHostId)
              yield* Queue.offer(queue, {
                type: "publishRoot",
                threadId: root.key.threadId,
                tabId: root.key.tabId,
                rootId: root.rootId,
                requestId: root.requestId,
                profileId: root.profileId,
              });
          for (const [requestId, abandoned] of abandonedRootRequests)
            if ((abandoned.key.desktopHostId ?? "local") === desktopHostId)
              yield* Queue.offer(queue, {
                type: "cancelRootCreation",
                threadId: abandoned.key.threadId,
                tabId: abandoned.key.tabId,
                requestId,
                profileId: abandoned.profileId,
              });
          yield* PubSub.publish(connectedHosts, desktopHostId);
          return Stream.fromQueue(queue);
        }),
      ),
    connectedHosts: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(connectedHosts);
        return Stream.concat(
          Stream.fromIterable([...(localAvailable ? ["local"] : []), ...hosts.keys()]),
          Stream.fromSubscription(subscription),
        );
      }),
    ),
    popups: Stream.unwrap(
      Effect.gen(function* () {
        // Retain announcements received while browser services are starting.
        // Subscribe first; duplicate snapshot/events are idempotent at adoption.
        const subscription = yield* PubSub.subscribe(popups);
        const existing = [...popupAnnouncements.values()];
        return Stream.concat(Stream.fromIterable(existing), Stream.fromSubscription(subscription));
      }),
    ),
    closedPopups: Stream.fromPubSub(closedPopups),
    dormant: Stream.fromPubSub(dormant),
    probePopup: Effect.fn("DesktopBrowserChannel.probePopup")((key, popupId) =>
      probeNative(key, "popup", popupId),
    ),
    probeRoot: Effect.fn("DesktopBrowserChannel.probeRoot")((key, rootId) =>
      probeNative(key, "root", rootId),
    ),
    reconcileRoots: Effect.fn("DesktopBrowserChannel.reconcileRoots")(
      (desktopHostId, serverEpoch) =>
        command(() => {
          const retainedRootRequestIds = new Set<string>();
          for (const root of roots.values())
            if ((root.key.desktopHostId ?? "local") === desktopHostId)
              retainedRootRequestIds.add(root.requestId);
          // A desktop can receive reconciliation before acknowledging a newly created root.
          for (const [requestId, pending] of rootCreateRequests)
            if (pending.active && (pending.key.desktopHostId ?? "local") === desktopHostId)
              retainedRootRequestIds.add(requestId);
          return {
            type: "reconcileRoots",
            serverEpoch,
            retainedRootRequestIds: [...retainedRootRequestIds],
          };
        }, desktopHostId),
    ),
    closedRoots: Stream.fromPubSub(closedRoots),
    createRoot: Effect.fn("DesktopBrowserChannel.createRoot")(function* (key, input) {
      const desktopHostId = key.desktopHostId ?? "local";
      if (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId))
        return yield* new DesktopBrowserTransportError({ reason: "host-unavailable" });
      const requestId = NodeCrypto.randomUUID();
      const deferred = yield* Deferred.make<string, DesktopBrowserTransportError>();
      const pending = {
        key,
        profileId: input.profileId,
        acknowledged: false,
        created: false,
        active: true,
        deferred,
      };
      rootCreateRequests.set(requestId, pending);
      return yield* command(
        { type: "createRoot", threadId: key.threadId, tabId: key.tabId, requestId, ...input },
        desktopHostId,
      ).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" })),
        }),
        Effect.onError(() =>
          Effect.sync(() => {
            pending.active = false;
            if (!pending.acknowledged || pending.created)
              abandonedRootRequests.set(requestId, { key, profileId: input.profileId });
          }).pipe(
            Effect.andThen(
              command(
                {
                  type: "cancelRootCreation",
                  threadId: key.threadId,
                  tabId: key.tabId,
                  requestId,
                  profileId: input.profileId,
                },
                desktopHostId,
              ),
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => rootCreateRequests.delete(requestId))),
      );
    }),
    acceptRoot: Effect.fn("DesktopBrowserChannel.acceptRoot")(function* (key, rootId) {
      const desktopHostId = key.desktopHostId ?? "local";
      const root = roots.get(keyOf(key));
      if (root?.rootId !== rootId)
        return yield* new DesktopBrowserTransportError({ reason: "guest-unavailable" });
      if (root.accepted) return;
      if (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId))
        return yield* new DesktopBrowserTransportError({ reason: "host-unavailable" });
      const deferred = yield* Deferred.make<void, DesktopBrowserTransportError>();
      const pending = { key, rootId, profileId: root.profileId, deferred };
      rootAcceptRequests.set(root.requestId, pending);
      yield* command(
        {
          type: "acceptRoot",
          threadId: key.threadId,
          tabId: key.tabId,
          rootId,
          requestId: root.requestId,
          profileId: root.profileId,
        },
        desktopHostId,
      ).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" })),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (rootAcceptRequests.get(root.requestId) === pending)
              rootAcceptRequests.delete(root.requestId);
          }),
        ),
      );
    }),
    publishRoot: Effect.fn("DesktopBrowserChannel.publishRoot")((key, rootId) =>
      Effect.suspend(() => {
        const root = roots.get(keyOf(key));
        if (root?.rootId !== rootId || !root.accepted)
          return Effect.fail(new DesktopBrowserTransportError({ reason: "guest-unavailable" }));
        root.published = true;
        abandonedRootRequests.delete(root.requestId);
        return command(
          {
            type: "publishRoot",
            threadId: key.threadId,
            tabId: key.tabId,
            rootId,
            requestId: root.requestId,
            profileId: root.profileId,
          },
          key.desktopHostId,
        );
      }),
    ),
    closeRoot: Effect.fn("DesktopBrowserChannel.closeRoot")(function* (key, rootId, options) {
      const desktopHostId = key.desktopHostId ?? "local";
      const id = nativeIdOf(key, "root", rootId);
      // A later deliberate offline close can retire ownership. Decide before sending
      // so a connection lost during an online close still preserves its veto.
      if (
        options?.discardIfOffline &&
        (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId)) &&
        roots.get(keyOf(key))?.rootId === rootId &&
        !canceledNativeCloses.has(id)
      ) {
        yield* discardRoot(key, rootId);
        return "discarded" as const;
      }
      yield* closeNative(key, "root", rootId);
      return "closed" as const;
    }),
    discardRoot,
    cancelRootCreation: Effect.fn("DesktopBrowserChannel.cancelRootCreation")((key, rootId) =>
      Effect.suspend(() => {
        const root = roots.get(keyOf(key));
        if (root?.rootId !== rootId || root.published) return Effect.void;
        abandonedRootRequests.set(root.requestId, { key, profileId: root.profileId });
        return command(
          {
            type: "cancelRootCreation",
            threadId: key.threadId,
            tabId: key.tabId,
            requestId: root.requestId,
            profileId: root.profileId,
          },
          key.desktopHostId,
        );
      }),
    ),
    bindPopup: Effect.fn("DesktopBrowserChannel.bindPopup")((key, input) =>
      Effect.suspend(() =>
        popupAnnouncements.has(popupIdOf({ ...key, tabId: input.openerTabId }, input.popupId))
          ? command(
              { type: "bindPopup", threadId: key.threadId, tabId: key.tabId, ...input },
              key.desktopHostId,
            )
          : Effect.fail(new DesktopBrowserTransportError({ reason: "guest-unavailable" })),
      ),
    ),
    closePopup: Effect.fn("DesktopBrowserChannel.closePopup")((key, popupId) =>
      closeNative(key, "popup", popupId),
    ),
    receiveEvent: Effect.fn("DesktopBrowserChannel.receiveEvent")((owner, desktopHostId, event) =>
      Effect.suspend(() => {
        const host = hosts.get(desktopHostId);
        if (host?.owner !== owner) {
          return Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" }));
        }
        return host.lock.withPermits(1)(
          Effect.suspend(() =>
            hosts.get(desktopHostId) === host
              ? handleEvent(desktopHostId, event)
              : Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" })),
          ).pipe(
            Effect.tapError(() => {
              if (event.type !== "download") return Effect.void;
              const id = keyOf({ ...event, desktopHostId });
              const failed = failedDownloads.get(id) ?? new Set<string>();
              failed.add(event.guid);
              failedDownloads.set(id, failed);
              completedDownloads.get(id)?.delete(event.guid);
              downloadOffsets.get(id)?.delete(event.guid);
              const directory = downloadDirectories.get(id);
              const queue = inbound.get(id);
              return Effect.gen(function* () {
                if (directory && /^[a-zA-Z0-9-]{1,128}$/.test(event.guid)) {
                  yield* Effect.promise(() =>
                    NodeFSP.rm(NodePath.join(directory, event.guid), { force: true }).catch(
                      () => undefined,
                    ),
                  );
                }
                if (queue)
                  yield* Queue.offer(
                    queue,
                    encodeJson({
                      method: "Browser.downloadProgress",
                      params: { guid: event.guid, state: "canceled" },
                    }),
                  );
              });
            }),
          ),
        );
      }),
    ),
    resolveUrl: Effect.fn("DesktopBrowserChannel.resolveUrl")(function* ({ desktopHostId, url }) {
      if (desktopHostId === "local") return url;
      if (!hosts.has(desktopHostId)) return null;
      const requestId = NodeCrypto.randomUUID();
      const deferred = yield* Deferred.make<string | null>();
      urlRequests.set(requestId, { desktopHostId, deferred });
      return yield* command({ type: "resolveUrl", requestId, url }, desktopHostId).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOption("5 seconds"),
        Effect.map((result) => Option.getOrElse(result, () => null)),
        Effect.ensuring(Effect.sync(() => urlRequests.delete(requestId))),
      );
    }),
    getProfiles: Effect.fn("DesktopBrowserChannel.getProfiles")(function* (input) {
      const desktopHostId =
        input.desktopHostId ??
        (localAvailable ? "local" : hosts.size === 1 ? [...hosts.keys()][0] : undefined);
      if (
        !desktopHostId ||
        (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId))
      )
        return null;
      const requestId = NodeCrypto.randomUUID();
      const deferred = yield* Deferred.make<
        (PreviewAutomationProfiles & { readonly supportsNativeRoots: boolean }) | null
      >();
      profileRequests.set(requestId, deferred);
      profileOwners.set(requestId, desktopHostId);
      return yield* command({ type: "profiles", requestId }, desktopHostId).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOption("5 seconds"),
        Effect.map((result) => {
          const profiles = Option.getOrElse(result, () => null);
          return profiles ? { ...profiles, desktopHostId } : null;
        }),
        Effect.ensuring(
          Effect.sync(() => {
            profileRequests.delete(requestId);
            profileOwners.delete(requestId);
          }),
        ),
      );
    }),
    awaitAttached: Effect.fn("DesktopBrowserChannel.awaitAttached")(function (key, timeout) {
      return Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          if (attachedTabs.has(keyOf(key))) return true;
          yield* command(
            { type: "wake", threadId: key.threadId, tabId: key.tabId },
            key.desktopHostId,
          );
          return yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change.attached && keyOf(change.key) === keyOf(key)),
            Stream.runHead,
            Effect.map(Option.isSome),
            Effect.timeoutOption(timeout),
            Effect.map((result) => Option.getOrElse(result, () => false)),
          );
        }),
      );
    }),
    detached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => !change.attached),
      Stream.map((change) => change.key),
    ),
    attached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => change.attached),
      Stream.map((change) => change.key),
    ),
    isAttached: Effect.fn("DesktopBrowserChannel.isAttached")(function (key) {
      return Effect.sync(() => attachedTabs.has(keyOf(key)));
    }),
    isShown,
    isRecording: (key) => recordingTabs.has(keyOf(key)),
    awaitShown: Effect.fn("DesktopBrowserChannel.awaitShown")(function (key, timeout) {
      return Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(shownReports);
          const desktopHostId = key.desktopHostId ?? "local";
          if (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId)) return false;
          if (isShown(key, false)) return true;
          return yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((id) => id === keyOf(key)),
            Stream.runHead,
            Effect.map(Option.isSome),
            Effect.timeoutOption(timeout),
            Effect.map((result) => Option.getOrElse(result, () => false)),
          );
        }),
      );
    }),
    loadFailure: (key) => loadFailures.get(keyOf(key)),
    isPresented,
    awaitPresented: Effect.fn("DesktopBrowserChannel.awaitPresented")(function (key, timeout) {
      return Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(presentations);
          if (isPresented(key)) return true;
          return yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((candidate) => keyOf(candidate) === keyOf(key) && isPresented(key)),
            Stream.runHead,
            Effect.map(Option.isSome),
            Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(false) }),
          );
        }),
      );
    }),
    isRendering: (key) => attachedTabs.get(keyOf(key))?.rendering === true,
    presentations: Stream.fromPubSub(presentations),
    surface: Effect.fn("DesktopBrowserChannel.surface")(function* (key, input, timeoutMs = 2_500) {
      const attached = attachedTabs.get(keyOf(key));
      if (!attached) {
        return yield* new DesktopBrowserTransportError({ reason: "guest-unavailable" });
      }
      if (!attached.supportsNativeSurface) {
        return yield* new DesktopBrowserTransportError({ reason: "surface-unsupported" });
      }
      const requestId = NodeCrypto.randomUUID();
      const deferred = yield* Deferred.make<
        { readonly width: number; readonly height: number } | null,
        DesktopBrowserTransportError
      >();
      surfaceRequests.set(requestId, { key, deferred });
      return yield* command(
        { type: "surface", ...key, ...input, requestId },
        key.desktopHostId,
      ).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOrElse({
          duration: Duration.millis(Math.max(1, timeoutMs)),
          orElse: () => Effect.fail(new DesktopBrowserTransportError({ reason: "layout-timeout" })),
        }),
        Effect.onError(() =>
          input.action === "acquire" && attachedTabs.get(keyOf(key)) === attached
            ? command(
                {
                  type: "surface",
                  ...key,
                  requestId: NodeCrypto.randomUUID(),
                  leaseId: input.leaseId,
                  action: "release",
                },
                key.desktopHostId,
              )
            : Effect.void,
        ),
        Effect.ensuring(Effect.sync(() => surfaceRequests.delete(requestId))),
      );
    }),
    endpoint,
    turn: Effect.fn("DesktopBrowserChannel.turn")(function (threadId, active) {
      return Effect.forEach(
        ["local", ...hosts.keys()],
        (desktopHostId) => command({ type: "turn", threadId, active }, desktopHostId),
        { discard: true },
      );
    }),
    openThreadLink: Effect.fn("DesktopBrowserChannel.openThreadLink")(function (key, href, intent) {
      const link = { threadId: key.threadId, tabId: key.tabId, href };
      return command(
        intent ? { type: "threadLinkIntent", ...link, intent } : { type: "threadLink", ...link },
        key.desktopHostId,
      );
    }),
    pointer: Effect.fn("DesktopBrowserChannel.pointer")(function (key, pointer) {
      return command(
        { type: "pointer", threadId: key.threadId, tabId: key.tabId, ...pointer },
        key.desktopHostId,
      );
    }),
    viewerSize: Effect.fn("DesktopBrowserChannel.viewerSize")(function (key, size) {
      return command(
        { type: "viewerSize", threadId: key.threadId, tabId: key.tabId, size },
        key.desktopHostId,
      );
    }),
  });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inputFd = config.desktopBrowserFd;
  const controlFd = config.desktopBrowserControlFd;

  if (inputFd === undefined || controlFd === undefined) {
    return yield* makeFromInput();
  }

  // Use cancellable socket reads; filesystem pipe reads keep Node alive after scope shutdown.
  const readable = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: inputFd, readable: true, writable: false })),
    (stream) => Effect.sync(() => stream.destroy()),
  );
  return yield* makeFromInput({
    input: NodeStream.fromReadable<Uint8Array, Error>({
      evaluate: () => readable,
      closeOnDone: true,
      onError: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    writeLine: (line) => writeAllToFileDescriptor(controlFd, Buffer.from(line)),
  });
});

export const layer = Layer.effect(DesktopBrowserChannel, make);
