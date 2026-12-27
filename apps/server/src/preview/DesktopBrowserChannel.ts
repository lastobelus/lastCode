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
} from "@t3tools/contracts/desktopBrowser";
import type { PreviewViewportSetting } from "@t3tools/contracts/preview";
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
    }) => Effect.Effect<(PreviewAutomationProfiles & { readonly desktopHostId: string }) | null>;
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
        readonly timeoutMs?: number;
      },
      timeoutMs?: number,
    ) => Effect.Effect<
      { readonly width: number; readonly height: number } | null,
      DesktopBrowserTransportError
    >;
    readonly endpoint: (key: DesktopTabKey) => Effect.Effect<string, never, Scope.Scope>;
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
    DesktopTabKey & { supportsNativeSurface: boolean; presented: boolean }
  >();
  const presentations = yield* PubSub.unbounded<DesktopTabKey>();
  const connectedHosts = yield* PubSub.unbounded<string>();
  const popups = yield* PubSub.unbounded<
    DesktopTabKey & { readonly popupId: string; readonly url: string }
  >();
  const closedPopups = yield* PubSub.unbounded<DesktopTabKey & { readonly popupId: string }>();
  const popupAnnouncements = new Map<
    string,
    DesktopTabKey & { readonly popupId: string; readonly url: string }
  >();
  const popupIdOf = (key: DesktopTabKey, popupId: string) => JSON.stringify([keyOf(key), popupId]);
  // Native vetoes survive a dropped connection. A transport retry is the same close attempt.
  const popupCloseAttempts = new Map<string, string>();
  const canceledPopupCloses = new Set<string>();
  const popupProbeRequests = new Map<
    string,
    {
      readonly key: DesktopTabKey;
      readonly popupId: string;
      readonly deferred: Deferred.Deferred<boolean, DesktopBrowserTransportError>;
    }
  >();
  const popupCloseRequests = new Map<
    string,
    {
      readonly key: DesktopTabKey;
      readonly requestId: string;
      readonly deferred: Deferred.Deferred<void, DesktopBrowserTransportError>;
    }
  >();
  const profileRequests = new Map<string, Deferred.Deferred<PreviewAutomationProfiles | null>>();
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

  const command = (message: DesktopBrowserCommandType, desktopHostId = "local") => {
    if (desktopHostId !== "local") {
      const host = hosts.get(desktopHostId);
      return host ? Queue.offer(host.queue, message).pipe(Effect.asVoid) : Effect.void;
    }
    if (local === undefined) return Effect.void;
    return writeLock.withPermits(1)(
      encodeCommand(message).pipe(
        Effect.flatMap((line) => local.writeLine(`${line}\n`)),
        Effect.catchCause((cause) =>
          Effect.logWarning("desktop browser command failed", { cause }),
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
        ? Deferred.succeed(pending, event.profiles).pipe(Effect.asVoid)
        : Effect.void;
    }
    const key = { threadId: event.threadId, tabId: event.tabId, desktopHostId };
    const id = keyOf(key);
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
      case "popupPresence": {
        const pending = popupProbeRequests.get(event.requestId);
        if (!pending || keyOf(pending.key) !== id || pending.popupId !== event.popupId)
          return Effect.void;
        popupProbeRequests.delete(event.requestId);
        if (!event.present) {
          const popupKey = popupIdOf(key, event.popupId);
          popupCloseAttempts.delete(popupKey);
          canceledPopupCloses.delete(popupKey);
          popupAnnouncements.delete(popupKey);
          const closing = popupCloseRequests.get(popupKey);
          popupCloseRequests.delete(popupKey);
          return (closing ? Deferred.succeed(closing.deferred, undefined) : Effect.void).pipe(
            Effect.andThen(Deferred.succeed(pending.deferred, false)),
            Effect.asVoid,
          );
        }
        return Deferred.succeed(pending.deferred, true).pipe(Effect.asVoid);
      }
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
      case "popupCloseCanceled": {
        const id = popupIdOf(key, event.popupId);
        if (popupCloseAttempts.get(id) !== event.requestId) return Effect.void;
        popupCloseAttempts.delete(id);
        const pending = popupCloseRequests.get(id);
        if (pending) popupCloseRequests.delete(id);
        else canceledPopupCloses.add(id);
        return pending
          ? Deferred.fail(
              pending.deferred,
              new DesktopBrowserTransportError({ reason: "close-canceled" }),
            ).pipe(Effect.asVoid)
          : Effect.void;
      }
      case "popupClosed": {
        const id = popupIdOf(key, event.popupId);
        popupAnnouncements.delete(id);
        popupCloseAttempts.delete(id);
        canceledPopupCloses.delete(id);
        const pending = popupCloseRequests.get(id);
        popupCloseRequests.delete(id);
        return (pending ? Deferred.succeed(pending.deferred, undefined) : Effect.void).pipe(
          Effect.andThen(PubSub.publish(closedPopups, { ...key, popupId: event.popupId })),
          Effect.asVoid,
        );
      }
      case "presentation": {
        const tab = attachedTabs.get(id);
        if (!tab || tab.presented === event.presented) return Effect.void;
        tab.presented = event.presented;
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

  const releaseHost = (desktopHostId: string) =>
    Effect.gen(function* () {
      for (const [requestId, pending] of popupProbeRequests)
        if (pending.key.desktopHostId === desktopHostId) {
          popupProbeRequests.delete(requestId);
          yield* Deferred.fail(
            pending.deferred,
            new DesktopBrowserTransportError({ reason: "host-unavailable" }),
          );
        }
      for (const [id, pending] of popupCloseRequests)
        if (pending.key.desktopHostId === desktopHostId) {
          // A replacement connection must never join its predecessor's failed acknowledgment.
          popupCloseRequests.delete(id);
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
      for (const key of [...attachedTabs.values()]) {
        if (key.desktopHostId === desktopHostId) {
          yield* handleEvent(desktopHostId, {
            type: "detached",
            threadId: key.threadId,
            tabId: key.tabId,
          });
        }
      }
      for (const pending of urlRequests.values()) {
        if (pending.desktopHostId === desktopHostId)
          yield* Deferred.succeed(pending.deferred, null);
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
    if (key.desktopHostId && key.desktopHostId !== "local") {
      try {
        const frame = JSON.parse(message) as {
          method?: string;
          params?: { downloadPath?: unknown; behavior?: string };
        };
        if (frame.method === "Browser.setDownloadBehavior") {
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
      { type: "cdp", threadId: key.threadId, tabId: key.tabId, message },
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
          yield* PubSub.publish(connectedHosts, desktopHostId);
          return Stream.fromQueue(queue);
        }),
      ),
    connectedHosts: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(connectedHosts);
        return Stream.concat(
          Stream.fromIterable([...hosts.keys()]),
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
    probePopup: (key, popupId) =>
      Effect.gen(function* () {
        const desktopHostId = key.desktopHostId ?? "local";
        if (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId))
          return yield* new DesktopBrowserTransportError({ reason: "host-unavailable" });
        const requestId = NodeCrypto.randomUUID();
        const deferred = yield* Deferred.make<boolean, DesktopBrowserTransportError>();
        popupProbeRequests.set(requestId, { key, popupId, deferred });
        return yield* command(
          { type: "probePopup", threadId: key.threadId, tabId: key.tabId, popupId, requestId },
          desktopHostId,
        ).pipe(
          Effect.andThen(Deferred.await(deferred)),
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () =>
              Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" })),
          }),
          Effect.ensuring(Effect.sync(() => popupProbeRequests.delete(requestId))),
        );
      }),
    bindPopup: (key, input) =>
      Effect.suspend(() =>
        popupAnnouncements.has(popupIdOf({ ...key, tabId: input.openerTabId }, input.popupId))
          ? command(
              { type: "bindPopup", threadId: key.threadId, tabId: key.tabId, ...input },
              key.desktopHostId,
            )
          : Effect.fail(new DesktopBrowserTransportError({ reason: "guest-unavailable" })),
      ),
    closePopup: (key, popupId) =>
      Effect.gen(function* () {
        const desktopHostId = key.desktopHostId ?? "local";
        const id = popupIdOf(key, popupId);
        if (canceledPopupCloses.delete(id))
          return yield* new DesktopBrowserTransportError({ reason: "close-canceled" });
        const requestId = popupCloseAttempts.get(id) ?? NodeCrypto.randomUUID();
        popupCloseAttempts.set(id, requestId);
        if (desktopHostId === "local" ? !localAvailable : !hosts.has(desktopHostId))
          return yield* new DesktopBrowserTransportError({ reason: "host-unavailable" });
        const pending = popupCloseRequests.get(id);
        if (pending) return yield* Deferred.await(pending.deferred);
        const deferred = yield* Deferred.make<void, DesktopBrowserTransportError>();
        const request = { key, requestId, deferred };
        popupCloseRequests.set(id, request);
        return yield* command(
          { type: "closePopup", threadId: key.threadId, tabId: key.tabId, popupId, requestId },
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
              if (popupCloseRequests.get(id) === request) popupCloseRequests.delete(id);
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
      }),
    receiveEvent: (owner, desktopHostId, event) =>
      Effect.suspend(() => {
        const host = hosts.get(desktopHostId);
        if (host?.owner !== owner) {
          return Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" }));
        }
        return host.lock.withPermits(1)(
          Effect.suspend(() => handleEvent(desktopHostId, event)).pipe(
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
    resolveUrl: ({ desktopHostId, url }) =>
      Effect.gen(function* () {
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
    getProfiles: () =>
      Effect.gen(function* () {
        const desktopHostId = localAvailable
          ? "local"
          : hosts.size === 1
            ? [...hosts.keys()][0]
            : undefined;
        if (!desktopHostId) return null;
        const requestId = NodeCrypto.randomUUID();
        const deferred = yield* Deferred.make<PreviewAutomationProfiles | null>();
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
    presentations: Stream.fromPubSub(presentations),
    surface: (key, input, timeoutMs = 2_500) =>
      Effect.gen(function* () {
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
            orElse: () =>
              Effect.fail(new DesktopBrowserTransportError({ reason: "layout-timeout" })),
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
