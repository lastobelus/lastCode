import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ActionResume from "../actionResume/ActionResume.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { type TerminalEvent } from "@t3tools/contracts";
import { ACTION_RUN_ID_ENV } from "@t3tools/shared/actionResumeProtocol";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Orchestrator from "./Orchestrator.ts";
import { type ActionSource } from "./DelegatedCompletionDelivery.actionSource.testkit.ts";
import { hasActionOwner } from "./DelegatedCompletionDelivery.actionScenarios.testkit.ts";
import { modelSelection, driver } from "./DelegatedCompletionDelivery.layers.testkit.ts";

export type ActionTerminal = Effect.Success<ReturnType<typeof makeActionTerminal>>;

export const makeActionTerminal = (fixture: ActionSource) =>
  Effect.gen(function* () {
    const { scenario, orchestrator, store, childThreadId, source } = fixture;
    const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
    const emitTerminal = (event: TerminalEvent) =>
      Effect.forEach([...listeners], (listener) => listener(event), { discard: true });
    const written = yield* Deferred.make<void>();
    const terminalClosed = yield* Deferred.make<void>();
    let commandWritten = false;
    let actionRunId = "";
    let reservationRunId = "";
    let reservationSourceRunId = source.id;
    const dependencies = Layer.mergeAll(
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: orchestrator.getThreadShell,
        getThreadRecords: orchestrator.getThreadRecords,
        ensureLegacyTranscript: () => Effect.void,
        dispatch: orchestrator.dispatch,
        streamDomainEvents: orchestrator.streamDomainEvents,
        withActionObligation: orchestrator.withActionObligation,
        reserveActionObligation: (input) =>
          orchestrator.reserveActionObligation({
            ...input,
            persistOwner: (owner) => {
              reservationRunId = input.actionRunId;
              reservationSourceRunId = input.source.runId;
              return input.persistOwner(owner).pipe(
                Effect.andThen(
                  scenario.ending === "reservation-failure"
                    ? Effect.fail(
                        new Orchestrator.OrchestratorProjectionError({
                          threadId: childThreadId,
                          cause: "Interrupted reservation after retaining its owner.",
                        }),
                      )
                    : Effect.void,
                ),
              );
            },
          }),
        disposeActionObligation: orchestrator.disposeActionObligation,
      }),
      Layer.mock(TerminalManager.TerminalManager)({
        subscribe: (listener) =>
          Effect.sync(() => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          }),
        open: (input) =>
          Effect.gen(function* () {
            actionRunId = input.env![ACTION_RUN_ID_ENV]!;
            const persisted = yield* orchestrator.getThreadProjection(childThreadId);
            if (hasActionOwner(scenario))
              assert.isTrue(
                persisted.runs
                  .find((run) => run.id === reservationSourceRunId)
                  ?.actionObligations?.some(
                    (row) => row.actionRunId === actionRunId && row.state === "waiting",
                  ),
              );
            if (hasActionOwner(scenario))
              assert.equal((yield* store.get(childThreadId, actionRunId))._tag, "Some");
            if (scenario.ending !== "stop-before-write")
              yield* emitTerminal({
                type: "output",
                threadId: childThreadId,
                terminalId: input.terminalId!,
                data: "\x1b[?2004h",
              });
            return {
              status: "running",
              shellFamily: "posix",
              pid: 100,
              history: "",
            } as TerminalManager.OpenTerminalSessionSnapshot;
          }).pipe(Effect.orDie),
        write: (input) =>
          Effect.gen(function* () {
            commandWritten = true;
            yield* emitTerminal({
              type: "output",
              threadId: childThreadId,
              terminalId: input.terminalId!,
              data: ActionResume.actionOutputMarker(actionRunId, "start"),
            }).pipe(Effect.andThen(Deferred.succeed(written, undefined)));
          }),
        hasForegroundSubprocess: () => Effect.succeed(true),
        history: () => Effect.succeed(""),
        close: () => Deferred.succeed(terminalClosed, undefined).pipe(Effect.asVoid),
      }),
      WorkspaceAcquisitionTestkit.layer,
      ProviderRegistryMock.layer([{ instanceId: modelSelection.instanceId, driver } as never]),
    );
    return {
      dependencies,
      emitTerminal,
      written,
      terminalClosed,
      get actionRunId() {
        return actionRunId;
      },
      get reservationRunId() {
        return reservationRunId;
      },
      get commandWritten() {
        return commandWritten;
      },
    };
  });
