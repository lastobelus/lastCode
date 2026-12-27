import { assert, it } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  layerTest,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

const makeSharedWorktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ingestor-worktree-" });
  const repo = `${directory}/repo`;
  const worktreePath = `${directory}/shared`;
  yield* fs.makeDirectory(repo);
  const command = (cwd: string, args: string[]) =>
    git.execute({ operation: "ingestor-test", cwd, args });
  yield* command(repo, ["init", "-b", "main"]);
  yield* command(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  yield* command(repo, ["worktree", "add", "-b", "t3/abcd1234", worktreePath]);
  return { repo, worktreePath, command };
});

const branchScenarios = [
  { parentMoved: false, failure: null, temporaryBranch: "t3/abcd1234" },
  { parentMoved: true, failure: null, temporaryBranch: "t3/abcd1234" },
  { parentMoved: false, failure: "write", temporaryBranch: "t3/abcd1234" },
  { parentMoved: false, failure: "git", temporaryBranch: "t3/abcd1234" },
  { parentMoved: false, failure: null, temporaryBranch: "my-prefix/abcd1234" },
];

const recheckBranchAfterRename = ({
  parentMoved,
  failure,
  temporaryBranch,
}: (typeof branchScenarios)[number]) =>
  Effect.gen(function* () {
    const { worktreePath, command } = yield* makeSharedWorktree;
    if (temporaryBranch !== "t3/abcd1234")
      yield* command(worktreePath, ["branch", "-m", temporaryBranch]);
    const git = yield* GitVcsDriver.GitVcsDriver;
    const {
      eventSink,
      projectionStore: projections,
      idAllocator: ids,
      threadEvent: rootEvent,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
    const parent = {
      ...rootEvent.payload,
      branch: temporaryBranch,
      worktreePath,
    };
    yield* eventSink.write({ events: [{ ...rootEvent, payload: parent }] });
    const childId = ids.derive.threadFromProviderThread({
      driver: CODEX_DRIVER,
      nativeThreadId: `child-created-during-rename:${parentMoved}:${failure}:${temporaryBranch}`,
    });
    const beforeCommit = yield* Deferred.make<
      void,
      ProviderEventIngestor.ProviderEventIngestorV2Error
    >();
    const allowCommit = yield* Deferred.make<void>();
    let correctionWrites = 0;
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      write: (input) => {
        if (
          input.events.some(
            (event) => event.type === "thread.metadata-updated" && event.threadId === childId,
          )
        ) {
          correctionWrites++;
          if (failure === "write" && correctionWrites === 1)
            return Effect.fail(new EventSink.EventSinkWriteError({ eventCount: 1 }));
        }
        return input.events.some(
          (event) => event.type === "thread.created" && event.threadId === childId,
        )
          ? Deferred.succeed(beforeCommit, undefined).pipe(
              Effect.andThen(Deferred.await(allowCommit)),
              Effect.andThen(eventSink.write(input)),
            )
          : eventSink.write(input);
      },
    });
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
      Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        resolveBranchName: (cwd, refName) =>
          failure === "git"
            ? Effect.fail(
                new GitCommandError({
                  operation: "ingestor-test",
                  cwd,
                  command: "rev-parse",
                  detail: "Read failed",
                }),
              )
            : git.resolveBranchName(cwd, refName),
      }),
    );
    const providerSessionId = yield* ids.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId: parent.id,
    });
    const creationInput = {
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: parent.id,
      event: {
        type: "app_thread.created",
        driver: CODEX_DRIVER,
        appThread: {
          ...parent,
          id: childId,
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        },
      },
    } satisfies ProviderEventIngestor.ProviderEventIngestInput;
    const creation = yield* ingestor.ingestNormalized(creationInput).pipe(
      Effect.tapCause((cause) => Deferred.failCause(beforeCommit, cause)),
      Effect.forkScoped,
    );
    yield* Deferred.await(beforeCommit);
    yield* command(worktreePath, ["branch", "-m", "generated-branch"]);
    yield* eventSink.write({
      events: [
        {
          ...rootEvent,
          id: yield* ids.allocate.event({ threadId: parent.id }),
          type: "thread.metadata-updated",
          payload: {
            ...parent,
            branch: parentMoved ? "user/checkout" : "generated-branch",
            worktreePath: parentMoved ? `${worktreePath}-moved` : worktreePath,
          },
        },
      ],
    });
    const snapshot = yield* projections.getShellSnapshot();
    assert.isFalse(
      [...snapshot.threads, ...snapshot.archivedThreads].some(
        (thread) => thread.worktreePath === parent.worktreePath && thread.branch === parent.branch,
      ),
    );
    yield* Deferred.succeed(allowCommit, undefined);
    const stored = yield* Fiber.join(creation);
    assert.equal(stored[0]?.event.type, "thread.created");
    const child = yield* projections.getThread(childId);
    assert.equal(child.branch, failure === null ? "generated-branch" : parent.branch);
    assert.equal(child.worktreePath, parent.worktreePath);
    assert.equal(correctionWrites, failure === "git" ? 0 : 1);
    assert.deepEqual(yield* ingestor.ingestNormalized(creationInput), []);
  });

const keepUnchangedBranch = (scenario: string) =>
  Effect.gen(function* () {
    const { worktreePath, command } = yield* makeSharedWorktree;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const branch = scenario === "explicit" ? "child-feature" : "t3/abcd1234";
    if (scenario === "explicit") yield* command(worktreePath, ["branch", "-m", branch]);
    if (scenario === "detached") yield* command(worktreePath, ["checkout", "--detach"]);
    const {
      eventSink: sink,
      projectionStore: projections,
      idAllocator: ids,
      threadEvent: root,
      allocateSession,
    } = yield* makeIngestorFixture;
    if (root.type !== "thread.created") throw new Error("Expected thread fixture");
    yield* sink.write({
      events: [{ ...root, payload: { ...root.payload, branch: "parent-feature", worktreePath } }],
    });
    const childId = ids.derive.threadFromProviderThread({
      driver: CODEX_DRIVER,
      nativeThreadId: `no-correction:${scenario}`,
    });
    let gitReads = 0;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
      Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        resolveBranchName: (cwd, refName) => {
          gitReads++;
          return git.resolveBranchName(cwd, refName);
        },
      }),
    );
    const stored = yield* ingestor.ingestNormalized({
      providerSessionId: yield* allocateSession,
      providerInstanceId: modelSelection.instanceId,
      threadId: root.threadId,
      event: {
        type: "app_thread.created",
        driver: CODEX_DRIVER,
        appThread: {
          ...root.payload,
          id: childId,
          branch,
          worktreePath,
          lineage: {
            parentThreadId: root.threadId,
            rootThreadId: root.threadId,
            relationshipToParent: "subagent",
          },
        },
      },
    });
    assert.equal((yield* projections.getThread(childId)).branch, branch);
    assert.equal(stored.length, 1);
    assert.equal(gitReads, 1);
  });

it.layer(layerTest)("ProviderEventIngestorV2", (it) => {
  it.effect.each(branchScenarios)(
    "rechecks a pending native child's branch after the rename scan: %j",
    recheckBranchAfterRename,
  );
  // regression: #20079 the renamed-branch correction must not rewrite a child that needs none
  it.effect.each(["explicit", "detached"])(
    "preserves a native child's branch when the checkout needs no correction: %s",
    keepUnchangedBranch,
  );
});
