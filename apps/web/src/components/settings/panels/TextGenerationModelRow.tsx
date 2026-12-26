import { T, useGT } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { hasChangedTextGenerationModelSelection } from "../SettingsPanels.logic";
import { ProviderModelPicker } from "../../chat/ProviderModelPicker";
import { TraitsPicker } from "../../chat/TraitsPicker";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../useScopedSettings";
import { useScopedModelDisabledReason } from "../useScopedModelAvailability";
import { useSettingsScope } from "../SettingsScopeContext";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../../modelSelection";
import { useTextGenerationTargets } from "../../../textGenerators";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../../state/server";
import { toastManager } from "../../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

export function TextGenerationModelRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const picker = useTextGenerationPicker(settings, updateSettings);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["textGenerationModelSelection"]}
      {...setting("text-generation-model")}
      description={gt`For thread titles and other generated text. Source control has its own setting. Text generators from Providers also appear here.`}
      resetAction={
        picker.hasServerTargets && hasChangedTextGenerationModelSelection(settings) ? (
          <SettingResetButton
            ariaLabel={gt`Reset text generation model to default`}
            onClick={() =>
              updateSettings({
                textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
              })
            }
          />
        ) : null
      }
      control={<TextGenerationModelControl picker={picker} />}
    />
  );
}

function useTextGenerationPicker(
  settings: UnifiedSettings,
  updateSettings: ReturnType<typeof useUpdateScopedSettings>,
) {
  const gt = useGT();
  const { environment, connectedEnvironments, target, configPending } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const { entries, providers } = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: target?.projectId ?? null,
    selections: [settings.textGenerationModelSelection],
  });
  const selection = resolveAppModelSelectionState(settings, providers, entries);
  const selectedEntry = entries.find((entry) => entry.instanceId === selection.instanceId);
  const getDisabledReason = useScopedModelDisabledReason(
    "textGenerationModelSelection",
    settings,
    entries,
  );
  const mixed = useScopedSettingsMixed(["textGenerationModelSelection"]);
  function save(next: ModelSelection) {
    updateSettings({
      textGenerationModelSelection: resolveAppModelSelectionState(
        { ...settings, textGenerationModelSelection: next },
        providers,
        entries,
      ),
    });
  }
  function changeModel(instanceId: ProviderInstanceId, model: string) {
    const reason = getDisabledReason(instanceId, model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Text generation model not saved`,
        description: reason,
      });
      return;
    }
    save(pickModelSelection(selection, instanceId, model));
  }
  return {
    environmentId,
    selection,
    entries,
    selectedEntry,
    mixed,
    getDisabledReason,
    changeModel,
    hasServerTargets: connectedEnvironments.length > 0,
    configPending,
    hasProvider: entries.some((entry) => entry.enabled && entry.isAvailable),
    modelOptionsByInstance: getTextGenerationModelOptionsByInstance(
      settings,
      providers,
      selection.instanceId,
      selection.model,
    ),
    changeOptions: (options: ModelSelection["options"]) =>
      save(createModelSelection(selection.instanceId, selection.model, options)),
  };
}

function TextGenerationModelControl({
  picker,
}: {
  picker: ReturnType<typeof useTextGenerationPicker>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  if (!picker.hasServerTargets) {
    return (
      <span className="text-sm text-muted-foreground">
        {picker.configPending ? (
          <T>Loading…</T>
        ) : (
          <T>Connect an environment to choose its text generation model.</T>
        )}
      </span>
    );
  }
  if (!picker.hasProvider) {
    return (
      <span className="text-sm text-muted-foreground">
        <T>No text generation providers available.</T>
      </span>
    );
  }
  const { environmentId, selection, selectedEntry } = picker;
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={selection.instanceId}
        model={selection.model}
        lockedProvider={null}
        instanceEntries={picker.entries}
        modelOptionsByInstance={picker.modelOptionsByInstance}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        {...(picker.mixed ? { triggerLabel: gt`Mixed` } : {})}
        getModelDisabledReason={picker.getDisabledReason}
        {...(environmentId
          ? {
              onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
                void navigate({ to: "/settings/providers", search: { environmentId, instanceId } });
              },
            }
          : {})}
        onInstanceModelChange={picker.changeModel}
      />
      {selectedEntry ? (
        <TraitsPicker
          provider={selectedEntry.driverKind ?? DEFAULT_DRIVER_KIND}
          models={selectedEntry.models ?? []}
          model={selection.model}
          modelOptions={selection.options}
          allowPromptInjectedEffort={false}
          includePlanAgent={selectsPlanAgent(selection.options)}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={picker.changeOptions}
        />
      ) : null}
    </div>
  );
}
