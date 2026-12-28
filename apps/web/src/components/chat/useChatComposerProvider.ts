import { useLayoutEffect } from "react";
import { composerTargetKey } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { registerOpenDocketQuickReplyGuard } from "~/lastcode/openDocket/OpenDocketQuickReply";
import { hasActiveVoiceInput } from "~/speech/voiceInputSession";
import { useComposerSendHeld } from "./preparingComposerImages";
import type { ChatComposerProps } from "./ChatComposer.types";
import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeDenial,
} from "./runtimeModeConfig";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection, normalizeModelSlug } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import { getAntigravitySendBlockReason } from "../ChatView.logic";
import { threadHasStarted } from "../../lib/chatThreadActions";
import { getComposerPromptInjectionState } from "./composerProviderState";
import { useManagedPolicy } from "../../state/managedPolicy";
import { hasProviderSetup } from "./ProviderStatusBanner";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import {
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";
import {
  runtimeModeLimitsTarget,
  useProviderRuntimeModeLimits,
} from "../../state/runtimeModeLimits";
import { useComposerProviderModel } from "./useComposerProviderModel";

const NO_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const NO_PROVIDER_SLASH_COMMANDS: ServerProvider["slashCommands"] = [];

export function useChatComposerProvider(
  {
    environmentId,
    activeProjectId,
    composerDraftTarget,
    activeThreadModelSelection,
    activeProjectDefaultModelSelection,
    activeThread,
    lockedProvider,
    multipleModelSelections,
    providerCatalogKnown,
    gitCwd,
    runtimeMode,
    providerStatuses,
    settings,
    sendDisabledReason: externalSendDisabledReason,
  }: Pick<
    ChatComposerProps,
    | "environmentId"
    | "activeProjectId"
    | "composerDraftTarget"
    | "activeThreadModelSelection"
    | "activeProjectDefaultModelSelection"
    | "activeThread"
    | "lockedProvider"
    | "multipleModelSelections"
    | "providerCatalogKnown"
    | "gitCwd"
    | "runtimeMode"
    | "providerStatuses"
    | "settings"
    | "sendDisabledReason"
  >,
  {
    answeringQuestion,
    attachmentBlockReason,
    prompt,
  }: { answeringQuestion: boolean; attachmentBlockReason: string | null; prompt: string },
) {
  const gt = useGT();
  const m = useMessages();
  const {
    providerInstanceEntries,
    selectedProviderEntry,
    lockedContinuationGroupKey,
    unavailableProviderInstanceId,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions,
    selectedModel,
    composerProviderState,
  } = useComposerProviderModel({
    providerStatuses,
    settings,
    activeProjectId,
    threadRef: composerDraftTarget,
    threadModelSelection: activeThreadModelSelection,
    projectModelSelection: activeProjectDefaultModelSelection,
    promptInjectionState: getComposerPromptInjectionState(prompt),
    threadStarted: threadHasStarted(activeThread),
    candidateInstanceIds: [
      activeThreadModelSelection?.instanceId,
      activeThread?.runtime?.providerInstanceId,
      activeProjectDefaultModelSelection?.instanceId,
    ],
    lockedProvider,
    lockedInstanceId:
      activeThread?.runtime?.providerInstanceId ?? activeThreadModelSelection?.instanceId,
  });
  const noProviderAvailable =
    selectedProviderEntry === undefined && multipleModelSelections === null;
  const providerCatalogPending = noProviderAvailable && !providerCatalogKnown;
  const showProviderUnavailable = noProviderAvailable && !providerCatalogPending;
  const providerSetupInstanceId = noProviderAvailable
    ? (unavailableProviderInstanceId ??
      (lockedProvider === null
        ? providerInstanceEntries.find((entry) => hasProviderSetup(entry.snapshot))?.instanceId
        : undefined))
    : undefined;
  // Called before the derivation below: a hook between it and its uses stops React Compiler
  // from caching the mode options, and the footer then re-renders on every keystroke.
  const managedPolicy = useManagedPolicy(environmentId);
  const runtimeModeLimitsFor = runtimeModeLimitsTarget(
    environmentId,
    draftRuntimeModeLimitsInstance(selectedProviderEntry?.instanceId, multipleModelSelections),
    gitCwd,
  );
  const runtimeModeLimits = useProviderRuntimeModeLimits(runtimeModeLimitsFor);
  const { modes: compatibleRuntimeModes, mode: compatibleRuntimeMode } =
    resolveCompatibleRuntimeMode(
      runtimeMode,
      draftSupportedRuntimeModes(
        selectedProviderEntry?.snapshot.supportedRuntimeModes,
        multipleModelSelections,
        providerStatuses,
      ),
    );
  // Modes above an administrator's ceiling, or that the provider cannot run in this folder,
  // stay listed, disabled with the reason.
  const compatibleRuntimeModeOptions = resolveRuntimeModeOptions(
    compatibleRuntimeModes,
    managedPolicy,
    m,
    runtimeModeLimits,
  );
  // A thread or draft already above the ceiling would be refused; offer the broadest mode left.
  const runtimeModeCeilingDenial = runtimeModeDenial(managedPolicy, compatibleRuntimeMode, m);
  const runtimeModeCeilingFallback =
    runtimeModeCeilingDenial === undefined
      ? undefined
      : clampManagedRuntimeMode(managedPolicy, compatibleRuntimeMode, compatibleRuntimeModes);

  const providerSendBlockReason = getAntigravitySendBlockReason(
    selectedProviderEntry?.snapshot,
    selectedModel,
    m,
  );
  const commonSendBlockReason =
    externalSendDisabledReason ??
    (multipleModelSelections?.length === 0 ? gt`Select at least one model.` : null);
  const sendDisabledReason =
    commonSendBlockReason ??
    (answeringQuestion
      ? attachmentBlockReason
      : (attachmentBlockReason ??
        runtimeModeCeilingDenial ??
        (multipleModelSelections === null ? providerSendBlockReason : null)));
  const targetKey = composerTargetKey(composerDraftTarget);
  const composerSendHeld = useComposerSendHeld(targetKey);
  const quickReplyThreadKey = typeof composerDraftTarget === "string" ? null : targetKey;
  const readQuickReplyBlockReason = useStableCallback(
    () =>
      commonSendBlockReason ??
      runtimeModeCeilingDenial ??
      providerSendBlockReason ??
      (composerSendHeld ? gt`Still sending your previous message.` : null) ??
      (hasActiveVoiceInput(targetKey) ? gt`Finish voice input` : null) ??
      (selectedProviderEntry === undefined ? gt`No provider available` : null),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Let the ask use the mounted composer's submission restrictions.
  useLayoutEffect(() => {
    if (quickReplyThreadKey !== null)
      return registerOpenDocketQuickReplyGuard(quickReplyThreadKey, readQuickReplyBlockReason);
  }, [quickReplyThreadKey, readQuickReplyBlockReason]);
  const isSendDisabled = sendDisabledReason !== null;
  const selectedProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const selectedProviderSkills = selectedProviderStatus
    ? resolveProviderSkillsForCwd(selectedProviderStatus, gitCwd)
    : NO_PROVIDER_SKILLS;
  const selectedProviderSlashCommands = selectedProviderStatus
    ? resolveProviderSlashCommandsForCwd(selectedProviderStatus, gitCwd)
    : NO_PROVIDER_SLASH_COMMANDS;
  const { refresh: refreshWorkspaceSnapshotOnTyping, scanning: workspaceSkillsScanning } =
    useProviderWorkspaceSnapshotRefresh({
      environmentId,
      gitCwd,
      instanceId: selectedProviderEntry?.instanceId,
    });

  const selectedPromptEffort = composerProviderState.promptEffort;
  const selectedModelOptionsForDispatch = composerProviderState.modelOptionsForDispatch;
  const selectedModelSelection: ModelSelection = createModelSelection(
    selectedInstanceId,
    selectedModel,
    selectedModelOptionsForDispatch,
  );
  const selectedModelForPicker = selectedModel;
  const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>();
  for (const entry of providerInstanceEntries) {
    modelOptionsByInstance.set(
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModelForPicker : null,
        // A started thread may retain its selected hidden model.
        { keepHiddenSelection: true },
      ),
    );
  }

  const selectedModelForPickerWithCustomFallback = (() => {
    const currentOptions = modelOptionsByInstance.get(selectedInstanceId) ?? [];
    return currentOptions.some((option) => option.slug === selectedModelForPicker)
      ? selectedModelForPicker
      : (normalizeModelSlug(selectedModelForPicker, selectedProvider) ?? selectedModelForPicker);
  })();

  return {
    providerInstanceEntries,
    lockedContinuationGroupKey,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions,
    selectedModel,
    composerProviderState,
    noProviderAvailable,
    providerCatalogPending,
    showProviderUnavailable,
    providerSetupInstanceId,
    compatibleRuntimeMode,
    compatibleRuntimeModeOptions,
    runtimeModeCeilingDenial,
    runtimeModeCeilingFallback,
    providerSendBlockReason,
    sendDisabledReason,
    isSendDisabled,
    selectedProviderSkills,
    selectedProviderSlashCommands,
    refreshWorkspaceSnapshotOnTyping,
    workspaceSkillsScanning,
    selectedModelSupportsAudio:
      selectedProviderStatus?.models.some(
        (model) => model.slug === selectedModel && model.supportsAudioInput === true,
      ) ?? false,
    selectedPromptEffort,
    selectedModelSelection,
    selectedModelForPickerWithCustomFallback,
    modelOptionsByInstance,
    runtimeModeLimits,
    runtimeModeLimitsFor,
  };
}
