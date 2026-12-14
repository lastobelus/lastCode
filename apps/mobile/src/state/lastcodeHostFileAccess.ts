import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { useEnvironmentPresentation } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";

export function useHostFileAccess(environmentId: EnvironmentId | null) {
  const fileAccessSession = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const messages = useMessages();
  const fileEnvironment = useEnvironmentPresentation(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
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
