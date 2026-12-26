import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentPauseStatus } from "@t3tools/contracts/environmentPause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { useEnvironment } from "./environments";
import { environmentPause, environmentPauseConnectionsAtom } from "./environmentPause";

const EMPTY_PAUSE_STATUS = Atom.make(AsyncResult.initial<EnvironmentPauseStatus>());

export function useEnvironmentPauseObservation(environmentId: EnvironmentId) {
  const environment = useEnvironment(environmentId);
  const connections = useAtomValue(environmentPauseConnectionsAtom);
  const connection = connections.find((candidate) => candidate.environmentId === environmentId);
  const supported = environment?.serverConfig?.environment.capabilities.environmentPause === true;
  const query = supported
    ? environmentPause.monitorStatus({ environmentId, input: {} })
    : EMPTY_PAUSE_STATUS;
  const result = useAtomValue(query);
  const status = Option.getOrNull(AsyncResult.value(result));
  const connected = connection?.connected === true && environment?.serverConfig != null;
  const known = !supported
    ? environment?.serverConfig != null
    : AsyncResult.isSuccess(result) &&
      connection !== undefined &&
      result.timestamp >= connection.since &&
      status?.observation === "known";
  return {
    environment,
    known: connected && known,
    phase: status?.session?.phase ?? null,
    showUnknown:
      !(connected && known) &&
      (environment?.serverConfig == null || supported || status?.session != null),
  };
}
