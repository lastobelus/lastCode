import { assert } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePtyAdapter from "./NodePtyAdapter.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "./Manager.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import {
  encodeUnknownJson,
  FakePtyAdapter,
  openInput,
  createManager,
  layerWithHostPlatform,
  terminalManagerTests,
} from "./Manager.testkit.ts";

// The server omits DOM types, which include TypeScript's WebAssembly declarations.

const POWERSHELL_ARGS = [
  "-NoLogo",
  "-NoExit",
  "-Command",
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()",
];

terminalManagerTests("TerminalManager shell choice and fallback", (it) => {
  it.effect("retries with fallback shells when preferred shell spawn fails", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const missingShell =
        platform === "win32" ? "C:\\definitely\\missing-shell.exe" : "/definitely/missing-shell -l";
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => missingShell,
      });
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs.length).toBeGreaterThanOrEqual(2);
      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(
        platform === "win32" ? missingShell : "/definitely/missing-shell",
      );

      if (platform === "win32") {
        expect(
          ptyAdapter.spawnInputs.some(
            (input) =>
              input.shell === "pwsh.exe" ||
              input.shell === "powershell.exe" ||
              input.shell === "cmd.exe",
          ),
        ).toBe(true);
      } else {
        expect(
          ptyAdapter.spawnInputs
            .slice(1)
            .some((input) => input.shell !== "/definitely/missing-shell"),
        ).toBe(true);
      }
    }),
  );

  it.effect(
    "writes completion syntax for the fallback shell instead of the configured fish shell",
    () =>
      Effect.gen(function* () {
        const env = { SHELL: "/missing/fish" };
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, { env }).pipe(
          Effect.provide(layerWithHostPlatform("linux")),
        );
        ptyAdapter.spawnFailures.push(new Error("spawn fish ENOENT"));
        const written = yield* Deferred.make<void>();
        const terminals = TerminalManager.TerminalManager.of({
          ...manager,
          write: (input) =>
            manager.write(input).pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
        });
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(TerminalManager.TerminalManager, terminals),
              WorkspaceAcquisitionTestkit.layer,
              Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
                admit: (_kind, effect) => effect,
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              ServerSettings.layerTest(),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Environment, env),
            ),
          ),
        );
        yield* runner.runForThread({
          threadId: "thread-setup-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-setup-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        });
        const process = ptyAdapter.processes[0]!;
        process.emitData("\x1b[?2004h");
        yield* Deferred.await(written);
        const command = process.writes[0]!;
        expect(command).toContain('"$?"');
      }),
  );

  it.effect.each([
    { platform: "win32", shell: String.raw`C:\Program Files\Git\bin\bash.exe` },
    { platform: "linux", shell: "/opt/custom shell/bin/bash" },
  ] as const)("prefers the configured terminal shell on $platform: $shell", ({ platform, shell }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
  );

  // POSIX exec failures are asynchronous in node-pty; ConPTY has a separate readiness protocol.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "resolves configured shells and falls back from invalid paths with the real PTY adapter",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-real-shell-" });
        const nonExecutable = path.join(baseDir, "not-executable");
        yield* fs.writeFileString(nonExecutable, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(nonExecutable, 0o644);
        const ptyAdapter = yield* PtyAdapter.PtyAdapter.pipe(Effect.provide(NodePtyAdapter.layer));
        const toolsDir = path.join(baseDir, "tools");
        const customShell = path.join(toolsDir, "custom-shell");
        yield* fs.makeDirectory(toolsDir);
        yield* fs.writeFileString(customShell, "#!/bin/sh\nexec /bin/sh\n");
        yield* fs.chmod(customShell, 0o755);
        const spacedDir = path.join(baseDir, "shells ");
        const spacedShell = path.join(spacedDir, "custom-shell");
        yield* fs.makeDirectory(spacedDir);
        yield* fs.writeFileString(spacedShell, "#!/bin/sh\nexec /bin/sh\n");
        yield* fs.chmod(spacedShell, 0o755);
        for (const { shell, searchPath, cwd, expectedShell } of [
          { shell: path.join(baseDir, "missing"), searchPath: "/bin", expectedShell: "/bin/sh" },
          { shell: nonExecutable, searchPath: "/bin", expectedShell: "/bin/sh" },
          { shell: "custom-shell", searchPath: "./tools", expectedShell: customShell },
          { shell: "custom-shell", searchPath: toolsDir, expectedShell: customShell },
          { shell: "custom-shell", searchPath: '"./tools"', expectedShell: customShell },
          { shell: "custom-shell", searchPath: ":/bin", cwd: toolsDir, expectedShell: customShell },
          { shell: "custom-shell", searchPath: `${spacedDir}:/bin`, expectedShell: spacedShell },
        ] as ReadonlyArray<{
          shell: string;
          searchPath: string;
          cwd?: string;
          expectedShell: string;
        }>) {
          const spawnedShells: string[] = [];
          const manager = yield* TerminalManager.makeWithOptions({
            logsDir: path.join(baseDir, "logs"),
            ptyAdapter: {
              spawn: (input) => {
                spawnedShells.push(input.shell);
                return ptyAdapter.spawn(input);
              },
            },
            shellResolver: () => "/bin/sh",
            env: { ...process.env, T3CODE_TERMINAL_SHELL: shell, PATH: searchPath },
          });
          const snapshot = yield* manager.open(openInput({ cwd: cwd ?? baseDir }));
          expect(spawnedShells).toEqual([expectedShell]);
          expect(snapshot.status).toBe("running");
          yield* manager.close({ threadId: "thread-1" });
        }
      }).pipe(Effect.provide(WorkspaceAcquisitionTestkit.layer)),
  );

  it.effect("prefers the configured terminal shell on win32", () =>
    Effect.gen(function* () {
      const shell = String.raw`C:\Program Files\Git\bin\bash.exe`;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
  );

  it.effect("preserves Windows Path casing when appending managed ACP binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-terminal-acp-path-",
      });
      const installBin = path.join(
        cacheDir,
        "tools",
        "example-agent",
        "1.2.3",
        "windows-x86_64",
        "bin",
      );
      yield* fileSystem.makeDirectory(installBin, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              id: "example-agent",
              name: "Example Agent",
              version: "1.2.3",
              description: "ACP Registry test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://registry.test/example-agent.zip",
                    cmd: "bin/example-agent.exe",
                  },
                },
              },
            },
          ],
        }),
      );
      const { manager, ptyAdapter } = yield* createManager(5, {
        managedBinaryCacheDir: cacheDir,
        managedBinaryToolsDir: path.join(cacheDir, "tools"),
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWithHostPlatform("win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
          ),
        ),
      );

      yield* manager.open(openInput());

      const spawnEnv = ptyAdapter.spawnInputs[0]?.env;
      expect(spawnEnv?.PATH).toBeUndefined();
      expect(spawnEnv?.Path).toBe(`C:\\Windows\\System32;${installBin}`);
    }),
  );

  it.effect("falls back to built-in PowerShell by absolute path on Windows", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        env: {
          T3CODE_TERMINAL_SHELL: "C:\\missing\\custom-shell.exe",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn custom-shell.exe ENOENT"),
        new Error("spawn pwsh.exe ENOENT"),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "C:\\missing\\custom-shell.exe",
        "pwsh.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ]);
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(POWERSHELL_ARGS);
      expect(ptyAdapter.spawnInputs[2]?.args).toEqual(POWERSHELL_ARGS);
    }),
  );

  it.effect("closes an idle cmd fallback before rejecting its completion wrapper", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
        env: { SystemRoot: "C:\\Windows" },
        subprocessInspector: () =>
          Effect.succeed({
            hasRunningSubprocess: false,
            childCommand: null,
            processIds: [],
          }),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn pwsh ENOENT"),
        new Error("spawn WindowsPowerShell ENOENT"),
        new Error("spawn powershell ENOENT"),
      );
      const runner = yield* ProjectSetupScriptRunner.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(TerminalManager.TerminalManager, manager),
            WorkspaceAcquisitionTestkit.layer,
            Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
              admit: (_kind, effect) => effect,
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
            }),
            ServerSettings.layerTest(),
          ),
        ),
      );
      const error = yield* runner
        .runForThread({
          threadId: "thread-cmd-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-cmd-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("ProjectSetupScriptUnsupportedShellError");
      expect(ptyAdapter.spawnInputs.at(-1)?.shell).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(ptyAdapter.processes[0]?.writes).toEqual([]);
      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("starts bash as a login shell on macOS and Windows", () =>
    Effect.gen(function* () {
      for (const [platform, shell, args] of [
        ["darwin", "/bin/bash", ["-l"]],
        ["darwin", "/opt/homebrew/bin/bash", ["-l"]],
        ["linux", "/bin/bash", undefined],
        ["win32", "C:\\Program Files\\Git\\bin\\bash.exe", ["--login", "-i"]],
        ["win32", "C:/Program Files/Git/bin/bash.exe", ["--login", "-i"]],
        ["darwin", "/bin/zsh", ["-l", "-o", "nopromptsp"]],
        ["linux", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/opt/team\\zsh", undefined],
        ["win32", "pwsh.exe", POWERSHELL_ARGS],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());
        expect.soft(ptyAdapter.spawnInputs[0]?.args, `${platform} ${shell}`).toEqual(args);
      }
    }),
  );

  it.effect("starts zsh as a login shell on macOS so ~/.zprofile is read", () =>
    Effect.gen(function* () {
      for (const shell of ["/bin/zsh", "/opt/homebrew/bin/zsh"]) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform("darwin")));
        yield* manager.open(openInput());
        const args = ptyAdapter.spawnInputs[0]?.args ?? [];
        expect.soft(args, shell).toContain("-l");
        expect.soft(args, shell).toEqual(expect.arrayContaining(["-o", "nopromptsp"]));
      }
    }),
  );
});
