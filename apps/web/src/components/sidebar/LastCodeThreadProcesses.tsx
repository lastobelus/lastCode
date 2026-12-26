import { getMessages, msg, useGT } from "gt-react";
import { Globe2Icon, TerminalIcon } from "lucide-react";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { previewEnvironment } from "../../state/preview";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { synchronizeTerminalPulse } from "../ThreadStatusIndicators";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { LastCodeThreadProcessSnapshot } from "./useLastCodeThreadProcesses";

export function LastCodeThreadProcesses({
  threadRef,
  processes,
  cleanupBlocked,
  navigateToThread,
}: {
  threadRef: ScopedThreadRef;
  processes: LastCodeThreadProcessSnapshot;
  cleanupBlocked: boolean;
  navigateToThread: (ref: ScopedThreadRef) => Promise<void>;
}) {
  const gt = useGT();
  const { discoveredPorts, terminalStatus } = processes;
  const address = `localhost:${discoveredPorts[0]?.port ?? ""}`;
  const canOperatePreview = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const handleOpenDiscoveredPort = (event: React.MouseEvent<HTMLButtonElement>) => {
    const port = discoveredPorts[0];
    if (!port || !readEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope)) return;
    event.preventDefault();
    event.stopPropagation();
    navigateToThread(threadRef);
    void openThreadDiscoveredPort({ threadRef, port, openPreview });
  };
  return (
    <>
      {canOperatePreview && !cleanupBlocked && discoveredPorts.length > 0 ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={gt`Open ${{ address }}`}
                className="inline-flex cursor-pointer items-center justify-center text-success-foreground outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={handleOpenDiscoveredPort}
              />
            }
          >
            <Globe2Icon className="size-3" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {discoveredPorts.length > 1
              ? gt`Open ${{ address }} (+${{ count: discoveredPorts.length - 1 }})`
              : gt`Open ${{ address }}`}
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {terminalStatus ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                role="img"
                aria-label={terminalStatus.label}
                className={`inline-flex items-center justify-center ${terminalStatus.colorClass}`}
              />
            }
          >
            <TerminalIcon
              className={`size-3 ${terminalStatus.pulse ? "motion-safe:animate-status-pulse" : ""}`}
              onAnimationStart={synchronizeTerminalPulse}
            />
          </TooltipTrigger>
          <TooltipPopup side="top">{terminalStatus.label}</TooltipPopup>
        </Tooltip>
      ) : null}
    </>
  );
}

/** Preview opening reports command failure after the row has navigated to its owning thread. */
async function openThreadDiscoveredPort(input: Parameters<typeof openDiscoveredPort>[0]) {
  const result = await openDiscoveredPort(input);
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Unable to open preview")),
      description:
        error instanceof Error ? error.message : m(msg("The preview could not be opened.")),
    }),
  );
}
