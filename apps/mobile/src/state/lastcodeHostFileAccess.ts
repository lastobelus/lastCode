import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { AuthOrchestrationReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";

import { useEnvironmentConnection } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";

export function useHostFileAccess(environmentId: EnvironmentId | null) {
  const fileAccessSession = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const messages = useMessages();
  const fileEnvironment = useEnvironmentConnection(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  return {
    ...fileAccess,
    canReadLinkedFiles:
      fileAccessSession.error === null &&
      fileAccessSession.data !== null &&
      sessionGrantsScope(fileAccessSession.data, AuthOrchestrationReadScope),
  };
}
