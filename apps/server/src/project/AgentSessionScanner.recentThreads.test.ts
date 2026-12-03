import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import {
  AgentSessionImportSource,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import {
  layerScannerTest,
  runScan,
  runRecentThreadOutcomes,
  runRecentThreads,
  makeTempDir,
  makeSessionHomes,
  writeTranscript,
  writeCompressedTranscript,
  encodeTranscriptRecord,
} from "./AgentSessionScanner.testHelpers.ts";

const decodeImportSource = Schema.decodeUnknownSync(AgentSessionImportSource);

// Pi retains every entry, keeping tool results as links outside the history budget.
function makePiToolResultTranscript(sessionId: string, cwd: string, recordCount: number): string {
  const entry = (id: number, message: { readonly role: string; readonly content: string }) =>
    encodeTranscriptRecord({
      type: "message",
      id: `e${id}`,
      parentId: id === 0 ? null : `e${id - 1}`,
      message,
    });
  return [
    encodeTranscriptRecord({ type: "session", version: 3, id: sessionId, cwd }),
    entry(0, { role: "user", content: "Imported prompt" }),
    ...Array.from({ length: recordCount - 2 }, (_, index) =>
      entry(index + 1, { role: "toolResult", content: "Tool output" }),
    ),
  ].join("\n");
}

const makeFileIdentityFixture = Effect.fn("AgentSessionScanner.test.makeFileIdentityFixture")(
  function* (originalInode = 10_000_000_000_000_001n, replacementInode = 10_000_000_000_000_000n) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
    yield* TestClock.setTime(nowMs);
    const claudeHomePath = yield* makeTempDir("t3code-large-id-claude-");
    const codexHomePath = yield* makeTempDir("t3code-large-id-codex-");
    const workspace = yield* makeTempDir("t3code-large-id-workspace-");
    const filePath = path.join(
      codexHomePath,
      "sessions",
      "2026",
      "08",
      "24",
      "rollout-identity.jsonl",
    );
    const replacementPath = `${filePath}.replacement`;
    const savedPath = `${filePath}.saved`;
    for (const [target, sessionId] of [
      [filePath, "original-session"],
      [replacementPath, "replaced-session"],
    ] as const) {
      yield* writeTranscript({
        filePath: target,
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: sessionId, cwd: workspace },
          }),
          encodeTranscriptRecord({
            type: "event_msg",
            payload: { type: "user_message", message: "Imported prompt" },
          }),
        ].join("\n"),
        mtimeMs: nowMs,
      });
    }

    // Adjacent NTFS IDs round to the same number; birthtimes can also collide.
    const birthtime = Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(nowMs)));
    const ids = new Map<bigint, bigint>();
    const effectIdentity = (target: string, info: FileSystem.File.Info) => {
      if (target !== filePath) return info;
      const realInode = Option.getOrThrow(info.ino);
      const inode = ids.get(realInode) ?? (ids.size === 0 ? originalInode : replacementInode);
      ids.set(realInode, inode);
      return { ...info, ino: Option.some(inode), birthtime };
    };
    let opens = 0;
    const simulatedFileSystem = FileSystem.FileSystem.of({
      ...fileSystem,
      stat: (target) =>
        fileSystem.stat(target).pipe(Effect.map((info) => effectIdentity(target, info))),
      open: (target, options) => {
        if (target === filePath) opens += 1;
        return fileSystem.open(target, options).pipe(
          Effect.map((file) => ({
            ...file,
            stat: file.stat.pipe(Effect.map((info) => effectIdentity(target, info))),
            readAlloc: (size: number) => file.readAlloc(size),
          })),
        );
      },
    });
    const scanner = yield* AgentSessionScanner.AgentSessionScanner.pipe(
      Effect.provide(layerScannerTest({ claudeHomePath, codexHomePath })),
      Effect.provideService(FileSystem.FileSystem, simulatedFileSystem),
    );
    return {
      scanner,
      workspace,
      opens: () => opens,
      replace: Effect.gen(function* () {
        yield* fileSystem.rename(filePath, savedPath);
        yield* fileSystem.rename(replacementPath, filePath);
      }).pipe(Effect.orDie),
    };
  },
);

it.layer(NodeServices.layer)("import recent project sessions", (it) => {
  it.effect("imports Codex conversations stored only as zstd-compressed rollouts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      yield* writeCompressedTranscript({
        filePath: path.join(
          codexHomePath,
          "sessions",
          "2026",
          "08",
          "20",
          "rollout-2026-08-20T10-00-00-019a5f00-0000-7000-8000-00000000000c.jsonl.zst",
        ),
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: "019a5f00-0000-7000-8000-00000000000c", cwd: workspace },
          }),
          encodeTranscriptRecord({
            type: "event_msg",
            timestamp: "2026-08-20T10:00:00.000Z",
            payload: { type: "user_message", message: "Compressed prompt" },
          }),
          encodeTranscriptRecord({
            type: "response_item",
            timestamp: "2026-08-20T10:01:00.000Z",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Compressed answer" }],
            },
          }),
        ].join("\n"),
        mtimeMs: nowMs - 4 * 24 * 60 * 60 * 1000,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(
        threads.map((thread) => ({
          id: thread.providerSessionId,
          messages: thread.messages.map((message) => message.text),
        })),
      ).toEqual([
        {
          id: "019a5f00-0000-7000-8000-00000000000c",
          messages: ["Compressed prompt", "Compressed answer"],
        },
      ]);
    }),
  );

  it.effect("imports recent Claude, Codex, and Pi sessions for the selected project only", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const piAgentDir = yield* makeTempDir("t3code-pi-agent-");
      const workspace = yield* makeTempDir("t3code-workspace-");
      const otherWorkspace = yield* makeTempDir("t3code-workspace-other-");

      const claudeTranscript = (cwd: string, sessionId: string) =>
        `${JSON.stringify({
          type: "user",
          cwd,
          sessionId,
          timestamp: "2026-08-23T12:00:00.000Z",
          message: { role: "user", content: "Fix the project" },
        })}\n${JSON.stringify({
          type: "assistant",
          sessionId,
          timestamp: "2026-08-23T12:01:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
        })}\n`;

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-selected", "claude-recent.jsonl"),
        contents: claudeTranscript(workspace, "claude-recent"),
        mtimeMs: nowMs - 24 * 60 * 60 * 1000,
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-selected", "claude-old.jsonl"),
        contents: claudeTranscript(workspace, "claude-old"),
        mtimeMs: nowMs - 31 * 24 * 60 * 60 * 1000,
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-other", "claude-other.jsonl"),
        contents: claudeTranscript(otherWorkspace, "claude-other"),
        mtimeMs: nowMs - 24 * 60 * 60 * 1000,
      });
      yield* writeTranscript({
        filePath: path.join(
          codexHomePath,
          "sessions",
          "2026",
          "08",
          "24",
          "rollout-codex-recent.jsonl",
        ),
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: "codex-recent", cwd: workspace },
          }),
          encodeTranscriptRecord({
            type: "event_msg",
            timestamp: "2026-08-24T10:00:00.000Z",
            payload: { type: "user_message", message: "Review this code" },
          }),
          encodeTranscriptRecord({
            type: "response_item",
            timestamp: "2026-08-24T10:01:00.000Z",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Looks good" }],
            },
          }),
        ].join("\n"),
        mtimeMs: nowMs - 60 * 60 * 1000,
      });
      const piMessage = (
        id: string,
        parentId: string | null,
        message: { readonly role: string; readonly content: unknown },
      ) =>
        encodeTranscriptRecord({
          type: "message",
          id,
          parentId,
          timestamp: "2026-08-24T11:00:00.000Z",
          message,
        });
      // The user rewound to the first prompt; the abandoned branch stays in the file.
      yield* writeTranscript({
        filePath: path.join(piAgentDir, "sessions", "--selected--", "2026-08-24_pi.jsonl"),
        contents: [
          encodeTranscriptRecord({
            type: "session",
            version: 3,
            id: "pi-recent",
            cwd: workspace,
          }),
          piMessage("a1", null, { role: "user", content: "Plan the change" }),
          piMessage("a2", "a1", {
            role: "assistant",
            content: [{ type: "text", text: "Abandoned answer" }],
          }),
          piMessage("a3", "a2", { role: "user", content: "Abandoned follow-up" }),
          piMessage("b1", "a1", {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Hidden reasoning" },
              { type: "toolCall", id: "call-1", name: "bash", arguments: {} },
            ],
          }),
          piMessage("bn", "b1", { role: "toolResult", content: null }),
          piMessage("b2", "bn", {
            role: "toolResult",
            content: [{ type: "text", text: "Tool output" }],
          }),
          piMessage("b3", "b2", {
            role: "assistant",
            content: [{ type: "text", text: "Active answer" }],
          }),
          encodeTranscriptRecord({
            type: "session_info",
            id: "b4",
            parentId: "b3",
            name: "Pi refactor",
          }),
        ].join("\n"),
        mtimeMs: nowMs - 30 * 60 * 1000,
      });
      // Version 1 sessions predate the entry tree.
      yield* writeTranscript({
        filePath: path.join(piAgentDir, "sessions", "--selected--", "2025-01-01_pi-v1.jsonl"),
        contents: [
          encodeTranscriptRecord({ type: "session", id: "pi-v1", cwd: workspace }),
          encodeTranscriptRecord({
            type: "message",
            message: { role: "user", content: "Legacy prompt" },
          }),
          encodeTranscriptRecord({
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "Legacy answer" }] },
          }),
        ].join("\n"),
        mtimeMs: nowMs - 2 * 24 * 60 * 60 * 1000,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        piAgentDir,
        workspaceRoot: workspace,
      });

      expect(threads.map((thread) => thread.providerSessionId)).toEqual([
        "pi-recent",
        "codex-recent",
        "claude-recent",
        "pi-v1",
      ]);
      expect(threads.map((thread) => thread.messages.map((message) => message.text))).toEqual([
        ["Plan the change", "Active answer"],
        ["Review this code", "Looks good"],
        ["Fix the project", "Done"],
        ["Legacy prompt", "Legacy answer"],
      ]);
      expect(threads[0]).toMatchObject({ source: "pi", title: "Pi refactor" });
    }),
  );

  it.effect("imports older history behind 100 unreadable sessions", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const sessions = path.join(claudeHomePath, "pi-agent", "sessions", "--workspace--");
      // Nesting past the JSON reader's depth limit makes a transcript unreadable.
      const tooDeep = "[".repeat(130) + "]".repeat(130);
      for (let index = 0; index < 100; index++) {
        const header = encodeTranscriptRecord({
          type: "session",
          version: 3,
          id: `unreadable-${index}`,
          cwd: workspace,
        });
        yield* writeTranscript({
          filePath: path.join(sessions, `unreadable-${index}.jsonl`),
          contents: `${header}\n${tooDeep}\n`,
          mtimeMs: nowMs - (index + 1) * 1_000,
        });
      }
      yield* writeTranscript({
        filePath: path.join(sessions, "older.jsonl"),
        contents:
          [
            { type: "session", version: 3, id: "older", cwd: workspace },
            {
              type: "message",
              id: "a1",
              parentId: null,
              message: { role: "user", content: "Review this change" },
            },
            {
              type: "message",
              id: "a2",
              parentId: "a1",
              message: { role: "assistant", content: [{ type: "text", text: "Looks good" }] },
            },
          ]
            .map((record) => encodeTranscriptRecord(record))
            .join("\n") + "\n",
        mtimeMs: nowMs - 200_000,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(threads.map((thread) => thread.providerSessionId)).toEqual(["older"]);
    }),
  );

  it.effect("keeps the provider instance that owns a custom session home", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const customHome = yield* makeTempDir("t3code-codex-custom-");
      const workspace = yield* makeTempDir("t3code-workspace-");

      yield* writeTranscript({
        filePath: path.join(customHome, "sessions", "2026", "08", "24", "rollout-custom.jsonl"),
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: "custom-session", cwd: workspace },
          }),
          encodeTranscriptRecord({
            type: "event_msg",
            payload: { type: "user_message", message: "Use my work account" },
          }),
        ].join("\n"),
        mtimeMs: nowMs,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
        providerInstances: {
          [ProviderInstanceId.make("codex-work")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: customHome },
          },
        },
      });

      expect(threads[0]?.providerInstanceId).toBe("codex-work");
    }),
  );
});

it.layer(NodeServices.layer)("import Codex project history", (it) => {
  it.effect("titles Codex sessions with their newest saved Codex name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");

      yield* writeTranscript({
        filePath: path.join(codexHomePath, "sessions", "2026", "08", "24", "rollout-named.jsonl"),
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: "named-session", cwd: workspace },
          }),
          encodeTranscriptRecord({
            type: "event_msg",
            payload: {
              type: "user_message",
              message:
                '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>\nHey, what\'s up?',
            },
          }),
        ].join("\n"),
        mtimeMs: nowMs,
      });
      yield* fileSystem.writeFileString(
        path.join(codexHomePath, "session_index.jsonl"),
        [
          { id: "named-session", thread_name: "First name" },
          { id: "other-session", thread_name: "Other chat" },
          { id: "named-session", thread_name: "Renamed chat" },
          { id: "named-session", thread_name: " " },
        ]
          .map((entry) => `${encodeTranscriptRecord({ ...entry, updated_at: "unknown" })}\n`)
          .join(""),
      );

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(threads.map((thread) => thread.title)).toEqual(["Renamed chat"]);

      const tailRename = `${encodeTranscriptRecord({
        id: "named-session",
        thread_name: "Tail rename",
        updated_at: "unknown",
      })}\n`;
      const tailPadding = `${"x".repeat(1024 * 1024 - Buffer.byteLength(tailRename) - 1)}\n`;
      yield* fileSystem.writeFileString(
        path.join(codexHomePath, "session_index.jsonl"),
        `${encodeTranscriptRecord({
          id: "named-session",
          thread_name: "Older name",
          updated_at: "unknown",
        })}\n${tailRename}${tailPadding}`,
      );

      const tailBoundaryThreads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(tailBoundaryThreads.map((thread) => thread.title)).toEqual(["Tail rename"]);
    }),
  );

  it.effect("imports Codex chats moved from a scratch folder into a Codex project", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-11-08T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const homeDir = yield* makeTempDir("t3code-home-");
      const projectDir = path.join(homeDir, "code", "my-project");
      const scratchDir = path.join(homeDir, "Documents", "Codex", "2026-11-08", "new-chat");
      const otherDir = path.join(homeDir, "code", "other-project");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      yield* fileSystem.makeDirectory(scratchDir, { recursive: true });
      yield* fileSystem.makeDirectory(otherDir, { recursive: true });

      const projectId = "019a5f00-0000-7000-8000-000000000001";
      const chats = [
        {
          id: "019a5f00-0000-7000-8000-00000000000a",
          cwd: scratchDir,
          message: "Started with no project",
        },
        {
          id: "019a5f00-0000-7000-8000-00000000000b",
          cwd: projectDir,
          message: "Started in the project",
        },
        {
          id: "019a5f00-0000-7000-8000-00000000000c",
          cwd: otherDir,
          message: "Started in another folder",
        },
        {
          id: "019a5f00-0000-7000-8000-00000000000d",
          rolloutId: "019a5f00-0000-7000-8000-0000000000d1",
          cwd: scratchDir,
          message: "Rewound with no project",
        },
      ];
      const rolloutPaths: Array<string> = [];
      for (const [index, chat] of chats.entries()) {
        const filePath = path.join(
          codexHomePath,
          "sessions",
          "2026",
          "11",
          "08",
          `rollout-2026-11-08T08-0${index}-00-${"rolloutId" in chat ? `${chat.id}_${chat.rolloutId}` : chat.id}.jsonl`,
        );
        rolloutPaths.push(filePath);
        yield* writeTranscript({
          filePath,
          contents: [
            encodeTranscriptRecord({
              type: "session_meta",
              payload: { id: chat.id, cwd: chat.cwd },
            }),
            encodeTranscriptRecord({ type: "turn_context", payload: { cwd: chat.cwd } }),
            encodeTranscriptRecord({
              type: "event_msg",
              payload: { type: "user_message", message: chat.message },
            }),
          ].join("\n"),
          mtimeMs: nowMs - 60_000 + index,
        });
      }
      // Codex records a chat's project only in its state DB; the rollout keeps the original cwd.
      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(path.join(codexHomePath, "state_5.sqlite"));
        try {
          db.exec(`
              CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                metadata TEXT NOT NULL DEFAULT '{}',
                position INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
              );
              CREATE TABLE project_roots (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                path TEXT NOT NULL,
                PRIMARY KEY (project_id, position)
              );
              CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL,
                cwd TEXT NOT NULL,
                project_id TEXT REFERENCES projects(id) ON DELETE SET NULL
              );
            `);
          db.prepare("INSERT INTO projects VALUES (?, ?, '{}', 0, ?, ?)").run(
            projectId,
            "my-project",
            nowMs,
            nowMs,
          );
          db.prepare("INSERT INTO project_roots VALUES (?, 0, ?)").run(projectId, projectDir);
          const insertThread = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)");
          for (const [index, chat] of chats.entries()) {
            insertThread.run(chat.id, rolloutPaths[index]!, chat.cwd, projectId);
          }
        } finally {
          db.close();
        }
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: projectDir,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));
      expect(threads.map((thread) => thread.title).toSorted()).toEqual([
        "Rewound with no project",
        "Started in the project",
        "Started with no project",
      ]);

      const result = yield* runScan({ claudeHomePath, codexHomePath }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
      );
      expect(
        result.candidates
          .map(({ path, threadCount }) => ({ path, threadCount }))
          .toSorted((left, right) => left.path.localeCompare(right.path)),
      ).toEqual([
        { path: projectDir, threadCount: 3 },
        { path: otherDir, threadCount: 1 },
      ]);
    }),
  );

  it.effect.each([{ layout: "plain" }, { layout: "symlinked into Downloads" }] as const)(
    "does not file T3 sandbox chats under the Codex project they were moved into ($layout base dir)",
    ({ layout }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-11-08T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
        const homeDir = yield* makeTempDir("t3code-home-");
        let configBaseDir = yield* makeTempDir("t3code-scanner-base-");
        let realBaseDir = configBaseDir;
        if (layout === "symlinked into Downloads") {
          // A Downloads folder is scratch, so only the base's real spelling tells the sandbox apart.
          realBaseDir = path.join(homeDir, "Downloads", "t3-data");
          yield* fileSystem.makeDirectory(realBaseDir, { recursive: true });
          configBaseDir = path.join(homeDir, "t3-link");
          yield* fileSystem.symlink(realBaseDir, configBaseDir);
        }
        const projectDir = path.join(homeDir, "code", "my-project");
        const sandboxDir = path.join(realBaseDir, "worktrees", "my-project", "wt-1");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        yield* fileSystem.makeDirectory(sandboxDir, { recursive: true });

        const projectId = "019a5f00-0000-7000-8000-000000000101";
        const chats = [
          {
            id: "019a5f00-0000-7000-8000-00000000010a",
            cwd: projectDir,
            message: "Started in the project",
          },
          {
            id: "019a5f00-0000-7000-8000-00000000010b",
            cwd: sandboxDir,
            message: "Started in a T3 worktree",
          },
        ];
        const rolloutPaths: Array<string> = [];
        for (const [index, chat] of chats.entries()) {
          const filePath = path.join(
            codexHomePath,
            "sessions",
            "2026",
            "11",
            "08",
            `rollout-2026-11-08T08-0${index}-00-${chat.id}.jsonl`,
          );
          rolloutPaths.push(filePath);
          yield* writeTranscript({
            filePath,
            contents: [
              encodeTranscriptRecord({
                type: "session_meta",
                payload: { id: chat.id, cwd: chat.cwd },
              }),
              encodeTranscriptRecord({ type: "turn_context", payload: { cwd: chat.cwd } }),
              encodeTranscriptRecord({
                type: "event_msg",
                payload: { type: "user_message", message: chat.message },
              }),
            ].join("\n"),
            mtimeMs: nowMs - 60_000 + index,
          });
        }
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(path.join(codexHomePath, "state_5.sqlite"));
          try {
            db.exec(`
              CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                metadata TEXT NOT NULL DEFAULT '{}',
                position INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
              );
              CREATE TABLE project_roots (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                path TEXT NOT NULL,
                PRIMARY KEY (project_id, position)
              );
              CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL,
                cwd TEXT NOT NULL,
                project_id TEXT REFERENCES projects(id) ON DELETE SET NULL
              );
            `);
            db.prepare("INSERT INTO projects VALUES (?, ?, '{}', 0, ?, ?)").run(
              projectId,
              "my-project",
              nowMs,
              nowMs,
            );
            db.prepare("INSERT INTO project_roots VALUES (?, 0, ?)").run(projectId, projectDir);
            const insertThread = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)");
            for (const [index, chat] of chats.entries()) {
              insertThread.run(chat.id, rolloutPaths[index]!, chat.cwd, projectId);
            }
          } finally {
            db.close();
          }
        });

        const threads = yield* runRecentThreads({
          claudeHomePath,
          codexHomePath,
          configBaseDir,
          workspaceRoot: projectDir,
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));
        expect(threads.map((thread) => thread.title)).toEqual(["Started in the project"]);

        const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
        );
        expect(result.candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
          { path: projectDir, threadCount: 1 },
        ]);
      }),
  );

  it.effect("imports a rewound Codex thread with the history its new rollout inherits", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const threadId = "019a0000-0000-7000-8000-000000000001";
      const rolloutId = "019a0000-0000-7000-8000-000000000002";
      const sessionsDir = path.join(codexHomePath, "sessions", "2026", "08", "24");
      const prompt = (message: string) =>
        encodeTranscriptRecord({ type: "event_msg", payload: { type: "user_message", message } });
      const reply = (text: string) =>
        encodeTranscriptRecord({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        });
      const keptHistory = [
        encodeTranscriptRecord({
          type: "session_meta",
          payload: { id: threadId, cwd: workspace, history_mode: "paginated" },
        }),
        prompt("Keep the first request"),
        reply("First reply"),
      ]
        .map((record) => `${record}\n`)
        .join("");

      yield* writeTranscript({
        filePath: path.join(sessionsDir, `rollout-2026-08-24T10-00-00-${threadId}.jsonl`),
        contents: `${keptHistory}${prompt("Rewound request")}\n${reply("Rewound reply")}\n`,
        mtimeMs: nowMs - 60_000,
      });
      yield* writeTranscript({
        filePath: path.join(
          sessionsDir,
          `rollout-2026-08-24T11-00-00-${threadId}_${rolloutId}.jsonl`,
        ),
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: {
              id: threadId,
              cwd: workspace,
              history_mode: "paginated",
              history_base: {
                thread_id: threadId,
                end_ordinal_exclusive: 3,
                end_byte_offset: Buffer.byteLength(keptHistory),
              },
            },
          }),
          prompt("Ask again"),
          reply("Final reply"),
        ].join("\n"),
        mtimeMs: nowMs,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(
        threads.map((thread) => ({
          id: thread.providerSessionId,
          title: thread.title,
          messages: thread.messages.map((message) => message.text),
        })),
      ).toEqual([
        {
          id: threadId,
          title: "Keep the first request",
          messages: ["Keep the first request", "First reply", "Ask again", "Final reply"],
        },
      ]);
    }),
  );
});

it.layer(NodeServices.layer)("filter unavailable and duplicate sessions", (it) => {
  it.effect("excludes Codex subagents from discovery and the recent-thread budget", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const subagentSources = [
        { subagent: { thread_spawn: { parent_thread_id: "session-100", depth: 1 } } },
        { subagent: "review" },
        { subagent: { other: "guardian" } },
        { subAgent: "compact" },
      ];
      // Newer subagents would exhaust the 100-transcript import budget before any parent.
      const sources = [
        ...Array.from({ length: 100 }, (_, index) => subagentSources[index % 4]),
        "vscode",
        undefined,
        null,
        { custom: "launcher" },
      ];
      const fileSystem = yield* FileSystem.FileSystem;
      // Rollouts imported before subagents were excluded still have import records.
      const legacyImports: Array<AgentSessionImportSource> = [];
      for (const [index, source] of sources.entries()) {
        const filePath = path.join(
          codexHomePath,
          "sessions",
          "2026",
          "08",
          "24",
          `rollout-${index}.jsonl`,
        );
        yield* writeTranscript({
          filePath,
          contents: [
            { type: "session_meta", payload: { id: `session-${index}`, cwd: workspace, source } },
            // A later cwd must not make an excluded rollout eligible again.
            { type: "turn_context", payload: { cwd: workspace } },
            {
              type: "event_msg",
              payload: { type: "user_message", message: "Import this prompt" },
            },
          ]
            .map((record) => encodeTranscriptRecord(record))
            .join("\n"),
          mtimeMs: nowMs - index * 60_000,
        });
        if (index >= 100) continue;
        const stats = yield* fileSystem.stat(filePath);
        legacyImports.push(
          decodeImportSource({
            provider: "codex",
            providerInstanceId: "codex",
            providerSessionId: `session-${index}`,
            filePath,
            size: Number(stats.size),
            mtimeMs: Option.getOrNull(Option.map(stats.mtime, (date) => date.getTime())),
            device: Number(stats.dev),
            inode: Option.getOrNull(Option.map(stats.ino, String)),
            birthtimeMs: Option.getOrNull(Option.map(stats.birthtime, (date) => date.getTime())),
          }),
        );
      }

      yield* Effect.gen(function* () {
        const scanner = yield* AgentSessionScanner.AgentSessionScanner;
        const scan = yield* scanner.scan;
        expect.soft(scan.candidates.map((candidate) => candidate.threadCount)).toEqual([4]);
        const outcomes = yield* Stream.runCollect(scanner.recentThreads(workspace));
        expect(
          outcomes.map((outcome) =>
            outcome._tag === "Importable" ? outcome.thread.providerSessionId : outcome._tag,
          ),
        ).toEqual(["session-100", "session-101", "session-102", "session-103"]);
      }).pipe(
        Effect.provide(
          layerScannerTest({
            claudeHomePath,
            codexHomePath,
            importedTranscripts: { cwd: workspace, sources: legacyImports },
          }),
        ),
      );
    }),
  );

  it.effect("suppresses duplicate session copies without reporting a skipped import", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const contents = [
        encodeTranscriptRecord({
          type: "session_meta",
          payload: { id: "copied-session", cwd: workspace },
        }),
        encodeTranscriptRecord({
          type: "event_msg",
          payload: { type: "user_message", message: "Import this session once" },
        }),
      ].join("\n");

      for (const [name, mtimeMs] of [
        ["rollout-copy-a.jsonl", nowMs],
        ["rollout-copy-b.jsonl", nowMs - 1],
      ] as const) {
        yield* writeTranscript({
          filePath: path.join(codexHomePath, "sessions", "2026", "08", "24", name),
          contents,
          mtimeMs,
        });
      }

      const outcomes = yield* runRecentThreadOutcomes({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Importable", "Duplicate"]);
      expect(outcomes[0]).toMatchObject({
        _tag: "Importable",
        thread: { providerSessionId: "copied-session" },
      });
    }),
  );

  it.effect("ignores sessions without visible messages without spending the import budget", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const codexRollout = (name: string) =>
        path.join(codexHomePath, "sessions", "2026", "08", "24", `rollout-${name}.jsonl`);
      // Newer empty sessions would exhaust the 100-transcript import budget before any real one.
      const emptySessions = Array.from({ length: 100 }, (_, index) =>
        index % 2 === 0
          ? {
              filePath: codexRollout(`empty-${index}`),
              records: [
                {
                  type: "session_meta",
                  payload: { id: `codex-empty-${index}`, cwd: workspace, source: "vscode" },
                },
                {
                  type: "event_msg",
                  payload: {
                    type: "thread_settings_applied",
                    thread_settings: { cwd: workspace },
                  },
                },
              ],
            }
          : {
              filePath: path.join(
                claudeHomePath,
                "projects",
                "-slug",
                `claude-empty-${index}.jsonl`,
              ),
              records: [
                { type: "system", subtype: "informational", content: "Status", cwd: workspace },
                {
                  type: "user",
                  isMeta: true,
                  message: {
                    role: "user",
                    content: "<local-command-caveat>Caveat</local-command-caveat>",
                  },
                  cwd: workspace,
                },
              ],
            },
      );
      const transcripts = [
        ...emptySessions,
        {
          // Without session_meta there is no resumable session ID.
          filePath: codexRollout("unusable"),
          records: [
            { type: "turn_context", payload: { cwd: workspace } },
            {
              type: "event_msg",
              payload: { type: "user_message", message: "Import this prompt" },
            },
          ],
        },
        {
          filePath: codexRollout("real"),
          records: [
            { type: "session_meta", payload: { id: "real-session", cwd: workspace } },
            {
              type: "event_msg",
              payload: { type: "user_message", message: "Import this prompt" },
            },
          ],
        },
      ];
      for (const [index, { filePath, records }] of transcripts.entries()) {
        yield* writeTranscript({
          filePath,
          contents: records.map((record) => encodeTranscriptRecord(record)).join("\n"),
          mtimeMs: nowMs - index * 60_000,
        });
      }

      const outcomes = yield* runRecentThreadOutcomes({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(
        outcomes.map((outcome) =>
          outcome._tag === "Importable" ? outcome.thread.providerSessionId : outcome._tag,
        ),
      ).toEqual(["Skipped", "real-session"]);
    }),
  );

  it.effect("skips a rewound Codex rollout whose inherited history is unavailable", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const threadId = "019a0000-0000-7000-8000-000000000001";
      const rolloutId = "019a0000-0000-7000-8000-000000000002";
      // The ancestor rollout is missing, and this rollout added no messages of its own.
      yield* writeTranscript({
        filePath: path.join(
          codexHomePath,
          "sessions",
          "2026",
          "08",
          "24",
          `rollout-2026-08-24T11-00-00-${threadId}_${rolloutId}.jsonl`,
        ),
        contents: encodeTranscriptRecord({
          type: "session_meta",
          payload: {
            id: threadId,
            cwd: workspace,
            history_mode: "paginated",
            history_base: { thread_id: threadId, end_ordinal_exclusive: 3, end_byte_offset: 512 },
          },
        }),
        mtimeMs: nowMs,
      });

      const outcomes = yield* runRecentThreadOutcomes({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(outcomes).toEqual([{ _tag: "Skipped" }]);
    }),
  );
});

it.layer(NodeServices.layer)("import within transcript budgets", (it) => {
  it.effect("skips excessive records without blocking an older valid transcript", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-record-budget-claude-");
      const codexHomePath = yield* makeTempDir("t3code-record-budget-codex-");
      const workspace = yield* makeTempDir("t3code-record-budget-workspace-");
      // The newer transcript retains 100,001 records; the older one exactly 100,000.
      for (const [sessionId, recordCount, mtimeMs] of [
        ["excessive", 100_001, nowMs],
        ["older", 100_000, nowMs - 1_000],
      ] as const) {
        yield* writeTranscript({
          filePath: path.join(
            claudeHomePath,
            "pi-agent",
            "sessions",
            "--workspace--",
            `${sessionId}.jsonl`,
          ),
          contents: makePiToolResultTranscript(sessionId, workspace, recordCount),
          mtimeMs,
        });
      }
      const outcomes = yield* runRecentThreadOutcomes({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });
      expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Skipped", "Importable"]);
      expect(outcomes[1]).toMatchObject({ thread: { providerSessionId: "older" } });
    }),
  );

  it.effect("imports a Claude session whose first prompt carries an image over 1 MiB", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-large-image-claude-");
      const codexHomePath = yield* makeTempDir("t3code-large-image-codex-");
      const workspace = yield* makeTempDir("t3code-large-image-workspace-");
      const sessionId = "large-image-session";
      const contents = [
        { type: "queue-operation", operation: "enqueue", sessionId },
        { type: "queue-operation", operation: "dequeue", sessionId },
        {
          type: "user",
          cwd: workspace,
          sessionId,
          timestamp: "2026-08-24T10:00:00.000Z",
          message: {
            role: "user",
            content: [
              { type: "text", text: "Look at this screenshot" },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: "A".repeat(1_100 * 1024),
                },
              },
            ],
          },
        },
        {
          type: "assistant",
          sessionId,
          timestamp: "2026-08-24T10:01:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
        },
      ]
        .map((record) => encodeTranscriptRecord(record))
        .join("\n");
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-large-image", `${sessionId}.jsonl`),
        contents,
        mtimeMs: nowMs - 60 * 60 * 1000,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(threads.map((thread) => thread.providerSessionId)).toEqual([sessionId]);
    }),
  );

  it.effect("imports every transcript that fits the per-file record limit", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-shared-records-claude-");
      const codexHomePath = yield* makeTempDir("t3code-shared-records-codex-");
      const workspace = yield* makeTempDir("t3code-shared-records-workspace-");
      // Together these exceed 100,000 records, but each one is individually valid.
      const recordCounts = [20_000, 20_000, 20_000, 58_000];
      for (const [index, recordCount] of recordCounts.entries()) {
        yield* writeTranscript({
          filePath: path.join(
            claudeHomePath,
            "pi-agent",
            "sessions",
            "--workspace--",
            `${index}.jsonl`,
          ),
          contents: makePiToolResultTranscript(`session-${index}`, workspace, recordCount),
          mtimeMs: nowMs - index * 1_000,
        });
      }
      const outcomes = yield* runRecentThreadOutcomes({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });
      expect(
        outcomes.map((outcome) =>
          outcome._tag === "Importable" ? outcome.thread.providerSessionId : outcome._tag,
        ),
      ).toEqual(["session-0", "session-1", "session-2", "session-3"]);
    }),
  );

  it.effect("repeated imports reach older transcripts behind already-imported ones", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-repeat-import-claude-");
      const codexHomePath = yield* makeTempDir("t3code-repeat-import-codex-");
      const workspace = yield* makeTempDir("t3code-repeat-import-workspace-");
      const sessionIds = Array.from(
        { length: 102 },
        (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      );
      for (const [index, sessionId] of sessionIds.entries()) {
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "p", `${sessionId}.jsonl`),
          // 999 cwd-less records cost 1,000 metadata records, so 100 newer transcripts
          // exhaust MAX_METADATA_RECORDS_PER_SOURCE.
          contents:
            "{}\n".repeat(999) +
            `${encodeTranscriptRecord({
              type: "user",
              cwd: workspace,
              sessionId,
              timestamp: "2026-08-23T12:00:00.000Z",
              message: { role: "user", content: `Prompt ${index}` },
            })}\n`,
          mtimeMs: nowMs - (index + 1) * 60_000,
        });
      }

      const completed: Array<AgentSessionImportSource> = [];
      const imported = yield* Effect.gen(function* () {
        const scanner = yield* AgentSessionScanner.AgentSessionScanner;
        while (true) {
          const outcomes = yield* scanner
            .recentThreads(workspace, completed)
            .pipe(Stream.runCollect);
          const added = Array.from(outcomes).flatMap((outcome) =>
            outcome._tag === "Importable" ? [outcome.source] : [],
          );
          if (added.length === 0) return completed;
          completed.push(...added);
        }
      }).pipe(
        Effect.provide(
          layerScannerTest({
            claudeHomePath,
            codexHomePath,
            importedTranscripts: { cwd: workspace, sources: completed },
          }),
        ),
      );

      expect(imported.map((source) => source.providerSessionId).toSorted()).toEqual(sessionIds);
    }),
  );

  it.effect("lists projects whose transcripts sit behind already-imported ones", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-hidden-project-claude-");
      const codexHomePath = yield* makeTempDir("t3code-hidden-project-codex-");
      const imported = yield* makeTempDir("t3code-hidden-project-imported-");
      const hidden = yield* makeTempDir("t3code-hidden-project-hidden-");
      const hiddenSessionId = "00000000-0000-4000-8000-000000000100";
      for (const index of Array.from({ length: 101 }, (_, value) => value)) {
        const sessionId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "p", `${sessionId}.jsonl`),
          contents:
            "{}\n".repeat(999) +
            `${encodeTranscriptRecord({
              type: "user",
              cwd: index === 100 ? hidden : imported,
              sessionId,
              message: { role: "user", content: `Prompt ${index}` },
            })}\n`,
          mtimeMs: nowMs - (index + 1) * 60_000,
        });
      }

      const completed: Array<AgentSessionImportSource> = [];
      const scans = yield* Effect.gen(function* () {
        const scanner = yield* AgentSessionScanner.AgentSessionScanner;
        const before = yield* scanner.scan;
        const outcomes = yield* scanner.recentThreads(imported).pipe(Stream.runCollect);
        const sources = Array.from(outcomes).flatMap((outcome) =>
          outcome._tag === "Importable" ? [outcome.source] : [],
        );
        // A record whose file identity no longer matches must not lend its cwd.
        const newest = sources[0]!;
        completed.push(...sources, {
          ...newest,
          providerSessionId: hiddenSessionId,
          filePath: path.join(claudeHomePath, "projects", "p", `${hiddenSessionId}.jsonl`),
        });
        return { before, after: yield* scanner.scan };
      }).pipe(
        Effect.provide(
          layerScannerTest({
            claudeHomePath,
            codexHomePath,
            importedTranscripts: { cwd: imported, sources: completed },
          }),
        ),
      );

      expect(scans.before.candidates.map((candidate) => candidate.path)).toEqual([imported]);
      expect(scans.after.candidates.map((candidate) => candidate.path)).toEqual([imported, hidden]);
    }),
  );
});

it.layer(NodeServices.layer)("recheck imported file identity", (it) => {
  for (const source of ["claudeAgent", "codex"] as const) {
    for (const replacement of [
      "same root",
      "other root",
      "symlink alias",
      "other then same",
    ] as const) {
      it.effect.skipIf(replacement === "symlink alias" && !symlinksSupported)(
        `rechecks ${source} snapshot cwd after replacement with ${replacement}`,
        () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const fileSystem = yield* FileSystem.FileSystem;
            const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
            yield* TestClock.setTime(nowMs);
            const fixture = yield* makeTempDir("t3code-replaced-cwd-");
            const workspace = path.join(fixture, "original");
            const otherWorkspace = path.join(fixture, "other");
            const alias = path.join(fixture, "alias");
            const claudeHomePath = path.join(fixture, "claude");
            const codexHomePath = path.join(fixture, "codex");
            yield* fileSystem.makeDirectory(workspace);
            yield* fileSystem.makeDirectory(otherWorkspace);
            if (replacement === "symlink alias") yield* fileSystem.symlink(workspace, alias);
            const filePath =
              source === "codex"
                ? path.join(codexHomePath, "sessions", "2026", "08", "24", "rollout-replaced.jsonl")
                : path.join(claudeHomePath, "projects", "p", "replaced.jsonl");
            const makeContents = (cwd: string, text: string, laterCwd?: string) =>
              [
                ...(source === "codex"
                  ? [
                      { type: "session_meta", payload: { id: "replacement-session", cwd } },
                      { type: "event_msg", payload: { type: "user_message", message: text } },
                    ]
                  : [
                      {
                        type: "user",
                        cwd,
                        sessionId: "replacement-session",
                        message: { content: text },
                      },
                    ]),
                ...(laterCwd === undefined ? [] : [{ cwd: laterCwd }]),
              ]
                .map((record) => encodeTranscriptRecord(record))
                .join("\n");
            yield* writeTranscript({
              filePath,
              contents: makeContents(workspace, "Original prompt"),
              mtimeMs: nowMs,
            });

            yield* Effect.gen(function* () {
              const scanner = yield* AgentSessionScanner.AgentSessionScanner;
              const scan = yield* scanner.scan;
              expect(scan.candidates.map((candidate) => candidate.path)).toEqual([workspace]);
              const replacementCwd =
                replacement === "symlink alias"
                  ? alias
                  : replacement === "same root"
                    ? workspace
                    : otherWorkspace;
              yield* fileSystem.remove(filePath);
              yield* writeTranscript({
                filePath,
                contents: makeContents(
                  replacementCwd,
                  "Replacement prompt",
                  replacement === "other then same" ? workspace : undefined,
                ),
                mtimeMs: nowMs,
              });
              const outcomes = yield* scanner.recentThreads(workspace).pipe(Stream.runCollect);
              if (replacement === "same root" || replacement === "symlink alias") {
                expect(outcomes).toHaveLength(1);
                expect(outcomes[0]).toMatchObject({
                  _tag: "Importable",
                  thread: { messages: [{ text: "Replacement prompt" }] },
                });
              } else {
                expect(outcomes).toEqual([{ _tag: "Skipped" }]);
              }
            }).pipe(Effect.provide(layerScannerTest({ claudeHomePath, codexHomePath })));
          }),
      );
    }
  }

  it.effect("checks file identity and provider before skipping completed history", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFileIdentityFixture(42n, 43n);
      const { scanner, workspace } = fixture;
      const initial = yield* scanner.recentThreads(workspace).pipe(Stream.runCollect);
      const imported = initial[0];
      expect(imported?._tag).toBe("Importable");
      if (imported?._tag !== "Importable") return;
      const legacy = decodeImportSource({ ...imported.source, inode: 42 });
      const opensBeforeCompleted = fixture.opens();
      const completed = yield* scanner.recentThreads(workspace, [legacy]).pipe(Stream.runCollect);
      expect(completed[0]?._tag).toBe("AlreadyImported");
      expect(fixture.opens()).toBe(opensBeforeCompleted);
      const wrongProvider = yield* scanner
        .recentThreads(workspace, [{ ...imported.source, provider: "claudeAgent" }])
        .pipe(Stream.runCollect);
      expect(wrongProvider[0]?._tag).toBe("Importable");

      yield* fixture.replace;
      const replaced = yield* scanner
        .recentThreads(workspace, [imported.source])
        .pipe(Stream.runCollect);
      expect(replaced[0]).toMatchObject({
        _tag: "Importable",
        thread: { providerSessionId: "replaced-session" },
        source: { size: imported.source.size, mtimeMs: imported.source.mtimeMs },
      });
    }),
  );

  it.effect(
    "imports same-metadata replacements with exact large file IDs and backfills legacy IDs once",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFileIdentityFixture();
        const { scanner, workspace } = fixture;
        const initial = yield* scanner.recentThreads(workspace).pipe(Stream.runCollect);
        const imported = initial[0];
        expect(imported?._tag).toBe("Importable");
        if (imported?._tag !== "Importable") return;

        yield* fixture.replace;
        const replaced = yield* scanner
          .recentThreads(workspace, [imported.source])
          .pipe(Stream.runCollect);
        expect(replaced[0]).toMatchObject({
          _tag: "Importable",
          thread: { providerSessionId: "replaced-session" },
          source: {
            ...imported.source,
            providerSessionId: "replaced-session",
            inode: "10000000000000000",
          },
        });
        expect(imported.source.inode).toBe("10000000000000001");
        if (replaced[0]?._tag !== "Importable") return;

        const roundedInode = Number(imported.source.inode);
        expect(Number.isSafeInteger(roundedInode)).toBe(false);
        expect(String(roundedInode)).toBe(replaced[0].source.inode);
        for (const inode of [null, roundedInode]) {
          const legacy = decodeImportSource({ ...imported.source, inode });
          const opensBeforeBackfill = fixture.opens();
          const backfilled = yield* scanner
            .recentThreads(workspace, [legacy])
            .pipe(Stream.runCollect);
          expect(backfilled[0]).toMatchObject({
            _tag: "Importable",
            thread: { providerSessionId: "replaced-session" },
            source: replaced[0].source,
          });
          expect(fixture.opens()).toBe(opensBeforeBackfill + 1);
          if (backfilled[0]?._tag !== "Importable") return;
          const completed = yield* scanner
            .recentThreads(workspace, [backfilled[0].source])
            .pipe(Stream.runCollect);
          expect(completed[0]?._tag).toBe("AlreadyImported");
          expect(fixture.opens()).toBe(opensBeforeBackfill + 1);
        }
      }),
  );
});

it.layer(NodeServices.layer)("import long Claude conversations", (it) => {
  it.effect("imports long Claude tool history with metadata from discarded records", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-long-claude-");
      const codexHomePath = yield* makeTempDir("t3code-long-codex-");
      const workspace = yield* makeTempDir("t3code-long-workspace-");
      const record = (fields: Record<string, unknown>) =>
        encodeTranscriptRecord({ sessionId: "first-session", ...fields });
      const toolResult = record({
        type: "user",
        cwd: path.join(workspace, "later-cwd"),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
        },
      });
      // Claude Code's own command output is not a message and must not take a history slot.
      const commandOutput = record({
        type: "user",
        message: {
          role: "user",
          content: "<local-command-stdout>Compacted</local-command-stdout>",
        },
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "long-session.jsonl"),
        contents: [
          record({ type: "attachment", cwd: workspace, aiTitle: "Old title" }),
          commandOutput,
          record({ type: "user", message: { role: "user", content: "First prompt" } }),
          record({
            type: "assistant",
            message: { role: "assistant", model: "claude-opus-5-5", content: "First reply" },
          }),
          ...Array.from({ length: 200 }, () => commandOutput),
          // Small tool records exceed the real 32 MiB selected-history budget in aggregate.
          ...Array.from({ length: 20_000 }, () => toolResult),
          record({ type: "user", message: { role: "user", content: "Latest prompt" } }),
          record({
            type: "assistant",
            message: {
              role: "assistant",
              model: "claude-sonnet-5-5",
              content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }],
            },
          }),
          record({ type: "custom-title", customTitle: "Renamed conversation" }),
          record({ type: "ai-title", aiTitle: "Newest title" }),
          record({ type: "attachment", sessionId: "latest-session" }),
        ].join("\n"),
        mtimeMs: nowMs,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(threads).toMatchObject([
        {
          providerSessionId: "latest-session",
          title: "Renamed conversation",
          model: "claude-sonnet-5-5",
          messages: [
            { role: "user", text: "First prompt" },
            { role: "assistant", text: "First reply" },
            { role: "user", text: "Latest prompt" },
          ],
        },
      ]);
    }),
  );

  it.effect("imports long Claude history beyond the selected-history and record limits", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-long-conversation-claude-");
      const codexHomePath = yield* makeTempDir("t3code-long-conversation-codex-");
      const workspace = yield* makeTempDir("t3code-long-conversation-workspace-");
      const record = (fields: Record<string, unknown>) =>
        encodeTranscriptRecord({ sessionId: "claude-long", ...fields });
      const longText = "x".repeat(64 * 1024);
      const middleCount = 600;
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "claude-long.jsonl"),
        contents: [
          record({
            type: "user",
            cwd: workspace,
            message: { role: "user", content: "First prompt" },
          }),
          // 600 x 64 KiB exceeds the 32 MiB selected-history budget; the shown window fits.
          ...Array.from({ length: middleCount }, (_, index) => {
            const role = index % 2 === 0 ? "assistant" : "user";
            return record({ type: role, message: { role, content: longText } });
          }),
          // Tool and progress records push the file past the 100,000-record limit.
          ...Array.from({ length: 100_000 }, () => "{}"),
          record({ type: "user", message: { role: "user", content: "Latest prompt" } }),
        ].join("\n"),
        mtimeMs: nowMs - 60_000,
      });

      const outcomes = yield* runRecentThreadOutcomes({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Importable"]);
      const thread = outcomes[0]?._tag === "Importable" ? outcomes[0].thread : undefined;
      expect(thread?.messages[0]).toMatchObject({ role: "user", text: "First prompt" });
      expect(thread?.messages.at(-1)).toMatchObject({ role: "user", text: "Latest prompt" });
      expect(thread?.messages).toHaveLength(200);
      expect(thread?.omittedMessageCount).toBe(middleCount + 2 - 200);
    }),
  );

  it.effect("imports a late first Claude prompt once when older replies are dropped", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const claudeHomePath = yield* makeTempDir("t3code-late-prompt-claude-");
      const codexHomePath = yield* makeTempDir("t3code-late-prompt-codex-");
      const workspace = yield* makeTempDir("t3code-late-prompt-workspace-");
      const contents = [
        encodeTranscriptRecord({ type: "attachment", sessionId: "late-prompt", cwd: workspace }),
        // The first prompt is still among the latest 200 messages after older replies drop out.
        ...Array.from({ length: 250 }, (_, index) => {
          const role = index < 60 || index % 2 === 1 ? "assistant" : "user";
          return encodeTranscriptRecord({
            type: role,
            sessionId: "late-prompt",
            message: { role, content: `${role} ${index}` },
          });
        }),
      ].join("\n");
      const filePath = path.join(claudeHomePath, "projects", "-slug", "late-prompt.jsonl");
      yield* writeTranscript({ filePath, contents, mtimeMs: nowMs - 60_000 });

      const [thread] = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      });

      expect(thread?.messages[0]).toMatchObject({ role: "assistant", text: "assistant 50" });
      expect(thread).toEqual(
        AgentSessionScanner.parseAgentSessionTranscript({
          source: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          fallbackSessionId: "late-prompt",
          lastActiveAtMs: nowMs - 60_000,
          contents,
        }),
      );
    }),
  );
});

it.layer(NodeServices.layer)("read changing and shared session homes", (it) => {
  it.effect("skips growth during reading without exceeding the reserved bytes", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const transcriptPath = path.join(
        codexHomePath,
        "sessions",
        "2026",
        "08",
        "24",
        "rollout-growing.jsonl",
      );
      const contents = [
        encodeTranscriptRecord({
          type: "session_meta",
          payload: { id: "growing-session", cwd: workspace },
        }),
        encodeTranscriptRecord({
          type: "event_msg",
          payload: { type: "user_message", message: "Do not import a changing file" },
        }),
      ].join("\n");
      yield* writeTranscript({ filePath: transcriptPath, contents, mtimeMs: nowMs });
      let transcriptOpenCount = 0;
      let fullReadBytes = 0;
      let grew = false;
      const simulatedFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        open: (filePath, options) => {
          if (filePath !== transcriptPath) return fileSystem.open(filePath, options);
          transcriptOpenCount += 1;
          if (transcriptOpenCount === 1) return fileSystem.open(filePath, options);
          return fileSystem.open(filePath, options).pipe(
            Effect.map((file) => ({
              ...file,
              stat: file.stat,
              readAlloc: (size: number) =>
                file.readAlloc(size).pipe(
                  Effect.tap((chunk) =>
                    Effect.gen(function* () {
                      if (chunk._tag === "None") return;
                      fullReadBytes += chunk.value.byteLength;
                      if (!grew) {
                        grew = true;
                        yield* fileSystem.writeFileString(filePath, `${contents}\nchanged`);
                      }
                    }),
                  ),
                ),
            })),
          );
        },
      });

      const outcomes = yield* runRecentThreadOutcomes({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
      }).pipe(Effect.provideService(FileSystem.FileSystem, simulatedFileSystem));

      expect(transcriptOpenCount).toBe(2);
      expect(fullReadBytes).toBe(new TextEncoder().encode(contents).byteLength);
      expect(outcomes).toEqual([{ _tag: "Skipped" }]);
    }),
  );

  it.effect("uses configured order when custom instances share a session home", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const sharedHome = yield* makeTempDir("t3code-codex-shared-");
      const workspace = yield* makeTempDir("t3code-workspace-");

      yield* writeTranscript({
        filePath: path.join(sharedHome, "sessions", "2026", "08", "24", "rollout-shared.jsonl"),
        contents: [
          encodeTranscriptRecord({
            type: "session_meta",
            payload: { id: "shared-session", cwd: workspace },
          }),
          encodeTranscriptRecord({
            type: "event_msg",
            payload: { type: "user_message", message: "Use the first account" },
          }),
        ].join("\n"),
        mtimeMs: nowMs,
      });

      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        workspaceRoot: workspace,
        providerInstances: {
          [ProviderInstanceId.make("codex-work")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: sharedHome },
          },
          [ProviderInstanceId.make("codex-personal")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: sharedHome },
          },
        },
      });

      expect(threads.map((thread) => thread.providerInstanceId)).toEqual(["codex-work"]);
    }),
  );
});
