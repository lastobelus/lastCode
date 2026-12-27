// oxlint-disable effecttsgo/node-builtin-import -- verifies native task caching in isolated subprocesses.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  advisoryRuntimeIdentity,
  cacheSummaryPaths,
  isolateAdvisoryCache,
  readRunSummary,
} from "./cached-tests.ts";

describe("cachedTestTasks", () => {
  it("isolates advisory summaries and refuses overlapping ownership", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "advisory-summary-"));
    try {
      const shared = NodePath.join(directory, "shared/v18");
      const isolated = NodePath.join(directory, "advisory");
      await NodeFSP.mkdir(shared, { recursive: true });
      await NodeFSP.mkdir(NodePath.join(isolated, "v18"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(shared, "last-summary.json"), "unrelated");
      await NodeFSP.writeFile(NodePath.join(isolated, "v18/last-summary.json"), "stale");
      const release = isolateAdvisoryCache(isolated);
      try {
        expect(cacheSummaryPaths(isolated)).toEqual([]);
        expect(() => isolateAdvisoryCache(isolated)).toThrow();
        const receipt = NodePath.join(isolated, "v18/last-summary.json");
        await NodeFSP.writeFile(receipt, "current");
        expect(cacheSummaryPaths(isolated)).toEqual([receipt]);
        expect(await NodeFSP.readFile(NodePath.join(shared, "last-summary.json"), "utf8")).toBe(
          "unrelated",
        );
      } finally {
        release();
      }
      isolateAdvisoryCache(isolated)();
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const interrupted = NodeChildProcess.spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { isolateAdvisoryCache } from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "cached-tests.ts")).href)};
const release = isolateAdvisoryCache(${JSON.stringify(isolated)});
process.on("exit", release);
process.kill(process.pid, ${JSON.stringify(signal)});`,
          ],
          { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
        );
        expect(interrupted.error).toBeUndefined();
        expect(interrupted.signal).toBe(signal);
        isolateAdvisoryCache(isolated)();
      }
      const staleWorker = NodeChildProcess.spawnSync(
        process.execPath,
        [
          NodePath.join(import.meta.dirname, "cached-tests.ts"),
          isolated,
          release.token,
          "--version",
        ],
        { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
      );
      expect(staleWorker.status).toBe(1);
      expect(staleWorker.stderr).toContain("Advisory worker belongs to a superseded run");
      // Drive the real CLI with a held test, then kill only its launcher.
      const root = NodePath.resolve(import.meta.dirname, "../..");
      const checkout = NodePath.join(directory, "checkout");
      await NodeFSP.mkdir(NodePath.join(checkout, "scripts/lib"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(checkout, "apps/server"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(checkout, "node_modules/.bin"), { recursive: true });
      for (const file of [
        "test-cached.ts",
        "lib/cached-tests.ts",
        "lib/cli-test-files.ts",
        "lib/lastcode-cached-test-env.ts",
        "lib/sharded-tests.ts",
        "lastcode-lock.mjs",
      ]) {
        await NodeFSP.copyFile(
          NodePath.join(root, "scripts", file),
          NodePath.join(checkout, "scripts", file),
        );
      }
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(checkout, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus/bin/vp"),
        NodePath.join(checkout, "node_modules/.bin/vp"),
      );
      await NodeFSP.writeFile(NodePath.join(checkout, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(checkout, "vite.config.ts"),
        'import {cachedTestInclude, cachedTestTasks} from "./scripts/lib/cached-tests.ts"; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS_FILE, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["apps/server/*.test.ts"]}};',
      );
      await NodeFSP.writeFile(
        NodePath.join(checkout, "apps/server/held.test.ts"),
        'import {test} from "vite-plus/test";import net from "node:net";test("held",()=>new Promise((resolve,reject)=>{const s=net.connect(Number(process.env.ADVISORY_TEST_PORT),"127.0.0.1",()=>s.write(JSON.stringify({pid:process.pid,worker:process.ppid})));s.on("error",reject);s.on("data",()=>{s.end();resolve()})}));',
      );
      for (const args of [
        ["init", "--quiet"],
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          "fixture",
        ],
      ]) {
        expect(NodeChildProcess.spawnSync("git", args, { cwd: checkout }).status).toBe(0);
      }
      const server = NodeNet.createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const connected = new Promise<NodeNet.Socket>((resolve) =>
        server.once("connection", resolve),
      );
      const launcher = NodeChildProcess.spawn(
        process.execPath,
        [
          NodePath.join(checkout, "scripts/test-cached.ts"),
          "--advisory",
          "--report",
          NodePath.join(directory, "receipt.json"),
          "apps/server/held.test.ts",
        ],
        {
          cwd: checkout,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            VP_REMOTE_CACHE: "off",
            ADVISORY_TEST_PORT: String(address.port),
            PATH: `${NodePath.join(checkout, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      launcher.stdout.on("data", (chunk) => {
        output += chunk;
      });
      launcher.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const exited = new Promise<void>((resolve, reject) => {
        launcher.once("error", reject);
        launcher.once("exit", () => resolve());
      });
      const closed = new Promise<void>((resolve) => launcher.once("close", () => resolve()));
      let socket: NodeNet.Socket | undefined;
      let overlapping: (() => void) | undefined;
      try {
        socket = await Promise.race([
          connected,
          exited.then(() => {
            throw new Error(output);
          }),
        ]);
        const message = await new Promise<Buffer>((resolve) => socket!.once("data", resolve));
        const owner: { pid: number; worker: number } = JSON.parse(String(message));
        expect(owner.worker).not.toBe(launcher.pid);
        expect(launcher.kill("SIGKILL")).toBe(true);
        await exited;
        expect(() => process.kill(owner.worker, 0)).not.toThrow();
        const namespace = NodePath.join(checkout, "node_modules/.vite/advisory-test-cache");
        const workerOwner = JSON.parse(
          await NodeFSP.readFile(NodePath.join(namespace, "advisory-worker.lock"), "utf8").catch(
            () =>
              NodeFSP.readFile(
                NodePath.join(namespace, "advisory-worker.lock.d/owner.json"),
                "utf8",
              ),
          ),
        );
        expect(workerOwner.pid).not.toBe(launcher.pid);
        expect(() => process.kill(workerOwner.pid, 0)).not.toThrow();
        expect(() => {
          overlapping = isolateAdvisoryCache(namespace);
        }).toThrow();
      } finally {
        overlapping?.();
        if (socket) socket.write("release");
        else launcher.kill("SIGKILL");
        await closed;
        socket?.destroy();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
      isolateAdvisoryCache(NodePath.join(checkout, "node_modules/.vite/advisory-test-cache"))();
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("reuses individual results across unrelated directories, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    let runId = 0;
    const run = async (
      files = ["a.test.ts", "b.test.ts"],
      uncached: Array<string> = [],
      environment = "first",
      runtime = advisoryRuntimeIdentity(),
    ) => {
      runId += 1;
      const requestFile = NodePath.join(directory, "request.json");
      await NodeFSP.writeFile(
        requestFile,
        JSON.stringify({
          run: String(runId),
          files,
          groupSize: 1,
          uncached,
          advisoryRuntime: runtime,
        }),
      );
      return new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              CACHE_PILOT_ENV: environment,
              T3_CACHED_TESTS_FILE: requestFile,
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    };
    const summary = async () =>
      readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
        (task) => task.result.CacheHit,
      ).length;
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestInclude, cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS_FILE, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};`,
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "a.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; import {value} from "./source.ts"; test("fixture",()=>{expect(value).toBe(1);expect(process.env.CACHE_PILOT_ENV).toMatch(/first|second/);expect(readFileSync(readFileSync("selector.txt","utf8"),"utf8")).toMatch(/^hello/)});',
      );
      // Give b a discovery probe in its own directory, separate from the unrelated edit.
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {existsSync} from "node:fs"; existsSync("other.txt"); test("independent",()=>expect(1).toBe(1));',
      );
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello");
      await NodeFSP.mkdir(NodePath.join(directory, "other"));
      await NodeFSP.writeFile(NodePath.join(directory, "source.ts"), "export const value = 1;");
      // Create the tracked files before warming the cache.
      await NodeFSP.writeFile(NodePath.join(directory, "other.txt"), "broken");
      await NodeFSP.writeFile(NodePath.join(directory, "selector.txt"), "fixture.txt");
      expect(await run()).toBe(0);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "other/unrelated.ts"), "export {};");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await run(["b.test.ts"])).toBe(0);
      expect(await summary()).toBe(1);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await run(undefined, [], "second")).toBe(0);
      expect(await summary()).toBe(0);
      expect(
        await run(
          undefined,
          [],
          "first",
          advisoryRuntimeIdentity({ ...process.versions, node: "changed" }),
        ),
      ).toBe(0);
      expect(await summary()).toBe(0);
      expect(await run()).toBe(0);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      // Keep b's warm entry across the failing source and dynamic-input selections.
      await NodeFSP.writeFile(NodePath.join(directory, "source.ts"), "export const value = 2;");
      expect(await run(["a.test.ts"])).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "source.ts"), "export const value = 1;");
      await NodeFSP.writeFile(NodePath.join(directory, "selector.txt"), "other.txt");
      expect(await run(["a.test.ts"])).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "selector.txt"), "fixture.txt");
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello changed");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "broken");
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello again");
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
      );
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
      const pastEnvironmentLimit = Array.from(
        { length: 2_000 },
        (_, index) => `${"long/".repeat(16)}${index}.test.ts`,
      );
      expect(await run(undefined, pastEnvironmentLimit)).toBe(0);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
