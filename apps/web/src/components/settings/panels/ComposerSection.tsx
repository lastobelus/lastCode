import {
  DEFAULT_RESIZE_IMAGE_ATTACHMENTS,
  useResizeImageAttachments,
} from "../../../hooks/useResizeImageAttachments";
import { CheckIcon } from "lucide-react";
import { useGT } from "gt-react";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";
import { AdvancedSettings } from "../AdvancedSettings";

export function ComposerSection({ modifierLabel }: { modifierLabel: string }) {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const [resizeImageAttachments, setResizeImageAttachments] = useResizeImageAttachments();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection {...subsection("composer")}>
      <SettingsRow
        {...setting("composer-rich-text")}
        description={gt`Show formatted Markdown as you type.`}
        resetAction={
          settings.composerRichTextEnabled !== DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset rich text composer to default`}
              onClick={() =>
                updateSettings({
                  composerRichTextEnabled: DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.composerRichTextEnabled}
            onCheckedChange={(checked) =>
              updateSettings({ composerRichTextEnabled: Boolean(checked) })
            }
            aria-label={gt`Rich text composer`}
          />
        }
      />
      <SendShortcutRow modifierLabel={modifierLabel} />
      <SettingsRow
        {...setting("resize-image-attachments")}
        devicePreference
        description={gt`Scale attached images to at most 2000px on the longest edge. Turn off to keep original dimensions up to 10 MB; some providers reject oversized images in long threads. Saved on this device.`}
        resetAction={
          resizeImageAttachments !== DEFAULT_RESIZE_IMAGE_ATTACHMENTS ? (
            <SettingResetButton
              ariaLabel={gt`Reset image attachment resizing to default`}
              onClick={() => setResizeImageAttachments(DEFAULT_RESIZE_IMAGE_ATTACHMENTS)}
            />
          ) : null
        }
        control={
          <Switch
            checked={resizeImageAttachments}
            onCheckedChange={(checked) => setResizeImageAttachments(Boolean(checked))}
            aria-label={gt`Resize image attachments`}
          />
        }
      />
      <AdvancedSettings targetIds={[setting("skills-in-slash-menu").id]}>
        <SlashMenuSkillsRow />
      </AdvancedSettings>
    </SettingsSection>
  );
}

function SendShortcutRow({ modifierLabel }: { modifierLabel: string }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const sendShortcutOptions = [
    { value: "enter", label: "Enter" },
    {
      value: "mod-enter-multiline",
      label: gt`${{ modifierLabel }} + Enter for multiline prompts`,
    },
    { value: "mod-enter", label: gt`${{ modifierLabel }} + Enter always` },
  ] as const;
  return (
    <SettingsRow
      {...setting("send-shortcut")}
      description={gt`Choose when Enter sends a prompt or inserts a new line`}
      resetAction={
        settings.sendShortcut !== DEFAULT_UNIFIED_SETTINGS.sendShortcut ? (
          <SettingResetButton
            ariaLabel={gt`Reset send shortcut to default`}
            onClick={() => updateSettings({ sendShortcut: DEFAULT_UNIFIED_SETTINGS.sendShortcut })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.sendShortcut}
          onValueChange={(value) => {
            const option = sendShortcutOptions.find((option) => option.value === value);
            if (option) updateSettings({ sendShortcut: option.value });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto min-w-0 max-w-full"
            aria-label={gt`Send shortcut`}
          >
            <SelectValue>
              {sendShortcutOptions.find((option) => option.value === settings.sendShortcut)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {sendShortcutOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                <span className="flex items-center justify-between gap-4">
                  {option.label}
                  {settings.sendShortcut === option.value && <CheckIcon aria-hidden="true" />}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function SlashMenuSkillsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("skills-in-slash-menu")}
      description={gt`Also include skills in the / command menu. Skills always appear when you type $.`}
      resetAction={
        settings.showSkillsInSlashMenu !== DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu ? (
          <SettingResetButton
            ariaLabel={gt`Reset skills in slash menu to default`}
            onClick={() =>
              updateSettings({
                showSkillsInSlashMenu: DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.showSkillsInSlashMenu}
          onCheckedChange={(checked) => updateSettings({ showSkillsInSlashMenu: Boolean(checked) })}
          aria-label={gt`Show skills in slash menu`}
        />
      }
    />
  );
}
