// oxlint-disable effecttsgo/node-builtin-import -- This test exercises the host runtime using real Node fixture APIs.
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeStream from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import { CiCommandFailure, readOwnedGroupCpu, runCiProcess } from "./lastcode-ci-process.ts";

function writeControllerDeathFixture(cwd: string) {
  NodeFS.writeFileSync(
    NodePath.join(cwd, "descendant.mjs"),
    "process.on('SIGTERM', () => {}); console.log('descendant-ready:' + process.pid); setInterval(() => {}, 1000);",
  );
  NodeFS.writeFileSync(
    NodePath.join(cwd, "launcher.mjs"),
    "import { spawn } from 'node:child_process'; spawn(process.execPath, ['descendant.mjs'], { stdio: 'inherit' }); setInterval(() => {}, 1000);",
  );
  NodeFS.writeFileSync(
    NodePath.join(cwd, "controller.mjs"),
    [
      `import { runCiProcess } from ${JSON.stringify(new URL("./lastcode-ci-process.ts", import.meta.url).href)};`,
      "await runCiProcess({ cwd: process.cwd(), command: process.execPath, args: ['launcher.mjs'], signal: new AbortController().signal, onSpawn: pid => console.log('worker-pid:' + pid) });",
    ].join("\n"),
  );
}

function liveGroupMembers(members: readonly { state: string | undefined }[]) {
  // Zombies have stopped executing; their adopter, rather than CI, owns reaping.
  // Missing state stays live so failed inspection cannot pass cleanup acceptance.
  return members.filter(({ state }) => state?.startsWith("Z") !== true);
}

async function assertControllerDeathWithSubreaper(cwd: string) {
  const output = await new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "python3",
      [NodePath.join(import.meta.dirname, "fixtures/ci-controller-subreaper.py"), process.execPath],
      { cwd, timeout: 20_000 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`Subreaper fixture failed: ${stderr}`, { cause: error }));
        else resolve(stdout);
      },
    );
  });
  NodeProcess.stderr.write(`CI controlled orphan-reaping evidence ${output}`);
  const evidence = JSON.parse(output) as {
    controllerExit: number;
    workerPid: number;
    descendantPid: number;
    subreaperPid: number;
    groupProbeError: number | null;
    reapedGroupProbeError: number | null;
    before: Array<{ state: string }>;
    members: Array<{ pid: number; parentPid: number; state: string }>;
  };
  expect(evidence.controllerExit).toBe(-9);
  expect(evidence.groupProbeError).toBeNull();
  expect(evidence.members.find(({ pid }) => pid === evidence.workerPid)?.state).toBe("Z");
  expect(evidence.members.find(({ pid }) => pid === evidence.descendantPid)?.state).toBe("Z");
  expect(
    evidence.members.every(
      ({ state, parentPid }) => state === "Z" && parentPid === evidence.subreaperPid,
    ),
  ).toBe(true);
  expect(liveGroupMembers(evidence.before)).not.toEqual([]);
  expect(liveGroupMembers(evidence.members)).toEqual([]);
  expect(evidence.reapedGroupProbeError).toBe(NodeOS.constants.errno.ESRCH);
}

describe("CI process ownership", () => {
  it("sees CPU progress from a descendant reaped between samples", async () => {
    const launcher = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        [
          "const { spawnSync } = require('node:child_process');",
          "process.on('message', () => {",
          "  const worker = spawnSync(process.execPath, ['-e', 'while (process.cpuUsage().user < 1_300_000) {}']);",
          "  process.send(worker.status);",
          "});",
          "process.send('ready');",
        ].join("\n"),
      ],
      { detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    const closed = new Promise<void>((resolve) => launcher.once("close", () => resolve()));
    const nextMessage = () => new Promise<unknown>((resolve) => launcher.once("message", resolve));
    try {
      expect(await nextMessage()).toBe("ready");
      const group = launcher.pid!;
      const before = readOwnedGroupCpu(group);
      const reaped = nextMessage();
      launcher.send("run");
      expect(await reaped).toBe(0);
      const after = readOwnedGroupCpu(group);
      expect([...before!.keys()]).toEqual([group]);
      expect([...after!.keys()]).toEqual([group]);
      const beforeCpu = before!.get(group)!;
      const afterCpu = after!.get(group)!;
      if (NodeProcess.platform === "darwin") {
        expect(BigInt(afterCpu.childCpu!)).toBeGreaterThan(BigInt(beforeCpu.childCpu!));
      } else {
        const ticksPerSecond = BigInt(
          NodeChildProcess.execFileSync("getconf", ["CLK_TCK"], {
            encoding: "utf8",
            timeout: 5_000,
          }).trim(),
        );
        expect(BigInt(afterCpu.childCpu!) - BigInt(beforeCpu.childCpu!)).toBeGreaterThanOrEqual(
          ticksPerSecond,
        );
      }
    } finally {
      launcher.kill();
      await closed;
    }
  });

  it("fails a silent idle test and stops only its own process group", async () => {
    const unrelated = NodeChildProcess.spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { detached: true, stdio: "ignore" },
    );
    const unrelatedClosed = new Promise((resolve) => unrelated.once("close", resolve));
    const launcher = [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', process.argv[1]], { stdio: 'inherit' });",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const stalledWorker = [
      "process.on('SIGTERM', () => {});",
      "console.log('last test output, worker PID ' + process.pid);",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    let group: number | undefined;
    let output = "";
    try {
      const failure = await runCiProcess({
        cwd: process.cwd(),
        command: process.execPath,
        args: ["-e", launcher, stalledWorker],
        signal: AbortSignal.timeout(12_000),
        idleTimeoutMs: 2_000,
        terminationGraceMs: 100,
        onSpawn: (pid) => {
          group = pid;
        },
        onOutput: (chunk) => {
          output += chunk;
        },
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CiCommandFailure);
      const workerPid = /last test output, worker PID (\d+)/u.exec(output)?.[1];
      expect(workerPid).toBeDefined();
      expect(failure).toHaveProperty(
        "message",
        expect.stringContaining(`No output or CPU progress for 2s in owned process group ${group}`),
      );
      expect(failure).toHaveProperty(
        "message",
        expect.stringMatching(new RegExp(`Last sample.*\\b${workerPid} `)),
      );
      expect(unrelated.kill(0)).toBe(true);
      const processes = NodeChildProcess.execFileSync("/bin/ps", ["-A", "-o", "pgid=,stat="], {
        encoding: "utf8",
        timeout: 5_000,
      });
      const members = processes
        .split("\n")
        .map((line) => line.trim().split(/\s+/u))
        .filter(([pgid]) => Number(pgid) === group)
        .map(([, state]) => ({ state }));
      expect(liveGroupMembers(members)).toEqual([]);
    } finally {
      unrelated.kill();
      await unrelatedClosed;
    }
  });

  it.each([
    {
      progress: "silent descendant CPU",
      // Stay busy past the idle window even on a runner with a small CPU share.
      script: [
        "const { spawn } = require('node:child_process');",
        "const worker = spawn(process.execPath, ['-e', 'const deadline = performance.now() + 3_200; while (performance.now() < deadline) {}'], { stdio: 'inherit' });",
        "worker.on('close', code => { if (code === 0) console.log('finished'); else process.exitCode = code ?? 1; });",
      ].join("\n"),
    },
    {
      progress: "stderr output from a mostly sleeping command",
      script: [
        "const timer = setInterval(() => console.error('still working'), 250);",
        "setTimeout(() => { clearInterval(timer); console.log('finished'); }, 3_200);",
      ].join("\n"),
    },
  ])("lets a step run past the idle window with $progress", async ({ script }) => {
    let output = "";
    await runCiProcess({
      cwd: process.cwd(),
      command: process.execPath,
      args: ["-e", script],
      signal: AbortSignal.timeout(14_000),
      idleTimeoutMs: 2_000,
      terminationGraceMs: 100,
      onOutput: (chunk) => {
        output += chunk;
      },
    });
    expect(output).toContain("finished");
  });

  it("tees both channels completely through a bounded slow sink and waits for its drain", async () => {
    const bytesPerChannel = 1024 * 1024;
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-ci-output-"));
    const sinkFile = NodePath.join(directory, "output.log");
    const received: Buffer[] = [];
    let retained = "";
    let total = 0;
    let maximumBuffered = 0;
    let releaseFirst!: () => void;
    let releaseLast!: () => void;
    let firstWritten!: () => void;
    let lastWritten!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      firstWritten = resolve;
    });
    const lastWrite = new Promise<void>((resolve) => {
      lastWritten = resolve;
    });
    const output = new NodeStream.Writable({
      highWaterMark: 1024,
      write(chunk: Buffer, _encoding, callback) {
        if (chunk.length === 0) {
          callback();
          return;
        }
        maximumBuffered = Math.max(maximumBuffered, output.writableLength);
        received.push(Buffer.from(chunk));
        total += chunk.length;
        const flush = () => NodeFS.appendFile(sinkFile, chunk, callback);
        if (received.length === 1) {
          releaseFirst = () => {
            releaseFirst = () => {};
            flush();
          };
          firstWritten();
        } else if (total === bytesPerChannel * 2) {
          releaseLast = () => {
            releaseLast = () => {};
            flush();
          };
          lastWritten();
        } else {
          flush();
        }
      },
    });
    const controller = new AbortController();
    let completed = false;
    const command = runCiProcess({
      cwd: process.cwd(),
      command: process.execPath,
      args: [
        "-e",
        [
          "const {once} = require('node:events');",
          `async function send(stream, byte) { for(let n=0;n<${bytesPerChannel / 16384};n++) if(!stream.write(Buffer.alloc(16384,byte))) await once(stream,'drain'); }`,
          "Promise.all([send(process.stdout,65),send(process.stderr,66)]).catch(error => { console.error(error); process.exitCode=1; });",
        ].join("\n"),
      ],
      signal: controller.signal,
      terminationGraceMs: 50,
      output,
      onOutput: (chunk) => {
        retained += chunk;
      },
    });
    void command.then(
      () => {
        completed = true;
      },
      () => {},
    );
    try {
      await firstWrite;
      expect(completed).toBe(false);
      expect(output.writableNeedDrain).toBe(true);
      releaseFirst();
      await lastWrite;
      expect(completed).toBe(false);
      expect(output.writableNeedDrain).toBe(true);
      releaseLast();
      await command;
      const text = Buffer.concat(received).toString();
      expect(text).toBe(retained);
      expect(NodeFS.readFileSync(sinkFile, "utf8")).toBe(text);
      expect(text.length).toBe(bytesPerChannel * 2);
      expect(text.replaceAll("A", "").length).toBe(bytesPerChannel);
      expect(text.replaceAll("B", "").length).toBe(bytesPerChannel);
      expect(maximumBuffered).toBeLessThanOrEqual(256 * 1024);
      expect(output.writableEnded).toBe(false);
      expect(output.destroyed).toBe(false);
    } finally {
      controller.abort();
      releaseFirst?.();
      releaseLast?.();
      await command.catch(() => {});
      output.destroy();
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(["cancel", "write error"])("cleans up blocked output after %s", async (failure) => {
    const controller = new AbortController();
    let writing!: () => void;
    let release!: (error?: Error) => void;
    const blocked = new Promise<void>((resolve) => {
      writing = resolve;
    });
    const output = new NodeStream.Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        release = (error) => {
          release = () => {};
          callback(error);
        };
        writing();
      },
    });
    const command = runCiProcess({
      cwd: process.cwd(),
      command: process.execPath,
      args: ["-e", "process.stdout.write('blocked'); setInterval(() => {},1000);"],
      signal: controller.signal,
      terminationGraceMs: 50,
      output,
    });
    const rejected = expect(command).rejects.toThrow(
      failure === "cancel" ? "cancelled while blocked" : "destination write failed",
    );
    try {
      await blocked;
      expect(output.writableNeedDrain).toBe(true);
      if (failure === "cancel") controller.abort(new Error("cancelled while blocked"));
      else release(new Error("destination write failed"));
      await rejected;
      if (failure === "cancel") expect(output.destroyed).toBe(false);
      expect(output.writableEnded).toBe(false);
    } finally {
      controller.abort();
      release?.();
      await command.catch(() => {});
      output.destroy();
    }
  });

  it("finishes descendant cleanup after its controller dies", async () => {
    const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-ci-controller-"));
    let workerPid: number | undefined;
    let descendantPid: number | undefined;
    let controller: NodeChildProcess.ChildProcess | undefined;
    const groupState = () => {
      const snapshot = NodeChildProcess.spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], {
        encoding: "utf8",
        timeout: 5_000,
      });
      return {
        status: snapshot.status,
        error: snapshot.error?.message,
        members: snapshot.stdout
          ?.split("\n")
          .map((line) => line.trim().split(/\s+/u))
          .filter((fields) => Number(fields[2]) === workerPid)
          .map(([pid, parentPid, group, state]) => ({ pid, parentPid, group, state })),
      };
    };
    const recordEvidence = (
      phase: string,
      snapshot: ReturnType<typeof groupState>,
      probeError?: unknown,
    ) => {
      NodeProcess.stderr.write(
        `CI controller-death process evidence ${JSON.stringify({
          phase,
          controllerPid: controller?.pid,
          workerPid,
          descendantPid,
          groupProbeError:
            probeError instanceof Error && "code" in probeError ? probeError.code : null,
          ...snapshot,
        })}\n`,
      );
    };
    try {
      writeControllerDeathFixture(cwd);
      if (NodeProcess.platform === "linux") {
        // Pipe EOF can precede the zombie transition. Wait on owned children.
        await assertControllerDeathWithSubreaper(cwd);
        return;
      }
      controller = NodeChildProcess.spawn(process.execPath, ["controller.mjs"], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      const ownedController = controller;
      ownedController.stdout!.on("data", (data: Buffer) => {
        output += data.toString();
        const pid = /worker-pid:(\d+)\r?\n/u.exec(output)?.[1];
        if (pid) workerPid = Number(pid);
        const descendant = /descendant-ready:(\d+)\r?\n/u.exec(output)?.[1];
        if (descendant && workerPid !== undefined && descendantPid === undefined) {
          descendantPid = Number(descendant);
          recordEvidence("before-controller-death", groupState());
          ownedController.kill("SIGKILL");
        }
      });
      await new Promise<void>((resolve, reject) => {
        ownedController.once("error", reject);
        ownedController.once("close", () => resolve());
      });
      // Inherited pipe closure marks termination. Orphan zombies can keep
      // kill(-group, 0) successful until their adopter reaps them.
      expect(output).toContain("descendant-ready");
      expect(workerPid).toBeDefined();
      let probeError: unknown;
      try {
        process.kill(-workerPid!, 0);
      } catch (error) {
        probeError = error;
      }
      const stopped = groupState();
      recordEvidence("after-output-pipe-close", stopped, probeError);
      expect(stopped.error).toBeUndefined();
      expect(stopped.status).toBe(0);
      expect(stopped.members).toBeDefined();
      expect(liveGroupMembers(stopped.members!)).toEqual([]);
    } finally {
      controller?.kill("SIGKILL");
      if (workerPid !== undefined) {
        try {
          process.kill(-workerPid, "SIGKILL");
        } catch {
          // The captured worker's group has already been reaped.
        }
      }
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reports an unsuccessful command", async () => {
    await expect(
      runCiProcess({
        cwd: process.cwd(),
        command: process.execPath,
        args: ["-e", "process.exit(7)"],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("exit code 7");
  });

  it("does not spawn work after cancellation", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled before launch"));
    expect(() =>
      runCiProcess({
        cwd: process.cwd(),
        command: process.execPath,
        args: [],
        signal: controller.signal,
      }),
    ).toThrow("cancelled before launch");
  });

  it("does not start the check before ownership has been recorded", async () => {
    const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-ci-start-"));
    try {
      const marker = NodePath.join(cwd, "started");
      await expect(
        runCiProcess({
          cwd,
          command: process.execPath,
          args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`],
          signal: new AbortController().signal,
          terminationGraceMs: 50,
          onSpawn: () => {
            throw new Error("ownership recording failed");
          },
        }),
      ).rejects.toThrow("ownership recording failed");
      expect(NodeFS.existsSync(marker)).toBe(false);
    } finally {
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("rejects a successful launcher that leaves a descendant running", async () => {
    const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-ci-orphan-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(cwd, "launcher.mjs"),
        [
          "import { spawn } from 'node:child_process';",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'ci-survivor-fixture'], { stdio: 'inherit' });",
          "child.once('spawn', () => process.exit(0));",
        ].join("\n"),
      );
      await expect(
        runCiProcess({
          cwd,
          command: process.execPath,
          args: ["launcher.mjs"],
          signal: new AbortController().signal,
          terminationGraceMs: 50,
        }),
      ).rejects.toThrow(
        /CI launcher exited before its owned descendants stopped\.\nProcess group \d+ before cleanup \(showing 1 of 1\):\nPID \d+, PPID \d+, started [^\n]+ UTC, state \S+, command [^\n]+ ci-survivor-fixture/u,
      );
    } finally {
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("cancels resistant descendants before completing", async () => {
    const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-ci-process-"));
    const controller = new AbortController();
    try {
      NodeFS.writeFileSync(
        NodePath.join(cwd, "descendant.mjs"),
        [
          "process.on('SIGTERM', () => {});",
          "process.stdout.write('descendant-ready\\n');",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );
      NodeFS.writeFileSync(
        NodePath.join(cwd, "launcher.mjs"),
        [
          "import { spawn } from 'node:child_process';",
          "spawn(process.execPath, ['descendant.mjs'], { stdio: ['ignore', process.stdout, process.stderr] });",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );
      let output = "";
      const command = runCiProcess({
        cwd,
        command: process.execPath,
        args: ["launcher.mjs"],
        signal: controller.signal,
        terminationGraceMs: 50,
        onOutput: (data) => {
          output += data;
          if (output.includes("descendant-ready"))
            controller.abort(new Error("requested cancellation"));
        },
      });
      // The descendant inherits the captured stdout pipe. Its close is the
      // persisted milestone proving it is gone; no sleep or status polling.
      await expect(command).rejects.toThrow("requested cancellation");
      expect(output).toContain("descendant-ready");
    } finally {
      controller.abort();
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
