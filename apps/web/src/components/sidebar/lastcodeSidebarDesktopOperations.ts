import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { ensureLocalApi } from "../../localApi";
import {
  getDesktopUpdateActionError,
  getDesktopUpdateInstallConfirmationMessage,
  shouldToastDesktopUpdateActionResult,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateInstallRefusal,
} from "../desktopUpdate.logic";
import { showDesktopUpdateDownloadedToast } from "../desktopUpdate.toast";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { getMessages, msg } from "gt-react";
type UpdateBridge = Pick<DesktopBridge, "downloadUpdate" | "installUpdate" | "openExternal">;
export function downloadLastCodeSidebarUpdate(
  bridge: UpdateBridge,
  setDesktopUpdateActionPending: (pending: boolean) => void,
) {
  void bridge
    .downloadUpdate()
    .then(async (result) => {
      const m = await getMessages();
      if (result.completed) {
        showDesktopUpdateDownloadedToast(bridge, result.state, m);
      }
      if (!shouldToastDesktopUpdateActionResult(result)) return;
      const actionError = getDesktopUpdateActionError(result, undefined, m);
      if (!actionError) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not download update")),
          description: actionError,
        }),
      );
    })
    .catch(async (error) => {
      const m = await getMessages();
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not start update download")),
          description:
            error instanceof Error ? error.message : m(msg("An unexpected error occurred.")),
        }),
      );
    })
    .finally(() => setDesktopUpdateActionPending(false));
}
export async function installLastCodeSidebarUpdate(
  bridge: UpdateBridge,
  desktopUpdateState: DesktopUpdateState,
  setDesktopUpdateActionPending: (pending: boolean) => void,
) {
  const confirmedVersion = getDesktopUpdateDownloadedVersion(desktopUpdateState);
  if (confirmedVersion === null) {
    setDesktopUpdateActionPending(false);
    return;
  }
  const m = await getMessages();
  let confirmed = false;
  try {
    confirmed = await ensureLocalApi().dialogs.confirm(
      getDesktopUpdateInstallConfirmationMessage(desktopUpdateState, m),
    );
  } catch (error) {
    setDesktopUpdateActionPending(false);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not confirm update")),
        description: error instanceof Error ? error.message : m(msg("Update confirmation failed.")),
      }),
    );
    return;
  }
  if (!confirmed) {
    setDesktopUpdateActionPending(false);
    return;
  }
  void bridge
    .installUpdate(confirmedVersion)
    .then(async (result) => {
      const m = await getMessages();
      const refusal = getDesktopUpdateInstallRefusal(result, confirmedVersion, m);
      const actionError =
        refusal ??
        (shouldToastDesktopUpdateActionResult(result)
          ? getDesktopUpdateActionError(result, undefined, m)
          : null);
      if (!actionError) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: refusal ? m(msg("Update not installed")) : m(msg("Could not install update")),
          description: actionError,
        }),
      );
    })
    .catch(async (error) => {
      const m = await getMessages();
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not install update")),
          description:
            error instanceof Error ? error.message : m(msg("An unexpected error occurred.")),
        }),
      );
    })
    .finally(() => setDesktopUpdateActionPending(false));
}
