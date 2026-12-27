import {
  createFilesystemEnvironmentAtoms,
  resolveFilesystemReadAccess,
} from "@t3tools/client-runtime/state/filesystem";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { connectionAtomRuntime } from "../connection/runtime";
import { useMessages } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { useEnvironmentConnection } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";
import { AuthOrchestrationReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";

export const filesystemEnvironment = createFilesystemEnvironmentAtoms(connectionAtomRuntime);

export function useFilesystemReadAccess(
  environmentId: EnvironmentId | null,
  providedResolve?: MessageResolver,
) {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const session = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
    resolve,
  );
  const environment = useEnvironmentConnection(environmentId);
  return {
    ...resolveFilesystemReadAccess(
      {
        isCatalogReady: environment.isReady,
        connection: environment.connection,
        session: session.data,
        sessionError: session.error,
      },
      resolve,
    ),
    canReadThreadFiles:
      session.error === null &&
      session.data !== null &&
      sessionGrantsScope(session.data, AuthOrchestrationReadScope),
  };
}
