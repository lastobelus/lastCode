import { useGT } from "gt-react";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { resolvePastedPath } from "@t3tools/shared/path";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../useScopedSettings";
import { useSettingsScope } from "../SettingsScopeContext";
import { ProjectDefaultsSettings } from "../ProjectDefaultsSettings";
import { SnoozePresetsRow } from "../SnoozePresetsSettings";
import { DraftInput } from "../../ui/draft-input";
import { ScopedSwitch } from "../ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";
import { AutoSettleSection } from "./AutoSettleSection";
import { TextGenerationSection } from "./TextGenerationSection";

export function ThreadsSettingsPanel() {
  const { scope, connectedEnvironments } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const hasServerTargets = connectedEnvironments.length > 0;
  return (
    <SettingsPageContainer>
      <NewProjectsSection />
      <ProjectDefaultsSettings category="general" />
      {!isProjectScope ? <SnoozeSection /> : null}
      <UsageLimitsSection />
      {hasServerTargets ? <AutoSettleSection /> : null}
      <TextGenerationSection />
    </SettingsPageContainer>
  );
}

function NewProjectsSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedAddProjectBaseDirectory = useScopedSettingsMixed(["addProjectBaseDirectory"]);
  return (
    <SettingsSection {...subsection("new-projects")}>
      <SettingsRow
        serverScoped
        settingKeys={["addProjectBaseDirectory"]}
        {...setting("add-project-starts-in")}
        description={gt`Leave empty to use "~/" when the Add Project browser opens.`}
        resetAction={
          settings.addProjectBaseDirectory !== DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory ? (
            <SettingResetButton
              ariaLabel={gt`Reset add project base directory to default`}
              onClick={() =>
                updateSettings({
                  addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
                })
              }
            />
          ) : null
        }
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-72"
            dir="ltr"
            value={mixedAddProjectBaseDirectory ? "" : settings.addProjectBaseDirectory}
            onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
            normalizeDraft={resolvePastedPath}
            placeholder={mixedAddProjectBaseDirectory ? gt`Mixed` : "~/"}
            spellCheck={false}
            aria-label={gt`Add project base directory`}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["ghqCloneLayout"]}
        {...setting("ghq-clone-layout")}
        description={gt`Clones go to github.com/owner/repo under the folder above, like ghq.`}
        resetAction={
          settings.ghqCloneLayout !== DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout ? (
            <SettingResetButton
              ariaLabel={gt`Reset clone into host folders to default`}
              onClick={() =>
                updateSettings({ ghqCloneLayout: DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["ghqCloneLayout"]}
            checked={settings.ghqCloneLayout}
            onCheckedChange={(checked) => updateSettings({ ghqCloneLayout: Boolean(checked) })}
            aria-label={gt`Clone into host folders`}
          />
        }
      />
    </SettingsSection>
  );
}

function SnoozeSection() {
  const gt = useGT();

  return (
    <SettingsSection id="snooze" title={gt`Snooze`}>
      <SnoozePresetsRow />
    </SettingsSection>
  );
}

function UsageLimitsSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { scope } = useSettingsScope();

  return (
    <SettingsSection {...subsection("usage-limits")}>
      <SettingsRow
        serverScoped
        {...setting("auto-resume-limited-threads")}
        description={gt`Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.`}
        settingKeys={["autoResumeLimitedThreads"]}
        control={
          <ScopedSwitch
            settingKeys={["autoResumeLimitedThreads"]}
            checked={settings.autoResumeLimitedThreads}
            onCheckedChange={(checked) =>
              updateSettings({ autoResumeLimitedThreads: Boolean(checked) })
            }
            aria-label={gt`Resume after usage limits`}
          />
        }
      />
      {scope.kind !== "project" && scope.kind !== "checkout" ? (
        <SettingsRow
          serverScoped
          {...setting("usage-limit-pace-multiplier")}
          description={gt`For agent quota checks, assume usage can run up to this multiple of an even pace through each window. Higher values check with the provider sooner.`}
          settingKeys={["usageLimitPaceMultiplier"]}
          control={
            <DraftInput
              size="sm"
              className="w-20"
              value={`${settings.usageLimitPaceMultiplier}×`}
              onCommit={(next) => {
                const pace = Number(next.replace(/×$/, "").trim());
                if (Number.isInteger(pace) && pace >= 1 && pace <= 20) {
                  updateSettings({ usageLimitPaceMultiplier: pace });
                }
              }}
              inputMode="numeric"
              aria-label={gt`Assumed usage pace`}
            />
          }
        />
      ) : null}
      <SettingsRow
        serverScoped
        {...setting("snooze-limited-threads")}
        description={gt`Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.`}
        settingKeys={["snoozeLimitedThreads"]}
        control={
          <ScopedSwitch
            settingKeys={["snoozeLimitedThreads"]}
            checked={settings.snoozeLimitedThreads}
            onCheckedChange={(checked) =>
              updateSettings({ snoozeLimitedThreads: Boolean(checked) })
            }
            aria-label={gt`Snooze until limits reset`}
          />
        }
      />
    </SettingsSection>
  );
}
