import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m as resolveMessage } from "~/i18n/messages";
import { msg, useGT } from "gt-react";
import { useState } from "react";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import {
  getDesktopUpdateActionError,
  getDesktopUpdateInstallConfirmationMessage,
  getDesktopUpdateInstallRefusal,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
} from "../../desktopUpdate.logic";
import { ensureLocalApi } from "../../../localApi";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useCheckProviderUpdates } from "../../ProviderUpdatesAction";
import { downloadLocalUpdate } from "../../sidebar/SidebarUpdatePill";

type Translate = ReturnType<typeof useGT>;

function reportUpdateError(title: string, description: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

function updateFailureMessage(error: unknown, fallback: string) {
  return error instanceof Error
    ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
    : fallback;
}

async function confirmInstall(state: DesktopUpdateState | null) {
  try {
    return await ensureLocalApi().dialogs.confirm(
      getDesktopUpdateInstallConfirmationMessage(
        state ?? { availableVersion: null, downloadedVersion: null },
      ),
      { initialFocus: "confirm" },
    );
  } catch (error) {
    reportUpdateError(
      resolveMessage(msg("Could not confirm update")),
      updateFailureMessage(error, resolveMessage(msg("Update confirmation failed."))),
    );
    return false;
  }
}

async function installConfirmedUpdate(bridge: DesktopBridge, version: string | undefined) {
  try {
    const result = await installDesktopUpdate(bridge, version);
    const refusal = getDesktopUpdateInstallRefusal(result, version);
    const description = refusal ?? getDesktopUpdateActionError(result);
    if (description) {
      reportUpdateError(
        resolveMessage(refusal ? msg("Update not installed") : msg("Could not install update")),
        description,
      );
    }
  } catch (error) {
    reportUpdateError(
      resolveMessage(msg("Could not install update")),
      updateFailureMessage(error, resolveMessage(msg("Install failed."))),
    );
  }
}

async function checkForUpdates(
  bridge: DesktopBridge,
  checkProviderUpdates: ReturnType<typeof useCheckProviderUpdates>,
  updatesDenial: string | undefined,
  gt: Translate,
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
      updateFailureMessage(error, gt`Update check failed.`),
    );
  }
}

export function useVersionUpdateAction(
  updateState: DesktopUpdateState | null,
  updatesDenial: string | undefined,
) {
  const gt = useGT();
  const [isUpdateActionPending, setIsUpdateActionPending] = useState(false);
  const checkProviderUpdates = useCheckProviderUpdates();
  const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";
  const actions = {
    none: (bridge: DesktopBridge) =>
      checkForUpdates(bridge, checkProviderUpdates, updatesDenial, gt),
    download: (bridge: DesktopBridge) =>
      downloadLocalUpdate(bridge, {
        notifyDownloaded: false,
        isLocalBuild: updateState?.source === "lastcode-local",
      }),
    async install(bridge: DesktopBridge) {
      if (isUpdateActionPending) return;
      setIsUpdateActionPending(true);
      if (await confirmInstall(updateState)) {
        await installConfirmedUpdate(bridge, updateState?.downloadedVersion ?? undefined);
      }
      setIsUpdateActionPending(false);
    },
  };
  function handleButtonClick() {
    const bridge = window.desktopBridge;
    if (bridge) void actions[action](bridge);
  }
  return { action, handleButtonClick, isUpdateActionPending };
}
