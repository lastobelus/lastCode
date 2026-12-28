import { useGT } from "gt-react";
import { useState } from "react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@t3tools/contracts/settings";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { useSettingsScope } from "../SettingsScopeContext";
import { Input } from "../../ui/input";
import { ScopedSwitch } from "../ScopedSwitch";
import {
  autoSettleDaysField,
  cancelAutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  failAutoSettleDaysField,
  syncAutoSettleDaysField,
} from "../SettingsPanels.logic";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

function AutoSettleDaysInput({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (days: number, options: { onFailed: () => void }) => void;
}) {
  const gt = useGT();
  const [stored, setField] = useState(() => autoSettleDaysField(value));
  const field = syncAutoSettleDaysField(stored, value);
  if (field !== stored) setField(field);

  const commit = () => {
    const next = commitAutoSettleDaysField(field);
    setField(next.field);
    if (next.submit === null) return;
    const { revision } = next.field;
    onCommit(next.submit, {
      onFailed: () => setField((current) => failAutoSettleDaysField(current, revision)),
    });
  };

  return (
    <Input
      size="sm"
      type="number"
      min={MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      max={MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      className="w-full sm:w-24"
      value={field.draft}
      onChange={(event) => setField(editAutoSettleDaysField(field, event.target.value))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          // Base UI's Escape dismiss skips isComposing, not a bare keyCode 229 from an IME.
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Enter") commit();
        if (event.key === "Escape" && field.dirty) {
          // An unhandled Escape closes the settings page, and the blur that follows would save.
          event.preventDefault();
          event.stopPropagation();
          setField(cancelAutoSettleDaysField(field));
        }
      }}
      aria-label={gt`Days of inactivity before auto-settle`}
    />
  );
}

export function AutoSettleSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const supportsAutoSettlementScope = connectedEnvironments.every(
    (target) => target.serverConfig?.environment.capabilities.threadAutoSettlementScope === true,
  );
  return (
    <SettingsSection {...subsection("auto-settle")}>
      <AutoSettleOnMergeRow />

      <AutoSettleInactiveRow />
      {settings.sidebarAutoSettleAfterDays !== null ? (
        <SettingsRow
          serverScoped
          settingKeys={["sidebarAutoSettleAfterDays"]}
          title={setting("days-before-auto-settle").title}
          description={gt`Any new activity un-settles a thread automatically.`}
          control={
            <AutoSettleDaysInput
              value={settings.sidebarAutoSettleAfterDays}
              onCommit={(days, options) =>
                updateSettings({ sidebarAutoSettleAfterDays: days }, options)
              }
            />
          }
        />
      ) : null}
      {settings.sidebarAutoSettleAfterDays !== null && supportsAutoSettlementScope ? (
        <SettingsRow
          serverScoped
          settingKeys={["sidebarAutoSettleKeepPullRequests"]}
          title={gt`Keep threads with a PR`}
          description={gt`Inactivity does not settle threads with a pull request. Merge and close still do.`}
          control={
            <ScopedSwitch
              settingKeys={["sidebarAutoSettleKeepPullRequests"]}
              checked={settings.sidebarAutoSettleKeepPullRequests}
              onCheckedChange={(checked) =>
                updateSettings({ sidebarAutoSettleKeepPullRequests: checked })
              }
              aria-label={gt`Keep threads with a PR`}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}

function AutoSettleOnMergeRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      serverScoped
      settingKeys={["sidebarAutoSettleOnMerge"]}
      {...setting("auto-settle-merged-threads")}
      description={gt`Settle a thread when its pull request merges. Closed pull requests still settle automatically.`}
      resetAction={
        settings.sidebarAutoSettleOnMerge !== DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge ? (
          <SettingResetButton
            ariaLabel={gt`Reset auto-settle on merge to default`}
            onClick={() =>
              updateSettings({
                sidebarAutoSettleOnMerge: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["sidebarAutoSettleOnMerge"]}
          checked={settings.sidebarAutoSettleOnMerge}
          onCheckedChange={(checked) =>
            updateSettings({ sidebarAutoSettleOnMerge: Boolean(checked) })
          }
          aria-label={gt`Auto-settle merged threads`}
        />
      }
    />
  );
}

function AutoSettleInactiveRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      serverScoped
      settingKeys={["sidebarAutoSettleAfterDays"]}
      {...setting("auto-settle-inactive-threads")}
      description={gt`Sidebar threads with no activity for this long settle automatically.`}
      resetAction={
        settings.sidebarAutoSettleAfterDays !==
        DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ? (
          <SettingResetButton
            ariaLabel={gt`Reset auto-settle to default`}
            onClick={() =>
              updateSettings({
                sidebarAutoSettleAfterDays: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["sidebarAutoSettleAfterDays"]}
          checked={settings.sidebarAutoSettleAfterDays !== null}
          onCheckedChange={(checked) =>
            updateSettings({
              sidebarAutoSettleAfterDays: checked ? AUTO_SETTLE_DEFAULT_DAYS : null,
            })
          }
          aria-label={gt`Auto-settle inactive threads`}
        />
      }
    />
  );
}
