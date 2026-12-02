import { assert } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";
import {
  openInput,
  historyLogPath,
  multiTerminalHistoryLogPath,
  createManager,
  pathExists,
  readFileString,
  terminalManagerTests,
} from "./Manager.testkit.ts";

const writeFileString = (filePath: string, contents: string) =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
    fs.writeFileString(filePath, contents),
  );

terminalManagerTests("TerminalManager terminal history filenames", (it) => {
  it.effect.each([
    {
      label: "subagent",
      threadId:
        "thread:provider:claudeAgent:native-thread:provider-thread%3Aprovider%3AclaudeAgent%3Anative-thread%3Apending%253Arun%253Athread%253A9175fb53-52d7-4d4d-9be7-25a76cf84b91%253Aordinal%253A7%3Aad899ae84c7a131b0",
    },
    // Also too long for the legacy `<sanitized id>.log` lookup.
    { label: "300-character", threadId: "x".repeat(300) },
  ])("persists history for a $label thread id too long to encode into a filename", ({ threadId }) =>
    Effect.gen(function* () {
      const terminalId = "t".repeat(128);
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      yield* manager.open(openInput({ threadId }));
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("default\n");
      ptyAdapter.processes[1]!.emitData("long\n");
      yield* manager.close({ threadId });

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("default\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe("long\n");

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  // Case-insensitive filesystems resolve "Terminal_YQ.log" to thread "a"'s "terminal_YQ.log",
  // so the mixed-case file stands in for that alias on case-sensitive hosts.
  it.effect.each(["terminal_", "Terminal_"])(
    "never resolves a %s legacy history name to another thread's history file",
    (prefix) =>
      Effect.gen(function* () {
        const { manager, logsDir } = yield* createManager();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const threadId = `${prefix}${Base64Url.encode("a")}`;
        const otherThreadPath = path.join(logsDir, `${threadId}.log`);
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.writeFileString(otherThreadPath, "thread a\n");

        expect((yield* manager.open(openInput({ threadId }))).history).toBe("");
        yield* manager.close({ threadId, terminalId: DEFAULT_TERMINAL_ID, deleteHistory: true });
        yield* manager.close({ threadId, deleteHistory: true });

        expect(yield* fs.readFileString(otherThreadPath)).toBe("thread a\n");
      }),
  );

  it.effect("keeps reading and deleting history at an encoded path that already fit", () =>
    Effect.gen(function* () {
      const threadId = "x".repeat(48);
      const { manager, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const logPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.makeDirectory(logsDir, { recursive: true });
      yield* fs.writeFileString(logPath, "before upgrade\n");

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("before upgrade\n");
      // A long terminal id pushes only this terminal's name past the limit, so the thread's
      // history is split across both forms and deleting the thread must remove both.
      yield* manager.open(openInput({ threadId, terminalId: "t".repeat(128) }));

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.exists(logPath)).toBe(false);
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each([
    {
      label: "delegated setup",
      threadId:
        "thread:delegated-task:command%3Amcp%3A00000000-0000-4000-8000-000000000000%3Adelegate-task%3Aexample-r4-workspace-prepare-engine3",
      terminalId: "setup-setup-worktree-2",
    },
    { label: "long thread", threadId: "t".repeat(400), terminalId: DEFAULT_TERMINAL_ID },
    { label: "Unicode thread", threadId: "项目😀".repeat(60), terminalId: "setup" },
    { label: "long terminal", threadId: "short", terminalId: "t".repeat(128) },
    { label: "142-byte boundary", threadId: "t".repeat(48), terminalId: "s".repeat(48) },
    { label: "144-byte boundary", threadId: "t".repeat(49), terminalId: "s".repeat(48) },
  ])("persists $label history with a 143-byte filename limit", ({ threadId, terminalId }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const check = (filePath: string) =>
        Buffer.byteLength(path.basename(filePath)) <= 143
          ? Effect.void
          : Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "access",
                pathOrDescriptor: filePath,
                cause: { code: "ENAMETOOLONG" },
              }),
            );
      const limited = FileSystem.FileSystem.of({
        ...fs,
        exists: (filePath) => Effect.andThen(check(filePath), fs.exists(filePath)),
        open: (filePath, options) => Effect.andThen(check(filePath), fs.open(filePath, options)),
        writeFileString: (filePath, data, options) =>
          Effect.andThen(check(filePath), fs.writeFileString(filePath, data, options)),
        remove: (filePath, options) =>
          Effect.andThen(check(filePath), fs.remove(filePath, options)),
      });
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, limited),
      );
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("setup output\n");
      yield* manager.close({ threadId, terminalId });
      const names = yield* fs.readDirectory(logsDir);
      expect(names).toHaveLength(1);
      expect(Buffer.byteLength(names[0]!)).toBeLessThanOrEqual(143);
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe(
        "setup output\n",
      );
      const otherThread = `${threadId}-other`;
      expect((yield* manager.open(openInput({ threadId: otherThread, terminalId }))).history).toBe(
        "",
      );
      ptyAdapter.processes[2]!.emitData("other output\n");
      yield* manager.close({ threadId: otherThread, terminalId });
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(2);
      yield* manager.close({ threadId, terminalId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(1);
      yield* manager.close({ threadId: otherThread, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each([
    { source: "encoded", terminalId: DEFAULT_TERMINAL_ID },
    { source: "encoded", terminalId: "setup-setup-worktree-2" },
    { source: "sanitized", terminalId: DEFAULT_TERMINAL_ID },
  ])("migrates oversized $source history for $terminalId", ({ source, terminalId }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { manager, logsDir } = yield* createManager();
      const threadId = "m".repeat(100);
      const oldPath =
        source === "encoded"
          ? path.join(
              logsDir,
              `terminal_${Base64Url.encode(threadId)}${terminalId === DEFAULT_TERMINAL_ID ? "" : `_${Base64Url.encode(terminalId)}`}.log`,
            )
          : path.join(logsDir, `${threadId}.log`);
      yield* fs.writeFileString(oldPath, "old output\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe(
        "old output\n",
      );
      const names = yield* fs.readDirectory(logsDir);
      expect(names).toHaveLength(1);
      expect(Buffer.byteLength(names[0]!)).toBeLessThanOrEqual(143);
      expect(yield* fs.exists(oldPath)).toBe(false);
      expect(yield* fs.readFileString(path.join(logsDir, names[0]!))).toBe("old output\n");
      yield* manager.close({ threadId, terminalId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each(["terminal", "thread"] as const)(
    "deletes compact and older encoded history when closing a %s",
    (scope) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, logsDir } = yield* createManager();
        const threadId = "d".repeat(100);
        const terminalId = "setup-setup-worktree-2";
        yield* manager.open(openInput({ threadId, terminalId }));
        yield* manager.close({ threadId, terminalId });
        const oldPath = path.join(
          logsDir,
          `terminal_${Base64Url.encode(threadId)}_${Base64Url.encode(terminalId)}.log`,
        );
        yield* fs.writeFileString(oldPath, "stale copy\n");
        yield* fs.writeFileString(path.join(logsDir, "unrelated.log"), "keep\n");
        if (scope === "terminal") {
          yield* manager.close({ threadId, terminalId, deleteHistory: true });
        } else {
          yield* manager.close({ threadId, deleteHistory: true });
        }
        expect(yield* fs.readDirectory(logsDir)).toEqual(["unrelated.log"]);
      }),
  );

  it.effect("prefers bounded history over a stale encoded copy", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const threadId = "p".repeat(100);
      yield* manager.open(openInput({ threadId }));
      ptyAdapter.processes[0]!.emitData("current\n");
      yield* manager.close({ threadId });
      const oldPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.writeFileString(oldPath, "stale\n");

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("current\n");
      yield* manager.close({ threadId, terminalId: DEFAULT_TERMINAL_ID, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect("retains encoded history if migration cannot write the bounded file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let failNextWrite = true;
      const limited = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, data, options) => {
          if (!failNextWrite) return fs.writeFileString(filePath, data, options);
          failNextWrite = false;
          return fs.writeFileString(filePath, "partial").pipe(
            Effect.andThen(
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "writeFileString",
                  cause: { code: "ENOSPC" },
                }),
              ),
            ),
          );
        },
      });
      const { manager, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, limited),
      );
      const threadId = "f".repeat(100);
      const oldPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.writeFileString(oldPath, "preserve me\n");

      expect(Exit.isFailure(yield* Effect.exit(manager.open(openInput({ threadId }))))).toBe(true);
      expect(yield* fs.readFileString(oldPath)).toBe("preserve me\n");
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(1);
      expect((yield* manager.open(openInput({ threadId }))).history).toBe("preserve me\n");
    }),
  );

  it.effect("migrates legacy transcript filenames to terminal-scoped history path on open", () =>
    Effect.gen(function* () {
      const { manager, logsDir } = yield* createManager();
      const path = yield* Path.Path;
      const legacyPath = path.join(logsDir, "thread-1.log");
      const nextPath = yield* historyLogPath(logsDir);
      yield* writeFileString(legacyPath, "legacy-line\n");

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.history, "legacy-line\n");
      expect(yield* pathExists(nextPath)).toBe(true);
      expect(yield* readFileString(nextPath)).toBe("legacy-line\n");
      expect(yield* pathExists(legacyPath)).toBe(false);
    }),
  );
});

terminalManagerTests("TerminalManager archived terminal history", (it) => {
  it.effect("archives a thread without deleting retained preview history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const retainedHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-1",
        "preview-orphan",
      );
      const ordinaryOrphanHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-1",
        "shell-orphan",
      );
      const defaultHistoryPath = yield* multiTerminalHistoryLogPath(logsDir, "thread-1");
      const legacyHistoryPath = path.join(logsDir, "thread-1.log");
      const otherThreadHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-2",
        "other-terminal",
      );
      yield* fs.writeFileString(retainedHistoryPath, "keep orphan preview output");
      yield* fs.writeFileString(ordinaryOrphanHistoryPath, "remove orphan shell output");
      yield* fs.writeFileString(defaultHistoryPath, "remove default output");
      yield* fs.writeFileString(legacyHistoryPath, "remove legacy default output");
      yield* fs.writeFileString(otherThreadHistoryPath, "keep other thread output");

      const livePreviewHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-1",
        "preview-live",
      );
      yield* fs.writeFileString(livePreviewHistoryPath, "keep live preview output\n");
      yield* manager.open(openInput({ terminalId: "preview-live" }));
      yield* manager.open(openInput({ terminalId: "shell-live" }));
      const livePreviewProcess = ptyAdapter.processes[0];
      const liveShellProcess = ptyAdapter.processes[1];
      expect(livePreviewProcess).toBeDefined();
      expect(liveShellProcess).toBeDefined();
      if (!livePreviewProcess || !liveShellProcess) return;
      yield* manager.closeThreadExcept("thread-1", ["preview-live", "preview-orphan"]);

      assert.equal(livePreviewProcess.killed, false);
      assert.equal(liveShellProcess.killed, true);
      assert.equal(yield* fs.exists(retainedHistoryPath), true);
      assert.equal(yield* fs.exists(ordinaryOrphanHistoryPath), false);
      assert.equal(yield* fs.exists(defaultHistoryPath), false);
      assert.equal(yield* fs.exists(legacyHistoryPath), false);
      assert.equal(yield* fs.exists(otherThreadHistoryPath), true);
      assert.equal(yield* fs.exists(livePreviewHistoryPath), true);
    }),
  );

  it.effect(
    "archives ordinary terminals while conservatively retaining unknown preview ownership",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const retainedHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-1",
          "preview-orphan",
        );
        const ordinaryOrphanHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-1",
          "shell-orphan",
        );
        const defaultHistoryPath = yield* multiTerminalHistoryLogPath(logsDir, "thread-1");
        const legacyHistoryPath = path.join(logsDir, "thread-1.log");
        const otherThreadHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-2",
          "other-terminal",
        );
        yield* fs.writeFileString(retainedHistoryPath, "keep orphan preview output");
        yield* fs.writeFileString(ordinaryOrphanHistoryPath, "remove orphan shell output");
        yield* fs.writeFileString(defaultHistoryPath, "remove default output");
        yield* fs.writeFileString(legacyHistoryPath, "remove legacy default output");
        yield* fs.writeFileString(otherThreadHistoryPath, "keep other thread output");

        const livePreviewHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-1",
          "preview-live",
        );
        yield* fs.writeFileString(livePreviewHistoryPath, "keep live preview output\n");
        yield* manager.open(openInput({ terminalId: "preview-live" }));
        yield* manager.open(openInput({ terminalId: "shell-live" }));
        const livePreviewProcess = ptyAdapter.processes[0];
        const liveShellProcess = ptyAdapter.processes[1];
        expect(livePreviewProcess).toBeDefined();
        expect(liveShellProcess).toBeDefined();
        if (!livePreviewProcess || !liveShellProcess) return;
        yield* manager.closeThreadExcept("thread-1", [], ["preview-"]);

        assert.equal(livePreviewProcess.killed, false);
        assert.equal(liveShellProcess.killed, true);
        assert.equal(yield* fs.exists(retainedHistoryPath), true);
        assert.equal(yield* fs.exists(ordinaryOrphanHistoryPath), false);
        assert.equal(yield* fs.exists(defaultHistoryPath), false);
        assert.equal(yield* fs.exists(legacyHistoryPath), false);
        assert.equal(yield* fs.exists(otherThreadHistoryPath), true);
        assert.equal(yield* fs.exists(livePreviewHistoryPath), true);
      }),
  );
});
