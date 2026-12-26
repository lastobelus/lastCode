import * as NodeZlib from "node:zlib";
import type { AgentSessionImportSource } from "@t3tools/contracts/agentSessions";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ContractServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";

interface ScannerTestInput {
  readonly claudeHomePath: string;
  readonly codexHomePath: string;
  readonly piAgentDir?: string;
  readonly importedWorkspaceRoots?: ReadonlyArray<string>;
  readonly configBaseDir?: string;
  readonly providerInstances?: ContractServerSettings["providerInstances"];
  readonly importedTranscripts?: {
    readonly cwd: string;
    readonly sources: ReadonlyArray<AgentSessionImportSource>;
  };
  readonly processRunner?: Layer.Layer<ProcessRunner.ProcessRunner>;
}

export const recordImportedTranscripts = Effect.fn(
  "AgentSessionScanner.test.recordImportedTranscripts",
)(function* (cwd: string, sources: ReadonlyArray<AgentSessionImportSource>) {
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  for (const source of sources) {
    const threadId = ThreadId.make(
      `import:${source.providerInstanceId}:${source.providerSessionId}`,
    );
    yield* runtimes.upsert({
      threadId,
      providerName: source.provider,
      providerInstanceId: source.providerInstanceId,
      adapterKey: source.provider,
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
      resumeCursor: null,
      runtimePayload: { cwd },
    });
    yield* runtimes.recordImportedTranscript({ threadId, source });
  }
});

const layerSeededStores = (input: ScannerTestInput) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerRuntimeRepository = ProviderSessionRuntime.layer.pipe(Layer.provide(layerDatabase));
  const layerStores = Layer.mergeAll(layerProjectStore, layerRuntimeRepository);
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const timestamp = "2026-01-01T00:00:00.000Z";
      for (const [index, workspaceRoot] of (input.importedWorkspaceRoots ?? []).entries()) {
        const projectId = ProjectId.make(`project-${index + 1}`);
        yield* projectStore.apply({
          type: "project.created",
          eventId: EventId.make(`seed:project:${index + 1}`),
          sequence: index + 1,
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: timestamp,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "Imported",
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        });
      }
      if (input.importedTranscripts !== undefined) {
        yield* recordImportedTranscripts(
          input.importedTranscripts.cwd,
          input.importedTranscripts.sources,
        );
      }
    }),
  ).pipe(Layer.provide(layerStores));
  return Layer.mergeAll(layerStores, layerSeed);
};

export const layerScannerTest = (input: ScannerTestInput) =>
  (input.processRunner === undefined
    ? AgentSessionScanner.layer
    : Layer.effect(AgentSessionScanner.AgentSessionScanner, AgentSessionScanner.make).pipe(
        Layer.provide(input.processRunner),
      )
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath: input.claudeHomePath },
            },
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: input.codexHomePath },
            },
            // Keeps the default Pi instance off the developer's real ~/.pi.
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                {
                  name: "PI_CODING_AGENT_DIR",
                  value: input.piAgentDir ?? `${input.claudeHomePath}/pi-agent`,
                  sensitive: false,
                },
                { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
              ],
              config: {},
            },
            ...input.providerInstances,
          },
        }),
        ServerConfig.layerTest(
          input.claudeHomePath,
          input.configBaseDir ?? { prefix: "t3code-scanner-config-" },
        ),
        layerSeededStores(input),
      ),
    ),
  );

export const runScan = (input: ScannerTestInput) =>
  AgentSessionScanner.AgentSessionScanner.pipe(
    Effect.flatMap((scanner) => scanner.scan),
    Effect.provide(layerScannerTest(input)),
  );

export const runRecentThreadOutcomes = (
  input: ScannerTestInput & { readonly workspaceRoot: string },
) =>
  AgentSessionScanner.AgentSessionScanner.pipe(
    Effect.flatMap((scanner) => Stream.runCollect(scanner.recentThreads(input.workspaceRoot))),
    Effect.map((outcomes) => Array.from(outcomes)),
    Effect.provide(layerScannerTest(input)),
  );

export const runRecentThreads = (input: ScannerTestInput & { readonly workspaceRoot: string }) =>
  runRecentThreadOutcomes(input).pipe(
    Effect.map((outcomes) =>
      outcomes.flatMap((outcome) => (outcome._tag === "Importable" ? [outcome.thread] : [])),
    ),
  );

export const makeTempDir = Effect.fn("AgentSessionScanner.test.makeTempDir")(function* (
  prefix: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

export const makeSessionHomes = Effect.gen(function* () {
  const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
  const codexHomePath = yield* makeTempDir("t3code-codex-home-");
  return { claudeHomePath, codexHomePath };
});

export const writeTranscript = Effect.fn("AgentSessionScanner.test.writeTranscript")(
  function* (input: {
    readonly filePath: string;
    readonly contents: string;
    readonly mtimeMs: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(input.filePath), { recursive: true });
    yield* fileSystem.writeFileString(input.filePath, input.contents);
    const seconds = input.mtimeMs / 1000;
    yield* fileSystem.utimes(input.filePath, seconds, seconds);
  },
);

export const writeCompressedTranscript = Effect.fn(
  "AgentSessionScanner.test.writeCompressedTranscript",
)(function* (input: {
  readonly filePath: string;
  readonly contents: string;
  readonly mtimeMs: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(input.filePath), { recursive: true });
  yield* fileSystem.writeFile(input.filePath, NodeZlib.zstdCompressSync(input.contents));
  const seconds = input.mtimeMs / 1000;
  yield* fileSystem.utimes(input.filePath, seconds, seconds);
});

export const claudeSessionLine = (cwd: string) =>
  `${JSON.stringify({ type: "user", cwd, sessionId: "s1" })}\n${JSON.stringify({ type: "assistant" })}\n`;

export const codexRolloutLine = (cwd: string) =>
  `${JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "session_meta", payload: { id: "r1", cwd } })}\n`;

export const encodeTranscriptRecord = Schema.encodeUnknownSync(
  Schema.fromJsonString(Schema.Unknown),
);
