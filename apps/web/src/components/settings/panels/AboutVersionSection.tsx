import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { HOSTED_APP_CHANNEL, HOSTED_APP_CHANNEL_LABEL } from "../../../branding";
import { CliCommandSettingsRow } from "../CliCommandSettingsRow";
import { buildHostedChannelSelectionUrl, type HostedAppChannel } from "../../../hostedPairing";
import { useDesktopUpdateState, useRunningAppVersion } from "../../../state/desktopUpdate";
import { usePrimaryManagedPolicy } from "../../../state/managedPolicy";
import { useEnvironments } from "../../../state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsRow } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { UpdateTrackSwitchDialog } from "../UpdateTrackSwitchDialog";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentSessionStatesAtom } from "~/state/session";
import { canUpdateServer } from "../../ServerUpdateAction";
import { awaitsTrackSwitch } from "../../sidebar/updateEverything.logic";
import { isHostedByThisApp } from "../../sidebar/useUpdateEverything";
import { VersionRow } from "./VersionRow";
import { DesktopTrackRow } from "./DesktopTrackRow";

export function AboutVersionSection() {
  const messages = useMessages();
  const updateState = useDesktopUpdateState();
  const runningAppVersion = useRunningAppVersion();
  const [switchChannel, setSwitchChannel] = useState<DesktopUpdateChannel | null>(null);
  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const selectedUpdateChannel = updateState?.channel ?? "latest";
  // The desktop updates this machine, whose policy the primary environment reports.
  const primaryPolicy = usePrimaryManagedPolicy();
  const updatesDenial = hasDesktopBridge
    ? managedUpdatesDenial(primaryPolicy, messages)
    : undefined;
  const nightlyDeniedBy =
    hasDesktopBridge && primaryPolicy?.limits?.updates?.allowNightly === false
      ? primaryPolicy.organization
      : undefined;
  const selectedHostedAppChannel = hasDesktopBridge ? null : HOSTED_APP_CHANNEL;
  // A switch that failed part way leaves this app or a server on the other track.
  // With its updater off, a switch cannot move this app, so it is not counted.
  const appOffTrack =
    updateState?.enabled !== false &&
    desktopUpdateChannelOf(runningAppVersion) !== selectedUpdateChannel;
  const unswitchedMachines = useUnswitchedMachines(selectedUpdateChannel, appOffTrack);
  return (
    <>
      <VersionRow
        updateState={updateState}
        updatesDenial={updatesDenial}
        appOffTrack={appOffTrack}
      />
      {hasDesktopBridge ? (
        <DesktopTrackRow
          selectedUpdateChannel={selectedUpdateChannel}
          nightlyDeniedBy={nightlyDeniedBy}
          updatesDenial={updatesDenial}
          unswitchedMachines={unswitchedMachines}
          switchChannel={switchChannel}
          setSwitchChannel={setSwitchChannel}
        />
      ) : selectedHostedAppChannel ? (
        <HostedTrackRow selectedHostedAppChannel={selectedHostedAppChannel} />
      ) : null}
      {hasDesktopBridge ? <CliCommandSettingsRow /> : null}
      {switchChannel === null ? null : (
        <UpdateTrackSwitchDialog channel={switchChannel} onClose={() => setSwitchChannel(null)} />
      )}
    </>
  );
}

function useUnswitchedMachines(selectedUpdateChannel: DesktopUpdateChannel, appOffTrack: boolean) {
  const m = useMessages();
  const { environments } = useEnvironments();
  const sessionStates = useAtomValue(
    environmentSessionStatesAtom(
      environmentIdsKey(environments.map(({ environmentId }) => environmentId)),
    ),
  );
  return (
    (appOffTrack ? 1 : 0) +
    environments.filter(
      (environment, index) =>
        environment.connection.phase === "connected" &&
        canUpdateServer(sessionStates[index]!) &&
        awaitsTrackSwitch(
          {
            serverConfig: environment.serverConfig,
            hostedByThisApp: isHostedByThisApp(environment),
          },
          selectedUpdateChannel,
          m,
        ),
    ).length
  );
}

function HostedTrackRow({
  selectedHostedAppChannel,
}: {
  selectedHostedAppChannel: HostedAppChannel;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();

  return (
    <SettingsRow
      {...setting("update-track")}
      description={gt`Switches the hosted app release channel.`}
      control={
        <Select
          value={selectedHostedAppChannel}
          onValueChange={(value) => {
            if (value === selectedHostedAppChannel) return;
            window.location.assign(
              buildHostedChannelSelectionUrl({ channel: value as HostedAppChannel }),
            );
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Update track`}>
            <SelectValue>{HOSTED_APP_CHANNEL_LABEL}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="latest">
              <T>Latest</T>
            </SelectItem>
            <SelectItem hideIndicator value="nightly">
              <T>Nightly</T>
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}
