import { msg, T, useGT, useMessages } from "gt-react";
import { Link } from "@tanstack/react-router";
import { AgentFeedbackMode } from "@t3tools/contracts/settings";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../useScopedSettings";
import { useSettingsScope } from "../SettingsScopeContext";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { ScopedSwitch } from "../ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "../settingsSearch";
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
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection {...subsection("updates")}>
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
  const { connectedEnvironments, configPending } = useSettingsScope();
  const hasServerTargets = connectedEnvironments.length > 0;
  return (
    <SettingsRow
      {...setting("continue-threads-after-server-update")}
      serverScoped
      settingKeys={["continueThreadsAfterServerUpdate"]}
      description={gt`Automatically resume interrupted threads after an update, crash, or machine restart on the selected environments.`}
      status={
        !configPending && !hasServerTargets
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
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection {...subsection("background")}>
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

const AGENT_FEEDBACK_MODES = AgentFeedbackMode.literals;
const AGENT_FEEDBACK_MODE_LABELS: Record<AgentFeedbackMode, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};
const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents send no feedback to the T3 team."),
  "on-request": msg(
    "When you ask, agents show you a short report about T3 Code and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report T3 Code problems they hit on their own, such as a T3 tool that failed.",
  ),
};

function AgentFeedbackRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  const mixed = useScopedSettingsMixed(["agentFeedback"]);
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.agentFeedback !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("agent-feedback")}
      settingKeys={["agentFeedback"]}
      description={
        mixed
          ? gt`The selected machines use different agent feedback modes.`
          : m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode])
      }
      control={
        <Select
          value={mixed ? null : settings.agentFeedback.mode}
          onValueChange={(mode) => {
            if (mode !== null) updateSettings({ agentFeedback: { mode } });
          }}
        >
          <div className="w-full sm:w-40">
            <SelectTrigger size="sm" aria-label={gt`Agent feedback`}>
              <SelectValue>
                {(mode: AgentFeedbackMode | null) =>
                  mode === null ? gt`Mixed` : m(AGENT_FEEDBACK_MODE_LABELS[mode])
                }
              </SelectValue>
            </SelectTrigger>
          </div>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {AGENT_FEEDBACK_MODES.map((mode) => (
              <SelectItem key={mode} hideIndicator value={mode}>
                {m(AGENT_FEEDBACK_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function DiagnosticsSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const isEnvironmentScope = scope.environmentIds.length === 1 && environmentId !== null;
  return (
    <SettingsSection {...subsection("diagnostics-section")}>
      <AgentFeedbackRow />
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
