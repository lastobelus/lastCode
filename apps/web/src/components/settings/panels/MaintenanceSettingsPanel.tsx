import { T, useGT } from "gt-react";
import { Link } from "@tanstack/react-router";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { useSettingsScope } from "../SettingsScopeContext";
import { Button } from "../../ui/button";
import { ScopedSwitch } from "../ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { BackgroundActivitySettingsRow } from "../BackgroundActivitySettings";
import { StorageCleanupSections } from "../StorageSettings";

export function MaintenanceSettingsPanel() {
  return (
    <SettingsPageContainer>
      <UpdatesSection />
      <BackgroundSection />
      <StorageCleanupSections />
      <DiagnosticsSection />
    </SettingsPageContainer>
  );
}

function UpdatesSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection id="updates" title={gt`Updates`}>
      <SettingsRow
        serverScoped
        settingKeys={["enableProviderUpdateChecks"]}
        {...setting("provider-update-checks")}
        description={gt`Check installed provider CLIs for newer available versions and fetch model catalog updates. When off, new models may not appear.`}
        resetAction={
          settings.enableProviderUpdateChecks !==
          DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks ? (
            <SettingResetButton
              ariaLabel={gt`Reset provider update checks to default`}
              onClick={() =>
                updateSettings({
                  enableProviderUpdateChecks: DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["enableProviderUpdateChecks"]}
            checked={settings.enableProviderUpdateChecks}
            onCheckedChange={(checked) =>
              updateSettings({ enableProviderUpdateChecks: Boolean(checked) })
            }
            aria-label={gt`Check provider versions`}
          />
        }
      />
      <ContinueThreadsRow />
    </SettingsSection>
  );
}

function ContinueThreadsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const hasServerTargets = connectedEnvironments.length > 0;
  return (
    <SettingsRow
      {...setting("continue-threads-after-server-update")}
      serverScoped
      settingKeys={["continueThreadsAfterServerUpdate"]}
      description={gt`Automatically resume interrupted threads after an update, crash, or machine restart on the selected environments.`}
      status={
        !hasServerTargets
          ? gt`All selected connected environments must support restart continuation.`
          : undefined
      }
      resetAction={
        hasServerTargets &&
        settings.continueThreadsAfterServerUpdate !==
          DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate ? (
          <SettingResetButton
            ariaLabel={gt`Reset continue threads after restarts to default`}
            onClick={() =>
              updateSettings({
                continueThreadsAfterServerUpdate:
                  DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["continueThreadsAfterServerUpdate"]}
          checked={settings.continueThreadsAfterServerUpdate}
          disabled={!hasServerTargets}
          onCheckedChange={(checked) =>
            updateSettings({ continueThreadsAfterServerUpdate: Boolean(checked) })
          }
          aria-label={gt`Continue threads after restarts`}
        />
      }
    />
  );
}

function BackgroundSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection id="background" title={gt`Background activity`}>
      <BackgroundActivitySettingsRow />
      <SettingsRow
        serverScoped
        settingKeys={["keepAwakeWhileAgentsWork"]}
        {...setting("keep-awake-while-agents-work")}
        description={gt`Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep.`}
        resetAction={
          settings.keepAwakeWhileAgentsWork !==
          DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork ? (
            <SettingResetButton
              ariaLabel={gt`Reset keep awake while agents work to default`}
              onClick={() =>
                updateSettings({
                  keepAwakeWhileAgentsWork: DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["keepAwakeWhileAgentsWork"]}
            checked={settings.keepAwakeWhileAgentsWork}
            onCheckedChange={(checked) =>
              updateSettings({ keepAwakeWhileAgentsWork: Boolean(checked) })
            }
            aria-label={gt`Keep awake while agents work`}
          />
        }
      />
    </SettingsSection>
  );
}

function DiagnosticsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const isEnvironmentScope = scope.environmentIds.length === 1 && environmentId !== null;
  return (
    <SettingsSection id="diagnostics-section" title={gt`Diagnostics`}>
      <SettingsRow
        {...setting("diagnostics")}
        description={
          isEnvironmentScope
            ? gt`Inspect processes, resource use, and logs on this environment.`
            : gt`Inspect processes, resource use, and logs on one environment at a time.`
        }
        control={
          <Button
            render={
              <Link to="/settings/diagnostics" search={{ machine: environmentId ?? undefined }} />
            }
            size="sm"
            variant="outline"
          >
            <T>View diagnostics</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}
