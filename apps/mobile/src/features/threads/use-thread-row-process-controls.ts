import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useCallback } from "react";
import { useAtomValue } from "@effect/atom-react";
import { terminalEnvironment } from "../../state/terminal";
import { previewEnvironment } from "../../state/preview";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { environmentServerConfigsAtom } from "../../state/server";

export function useThreadRowProcessControls(environmentId: EnvironmentId, threadId: ThreadId) {
  const hasRunningSubprocess = useAtomValue(
    terminalEnvironment.metadata({ environmentId, input: null }),
    useCallback(
      (result) =>
        Option.exists(AsyncResult.value(result), (terminals) =>
          terminals.some(
            (terminal) => terminal.threadId === threadId && terminal.hasRunningSubprocess,
          ),
        ),
      [threadId],
    ),
  );
  const hasPreviewLease = useAtomValue(
    previewEnvironment.hostingLeases({ environmentId, input: {} }),
    useCallback(
      (result) =>
        Option.exists(AsyncResult.value(result), (leases) =>
          leases.some((lease) => lease.threadId === threadId),
        ),
      [threadId],
    ),
  );
  const supportsProcessControls = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      configs.get(environmentId)?.environment.capabilities.previewHostingProcessControl === true,
  );
  const archiveFamiliesSupported = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      configs.get(environmentId)?.environment.capabilities.threadArchiveFamiliesV2 === true,
  );
  const hasManagedProcesses = supportsProcessControls && (hasRunningSubprocess || hasPreviewLease);

  return { archiveFamiliesSupported, hasManagedProcesses };
}
