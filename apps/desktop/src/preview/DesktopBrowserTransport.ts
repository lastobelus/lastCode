import {
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  DesktopBrowserTransportError,
} from "@t3tools/contracts/desktopBrowser";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { resolvePartitionScope } from "./BrowserProfileScope.ts";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(DesktopBrowserEvent));
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopBrowserCommand));
const lineEncoder = new TextEncoder();

const AGENT_INPUT_COMMAND =
  /"method":"(?:Input\.|Page\.navigate"|Runtime\.(?:evaluate|callFunctionOn)")/;

export const recordCdpInput = (
  tab: { agentInputAt: number },
  command: Extract<DesktopBrowserCommand, { type: "cdp" }>,
) => {
  if (AGENT_INPUT_COMMAND.test(command.message))
    tab.agentInputAt =
      command.inputSource === "viewer" ? Number.NEGATIVE_INFINITY : performance.now();
};

export const browserTabEventKey = ({ threadId, tabId }: { threadId: string; tabId: string }) => ({
  threadId,
  tabId,
});

export type ResolveDesktopBrowserProfile = (
  profileId: string,
) => Effect.Effect<ReturnType<typeof resolvePartitionScope>, DesktopBrowserTransportError>;

export const createDesktopBrowserEnvironmentBindings = () => {
  const bindings = new Map<
    string,
    { readonly environmentId: string; readonly resolveProfile: ResolveDesktopBrowserProfile }
  >();
  return {
    get: (desktopHostId: string) => bindings.get(desktopHostId),
    bindEnvironment: Effect.fn("DesktopBrowserHost.bindEnvironment")(
      (
        desktopHostId: string,
        environmentId: string,
        resolveProfile: ResolveDesktopBrowserProfile,
      ) =>
        Effect.suspend(() => {
          const existing = bindings.get(desktopHostId);
          if (existing !== undefined && existing.environmentId !== environmentId)
            return Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" }));
          bindings.set(desktopHostId, { environmentId, resolveProfile });
          return Effect.void;
        }),
    ),
  };
};

export const createDesktopBrowserTransport = (
  outbox: PubSub.PubSub<{ desktopHostId: string; event: DesktopBrowserEvent }>,
  announceLocal: Effect.Effect<void>,
  handleCommand: (command: DesktopBrowserCommand, desktopHostId?: string) => Effect.Effect<void>,
) => ({
  // Subscribes before announcing, so no attach falls between the two.
  events: Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(outbox);
      yield* announceLocal;
      return Stream.fromSubscription(subscription);
    }),
  ).pipe(
    Stream.filter((entry) => entry.desktopHostId === "local"),
    Stream.tap(({ event }) =>
      event.type === "profiles"
        ? Effect.void.pipe(
            Effect.withSpan("desktop.browser.dequeueProfiles", {
              attributes: { requestId: event.requestId, desktopHostId: "local" },
            }),
          )
        : Effect.void,
    ),
    Stream.map(({ event }) => lineEncoder.encode(`${encodeEvent(event)}\n`)),
  ),
  remoteEvents: Stream.fromPubSub(outbox).pipe(
    Stream.filter((entry) => entry.desktopHostId !== "local"),
  ),
  handleRemoteCommand: Effect.fn("DesktopBrowserHost.handleRemoteCommand")(
    ({ desktopHostId, command }: { desktopHostId: string; command: DesktopBrowserCommand }) =>
      desktopHostId === "local" ? Effect.void : handleCommand(command, desktopHostId),
  ),
  handleCommandLine: Effect.fn("DesktopBrowserHost.handleCommandLine")((line: string) => {
    const decoded = decodeCommand(line);
    if (Option.isNone(decoded))
      return Effect.void.pipe(Effect.withSpan("desktop.browser.invalidCommand"));
    const command = decoded.value;
    return command.type === "profiles" || command.type === "reconcileRoots"
      ? Effect.void.pipe(
          Effect.withSpan("desktop.browser.commandReceived", {
            attributes: {
              commandType: command.type,
              ...(command.type === "profiles" ? { requestId: command.requestId } : {}),
              desktopHostId: "local",
            },
          }),
          Effect.andThen(handleCommand(command)),
        )
      : handleCommand(command);
  }),
});
