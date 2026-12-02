import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import {
  parseServiceState,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
} from "./serviceProtocol.ts";
import {
  macInstallerPath,
  launchdServiceTarget,
  launchdNotLoadedMessage,
  makeHarness,
  processResult,
} from "./bootServiceTestKit.ts";

it.layer(NodeServices.layer)("boot service install", (it) => {
  it.effect("installs, reports current state, and uninstalls on macOS", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, timeouts, runtime, markersAtStop, control } =
        yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();

      expect(
        plan.unitPath.endsWith(
          path.join("Library", "LaunchAgents", "com.t3tools.t3code.service.plist"),
        ),
      ).toBe(true);
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>${macInstallerPath}:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <string>${runtime.entryPath}</string>\n    <string>__service-launcher</string>`,
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
        problems: [],
      });
      control.active = false;
      control.enabled = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      const relayMarker = path.join(plan.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      expect(yield* service.restart).toBe("restarted");
      expect(markersAtStop).toEqual([true]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* service.uninstall).toBe(true);
      expect(markersAtStop).toEqual([true, false]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect((yield* service.status).installed).toBe(false);
      expect(commands.some((command) => command.startsWith("systemctl "))).toBe(false);
      // The bootout command and subsequent bounded print verification both
      // allow launchd's 90s ExitTimeOut to elapse.
      expect(timeouts.get("launchctl bootout gui/501/com.t3tools.t3code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );
  it.effect("reconstructs a launch agent search path when the installer has no PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("adds missing provider directories to a minimal installer PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "/usr/bin:/bin");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("keeps an installed launch agent current when the process PATH changes", () =>
    Effect.gen(function* () {
      const { service, makeService } = yield* makeHarness("darwin");
      yield* service.install();

      const restartedService = yield* makeService({
        environmentPath: "/usr/local/bin:/usr/bin:/bin",
      });
      expect((yield* restartedService.status).current).toBe(true);
    }),
  );

  // regression: #17532
  it.effect("puts the runtime an update installs on the launch agent PATH", () =>
    Effect.gen(function* () {
      const { makeService, fs, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const previous = runtime.versionDir;
      const installed = pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin").versionDir;
      // The 1.2.3 CLI, or the 1.2.3 service's own PATH, installs 1.2.4.
      const updated = yield* makeService({
        environmentPath: `/usr/bin:${previous}:/bin`,
        cliVersion: "1.2.4",
        hostExecPath: runtime.entryPath,
      });
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("drops PATH directories that cannot be represented in a launch agent plist", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness(
        "darwin",
        "/opt/homebrew/bin:/Users/theo/\u0001invalid:/usr/bin",
      );
      const plan = yield* service.install();
      const plist = yield* fs.readFileString(plan.unitPath);

      expect(plist).toContain(
        "    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect(plist).not.toContain("\u0001");
      expect((yield* service.status).current).toBe(true);
    }),
  );
  it.effect("removes the launch agent when its GUI domain is absent", () =>
    Effect.gen(function* () {
      const { service, fs, control } = yield* makeHarness("darwin");
      const plan = yield* service.install();
      control.fixtures.set("launchctl bootout gui/501/com.t3tools.t3code.service", () =>
        processResult({ code: 125, stderr: "Could not find domain for user gui: 501" }),
      );
      control.fixtures.set(`launchctl print ${launchdServiceTarget}`, () =>
        processResult({ code: 125, stderr: "Could not find domain for user gui: 501" }),
      );

      const uninstalled = yield* service.uninstall;
      expect(uninstalled).toBe(true);
      expect(yield* fs.exists(plan.unitPath)).toBe(false);
    }),
  );

  it.effect("accepts a bootout only when launchd confirms the agent is already absent", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness("darwin");
      yield* service.install();
      commands.length = 0;
      control.active = false;
      control.fixtures.set("launchctl bootout gui/501/com.t3tools.t3code.service", () =>
        processResult({ code: 3, stderr: "Boot-out failed: 3: No such process\n" }),
      );
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
      expect(commands.filter((command) => command.startsWith("launchctl ")).slice(0, 2)).toEqual([
        "launchctl bootout gui/501/com.t3tools.t3code.service",
        "launchctl print gui/501/com.t3tools.t3code.service",
      ]);
    }),
  );

  it.effect("waits for a draining launch agent before bootstrap", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness("darwin");
      yield* service.install();
      commands.length = 0;
      control.callCounts.clear();
      const firstPrint = yield* Deferred.make<void>();
      control.signals.set(`launchctl print ${launchdServiceTarget}`, firstPrint);
      control.fixtures.set(`launchctl print ${launchdServiceTarget}`, (call) =>
        call === 1
          ? processResult()
          : processResult({
              code: 113,
              stderr: `Bad request.\n${launchdNotLoadedMessage}\n`,
            }),
      );

      const installFiber = yield* service.install().pipe(Effect.forkChild);
      yield* Deferred.await(firstPrint);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Fiber.join(installFiber);

      expect(commands.filter((command) => command.startsWith("launchctl ")).slice(0, 4)).toEqual([
        "launchctl bootout gui/501/com.t3tools.t3code.service",
        "launchctl print gui/501/com.t3tools.t3code.service",
        "launchctl print gui/501/com.t3tools.t3code.service",
        "launchctl enable gui/501/com.t3tools.t3code.service",
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("times out instead of bootstrapping while a launch agent remains loaded", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness("darwin");
      yield* service.install();
      commands.length = 0;
      control.callCounts.clear();
      const firstPrint = yield* Deferred.make<void>();
      control.signals.set(`launchctl print ${launchdServiceTarget}`, firstPrint);
      control.fixtures.set(`launchctl print ${launchdServiceTarget}`, () => processResult());

      const installFiber = yield* service.install().pipe(Effect.forkChild);
      yield* Deferred.await(firstPrint);
      yield* TestClock.adjust(Duration.seconds(120));
      const error = yield* Fiber.join(installFiber).pipe(Effect.flip);

      expect(error._tag).toBe("BootServiceCommandError");
      expect(error.message).toContain("timed out while waiting for the launch agent to stop");
      expect(commands).not.toContain("launchctl enable gui/501/com.t3tools.t3code.service");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("surfaces bootout permission failures while the launch agent remains loaded", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness("darwin");
      yield* service.install();
      commands.length = 0;
      control.fixtures.set("launchctl bootout gui/501/com.t3tools.t3code.service", () =>
        processResult({ code: 1, stderr: "Boot-out failed: 1: Operation not permitted\n" }),
      );

      const error = yield* service.install().pipe(Effect.flip);

      expect(error._tag).toBe("BootServiceCommandError");
      expect(error._tag === "BootServiceCommandError" ? error.step : undefined).toBe(
        "stopping the installed launch agent",
      );
      expect(commands).not.toContain("launchctl enable gui/501/com.t3tools.t3code.service");
    }),
  );

  it.effect("surfaces launchd domain failures during stop verification", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness("darwin");
      yield* service.install();
      commands.length = 0;
      control.fixtures.set(`launchctl print ${launchdServiceTarget}`, () =>
        processResult({ code: 125, stderr: "Could not find domain for user gui: 501" }),
      );

      const error = yield* service.install().pipe(Effect.flip);

      expect(error._tag).toBe("BootServiceCommandError");
      expect(error._tag === "BootServiceCommandError" ? error.step : undefined).toBe(
        "checking whether the launch agent stopped",
      );
      expect(commands).not.toContain("launchctl enable gui/501/com.t3tools.t3code.service");
    }),
  );

  it.effect("surfaces launchd enable failures", () =>
    Effect.gen(function* () {
      const { service, control } = yield* makeHarness("darwin");
      control.fixtures.set("launchctl enable gui/501/com.t3tools.t3code.service", () =>
        processResult({ code: 1, stderr: "Enable failed: 1: Operation not permitted\n" }),
      );

      const error = yield* service.install().pipe(Effect.flip);

      expect(error._tag).toBe("BootServiceCommandError");
      expect(error._tag === "BootServiceCommandError" ? error.step : undefined).toBe(
        "enabling the launch agent",
      );
    }),
  );

  it.effect("keeps failed launch agent installs pending until activation succeeds", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const markerPath = path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE);
      const bootstrap = `launchctl bootstrap gui/501 ${plan.unitPath}`;
      control.failCommand = bootstrap;

      expect((yield* service.install().pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-stopped", "restart-pending"],
      });
      expect(yield* fs.readFileString(markerPath)).toBe("1.2.3\n");

      control.failCommand = undefined;
      commands.length = 0;
      yield* service.install();

      expect(commands).toContain(bootstrap);
      expect(yield* fs.exists(markerPath)).toBe(false);
      expect((yield* service.status).current).toBe(true);
    }),
  );
});
