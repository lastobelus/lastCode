import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { DEFAULT_UNIFIED_SETTINGS, type DiffLayout } from "@t3tools/contracts/settings";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { PullRequestLinksOpenInAppSetting } from "../IntegrationsSettings";

const DIFF_LAYOUT_LABELS: Record<DiffLayout, string | Msg> = {
  stacked: msg({ context: "diff layout" })`Stacked`,
  split: msg({ context: "diff layout" })`Split`,
};

function DiffColorsSettingsRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...setting("diff-color-scheme")}
      description={gt`Choose colors for additions and deletions, including change counts.`}
      resetAction={
        settings.diffColorScheme !== DEFAULT_UNIFIED_SETTINGS.diffColorScheme ? (
          <SettingResetButton
            ariaLabel={gt`Reset diff colors to default`}
            onClick={() =>
              updateSettings({ diffColorScheme: DEFAULT_UNIFIED_SETTINGS.diffColorScheme })
            }
          />
        ) : null
      }
      control={
        <div className="w-full sm:w-auto sm:min-w-40">
          <Select
            value={settings.diffColorScheme}
            onValueChange={(value) => {
              if (value === "red-green" || value === "blue-orange")
                updateSettings({ diffColorScheme: value });
            }}
          >
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt`Diff colors`}>
              <span
                aria-hidden="true"
                className={
                  settings.diffColorScheme === "blue-orange"
                    ? "flex shrink-0 flex-row-reverse gap-1"
                    : "flex shrink-0 gap-1"
                }
              >
                <span className="size-2 rounded-full bg-diff-deletion" />
                <span className="size-2 rounded-full bg-diff-addition" />
              </span>
              <SelectValue>
                {settings.diffColorScheme === "blue-orange" ? gt`Blue & orange` : gt`Red & green`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="red-green">
                <T>Red & green (default)</T>
              </SelectItem>
              <SelectItem value="blue-orange">
                <T>Blue & orange</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        </div>
      }
    />
  );
}

export function DiffsSettingsPanel() {
  return (
    <SettingsPageContainer>
      <DiffDisplaySection />
      <PullRequestsSection />
    </SettingsPageContainer>
  );
}

function DiffDisplaySection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection id="diffs" title={gt`Diffs`}>
      <DiffLayoutRow />
      <SettingsRow
        {...setting("hide-whitespace-changes")}
        description={gt`Set whether the diff panel ignores whitespace-only edits by default.`}
        resetAction={
          settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace ? (
            <SettingResetButton
              ariaLabel={gt`Reset diff whitespace changes to default`}
              onClick={() =>
                updateSettings({
                  diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.diffIgnoreWhitespace}
            onCheckedChange={(checked) =>
              updateSettings({ diffIgnoreWhitespace: Boolean(checked) })
            }
            aria-label={gt`Hide whitespace changes by default`}
          />
        }
      />
      <DefaultDiffFileStateRow />
      <DiffColorsSettingsRow />
    </SettingsSection>
  );
}

function DiffLayoutRow() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("diff-layout")}
      description={gt`Show diffs stacked or side by side. The toggle in the diff toolbar changes this too.`}
      resetAction={
        settings.diffLayout !== DEFAULT_UNIFIED_SETTINGS.diffLayout ? (
          <SettingResetButton
            ariaLabel={gt`Reset diff layout to default`}
            onClick={() => updateSettings({ diffLayout: DEFAULT_UNIFIED_SETTINGS.diffLayout })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.diffLayout}
          onValueChange={(value) => {
            if (value === "stacked" || value === "split") {
              updateSettings({ diffLayout: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Diff layout`}>
            <SelectValue>{messages(DIFF_LAYOUT_LABELS[settings.diffLayout])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="stacked">
              {messages(DIFF_LAYOUT_LABELS.stacked)}
            </SelectItem>
            <SelectItem hideIndicator value="split">
              {messages(DIFF_LAYOUT_LABELS.split)}
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

function DefaultDiffFileStateRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...setting("default-diff-file-state")}
      description={gt`Start with files expanded or collapsed when opening diffs or a pull request's Code tab.`}
      resetAction={
        settings.diffFilesCollapsed !== DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed ? (
          <SettingResetButton
            ariaLabel={gt`Reset default diff file state to default`}
            onClick={() =>
              updateSettings({
                diffFilesCollapsed: DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={settings.diffFilesCollapsed ? "collapsed" : "expanded"}
          onValueChange={(value) => {
            if (value === "expanded" || value === "collapsed") {
              updateSettings({ diffFilesCollapsed: value === "collapsed" });
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-40"
            aria-label={gt`Default diff file state`}
          >
            <SelectValue>{settings.diffFilesCollapsed ? gt`Collapsed` : gt`Expanded`}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="expanded">
              <T>Expanded</T>
            </SelectItem>
            <SelectItem hideIndicator value="collapsed">
              <T>Collapsed</T>
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

function PullRequestsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection id="pull-requests" title={gt`Pull requests`}>
      <SettingsRow
        {...setting("proactive-panels")}
        description={gt`Open active subagents and linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines.`}
        resetAction={
          settings.proactivePanelsEnabled !== DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset proactive panels to default`}
              onClick={() =>
                updateSettings({
                  proactivePanelsEnabled: DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.proactivePanelsEnabled}
            onCheckedChange={(checked) =>
              updateSettings({ proactivePanelsEnabled: Boolean(checked) })
            }
            aria-label={gt`Open subagents, pull requests, and changes panels proactively`}
          />
        }
      />
      <PullRequestLinksOpenInAppSetting />
    </SettingsSection>
  );
}
