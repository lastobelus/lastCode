import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import * as BootService from "./bootService.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import {
  decodeServiceUnit,
  disabledServiceTask,
  serviceTaskIsDisabled,
} from "./serviceProtocol.ts";

export const SCHTASKS = "D:\\WinNT\\System32\\schtasks.exe";

export const macInstallerPath =
  "/opt/homebrew/bin:/Users/theo/.npm-global/bin:/Users/theo/.nvm/versions/node/v22.16.0/bin:/usr/bin:/bin";

export const launchdServiceTarget = "gui/501/com.t3tools.t3code.service";
export const launchdNotLoadedMessage =
  'Could not find service "com.t3tools.t3code.service" in domain for user gui: 501';

export const processResult = ({
  stdout = "",
  stderr = "",
  code = 0,
  timedOut = false,
  stdoutTruncated = false,
  stderrTruncated = false,
  stdoutInvalidUtf8 = false,
  stderrInvalidUtf8 = false,
}: Partial<Omit<ProcessRunner.ProcessRunOutput, "code">> & {
  readonly code?: number;
} = {}): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut,
  stdoutTruncated,
  stderrTruncated,
  stdoutInvalidUtf8,
  stderrInvalidUtf8,
});

export const makeHarness = Effect.fn("test.make_boot_service_harness")(function* (
  platform: NodeJS.Platform = "linux",
  installerPath = macInstallerPath,
  xdgConfigHome?: string,
  managerXdgConfigHome = xdgConfigHome,
  installBinDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-test-" });
  const managerUnitDir = path.join(
    managerXdgConfigHome !== undefined && path.isAbsolute(managerXdgConfigHome)
      ? managerXdgConfigHome
      : path.join(home, ".config"),
    "systemd",
    "user",
  );
  const baseDir = path.join(home, ".t3");
  const statePath = path.join(baseDir, "runtime", "service-state.json");
  const runtime = pinnedRuntimePaths(path, baseDir, "1.2.3", platform);
  yield* fs.makeDirectory(path.dirname(runtime.entryPath), { recursive: true });
  yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n");
  yield* fs.writeFileString(runtime.sentinelPath, "1.2.3\n");

  const markersAtStop: boolean[] = [];
  const markersAtPreparation: boolean[] = [];
  const commands: string[] = [];
  const invocations: ProcessRunner.ProcessRunInput[] = [];
  const timeouts = new Map<string, unknown>();
  const control: {
    failCommand: string | undefined;
    interruptCommand?: string;
    stateAfterStop?: string;
    /** `undefined` makes `loginctl show-user` fail, as when logind does not know the user. */
    linger: string | undefined;
    managerReachable: boolean;
    /** The user bus is found only through `XDG_RUNTIME_DIR`, as without a login session. */
    busNeedsRuntimeDir: boolean;
    lingerStartsManager: boolean;
    enabled: boolean;
    active: boolean;
    /** systemd refuses starts until `reset-failed`, as after `StartLimitBurst` trips. */
    startLimitHit: boolean;
    /** A Windows launcher: it holds its lock until its task ends. */
    launcher?: { readonly close: () => void };
    /** Task Scheduler's own copy of the task. */
    task?: { xml: string; enabled: boolean };
    fixtures: Map<string, (call: number) => ProcessRunner.ProcessRunOutput>;
    callCounts: Map<string, number>;
    signals: Map<string, Deferred.Deferred<void>>;
  } = {
    failCommand: undefined,
    linger: "yes",
    managerReachable: true,
    busNeedsRuntimeDir: false,
    lingerStartsManager: true,
    enabled: true,
    active: true,
    startLimitHit: false,
    fixtures: new Map(),
    callCounts: new Map(),
    signals: new Map(),
  };
  type Input = ProcessRunner.ProcessRunInput;
  const stop = "systemctl --user stop t3code.service";
  const enable = "systemctl --user enable t3code.service";
  const restart = "systemctl --user restart t3code.service";
  const stopCommands = new Set([
    stop,
    "systemctl --user disable --now t3code.service",
    "systemctl --user restart --no-block t3code.service",
  ]);
  const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
  const isBootout = (input: Input) => input.command === "launchctl" && input.args[0] === "bootout";
  const observeMarker = Effect.fn(function* (input: Input, command: string) {
    if (stopCommands.has(command) || isBootout(input)) {
      markersAtStop.push(yield* fs.exists(marker));
    } else if (command === "systemctl --user daemon-reload") {
      markersAtPreparation.push(yield* fs.exists(marker));
    } else if (input.command === SCHTASKS) {
      if (input.args[0] === "/End") markersAtStop.push(yield* fs.exists(marker));
      if (input.args[0] === "/Create") markersAtPreparation.push(yield* fs.exists(marker));
    }
  });
  const updateTask = Effect.fn(function* (args: Input["args"]) {
    switch (args[0]) {
      case "/Create": {
        const xml = decodeServiceUnit(yield* fs.readFile(args[2] ?? ""));
        control.task = { xml, enabled: !serviceTaskIsDisabled(xml) };
        break;
      }
      case "/Change":
        if (control.task) control.task.enabled = args.includes("/ENABLE");
        break;
      case "/Delete":
        delete control.task;
        break;
      case "/End":
        control.launcher?.close();
        break;
    }
  });
  const applyCommand = Effect.fn(function* (input: Input, command: string) {
    if (input.command === SCHTASKS) return yield* updateTask(input.args);
    if (command.startsWith("loginctl enable-linger --no-ask-password ")) {
      control.linger = "yes";
      control.managerReachable ||= control.lingerStartsManager;
    }
    if (command === enable || command.startsWith("launchctl enable ")) control.enabled = true;
    if (command.startsWith("launchctl bootstrap ")) control.active = true;
    if (command.startsWith("systemctl --user restart ") && !control.startLimitHit)
      control.active = true;
  });
  const taskResponse = (input: Input, missing: boolean) => {
    const task = control.task;
    const xml = task?.enabled === false ? disabledServiceTask(task.xml) : (task?.xml ?? "");
    const missingCode = input.args.includes("/HRESULT") ? 0x80070002 : 1;
    return processResult({
      stdout: input.args.includes("/XML") ? xml : "",
      code: missing ? missingCode : 0,
    });
  };
  const managerUnavailable = (input: Input) =>
    !control.managerReachable ||
    (control.busNeedsRuntimeDir && input.env?.XDG_RUNTIME_DIR === undefined);
  const systemdResponse = (input: Input, command: string, unitOutsideManager: boolean) => {
    if (command === "systemctl --user show-environment")
      return processResult({ code: Number(managerUnavailable(input)) });
    switch (input.args[1]) {
      case "is-active":
        return processResult({ code: Number(!control.active) });
      case "is-enabled":
        return processResult({
          stdout: control.enabled ? "enabled\n" : "disabled\n",
          code: Number(!control.enabled),
        });
      default:
        return processResult({ code: Number(unitOutsideManager) });
    }
  };
  const launchdResponse = (input: Input, command: string) => {
    if (isBootout(input)) control.active = false;
    if (command === `launchctl print ${launchdServiceTarget}` && !control.active) {
      return processResult({ code: 113, stderr: `Bad request.\n${launchdNotLoadedMessage}\n` });
    }
    if (input.args[0] === "print-disabled") {
      return processResult({
        stdout: `disabled services = {\n\t"${BootService.BOOT_SERVICE_LAUNCHD_LABEL}" => ${control.enabled ? "enabled" : "disabled"}\n}\n`,
      });
    }
    return processResult();
  };
  const response = (
    input: Input,
    command: string,
    missing: boolean,
    unitOutsideManager: boolean,
  ) => {
    switch (input.command) {
      case "busctl":
        return processResult({
          stdout: JSON.stringify({
            type: "as",
            data: [
              "/usr/lib/systemd/user",
              `${managerUnitDir}.control`,
              "/run/user/501/systemd/transient",
              managerUnitDir,
              "/etc/systemd/user",
            ],
          }),
          code: Number(managerUnavailable(input)),
        });
      case SCHTASKS:
        return taskResponse(input, missing);
      case "launchctl":
        return launchdResponse(input, command);
      case "systemctl":
        return systemdResponse(input, command, unitOutsideManager);
      case "loginctl":
        if (input.args[0] === "show-user")
          return processResult({
            stdout: `${control.linger ?? ""}\n`,
            code: Number(control.linger === undefined),
          });
        return processResult();
      default:
        return processResult({
          stdout:
            input.args[0] === "--version"
              ? `t3 v${/versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1] ?? "1.2.3"}\n`
              : "",
        });
    }
  };
  const recordCall = Effect.fn(function* (command: string) {
    const call = (control.callCounts.get(command) ?? 0) + 1;
    control.callCounts.set(command, call);
    const signal = control.signals.get(command);
    if (signal !== undefined) yield* Deferred.succeed(signal, undefined);
    return control.fixtures.get(command)?.(call);
  });
  const recordStop = Effect.fn(function* (input: Input, command: string) {
    // A timed-out stop may still stop the service.
    if (command === stop) control.active = false;
    if (command !== stop && !isBootout(input)) return;
    if (control.stateAfterStop !== undefined)
      yield* fs.writeFileString(statePath, control.stateAfterStop);
  });
  const taskIsMissing = (input: Input) =>
    input.command === SCHTASKS && input.args[0] !== "/Create" && control.task === undefined;
  const runner = ProcessRunner.ProcessRunner.of({
    run: Effect.fn("test.run_boot_service_command")(function* (input: Input) {
      const command = `${input.command} ${input.args.join(" ")}`;
      commands.push(command);
      yield* observeMarker(input, command);
      if (command === control.interruptCommand) return yield* Effect.interrupt;
      invocations.push(input);
      timeouts.set(command, input.timeout);
      if (command === "systemctl --user reset-failed t3code.service") control.startLimitHit = false;
      // A nonblocking restart queues successfully even when systemd refuses to start.
      const failed =
        command === control.failCommand || (command === restart && control.startLimitHit);
      const missing = taskIsMissing(input);
      if (!failed) yield* applyCommand(input, command);
      const unitOutsideManager =
        command === enable && !(yield* fs.exists(path.join(managerUnitDir, "t3code.service")));
      yield* recordStop(input, command);
      const fixture = yield* recordCall(command);
      if (fixture) return fixture;
      if (failed) return processResult({ code: 1 });
      return response(input, command, missing, unitOutsideManager);
    }, Effect.orDie),
  });
  const createService = Effect.fn("test.create_boot_service")(function* (
    serviceBaseDir: string,
    cliVersion: string,
    hostExecPath: string,
  ) {
    const paths = pinnedRuntimePaths(path, serviceBaseDir, cliVersion, platform);
    yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
    yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n");
    yield* fs.writeFileString(paths.sentinelPath, `${cliVersion}\n`);
    return yield* BootService.make({
      baseDir: serviceBaseDir,
      logsDir: path.join(serviceBaseDir, "userdata", "logs"),
      cliVersion,
      host: { execPath: hostExecPath },
    });
  });
  const makeService = ({
    environmentPath = installerPath,
    cliVersion = "1.2.3",
    serviceBaseDir = baseDir,
    insideService = false,
    hostExecPath = "/usr/bin/t3",
    underSudo = false,
    serviceInstallBinDir = installBinDir,
  }: {
    environmentPath?: string;
    cliVersion?: string;
    serviceBaseDir?: string;
    insideService?: boolean;
    hostExecPath?: string;
    underSudo?: boolean;
    serviceInstallBinDir?: string | null;
  } = {}) =>
    createService(serviceBaseDir, cliVersion, hostExecPath).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.UserId, underSudo ? 0 : 501),
          Layer.succeed(HostProcess.ExecutablePath, hostExecPath),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no release download expected")),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: home,
                ...(serviceInstallBinDir == null
                  ? {}
                  : { T3CODE_INSTALL_BIN_DIR: serviceInstallBinDir }),
                ...(xdgConfigHome === undefined ? {} : { XDG_CONFIG_HOME: xdgConfigHome }),
                USERPROFILE: home,
                LOCALAPPDATA: path.join(home, "AppData", "Local"),
                USERDOMAIN: "PC",
                windir: "D:\\WinNT",
                USERNAME: "theo",
                ...(!environmentPath ? {} : { PATH: environmentPath }),
                ...(insideService
                  ? {
                      T3_BOOT_SERVICE_UNIT:
                        platform === "win32" ? "t3code-task.xml" : "t3code.service",
                    }
                  : {}),
                ...(underSudo ? { SUDO_USER: "julius" } : {}),
              },
            }),
          ),
        ),
      ),
    );
  const service = yield* makeService();
  return {
    service,
    makeService,
    fs,
    home,
    baseDir,
    statePath,
    commands,
    invocations,
    timeouts,
    markersAtStop,
    markersAtPreparation,
    control,
    runtime,
  };
});
