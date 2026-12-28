// oxlint-disable effecttsgo/node-builtin-import -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  RunId,
  ThreadId,
  CommandId,
  EnvironmentId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { vi } from "vite-plus/test";
import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  launchModelSelection,
  readLatestMessages,
  resolveProject,
  ThreadToolSessionConnector,
  type ThreadTools,
  waitForRun,
} from "./threadMcp.ts";
import {
  threadCommand,
  THREAD_TRANSCRIPT_MAX_CHARS,
  THREAD_ACTIVITY_MAX_RESULTS,
  THREAD_AMBIGUOUS_CANDIDATE_MAX_RESULTS,
  THREAD_LIST_MAX_RESULTS,
  type ThreadReadSource,
  type ThreadCliMessage,
  type ThreadCliActivity,
  type ThreadSendSource,
  ThreadCliError,
  boundThreadPresentation,
  boundTranscriptMessages,
  currentThreadOutput,
  listThreadsOutput,
  isAuthoritativeDispatchFailure,
  isPendingCurrentThreadWait,
  readThreadOutput,
  resolveActiveThreadTarget,
  retryAmbiguousTrackedDispatch,
  resolveThreadTarget,
  sendThreadOutput,
  threadLifecycle,
  validateThreadTurnLimit,
  withReadSession,
  withSendSession,
  withThreadSendTimeout,
} from "./thread.ts";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

vi.mock("./threadCliAuth.ts", async () => {
  const { EnvironmentAuth } = await import("../auth/EnvironmentAuth.ts");
  const Layer = await import("effect/Layer");
  const Effect = await import("effect/Effect");
  const DateTime = await import("effect/DateTime");
  const { AuthSessionId } = await import("@t3tools/contracts/baseSchemas");
  const issueSession = () =>
    Effect.map(DateTime.now, (expiresAt) => ({
      sessionId: AuthSessionId.make("test-session"),
      token: "synthetic-token",
      method: "bearer-access-token" as const,
      scopes: [],
      subject: "test",
      client: { deviceType: "unknown" as const },
      expiresAt,
    }));
  return {
    layer: Layer.mock(EnvironmentAuth)({
      issueSession,
      issueMcpClientSession: issueSession,
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const provideToolSession = (call: McpToolSession["call"]) =>
  Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call }));

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

const listKeepsDelegatedThreads = (knowsFilter: boolean, expectedCalls: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const environmentId = EnvironmentId.make("env-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      environmentId,
      link: formatThreadLink({ environmentId, threadId: ThreadId.make(id) }),
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = { ...item("child"), parentThreadId: "root", relationshipToParent: "subagent" };
    let calls = 0;
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list") {
          calls += 1;
          if (!knowsFilter && "excludeLocalSubagents" in args)
            return Effect.succeed({
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Invalid parameters for tool 't3_thread_list': Unknown argument "excludeLocalSubagents". Accepted arguments: projectId, includeSubagents, cursor, limit.`,
                },
              ],
            });
          const all = args.includeSubagents
            ? args.excludeLocalSubagents === true
              ? [root, delegated]
              : [root, subagent, delegated]
            : [root];
          const cursor = Number(args.cursor);
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: all.slice(cursor, cursor + 2),
              nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
              total: all.length,
            },
          });
        }
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
    assert.equal(calls, expectedCalls);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

it.effect("list skips pages of local subagents and keeps delegated threads", () =>
  listKeepsDelegatedThreads(true, 1),
);

it.effect("list asks once more without the filter when an older server refuses it", () =>
  listKeepsDelegatedThreads(false, 3),
);

it.effect("list --json lists every pull request linked to a thread, not the 5-entry preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-prs-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const entry = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: "agent",
      state: "open",
      watching: false,
      watchStartedAt: null,
    });
    // The server previews at most 5 open pull requests in thread results.
    const thread = {
      threadId: "thread-1",
      projectId,
      environmentId: "test-environment",
      link: "t3-thread://v2/test-environment/thread-1",
      title: "Stack",
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      pullRequests: numbers.slice(0, 5).map(entry),
      pullRequestCount: numbers.length,
      openPullRequestCount: numbers.length,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [thread],
              nextCursor: null,
              total: 1,
            },
          });
        if (tool === "list_thread_pull_requests")
          return Effect.succeed({
            structuredContent: {
              pullRequests: numbers.map(entry),
              chains: [],
              nextCursor: null,
              total: numbers.length,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      pullRequests?: Array<{ number: number }>;
    }>;
    assert.deepStrictEqual(
      (listed[0]?.pullRequests ?? []).map((pr) => pr.number).toSorted((a, b) => a - b),
      numbers,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list shows that a thread is waiting for an answer, not only that it is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const environmentId = EnvironmentId.make("env-1");
    const asking = {
      threadId: "asking",
      projectId,
      environmentId,
      link: formatThreadLink({ environmentId, threadId: ThreadId.make("asking") }),
      title: "Free disk space",
      createdBy: "user",
      creationSource: "mcp",
      status: "running",
      latestRunId: "run-1",
      providerInstanceId: "claudeAgent",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 1,
      waitingForInput: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [asking],
              nextCursor: null,
              total: 1,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const line = String(
      (yield* TestConsole.logLines).find((entry) => String(entry).startsWith("asking")),
    );
    assert.match(line, /input|answer|question/i);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("send answers the question a thread waits on instead of queuing behind it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
    let requestIds = ["request-1"];
    let questions: ReadonlyArray<Record<string, unknown>> = [];
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool === "t3_thread_send") {
        return Effect.succeed({
          structuredContent: {
            threadId,
            messageId: "message-1",
            runId,
            status: "queued",
            delivery: "queued",
          },
        });
      }
      if (tool !== "t3_pending_request") return Effect.die(`unexpected ${tool} call`);
      const action = (args as { readonly action: string }).action;
      return Effect.succeed({
        structuredContent:
          action === "list"
            ? { requestIds }
            : action === "read"
              ? { requestId: "request-1", questions }
              : { sequence: 7 },
      });
    });
    const send = (message: string, ...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        message,
        "--base-dir",
        baseDir,
        ...flags,
      ]).pipe(withSession);
    const fixed = {
      id: "color",
      allowCustomAnswer: false,
      options: [
        { label: "Blue", value: "blue" },
        { label: '" blue "', value: " blue " },
      ],
    };
    for (const { question, message, answer } of [
      { question: { id: "color", options: [] }, message: " blue ", answer: " blue " },
      { question: fixed, message: "Blue", answer: "blue" },
      { question: { ...fixed, allowCustomAnswer: true }, message: "Blue", answer: "blue" },
      // Provider values that differ only in whitespace stay distinct.
      { question: fixed, message: " blue ", answer: " blue " },
      { question: { ...fixed, multiSelect: true }, message: "blue", answer: ["blue"] },
      {
        question: { ...fixed, multiSelect: true, allowCustomAnswer: true },
        message: "Blue",
        answer: ["blue"],
      },
    ]) {
      questions = [question];
      yield* send(message);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "respond",
        threadId,
        requestId: "request-1",
        answers: { color: answer },
      });
    }
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Answered.");

    const unanswered = `Thread ${threadId} is waiting on a question this message does not answer. Answer it in T3 Code.`;
    for (const { pending, message, detail } of [
      {
        pending: [
          { id: "color", options: [] },
          { id: "size", options: [] },
        ],
        message: "blue",
        detail: `Thread ${threadId} is waiting on 2 questions. Answer them in T3 Code.`,
      },
      { pending: [fixed], message: "red", detail: unanswered },
      { pending: [fixed], message: "blue ", detail: unanswered },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2 }],
        message: "blue",
        detail: unanswered,
      },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2, allowCustomAnswer: true }],
        message: "blue",
        detail: unanswered,
      },
    ]) {
      questions = pending;
      const error = yield* Effect.flip(send(message));
      assert.strictEqual(error.message, detail);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "read",
        threadId,
        requestId: "request-1",
      });
    }

    // An answer would continue the session --fresh asks to leave.
    questions = [{ id: "color", options: [] }];
    const refused = yield* Effect.flip(send("blue", "--fresh"));
    assert.match(refused.message, /waiting on a question.*--fresh/);
    assert.deepStrictEqual(calls.at(-1)?.args, { action: "list", threadId });

    requestIds = [];
    yield* send("Start over", "--fresh");
    assert.deepStrictEqual(calls.at(-1), {
      tool: "t3_thread_send",
      args: { threadId, message: "Start over", mode: "queue", freshContext: true },
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list resolves external tracked folders without overriding registered projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-tracked-path-" });
    const baseDir = path.join(root, "state");
    const primary = path.join(root, "primary");
    const external = path.join(root, "shared");
    const cwd = path.join(external, "src");
    const unrelated = path.join(root, "shared-copy");
    yield* fs.makeDirectory(primary);
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.makeDirectory(unrelated);
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });

    const first = {
      id: ProjectId.make("primary-project"),
      title: "Primary project",
      workspaceRoot: primary,
      trackedFolders: [{ path: external, name: "Shared" }],
    };
    const other = {
      ...first,
      id: ProjectId.make("other-project"),
      title: "Other project",
      workspaceRoot: unrelated,
    };
    const registered = {
      id: ProjectId.make("shared-project"),
      title: "Shared project",
      workspaceRoot: external,
    };
    let projects: ReadonlyArray<typeof first | typeof registered> = [first];
    const calls: unknown[] = [];
    const list = (project = ".") =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "list",
        "--json",
        "--base-dir",
        baseDir,
        "--project",
        project,
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          if (tool === "t3_thread_list") {
            calls.push(args.projectId);
            return Effect.succeed({
              structuredContent: {
                projectId: args.projectId,
                currentThreadId: null,
                threads: [],
                nextCursor: null,
                total: 0,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        }),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    yield* list();
    yield* list(path.join(external, "src", "not-created.ts"));
    assert.deepStrictEqual(calls, [first.id, first.id]);
    const notFound = yield* Effect.flip(list(unrelated));
    assert.include(notFound.message, "No T3 Code project matches");

    projects = [first, other];
    const ambiguous = yield* Effect.flip(list());
    assert.include(ambiguous.message, "Primary project (primary-project)");
    assert.include(ambiguous.message, "Other project (other-project)");
    assert.include(ambiguous.message, "Pass a project id instead.");

    projects = [first, { ...other, trackedFolders: [{ path: cwd, name: "Nested" }] }];
    yield* list();
    projects = [first, other, registered];
    yield* list();
    assert.deepStrictEqual(calls, [first.id, first.id, other.id, registered.id]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

it.effect(
  "start resolves project ids and registered aliases through absolute, relative, and home-relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const homeId = ProjectId.make("00000000-0000-4000-8000-000000000001");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: homeId, title: "Home", workspaceRoot: home },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const withSession = provideToolSession((tool, args) => {
        switch (tool) {
          case "t3_project_list":
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          case "t3_thread_launch":
            return Effect.succeed({
              structuredContent: { threadId, projectId: args.projectId, runId: null },
            });
          default:
            return Effect.die(`unexpected ${tool} call`);
        }
      });

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        [`${homeId}\r`, homeId],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models"), "intended-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", homeId],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          withSession,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      const outsideError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        path.join(cwd, "outside", "new.ts"),
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(outsideError._tag, "ThreadProjectNotFoundError");

      const unknownIdError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        "00000000-0000-4000-8000-000000000000",
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(unknownIdError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect("waits for a slow send instead of abandoning it after the read probe budget", () =>
  Effect.gen(function* () {
    const dispatch = yield* withThreadSendTimeout(
      Effect.sleep("6 seconds").pipe(Effect.as("accepted")),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("6 seconds");
    assert.strictEqual(yield* Fiber.join(dispatch), "accepted");

    const stalled = yield* withThreadSendTimeout(Effect.never).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("30 seconds");
    assert.strictEqual((yield* Fiber.join(stalled))._tag, "TimeoutError");
  }),
);

it.effect("does not retry an authoritative tracked dispatch rejection", () =>
  Effect.gen(function* () {
    assert.isTrue(
      isAuthoritativeDispatchFailure({
        _tag: "EnvironmentInternalError",
        reason: "orchestration_dispatch_failed",
      }),
    );
    let attempts = 0;
    const result = yield* Effect.result(
      retryAmbiguousTrackedDispatch(
        Effect.sync(() => {
          attempts += 1;
        }).pipe(
          Effect.andThen(
            Effect.fail(new ThreadCliError({ operation: "live send dispatch", cause: "rejected" })),
          ),
        ),
      ),
    );
    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual(attempts, 1);
  }),
);

it("rejects only pending standalone waits for the current thread", () => {
  const waitHandle = {
    kind: "wait-handle" as const,
    environmentId: EnvironmentId.make("env-runner"),
    threadId: ThreadId.make("thread-runner"),
    messageId: MessageId.make("message-wait"),
  };
  assert.isTrue(
    isPendingCurrentThreadWait(waitHandle, { kind: "timed-out", waitHandle }, "thread-runner"),
  );
  assert.isFalse(
    isPendingCurrentThreadWait(
      waitHandle,
      {
        kind: "interrupted",
        environmentId: EnvironmentId.make("env-runner"),
        threadId: ThreadId.make("thread-runner"),
        messageId: MessageId.make("message-wait"),
      },
      "thread-runner",
    ),
  );
  assert.isFalse(
    isPendingCurrentThreadWait(waitHandle, { kind: "timed-out", waitHandle }, "thread-other"),
  );
});

const shellThread = (id: string) =>
  ({ id: ThreadId.make(id), archivedAt: null, deletedAt: null }) as OrchestrationV2ThreadShell;

const activity = (id: string, summary: string, createdAt: string) =>
  ({
    id,
    kind: "tool.completed",
    tone: "tool",
    summary,
    payload: { preserved: id },
    runId: "turn-presentation",
    createdAt,
  }) as ThreadCliActivity;

const requestActivity = (
  id: string,
  kind: "approval.requested" | "approval.resolved" | "user-input.requested" | "user-input.resolved",
  requestId: string,
  summary: string,
  createdAt: string,
) =>
  ({
    ...activity(id, summary, createdAt),
    kind,
    tone: "approval",
    payload: { requestId },
  }) as ThreadCliActivity;

const runnerSource = () => {
  const rawThread = {
    id: ThreadId.make("thread-runner"),
    projectId: "project-runner",
    title: "Runner thread",
    modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
    runtimeMode: "approval-required",
    interactionMode: "plan",
    updatedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
    branch: "main",
    worktreePath: null,
    providerInstanceId: "codex",
    activeProviderThreadId: null,
    activeRunId: null,
    latestRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    snoozedUntil: null,
    settledOverride: null,
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
  };
  const thread = rawThread as never;
  const limits: number[] = [];
  return {
    limits,
    source: {
      descriptor: { environmentId: EnvironmentId.make("env-runner") },
      home: "/tmp/lastcode-home",
      shell: {
        projects: [
          {
            id: "project-runner",
            title: "Runner project",
            workspaceRoot: "/tmp/workspace",
          },
        ],
        threads: [thread],
      },
      hasThreadRecord: (threadId: ThreadId) => Effect.succeed(threadId === rawThread.id),
      getThread: (threadId: ThreadId, limit: number) => {
        if (threadId !== rawThread.id) return Effect.succeed(null);
        limits.push(limit);
        return Effect.succeed({
          thread: rawThread,
          messages: [],
          turnItems: [],
          runs: [],
          providerThreads: [],
          providerSessions: [],
          providerTurns: [],
        } as never);
      },
    } as unknown as ThreadReadSource,
  };
};

it("resolves exact ids before unique prefixes", () => {
  const exact = shellThread("abc");
  const longer = shellThread("abc-123");
  assert.deepStrictEqual(resolveThreadTarget([exact, longer], "abc"), {
    kind: "resolved",
    thread: exact,
  });
  assert.deepStrictEqual(resolveThreadTarget([exact, longer], "abc-1"), {
    kind: "resolved",
    thread: longer,
  });
});

it("fails closed with candidates for ambiguous prefixes and reports not found", () => {
  assert.deepStrictEqual(resolveThreadTarget([shellThread("aaa-1"), shellThread("aaa-2")], "aaa"), {
    kind: "ambiguous",
    identifier: "aaa",
    candidates: ["aaa-1", "aaa-2"],
  });
  assert.deepStrictEqual(resolveThreadTarget([shellThread("aaa-1")], "missing"), {
    kind: "not-found",
    identifier: "missing",
  });
  assert.deepStrictEqual(resolveThreadTarget([shellThread("aaa-1")], "   "), {
    kind: "not-found",
    identifier: "",
  });
});

it("caps ambiguous candidates deterministically and reports the original count", () => {
  const threads = Array.from({ length: THREAD_AMBIGUOUS_CANDIDATE_MAX_RESULTS + 5 }, (_, index) =>
    shellThread(`shared-${String(index).padStart(2, "0")}`),
  ).toReversed();
  const result = resolveThreadTarget(threads, "shared-");
  assert.deepStrictEqual(result, {
    kind: "ambiguous",
    identifier: "shared-",
    candidates: Array.from(
      { length: THREAD_AMBIGUOUS_CANDIDATE_MAX_RESULTS },
      (_, index) => `shared-${String(index).padStart(2, "0")}`,
    ),
    candidatesTruncated: true,
    originalCandidateCount: THREAD_AMBIGUOUS_CANDIDATE_MAX_RESULTS + 5,
  });
});

it("validates the conservative read window", () => {
  assert.strictEqual(validateThreadTurnLimit(1), 1);
  assert.strictEqual(validateThreadTurnLimit(20), 20);
  assert.throws(() => validateThreadTurnLimit(0));
  assert.throws(() => validateThreadTurnLimit(21));
  assert.throws(() => validateThreadTurnLimit(1.5));
});

it.effect("runs current, list, and bounded read outputs and rejects missing current context", () =>
  Effect.gen(function* () {
    const { source, limits } = runnerSource();
    const current = yield* currentThreadOutput(source, {
      threadId: "thread-runner",
      home: "/tmp/lastcode-home",
    });
    const list = yield* listThreadsOutput(source);
    const read = yield* readThreadOutput(source, "thread-r", 7);
    const missing = yield* Effect.result(currentThreadOutput(source, {}));

    assert.strictEqual(current.kind, "current");
    assert.strictEqual(current.threadId, "thread-runner");
    assert.strictEqual(list.kind, "list");
    assert.strictEqual(list.threads[0]?.threadId, "thread-runner");
    assert.isFalse("threadsTruncated" in list);
    assert.isFalse("originalThreadCount" in list);
    assert.include(read, { kind: "read", latestRun: null });
    assert.deepStrictEqual(limits, [1, 7]);
    assert.strictEqual(missing._tag, "Failure");
  }),
);

it.effect(
  "reads an exact archived ID before trying active prefixes and keeps lists active-only",
  () =>
    Effect.gen(function* () {
      const { source } = runnerSource();
      const archivedId = ThreadId.make("thread-run");
      const deletedId = ThreadId.make("thread-ru");
      const archivedAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const archivedSource: ThreadReadSource = {
        ...source,
        hasThreadRecord: (id) =>
          id === archivedId || id === deletedId ? Effect.succeed(true) : source.hasThreadRecord(id),
        getThread: (id, limit) =>
          id === archivedId
            ? source
                .getThread(ThreadId.make("thread-runner"), limit)
                .pipe(
                  Effect.map((detail) =>
                    detail === null
                      ? null
                      : { ...detail, thread: { ...detail.thread, id, archivedAt } },
                  ),
                )
            : source.getThread(id, limit),
      };

      const archived = yield* readThreadOutput(archivedSource, archivedId, 5);
      assert.include(archived, {
        kind: "read",
        threadId: archivedId,
        title: "Runner thread",
        archived: true,
      });
      const active = yield* readThreadOutput(archivedSource, "thread-runn", 5);
      assert.include(active, {
        kind: "read",
        threadId: "thread-runner",
      });
      assert.notProperty(active, "archived");
      assert.include(yield* readThreadOutput(archivedSource, "missing", 5), {
        kind: "not-found",
      });
      assert.include(yield* readThreadOutput(archivedSource, deletedId, 5), {
        kind: "not-found",
      });
      assert.deepStrictEqual(
        (yield* listThreadsOutput(archivedSource)).threads.map(({ threadId }) => threadId),
        ["thread-runner"],
      );
    }),
);

it.effect("excludes deleted cleanup entries from listing and prefix resolution", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    const deletedAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
    const retired = {
      ...source.shell.threads[0]!,
      id: ThreadId.make("thread-rival"),
      archivedAt: deletedAt,
      deletedAt,
    };
    const cleanupSource = {
      ...source,
      shell: { ...source.shell, threads: [retired, ...source.shell.threads] },
    };
    assert.deepStrictEqual(
      (yield* listThreadsOutput(cleanupSource)).threads.map(({ threadId }) => threadId),
      ["thread-runner"],
    );
    assert.include(yield* readThreadOutput(cleanupSource, "thread-r", 5), {
      kind: "read",
      threadId: "thread-runner",
    });
  }),
);

it.effect("caps thread lists deterministically and reports truncation", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    const originalThreadCount = THREAD_LIST_MAX_RESULTS + 5;
    const threads = Array.from({ length: originalThreadCount }, (_, index) => ({
      ...source.shell.threads[0]!,
      id: ThreadId.make(`thread-${String(index).padStart(2, "0")}`),
      updatedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
    })).toReversed();
    const list = yield* listThreadsOutput({
      ...source,
      shell: { ...source.shell, threads },
    });

    assert.strictEqual(list.threads.length, THREAD_LIST_MAX_RESULTS);
    assert.deepStrictEqual(
      list.threads.map(({ threadId }) => threadId),
      Array.from(
        { length: THREAD_LIST_MAX_RESULTS },
        (_, index) => `thread-${String(index).padStart(2, "0")}`,
      ),
    );
    assert.strictEqual(list.threadsTruncated, true);
    assert.strictEqual(list.originalThreadCount, originalThreadCount);
  }),
);

it("keeps V2 requests, durable queued runs, background work and settlement visible", () => {
  const { source } = runnerSource();
  const base = source.shell.threads[0]!;
  const now = "2026-06-01T00:00:00.000Z";
  assert.equal(
    threadLifecycle({ ...base, pendingRuntimeRequest: { kind: "approval" } as never }, { now }),
    "pending-input",
  );
  for (const status of ["preparing", "queued", "starting", "running", "waiting"] as const)
    assert.equal(threadLifecycle({ ...base, status }, { now }), "working");
  assert.equal(
    threadLifecycle({ ...base, pendingBackgroundTasks: [{ kind: "monitor" } as never] }, { now }),
    "working",
  );
  assert.equal(threadLifecycle({ ...base, settledOverride: "settled" }, { now }), "settled");
  assert.equal(threadLifecycle(base, { now }), "active");
});

it("expires snooze and reveals errors or completion newer than the snooze", () => {
  const base = {
    ...runnerSource().source.shell.threads[0]!,
    snoozedUntil: DateTime.makeUnsafe("2026-06-02T00:00:00.000Z"),
    snoozedAt: DateTime.makeUnsafe("2026-05-31T12:00:00.000Z"),
  };
  const now = "2026-06-01T00:00:00.000Z";
  assert.equal(threadLifecycle(base, { now }), "snoozed");
  assert.equal(
    threadLifecycle(
      { ...base, snoozedUntil: DateTime.makeUnsafe("2026-05-31T00:00:00.000Z") },
      { now },
    ),
    "active",
  );
  assert.equal(threadLifecycle({ ...base, status: "running" }, { now }), "snoozed");
  assert.equal(
    threadLifecycle(
      { ...base, status: "failed", updatedAt: DateTime.makeUnsafe("2026-06-01T01:00:00.000Z") },
      { now },
    ),
    "active",
  );
  assert.equal(
    threadLifecycle(
      { ...base, status: "failed", updatedAt: DateTime.makeUnsafe("2026-05-31T11:00:00.000Z") },
      { now },
    ),
    "snoozed",
  );
  assert.equal(
    threadLifecycle(
      {
        ...base,
        status: "completed",
        latestRunCompletedAt: DateTime.makeUnsafe("2026-06-01T01:00:00.000Z"),
      },
      { now },
    ),
    "active",
  );
});

it("keeps recent transcript text within the presentation budget without dropping metadata", () => {
  const message = (id: string, text: string): ThreadCliMessage => ({
    id: id as ThreadCliMessage["id"],
    role: "assistant",
    text,
    runId: null,
    streaming: false,
    createdAt: "2026-01-01T00:00:00.000Z" as ThreadCliMessage["createdAt"],
    updatedAt: "2026-01-01T00:00:00.000Z" as ThreadCliMessage["updatedAt"],
  });
  const result = boundTranscriptMessages([
    message("old", "o".repeat(100)),
    message("new", "n".repeat(THREAD_TRANSCRIPT_MAX_CHARS)),
  ]);
  assert.strictEqual(result.textTruncated, true);
  assert.strictEqual(result.originalTextChars, THREAD_TRANSCRIPT_MAX_CHARS + 100);
  assert.strictEqual(result.messages[0]?.id, "old");
  assert.strictEqual(result.messages[0]?.text, "");
  assert.strictEqual(result.messages[1]?.text.length, THREAD_TRANSCRIPT_MAX_CHARS);
});

it("bounds huge activity summaries and preserves their metadata", () => {
  const huge = activity(
    "activity-huge",
    `prefix-${"s".repeat(THREAD_TRANSCRIPT_MAX_CHARS)}`,
    "2026-01-03T00:00:00.000Z",
  );
  const result = boundThreadPresentation([], [huge]);
  assert.strictEqual(result.activities[0]?.summary.length, THREAD_TRANSCRIPT_MAX_CHARS);
  assert.match(result.activities[0]?.summary ?? "", /^s+$/);
  assert.strictEqual(result.textTruncated, true);
  assert.strictEqual(result.originalTextChars, huge.summary.length);
  assert.deepStrictEqual(
    {
      id: result.activities[0]?.id,
      kind: result.activities[0]?.kind,
      tone: result.activities[0]?.tone,
      payload: result.activities[0]?.payload,
      runId: result.activities[0]?.runId,
      createdAt: result.activities[0]?.createdAt,
    },
    {
      id: huge.id,
      kind: huge.kind,
      tone: huge.tone,
      payload: huge.payload,
      runId: huge.runId,
      createdAt: huge.createdAt,
    },
  );
});

it("caps activity records to the most recent entries while retaining their original order", () => {
  const activities = Array.from({ length: THREAD_ACTIVITY_MAX_RESULTS + 5 }, (_, index) =>
    activity(
      `activity-${index}`,
      "x",
      `2026-01-${String(Math.floor(index / 24) + 1).padStart(2, "0")}T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
    ),
  );
  const result = boundThreadPresentation([], activities);
  assert.strictEqual(result.activities.length, THREAD_ACTIVITY_MAX_RESULTS);
  assert.strictEqual(result.activities[0]?.id, "activity-5");
  assert.strictEqual(result.activities.at(-1)?.id, `activity-${activities.length - 1}`);
  assert.strictEqual(result.activitiesTruncated, true);
  assert.strictEqual(result.originalActivityCount, activities.length);
  assert.strictEqual(result.textTruncated, true);
  assert.strictEqual(result.originalTextChars, activities.length);
});

it("retains an old unresolved request before filling the activity cap with recent entries", () => {
  const pending = requestActivity(
    "approval-pending",
    "approval.requested",
    "request-pending",
    "Approval required",
    "2025-12-31T00:00:00.000Z",
  );
  const pendingInput = requestActivity(
    "user-input-pending",
    "user-input.requested",
    "input-pending",
    "Input required",
    "2025-12-31T00:30:00.000Z",
  );
  const resolvedRequest = requestActivity(
    "user-input-closed",
    "user-input.requested",
    "request-closed",
    "Input required",
    "2025-12-31T01:00:00.000Z",
  );
  const resolution = requestActivity(
    "user-input-resolution",
    "user-input.resolved",
    "request-closed",
    "Input received",
    "2025-12-31T02:00:00.000Z",
  );
  const recent = Array.from({ length: THREAD_ACTIVITY_MAX_RESULTS + 5 }, (_, index) =>
    activity(
      `activity-${index}`,
      "x",
      `2026-01-${String(Math.floor(index / 24) + 1).padStart(2, "0")}T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
    ),
  );

  const result = boundThreadPresentation(
    [],
    [pending, pendingInput, resolvedRequest, resolution, ...recent],
  );

  assert.strictEqual(result.activities.length, THREAD_ACTIVITY_MAX_RESULTS);
  assert.strictEqual(result.activities[0]?.id, pending.id);
  assert.strictEqual(result.activities[1]?.id, pendingInput.id);
  assert.strictEqual(result.activities[2]?.id, "activity-7");
  assert.strictEqual(result.activities.at(-1)?.id, `activity-${recent.length - 1}`);
  assert.strictEqual(
    result.activities.some(({ id }) => id === resolvedRequest.id),
    false,
  );
  assert.strictEqual(
    result.activities.some(({ id }) => id === resolution.id),
    false,
  );
  assert.strictEqual(result.activitiesTruncated, true);
  assert.strictEqual(result.originalActivityCount, recent.length + 4);
});

it("reserves presentation text for an old unresolved request explanation", () => {
  const pending = requestActivity(
    "approval-pending",
    "approval.requested",
    "request-pending",
    "Approval required",
    "2025-12-31T00:00:00.000Z",
  );
  const recent = activity(
    "activity-new",
    "n".repeat(THREAD_TRANSCRIPT_MAX_CHARS),
    "2026-01-01T00:00:00.000Z",
  );

  const result = boundThreadPresentation([], [pending, recent]);

  assert.strictEqual(result.activities[0]?.summary, pending.summary);
  assert.strictEqual(
    result.activities[1]?.summary.length,
    THREAD_TRANSCRIPT_MAX_CHARS - pending.summary.length,
  );
  assert.match(result.activities[1]?.summary ?? "", /^n+$/);
  assert.strictEqual(
    result.activities.reduce((total, item) => total + item.summary.length, 0),
    THREAD_TRANSCRIPT_MAX_CHARS,
  );
  assert.strictEqual(result.textTruncated, true);
  assert.strictEqual(result.activitiesTruncated, false);
});

it("shares one text budget across messages and activities, favoring newer content", () => {
  const oldMessage = {
    id: "message-old",
    role: "assistant",
    text: `old-${"m".repeat(39_996)}`,
    runId: null,
    streaming: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as ThreadCliMessage;
  const newerActivity = activity(
    "activity-new",
    `new-${"a".repeat(39_996)}`,
    "2026-01-02T00:00:00.000Z",
  );
  const result = boundThreadPresentation([oldMessage], [newerActivity]);
  assert.strictEqual(result.activities[0]?.summary, newerActivity.summary);
  assert.strictEqual(result.messages[0]?.text.length, 24_000);
  assert.match(result.messages[0]?.text ?? "", /^m+$/);
  assert.strictEqual(
    (result.messages[0]?.text.length ?? 0) + (result.activities[0]?.summary.length ?? 0),
    THREAD_TRANSCRIPT_MAX_CHARS,
  );
  assert.strictEqual(result.textTruncated, true);
  assert.strictEqual(result.activitiesTruncated, false);
});

it.effect(
  "issues the read-only scope and revokes it after success, failure, and timeout failure",
  () =>
    Effect.gen(function* () {
      const issuedScopes: string[][] = [];
      const revoked: string[] = [];
      const auth = {
        issueSession: ({ scopes }: { scopes: string[] }) => {
          issuedScopes.push(scopes);
          return Effect.succeed({ sessionId: `session-${issuedScopes.length}`, token: "token" });
        },
        revokeSession: (sessionId: string) => {
          revoked.push(sessionId);
          return Effect.void;
        },
      } as never;

      yield* withReadSession(auth, () => Effect.succeed("ok"));
      yield* Effect.result(withReadSession(auth, () => Effect.fail("failed")));
      yield* Effect.result(
        withReadSession(auth, () => Effect.fail({ _tag: "TimeoutException" as const })),
      );

      assert.deepStrictEqual(issuedScopes, [
        ["orchestration:read"],
        ["orchestration:read"],
        ["orchestration:read"],
      ]);
      assert.deepStrictEqual(revoked, ["session-1", "session-2", "session-3"]);
    }),
);

it.effect("prepares and dispatches an exact accepted send using the target thread settings", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    const dispatched: unknown[] = [];
    const sendSource: ThreadSendSource = {
      ...source,
      resolveTarget: (identifier) => resolveActiveThreadTarget(source, identifier),
      dispatch: (command) => {
        dispatched.push(command);
        return Effect.succeed({ sequence: 42 });
      },
    };
    const result = yield* sendThreadOutput(sendSource, {
      identifier: "thread-r",
      message: "  Tell me the status.  ",
      commandId: CommandId.make("command-send"),
      messageId: MessageId.make("message-send"),
    });

    assert.deepStrictEqual(result, {
      kind: "accepted",
      environmentId: "env-runner",
      threadId: "thread-runner",
      messageId: "message-send",
    });
    assert.deepStrictEqual(dispatched, [
      {
        type: "message.dispatch",
        commandId: "command-send",
        threadId: "thread-runner",
        messageId: "message-send",
        text: "Tell me the status.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
      },
    ]);
  }),
);

it.effect(
  "delivers a native steer to the observed active run without requesting a selection change",
  () =>
    Effect.gen(function* () {
      const { source } = runnerSource();
      const dispatched: unknown[] = [];
      const steeringSource = {
        ...source,
        shell: {
          ...source.shell,
          threads: source.shell.threads.map((thread) => ({
            ...thread,
            activeRunId: RunId.make("run-active"),
          })),
        },
      };
      yield* sendThreadOutput(
        {
          descriptor: source.descriptor,
          resolveTarget: (identifier) => resolveActiveThreadTarget(steeringSource, identifier),
          dispatch: (command) => Effect.sync(() => dispatched.push(command)),
        },
        {
          identifier: "thread-runner",
          message: "Pause after your current operation.",
          commandId: CommandId.make("command-native-steer"),
          messageId: MessageId.make("message-native-steer"),
          steerNative: true,
        },
      );
      assert.deepStrictEqual(dispatched, [
        {
          type: "message.dispatch",
          commandId: "command-native-steer",
          threadId: "thread-runner",
          messageId: "message-native-steer",
          text: "Pause after your current operation.",
          attachments: [],
          dispatchMode: { type: "steer_active_native", targetRunId: "run-active" },
          createdBy: "user",
          creationSource: "server",
        },
      ]);
    }),
);

it.effect("rejects a native steer to an idle thread without creating a queued turn", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    let dispatchCount = 0;
    const result = yield* Effect.result(
      sendThreadOutput(
        {
          ...source,
          resolveTarget: (identifier) => resolveActiveThreadTarget(source, identifier),
          dispatch: () =>
            Effect.sync(() => {
              dispatchCount += 1;
            }),
        },
        {
          identifier: "thread-runner",
          message: "Pause after your current operation.",
          commandId: CommandId.make("command-idle-steer"),
          messageId: MessageId.make("message-idle-steer"),
          steerNative: true,
        },
      ),
    );
    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual(dispatchCount, 0);
  }),
);

it.effect("uses the same durable message identity for tracked and untracked sends", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    const dispatched: unknown[] = [];
    const sendSource: ThreadSendSource = {
      ...source,
      resolveTarget: (identifier) => resolveActiveThreadTarget(source, identifier),
      dispatch: (command) => Effect.sync(() => dispatched.push(command)),
    };
    const input = {
      identifier: "thread-runner",
      message: "status",
      commandId: CommandId.make("command-tracked"),
      messageId: MessageId.make("message-tracked"),
    };
    yield* sendThreadOutput(sendSource, input);
    yield* sendThreadOutput(sendSource, { ...input, trackRequestCorrelation: true });
    assert.deepStrictEqual(dispatched[0], dispatched[1]);
  }),
);

it.effect("rejects waiting on the current thread before dispatch", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    let dispatchCount = 0;
    const result = yield* Effect.result(
      sendThreadOutput(
        {
          ...source,
          resolveTarget: (identifier) => resolveActiveThreadTarget(source, identifier),
          dispatch: () => {
            dispatchCount += 1;
            return Effect.void;
          },
        },
        {
          identifier: "thread-runner",
          message: "pause for update",
          commandId: CommandId.make("command-self-wait"),
          messageId: MessageId.make("message-self-wait"),
          trackRequestCorrelation: true,
          rejectWaitForThreadId: ThreadId.make("thread-runner"),
        },
      ),
    );

    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual(result._tag === "Failure" ? result.failure._tag : "", "ThreadCliError");
    assert.strictEqual(dispatchCount, 0);
  }),
);

it.effect("rejects blank, missing, ambiguous, and oversized sends before dispatch", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    let dispatchCount = 0;
    const ambiguousSource = {
      ...source,
      shell: {
        ...source.shell,
        threads: [
          source.shell.threads[0]!,
          { ...source.shell.threads[0]!, id: ThreadId.make("thread-rival") },
        ],
      },
    };
    const sendSource: ThreadSendSource = {
      descriptor: source.descriptor,
      resolveTarget: (identifier) => resolveActiveThreadTarget(ambiguousSource, identifier),
      dispatch: () => {
        dispatchCount += 1;
        return Effect.succeed({ sequence: 1 });
      },
    };
    const input = {
      message: "hello",
      commandId: CommandId.make("command-send-invalid"),
      messageId: MessageId.make("message-send-invalid"),
    };

    const blank = yield* Effect.result(
      sendThreadOutput(sendSource, { ...input, identifier: "   " }),
    );
    const missing = yield* Effect.result(
      sendThreadOutput(sendSource, { ...input, identifier: "missing" }),
    );
    const ambiguous = yield* Effect.result(
      sendThreadOutput(sendSource, { ...input, identifier: "thread-r" }),
    );
    const oversized = yield* Effect.result(
      sendThreadOutput(sendSource, {
        ...input,
        identifier: "thread-runner",
        message: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1),
      }),
    );

    assert.strictEqual(blank._tag, "Failure");
    assert.strictEqual(blank._tag === "Failure" ? blank.failure._tag : "", "ThreadSendTargetError");
    assert.strictEqual(missing._tag, "Failure");
    assert.strictEqual(ambiguous._tag, "Failure");
    if (ambiguous._tag === "Failure" && ambiguous.failure._tag === "ThreadSendTargetError") {
      assert.deepStrictEqual(ambiguous.failure.candidates, ["thread-rival", "thread-runner"]);
    }
    assert.strictEqual(oversized._tag, "Failure");
    assert.strictEqual(
      oversized._tag === "Failure" ? oversized.failure._tag : "",
      "ThreadSendMessageError",
    );
    assert.strictEqual(dispatchCount, 0);
  }),
);

it.effect("does not send to an active prefix match for a recorded archived ID", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    const archivedId = ThreadId.make("thread-run");
    const archivedSource = {
      ...source,
      hasThreadRecord: (id: ThreadId) => Effect.succeed(id === archivedId),
    };
    const sendSource: ThreadSendSource = {
      descriptor: source.descriptor,
      resolveTarget: (identifier) => resolveActiveThreadTarget(archivedSource, identifier),
      dispatch: () => Effect.die("The active prefix match must not receive this message."),
    };
    const failure = yield* sendThreadOutput(sendSource, {
      identifier: archivedId,
      message: "hello",
      commandId: CommandId.make("command-archived-send"),
      messageId: MessageId.make("message-archived-send"),
    }).pipe(Effect.flip);
    assert.include(failure, { _tag: "ThreadSendTargetError", reason: "not-found" });
  }),
);

it.effect("does not report acceptance when authoritative dispatch rejects the send", () =>
  Effect.gen(function* () {
    const { source } = runnerSource();
    const result = yield* Effect.result(
      sendThreadOutput(
        {
          ...source,
          resolveTarget: (identifier) => resolveActiveThreadTarget(source, identifier),
          dispatch: () =>
            Effect.fail(
              new ThreadCliError({ operation: "test dispatch rejection", cause: "rejected" }),
            ),
        },
        {
          identifier: "thread-runner",
          message: "hello",
          commandId: CommandId.make("command-send-rejected"),
          messageId: MessageId.make("message-send-rejected"),
        },
      ),
    );

    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.strictEqual(result.failure._tag, "ThreadCliError");
    }
  }),
);

it.effect("issues read and operate scopes and revokes send sessions on every exit path", () =>
  Effect.gen(function* () {
    const issuedScopes: string[][] = [];
    const revoked: string[] = [];
    const auth = {
      issueSession: ({ scopes }: { scopes: string[] }) => {
        issuedScopes.push(scopes);
        return Effect.succeed({ sessionId: `send-${issuedScopes.length}`, token: "token" });
      },
      revokeSession: (sessionId: string) => {
        revoked.push(sessionId);
        return Effect.void;
      },
    } as never;

    yield* withSendSession(auth, undefined, () => Effect.succeed("ok"));
    yield* Effect.result(withSendSession(auth, undefined, () => Effect.fail("rejected")));
    yield* Effect.result(
      withSendSession(auth, undefined, () => Effect.fail({ _tag: "TimeoutException" as const })),
    );

    assert.deepStrictEqual(issuedScopes, [
      ["orchestration:read", "orchestration:operate"],
      ["orchestration:read", "orchestration:operate"],
      ["orchestration:read", "orchestration:operate"],
    ]);
    assert.deepStrictEqual(revoked, ["send-1", "send-2", "send-3"]);
  }),
);

const runThreadCli = (args: ReadonlyArray<string>) =>
  Command.runWith(threadCommand, { version: "0.0.0", renderErrors: false })(args).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  );

it.effect("dispatches to an exact live target when the full shell is unavailable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-exact-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const { descriptor } = runnerSource().source;
    const dispatches: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      switch (new URL(request.url).pathname) {
        case "/.well-known/t3/environment":
          return Response.json({
            ...descriptor,
            label: "Test",
            platform: { os: "unknown", arch: "other" },
            serverVersion: "test",
            capabilities: { repositoryIdentity: false },
          });
        case "/api/orchestration/threads/thread-runner/send-target":
          assert.strictEqual(request.headers.get("authorization"), "Bearer synthetic-token");
          return Response.json({
            id: "thread-runner",
            activeRunId: "active-run",
            active: true,
          });
        case "/api/orchestration/dispatch":
          assert.strictEqual(request.headers.get("authorization"), "Bearer synthetic-token");
          dispatches.push(await request.json());
          return Response.json({ sequence: 42 });
        default:
          return new Response(null, { status: 503 });
      }
    };

    yield* runThreadCli([
      "send",
      "thread-runner",
      "--message",
      "Checkpoint status",
      "--steer-native",
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));

    const accepted = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
    assert.include(accepted, { kind: "accepted", threadId: "thread-runner" });
    assert.lengthOf(dispatches, 1);
    assert.deepInclude(dispatches[0], {
      threadId: "thread-runner",
      messageId: accepted.messageId,
      text: "Checkpoint status",
      dispatchMode: { type: "steer_active_native", targetRunId: "active-run" },
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { args: ["send", "thread-1"] },
  { args: ["send", "thread-1", "positional", "--message", "flag"] },
])("rejects missing or conflicting message sources before contacting a server: %j", ({ args }) =>
  Effect.gen(function* () {
    const error = yield* runThreadCli(args).pipe(Effect.flip);
    assert.strictEqual(error._tag, "ThreadUsageError");
    assert.include(error.message, "Pass exactly one message");
  }),
);

it.effect("routes positional sends to MCP message validation", () =>
  Effect.gen(function* () {
    const error = yield* runThreadCli(["send", "thread-1", "   "]).pipe(Effect.flip);
    assert.strictEqual(error._tag, "ThreadUsageError");
    assert.strictEqual(error.message, "The message is empty.");
  }),
);

it.effect("retains flag-based send timeout validation", () =>
  Effect.gen(function* () {
    const error = yield* runThreadCli([
      "send",
      "thread-1",
      "--message",
      "text",
      "--timeout",
      "invalid",
    ]).pipe(Effect.flip);
    assert.strictEqual(error._tag, "SchemaError");
  }),
);

it.effect.each([{ options: ["--steer-native"] }, { options: ["--timeout", "1 minute"] }])(
  "rejects tracked-send options with the positional MCP send: %j",
  ({ options }) =>
    Effect.gen(function* () {
      const error = yield* runThreadCli(["send", "thread-1", "text", ...options]).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadUsageError");
      assert.strictEqual(error.message, "--steer-native and --timeout require --message <text>.");
    }),
);

it.effect("retains the upstream start and show subcommands", () =>
  Effect.gen(function* () {
    const startError = yield* runThreadCli(["start", ".", "text", "--provider", "codex"]).pipe(
      Effect.flip,
    );
    assert.strictEqual(startError._tag, "ThreadUsageError");
    assert.strictEqual(startError.message, "--provider and --model go together.");
    const showError = yield* runThreadCli(["show", "   "]).pipe(Effect.flip);
    assert.strictEqual(showError._tag, "ThreadUsageError");
    assert.include(showError.message, "is not a thread id");
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.effect("start --local asks for the project folder and rejects worktree flags", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-start-local-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("sample");
    const strategies: Array<unknown> = [];
    const start = (...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        projectId,
        "Fix it",
        ...flags,
        "--base-dir",
        baseDir,
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list") {
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Sample", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          }
          if (tool !== "t3_thread_launch") return Effect.die(`unexpected ${tool} call`);
          strategies.push(args.workspaceStrategy);
          return Effect.succeed({ structuredContent: { threadId, projectId, runId } });
        }),
      );

    yield* start();
    yield* start("--local");
    yield* start("--worktree", "main", "--branch", "fix");
    const launched = [
      undefined,
      { type: "root" },
      { type: "worktree", baseRef: "main", branch: "fix" },
    ];
    assert.deepStrictEqual(strategies, launched);

    for (const flags of [
      ["--worktree", "main"],
      ["--branch", "fix"],
    ]) {
      const error = yield* Effect.flip(start("--local", ...flags));
      assert.strictEqual(error.message, "--local can't be combined with --worktree or --branch.");
    }
    assert.deepStrictEqual(strategies, launched);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("configure sets the model, then prints what the thread now uses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-configure-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    let modelSelection: unknown = { instanceId: "codex", model: "gpt-5.4" };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--provider",
      "codex",
      "--model",
      "gpt-5.5",
      "--option",
      "reasoningEffort=high",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool !== "t3_thread_configure") return Effect.die(`unexpected ${tool} call`);
        calls.push(args);
        const input = args as { readonly modelSelection?: unknown };
        if (input.modelSelection !== undefined) {
          modelSelection = input.modelSelection;
          return Effect.succeed({ structuredContent: { sequence: 3 } });
        }
        return Effect.succeed({
          structuredContent: {
            threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
      }),
    );
    assert.deepStrictEqual(calls, [
      {
        threadId,
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      { threadId },
    ]);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "codex/gpt-5.5  reasoningEffort=high");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("settle and unsettle organize the named thread and report its new state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-settle-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    const toolSession = provideToolSession((tool, args) => {
      if (tool !== "t3_thread_organize") return Effect.die(`unexpected ${tool} call`);
      calls.push(args);
      return Effect.succeed({ structuredContent: { sequence: calls.length } });
    });
    yield* run(["settle", threadId, "--base-dir", baseDir]).pipe(toolSession);
    yield* run(["unsettle", threadId, "--json", "--base-dir", baseDir]).pipe(toolSession);
    assert.deepStrictEqual(calls, [
      { threadId, action: "settle" },
      { threadId, action: "unsettle" },
    ]);
    assert.deepStrictEqual((yield* TestConsole.logLines).slice(-2), [
      "Settled.",
      JSON.stringify({ threadId, settled: false }),
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show counts the replacement reply even when a withdrawn draft sorts last", () =>
  Effect.gen(function* () {
    const message = { type: "assistant_message", status: "completed", text: "" };
    const items = [
      { ...message, position: 0 },
      { ...message, position: 1, status: "cancelled", text: "Partial" },
      { ...message, position: 2, text: "Recovered" },
      { ...message, position: 3, status: "cancelled" },
    ];
    const { tools } = scriptedTools({
      t3_thread_read: [{ thread: { itemCount: items.length } }, { items, hasMore: false }],
    });
    const { messages } = yield* readLatestMessages(tools, threadId, 3);
    assert.deepStrictEqual(
      messages.map((item) => item.text),
      ["", "Partial", "Recovered"],
    );
  }),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    const trackedRoot = path.join(root, "tracked-project");
    yield* fileSystem.makeDirectory(trackedRoot);
    const tracked = {
      ...project("project-tracked", trackedRoot),
      trackedFolders: [{ path: path.join(repo, "pkg"), name: "Package" }],
    };
    const direct = {
      ...tracked,
      id: ProjectId.make("project-direct"),
      trackedFolders: [{ path: path.join(worktree, "pkg"), name: "Checkout package" }],
    };
    assert.deepStrictEqual(yield* resolveFrom([tracked], worktree, "pkg/index.ts"), tracked);
    assert.deepStrictEqual(yield* resolveFrom([tracked, direct], worktree, "pkg/index.ts"), direct);
    assert.deepStrictEqual(yield* resolveFrom([tracked, sample], worktree, "pkg/index.ts"), sample);
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    const otherRoot = path.join(root, "other-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, otherRoot, "junction"));
    const other = project("project-other", otherRoot);
    for (const file of ["pkg/index.ts", "pkg/new.ts"]) {
      const error = yield* Effect.flip(resolveFrom([alias, other], repo, file));
      assert.strictEqual(error._tag, "ThreadUsageError");
      assert.include(error.message, "sample-alias (project-alias)");
      assert.include(error.message, "other-alias (project-other)");
    }

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const presentationTime = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
const presentationItem = (id: string, fields: Record<string, unknown>) => ({
  id,
  type: "reasoning",
  status: "completed",
  runId: null,
  updatedAt: presentationTime,
  ...fields,
});

const readPresentation = (
  turnItems: ReadonlyArray<Record<string, unknown>>,
  runs: ReadonlyArray<{ id: string; ordinal: number }> = [],
  messages: ReadonlyArray<Record<string, unknown>> = [],
  turnLimit = 5,
) => {
  const { source } = runnerSource();
  const fixtureSource: ThreadReadSource = {
    ...source,
    getThread: () =>
      Effect.succeed({
        thread: source.shell.threads[0],
        turnItems,
        runs,
        messages,
        providerThreads: [],
        providerSessions: [],
        providerTurns: [],
      } as never),
  };
  return readThreadOutput(fixtureSource, "thread-runner", turnLimit).pipe(
    Effect.map((result) => {
      assert.strictEqual(result.kind, "read");
      if (result.kind !== "read") throw new Error("Expected read output");
      return result;
    }),
  );
};

it.effect("presents activity variants with stable summary precedence and empty values", () =>
  Effect.gen(function* () {
    const cases = [
      [{ type: "reasoning", text: "Thinking", message: "lower priority" }, "Thinking"],
      [{ type: "reasoning", text: "", message: "must not replace empty text" }, ""],
      [{ type: "system_notice", message: "Notice", summary: "lower priority" }, "Notice"],
      [{ type: "compaction", summary: "Compacted", input: "lower priority" }, "Compacted"],
      [
        { type: "compaction", summary: undefined, title: "must not replace present field" },
        "undefined",
      ],
      [{ type: "command_execution", input: "pwd", markdown: "lower priority" }, "pwd"],
      [{ type: "dynamic_tool", input: { path: "example" } }, "[object Object]"],
      [{ type: "dynamic_tool", input: null }, "null"],
      [{ type: "proposed_plan", markdown: "# Plan", title: "lower priority" }, "# Plan"],
      [{ type: "file_change", title: "Changed file" }, "Changed file"],
      [{ type: "file_search", title: "" }, ""],
      [{ type: "web_search" }, "web search"],
      [{ type: "todo_list" }, "todo list"],
      [{ type: "checkpoint" }, "checkpoint"],
      [{ type: "run_interrupt_request", message: "Stop requested" }, "Stop requested"],
      [{ type: "run_interrupt_result", message: "Stopped" }, "Stopped"],
      [{ type: "error" }, "error"],
      [{ type: "handoff", summary: "Handed off" }, "Handed off"],
      [{ type: "fork" }, "fork"],
      [{ type: "thread_created" }, "thread created"],
      [{ type: "secret_request" }, "secret request"],
      [{ type: "subagent", title: "Review" }, "Review"],
      [{ type: "notification", message: "Notification" }, "Notification"],
    ] as const;
    const result = yield* readPresentation(
      cases.map(([fields], index) => presentationItem(`item-${index}`, fields)),
    );
    assert.deepStrictEqual(
      result.activities.map(({ id, kind, tone, summary, createdAt }) => ({
        id,
        kind,
        tone,
        summary,
        createdAt,
      })),
      cases.map(([fields, summary], index) => ({
        id: `item-${index}`,
        kind: fields.type,
        tone: "tool",
        summary,
        createdAt: "2026-01-02T00:00:00.000Z",
      })),
    );
  }),
);

it.effect("presents pending and resolved requests and gives failures error tone", () =>
  Effect.gen(function* () {
    const result = yield* readPresentation([
      presentationItem("approval-prompt", {
        type: "approval_request",
        status: "pending",
        requestId: "a",
        prompt: "Allow?",
        title: "Title",
      }),
      presentationItem("approval-title", {
        type: "approval_request",
        status: "waiting",
        requestId: "b",
        title: "Title",
      }),
      presentationItem("approval-fallback", { type: "approval_request", requestId: "c" }),
      presentationItem("approval-empty", {
        type: "approval_request",
        requestId: "d",
        prompt: "",
        title: "Title",
      }),
      presentationItem("input-pending", {
        type: "user_input_request",
        status: "waiting",
        requestId: "e",
        questions: [{ question: "First?" }, { question: "Second?" }],
      }),
      presentationItem("input-resolved", {
        type: "user_input_request",
        requestId: "f",
        questions: [],
      }),
      presentationItem("approval-failed", {
        type: "approval_request",
        status: "failed",
        requestId: "g",
      }),
      presentationItem("tool-pending", { status: "pending", text: "Working" }),
      presentationItem("tool-failed", {
        status: "failed",
        text: "Failed",
        startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      }),
    ]);
    assert.deepStrictEqual(
      result.activities.map(({ kind, tone, summary }) => [kind, tone, summary]),
      [
        ["approval.requested", "approval", "Allow?"],
        ["approval.requested", "approval", "Title"],
        ["approval.resolved", "tool", "Approval requested"],
        ["approval.resolved", "tool", ""],
        ["user-input.requested", "approval", "First?\nSecond?"],
        ["user-input.resolved", "tool", ""],
        ["approval.resolved", "error", "Approval requested"],
        ["reasoning", "tool", "Working"],
        ["reasoning", "error", "Failed"],
      ],
    );
    assert.strictEqual(result.activities.at(-1)?.createdAt, "2026-01-01T00:00:00.000Z");
  }),
);

it.effect("keeps the newest run window and pins pending requests while clipping output", () =>
  Effect.gen(function* () {
    const result = yield* readPresentation(
      [
        presentationItem("old-run", { runId: "old", text: "Excluded" }),
        presentationItem("message-item", {
          type: "assistant_message",
          runId: "new",
          text: "Not activity",
        }),
        presentationItem("user-item", { type: "user_message", runId: "new", text: "Not activity" }),
        presentationItem("pending", {
          type: "approval_request",
          requestId: "pending",
          status: "waiting",
          prompt: "Allow?",
        }),
        ...Array.from({ length: THREAD_ACTIVITY_MAX_RESULTS }, (_, index) =>
          presentationItem(`recent-${index}`, { runId: "new", text: `Tool ${index}` }),
        ),
      ],
      [
        { id: "old", ordinal: 1 },
        { id: "new", ordinal: 2 },
      ],
      [
        {
          id: "message",
          role: "assistant",
          text: "x".repeat(THREAD_TRANSCRIPT_MAX_CHARS + 10),
          runId: "new",
          streaming: false,
          createdAt: presentationTime,
          updatedAt: presentationTime,
        },
        {
          id: "excluded",
          role: "user",
          text: "Old message",
          runId: "old",
          streaming: false,
          createdAt: presentationTime,
          updatedAt: presentationTime,
        },
      ],
      1,
    );
    assert.deepStrictEqual(result.latestRun, { id: "new", ordinal: 2, executedModel: null });
    assert.strictEqual(result.messages.length, 1);
    assert.strictEqual(result.activities.length, THREAD_ACTIVITY_MAX_RESULTS);
    assert.strictEqual(result.activities[0]?.id, "pending");
    assert.strictEqual(result.activities[1]?.id, "recent-1");
    assert.strictEqual(result.activities.at(-1)?.id, `recent-${THREAD_ACTIVITY_MAX_RESULTS - 1}`);
    assert.strictEqual(result.activities[0]?.summary, "Allow?");
    assert.isTrue(result.activitiesTruncated);
    assert.isTrue(result.textTruncated);
    const activityChars = result.activities.reduce((total, item) => total + item.summary.length, 0);
    assert.strictEqual(
      result.messages[0]?.text.length,
      THREAD_TRANSCRIPT_MAX_CHARS - activityChars,
    );
    assert.strictEqual(result.originalActivityCount, THREAD_ACTIVITY_MAX_RESULTS + 1);
  }),
);
