import { msg, T, useGT, useMessages } from "gt-react";
import { DEFAULT_UNIFIED_SETTINGS, QuitConfirmationMode } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { isElectron } from "../../../env";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";

const QUIT_CONFIRMATION_MODE_LABELS: Record<QuitConfirmationMode, string> = {
  direct: msg("Direct"),
  hold: msg("Hold"),
  "double-click": msg("Double press"),
};

const isQuitConfirmationMode = Schema.is(QuitConfirmationMode);

export function ConfirmationsSection() {
  const subsection = useSettingsSubsection();

  return (
    <SettingsSection {...subsection("confirmations")}>
      <UnpinConfirmationRow />
      <ArchiveConfirmationRow />
      <DeleteConfirmationRow />
      <TerminalCloseConfirmationRow />
      {isElectron ? <QuitConfirmationRow /> : null}
    </SettingsSection>
  );
}

function UnpinConfirmationRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("unpin-confirmation")}
      description={<T>Ask before unpinning a thread from the pinned section.</T>}
      resetAction={
        settings.confirmThreadUnpin !== DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin ? (
          <SettingResetButton
            ariaLabel={gt`Reset unpin confirmation to default`}
            onClick={() =>
              updateSettings({
                confirmThreadUnpin: DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.confirmThreadUnpin}
          onCheckedChange={(checked) => updateSettings({ confirmThreadUnpin: Boolean(checked) })}
          aria-label={gt`Confirm thread unpinning`}
        />
      }
    />
  );
}

function ArchiveConfirmationRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("archive-confirmation")}
      description={
        <T>Require a second click on the inline archive action before a thread is archived.</T>
      }
      resetAction={
        settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive ? (
          <SettingResetButton
            ariaLabel={gt`Reset archive confirmation to default`}
            onClick={() =>
              updateSettings({
                confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.confirmThreadArchive}
          onCheckedChange={(checked) => updateSettings({ confirmThreadArchive: Boolean(checked) })}
          aria-label={gt`Confirm thread archiving`}
        />
      }
    />
  );
}

function DeleteConfirmationRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("delete-confirmation")}
      description={<T>Ask before deleting a thread and its chat history.</T>}
      resetAction={
        settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete ? (
          <SettingResetButton
            ariaLabel={gt`Reset delete confirmation to default`}
            onClick={() =>
              updateSettings({
                confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.confirmThreadDelete}
          onCheckedChange={(checked) => updateSettings({ confirmThreadDelete: Boolean(checked) })}
          aria-label={gt`Confirm thread deletion`}
        />
      }
    />
  );
}

function TerminalCloseConfirmationRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("terminal-close-confirmation")}
      description={<T>Ask before closing terminals and stopping their running processes.</T>}
      resetAction={
        settings.confirmTerminalClose !== DEFAULT_UNIFIED_SETTINGS.confirmTerminalClose ? (
          <SettingResetButton
            ariaLabel={gt`Reset terminal close confirmation to default`}
            onClick={() =>
              updateSettings({
                confirmTerminalClose: DEFAULT_UNIFIED_SETTINGS.confirmTerminalClose,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.confirmTerminalClose}
          onCheckedChange={(checked) => updateSettings({ confirmTerminalClose: Boolean(checked) })}
          aria-label={gt`Confirm terminal closing`}
        />
      }
    />
  );
}

function QuitConfirmationRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("quit-confirmation")}
      description={<T>Hold mode also quits on two quick presses.</T>}
      resetAction={
        settings.confirmQuit !== DEFAULT_UNIFIED_SETTINGS.confirmQuit ? (
          <SettingResetButton
            ariaLabel={gt`Reset quit shortcut behavior to default`}
            onClick={() => updateSettings({ confirmQuit: DEFAULT_UNIFIED_SETTINGS.confirmQuit })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.confirmQuit}
          onValueChange={(value) => {
            if (isQuitConfirmationMode(value)) {
              updateSettings({ confirmQuit: value });
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-40"
            aria-label={gt`Quit shortcut behavior`}
          >
            <SelectValue>{m(QUIT_CONFIRMATION_MODE_LABELS[settings.confirmQuit])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(QUIT_CONFIRMATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem hideIndicator key={value} value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
