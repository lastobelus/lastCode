import { useGT, useMessages } from "gt-react";
import type { DesktopUpdateState } from "@t3tools/contracts";
import { AboutVersionTitle } from "../AboutVersionTitle";
import {
  canCheckForUpdate,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  isDesktopUpdateButtonDisabled,
} from "../../desktopUpdate.logic";
import { Button } from "../../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { SettingsRow } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { useVersionUpdateAction } from "./useVersionUpdateAction";

type VersionRowProps = {
  updateState: DesktopUpdateState | null;
  updatesDenial: string | undefined;
  appOffTrack: boolean;
};

export function VersionRow({ updateState, updatesDenial, appOffTrack }: VersionRowProps) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const { action, handleButtonClick, isUpdateActionPending } = useVersionUpdateAction(
    updateState,
    updatesDenial,
  );
  const disabledReason = getDesktopUpdateDisabledReason(updateState, updatesDenial, messages);
  const buttonTooltip =
    action === "none" && disabledReason !== null
      ? null
      : updateState
        ? getDesktopUpdateButtonTooltip(updateState, messages)
        : null;
  const buttonDisabled =
    action === "none"
      ? !canCheckForUpdate(updateState)
      : isDesktopUpdateButtonDisabled(updateState);

  const actionLabel: Record<string, string> = { download: gt`Download`, install: gt`Install` };
  const statusLabel: Record<string, string> = {
    checking: gt`Checking…`,
    downloading: gt`Downloading…`,
    // Off its track, "up to date" only means no switch is pending; Review moves it.
    ...(appOffTrack ? {} : { "up-to-date": gt`Up to Date` }),
  };
  const buttonLabel =
    actionLabel[action] ?? statusLabel[updateState?.status ?? ""] ?? gt`Check for Updates`;
  const description =
    action === "download" || action === "install"
      ? gt`Update available.`
      : (disabledReason ?? gt`Current version of the application.`);
  return (
    <SettingsRow
      id={setting("app-version").id}
      title={<AboutVersionTitle />}
      description={description}
      managed={updatesDenial}
      control={
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="sm"
                variant="outline"
                disabled={buttonDisabled || isUpdateActionPending}
                onClick={handleButtonClick}
              >
                {buttonLabel}
              </Button>
            }
          />
          {buttonTooltip ? <TooltipPopup>{buttonTooltip}</TooltipPopup> : null}
        </Tooltip>
      }
    />
  );
}
