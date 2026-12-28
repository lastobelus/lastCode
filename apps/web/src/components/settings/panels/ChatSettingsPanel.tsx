import { isMacPlatform } from "../../../lib/utils";
import { T, useGT } from "gt-react";
import { Switch } from "../../ui/switch";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";
import { ComposerSection } from "./ComposerSection";
import { ToolCallVisibilityRow } from "./ToolCallVisibilityRow";
import { ScreenReaderSection } from "./ScreenReaderSection";

export function ChatSettingsPanel() {
  const modifierLabel = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  return (
    <SettingsPageContainer>
      <ComposerSection modifierLabel={modifierLabel} />
      <FollowUpsSection modifierLabel={modifierLabel} />
      <FileLinksSection />
      <OpeningThreadsSection />
      <SideThreadsSection modifierLabel={modifierLabel} />
      <ActivitySection />
      <ScreenReaderSection />
    </SettingsPageContainer>
  );
}

function FollowUpsSection({ modifierLabel }: { modifierLabel: string }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection id="follow-ups" title={gt`Follow-ups`}>
      <SettingsRow
        {...setting("follow-up-behavior")}
        description={
          settings.sendShortcut === "mod-enter-multiline"
            ? gt`Queue follow-ups while the agent runs or steer the current run. Press ${{ modifier: modifierLabel }} + Enter for single-line prompts or ${{ modifier: modifierLabel }} + Shift + Enter for multiline prompts to do the opposite for one message.`
            : settings.sendShortcut === "mod-enter"
              ? gt`Queue follow-ups while the agent runs or steer the current run. Press ${{ modifier: modifierLabel }} + Shift + Enter to do the opposite for one message.`
              : gt`Queue follow-ups while the agent runs or steer the current run. Press ${{ modifier: modifierLabel }} + Enter to do the opposite for one message.`
        }
        resetAction={
          settings.followUpBehavior !== DEFAULT_UNIFIED_SETTINGS.followUpBehavior ? (
            <SettingResetButton
              ariaLabel={gt`Reset follow-up behavior to default`}
              onClick={() =>
                updateSettings({
                  followUpBehavior: DEFAULT_UNIFIED_SETTINGS.followUpBehavior,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.followUpBehavior}
            onValueChange={(value) => {
              if (value === "queue" || value === "steer") {
                updateSettings({ followUpBehavior: value });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-auto min-w-0" aria-label={gt`Follow-up behavior`}>
              <SelectValue>
                {settings.followUpBehavior === "queue" ? gt`Queue` : gt`Steer`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="queue">
                <T>Queue</T>
              </SelectItem>
              <SelectItem value="steer">
                <T>Steer</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}

function FileLinksSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsSection {...subsection("file-links")}>
      <SettingsRow
        {...setting("file-link-open-target")}
        description={gt`Where a click on a file in the chat opens it. The dialog leaves the side panel as it is.`}
        resetAction={
          settings.fileLinkOpenTarget !== DEFAULT_UNIFIED_SETTINGS.fileLinkOpenTarget ? (
            <SettingResetButton
              ariaLabel={gt`Reset where file links open to default`}
              onClick={() =>
                updateSettings({
                  fileLinkOpenTarget: DEFAULT_UNIFIED_SETTINGS.fileLinkOpenTarget,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.fileLinkOpenTarget}
            onValueChange={(value) => {
              if (value === "dialog" || value === "panel") {
                updateSettings({ fileLinkOpenTarget: value });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-auto min-w-0" aria-label={gt`Open file links in`}>
              <SelectValue>
                {settings.fileLinkOpenTarget === "dialog" ? gt`Dialog` : gt`Side panel`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="dialog">
                <T>Dialog</T>
              </SelectItem>
              <SelectItem value="panel">
                <T>Side panel</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}

function OpeningThreadsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsSection id="opening-threads" title={gt`Opening threads`}>
      <SettingsRow
        {...setting("open-threads-at-last-user-message")}
        description={gt`Show your last message at the top with the reply below it, instead of jumping to the end.`}
        resetAction={
          settings.openThreadsAtLastUserMessage !==
          DEFAULT_UNIFIED_SETTINGS.openThreadsAtLastUserMessage ? (
            <SettingResetButton
              ariaLabel={gt`Reset open threads at your last message to default`}
              onClick={() =>
                updateSettings({
                  openThreadsAtLastUserMessage:
                    DEFAULT_UNIFIED_SETTINGS.openThreadsAtLastUserMessage,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.openThreadsAtLastUserMessage}
            onCheckedChange={(checked) =>
              updateSettings({ openThreadsAtLastUserMessage: Boolean(checked) })
            }
            aria-label={gt`Open threads at your last message`}
          />
        }
      />
    </SettingsSection>
  );
}

function SideThreadsSection({ modifierLabel }: { modifierLabel: string }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection id="side-threads" title={gt`Subagents and side chats`}>
      <SettingsRow
        {...setting("side-thread-open-target")}
        description={
          settings.sideThreadOpenTarget === "panel"
            ? gt`Where a click opens a subagent, a side chat, or a thread on a linked environment. ${{ modifier: modifierLabel }}-click or middle-click opens it in the main view instead.`
            : gt`Where a click opens a subagent, a side chat, or a thread on a linked environment. ${{ modifier: modifierLabel }}-click or middle-click opens it in the side panel instead.`
        }
        resetAction={
          settings.sideThreadOpenTarget !== DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget ? (
            <SettingResetButton
              ariaLabel={gt`Reset where subagents and side chats open to default`}
              onClick={() =>
                updateSettings({
                  sideThreadOpenTarget: DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.sideThreadOpenTarget}
            onValueChange={(value) => {
              if (value === "panel" || value === "main") {
                updateSettings({ sideThreadOpenTarget: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0"
              aria-label={gt`Open subagents and side chats in`}
            >
              <SelectValue>
                {settings.sideThreadOpenTarget === "panel" ? gt`Side panel` : gt`Main view`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="panel">
                <T>Side panel</T>
              </SelectItem>
              <SelectItem value="main">
                <T>Main view</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}

function ActivitySection() {
  const subsection = useSettingsSubsection();

  return (
    <SettingsSection {...subsection("activity")}>
      <ToolCallVisibilityRow />
    </SettingsSection>
  );
}
