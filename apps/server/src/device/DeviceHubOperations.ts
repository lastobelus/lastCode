import {
  DeviceBootError,
  DeviceOperationError,
  type DeviceHostId,
  type DevicePlatform,
} from "@t3tools/contracts/device";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { DeviceHostReady, DeviceOperations, HostDevice } from "./DeviceHost.ts";

const BOOT_TIMEOUT = Duration.minutes(3);
// expo-device-hub 0.26.1 spawns the emulator before its own 180 s adb wait; outlast it so its
// failure response, which carries the serial needed to stop that emulator, arrives.
const HUB_BOOT_REQUEST_TIMEOUT = Duration.minutes(4);
// expo-device-hub 0.26.1 waits 120 s on `xcrun simctl boot`; outlast it briefly so its error
// arrives first, while staying inside the 3-minute MCP client timeout.
const IOS_HUB_BOOT_REQUEST_TIMEOUT = Duration.seconds(130);
const ANDROID_BOOT_COMPLETED_TIMEOUT = Duration.minutes(2);
// Poll every 1.5 s once adb is online so boot completion is noticed quickly without hammering SSH hosts.
const ANDROID_BOOT_POLL_INTERVAL = Duration.millis(1_500);
// Cold serve-emu startup (ffmpeg probe + scrcpy-server + capture start) can outlast the client's 15 s frame timer.
const ANDROID_BOOT_WARMUP_TIMEOUT = Duration.seconds(60);
const ANDROID_STREAM_POLL_INTERVAL = Duration.seconds(2);
const ANDROID_MAX_WARMUP_FAILURES = 2;
const ANDROID_EXIT_PROBE_TIMEOUT = Duration.seconds(2);
// Reserve two exit-confirmation probes plus their gap inside each deadline so exit checks never overshoot it.
const ANDROID_EXIT_CONFIRM_RESERVE_MS =
  Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT) * 2 + Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL);
// expo-device-hub 0.26.1 serve-emu middleware.js returns 503 with this message during its 5 s SPAWN_RETRY_COOLDOWN_MS.
const SERVE_EMU_COOLING_DOWN = /cooling down after a failure/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const SCREENSHOT_TIMEOUT = Duration.seconds(20);
// The hub's Android shutdown waits up to 30 s for the emulator to leave adb after the kill.
const ANDROID_SHUTDOWN_TIMEOUT = Duration.seconds(45);
const ADB_DEVICES_TIMEOUT = Duration.seconds(10);
// How long a freshly spawned emulator gets to show up in `adb devices` before a stop is attempted.
const ANDROID_SPAWN_REGISTER_TIMEOUT = Duration.seconds(30);
// Let the hub's 30 s simctl timeout report its cause first.
const LIST_TIMEOUT_SECONDS = 40;
// expo-device-hub 0.19.1 reports a failed simulator listing only as text; its error ids are hashes.
const SIMULATOR_LIST_FAILED =
  /^\[apple-utils\] (?:Failed to (?:run `xcrun simctl list devices|parse JSON output:|list devices:)|`xcrun simctl list devices --json` did not respond within )/;
// The hub passes numeric display IDs that Xcode 26 rejects; iOS 27 needs them for multiple displays.
// expo-device-hub 0.22.1 returns no Android devices when avdmanager fails, before it runs adb.
const AVDMANAGER_LIST_FAILED = "[android-utils] Failed to run `avdmanager list avd`";
// expo-device-hub 0.26.1 starts its boot error with this when the emulator process already ended.
const HUB_EMULATOR_PROCESS_ENDED = "The emulator process for ";
const GETPROP_LINE = /^\[([^\]]+)\]: \[(.*)\]$/;
const runsOnXcode26Runtime = (version: string) => Number(/^iOS (\d+)/.exec(version)?.[1]) <= 26;
const DEFAULT_DISPLAY_SCREENSHOT = `f=$(mktemp -t t3-screenshot) || exit 1
trap 'rm -f "$f"' 0
xcrun simctl io "$1" screenshot --type=png "$f" >/dev/null && base64 -i "$f"`;

const HubDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});
const HubDeviceList = Schema.Struct({
  simulators: Schema.Array(HubDevice),
  emulators: Schema.Array(HubDevice),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const HubActionResult = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.optional(Schema.String),
  serial: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const ServeEmuHealth = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

// Hub diagnostics can carry a whole stderr dump.
const boundDiagnostics = (text: string) =>
  text.length > 2_000 ? `${text.slice(0, 1_999).replace(/[\uD800-\uDBFF]$/u, "")}…` : text;

// The hub's `error` is a util.inspect of Node's exec error; the stack and the
// inspected fields follow the first frame, so keep the lines before it.
const errorHead = (error: string) => {
  const lines = error.split(/\r?\n/);
  const firstFrame = lines.findIndex((line) => /^\s+at /.test(line));
  return (firstFrame === -1 ? lines : lines.slice(0, firstFrame))
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
};

const vendorPrefix = (platform: DevicePlatform) =>
  platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu";

// Keep the hub's launch command and nested failure available to agents for recovery.
const hubBootDiagnostics = (result: typeof HubActionResult.Type) =>
  [result.error, ...(result.errors ?? []).flatMap((error) => [error.message, error.error])]
    .filter((text) => text?.trim())
    .join("\n\n");

const bootFailureReason = (diagnostics: string) => {
  if (/insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(diagnostics)) {
    return "disk_space";
  }
  return /timed? out|timeout|did not respond within/i.test(diagnostics)
    ? "timeout"
    : "launch_failed";
};

const hubBootError = (
  hostId: DeviceHostId,
  device: HostDevice,
  result: typeof HubActionResult.Type,
) => {
  const diagnostics = hubBootDiagnostics(result);
  return new DeviceBootError({
    hostId,
    deviceId: device.id,
    reason: bootFailureReason(diagnostics),
    ...(diagnostics ? { diagnostics: boundDiagnostics(diagnostics) } : {}),
    cause: result,
  });
};

const isStreamingHealth = (status: number, body: typeof ServeEmuHealth.Type | undefined): boolean =>
  status >= 200 &&
  status < 300 &&
  body !== undefined &&
  body.ok &&
  (body.status === undefined || body.status === "streaming");

// A 503 from serve-emu means the capture session is still starting, or cooling down after a failure.
const streamHealthOutcome = (status: number, body: typeof ServeEmuHealth.Type | undefined) => {
  if (isStreamingHealth(status, body)) return "ready";
  if (status !== 503) return "unexpected";
  return SERVE_EMU_COOLING_DOWN.test(body?.error ?? "") ? "cooling_down" : "starting";
};

const screenshotRequestError = (cause: unknown) =>
  new DeviceOperationError({
    operation: "screenshot",
    reason:
      HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
        ? "hub_rejected"
        : "request_failed",
    cause,
  });

const needsDefaultDisplayScreenshot = (device: HostDevice, error: DeviceOperationError) =>
  device.platform === "ios" &&
  runsOnXcode26Runtime(device.version) &&
  error.reason === "hub_rejected";

const nonEmptyLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

type HubError = { readonly message: string; readonly error?: string | undefined };

// CoreSimulator can retain deleted devices; their optional usage timestamps are absent.
const isDeletedSimulatorPlistError = (error: HubError) =>
  error.message.startsWith("[apple-utils] Failed to read CoreSimulator plist at ") &&
  /\/CoreSimulator\/Devices\/[^/]+\/device\.plist:$/.test(error.message) &&
  /(?:^Error:\s*ENOENT:|\bcode:\s*['"]ENOENT['"])/.test(error.error ?? "");

const isExpectedHubError = (
  error: HubError,
  tooling: { readonly androidAvailable: boolean; readonly avdsAvailable: boolean },
) =>
  // The host summary already explains a missing Android SDK; the hub's failed probes are noise.
  (!tooling.androidAvailable && error.message.startsWith("[android-utils] ")) ||
  // Without emulator tooling, avdmanager is expected to be missing.
  (!tooling.avdsAvailable && error.message.startsWith(AVDMANAGER_LIST_FAILED)) ||
  isDeletedSimulatorPlistError(error);

const hubErrorDetail = (error: HubError) => {
  const head = errorHead(error.error ?? "");
  return boundDiagnostics(head ? `${error.message} ${head}` : error.message);
};

const unlistedAvds = (devices: ReadonlyArray<HostDevice>, avdNames: ReadonlyArray<string>) =>
  [...new Set(avdNames)]
    .filter(
      (name) => !devices.some((device) => device.platform === "android" && device.name === name),
    )
    .map((name): HostDevice => ({
      id: name,
      name,
      platform: "android",
      version: "Android",
      booted: false,
      physical: false,
    }));

const parseGetprop = (stdout: string) =>
  new Map(
    stdout.split(/\r?\n/).flatMap((line) => {
      const match = GETPROP_LINE.exec(line.trim());
      return match ? [[match[1]!, match[2]!] as const] : [];
    }),
  );

const isEmulatorProps = (props: ReadonlyMap<string, string>) =>
  props.get("ro.kernel.qemu") === "1" || props.get("ro.boot.qemu") === "1";

const physicalAndroidName = (serial: string, props: ReadonlyMap<string, string>) => {
  const model = props.get("ro.product.model");
  return model ? [props.get("ro.product.manufacturer"), model].filter(Boolean).join(" ") : serial;
};

const androidVersion = (release: string | undefined) =>
  release ? `Android ${/^\d+$/.test(release) ? `${release}.0` : release}` : "Android";

const adbHostDevice = (
  serial: string,
  props: ReadonlyMap<string, string>,
  avdName: string | undefined,
): HostDevice => {
  const emulator = isEmulatorProps(props);
  return {
    id: serial,
    name: emulator ? (avdName ?? serial) : physicalAndroidName(serial, props),
    platform: "android",
    version: androidVersion(props.get("ro.build.version.release")),
    booted: true,
    physical: !emulator,
  };
};

type HostRun = DeviceHostReady["run"];

// Mirrors the hub's own adb discovery for when it skips it.
const listAdbDevices = Effect.fn("DeviceHubOperations.listAdbDevices")(function* (run: HostRun) {
  const listed = yield* run("adb", ["devices", "-l"]);
  if (listed.code !== 0) return undefined;
  const serials = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .flatMap(([serial, state]) => (serial && state === "device" ? [serial] : []));
  return yield* Effect.forEach(serials, (serial) =>
    Effect.gen(function* () {
      const props = parseGetprop((yield* run("adb", ["-s", serial, "shell", "getprop"])).stdout);
      const avdName = isEmulatorProps(props)
        ? nonEmptyLines((yield* run("adb", ["-s", serial, "emu", "avd", "name"])).stdout).find(
            (line) => line !== "OK" && !line.startsWith("KO"),
          )
        : undefined;
      return adbHostDevice(serial, props, avdName);
    }),
  );
});

// The hub rejects a shutdown once `adb emu kill` has no serial left, as on a retry after an
// exit that outlasted the request. Like the hub, count an emulator as off once adb no longer
// lists its serial in any state.
const adbListsSerial = (run: HostRun, serial: string, timeoutMs: number) =>
  run("adb", ["devices"], { timeoutMs }).pipe(
    Effect.map(({ code, stdout }) =>
      code === 0
        ? stdout.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === serial)
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );

const emulatorExited = (
  run: HostRun,
  serial: string,
  timeoutMs = Duration.toMillis(ADB_DEVICES_TIMEOUT),
) =>
  EMULATOR_SERIAL.test(serial) && timeoutMs > 0
    ? adbListsSerial(run, serial, timeoutMs).pipe(Effect.map((listed) => listed === false))
    : Effect.succeed(false);

// A new emulator can be absent from adb before its process can be shut down.
const waitForEmulatorListed = Effect.fn("DeviceHubOperations.waitForEmulatorListed")(function* (
  run: HostRun,
  serial: string,
) {
  const deadlineMs =
    (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_SPAWN_REGISTER_TIMEOUT);
  while (true) {
    if (yield* adbListsSerial(run, serial, Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT)))
      return true;
    if ((yield* Clock.currentTimeMillis) >= deadlineMs) return false;
    yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
  }
});

const defaultDisplayScreenshot = Effect.fn("DeviceHubOperations.defaultDisplayScreenshot")(
  function* (run: HostRun, udid: string) {
    const capture = yield* run("sh", ["-c", DEFAULT_DISPLAY_SCREENSHOT, "sh", udid], {
      timeoutMs: Duration.toMillis(SCREENSHOT_TIMEOUT),
      maxOutputBytes: 64 * 1024 * 1024,
    });
    if (capture.code !== 0) {
      return yield* new DeviceOperationError({
        operation: "screenshot",
        reason: "command_failed",
        exitCode: capture.code,
        cause: capture.stderr.trim(),
      });
    }
    return new Uint8Array(Buffer.from(capture.stdout, "base64"));
  },
);

type ScopedHttpClient = HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>;

/** One emulator being settled after the hub booted it. */
interface EmulatorSettle {
  readonly hostId: DeviceHostId;
  readonly run: HostRun;
  readonly httpClient: ScopedHttpClient;
  readonly origin: string;
  readonly device: HostDevice;
  readonly serial: string;
}

interface PollWindow {
  readonly deadlineMs: number;
  readonly interval: Duration.Duration;
}

// True when the deadline leaves no room for another `interval` wait before the next attempt.
const pollWindowClosed = ({ deadlineMs, interval }: PollWindow) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => deadlineMs - now <= Duration.toMillis(interval)),
  );

interface AndroidBootPhase {
  readonly probeWindow: PollWindow;
  readonly exitWindow: PollWindow;
  readonly exitStage: string;
}

const androidBootPhase = ({
  timeout,
  pollInterval,
  exitStage,
}: {
  readonly timeout: Duration.Duration;
  readonly pollInterval: Duration.Duration;
  readonly exitStage: string;
}) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now): AndroidBootPhase => {
      const deadlineMs = now + Duration.toMillis(timeout);
      return {
        probeWindow: {
          deadlineMs: deadlineMs - ANDROID_EXIT_CONFIRM_RESERVE_MS,
          interval: pollInterval,
        },
        exitWindow: { deadlineMs, interval: ANDROID_BOOT_POLL_INTERVAL },
        exitStage,
      };
    }),
  );

// Require two omissions separated by a poll interval so a brief adb transport blip is not misread
// as a process exit (an external adb server restart can still briefly return empty lists).
const confirmEmulatorExited = Effect.fn("DeviceHubOperations.confirmEmulatorExited")(function* (
  { run, serial }: Pick<EmulatorSettle, "run" | "serial">,
  window: PollWindow,
) {
  const { deadlineMs, interval } = window;
  const probeTimeoutMs = Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT);
  const firstBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
  if (!(yield* emulatorExited(run, serial, firstBudgetMs))) return false;
  if (yield* pollWindowClosed(window)) return false;
  yield* Effect.sleep(interval);
  const secondBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
  return yield* emulatorExited(run, serial, secondBudgetMs);
});

const failIfEmulatorExited = (
  settle: EmulatorSettle,
  { exitWindow, exitStage }: AndroidBootPhase,
  cause: unknown,
) =>
  confirmEmulatorExited(settle, exitWindow).pipe(
    Effect.flatMap((exited) =>
      exited
        ? Effect.fail(
            new DeviceBootError({
              hostId: settle.hostId,
              deviceId: settle.device.id,
              reason: "launch_failed",
              diagnostics: boundDiagnostics(
                `The emulator process for "${settle.device.name}" (${settle.serial}) exited ${exitStage}.`,
              ),
              cause,
            }),
          )
        : Effect.void,
    ),
  );

// Returns true once sys.boot_completed=1, false if a slow boot outlasts the deadline (so boot
// degrades to opening), and fails with DeviceBootError only when the emulator is confirmed gone.
const waitForAndroidBootCompleted = Effect.fn("DeviceHubOperations.waitForAndroidBootCompleted")(
  function* (settle: EmulatorSettle, phase: AndroidBootPhase) {
    const { hostId, run, serial } = settle;
    const { probeWindow } = phase;
    while (true) {
      const remainingMs = probeWindow.deadlineMs - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) break;
      const probe = yield* run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
        timeoutMs: Math.min(Duration.toMillis(ADB_DEVICES_TIMEOUT), remainingMs),
      });
      if (probe.code === 0 && probe.stdout.trim() === "1") return true;
      if (probe.code !== 0) {
        yield* failIfEmulatorExited(settle, phase, probe);
      }
      if (yield* pollWindowClosed(probeWindow)) break;
      yield* Effect.sleep(probeWindow.interval);
    }
    yield* Effect.logWarning("Timed out waiting for Android boot completion", { hostId, serial });
    return false;
  },
);

const requestStreamHealth = (settle: EmulatorSettle, timeout: Duration.Duration) =>
  settle.httpClient
    .execute(
      HttpClientRequest.get(
        `${settle.origin}${vendorPrefix("android")}/health?device=${encodeURIComponent(settle.serial)}`,
      ),
    )
    .pipe(
      Effect.flatMap((res) =>
        HttpClientResponse.schemaBodyJson(ServeEmuHealth)(res).pipe(
          Effect.option,
          Effect.map((body) => ({ status: res.status, body })),
        ),
      ),
      Effect.scoped,
      Effect.timeout(timeout),
      Effect.result,
    );

// serve-emu starts its capture session lazily on /health and returns 200 once streaming.
// Video/HTTP failures degrade so agent-only flows and Reconnect still work; a confirmed
// emulator exit fails so boot does not return a gone serial.
const warmAndroidStream = Effect.fn("DeviceHubOperations.warmAndroidStream")(function* (
  settle: EmulatorSettle,
  phase: AndroidBootPhase,
) {
  const { hostId, serial } = settle;
  const { probeWindow } = phase;
  let startupFailures = 0;
  while (true) {
    const remainingMs = probeWindow.deadlineMs - (yield* Clock.currentTimeMillis);
    if (remainingMs <= 0) break;
    const attempt = yield* requestStreamHealth(settle, Duration.millis(remainingMs));
    if (attempt._tag === "Failure") {
      yield* failIfEmulatorExited(settle, phase, attempt.failure);
      yield* Effect.logWarning("Android stream warm-up request failed", {
        hostId,
        serial,
        reason: Cause.isTimeoutError(attempt.failure) ? "timeout" : "request_failed",
      });
      return;
    }
    const response = attempt.success;
    const body = Option.getOrUndefined(response.body);
    const outcome = streamHealthOutcome(response.status, body);
    if (outcome === "ready") return;
    if (outcome === "unexpected") {
      yield* Effect.logWarning("Android stream warm-up returned an unexpected response", {
        hostId,
        serial,
        status: response.status,
      });
      return;
    }
    yield* failIfEmulatorExited(settle, phase, body ?? { status: response.status });
    if (outcome === "starting" && ++startupFailures >= ANDROID_MAX_WARMUP_FAILURES) {
      yield* Effect.logWarning("Android stream warm-up did not become ready", {
        hostId,
        serial,
        status: response.status,
      });
      return;
    }
    if (yield* pollWindowClosed(probeWindow)) break;
    yield* Effect.sleep(probeWindow.interval);
  }
  yield* Effect.logWarning("Android stream warm-up timed out", { hostId, serial });
});

// Waits for an emulator to finish booting, then warms its stream; each stage has its own deadline.
const settleAndroidEmulator = Effect.fn("DeviceHubOperations.settleAndroidEmulator")(function* (
  settle: EmulatorSettle,
) {
  const boot = yield* androidBootPhase({
    timeout: ANDROID_BOOT_COMPLETED_TIMEOUT,
    pollInterval: ANDROID_BOOT_POLL_INTERVAL,
    exitStage: "before finishing boot",
  });
  if (!(yield* waitForAndroidBootCompleted(settle, boot))) return;
  const warmup = yield* androidBootPhase({
    timeout: ANDROID_BOOT_WARMUP_TIMEOUT,
    pollInterval: ANDROID_STREAM_POLL_INTERVAL,
    exitStage: "during stream warm-up",
  });
  yield* warmAndroidStream(settle, warmup);
});

const fetchHubJson = Effect.fn("DeviceHubOperations.fetchJson")(function* <A, I>(
  httpClient: ScopedHttpClient,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Codec<A, I>,
) {
  return yield* httpClient
    .execute(request)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.scoped,
    );
});

interface HubConnection {
  readonly httpClient: ScopedHttpClient;
  readonly origin: string;
}

const postHubAction = (
  hub: HubConnection,
  path: string,
  body: Record<string, string>,
  {
    operation,
    timeout = Duration.seconds(15),
    responseOperation = operation,
  }: {
    readonly operation: string;
    readonly timeout?: Duration.Input | undefined;
    readonly responseOperation?: string;
  },
) =>
  HttpClientRequest.post(`${hub.origin}${path}`).pipe(
    HttpClientRequest.bodyJson(body),
    Effect.mapError(
      (cause) => new DeviceOperationError({ operation, reason: "invalid_payload", cause }),
    ),
    Effect.flatMap((request) =>
      fetchHubJson(hub.httpClient, request, HubActionResult).pipe(
        Effect.timeout(timeout),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: responseOperation,
              reason: "request_failed",
              cause,
            }),
        ),
      ),
    ),
  );

// Booting alone does not attach a serve-sim helper; the grid start does both
// and is idempotent for a booted simulator.
const attachIosStream = (hub: HubConnection, udid: string, operation: "boot" | "open") =>
  postHubAction(
    hub,
    `${vendorPrefix("ios")}/grid/api/start`,
    { udid },
    {
      operation,
      timeout: BOOT_TIMEOUT,
      responseOperation: "attach stream",
    },
  );

const shouldSettleAndroidEmulator = (device: HostDevice, bootedId: string) =>
  device.platform === "android" && !device.physical && EMULATOR_SERIAL.test(bootedId);

const bootHubDevice = Effect.fn("DeviceHubOperations.boot")(function* (
  hub: HubConnection,
  hostId: DeviceHostId,
  run: HostRun,
  device: HostDevice,
  shutdown: DeviceOperations["shutdown"],
) {
  const isIos = device.platform === "ios";
  const result = yield* postHubAction(
    hub,
    "/api/devices/boot",
    { platform: device.platform, id: device.id, name: device.name },
    { operation: "boot", timeout: isIos ? IOS_HUB_BOOT_REQUEST_TIMEOUT : HUB_BOOT_REQUEST_TIMEOUT },
  ).pipe(
    Effect.catchIf(
      (error) => isIos && error.operation === "boot" && Cause.isTimeoutError(error.cause),
      (error) =>
        Effect.fail(
          new DeviceBootError({
            hostId,
            deviceId: device.id,
            reason: "timeout",
            diagnostics: `The device hub did not respond within ${Duration.toSeconds(IOS_HUB_BOOT_REQUEST_TIMEOUT)} seconds while booting the iOS simulator. CoreSimulatorService may need restarting.`,
            cause: error.cause,
          }),
        ),
    ),
  );
  if (!result.ok) {
    const serial = result.serial;
    if (
      serial &&
      shouldSettleAndroidEmulator(device, serial) &&
      !result.error?.startsWith(HUB_EMULATOR_PROCESS_ENDED)
    ) {
      yield* waitForEmulatorListed(run, serial).pipe(
        Effect.flatMap((listed) =>
          listed
            ? shutdown({ ...device, id: serial })
            : Effect.logWarning("The emulator a failed boot spawned never reached adb", {
                hostId,
                serial,
              }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to stop the emulator a failed boot left running", {
            hostId,
            serial,
            cause,
          }),
        ),
      );
    }
    return yield* hubBootError(hostId, device, result);
  }
  const bootedId = result.serial ?? result.id ?? device.id;
  if (device.platform === "ios") {
    yield* attachIosStream(hub, device.id, "boot");
  } else if (shouldSettleAndroidEmulator(device, bootedId)) {
    yield* settleAndroidEmulator({ ...hub, hostId, run, device, serial: bootedId });
  }
  return bootedId;
});

interface HubListing extends HubConnection {
  readonly run: HostRun;
  readonly platformAvailable: (platform: DevicePlatform) => Effect.Effect<boolean>;
  /** Gates listing AVDs, which the hub does not report until they boot. Phones need only adb. */
  readonly avdsAvailable?: Effect.Effect<boolean> | undefined;
}

const listHubDevices = Effect.fn("DeviceHubOperations.list")(function* (
  listing: HubListing,
  includeAvailableAvds: boolean,
) {
  const { origin, run } = listing;
  const listed = yield* fetchHubJson(
    listing.httpClient,
    HttpClientRequest.get(`${origin}/api/devices`),
    HubDeviceList,
  ).pipe(
    Effect.mapError(
      (cause) => new DeviceOperationError({ operation: "list", reason: "request_failed", cause }),
    ),
    Effect.timeoutOption(Duration.seconds(LIST_TIMEOUT_SECONDS)),
  );
  if (Option.isNone(listed)) {
    return {
      devices: [],
      detail: `The device hub did not answer within ${LIST_TIMEOUT_SECONDS} seconds.`,
      incompletePlatforms: yield* Effect.filter(["ios", "android"] as const, (platform) =>
        listing.platformAvailable(platform),
      ),
    };
  }
  const hubList = listed.value;
  const devices: Array<HostDevice> = [...hubList.simulators, ...hubList.emulators];
  const androidAvailable = yield* listing.platformAvailable("android");
  const avdsAvailable = androidAvailable && (yield* listing.avdsAvailable ?? Effect.succeed(true));
  const details = (hubList.errors ?? [])
    .filter((error) => !isExpectedHubError(error, { androidAvailable, avdsAvailable }))
    .map(hubErrorDetail);
  let androidDiscoveryIncomplete = false;
  const avdmanagerFailed = (hubList.errors ?? []).some((error) =>
    error.message.startsWith(AVDMANAGER_LIST_FAILED),
  );
  if (androidAvailable && avdmanagerFailed) {
    const adbDevices = yield* listAdbDevices(run);
    if (adbDevices === undefined) {
      androidDiscoveryIncomplete = true;
      details.push("Could not list Android devices (adb devices -l).");
    } else {
      devices.push(...adbDevices);
    }
  }
  if (includeAvailableAvds && avdsAvailable) {
    const avds = yield* run("emulator", ["-list-avds"]);
    // Discovered devices stay listed; the AVDs that could not be listed are a warning.
    if (avds.code !== 0) {
      androidDiscoveryIncomplete = true;
      details.push(
        `Could not list Android virtual devices (emulator -list-avds, exit code ${avds.code}). Discovered devices remain available.`,
      );
    }
    devices.push(...unlistedAvds(devices, nonEmptyLines(avds.code === 0 ? avds.stdout : "")));
  }
  const simulatorsUnlisted =
    hubList.simulators.length === 0 &&
    (hubList.errors ?? []).some((error) => SIMULATOR_LIST_FAILED.test(error.message));
  return {
    devices,
    detail: details.join("\n") || undefined,
    androidDiscoveryIncomplete,
    ...(simulatorsUnlisted ? { incompletePlatforms: ["ios"] as const } : {}),
  };
});

const shutdownHubDevice = Effect.fn("DeviceHubOperations.shutdown")(function* (
  hub: HubConnection,
  list: DeviceOperations["list"],
  run: HostRun,
  device: Parameters<DeviceOperations["shutdown"]>[0],
) {
  const postShutdown = (path: string, body: Record<string, string>, timeout?: Duration.Input) =>
    postHubAction(hub, path, body, { operation: "shutdown", timeout }).pipe(
      Effect.flatMap((result) =>
        result.ok
          ? Effect.void
          : Effect.fail(
              new DeviceOperationError({
                operation: "shutdown",
                reason: "hub_rejected",
                cause: result,
              }),
            ),
      ),
    );

  // The generic hub shutdown can leave serve-sim's capture session cached across a reboot.
  // serve-sim closes that session first, then calls simctl, which rejects an already-off simulator.
  if (device.platform === "ios") {
    return yield* postShutdown(`${vendorPrefix("ios")}/grid/api/shutdown`, {
      udid: device.id,
    }).pipe(
      Effect.catch((cause) =>
        list.pipe(
          Effect.flatMap(({ devices }) =>
            devices.find((candidate) => candidate.id === device.id)?.booted === false
              ? Effect.logInfo("iOS simulator was already shut down", { deviceId: device.id })
              : Effect.fail(cause),
          ),
        ),
      ),
    );
  }

  yield* postShutdown(
    "/api/devices/shutdown",
    { platform: device.platform, id: device.id },
    ANDROID_SHUTDOWN_TIMEOUT,
  ).pipe(
    Effect.catch((cause) =>
      emulatorExited(run, device.id).pipe(
        Effect.flatMap((exited) =>
          exited
            ? Effect.logInfo("Android emulator has exited", { deviceId: device.id })
            : Effect.fail(cause),
        ),
      ),
    ),
  );
});

/** Device operations for a host that runs expo-device-hub at `origin`. */
export const makeDeviceHubOperations = (options: {
  readonly hostId: DeviceHostId;
  readonly origin: string;
  readonly token?: string | undefined;
  readonly http: HttpClient.HttpClient;
  readonly run: DeviceHostReady["run"];
  readonly platformAvailable: (platform: DevicePlatform) => Effect.Effect<boolean>;
  /** Gates listing AVDs, which the hub does not report until they boot. Phones need only adb. */
  readonly avdsAvailable?: Effect.Effect<boolean>;
}): DeviceOperations => {
  const { hostId, origin, run } = options;
  const { token } = options;
  const httpClient = (
    token === undefined
      ? options.http
      : options.http.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(token)))
  ).pipe(HttpClient.withScope);
  const hub = { httpClient, origin };

  const listing = {
    httpClient,
    origin,
    run,
    platformAvailable: options.platformAvailable,
    avdsAvailable: options.avdsAvailable,
  };
  const list: DeviceOperations["list"] = listHubDevices(listing, true);
  const listCurrent: DeviceOperations["list"] = listHubDevices(listing, false);

  const boot: DeviceOperations["boot"] = (device) =>
    bootHubDevice(hub, hostId, run, device, shutdown);

  const attach: DeviceOperations["attach"] = (device) =>
    device.platform === "ios"
      ? attachIosStream(hub, device.id, "open").pipe(Effect.asVoid)
      : Effect.void;

  const shutdown: DeviceOperations["shutdown"] = (device) =>
    shutdownHubDevice(hub, list, run, device);

  const screenshot: DeviceOperations["screenshot"] = (device) =>
    httpClient
      .execute(
        HttpClientRequest.post(
          `${origin}${vendorPrefix(device.platform)}/api/screenshot?device=${encodeURIComponent(device.id)}`,
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.scoped,
        Effect.timeout(SCREENSHOT_TIMEOUT),
        Effect.mapError(screenshotRequestError),
        Effect.catchIf(
          (error) => needsDefaultDisplayScreenshot(device, error),
          () => defaultDisplayScreenshot(run, device.id),
        ),
        Effect.withSpan("DeviceHubOperations.screenshot"),
      );

  // serve-sim's start boots a simulator that is off and waits for its boot to finish.
  return { list, listCurrent, boot, attach, shutdown, screenshot, fixedIdPlatforms: ["ios"] };
};
