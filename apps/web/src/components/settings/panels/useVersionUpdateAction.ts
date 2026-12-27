import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type M, useGT, useMessages } from "gt-react";
import { useState } from "react";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { resolveDesktopUpdateButtonAction } from "../../desktopUpdate.logic";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useCheckProviderUpdates } from "../../ProviderUpdatesAction";
import { confirmAndInstallLocalUpdate, downloadLocalUpdate } from "../../sidebar/SidebarUpdatePill";

type Translate = ReturnType<typeof useGT>;

function reportUpdateError(title: string, description: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

function updateFailureMessage(error: unknown, fallback: string, resolveMessage: M) {
  return error instanceof Error
    ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
    : fallback;
}

async function checkForUpdates(
  bridge: DesktopBridge,
  checkProviderUpdates: ReturnType<typeof useCheckProviderUpdates>,
  updatesDenial: string | undefined,
  gt: Translate,
  resolveMessage: M,
) {
  if (typeof bridge.checkForUpdate !== "function") return;
  void checkProviderUpdates();
  try {
    const result = await bridge.checkForUpdate();
    if (!result.checked || result.error) {
      reportUpdateError(
        gt`Could not check for updates`,
        updatesDenial ??
          result.error ??
          result.state.message ??
          gt`Automatic updates are not available in this build.`,
      );
    }
  } catch (error) {
    reportUpdateError(
      gt`Could not check for updates`,
      updateFailureMessage(error, gt`Update check failed.`, resolveMessage),
    );
  }
}

export function useVersionUpdateAction(
  updateState: DesktopUpdateState | null,
  updatesDenial: string | undefined,
) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [isUpdateActionPending, setIsUpdateActionPending] = useState(false);
  const checkProviderUpdates = useCheckProviderUpdates();
  const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";
  const actions = {
    none: (bridge: DesktopBridge) =>
      checkForUpdates(bridge, checkProviderUpdates, updatesDenial, gt, resolveMessage),
    download: (bridge: DesktopBridge) =>
      downloadLocalUpdate(bridge, {
        notifyDownloaded: false,
        isLocalBuild: updateState?.source === "lastcode-local",
      }),
    install(bridge: DesktopBridge) {
      if (isUpdateActionPending || updateState === null) return;
      setIsUpdateActionPending(true);
      return confirmAndInstallLocalUpdate(bridge, updateState).finally(() =>
        setIsUpdateActionPending(false),
      );
    },
  };
  function handleButtonClick() {
    const bridge = window.desktopBridge;
    if (bridge) void actions[action](bridge);
  }
  return { action, handleButtonClick, isUpdateActionPending };
}
