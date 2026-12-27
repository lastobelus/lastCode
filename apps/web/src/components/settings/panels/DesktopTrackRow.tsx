import { T, useGT, useMessages, plural, part } from "gt-react";
import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { managedUpdatesMessage } from "@t3tools/client-runtime/contract-labels";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsRow } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { useUpdateEverythingRun } from "../../sidebar/updateEverythingRun";
import { channelSwitchLabel } from "../../sidebar/updateEverything.logic";

type DesktopTrackRowProps = {
  selectedUpdateChannel: DesktopUpdateChannel;
  nightlyDeniedBy: string | undefined;
  updatesDenial: string | undefined;
  unswitchedMachines: number;
  switchChannel: DesktopUpdateChannel | null;
  setSwitchChannel: (channel: DesktopUpdateChannel) => void;
};

export function DesktopTrackRow({
  selectedUpdateChannel,
  nightlyDeniedBy,
  updatesDenial,
  unswitchedMachines,
  switchChannel,
  setSwitchChannel,
}: DesktopTrackRowProps) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  // A second run would replace the first run's progress and local download.
  const updateRun = useUpdateEverythingRun();
  return (
    <SettingsRow
      {...setting("update-track")}
      description={
        nightlyDeniedBy !== undefined ? (
          selectedUpdateChannel === "nightly" ? (
            gt`${{ policy: managedUpdatesMessage(nightlyDeniedBy, messages) }} Nightly builds are not available; switch to Stable to keep getting updates.`
          ) : (
            gt`${{ policy: managedUpdatesMessage(nightlyDeniedBy, messages) }} Nightly builds are not available.`
          )
        ) : unswitchedMachines > 0 ? (
          <>
            {gt`${plural(
              { count: unswitchedMachines },
              {
                one: part`${{ count: unswitchedMachines }} machine still runs ${{
                  track: channelSwitchLabel(
                    selectedUpdateChannel === "nightly" ? "latest" : "nightly",
                    messages,
                  ),
                }}.`,
                other: part`${{ count: unswitchedMachines }} machines still run ${{
                  track: channelSwitchLabel(
                    selectedUpdateChannel === "nightly" ? "latest" : "nightly",
                    messages,
                  ),
                }}.`,
              },
            )}`}{" "}
            {/* The dialog moves what it can and says why it skips the rest. */}
            <Button
              size="xs"
              variant="link"
              disabled={updateRun !== null}
              onClick={() => setSwitchChannel(selectedUpdateChannel)}
            >
              <T>Review</T>
            </Button>
          </>
        ) : (
          gt`Switches this app and every connected machine whose database the target release supports.`
        )
      }
      managed={updatesDenial}
      control={
        <Select
          value={selectedUpdateChannel}
          onValueChange={(value) => {
            if (value !== selectedUpdateChannel) {
              setSwitchChannel(value as DesktopUpdateChannel);
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-40"
            aria-label={gt`Update track`}
            disabled={switchChannel !== null || updateRun !== null}
          >
            <SelectValue>{channelSwitchLabel(selectedUpdateChannel, messages)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="latest">
              <T>Stable</T>
            </SelectItem>
            <SelectItem
              hideIndicator
              value="nightly"
              disabled={nightlyDeniedBy !== undefined && selectedUpdateChannel !== "nightly"}
            >
              <T>Nightly</T>
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}
