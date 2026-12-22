import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { it } from "@effect/vitest";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

import { STORAGE_CLEANUP_INVENTORY_ATTRIBUTE } from "../observability/StorageCleanupInventoryTrace.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import * as DependencyMounts from "./DependencyMounts.ts";
import * as WorktreeConsumers from "./WorktreeConsumers.ts";

const native = vi.hoisted(() => ({
  open: vi.fn(),
  opendir: vi.fn(),
  stat: vi.fn(),
  lstat: vi.fn(),
  readdir: vi.fn(),
  readlink: vi.fn(),
  realpath: vi.fn(),
  readFile: vi.fn(),
  execFile: vi.fn(),
  isProcessAlive: vi.fn(),
}));
vi.mock("node:fs/promises", () => native);
vi.mock("node:child_process", () => ({ execFile: native.execFile }));
vi.mock("../serverRuntimeState.ts", async (original) => ({
  ...(await original<typeof import("../serverRuntimeState.ts")>()),
  isProcessAlive: native.isProcessAlive,
}));

const missing = () => Object.assign(new Error("absent"), { code: "ENOENT" });
beforeEach(() => {
  vi.resetAllMocks();
  native.lstat.mockRejectedValue(missing());
  native.realpath.mockImplementation(async (path: string) => path);
});

const inventory = (platform: NodeJS.Platform) =>
  WorktreeConsumers.ProcessPaths.defaultValue().pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.UserId, 1000),
  );
const guard = (paths: ReadonlyArray<string> | null, mounts: ReadonlyArray<string> | null = ["/"]) =>
  WorktreeConsumers.worktreeConsumerReason("/workspace/example").pipe(
    Effect.provideService(WorktreeConsumers.ProcessPaths, Effect.succeed(paths)),
    Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(mounts)),
  );

const maps =
  "1000-2000 r-xp 00000000 08:01 12 /workspace/example/apps/server/dist/bin.mjs (deleted)\n" +
  "2000-3000 rw-p 00000000 00:00 0 [heap]\n";
const linuxFixture = (table = maps) => {
  native.readdir.mockImplementation(async (path: string) => {
    if (path === "/proc") return ["self", "10", "20"];
    if (path === "/proc/10/fd") return ["1", "2", "3"];
    throw missing();
  });
  native.stat.mockImplementation(async (path: string) => ({
    uid: path === "/proc/10" ? 1000 : 2000,
  }));
  native.readlink.mockImplementation(
    async (path: string) =>
      ({
        "/proc/10/cwd": "/workspace/elsewhere",
        "/proc/10/exe": "/workspace/example/native/resource-monitor/target/debug/monitor",
        "/proc/10/fd/1": "/workspace/example/apps/web/dist/index.html",
        "/proc/10/fd/2": "socket:[123]",
        "/proc/10/fd/3": "anon_inode:[eventpoll]",
      })[path],
  );
  const bytes = Buffer.from(table);
  let position = 0;
  const read = vi.fn(async (buffer: Buffer, offset: number, length: number) => {
    const bytesRead = Math.min(length, 19, bytes.length - position);
    bytes.copy(buffer, offset, position, position + bytesRead);
    position += bytesRead;
    return { bytesRead };
  });
  const close = vi.fn(async () => undefined);
  native.open.mockImplementation(async () => {
    position = 0;
    return { read, close };
  });
  return { close, read };
};

describe("Linux worktree consumers", () => {
  it.effect(
    "finds executable, open and mapped files when cwd is elsewhere, skipping another UID",
    () =>
      Effect.gen(function* () {
        const file = linuxFixture();
        const paths = yield* inventory("linux");
        expect(paths).toEqual([
          "/workspace/elsewhere",
          "/workspace/example/native/resource-monitor/target/debug/monitor",
          "/workspace/example/apps/web/dist/index.html",
          "/workspace/example/apps/server/dist/bin.mjs",
        ]);
        expect(yield* guard(paths)).toBe("A process is using a file or directory in the worktree.");
        expect(file.close).toHaveBeenCalledOnce();
        expect(native.readlink).not.toHaveBeenCalledWith("/proc/20/cwd");
      }),
  );

  it.effect.each([
    "invalid mapping\n",
    maps.trimEnd(),
    "1000-2000 r-xp 00000000 08:01 12 relative/output\n",
    "1000-2000 r-xp 00000000 08:01 12 /invalid\uFFFDname\n",
    "1000-2000 r-xp 00000000 08:01 12 /escaped\\012name\n",
  ])("keeps incomplete or undecodable mapping evidence", (table) =>
    Effect.gen(function* () {
      const file = linuxFixture(table);
      expect(yield* inventory("linux")).toBeNull();
      expect(file.close).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("keeps when required process evidence is missing but the process still exists", () =>
    Effect.gen(function* () {
      linuxFixture();
      native.readlink.mockRejectedValue(missing());
      expect(yield* inventory("linux")).toBeNull();
    }),
  );

  it.effect("tolerates a vanished process and an fd closed during observation", () =>
    Effect.gen(function* () {
      linuxFixture();
      native.readdir.mockImplementation(async (path: string) =>
        path === "/proc" ? ["9", "10"] : ["1"],
      );
      native.stat.mockImplementation(async (path: string) => {
        if (path === "/proc/9") throw missing();
        return { uid: 1000 };
      });
      native.readlink.mockImplementation(async (path: string) => {
        if (path.endsWith("/1")) throw missing();
        return "/workspace/elsewhere";
      });
      expect(yield* inventory("linux")).toEqual([
        "/workspace/elsewhere",
        "/workspace/elsewhere",
        "/workspace/example/apps/server/dist/bin.mjs",
      ]);
    }),
  );

  it.effect("fails closed on permission errors", () =>
    Effect.gen(function* () {
      linuxFixture();
      native.readlink.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      expect(yield* inventory("linux")).toBeNull();
    }),
  );
});

const lsof =
  "p10\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
  "ftxt\0tREG\0n/workspace/example/native/resource-monitor/target/debug/monitor\0\n" +
  "f4\0tREG\0n/workspace/example/apps/web/dist/file with spaces.js (deleted)\0\n" +
  "f5\0tIPv4\0n127.0.0.1:1234\0\n";
const darwinFixture = (output = lsof, stderr = "", error: Error | null = null) => {
  native.execFile.mockImplementation((_file, _args, _options, callback) =>
    callback(error, output, stderr),
  );
};
const emptyFdCapture =
  "p123\0\nfcwd\0tDIR\0D0x12\0i1\0n/workspace/elsewhere\0\n" +
  "ftxt\0tREG\0D0x12\0i2\0n/system/example/tool\0\n" +
  "ferr\0nFD info error: Invalid argument\0\n";
const helperOutput = (
  output = emptyFdCapture,
  header: unknown = {
    version: 2,
    type: "lsofCapture",
    uid: 1000,
    emptyFdPids: [123],
  },
) => `${JSON.stringify(header)}\n${output}`;
const helperInventory = () =>
  inventory("darwin").pipe(
    Effect.provideService(
      ResourceMonitorBinary.ProcessCaptureBinary,
      Effect.succeed("/native/resource-monitor"),
    ),
  );
describe("Native Darwin capture", () => {
  it.effect("accepts only the empty table proved by the same native capture", () =>
    Effect.gen(function* () {
      darwinFixture(helperOutput());
      const paths = yield* helperInventory();
      expect(paths).toEqual(["/workspace/elsewhere", "/system/example/tool"]);
      expect(yield* guard(paths)).toBeNull();
      expect(native.execFile).toHaveBeenCalledWith(
        "/native/resource-monitor",
        ["capture-lsof-v2", "1000"],
        { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 + 100_000 * 12 + 128 },
        expect.any(Function),
      );
      expect(native.execFile).toHaveBeenCalledOnce();
    }),
  );
  it.effect("falls back to capture-lsof-v1 when an older helper rejects capture-lsof-v2", () =>
    Effect.gen(function* () {
      native.execFile.mockImplementation((_file, args, _options, callback) => {
        if (args[0] === "capture-lsof-v2") {
          callback(
            new Error("Command failed"),
            "",
            'Error: Custom { kind: Other, error: "Unsupported resource monitor command" }\n',
          );
          return;
        }
        callback(
          null,
          helperOutput(emptyFdCapture, {
            version: 1,
            type: "lsofCapture",
            uid: 1000,
            emptyFdPids: [123],
          }),
          "",
        );
      });
      const paths = yield* helperInventory();
      expect(paths).toEqual(["/workspace/elsewhere", "/system/example/tool"]);
      expect(native.execFile).toHaveBeenNthCalledWith(
        1,
        "/native/resource-monitor",
        ["capture-lsof-v2", "1000"],
        expect.any(Object),
        expect.any(Function),
      );
      expect(native.execFile).toHaveBeenNthCalledWith(
        2,
        "/native/resource-monitor",
        ["capture-lsof-v1", "1000"],
        expect.any(Object),
        expect.any(Function),
      );
    }),
  );
  it.effect("retains text and numeric-FD consumers from other processes", () =>
    Effect.gen(function* () {
      darwinFixture(
        helperOutput(
          emptyFdCapture +
            "p456\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f4\0tREG\0D0x12\0i42\0n/workspace/example/dist/consumer.js\0\n",
        ),
      );
      expect(yield* guard(yield* helperInventory())).toBe(
        "A process is using a file or directory in the worktree.",
      );
    }),
  );
  it.effect.each([
    { version: 1, type: "lsofCapture", uid: 1000, emptyFdPids: [123] },
    { version: 3, type: "lsofCapture", uid: 1000, emptyFdPids: [123] },
    { version: 2, type: "hello", uid: 1000, emptyFdPids: [123] },
    { version: 2, type: "lsofCapture", uid: 501, emptyFdPids: [123] },
    { version: 2, type: "lsofCapture", uid: 1000, emptyFdPids: [] },
    { version: 2, type: "lsofCapture", uid: 1000, emptyFdPids: [456] },
    { version: 2, type: "lsofCapture", uid: 1000, emptyFdPids: [123, 123] },
    { version: 2, type: "lsofCapture", uid: 1000, emptyFdPids: [123, 456] },
    { version: 2, type: "lsofCapture", uid: 1000, emptyFdPids: [123.5] },
    { version: 2, type: "lsofCapture", uid: 1000, emptyFdPids: ["123"] },
    null,
  ])("rejects mismatched or malformed proof metadata (%j)", (header) =>
    Effect.gen(function* () {
      darwinFixture(helperOutput(emptyFdCapture, header));
      expect(yield* helperInventory()).toBeNull();
      expect(native.execFile).toHaveBeenCalledTimes(2);
    }),
  );
  it.effect.each([
    emptyFdCapture.replace("Invalid argument", "Permission denied"),
    emptyFdCapture.replace("ferr\0", "ferr\0tREG\0"),
    emptyFdCapture.replace("ferr\0", "ferr\0D0x12\0"),
    emptyFdCapture + "f4\0tREG\0n/system/example/open\0\n",
    emptyFdCapture + "ferr\0nFD info error: Invalid argument\0\n",
    emptyFdCapture.replace("fcwd", "f3"),
    emptyFdCapture + "unknown\0\n",
    emptyFdCapture.slice(0, -1),
  ])("keeps incomplete and conflicting captures (%s)", (output) =>
    Effect.gen(function* () {
      darwinFixture(helperOutput(output));
      expect(yield* helperInventory()).toBeNull();
    }),
  );
  it.effect.each(["old-helper", "failed", "warning"])(
    "rejects unavailable helper capability (%s)",
    (failure) =>
      Effect.gen(function* () {
        darwinFixture(
          failure === "old-helper" ? '{"version":3,"type":"hello"}\n' : helperOutput(),
          failure === "warning" ? "incomplete" : "",
          failure === "failed" ? new Error("unsupported command") : null,
        );
        expect(yield* helperInventory()).toBeNull();
        expect(
          native.execFile.mock.calls.every(([file]) => file === "/native/resource-monitor"),
        ).toBe(true);
      }),
  );
  it.effect("retries with a new helper capture and discards earlier evidence", () =>
    Effect.gen(function* () {
      darwinFixture(
        helperOutput("p456\0\nfcwd\0tDIR\0n/workspace/example\0\n", {
          version: 2,
          type: "lsofCapture",
          uid: 1000,
          emptyFdPids: [],
        }),
      );
      native.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
        callback(
          null,
          helperOutput(emptyFdCapture, {
            version: 2,
            type: "lsofCapture",
            uid: 1000,
            emptyFdPids: [],
          }),
          "",
        ),
      );
      const paths = yield* helperInventory();
      expect(paths).toEqual(["/workspace/example"]);
      expect(yield* guard(paths)).toBe("A process is using a file or directory in the worktree.");
    }),
  );
});

describe("Darwin worktree consumers", () => {
  it.effect("keeps an lsof FD enumeration error without independent empty-table proof", () =>
    Effect.gen(function* () {
      darwinFixture(
        "p123\0\nfcwd\0tDIR\0D0x12\0i1\0n/workspace/elsewhere\0\n" +
          "ftxt\0tREG\0D0x12\0i2\0n/system/example/tool\0\n" +
          "ferr\0nFD info error: Invalid argument\0\n",
      );
      const paths = yield* inventory("darwin");
      expect(paths).toBeNull();
      expect(yield* guard(paths)).toBe("Process file-consumer inventory is unavailable.");
      expect(native.execFile).toHaveBeenCalledTimes(2);
    }),
  );
  it.effect("reads every cwd, text and open path rather than a cwd-only selection", () =>
    Effect.gen(function* () {
      darwinFixture();
      expect(yield* inventory("darwin")).toEqual([
        "/workspace/elsewhere",
        "/workspace/example/native/resource-monitor/target/debug/monitor",
        "/workspace/example/apps/web/dist/file with spaces.js",
      ]);
      expect(native.execFile).toHaveBeenCalledWith(
        "lsof",
        ["-a", "-u", "1000", "-F0pcftnDi", "-n", "-P"],
        {
          timeout: 10_000,
          maxBuffer: 16 * 1024 * 1024,
          env: expect.objectContaining({ LC_ALL: "C" }),
        },
        expect.any(Function),
      );
    }),
  );
  it.effect.each([
    "",
    lsof.slice(0, -2),
    lsof.replace("fcwd", "f3"),
    lsof.replace("tREG", ""),
    lsof.replace("n/workspace/elsewhere", "nrelative"),
    lsof + "p20\0\nftxt\0tREG\0n/bin/tool\0\n",
    lsof.replace("file with spaces.js", "file\uFFFDname.js"),
  ])("keeps malformed or partial lsof output", (output) =>
    Effect.gen(function* () {
      darwinFixture(output);
      expect(yield* inventory("darwin")).toBeNull();
    }),
  );
  it.effect("keeps when lsof reports warnings despite valid output", () =>
    Effect.gen(function* () {
      darwinFixture(lsof, "partial inventory");
      expect(yield* inventory("darwin")).toBeNull();
    }),
  );
  it.effect.each([
    ["unicode-\\xc3\\xa9.txt", "unicode-é.txt"],
    ["unicode-\\xf0\\x9f\\x98\\x80.txt", "unicode-😀.txt"],
    ["literal-\\\\xc3\\\\xa9.txt", "literal-\\xc3\\xa9.txt"],
    ["newline-\\nnote.txt", "newline-\nnote.txt"],
    ["literal-\\\\nnote.txt", "literal-\\nnote.txt"],
    ["mixed-\\\\x41-\\xc3\\xa9.txt", "mixed-\\x41-é.txt"],
    ["raw-é-😀.txt", "raw-é-😀.txt"],
    ["controls-\\b\\f\\r\\t.txt", "controls-\b\f\r\t.txt"],
    ["ordinary-^lower.txt", "ordinary-^lower.txt"],
  ] as const)("decodes an emitted pathname once (%s)", ([printed, actual]) =>
    Effect.gen(function* () {
      const name = `/workspace/example/${printed}`;
      darwinFixture(`p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\nf4\0tREG\0n${name}\0\n`);
      const paths = yield* inventory("darwin");
      expect(paths).toEqual(["/workspace/elsewhere", `/workspace/example/${actual}`]);
      expect(yield* guard(paths)).toBe("A process is using a file or directory in the worktree.");
    }),
  );
  it.effect.each(["cwd", "txt", "4"] as const)(
    "decoded %s pathname evidence protects its canonical worktree root",
    (descriptor) =>
      Effect.gen(function* () {
        const actualRoot = "/workspace/example/unicode-é";
        const actual = descriptor === "cwd" ? actualRoot : `${actualRoot}/file\nnote.txt`;
        const printed =
          descriptor === "cwd"
            ? "/workspace/example/unicode-\\xc3\\xa9"
            : "/workspace/example/unicode-\\xc3\\xa9/file\\nnote.txt";
        const prefix =
          descriptor === "cwd" ? "p123\0\n" : "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n";
        darwinFixture(
          `${prefix}f${descriptor}\0t${descriptor === "cwd" ? "DIR" : "REG"}\0n${printed}\0\n`,
        );
        const paths = yield* inventory("darwin");
        expect(paths).toContain(actual);
        expect(
          yield* WorktreeConsumers.worktreeConsumerReason(actualRoot).pipe(
            Effect.provideService(WorktreeConsumers.ProcessPaths, Effect.succeed(paths)),
            Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
          ),
        ).toBe("A process is using a file or directory in the worktree.");
      }),
  );
  it.effect.each([
    "trailing-\\",
    "short-\\x",
    "short-\\x0",
    "nonhex-\\xgg",
    "unknown-\\q",
    "overlong-\\xc0\\xaf",
    "truncated-\\xc3",
    "invalid-\\xc3\\x28",
    "surrogate-\\xed\\xa0\\x80",
    "too-high-\\xf4\\x90\\x80\\x80",
    "nul-\\x00",
    "caret-^A",
    "caret-^?",
    "raw-line\nbreak",
    "raw-tab\tname",
    "raw-\uD800name",
  ])("keeps malformed, invalid UTF-8 or ambiguous pathname evidence (%s)", (name) =>
    Effect.gen(function* () {
      darwinFixture(`p123\0\nfcwd\0tDIR\0n/workspace\0\nf4\0tREG\0n/workspace/${name}\0\n`);
      expect(yield* inventory("darwin")).toBeNull();
    }),
  );
  it.effect.each(["NPOLICY", "CHAN", "NEXUS"] as const)(
    "accepts anonymous %s descriptors without inventing filesystem paths",
    (type) =>
      Effect.gen(function* () {
        darwinFixture(lsof + `f10\0t${type}\0n0x12345678\0\nf11\0t${type}\0\n`);
        expect(yield* inventory("darwin")).toEqual([
          "/workspace/elsewhere",
          "/workspace/example/native/resource-monitor/target/debug/monitor",
          "/workspace/example/apps/web/dist/file with spaces.js",
        ]);
      }),
  );
  it.effect.each(["/shared-memory.example", "/workspace/example/not-a-file"])(
    "does not mistake a POSIX shared-memory name for a workspace consumer (%s)",
    (name) =>
      Effect.gen(function* () {
        darwinFixture(`p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\nf56\0tPSXSHM\0n${name}\0\n`);
        native.realpath.mockImplementation(async (path: string) => {
          if (path === name) throw missing();
          return path;
        });
        expect(yield* guard(yield* inventory("darwin"))).toBeNull();
      }),
  );
  it.effect(
    "accepts the exact numeric ENOENT no-current-path marker without treating unknown descriptors as safe",
    () =>
      Effect.gen(function* () {
        darwinFixture("p123\0\nfcwd\0tDIR\0n/workspace\0\nf0\0n(revoked)\0\nf17\0n(revoked)\0\n");
        expect(yield* inventory("darwin")).toEqual(["/workspace"]);
      }),
  );
  it.effect.each([
    "f0\0nrelative/file\0\n",
    "f0\0n/workspace/file\0\n",
    "f0\0\n",
    "f0\0n(revoked) \0\n",
    "f0u\0n(revoked)\0\n",
    "ftxt\0n(revoked)\0\n",
    "fcwd\0n(revoked)\0\n",
    "ffp.17\0n(revoked)\0\n",
    "f0\0n(proc_pidfdinfo error)\0\n",
    "f0\0t\0n(revoked)\0\n",
    "f1\0tUNKNOWN\0n0x1234\0\n",
    "f1\0tREG\0n0x1234\0\n",
    "fcwd\0tNPOLICY\0n0x1234\0\n",
    "ftxt\0tNEXUS\0n0x1234\0\n",
    "fcwd\0tPSXSHM\0n/shared-memory.example\0\n",
    "ftxt\0tPSXSHM\0n/shared-memory.example\0\n",
    "ffp.17\0tPSXSHM\0n/shared-memory.example\0\n",
    "f56u\0tPSXSHM\0n/shared-memory.example\0\n",
    "f56\0tPSXSHM\0D0x12\0n/shared-memory.example\0\n",
    "f56\0tPSXSHM\0i42\0n/shared-memory.example\0\n",
  ])(
    "keeps missing or unknown file evidence that does not match an explicit revoked descriptor",
    (record) =>
      Effect.gen(function* () {
        darwinFixture(lsof + record);
        expect(yield* inventory("darwin")).toBeNull();
      }),
  );
  it.effect(
    "accepts normal non-file socket and kernel descriptors without inventing filesystem paths",
    () =>
      Effect.gen(function* () {
        darwinFixture(
          lsof +
            "f6\0tunix\0n->0x12345\0\nf7\0tKQUEUE\0\n" +
            "f8\0tPIPE\0n0xabcdef0123456789->0x123456789abcdef0\0\n" +
            "p20\0\nfcwd\0tDIR\0n/workspace/other\0\nf1\0tunix\0n/var/run/example.sock\0\n",
        );
        expect(yield* inventory("darwin")).toEqual([
          "/workspace/elsewhere",
          "/workspace/example/native/resource-monitor/target/debug/monitor",
          "/workspace/example/apps/web/dist/file with spaces.js",
          "/workspace/other",
          "/var/run/example.sock",
        ]);
      }),
  );
});

const vnodeFixture = (fields = "D0x12\0i9007199254740993\0", type = "REG", code = "EACCES") => {
  darwinFixture(
    "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
      `f4\0t${type}\0${fields}n/system/example/file\0\n`,
  );
  native.realpath.mockImplementation(async (path: string) => {
    if (path === "/system/example/file") throw Object.assign(new Error("denied"), { code });
    return path;
  });
};
const objectStat = (inode: bigint, directory = false, device = 18n, modified = 1n) => ({
  dev: device,
  ino: inode,
  mtimeNs: modified,
  ctimeNs: modified,
  isDirectory: () => directory,
  isSocket: () => false,
  isSymbolicLink: () => false,
});
const targetFixture = (fileInode = 9007199254740993n) => {
  const stats = new Map([
    ["/workspace/example", objectStat(1n, true)],
    ["/workspace/example/dist", objectStat(2n, true)],
    ["/workspace/example/dist/output.js", objectStat(fileInode)],
    ["/workspace/example/link", objectStat(3n)],
  ]);
  native.lstat.mockImplementation(async (path: string) => {
    const stat = stats.get(path);
    if (!stat) throw missing();
    return stat;
  });
  native.opendir.mockImplementation(async (path: string) => {
    const names =
      path === "/workspace/example"
        ? ["dist", "link"]
        : path.endsWith("/dist")
          ? ["output.js"]
          : [];
    return (async function* () {
      for (const name of names) yield { name };
    })();
  });
  return stats;
};

const objectProofReason = "Process object identity or target inventory could not be verified.";

describe("Walk reason diagnostics", () => {
  const root = "/workspace/example";
  const cwd = "fcwd\0tDIR\0n/workspace/elsewhere\0\n";

  it.effect("counts each walk reason once when a root walk is reused", () =>
    Effect.gen(function* () {
      targetFixture();
      darwinFixture(
        "p123\0cworker\0\n" +
          cwd +
          "f4\0tREG\0D0x12\0i12\0n/system/example/deleted\0\n" +
          "f5\0tREG\0D0x12\0i12\0n/system/example/deleted\0\n" +
          "f6\0tREG\0D0x12\0i13\0n/system/example/denied\0\n" +
          "f7\0tREG\0D0x12\0i14\0n/system/example/protected\0\n" +
          "f8\0tREG\0D0x12\0i15\0n/system/example/gone\0\n" +
          "f9\0tunix\0n/system/example/socket\0\n",
      );
      const codes = new Map([
        ["/system/example/deleted", "ENOENT"],
        ["/system/example/denied", "EACCES"],
        ["/system/example/protected", "EPERM"],
        ["/system/example/gone", "ESRCH"],
        ["/system/example/socket", "ENOENT"],
      ]);
      native.realpath.mockImplementation(async (path: string) => {
        const code = codes.get(path);
        if (code !== undefined) throw Object.assign(new Error("unresolved"), { code });
        return path;
      });
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      const paths = (yield* sweep.paths)!;
      yield* Effect.promise(async () => {
        expect(await WorktreeConsumers.processPathsUseRoot(root, paths, sweep.targets)).toBe(false);
        expect(await WorktreeConsumers.processPathsUseRoot(root, paths, sweep.targets)).toBe(false);
      });
      yield* sweep.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({
        treeWalks: 1,
        walkReasons: {
          "vnode-ENOENT": 1,
          "vnode-EACCES": 1,
          "vnode-EPERM": 1,
          "vnode-ESRCH": 1,
          "vanished-socket": 1,
        },
        missingIdentityChecks: 0,
      });
    }).pipe(Effect.withSpan("walk reasons fixture")),
  );

  it.effect("counts a missing identity without starting a walk", () =>
    Effect.gen(function* () {
      vnodeFixture("");
      targetFixture();
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      const paths = (yield* sweep.paths)!;
      yield* Effect.promise(() =>
        expect(WorktreeConsumers.processPathsUseRoot(root, paths, sweep.targets)).rejects.toThrow(
          "Unresolved process object identity is unavailable",
        ),
      );
      expect(native.opendir).not.toHaveBeenCalled();
      yield* sweep.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({
        treeWalks: 0,
        walkReasons: {},
        missingIdentityChecks: 1,
      });
    }).pipe(Effect.withSpan("missing vnode identity fixture")),
  );

  it.effect("keeps up to 2,048 distinct walk triggers", () =>
    Effect.gen(function* () {
      targetFixture();
      const output = Array.from(
        { length: 2_050 },
        (_, index) =>
          "p" +
          (index + 1) +
          "\0cprocess-" +
          index +
          "\0\n" +
          cwd +
          "ftxt\0tREG\0D0x12\0i11\0n/system/example/deleted\0\n",
      ).join("");
      darwinFixture(output);
      native.realpath.mockImplementation(async (path: string) => {
        if (path === "/system/example/deleted") throw missing();
        return path;
      });
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      const paths = (yield* sweep.paths)!;
      expect(
        yield* Effect.promise(() =>
          WorktreeConsumers.processPathsUseRoot(root, paths, sweep.targets),
        ),
      ).toBe(false);
      yield* sweep.annotate;
      const metrics = (yield* Effect.currentSpan).attributes.get(
        STORAGE_CLEANUP_INVENTORY_ATTRIBUTE,
      );
      expect(metrics).toHaveProperty("walkTriggers.length", 2_048);
      expect(metrics).toMatchObject({ treeWalks: 1, walkReasons: { "vnode-ENOENT": 1 } });
    }).pipe(Effect.withSpan("walk trigger bound fixture")),
  );
});

describe("Captured vnode identity proof", () => {
  it.effect.each([
    { response: '{"used":true,"objects":4}', stderr: "", used: true, fallback: false },
    { response: '{"used":false,"objects":4}', stderr: "", used: false, fallback: false },
    { response: "", stderr: "Unsupported resource monitor command", used: true, fallback: true },
    { response: "null", stderr: "", used: true, fallback: true },
    { response: '{"used":false}', stderr: "", used: null, fallback: false },
  ])(
    "uses native target proof or keeps the portable fallback for unsupported targets (%j)",
    ({ response, stderr, used, fallback }) =>
      Effect.gen(function* () {
        vnodeFixture();
        targetFixture();
        const sendProofRequest = vi.fn();
        native.execFile.mockImplementation((_file, args, _options, callback) => {
          if (args[0] === "capture-lsof-v2") {
            callback(
              null,
              helperOutput(
                emptyFdCapture +
                  "p456\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
                  "f4\0tREG\0D0x12\0i9007199254740993\0n/system/example/file\0\n",
              ),
              "",
            );
            return;
          }
          callback(stderr ? new Error("helper exited") : null, response, stderr);
          return { stdin: { on: vi.fn(), end: sendProofRequest } };
        });
        expect(yield* guard(yield* helperInventory())).toBe(
          used === null
            ? objectProofReason
            : used
              ? "A process is using a file or directory in the worktree."
              : null,
        );
        expect(sendProofRequest).toHaveBeenCalledWith(
          JSON.stringify({
            root: "/workspace/example",
            identities: [["18", "9007199254740993"]],
            vanishedSocket: false,
          }),
        );
        expect(native.opendir.mock.calls.length > 0).toBe(fallback);
      }),
  );
  it.effect("includes target directories in the device-unknown FIFO inode comparison", () =>
    Effect.gen(function* () {
      vnodeFixture("i2\0", "FIFO", "ENOENT");
      targetFixture();
      expect(yield* guard(yield* inventory("darwin"))).toBe(
        "A process is using a file or directory in the worktree.",
      );
    }),
  );
  it.effect.each([18n, 99n])(
    "protects an unlinked FIFO inode match regardless of device (%s)",
    (device) =>
      Effect.gen(function* () {
        vnodeFixture("i9007199254740993\0", "FIFO", "ENOENT");
        const stats = targetFixture();
        for (const [path, stat] of stats) stats.set(path, { ...stat, dev: device });
        expect(yield* guard(yield* inventory("darwin"))).toBe(
          "A process is using a file or directory in the worktree.",
        );
      }),
  );
  it.effect("proves an unlinked positive-inode FIFO absent from the complete target", () =>
    Effect.gen(function* () {
      vnodeFixture("i9007199254740993\0", "FIFO", "ENOENT");
      targetFixture(9007199254740992n);
      expect(yield* guard(yield* inventory("darwin"))).toBeNull();
      expect(native.opendir).toHaveBeenCalledWith("/workspace/example/dist");
    }),
  );
  it.effect.each(["", "i0\0"])(
    "keeps a vanished FIFO without positive native inode (%s)",
    (fields) =>
      Effect.gen(function* () {
        vnodeFixture(fields, "FIFO", "ENOENT");
        expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
        expect(native.opendir).not.toHaveBeenCalled();
      }),
  );
  it.effect("keeps device-unknown FIFO permission evidence and nonnumeric descriptors", () =>
    Effect.gen(function* () {
      vnodeFixture("i123\0", "FIFO", "EACCES");
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
      vnodeFixture("i123\0", "FIFO", "ENOENT");
      darwinFixture(
        "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\nftxt\0tFIFO\0i123\0n/system/example/file\0\n",
      );
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect.each(["EACCES", "EPERM"])(
    "protects an unresolved %s open file by exact bigint identity",
    (code) =>
      Effect.gen(function* () {
        vnodeFixture(undefined, undefined, code);
        targetFixture();
        const paths = yield* inventory("darwin");
        expect(paths).toEqual(["/workspace/elsewhere", "/system/example/file"]);
        expect(yield* guard(paths)).toBe("A process is using a file or directory in the worktree.");
        expect(native.lstat).toHaveBeenCalledWith("/workspace/example/dist/output.js", {
          bigint: true,
        });
        expect(native.opendir).not.toHaveBeenCalledWith("/workspace/example/link");
      }),
  );
  it.effect("protects directory objects even when the observed cwd name is elsewhere", () =>
    Effect.gen(function* () {
      vnodeFixture("D0x12\0i2\0", "DIR");
      targetFixture();
      expect(yield* guard(yield* inventory("darwin"))).toBe(
        "A process is using a file or directory in the worktree.",
      );
    }),
  );
  it.effect.each(["EACCES", "EPERM"])(
    "proves an inaccessible %s external object absent only after a complete stable inventory",
    (code) =>
      Effect.gen(function* () {
        vnodeFixture(undefined, undefined, code);
        targetFixture(9007199254740992n);
        expect(yield* guard(yield* inventory("darwin"))).toBeNull();
        expect(native.opendir).toHaveBeenCalledWith("/workspace/example/dist");
      }),
  );
  it.effect("a lazy cached observation retains its native array and device/inode proof", () =>
    Effect.gen(function* () {
      vnodeFixture();
      targetFixture(9007199254740992n);
      const capture = yield* Effect.cached(inventory("darwin"));
      const original = yield* capture;
      const shared = yield* capture;
      expect(shared).toBe(original);
      expect(yield* guard(shared)).toBeNull();
      targetFixture();
      expect(yield* guard(shared)).toBe("A process is using a file or directory in the worktree.");
      expect(native.execFile).toHaveBeenCalledTimes(1);
    }),
  );
  it.effect("does not equate accessible external hardlinks with use of this checkout", () =>
    Effect.gen(function* () {
      vnodeFixture();
      native.realpath.mockImplementation(async (path: string) => path);
      expect(yield* guard(yield* inventory("darwin"))).toBeNull();
      expect(native.opendir).not.toHaveBeenCalled();
    }),
  );
  it.effect.each(["", "D0x12\0", "i2\0", "D0x12\0i0\0"])(
    "keeps unresolved captured objects without usable complete identity (%s)",
    (fields) =>
      Effect.gen(function* () {
        vnodeFixture(fields);
        const paths = yield* inventory("darwin");
        expect(paths).not.toBeNull();
        expect(yield* guard(paths)).toBe(objectProofReason);
        expect(native.opendir).not.toHaveBeenCalled();
      }),
  );
  it.effect.each([
    "D\0i2\0",
    "D12\0i2\0",
    "D0xgg\0i2\0",
    "D0x12\0i\0",
    "D0x12\0i-2\0",
    "D0x12\0i2.0\0",
    "D0x12\0D0x12\0i2\0",
    "D0x12\0i2\0i2\0",
  ])("rejects malformed or duplicated captured identity fields (%s)", (fields) =>
    Effect.gen(function* () {
      vnodeFixture(fields);
      expect(yield* inventory("darwin")).toBeNull();
    }),
  );
  it.effect("keeps a target with a cross-device child, including a file", () =>
    Effect.gen(function* () {
      vnodeFixture();
      targetFixture().set("/workspace/example/dist/output.js", objectStat(8n, false, 19n));
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect("keeps when a target directory changes during traversal", () =>
    Effect.gen(function* () {
      vnodeFixture();
      const stats = targetFixture();
      native.opendir.mockImplementation(async (path: string) =>
        (async function* () {
          if (path === "/workspace/example") {
            yield { name: "dist" };
            stats.set(path, objectStat(1n, true, 18n, 2n));
          } else yield { name: "output.js" };
        })(),
      );
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect("keeps when traversal is incomplete despite a matching previously seen object", () =>
    Effect.gen(function* () {
      vnodeFixture();
      targetFixture();
      native.opendir.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect("keeps when traversal exceeds the bounded depth", () =>
    Effect.gen(function* () {
      vnodeFixture();
      native.lstat.mockImplementation(async (path: string) =>
        objectStat(BigInt(path.length), true),
      );
      native.opendir.mockImplementation(async () =>
        (async function* () {
          yield { name: "nested" };
        })(),
      );
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect.each(["EIO", "ELOOP", "ENOSYS", undefined])(
    "does not use native identity to bypass an unrelated resolution error (%s)",
    (code) =>
      Effect.gen(function* () {
        vnodeFixture();
        targetFixture();
        native.realpath.mockImplementation(async (path: string) => {
          if (path === "/system/example/file") throw Object.assign(new Error("unknown"), { code });
          return path;
        });
        expect(yield* guard(yield* inventory("darwin"))).toBe(
          "Worktree consumer protection could not be verified.",
        );
        expect(native.opendir).not.toHaveBeenCalled();
      }),
  );
  it.effect("retains fail-closed alias resolution for plain injected paths", () =>
    Effect.gen(function* () {
      vnodeFixture();
      targetFixture();
      expect(yield* guard(["/system/example/file"])).toBe(
        "Worktree consumer protection could not be verified.",
      );
      expect(native.opendir).not.toHaveBeenCalled();
    }),
  );
});

const socketFixture = (
  record = "f7\0tunix\0",
  code = "ENOENT",
  name = "/system/example/socket",
) => {
  darwinFixture(`p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n${record}n${name}\0\n`);
  native.realpath.mockImplementation(async (path: string) => {
    if (path === name) throw Object.assign(new Error("unresolved"), { code });
    return path;
  });
};

describe("Captured vanished Unix socket proof", () => {
  it.effect("accepts a vanished external socket only after a complete socket-free inventory", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture();
      const paths = yield* inventory("darwin");
      expect(paths).toEqual(["/workspace/elsewhere", "/system/example/socket"]);
      expect(yield* guard(paths)).toBeNull();
      expect(native.opendir).toHaveBeenCalledWith("/workspace/example/dist");
      expect(native.opendir).not.toHaveBeenCalledWith("/workspace/example/link");
    }),
  );
  it.effect("protects any target socket even under a different name or hardlink", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture().set("/workspace/example/dist/output.js", {
        ...objectStat(42n),
        isSocket: () => true,
      });
      expect(yield* guard(yield* inventory("darwin"))).toBe(
        "A process is using a file or directory in the worktree.",
      );
    }),
  );
  it.effect("keeps a cross-device target socket without using a device shortcut", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture().set("/workspace/example/dist/output.js", {
        ...objectStat(42n, false, 99n),
        isSocket: () => true,
      });
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect.each(["direct", "canonical"] as const)(
    "protects %s in-root socket evidence before attempting absence proof",
    (kind) =>
      Effect.gen(function* () {
        socketFixture(
          undefined,
          undefined,
          kind === "direct" ? "/workspace/example/socket" : undefined,
        );
        if (kind === "canonical")
          native.realpath.mockImplementation(async (path: string) =>
            path === "/system/example/socket" ? "/workspace/example/socket" : path,
          );
        expect(yield* guard(yield* inventory("darwin"))).toBe(
          "A process is using a file or directory in the worktree.",
        );
        expect(native.opendir).not.toHaveBeenCalled();
      }),
  );
  it.effect("keeps an incomplete target inventory for a vanished socket", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture();
      native.opendir.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect("keeps when the target changes while a socket-free inventory is being collected", () =>
    Effect.gen(function* () {
      socketFixture();
      const stats = targetFixture();
      native.opendir.mockImplementation(async (path: string) =>
        (async function* () {
          if (path === "/workspace/example") {
            yield { name: "dist" };
            stats.set(path, objectStat(1n, true, 18n, 2n));
          } else yield { name: "output.js" };
        })(),
      );
      expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
    }),
  );
  it.effect.each([
    "f7\0tunix\0D0x12\0",
    "f7\0tunix\0i42\0",
    "f7\0tunix\0D0x12\0i42\0",
    "f7\0tREG\0",
    "f7\0tFIFO\0",
    "fcwd\0tunix\0",
    "ftxt\0tunix\0",
    "ffp.7\0tunix\0",
    "f7u\0tunix\0",
  ])(
    "keeps unresolved shapes outside the precise no-identity numeric Unix descriptor (%s)",
    (record) =>
      Effect.gen(function* () {
        socketFixture(record);
        targetFixture();
        expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
        expect(native.opendir).not.toHaveBeenCalled();
      }),
  );
  it.effect.each(["EACCES", "EPERM", "ESRCH"])(
    "keeps Unix socket evidence for %s rather than treating it as a vanished name",
    (code) =>
      Effect.gen(function* () {
        socketFixture(undefined, code);
        targetFixture();
        expect(yield* guard(yield* inventory("darwin"))).toBe(objectProofReason);
        expect(native.opendir).not.toHaveBeenCalled();
      }),
  );
  it.effect.each([
    "f7\0tunix\0D\0n/system/example/socket\0\n",
    "f7\0tunix\0iinvalid\0n/system/example/socket\0\n",
    "f7\0tunix\0D0x12\0D0x12\0n/system/example/socket\0\n",
    "f7\0tunix\0n/system/example/socket-\\q\0\n",
  ])("never mints socket proof from malformed evidence (%s)", (record) =>
    Effect.gen(function* () {
      darwinFixture(`p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n${record}`);
      expect(yield* inventory("darwin")).toBeNull();
      expect(native.opendir).not.toHaveBeenCalled();
    }),
  );
  it.effect("does not grant socket class proof to injected paths", () =>
    Effect.gen(function* () {
      socketFixture();
      expect(yield* guard(["/system/example/socket"])).toBeNull();
      expect(native.opendir).not.toHaveBeenCalled();
      socketFixture(undefined, "EACCES");
      expect(yield* guard(["/system/example/socket"])).toBe(
        "Worktree consumer protection could not be verified.",
      );
    }),
  );
});

describe("Observation-scoped target evidence", () => {
  const root = "/workspace/example";
  const prove = (
    paths: ReadonlyArray<string>,
    observation?: ReturnType<typeof WorktreeConsumers.createTargetObservation>,
    target = root,
  ) =>
    Effect.promise(() =>
      observation === undefined
        ? WorktreeConsumers.processPathsUseRoot(target, paths)
        : WorktreeConsumers.processPathsUseRoot(target, paths, observation),
    );
  const regularFileReads = () =>
    native.lstat.mock.calls.filter(([path]) =>
      ["/workspace/example/dist/output.js", "/workspace/example/link"].includes(path),
    ).length;

  it.effect("reuses a complete target walk while checking every directory again", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture();
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      const paths = (yield* sweep.paths)!;
      const observation = sweep.targets;
      expect(yield* prove(paths, observation)).toBe(false);
      const opens = native.opendir.mock.calls.length;
      const files = regularFileReads();
      native.lstat.mockClear();
      expect(yield* prove(paths, observation)).toBe(false);
      expect(yield* prove(paths, observation)).toBe(false);
      expect(yield* prove(paths, observation, `${root}/dist`)).toBe(false);
      expect(opens).toBe(2);
      expect(files).toBe(2);
      expect(native.opendir).toHaveBeenCalledTimes(opens);
      expect(regularFileReads()).toBe(0);
      for (const directory of [root, `${root}/dist`]) {
        expect(
          native.lstat.mock.calls.filter(([path]) => path === directory).length,
        ).toBeGreaterThanOrEqual(2);
      }
      expect(native.execFile).toHaveBeenCalledOnce();
      yield* sweep.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({
        treeWalks: 1,
        targetRevalidations: 3,
        targetRevalidationMs: expect.any(Number),
      });
    }).pipe(Effect.withSpan("sweep fixture")),
  );

  it.effect("answers a nested root from an ancestor walk of the same inventory", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture().set(`${root}/link`, { ...objectStat(3n), isSocket: () => true });
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(true);
      expect(native.opendir).toHaveBeenCalledTimes(2);
      native.lstat.mockClear();
      expect(yield* prove(paths, observation, `${root}/dist`)).toBe(false);
      expect(native.opendir).toHaveBeenCalledTimes(2);
      expect(regularFileReads()).toBe(0);
      expect(native.lstat).toHaveBeenCalledWith(`${root}/dist`, { bigint: true });
      expect(yield* prove(paths, undefined, `${root}/dist`)).toBe(false);
      expect(native.opendir).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect("resolves each repeated inventory path once per query", () =>
    Effect.gen(function* () {
      darwinFixture(
        "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
          "f7\0tREG\0D0x12\0i5\0n/system/example/library\0\n" +
          "f8\0tREG\0D0x12\0i5\0n/system/example/library\0\n",
      );
      const paths = (yield* inventory("darwin"))!;
      expect(yield* prove(paths)).toBe(false);
      expect(
        native.realpath.mock.calls.filter(([path]) => path === "/system/example/library"),
      ).toHaveLength(1);
    }),
  );

  const sweepInventory = () => {
    const libraries = Array.from({ length: 6 }, (_, index) => `/system/example/library-${index}`);
    darwinFixture(
      "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
        libraries
          .map((path, index) => `f${index}\0tREG\0D0x12\0i${index + 1}\0n${path}\0\n`)
          .join("") +
        `f8\0tREG\0D0x12\0i9007199254740993\0n${libraries[0]}\0\n`,
    );
    return libraries;
  };

  const sweepStats = (paths: readonly string[]) => {
    const stats = targetFixture();
    stats.set("/system/example", objectStat(51n, true));
    for (const [index, path] of paths.entries()) stats.set(path, objectStat(BigInt(index + 1)));
    return stats;
  };

  it.effect("reuses stable captured file resolutions across four dependency installs", () =>
    Effect.gen(function* () {
      const libraries = sweepInventory();
      sweepStats(libraries);
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      yield* sweep.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({
        processCaptures: 0,
        processCaptureMs: 0,
        pathResolutions: 0,
        treeWalks: 0,
      });
      expect(native.execFile).not.toHaveBeenCalled();
      const installs = ["one", "two", "three", "four"].map(
        (name) => `/workspace/${name}/node_modules`,
      );
      for (const install of installs) {
        expect(yield* prove((yield* sweep.paths)!, sweep.targets, install)).toBe(false);
      }
      expect(native.execFile).toHaveBeenCalledOnce();
      expect(native.realpath).toHaveBeenCalledTimes(14);
      expect(native.lstat).toHaveBeenCalledTimes(22);
      yield* sweep.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({
        processCaptures: 1,
        processCaptureMs: expect.any(Number),
        uniquePaths: 7,
        pathResolutions: 10,
        cachedPathChecks: 18,
        cachedPathCheckMs: expect.any(Number),
        directoryChecks: 4,
        pathResolutionMs: expect.any(Number),
        treeWalks: 0,
        treeWalkMs: 0,
        objectsVisited: 0,
      });
      const paths = (yield* sweep.paths)!;
      const libraryResolutions = () =>
        native.realpath.mock.calls.filter(([path]) => libraries.includes(path)).length;
      expect(libraryResolutions()).toBe(libraries.length);
      const nextCapture = (yield* inventory("darwin"))!;
      expect(yield* prove(nextCapture, sweep.targets, installs[0])).toBe(false);
      expect(libraryResolutions()).toBe(libraries.length * 2);
      expect(yield* prove(paths, WorktreeConsumers.createTargetObservation(), installs[0])).toBe(
        false,
      );
      expect(libraryResolutions()).toBe(libraries.length * 3);
      const nextSweep = yield* WorktreeConsumers.makeSweepObservation(Effect.succeed(paths));
      expect(yield* prove(paths, nextSweep.targets, installs[0])).toBe(false);
      expect(libraryResolutions()).toBe(libraries.length * 4);
    }).pipe(Effect.withSpan("sweep fixture")),
  );

  it.effect.each(["retargeted alias", "replaced file", "vanished vnode"] as const)(
    "still finds a consumer after a %s changes during the sweep",
    (change) =>
      Effect.gen(function* () {
        const libraries = sweepInventory();
        const [library] = libraries;
        const stats = sweepStats(libraries);
        if (change === "retargeted alias") {
          native.realpath.mockImplementation(async (path: string) =>
            path === library ? "/elsewhere/library" : path,
          );
        }
        const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
        const paths = (yield* sweep.paths)!;
        expect(yield* prove(paths, sweep.targets, "/workspace/first/node_modules")).toBe(false);
        if (change !== "retargeted alias") {
          stats.set("/system/example", objectStat(51n, true, 18n, 2n));
        }
        native.realpath.mockImplementation(async (path: string) => {
          if (path !== library) return path;
          if (change === "vanished vnode") throw missing();
          return `${root}/dist/output.js`;
        });
        expect(yield* prove(paths, sweep.targets)).toBe(true);
        expect(native.realpath.mock.calls.filter(([path]) => path === library)).toHaveLength(2);
        expect(native.opendir).toHaveBeenCalledTimes(change === "vanished vnode" ? 2 : 0);
        if (change === "vanished vnode") {
          yield* sweep.annotate;
          expect(
            (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
          ).toMatchObject({ treeWalks: 1, treeWalkMs: expect.any(Number), objectsVisited: 4 });
        }
      }).pipe(Effect.withSpan("sweep fixture")),
  );

  it.effect("checks cached siblings again when their directory changes during a target scan", () =>
    Effect.gen(function* () {
      const libraries = sweepInventory();
      const [, alias, changed] = libraries;
      const stats = sweepStats(libraries);
      let retargeted = false;
      native.realpath.mockImplementation(async (path: string) => {
        if (path === alias) return "/elsewhere/library";
        if (path === changed && retargeted) return `${root}/dist/output.js`;
        return path;
      });
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      const paths = (yield* sweep.paths)!;
      expect(yield* prove(paths, sweep.targets, "/workspace/first/node_modules")).toBe(false);
      native.realpath.mockImplementation(async (path: string) => {
        if (path === alias) {
          retargeted = true;
          stats.set("/system/example", objectStat(51n, true, 18n, 2n));
          return "/elsewhere/library";
        }
        if (path === changed && retargeted) return `${root}/dist/output.js`;
        return path;
      });
      expect(yield* prove(paths, sweep.targets)).toBe(true);
      expect(native.realpath.mock.calls.filter(([path]) => path === changed)).toHaveLength(2);
    }),
  );

  it.effect("rechecks earlier cached paths before accepting a later direct match", () =>
    Effect.gen(function* () {
      const firstPath = "/system/example/unproven";
      darwinFixture(
        "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
          `f1\0tREG\0n${firstPath}\0\n` +
          [2, 3, 4]
            .map((id) => `f${id}\0tREG\0D0x12\0i${id}\0n/system/example/library-${id}\0\n`)
            .join("") +
          `f9\0tREG\0n${root}/dist/output.js\0\n`,
      );
      const stats = sweepStats([
        firstPath,
        ...[2, 3, 4].map((id) => `/system/example/library-${id}`),
      ]);
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      const paths = (yield* sweep.paths)!;
      expect(yield* prove(paths, sweep.targets, "/workspace/first/node_modules")).toBe(false);
      stats.set("/system/example", objectStat(51n, true, 18n, 2n));
      native.realpath.mockImplementation(async (path: string) => {
        if (path === firstPath) throw missing();
        return path;
      });
      expect(
        yield* WorktreeConsumers.worktreeConsumerReason(root, paths, sweep.targets).pipe(
          Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
        ),
      ).toBe(objectProofReason);
    }),
  );

  it.effect.each(["replaced by a symlink", "removed"] as const)(
    "rechecks a cached pathname %s even when the parent token stays equal",
    (change) =>
      Effect.gen(function* () {
        const libraries = sweepInventory();
        const [library] = libraries;
        const stats = sweepStats(libraries);
        const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
        const paths = (yield* sweep.paths)!;
        expect(yield* prove(paths, sweep.targets, "/workspace/first/node_modules")).toBe(false);
        if (change === "removed") stats.delete(library!);
        else stats.set(library!, { ...objectStat(88n), isSymbolicLink: () => true });
        native.realpath.mockImplementation(async (path: string) => {
          if (path !== library) return path;
          if (change === "removed") throw missing();
          return `${root}/dist/output.js`;
        });
        expect(yield* prove(paths, sweep.targets)).toBe(true);
        expect(native.realpath.mock.calls.filter(([path]) => path === library)).toHaveLength(2);
      }),
  );

  it.effect("does not share a target walk with another native capture or observation", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture();
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(false);
      const freshPaths = (yield* inventory("darwin"))!;
      expect(freshPaths).toEqual(paths);
      expect(freshPaths).not.toBe(paths);
      expect(yield* prove(freshPaths, observation)).toBe(false);
      expect(yield* prove(paths, WorktreeConsumers.createTargetObservation())).toBe(false);
      expect(native.opendir).toHaveBeenCalledTimes(6);
      expect(regularFileReads()).toBe(6);
    }),
  );

  it.effect("keeps evidence for different target roots separate", () =>
    Effect.gen(function* () {
      socketFixture();
      const stats = targetFixture();
      stats.set("/workspace/other", objectStat(20n, true));
      stats.set("/workspace/other/dist", objectStat(21n, true));
      stats.set("/workspace/other/dist/output.js", {
        ...objectStat(22n),
        isSocket: () => true,
      });
      native.opendir.mockImplementation(async (path: string) =>
        (async function* () {
          for (const name of path.endsWith("/dist") ? ["output.js"] : ["dist"]) yield { name };
        })(),
      );
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(false);
      expect(yield* prove(paths, observation, "/workspace/other")).toBe(true);
      expect(native.opendir).toHaveBeenCalledTimes(4);
      expect(yield* prove(paths, observation)).toBe(false);
      expect(native.opendir).toHaveBeenCalledTimes(4);
    }),
  );

  it.effect(
    "always walks afresh without an explicit observation, including after cached proof",
    () =>
      Effect.gen(function* () {
        socketFixture();
        const stats = targetFixture();
        const paths = (yield* inventory("darwin"))!;
        expect(yield* prove(paths, WorktreeConsumers.createTargetObservation())).toBe(false);
        expect(yield* prove(paths)).toBe(false);
        stats.set(`${root}/dist`, objectStat(2n, true, 18n, 2n));
        stats.set(`${root}/dist/output.js`, { ...objectStat(42n), isSocket: () => true });
        expect(yield* prove(paths)).toBe(true);
        expect(native.opendir).toHaveBeenCalledTimes(6);
        expect(regularFileReads()).toBe(6);
      }),
  );

  it.effect.each(["inode", "device", "mtime", "ctime"] as const)(
    "invalidates nested directory evidence when its %s changes",
    (changed) =>
      Effect.gen(function* () {
        socketFixture();
        const stats = targetFixture();
        const paths = (yield* inventory("darwin"))!;
        const observation = WorktreeConsumers.createTargetObservation();
        expect(yield* prove(paths, observation)).toBe(false);
        const previous = stats.get(`${root}/dist`)!;
        stats.set(`${root}/dist`, {
          ...previous,
          ...(changed === "inode" ? { ino: 9n } : {}),
          ...(changed === "device" ? { dev: 99n } : {}),
          ...(changed === "mtime" ? { mtimeNs: 2n } : {}),
          ...(changed === "ctime" ? { ctimeNs: 2n } : {}),
        });
        if (changed === "device") {
          yield* Effect.promise(() =>
            expect(provePromise(paths, observation)).rejects.toThrow("inventory"),
          );
        } else {
          expect(yield* prove(paths, observation)).toBe(false);
        }
        expect(native.opendir.mock.calls.length).toBeGreaterThan(2);
      }),
  );

  const provePromise = (
    paths: ReadonlyArray<string>,
    observation: ReturnType<typeof WorktreeConsumers.createTargetObservation>,
  ) => WorktreeConsumers.processPathsUseRoot(root, paths, observation);

  it.effect("protects a socket created in a nested directory after cached absence", () =>
    Effect.gen(function* () {
      socketFixture();
      const stats = targetFixture();
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(false);
      stats.set(`${root}/dist`, objectStat(2n, true, 18n, 2n));
      stats.set(`${root}/dist/output.js`, { ...objectStat(42n), isSocket: () => true });
      expect(yield* prove(paths, observation)).toBe(true);
      expect(native.opendir).toHaveBeenCalledTimes(4);
    }),
  );

  it.effect("recollects a complete target after a previously observed directory is removed", () =>
    Effect.gen(function* () {
      socketFixture();
      const stats = targetFixture();
      let removed = false;
      native.opendir.mockImplementation(async (path: string) =>
        (async function* () {
          const names = path === root ? (removed ? ["link"] : ["dist", "link"]) : ["output.js"];
          for (const name of names) yield { name };
        })(),
      );
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(false);
      removed = true;
      stats.delete(`${root}/dist`);
      stats.delete(`${root}/dist/output.js`);
      stats.set(root, objectStat(1n, true, 18n, 2n));
      expect(yield* prove(paths, observation)).toBe(false);
      expect(native.opendir).toHaveBeenCalledTimes(3);
      expect(yield* prove(paths, observation)).toBe(false);
      expect(native.opendir).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect("rechecks root identity before accepting cached socket absence", () =>
    Effect.gen(function* () {
      socketFixture();
      const stats = targetFixture();
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(false);
      stats.set(root, objectStat(50n, true));
      stats.set(`${root}/link`, { ...objectStat(42n), isSocket: () => true });
      expect(yield* prove(paths, observation)).toBe(true);
      expect(native.opendir).toHaveBeenCalledTimes(4);
    }),
  );

  it.effect("rechecks canonical root ownership before accepting cached evidence", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture();
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(false);
      native.realpath.mockImplementation(async (path: string) => {
        if (path === "/system/example/socket") throw missing();
        return path === root ? "/workspace/replaced" : path;
      });
      yield* Effect.promise(() =>
        expect(provePromise(paths, observation)).rejects.toThrow("inventory"),
      );
    }),
  );

  it.effect.each(["EACCES", "EIO", undefined])(
    "does not retry a failed directory-token revalidation (%s) within an observation",
    (code) =>
      Effect.gen(function* () {
        socketFixture();
        const stats = targetFixture();
        const paths = (yield* inventory("darwin"))!;
        const observation = WorktreeConsumers.createTargetObservation();
        expect(yield* prove(paths, observation)).toBe(false);
        native.lstat.mockImplementation(async (path: string) => {
          if (path === `${root}/dist`) throw Object.assign(new Error("denied"), { code });
          const stat = stats.get(path);
          if (!stat) throw missing();
          return stat;
        });
        yield* Effect.promise(() =>
          expect(provePromise(paths, observation)).rejects.toThrow("inventory"),
        );
        targetFixture();
        yield* Effect.promise(() =>
          expect(provePromise(paths, observation)).rejects.toThrow("inventory"),
        );
        expect(native.opendir).toHaveBeenCalledTimes(2);
        expect(yield* prove(paths, WorktreeConsumers.createTargetObservation())).toBe(false);
        expect(native.opendir).toHaveBeenCalledTimes(4);
      }),
  );

  it.effect("does not repeatedly restart an incomplete target walk within an observation", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture();
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      native.opendir.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      yield* Effect.promise(() =>
        expect(provePromise(paths, observation)).rejects.toThrow("inventory"),
      );
      targetFixture();
      yield* Effect.promise(() =>
        expect(provePromise(paths, observation)).rejects.toThrow("inventory"),
      );
      expect(native.opendir).toHaveBeenCalledOnce();
      expect(yield* prove(paths, WorktreeConsumers.createTargetObservation())).toBe(false);
      expect(native.opendir).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect.each(["REG", "FIFO"] as const)(
    "upgrades socket-only evidence when the same native capture needs %s identity proof",
    (type) =>
      Effect.gen(function* () {
        darwinFixture(
          "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f7\0tunix\0n/system/example/socket\0\n" +
            `f8\0t${type}\0${type === "REG" ? "D0x12\0" : ""}i9007199254740993\0n/system/example/file\0\n`,
        );
        let inaccessible = false;
        native.realpath.mockImplementation(async (path: string) => {
          if (path === "/system/example/socket") throw missing();
          if (path === "/system/example/file" && inaccessible)
            throw Object.assign(new Error("unresolved"), {
              code: type === "REG" ? "EACCES" : "ENOENT",
            });
          return path;
        });
        targetFixture();
        const paths = (yield* inventory("darwin"))!;
        const observation = WorktreeConsumers.createTargetObservation();
        expect(yield* prove(paths, observation)).toBe(false);
        inaccessible = true;
        expect(yield* prove(paths, observation)).toBe(true);
        expect(native.opendir).toHaveBeenCalledTimes(4);
        native.lstat.mockClear();
        expect(yield* prove(paths, observation)).toBe(true);
        expect(native.opendir).toHaveBeenCalledTimes(4);
        expect(regularFileReads()).toBe(0);
        expect(native.execFile).toHaveBeenCalledOnce();
      }),
  );

  it.effect("retains matches for accessible native vnodes that become unresolved on reuse", () =>
    Effect.gen(function* () {
      darwinFixture(
        "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
          "f8\0tREG\0D0x12\0i99\0n/system/example/first\0\n" +
          "f9\0tREG\0D0x12\0i9007199254740993\0n/system/example/later\0\n",
      );
      let laterUnresolved = false;
      native.realpath.mockImplementation(async (path: string) => {
        if (
          path === "/system/example/first" ||
          (path === "/system/example/later" && laterUnresolved)
        )
          throw Object.assign(new Error("unresolved"), { code: "EACCES" });
        return path;
      });
      targetFixture();
      const paths = (yield* inventory("darwin"))!;
      const observation = WorktreeConsumers.createTargetObservation();
      expect(yield* prove(paths, observation)).toBe(false);
      laterUnresolved = true;
      native.lstat.mockClear();
      expect(yield* prove(paths, observation)).toBe(true);
      expect(native.opendir).toHaveBeenCalledTimes(2);
      expect(regularFileReads()).toBe(0);
    }),
  );

  it.effect.each(["direct", "canonical"] as const)(
    "protects a late %s consumer in a fresh capture despite earlier cached absence",
    (kind) =>
      Effect.gen(function* () {
        socketFixture();
        targetFixture();
        const observation = WorktreeConsumers.createTargetObservation();
        expect(yield* prove((yield* inventory("darwin"))!, observation)).toBe(false);
        socketFixture(undefined, undefined, kind === "direct" ? `${root}/socket` : undefined);
        if (kind === "canonical")
          native.realpath.mockImplementation(async (path: string) =>
            path === "/system/example/socket" ? `${root}/socket` : path,
          );
        const freshPaths = (yield* inventory("darwin"))!;
        expect(yield* prove(freshPaths, observation)).toBe(true);
        expect(yield* prove(freshPaths)).toBe(true);
        expect(native.opendir).toHaveBeenCalledTimes(2);
        expect(native.execFile).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect(
    "records sanitized walk trigger kinds and process names once per walk on the sweep span",
    () =>
      Effect.gen(function* () {
        darwinFixture(
          "p101\0cGoogle\\x20Chrome\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f4\0tREG\0D0x12\0i99\0n/system/example/file1\0\n" +
            "f5\0tREG\0D0x12\0i100\0n/system/example/file2\0\n" +
            "p102\0c/private/secret/bin/worker\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f6\0tunix\0n/system/example/socket\0\n" +
            "f7\0tREG\0D0x12\0i101\0n/system/example/other\0\n",
        );
        native.realpath.mockImplementation(async (path: string) => {
          if (path === "/system/example/socket") throw missing();
          if (path.startsWith("/system/example/"))
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          return path;
        });
        const stats = targetFixture();
        stats.set("/workspace/other", objectStat(20n, true));
        stats.set("/workspace/other/dist", objectStat(21n, true));
        stats.set("/workspace/other/dist/output.js", objectStat(22n));
        native.opendir.mockImplementation(async (path: string) =>
          (async function* () {
            const names =
              path === root
                ? ["dist", "link"]
                : path === "/workspace/other"
                  ? ["dist"]
                  : path.endsWith("/dist")
                    ? ["output.js"]
                    : [];
            for (const name of names) yield { name };
          })(),
        );
        const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
        const paths = yield* sweep.paths;
        expect(paths).not.toBeNull();
        expect(yield* prove(paths!, sweep.targets, root)).toBe(false);
        expect(yield* prove(paths!, sweep.targets, root)).toBe(false);
        expect(yield* prove(paths!, sweep.targets, "/workspace/other")).toBe(false);
        WorktreeConsumers.recordSkippedUsageCheck(sweep.targets);
        yield* sweep.annotate;
        const inventoryAttr = (yield* Effect.currentSpan).attributes.get(
          STORAGE_CLEANUP_INVENTORY_ATTRIBUTE,
        ) as Record<string, unknown>;
        expect(inventoryAttr).toMatchObject({
          treeWalks: 2,
          skippedRecentUsageChecks: 1,
          walkTriggers: [
            { kind: "socket", process: "worker", walks: 2 },
            { kind: "vnode", process: "Google Chrome", walks: 2 },
            { kind: "vnode", process: "worker", walks: 2 },
          ],
        });
        expect(JSON.stringify(inventoryAttr)).not.toContain("/private/secret");
      }).pipe(Effect.withSpan("sweep fixture")),
  );

  it.effect(
    "sanitizes control characters in process names, defaults missing or undecodable c fields to unknown, and rejects misplaced c fields",
    () =>
      Effect.gen(function* () {
        darwinFixture(
          "p101\0cbad\\n\\xc2\\x9b\u0085\u202Ename\\x07\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f4\0tREG\0D0x12\0i99\0n/system/example/file1\0\n" +
            "p102\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f5\0tunix\0n/system/example/socket\0\n" +
            "p103\0cC\\xc3\\xb3digo\\xc3\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f6\0tunix\0n/system/example/socket2\0\n" +
            "p104\0cbad\uFFFDname\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
            "f7\0tunix\0n/system/example/socket3\0\n",
        );
        native.realpath.mockImplementation(async (path: string) => {
          if (path.startsWith("/system/example/socket")) throw missing();
          if (path.startsWith("/system/example/"))
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          return path;
        });
        targetFixture();
        const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
        const paths = yield* sweep.paths;
        expect(paths).not.toBeNull();
        expect(yield* prove(paths!, sweep.targets, root)).toBe(false);
        yield* sweep.annotate;
        expect(
          (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
        ).toMatchObject({
          walkTriggers: [
            { kind: "socket", process: "unknown", walks: 1 },
            { kind: "vnode", process: "badname", walks: 1 },
          ],
        });
        darwinFixture("p101\0cfirst\0csecond\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n");
        expect(yield* inventory("darwin")).toBeNull();
        darwinFixture("p101\0\nfcwd\0tDIR\0cfirst\0n/workspace/elsewhere\0\n");
        expect(yield* inventory("darwin")).toBeNull();
        darwinFixture("p101\0cgood\0\nfcwd\0tDIR\0n/workspace/bad\uFFFDdir\0\n");
        expect(yield* inventory("darwin")).toBeNull();
      }).pipe(Effect.withSpan("sweep fixture")),
  );
});

describe("Fresh native observation retry", () => {
  const incomplete =
    "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
    "f4\0tREG\0D0x12\0i42\0n/workspace/example/discarded.js\0\n" +
    "f7\0nunknown-current-path\0\n";

  it.effect(
    "discards the incomplete capture and retains only the second capture's native metadata",
    () =>
      Effect.gen(function* () {
        vnodeFixture();
        targetFixture();
        native.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
          callback(null, incomplete, ""),
        );
        const paths = yield* inventory("darwin");
        expect(paths).toEqual(["/workspace/elsewhere", "/system/example/file"]);
        expect(paths).not.toContain("/workspace/example/discarded.js");
        expect(yield* guard(paths)).toBe("A process is using a file or directory in the worktree.");
        expect(native.execFile).toHaveBeenCalledTimes(2);
      }),
  );
  it.effect("keeps a consumer that appears in the fresh retry", () =>
    Effect.gen(function* () {
      darwinFixture(
        "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
          "f8\0tREG\0n/workspace/example/dist/new-consumer.js\0\n",
      );
      native.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
        callback(null, incomplete, ""),
      );
      const sweep = yield* WorktreeConsumers.makeSweepObservation(inventory("darwin"));
      expect(yield* guard(yield* sweep.paths)).toBe(
        "A process is using a file or directory in the worktree.",
      );
      expect(native.execFile).toHaveBeenCalledTimes(2);
      yield* sweep.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({ processCaptures: 2 });
    }).pipe(Effect.withSpan("sweep fixture")),
  );
  it.effect("does not retry a complete first capture", () =>
    Effect.gen(function* () {
      darwinFixture(lsof);
      expect(yield* inventory("darwin")).toEqual([
        "/workspace/elsewhere",
        "/workspace/example/native/resource-monitor/target/debug/monitor",
        "/workspace/example/apps/web/dist/file with spaces.js",
      ]);
      expect(native.execFile).toHaveBeenCalledOnce();
    }),
  );
  it.effect.each([incomplete, "unknown-frame\0\n"])(
    "keeps after a malformed first capture and an incomplete second (%s)",
    (second) =>
      Effect.gen(function* () {
        darwinFixture(second);
        native.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
          callback(null, incomplete, ""),
        );
        const paths = yield* inventory("darwin");
        expect(paths).toBeNull();
        expect(yield* guard(paths)).toBe("Process file-consumer inventory is unavailable.");
        expect(native.execFile).toHaveBeenCalledTimes(2);
      }),
  );
  it.effect.each(["error", "warning"] as const)(
    "discards a failed native %s capture even when its stdout looks complete",
    (failure) =>
      Effect.gen(function* () {
        const second = "p123\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n";
        darwinFixture(second);
        native.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
          callback(
            failure === "error"
              ? Object.assign(new Error("capture failed"), { code: "ETIMEDOUT" })
              : null,
            lsof,
            failure === "warning" ? "incomplete observation" : "",
          ),
        );
        expect(yield* inventory("darwin")).toEqual(["/workspace/elsewhere"]);
        expect(native.execFile).toHaveBeenCalledTimes(2);
      }),
  );
  it.effect("keeps after two failed native captures", () =>
    Effect.gen(function* () {
      darwinFixture(lsof, "", Object.assign(new Error("capture failed"), { code: "EACCES" }));
      expect(yield* inventory("darwin")).toBeNull();
      expect(native.execFile).toHaveBeenCalledTimes(2);
    }),
  );
  it.effect("retries a Linux native read failure with a new complete inventory", () =>
    Effect.gen(function* () {
      const file = linuxFixture();
      native.readdir.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
      const paths = yield* inventory("linux");
      expect(paths).toContain("/workspace/example/apps/web/dist/index.html");
      expect(yield* guard(paths)).toBe("A process is using a file or directory in the worktree.");
      expect(native.readdir.mock.calls.filter(([path]) => path === "/proc")).toHaveLength(2);
      expect(file.close).toHaveBeenCalledOnce();
    }),
  );
  it.effect("keeps after exactly two Linux native read failures", () =>
    Effect.gen(function* () {
      native.readdir.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      expect(yield* inventory("linux")).toBeNull();
      expect(native.readdir).toHaveBeenCalledTimes(2);
    }),
  );
  it.effect("does not capture or retry when the native user identity is unavailable", () =>
    Effect.gen(function* () {
      expect(
        yield* WorktreeConsumers.ProcessPaths.defaultValue().pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.UserId, undefined),
        ),
      ).toBeNull();
      expect(native.execFile).not.toHaveBeenCalled();
      expect(native.readdir).not.toHaveBeenCalled();
    }),
  );
});

describe("worktree removal guard", () => {
  const denseScreeningPaths = () => {
    const files = ["one", "two", "three", "four"].map((name) => `/system/example/${name}`);
    darwinFixture(
      "p101\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
        files.map((path, index) => `f${index + 4}\0tREG\0n${path}\0\n`).join(""),
    );
    const stats = targetFixture();
    stats.set("/system/example", objectStat(11n, true));
    for (const [index, path] of files.entries()) stats.set(path, objectStat(BigInt(12 + index)));
  };

  it.effect("skips tree walks when worktree screening sees a vanished socket", () =>
    Effect.gen(function* () {
      socketFixture();
      targetFixture();
      const worktrees = yield* WorktreeConsumers.makeSweepWorktreeConsumers();
      yield* Effect.gen(function* () {
        expect(
          yield* WorktreeConsumers.screenWorktreeConsumerReason("/workspace/example"),
        ).toBeNull();
        expect(
          yield* WorktreeConsumers.screenWorktreeConsumerReason("/workspace/example/dist"),
        ).toBeNull();
      }).pipe(worktrees.provide);
      expect(native.execFile).toHaveBeenCalledOnce();
      expect(native.opendir).not.toHaveBeenCalled();
      expect(worktrees.inventory.measurement.inconclusiveScreeningChecks).toBe(2);
    }).pipe(
      Effect.provideService(WorktreeConsumers.ProcessPaths, inventory("darwin")),
      Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
    ),
  );

  it.effect("screens unresolved vnodes without walking and preserves positive path hits", () =>
    Effect.gen(function* () {
      const root = "/workspace/example";
      vnodeFixture();
      targetFixture();
      const paths = (yield* inventory("darwin"))!;
      expect(
        yield* Effect.promise(() => WorktreeConsumers.screenProcessPathsUseRoot(root, paths)),
      ).toBe("inconclusive");
      expect(
        yield* Effect.promise(() =>
          WorktreeConsumers.screenProcessPathsUseRoot(root, [root + "/dist/output.js"]),
        ),
      ).toBe("used");
      expect(native.opendir).not.toHaveBeenCalled();
      const freshPaths = (yield* inventory("darwin"))!;
      expect(yield* guard(freshPaths)).toBe(
        "A process is using a file or directory in the worktree.",
      );
      expect(native.opendir).toHaveBeenCalled();
    }),
  );

  it.effect("uses direct path resolutions when a sweep targets one worktree", () =>
    Effect.gen(function* () {
      denseScreeningPaths();
      const worktrees = yield* WorktreeConsumers.makeSweepWorktreeConsumers(1);
      expect(
        yield* WorktreeConsumers.screenWorktreeConsumerReason("/workspace/example").pipe(
          worktrees.provide,
        ),
      ).toBeNull();
      expect(native.lstat).not.toHaveBeenCalledWith("/system/example", { bigint: true });
    }).pipe(
      Effect.provideService(WorktreeConsumers.ProcessPaths, inventory("darwin")),
      Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
    ),
  );

  it.effect("counts a fresh worktree walk and an inconclusive preview preflight", () =>
    Effect.gen(function* () {
      const root = "/workspace/example";
      darwinFixture(
        "p101\0c/private/fixture/bin/worker\0\nfcwd\0tDIR\0n/workspace/elsewhere\0\n" +
          "f4\0tREG\0D0x12\0i99\0n/system/example/file\0\n" +
          "f5\0tunix\0n/system/example/socket\0\n",
      );
      targetFixture();
      native.realpath.mockImplementation(async (path: string) => {
        if (path.startsWith("/system/example/")) throw missing();
        return path;
      });
      const worktrees = yield* WorktreeConsumers.makeSweepWorktreeConsumers();
      const outputs = yield* WorktreeConsumers.makeSweepObservation(
        inventory("darwin"),
        worktrees.inventory,
      );
      yield* Effect.gen(function* () {
        expect(yield* WorktreeConsumers.worktreeConsumerReason(root)).toBeNull();
        expect(yield* WorktreeConsumers.worktreeConsumerPreflightReason(root)).toBeNull();
      }).pipe(worktrees.provide);
      yield* outputs.annotate;
      const metrics = (yield* Effect.currentSpan).attributes.get(
        STORAGE_CLEANUP_INVENTORY_ATTRIBUTE,
      );
      expect(metrics).toMatchObject({
        processCaptures: 0,
        treeWalks: 0,
        worktrees: {
          processCaptures: 2,
          pathResolutions: 6,
          uniquePaths: 3,
          cachedPathChecks: 0,
          directoryChecks: 0,
          treeWalks: 1,
          objectsVisited: 4,
          targetRevalidations: 0,
          inconclusiveScreeningChecks: 1,
          walkTriggers: [
            { kind: "socket", process: "worker", walks: 1 },
            { kind: "vnode", process: "worker", walks: 1 },
          ],
        },
      });
      expect(JSON.stringify(metrics)).not.toContain("/private/fixture");
    }).pipe(
      Effect.provideService(WorktreeConsumers.ProcessPaths, inventory("darwin")),
      Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
      Effect.withSpan("StorageCleanup.sweep"),
    ),
  );

  it.effect("shares only screening captures and keeps a late consumer on the fresh guard", () =>
    Effect.gen(function* () {
      const root = "/workspace/example";
      const lateRoot = "/workspace/other";
      denseScreeningPaths();
      const worktrees = yield* WorktreeConsumers.makeSweepWorktreeConsumers();
      const outputs = yield* WorktreeConsumers.makeSweepObservation(
        inventory("darwin"),
        worktrees.inventory,
      );
      yield* Effect.gen(function* () {
        expect(yield* WorktreeConsumers.screenWorktreeConsumerReason(root)).toBeNull();
        darwinFixture(`p101\0\nfcwd\0tDIR\0n${lateRoot}\0\n`);
        expect(yield* WorktreeConsumers.screenWorktreeConsumerReason(lateRoot)).toBeNull();
        expect(native.execFile).toHaveBeenCalledOnce();
        expect(yield* WorktreeConsumers.worktreeConsumerReason(lateRoot)).toBe(
          "A process is using a file or directory in the worktree.",
        );
        expect(native.execFile).toHaveBeenCalledTimes(2);
      }).pipe(worktrees.provide);
      yield* outputs.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({
        worktrees: {
          processCaptures: 2,
          cachedPathChecks: 4,
          directoryChecks: 2,
          pathResolutions: 6,
        },
      });
      const next = yield* WorktreeConsumers.makeSweepWorktreeConsumers();
      expect(
        yield* WorktreeConsumers.screenWorktreeConsumerReason(lateRoot).pipe(next.provide),
      ).toBe("A process is using a file or directory in the worktree.");
      expect(native.execFile).toHaveBeenCalledTimes(3);
    }).pipe(
      Effect.provideService(WorktreeConsumers.ProcessPaths, inventory("darwin")),
      Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
      Effect.withSpan("StorageCleanup.sweep"),
    ),
  );

  it.effect("checks the complete process inventory before releasing previews", () =>
    Effect.gen(function* () {
      const paths = ["/workspace/example/preview", "not-an-absolute-path"];
      const result = yield* WorktreeConsumers.worktreeConsumerPreflightReason(
        "/workspace/example",
      ).pipe(
        Effect.provideService(WorktreeConsumers.ProcessPaths, Effect.succeed(paths)),
        Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
      );
      expect(result).toBe("Worktree consumer protection could not be verified.");
    }),
  );
  it.effect("fails closed for unsupported hosts and missing process or mount inventories", () =>
    Effect.gen(function* () {
      expect(yield* inventory("win32")).toBeNull();
      expect(yield* guard(null)).toBe("Process file-consumer inventory is unavailable.");
      expect(yield* guard([], null)).toBe("Mount inventory is unavailable.");
      expect(native.execFile).not.toHaveBeenCalled();
    }),
  );
  it.effect("protects nested mounts, excludes sibling names, and resolves consumer aliases", () =>
    Effect.gen(function* () {
      expect(yield* guard([], ["/", "/workspace/example"])).toBe(
        "A mounted path is inside the worktree.",
      );
      expect(yield* guard([], ["/", "/workspace/example/target/cache"])).toBe(
        "A mounted path is inside the worktree.",
      );
      expect(yield* guard(["/workspace/example-sibling/dist/file"])).toBeNull();
      native.realpath.mockImplementation(async (path: string) =>
        path === "/alias/file" ? "/workspace/example/dist/file" : path,
      );
      expect(yield* guard(["/alias/file"])).toBe(
        "A process is using a file or directory in the worktree.",
      );
    }),
  );
  it.effect(
    "keeps active, unreadable, and linked runtime state, allowing a valid stopped descriptor",
    () =>
      Effect.gen(function* () {
        native.lstat.mockImplementation(async (path: string) => ({
          isDirectory: () => !path.endsWith(".json"),
          isFile: () => path.endsWith(".json"),
          size: 128,
        }));
        native.readFile.mockResolvedValue(
          JSON.stringify({
            version: 1,
            pid: 42,
            port: 1234,
            origin: "http://workstation.example",
            startedAt: "2026-01-01T00:00:00Z",
          }),
        );
        native.isProcessAlive.mockReturnValue(true);
        expect(
          yield* WorktreeConsumers.worktreeConsumerPreflightReason("/workspace/example").pipe(
            Effect.provideService(WorktreeConsumers.ProcessPaths, Effect.succeed([])),
            Effect.provideService(DependencyMounts.MountPoints, Effect.succeed(["/"])),
          ),
        ).toBeNull();
        expect(yield* guard([])).toBe("A server runtime is still active.");
        native.isProcessAlive.mockReturnValue(false);
        expect(yield* guard([])).toBeNull();
        native.readFile.mockResolvedValue("invalid");
        expect(yield* guard([])).toBe("Runtime descriptor cannot be safely read.");
        native.lstat.mockResolvedValue({ isDirectory: () => false });
        expect(yield* guard([])).toBe("Runtime state path is not a regular directory.");
      }),
  );
  it.effect("keeps canonicalization and runtime read failures", () =>
    Effect.gen(function* () {
      native.realpath.mockResolvedValue("/workspace/other");
      expect(yield* guard([])).toBe("Worktree root is not canonical.");
      native.realpath.mockImplementation(async (path: string) => path);
      native.lstat.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      expect(yield* guard([])).toBe("Worktree consumer protection could not be verified.");
    }),
  );
  it.effect(
    "keeps a consumer alias that cannot be resolved due to permission rather than silently skipping it",
    () =>
      Effect.gen(function* () {
        native.realpath.mockImplementation(async (path: string) => {
          if (path === "/alias/file") throw Object.assign(new Error("denied"), { code: "EACCES" });
          return path;
        });
        expect(yield* guard(["/alias/file"])).toBe(
          "Worktree consumer protection could not be verified.",
        );
      }),
  );
});
