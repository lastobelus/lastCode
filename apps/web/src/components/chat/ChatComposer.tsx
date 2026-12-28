import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { recordingFile } from "../files/voiceWaveform";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { handleComposerPaste, routeComposerPaste } from "./handleComposerPaste";
import { wslImagePasteReader } from "./composerFocusRedirect";
import { useActiveComposerDraft } from "./useActiveComposerDraft";
import type { ChatComposerProps } from "./ChatComposer.types";
import { useComposerMediaActions } from "./useComposerMediaActions";
import { useChatComposerProvider } from "./useChatComposerProvider";
import {
  useComposerAttachmentUploads,
  usePersistComposerImages,
} from "./useComposerAttachmentPersistence";
import { useComposerPlainTextPaste, consumePasteAsTextShortcut } from "./useComposerPlainTextPaste";
import { useComposerFolders } from "./useComposerFolders";
import { useComposerCompactLayout } from "./useComposerCompactLayout";
import { cancelComposerFrame, useComposerMobileFocus } from "./useComposerMobileFocus";
import { useChatComposerSubmit } from "./useChatComposerSubmit";
import { syncComposerPromptContexts } from "./syncComposerPromptContexts";
import { applyComposerMenuSelection } from "./applyComposerMenuSelection";
import { VoiceInputSetup } from "./VoiceInputSetup";
import { insertAttachmentReferencesForDraft } from "./composerAttachmentReferences";
import type { ComposerAttachmentInsertion } from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { runtimeModeConfig } from "./runtimeModeConfig";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import {
  importPastedComposerText,
  type PastedComposerClipboard,
  readPastedComposerClipboard,
  readPastedPlainText,
} from "../composerInlineTokenPaste";
import {
  createPendingUserInputVoicePersistentDraft,
  hasActiveVoiceInputForQuestionRequest,
  trackPendingUserInputRequest,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { EnvironmentRequestInvalidError } from "@t3tools/contracts/environmentHttp";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import * as Schema from "effect/Schema";
import {
  detectPastedSecrets,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  secretRequestFailureMessage,
  type PastedSecretSource,
} from "@t3tools/client-runtime/secret-request";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { openDocketReplyBanner } from "~/lastcode/openDocket/OpenDocketReply";
import { isTriggerAtPromptStart, serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import {
  lazy,
  memo,
  Suspense,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { createPortal, flushSync } from "react-dom";
import {
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  composerSubmissionIntentForKey,
  sendAndNextChordMeanings,
  detectComposerTrigger,
  formatAssistantCitationForComposer,
  isComposerMenuShown,
  extendReplacementRangeForTrailingSpace,
  replaceTextRange,
} from "../../composer-logic";
import { DEFAULT_COMPOSER_PLACEHOLDER } from "../../composerPlaceholder";
import { deriveComposerSendState } from "../ChatView.logic";
import {
  dataTransferHasComposerMention,
  makeComposerMentionDragHandlers,
} from "./composerMentionDrag";
import {
  isInsideCollapsedComposerControls,
  isInsideRestingComposerControlScope,
  markOpenToEffort,
  markOpenToPermissions,
} from "./composerEventScope";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  composerDraftHasNonPromptContent,
  composerDraftHasUserContent,
  composerTargetKey,
  isFollowUpDraft,
  markFollowUpDraft,
  readComposerDraftPrompt,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../../threadRoutes";
import { ComposerStashBadge } from "./ComposerStashBadge";
import { ComposerStashMenu } from "./ComposerStashMenu";
import { useComposerTriggerState } from "./useComposerTriggerState";
import { useComposerMenuItems } from "./useComposerMenuItems";
import { useComposerMultilinePrompt } from "./useComposerMultilinePrompt";
import { useRetainedContextPayloads } from "./composerContextUndo";
import { isQueuedFileAttachment } from "./queuedMessageEdit";
import { ComposerBanner } from "./ComposerBanner";
import { ReadAloudBar } from "./ReadAloudBar";
import { composerMainSurfaceClassName } from "./ComposerSurface";
import { CollapsedComposerPromptPreview } from "./CollapsedComposerPromptPreview";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  classifyComposerAttachmentFile,
  composerOtherFilesForPresentation,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  isPreviewableComposerVideo,
} from "./composerAttachmentFiles";
import {
  releaseAttachmentUpload,
  releaseDraftAttachment,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { attachmentUploadBlockReason } from "../../lib/attachmentUploadState";
import { useDictationShortcut } from "../../speech/useDictationShortcut";
import { useDictationSubmissionShortcut } from "../../speech/useDictationSubmissionShortcut";
import {
  useEnvironmentSpeechInput,
  type VoiceInputPersistentDraft,
} from "../../speech/useEnvironmentSpeechInput";
import {
  ComposerDictationLevelPill,
  ComposerSpeechControls,
  ComposerSpeechNotice,
} from "./ComposerSpeechButton";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { shortcutLabelForCommand } from "../../keybindings";
import { type TerminalContextSelection } from "../../lib/terminalContext";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import {
  type ComposerPromptEditorProps,
  type ComposerCitationCommentRequest,
  type ComposerPromptEditorHandle,
  ComposerPromptEditorTiptap as ComposerPromptEditor,
} from "../ComposerPromptEditorTiptap";
import {
  ComposerContextActionsContext,
  composerContextRecordsFromDraft,
} from "../composerContextPresentation";
import {
  collectInlineContextIds,
  type ComposerContextReference,
  ensureInlineContextReferences,
  formatInlineContextReference,
  insertInlineContextReference,
  inlineContextReferenceReplacement,
  leadingBoundary,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  reviewCommentContextReference,
  terminalContextReference,
  threadContextReference,
} from "~/lib/composerContextRecords";
import { useThreadContextDrop, threadContextDropTargetProps } from "./threadContextDrag";
import { droppedThreadContextRecord } from "./threadContextDrop.logic";
import { readUnavailableThreadReference } from "~/lib/composerThreadReferences";
import { threadContextAttachment } from "~/lib/threadContextAttachment";
import { importComposerThreadAttachment } from "./composerThreadImport";
import { readThreadShell } from "~/state/entities";
import {
  type ComposerCommandItem,
  ComposerCommandMenu,
  composerSuggestionOptionId,
} from "./ComposerCommandMenu";
import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
  ComposerQueuedAttachmentRow,
  ComposerRestingImagePreviews,
} from "./ComposerAttachmentStrip";
import {
  CollapsedComposerStopAction,
  ComposerPrimaryActions,
  type ComposerStopHandle,
} from "./ComposerPrimaryActions";
import { ComposerFooterPrimaryActions } from "./ComposerFooterControls";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { resolveComposerMenuActiveItemId } from "./composerMenuHighlight";
import { buildPullRequestReferenceContext } from "../pullRequest/pullRequestDetail.logic";
import { getComposerReasoningStep } from "./composerProviderState";
import { readPromptUltrathink } from "./TraitsPicker";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import {
  getComposerPromptLengthValidationMessage,
  getComposerSubmissionValidationMessage,
  isComposerSubmissionBlocked,
} from "./composerSubmission";
import { ComposerPromptLengthValidation } from "./ComposerPromptLengthValidation";
import { pendingDraftWork } from "./pendingDraftWork";
import { toastManager } from "../ui/toast";

import { ArrowRightIcon, BuildingIcon, PlayIcon, ReplyIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { assistantCitationLabel } from "@t3tools/shared/assistantCitations";
import { openAssistantCitation, sideChatParentId } from "../../lib/assistantCitationNavigation";
import { Button } from "../ui/button";
import { closeOpenPopups } from "../ui/open-popups";
import { Spinner } from "../ui/spinner";
import { useComposerPromptSnippets } from "~/lastcode/prompts/useComposerPromptSnippets";
import { type ComposerPromptHistoryPosition } from "./composerPromptHistory";
import {
  composerRunsDraftLocally,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { AttachmentAddition } from "@t3tools/client-runtime/state/attachments";
import { parseCodexFeedbackCommand } from "@t3tools/client-runtime/state/threads";
import {
  providerSkillHasFile,
  providerSkillInstructions,
} from "@t3tools/client-runtime/providerSkills";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Kbd } from "../ui/kbd";
import { fillPendingSecretRequest } from "./SecretRequestCard";
import { appendPendingKeys, getPendingKeys, isPendingKey, usePendingKeys } from "./pendingKeys";
import { PastedSecretChips } from "./PastedSecretChips";
import { AddSecretDialog } from "./AddSecretDialog";
import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useHasSoftwareKeyboard,
  useSoftwareKeyboardOpen,
} from "../../hooks/useSoftwareKeyboardOpen";
import { useStableCallback } from "../../hooks/useStableCallback";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { readHostEnvironmentId } from "../../state/primaryEnvironment";
import {
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
} from "../../state/session";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useComposerRestingTransition } from "./useComposerRestingTransition";
import {
  ComposerCommandMenuLayer,
  DeferredComposerCommandMenuLayer,
} from "./ComposerCommandMenuLayer";
import { useRestingComposerControlsLayout } from "./useRestingComposerControlsLayout";
import { RuntimeModeLimitsTargetContext } from "../../state/runtimeModeLimits";
import { useComposerImageGroups } from "./useComposerImageGroups";
import { useComposerStash } from "./useComposerStash";
import { useComposerContextImport } from "./useComposerContextImport";
import {
  useComposerAttachmentIntake,
  type LocalFilePathFallbackEntry,
} from "./useComposerAttachmentIntake";
import {
  canFallbackLocalFileToPath,
  folderDropTarget,
  resolveLocalFilePath,
  type FolderDropTarget,
} from "./folderDrop";
import {
  cancelHeldComposerSend,
  countPreparingComposerImages,
  invalidatePendingSubmit,
  useComposerSendHeld,
  usePreparingComposerImages,
  useSubmitAfterPreparingImages,
} from "./preparingComposerImages";
import { HELD_COMPOSER_SEND_BANNER_ID } from "./ComposerHeldSendBanner";
import { ComposerControlsBar } from "./ComposerControlsBar";
import { composerCommandKeyHandler } from "./composerCommandKey";
import { promptSuggestionToAccept, usePromptSuggestion } from "./usePromptSuggestion";
import { useFreshSessionArmed } from "./freshSessionArms";

export type { ChatComposerHandle, ChatComposerProps } from "./ChatComposer.types";

const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);

const LazyComposerAddProviderDialog = lazy(() =>
  import("./ComposerAddProviderDialog").then((module) => ({
    default: module.ComposerAddProviderDialog,
  })),
);

function createComposerCitationVoiceDraft(input: {
  readonly label: string | null;
  readonly composerDraftTarget: Parameters<typeof readComposerDraftPrompt>[0];
  readonly composerDraftTargetKey: string;
  readonly questionAttachmentTarget: string | null;
  readonly questionVoicePersistentDraft: VoiceInputPersistentDraft | undefined;
  readonly openDraftRoute: () => void;
}) {
  const {
    label,
    composerDraftTarget,
    composerDraftTargetKey,
    questionAttachmentTarget,
    questionVoicePersistentDraft,
    openDraftRoute,
  } = input;
  if (questionAttachmentTarget) {
    if (!questionVoicePersistentDraft) return undefined;
    return {
      ownerScope: questionAttachmentTarget,
      label,
      readPrompt: questionVoicePersistentDraft.readStoredText,
      commitPrompt: questionVoicePersistentDraft.commitStoredText,
      open: questionVoicePersistentDraft.open,
    };
  }
  return {
    ownerScope: composerDraftTargetKey,
    label,
    readPrompt: () => readComposerDraftPrompt(composerDraftTarget),
    commitPrompt: (nextPrompt: string) => {
      const live = resolveLiveComposerDraftTarget(composerDraftTarget);
      if (live !== null) useComposerDraftStore.getState().setPrompt(live, nextPrompt);
    },
    open: openDraftRoute,
  };
}

export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const gt = useGT();
  const m = useMessages();
  const {
    composerDraftTarget,
    environmentId,
    canOperateThread,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    supportsQuestionAttachments,
    maxFileAttachmentBytes,
    indirectUploadRoute,
    routeKind,
    routeThreadRef,
    draftId,
    multipleModelSelections,
    supportsMultipleModels,
    onMultipleModelSelectionsChange: setMultipleModelSelections,
    activeThreadId,
    activeThread,
    activeThreadRuns,
    readPromptHistory,
    forceExpandedOnMobile,
    projectSelectionRequired,
    phase,
    forceQueue = false,
    canInterrupt,
    isSendBusy,
    canResume,
    isRevertingCheckpoint = false,
    isPreparingWorktree,
    canSteer,
    environmentUnavailable,
    pendingApprovals,
    respondingRequestIds,
    lockedProvider,
    activeThreadModelSelection,
    reportedModelSelection,
    activeProjectId,
    projectName,
    compactThreadUnavailable,
    compactDisabled,
    resolvedTheme,
    settings,
    keybindings,
    getShortcutContext,
    terminalOpen,
    gitCwd,
    pullRequestProjectId,
    pullRequestRepository,
    threadPullRequests,
    onComposerOverlayHeightChange,
    threadAnnotationsSupported,
    promptRef,
    composerRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onCompactContext,
    onSend,
    onSteerNextQueuedMessage,
    threadOwesWork,
    captureDetachedSend,
    onResume,
    onInterrupt,
    onSelectActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    onDismissActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
    onChangeActivePendingUserInputCustomAnswer,
    onProviderModelSelect,
    onOpenProviderSetup,
    getModelDisabledReason,
    handleRuntimeModeChange,
    focusComposer,
    scheduleComposerFocus,
    setThreadError,
    onExpandImage,
    onFileOpen,
    onOpenThreadAnnotation,
    editingQueuedAttachments,
    onRemoveEditingQueuedAttachment,
    onRestoreEditingQueuedAttachment,
    canMoveEditingQueuedMessageToStash,
    onMoveEditingQueuedMessageToStash,
  } = props;
  const {
    activePendingResolvedAnswers,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    composerDraftTargetKey,
    heldRequestIds,
    onTypingGuardDraftChange,
    onTypingGuardFocus,
    onTypingGuardBlur,
    onTypingGuardSend,
    activePendingApproval,
    pendingUserInputs,
    activePendingProgress,
    activePendingIsResponding,
    isLiteralPendingAnswer,
    composerDraft,
    composerDraftTargetKeyRef,
    questionAttachmentTarget,
    activeEditingQueuedAttachments,
    activeRemovedEditingQueuedAttachments,
    attachmentDraftTarget,
    attachmentDraft,
    attachmentTargetKey,
    attachmentTargetKeyRef,
    composerMountedRef,
  } = useActiveComposerDraft(props);
  const committedComposerDraftTargetRef = useRef(composerDraftTarget);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed draft target for citation saves
  useLayoutEffect(() => {
    committedComposerDraftTargetRef.current = composerDraftTarget;
  });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const applyThreadModelPick = useApplyThreadModelPick();
  const isEditingQueuedMessage = editingQueuedAttachments !== null;
  const queuedTiles = activeEditingQueuedAttachments?.filter(
    ({ attachment, contextIds }) =>
      !contextIds?.length ||
      !isQueuedFileAttachment(attachment) ||
      voiceMessageDuration(attachment) === null,
  );
  const questionRequest = pendingUserInputs[0];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the question for detached voice input
  useLayoutEffect(() => {
    if (!activeThreadId || !questionRequest) return;
    trackPendingUserInputRequest(environmentId, activeThreadId, questionRequest.requestId);
  }, [activeThreadId, environmentId, questionRequest]);
  const questionPreparations = useQuestionAttachmentPreparation((state) => state.counts);
  const prompt = composerDraft.prompt;
  const composerImages = attachmentDraft.images;
  const composerFiles = attachmentDraft.files;
  const inlineFileIdSet = (() => {
    if (questionAttachmentTarget || composerFiles.length === 0) return new Set<string>();
    const contextIds = new Set(collectInlineContextIds(prompt));
    return new Set(
      composerFiles
        .filter((file) => contextIds.has(toKindScopedComposerContextId("file", file.id)))
        .map((file) => file.id),
    );
  })();
  const composerVideos = composerFiles.filter((file) =>
    isPreviewableComposerVideo(file, environmentId),
  );
  const composerOtherFiles = composerOtherFilesForPresentation(
    composerFiles,
    environmentId,
    inlineFileIdSet,
  );
  const composerTerminalContexts = composerDraft.terminalContexts;
  const composerPreviewAnnotations = composerDraft.previewAnnotations;
  const composerReviewComments = composerDraft.reviewComments;
  const composerThreadContexts = attachmentDraft.threadContexts;
  const composerEnvironmentContexts = composerDraft.environmentContexts;
  const {
    pendingSnapShotAnimations,
    pendingSnapShotIds,
    uncommittedSnapShotIds,
    standaloneComposerImages,
  } = useComposerImageGroups(attachmentDraftTarget, composerImages, composerPreviewAnnotations);
  const allPreparingComposerImages = usePreparingComposerImages(attachmentTargetKey);
  const preparingComposerImages = allPreparingComposerImages.filter((image) => !image.hidden);
  // A message send waits for these itself; an answer waits in the composer below.
  const messageHasPreparingImages =
    questionAttachmentTarget === null && allPreparingComposerImages.length > 0;
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSend = () => cancelHeldComposerSend(composerDraftTargetKey);
  const handleMultipleModelSelectionsChangeStable = useStableCallback(
    (next: React.SetStateAction<ReadonlyArray<ModelSelection> | null>) => {
      cancelHeldSend();
      setMultipleModelSelections(next);
    },
  );
  const nonPersistedComposerImageIds = attachmentDraft.nonPersistedImageIds;
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const {
    composerContextActions,
    previewFile,
    setPreviewFileId,
    copyComposerSnapshotStable,
    saveComposerImageEditStable,
    buildContextClipboardFragmentStable,
  } = useComposerMediaActions(props, {
    composerDraft,
    attachmentDraft,
    attachmentDraftTarget,
    activeEditingQueuedAttachments,
    uploadsByImageId,
    editingBlocked: Boolean(questionAttachmentTarget && activePendingIsResponding),
  });
  const composerContextRecords = composerContextRecordsFromDraft({
    terminalContexts: composerTerminalContexts,
    reviewComments: composerReviewComments,
    previewAnnotations: composerPreviewAnnotations,
    threadContexts: composerThreadContexts,
    environmentContexts: composerEnvironmentContexts,
    images: composerImages,
    files: composerFiles,
    existingAttachments: activeEditingQueuedAttachments ?? undefined,
    environmentId,
    uploadsByImageId,
  });
  const needsReattachFileCount = composerFiles.filter(composerFileNeedsReattach).length;
  const fileStagingLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
  });
  const fileCapabilityBlockReason = fileAttachmentCapabilityBlockReason(
    {
      files: composerFiles,
      environmentId,
      attachmentUploadsCapabilityKnown,
      supportsAttachmentUploads,
      maxFileAttachmentBytes,
      indirectRoute: indirectUploadRoute,
    },
    m,
  );
  const [keys, setPendingKeys] = usePendingKeys(composerDraftTargetKey, attachmentTargetKey);
  const [addingSecret, setAddingSecret] = useState<{
    readonly targetKey: string;
    readonly takenNames: readonly string[];
    readonly insertAt: { readonly prompt: string; readonly at: number };
  } | null>(null);
  // The dialog belongs to the draft it opened for; switching threads or to a question's draft closes it.
  if (addingSecret !== null && addingSecret.targetKey !== attachmentTargetKey) {
    setAddingSecret(null);
  }
  /** `at` is where the key goes: the caret, or where `/secret` was typed. */
  const startAddingSecret = (at: number) =>
    setAddingSecret({
      targetKey: attachmentTargetKey,
      takenNames: [
        ...pastedSecretReferenceFiles(promptRef.current).map((ref) => ref.name),
        ...keys.map((key) => key.name),
      ],
      insertAt: { prompt: promptRef.current, at },
    });
  const savedNames = keys.length
    ? pastedSecretReferenceFiles(activePendingProgress?.customAnswer ?? prompt).map(
        (ref) => ref.name,
      )
    : [];
  const names = new Set(savedNames);
  const duplicateNames = keys.some((key) => {
    if (names.has(key.name)) return true;
    names.add(key.name);
    return false;
  });
  const supportsPastedSecretFiles = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.pastedSecretFiles === true,
  );
  const permitted = useAtomValue(serverEnvironment.storePastedSecret.permissionAtom(environmentId));
  const canStorePastedSecrets = canOperateThread && permitted && supportsPastedSecretFiles;
  const requiresSelections =
    activePendingProgress?.activeQuestion?.multiSelect === true &&
    activePendingProgress.activeQuestion.required === true &&
    activePendingProgress.activeQuestion.minSelections !== undefined;
  const storeKey = useAtomCommand(serverEnvironment.storePastedSecret, {
    label: "store pasted secret",
    // Failure causes can contain the key.
    reportFailure: false,
    reportDefect: false,
  });
  const [savingKeys, setSavingKeys] = useState(false);
  const savingRef = useRef(false);
  const attachmentBlockReason =
    (keys.length
      ? duplicateNames
        ? gt`Resolve duplicate key names before sending.`
        : gt`Secure or remove pending keys before sending.`
      : null) ??
    (questionAttachmentTarget &&
    !supportsQuestionAttachments &&
    (composerImages.length > 0 || composerFiles.length > 0)
      ? gt`Update this server to send files with question answers`
      : null) ??
    fileCapabilityBlockReason ??
    (supportsAttachmentUploads
      ? needsReattachFileCount > 0
        ? needsReattachFileCount === 1
          ? gt`Attach the interrupted file again or remove it`
          : gt`Attach the interrupted files again or remove them`
        : // A plain send waits for its uploads. Answers and approval redirects need them first.
          questionAttachmentTarget ||
            pendingApprovals.some((approval) => !heldRequestIds.has(approval.requestId))
          ? attachmentUploadBlockReason(
              {
                imageIds: [...composerImages, ...composerFiles].map((attachment) => attachment.id),
                uploadsByImageId,
                environmentId,
              },
              m,
            )
          : null
      : null);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const removeComposerDraftImage = useComposerDraftStore((store) => store.removeImage);
  const addComposerDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const removeComposerDraftFile = useComposerDraftStore((store) => store.removeFile);
  const insertComposerDraftTerminalContext = useComposerDraftStore(
    (store) => store.insertTerminalContext,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setComposerDraftReplyTo = useComposerDraftStore((store) => store.setReplyTo);
  const navigate = useNavigate();

  useComposerAttachmentUploads({
    environmentId,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    canOperateThread,
    maxFileAttachmentBytes,
    attachmentDraftTarget,
    composerImages,
    composerFiles,
  });

  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const managedPolicy = useManagedPolicy(environmentId);
  const canAddProvider =
    canManageProviders && managedPolicy?.limits?.providers?.allowedDrivers?.length !== 0;
  // One object per open, so a late close from an earlier wizard cannot clear a newer one.
  const [addProviderRequest, setAddProviderRequest] = useState<{
    environmentId: EnvironmentId;
  } | null>(null);
  const openAddProvider = useStableCallback(() => setAddProviderRequest({ environmentId }));

  const {
    providerInstanceEntries,
    lockedContinuationGroupKey,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    selectedModelSupportsAudio,
    composerModelOptions,
    selectedModel,
    composerProviderState,
    noProviderAvailable,
    providerCatalogPending,
    showProviderUnavailable,
    providerSetupInstanceId,
    compatibleRuntimeMode,
    compatibleRuntimeModeOptions,
    runtimeModeCeilingFallback,
    runtimeModeCeilingDenial,
    providerSendBlockReason,
    sendDisabledReason,
    isSendDisabled,
    selectedProviderSkills,
    selectedProviderSlashCommands,
    refreshWorkspaceSnapshotOnTyping,
    workspaceSkillsScanning,
    selectedPromptEffort,
    selectedModelSelection,
    selectedModelForPickerWithCustomFallback,
    modelOptionsByInstance,
    runtimeModeLimits,
    runtimeModeLimitsFor,
  } = useChatComposerProvider(props, {
    answeringQuestion: Boolean(activePendingProgress),
    attachmentBlockReason,
    prompt,
  });

  const [composerCursor, setComposerCursor] = useState(() => {
    const value = isLiteralPendingAnswer ? (activePendingProgress?.customAnswer ?? prompt) : prompt;
    return value.length;
  });
  const {
    trigger: composerTrigger,
    setTrigger: setComposerTrigger,
    editTrigger: editComposerTrigger,
    followCaret: followComposerCaret,
    resolveTrigger: resolveComposerTrigger,
    settleTrigger: settleComposerTrigger,
    dismissTrigger: dismissComposerTrigger,
    resetTrigger: resetComposerTrigger,
  } = useComposerTriggerState(() =>
    isLiteralPendingAnswer ? null : detectComposerTrigger(prompt, prompt.length),
  );
  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const composerSuggestionId = useId();
  const composerSuggestionListId = `${composerSuggestionId}-${encodeURIComponent(draftId ?? activeThreadId ?? "new")}-suggestions`;
  const promptHistoryPositionRef = useRef<{
    targetKey: string;
    position: ComposerPromptHistoryPosition;
  } | null>(null);
  const pendingPromptHistoryRef = useRef<{ targetKey: string } | null>(null);
  const [composerHighlightedSearchKey, setComposerHighlightedSearchKey] = useState<string | null>(
    null,
  );
  const [isDragOverComposer, setIsDragOverComposer] = useState(false);
  const [isComposerModelPickerOpen, setIsComposerModelPickerOpen] = useState(false);
  const isMobileViewport = useMediaQuery("max-sm");
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const [composerSubmissionError, setComposerSubmissionError] = useState<string | null>(null);
  const [composerMenuAnchor, setComposerMenuAnchor] = useState<HTMLDivElement | null>(null);
  const [hasWrappedPrompt, observeWrappedPrompt] = useComposerMultilinePrompt();
  const hasMultilinePrompt = prompt.includes("\n") || hasWrappedPrompt;
  // A pending question stays expanded: its card moves into the banner dock,
  // so collapsing would leave the surface empty and squashed beneath it.
  const isComposerCollapsedMobile =
    isMobileViewport &&
    keys.length === 0 &&
    !forceExpandedOnMobile &&
    !isComposerFocused &&
    !hasMultilinePrompt &&
    pendingUserInputs.length === 0;

  const composerEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const footerStopRef = useRef<ComposerStopHandle>(null);
  const collapsedStopRef = useRef<ComposerStopHandle>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerAttachInputRef = useRef<HTMLInputElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const providerInputRejectedRef = useRef(false);
  const composerSelectLockRef = useRef(false);
  const composerMenuItemsRef = useRef<ComposerCommandItem[]>([]);
  const activeComposerMenuItemRef = useRef<ComposerCommandItem | null>(null);
  const {
    composerBlurFrameRef,
    expandMobileComposer,
    expandMobileComposerStable,
    scheduleComposerCollapseCheck,
    blurMobileComposerAfterSend,
  } = useComposerMobileFocus({
    composerFormRef,
    composerEditorRef,
    composerSurfaceRef,
    setIsComposerFocused,
    isMobileViewport,
    isSoftwareKeyboardOpen,
    activePendingUserInputRequestId: pendingUserInputs[0]?.requestId ?? null,
  });
  const pendingThreadImportsRef = useRef<Map<string, number>>(new Map());
  const isRevertingCheckpointRef = useRef(isRevertingCheckpoint);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed checkpoint revert flag to a ref read by async handlers
  useLayoutEffect(() => {
    isRevertingCheckpointRef.current = isRevertingCheckpoint;
  });

  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const hiddenThreadRef = useRef(hiddenThread);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed visibility flag so background KeepAlive dictation does not steal focus
  useLayoutEffect(() => {
    hiddenThreadRef.current = hiddenThread;
  });
  const pasteAsTextShortcutUntilRef = useComposerPlainTextPaste(composerFormRef, backgroundThread);

  const composerSendState = deriveComposerSendState({
    prompt,
    imageCount: composerImages.length + composerFiles.length,
    existingAttachmentCount: editingQueuedAttachments?.length ?? 0,
    terminalContexts: composerTerminalContexts,
    elementContextCount:
      composerPreviewAnnotations.length +
      composerReviewComments.length +
      composerThreadContexts.length +
      composerEnvironmentContexts.length,
  });
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const slashCommandAtPromptStart =
    composerTrigger?.kind === "slash-command" &&
    isTriggerAtPromptStart(
      activePendingProgress ? activePendingProgress.customAnswer : prompt,
      composerTrigger,
    );
  const compactSlashCommandAvailable =
    composerTrigger?.kind === "slash-command" &&
    !compactThreadUnavailable &&
    prompt.slice(composerTrigger.rangeEnd).trim() === "" &&
    composerImages.length + composerFiles.length === 0 &&
    composerDraft.persistedAttachments.length === 0 &&
    composerTerminalContexts.length === 0 &&
    composerPreviewAnnotations.length === 0 &&
    composerReviewComments.length === 0;
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const {
    items: composerMenuItems,
    settledTrigger: settledComposerTrigger,
    isLoading: isComposerMenuLoading,
    emptyState: composerMenuEmptyState,
    searchStatus: composerMenuSearchStatus,
  } = useComposerMenuItems({
    composerTrigger,
    environmentId,
    linkedEnvironments,
    gitCwd,
    activeThreadId,
    pullRequestProjectId,
    pullRequestRepository,
    threadPullRequests,
    sideChatAvailable: props.sideChatAvailable === true,
    sideChatDisabledReason: props.sideChatDisabledReason ?? null,
    forkAvailable: props.onForkLatest !== undefined,
    secretAvailable: canStorePastedSecrets && !requiresSelections,
    freshSessionAvailable: props.onFreshSession !== undefined,
    threadAnnotationsSupported,
    compactSlashCommandAvailable,
    slashCommandAtPromptStart,
    selectedProvider,
    selectedProviderSkills:
      composerTrigger &&
      (activePendingProgress?.customAnswer ?? prompt)[composerTrigger.rangeStart] === ":"
        ? selectedProviderSkills.filter(providerSkillHasFile)
        : selectedProviderSkills,
    selectedProviderSlashCommands,
    showSkillsInSlashMenu: settings.showSkillsInSlashMenu,
    workspaceSkillsScanning,
    questionAttachmentTarget,
    modelMentions: { instanceEntries: providerInstanceEntries, modelOptionsByInstance },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- search results from the server decide whether text typed past a space is still a name
  useLayoutEffect(() => {
    if (settledComposerTrigger !== composerTrigger) {
      settleComposerTrigger(composerTrigger, settledComposerTrigger);
    }
  });
  const composerMenuOpen = isComposerMenuShown(composerTrigger, composerMenuItems.length);
  const composerMenuSearchKey = composerTrigger
    ? `${composerSuggestionListId}:${composerTrigger.kind}:${composerTrigger.query.trim().toLowerCase()}`
    : null;
  const activeComposerMenuItemId = resolveComposerMenuActiveItemId({
    items: composerMenuItems,
    highlightedItemId: composerHighlightedItemId,
    currentSearchKey: composerMenuSearchKey,
    highlightedSearchKey: composerHighlightedSearchKey,
  });
  const activeComposerMenuItem =
    composerMenuItems.find((item) => item.id === activeComposerMenuItemId) ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed composer menu state to refs read by editor key handlers
  useLayoutEffect(() => {
    composerMenuItemsRef.current = composerMenuItems;
    activeComposerMenuItemRef.current = activeComposerMenuItem;
  });

  const isComposerApprovalState = activePendingApproval !== null;
  // A send declines the approvals shown here to redirect the agent, so it steers the waiting
  // turn instead of queueing behind it. Approvals the typing guard holds stay unseen and pending.
  const followUpBehavior = pendingApprovals.some(
    (approval) => !heldRequestIds.has(approval.requestId),
  )
    ? "steer"
    : settings.followUpBehavior;
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const isChoiceOnlyPendingQuestion =
    activePendingProgress?.activeQuestion?.allowCustomAnswer === false;
  const showComposerTopDrawer = pendingUserInputs.length > 0;
  const showCollapsedMobilePromptRow = isComposerCollapsedMobile;
  const showComposerAttachAction =
    fileStagingLimit !== null &&
    (!activePendingProgress ||
      (supportsQuestionAttachments &&
        activePendingProgress.activeQuestion?.allowCustomAnswer !== false));
  const composerFooterHasWideActions = activePendingProgress !== null;

  const editPromptFromTraits = (edit: (prompt: string) => string) => {
    const currentPrompt = getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = edit(currentPrompt);
    if (nextPrompt === currentPrompt) return;
    if (nextPrompt === promptRef.current) {
      scheduleComposerFocus();
      return;
    }
    promptRef.current = nextPrompt;
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    setComposerCursor(nextPrompt.length);
    setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
    scheduleComposerFocus();
  };
  const editPromptFromTraitsStable = useStableCallback(editPromptFromTraits);
  const promptUltrathink = readPromptUltrathink(prompt);

  const [inlineRestingControlsHost, setInlineRestingControlsHost] = useState<HTMLDivElement | null>(
    null,
  );
  const {
    controlsRef: restingComposerControlsRef,
    attachControls: attachRestingComposerControls,
    hiddenBlockCount: restingControlsHiddenBlockCount,
    iconOnlyBlockCount: restingControlsIconOnlyBlockCount,
    controlsVisible: restingControlsVisible,
  } = useRestingComposerControlsLayout(inlineRestingControlsHost);
  const {
    attachControls: attachExpandedComposerControls,
    hiddenBlockCount: expandedControlsHiddenBlockCount,
    iconOnlyBlockCount: expandedControlsIconOnlyBlockCount,
  } = useRestingComposerControlsLayout(null, true);
  const hasMessageToSend = composerSendState.hasSendableContent || messageHasPreparingImages;
  const showResumeAction =
    canResume &&
    !composerDraftHasUserContent(composerDraft) &&
    !messageHasPreparingImages &&
    !isEditingQueuedMessage;
  const collapsedComposerPrimaryActionDisabled =
    phase === "running" ||
    isSendBusy ||
    composerSendHeld ||
    isSendDisabled ||
    noProviderAvailable ||
    projectSelectionRequired ||
    environmentUnavailable !== null ||
    (!hasMessageToSend && !showResumeAction);
  const collapsedComposerPrimaryActionLabel = composerSendHeld
    ? gt`Sending when ready`
    : showResumeAction
      ? gt`Resume thread`
      : props.resumeCompactionTokens !== null && !props.keepFullHistory
        ? gt`Open composer to compact and send`
        : gt`Send message`;
  const showMobilePendingAnswerActions =
    isMobileViewport && !isComposerCollapsedMobile && activePendingProgress !== null;

  const setPrompt = (nextPrompt: string) => {
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
  };

  const addComposerImage = (image: ComposerImageAttachment, addition?: AttachmentAddition) =>
    addComposerDraftImages(attachmentDraftTarget, [image], addition ? { addition } : undefined);

  const addComposerImagesToDraft = (
    images: ComposerImageAttachment[],
    addition?: AttachmentAddition,
  ) => addComposerDraftImages(attachmentDraftTarget, images, addition ? { addition } : undefined);

  const addComposerFilesToDraft = (
    files: ComposerFileAttachment[],
    options?: { readonly allowDuplicates?: boolean; readonly addition?: AttachmentAddition },
  ) =>
    addComposerDraftFiles(attachmentDraftTarget, files, {
      ...options,
      appendReference: questionAttachmentTarget === null,
    });

  const removeComposerImageFromDraft = (imageId: string) => {
    if (questionAttachmentTarget && activePendingIsResponding) return;
    releaseAttachmentUpload(imageId);
    removeComposerDraftImage(attachmentDraftTarget, imageId);
  };

  const removeComposerFileFromDraft = (fileId: string) => {
    if (questionAttachmentTarget && activePendingIsResponding) return;
    // Hydrated uploads use persisted attachment ids, not queue keys.
    const file = composerFilesRef.current.find((candidate) => candidate.id === fileId);
    if (file) {
      releaseDraftAttachment(file);
    } else {
      releaseAttachmentUpload(fileId);
    }
    removeComposerDraftFile(attachmentDraftTarget, fileId);
  };

  const addComposerDraftReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const addComposerDraftThreadContexts = useComposerDraftStore((store) => store.addThreadContexts);
  const setComposerDraftThreadContexts = useComposerDraftStore((store) => store.setThreadContexts);
  const addComposerDraftEnvironmentContexts = useComposerDraftStore(
    (store) => store.addEnvironmentContexts,
  );
  const setComposerDraftEnvironmentContexts = useComposerDraftStore(
    (store) => store.setEnvironmentContexts,
  );
  const {
    loadThreadTranscript,
    countReservedAttachments,
    countReservedAttachmentsStable,
    importContextRecords,
    importContextFragment,
    importContextFragmentStable,
  } = useComposerContextImport({
    environmentId,
    activeThread,
    activeThreadId,
    composerDraftTarget,
    attachmentDraftTarget,
    attachmentTargetKey,
    questionAttachmentTarget,
    pendingUserInputs,
    composerContextRecords,
    composerImages,
    pendingThreadImportsRef,
    addComposerFilesToDraft,
    removedQueuedAttachments: activeRemovedEditingQueuedAttachments,
    onRestoreQueuedAttachment: onRestoreEditingQueuedAttachment,
  });

  const answeringPendingQuestion = activePendingProgress !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the shared prompt ref in step with the committed draft prompt for imperative handlers
  useEffect(() => {
    if (isLiteralPendingAnswer) return;
    // A handoff can fill an empty draft after the composer mounted and took focus; its caret
    // belongs after that text, not at the start where the empty draft left it.
    if (!answeringPendingQuestion && promptRef.current === "" && prompt !== "") {
      setComposerCursor(prompt.length);
      resetComposerTrigger(detectComposerTrigger(prompt, prompt.length));
    }
    promptRef.current = prompt;
  }, [answeringPendingQuestion, isLiteralPendingAnswer, prompt, promptRef, resetComposerTrigger]);
  const [cursorClampedFor, setCursorClampedFor] = useState({ prompt, isLiteralPendingAnswer });
  if (
    cursorClampedFor.prompt !== prompt ||
    cursorClampedFor.isLiteralPendingAnswer !== isLiteralPendingAnswer
  ) {
    setCursorClampedFor({ prompt, isLiteralPendingAnswer });
    if (!isLiteralPendingAnswer) {
      setComposerCursor((existing) => Math.max(0, Math.min(prompt.length, existing)));
    }
  }

  if (composerSubmissionError !== null) {
    const nextError = getComposerPromptLengthValidationMessage(prompt, m);
    if (nextError !== composerSubmissionError) {
      setComposerSubmissionError(nextError);
    }
  }

  const providerInputSignature = (promptValue: string) =>
    [
      composerPreviewAnnotations,
      composerReviewComments,
      composerTerminalContexts,
      promptValue,
      selectedModel,
      selectedPromptEffort,
      selectedProvider,
    ] as const;
  const [providerInputSubmissionError, setProviderInputSubmissionError] = useState<{
    readonly message: string;
    readonly inputs: ReturnType<typeof providerInputSignature>;
  } | null>(null);
  if (
    providerInputSubmissionError !== null &&
    providerInputSignature(prompt).some(
      (value, index) => value !== providerInputSubmissionError.inputs[index],
    )
  ) {
    setProviderInputSubmissionError(null);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the shared images ref in step with committed draft images for async handlers
  useEffect(() => {
    composerImagesRef.current = composerImages;
  }, [composerImages, composerImagesRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the shared files ref in step with committed draft files for async handlers
  useEffect(() => {
    composerFilesRef.current = composerFiles;
  }, [composerFiles, composerFilesRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the shared terminal contexts ref in step with committed draft contexts for async handlers
  useEffect(() => {
    composerTerminalContextsRef.current = composerTerminalContexts;
  }, [composerTerminalContexts, composerTerminalContextsRef]);

  // Never stamp the default top-row fallback into state, or stale kept results stick after a new search resolves.
  const keepComposerHighlight =
    composerHighlightedItemId !== null &&
    composerHighlightedSearchKey === composerMenuSearchKey &&
    activeComposerMenuItemId === composerHighlightedItemId;
  if (
    !keepComposerHighlight &&
    (composerHighlightedItemId !== null || composerHighlightedSearchKey !== null)
  ) {
    setComposerHighlightedItemId(null);
    setComposerHighlightedSearchKey(null);
  }

  const lastSyncedPendingInputRef = useRef<{
    requestId: string | null;
    questionId: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the prompt ref and caret to the end when the pending question or its answer changes externally
  useEffect(() => {
    const nextCustomAnswer = activePendingProgress?.customAnswer;
    if (typeof nextCustomAnswer !== "string") {
      if (lastSyncedPendingInputRef.current !== null) {
        promptRef.current = prompt;
        setComposerCursor(prompt.length);
        resetComposerTrigger(detectComposerTrigger(prompt, prompt.length));
      }
      lastSyncedPendingInputRef.current = null;
      return;
    }

    const nextRequestId = activePendingUserInput?.requestId ?? null;
    const nextQuestionId = activePendingProgress?.activeQuestion?.id ?? null;
    const questionChanged =
      lastSyncedPendingInputRef.current?.requestId !== nextRequestId ||
      lastSyncedPendingInputRef.current?.questionId !== nextQuestionId;
    const textChangedExternally = promptRef.current !== nextCustomAnswer;

    lastSyncedPendingInputRef.current = {
      requestId: nextRequestId,
      questionId: nextQuestionId,
    };

    if (!questionChanged && !textChangedExternally) {
      return;
    }

    promptRef.current = nextCustomAnswer;
    setComposerCursor(nextCustomAnswer.length);
    resetComposerTrigger(
      isLiteralPendingAnswer
        ? null
        : detectComposerTrigger(nextCustomAnswer, nextCustomAnswer.length),
    );
    setComposerHighlightedItemId(null);
  }, [
    activePendingProgress?.customAnswer,
    activePendingProgress?.activeQuestion?.id,
    isLiteralPendingAnswer,
    activePendingUserInput?.requestId,
    prompt,
    promptRef,
    resetComposerTrigger,
  ]);

  const composerSessionKey = `${draftId ?? ""}:${activeThreadId ?? ""}:${isLiteralPendingAnswer}`;
  const [shownComposerSessionKey, setShownComposerSessionKey] = useState(composerSessionKey);
  if (shownComposerSessionKey !== composerSessionKey) {
    setShownComposerSessionKey(composerSessionKey);
    setComposerHighlightedItemId(null);
    setComposerHighlightedSearchKey(null);
    setComposerSubmissionError(null);
    setProviderInputSubmissionError(null);
    const pendingAnswer = activePendingProgress?.customAnswer;
    const nextPrompt = typeof pendingAnswer === "string" ? pendingAnswer : prompt;
    setComposerCursor(nextPrompt.length);
    resetComposerTrigger(
      isLiteralPendingAnswer ? null : detectComposerTrigger(nextPrompt, nextPrompt.length),
    );
    setIsDragOverComposer(false);
  }

  const { isComposerPrimaryActionsCompact } = useComposerCompactLayout(
    composerFormRef,
    composerFooterHasWideActions,
  );

  usePersistComposerImages(attachmentDraftTarget, composerImages);
  const retainedContextPayloads = useRetainedContextPayloads(composerDraftTargetKey);

  const onPromptChange: ComposerPromptEditorProps["onChange"] = (
    nextPrompt,
    nextCursor,
    expandedCursor,
    cursorAdjacentToMention,
    contextIds,
    textChanged,
    fromHistory = false,
  ) => {
    refreshWorkspaceSnapshotOnTyping();
    const updateTrigger = () => {
      if (textChanged) {
        editComposerTrigger(nextPrompt, expandedCursor, cursorAdjacentToMention);
      } else {
        followComposerCaret(nextPrompt, expandedCursor, cursorAdjacentToMention);
      }
    };
    if (activePendingProgress?.activeQuestion && pendingUserInputs.length > 0) {
      if (activePendingProgress.activeQuestion.allowCustomAnswer === false) return;
      setComposerCursor(expandedCursor);
      updateTrigger();
      onChangeActivePendingUserInputCustomAnswer(
        activePendingProgress.activeQuestion.id,
        nextPrompt,
        nextCursor,
        expandedCursor,
        cursorAdjacentToMention,
      );
      return;
    }
    onTypingGuardDraftChange();
    if (textChanged) props.onPromptEdit();
    if (textChanged) pendingPromptHistoryRef.current = null;
    promptRef.current = nextPrompt;
    setPrompt(nextPrompt);
    if (promptHistoryPositionRef.current?.position.recalled !== nextPrompt) {
      promptHistoryPositionRef.current = null;
    }
    setComposerCursor(expandedCursor);
    updateTrigger();
    if (contextIds.length !== 0 || composerContextRecords.size !== 0) {
      syncComposerPromptContexts(
        {
          composerDraftTarget,
          attachmentDraftTarget,
          composerDraft,
          attachmentDraft,
          retained: retainedContextPayloads,
          queued: activeEditingQueuedAttachments,
          removed: activeRemovedEditingQueuedAttachments,
          onRemoveEditingQueuedAttachment,
          onRestoreEditingQueuedAttachment,
        },
        contextIds,
        fromHistory,
      );
    }
  };
  const onPromptChangeStable = useStableCallback(onPromptChange);

  const pendingPromptCursorRef = useRef<{
    targetKey: string;
    prompt: string;
    expandedCursor: number;
  } | null>(null);

  const applyPromptReplacement = (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: {
      expectedText?: string;
      expandedCursorAfterReplace?: number;
      selectionAfterReplace?: { start: number; end: number };
      focusEditorAfterReplace?: boolean;
      citationComment?: {
        start: number;
        sourceAnchor: AssistantCitationSourceAnchor;
        insertedSpaces: ComposerCitationCommentRequest["insertedSpaces"];
      };
    },
  ): boolean => {
    if (
      activePendingUserInput &&
      activePendingProgress?.activeQuestion?.allowCustomAnswer === false
    ) {
      return false;
    }
    const currentText = promptRef.current;
    const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
    const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
    if (
      options?.expectedText !== undefined &&
      currentText.slice(safeStart, safeEnd) !== options.expectedText
    ) {
      return false;
    }
    const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
    const selection = options?.selectionAfterReplace;
    const nextCursor = collapseExpandedComposerCursor(
      next.text,
      selection?.start ?? options?.expandedCursorAfterReplace ?? next.cursor,
      isLiteralPendingAnswer,
    );
    const nextExpandedCursor =
      selection?.start ?? options?.expandedCursorAfterReplace ?? next.cursor;
    if (selection) composerEditorRef.current?.requestSelectionRange(next.text, selection);
    if (options?.citationComment) {
      composerEditorRef.current?.requestCitationComment({
        previousValue: currentText,
        value: next.text,
        citationStart: options.citationComment.start,
        sourceAnchor: options.citationComment.sourceAnchor,
        insertedSpaces: options.citationComment.insertedSpaces,
      });
    }
    promptRef.current = next.text;
    pendingPromptCursorRef.current = {
      targetKey: attachmentTargetKeyRef.current,
      prompt: next.text,
      expandedCursor: nextExpandedCursor,
    };
    const activePendingQuestion = activePendingProgress?.activeQuestion;
    if (activePendingQuestion && activePendingUserInput) {
      onChangeActivePendingUserInputCustomAnswer(
        activePendingQuestion.id,
        next.text,
        nextCursor,
        nextExpandedCursor,
        isLiteralPendingAnswer,
      );
    } else {
      setPrompt(next.text);
      onTypingGuardDraftChange();
    }
    setComposerCursor(nextExpandedCursor);
    setComposerTrigger(
      isLiteralPendingAnswer ? null : detectComposerTrigger(next.text, nextExpandedCursor),
    );
    if (options?.focusEditorAfterReplace !== false) {
      window.requestAnimationFrame(() => {
        if (promptRef.current !== next.text) return;
        composerEditorRef.current?.focusAt(nextExpandedCursor);
      });
    }
    return true;
  };
  const applyPromptReplacementStable = useStableCallback(applyPromptReplacement);

  const readComposerSnapshot = (): {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  } => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    return {
      value: promptRef.current,
      cursor: collapseExpandedComposerCursor(
        promptRef.current,
        composerCursor,
        isLiteralPendingAnswer,
      ),
      expandedCursor: composerCursor,
      contextIds: isLiteralPendingAnswer ? [] : collectInlineContextIds(promptRef.current),
    };
  };
  const readComposerSnapshotStable = useStableCallback(readComposerSnapshot);

  const dictationDisabled =
    !canOperateThread ||
    environmentUnavailable !== null ||
    projectSelectionRequired ||
    isComposerApprovalState ||
    activePendingIsResponding ||
    activePendingProgress?.activeQuestion?.allowCustomAnswer === false;
  const openDraftRoute = () =>
    void (routeKind === "draft" && typeof composerDraftTarget === "string"
      ? navigate({
          to: "/draft/$draftId",
          params: buildDraftThreadRouteParams(composerDraftTarget),
        })
      : navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(routeThreadRef),
        }));
  const activeQuestionForSpeech = activePendingProgress?.activeQuestion ?? null;
  const questionVoicePersistentDraft =
    questionAttachmentTarget &&
    activeThreadId &&
    questionRequest &&
    activePendingProgress &&
    activeQuestionForSpeech
      ? createPendingUserInputVoicePersistentDraft({
          environmentId,
          threadId: activeThreadId,
          requestId: questionRequest.requestId,
          question: activeQuestionForSpeech,
          questionIndex: activePendingProgress.questionIndex,
          onOpen: () =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(routeThreadRef),
            }),
        })
      : undefined;
  const acceptsAudio =
    !activePendingProgress &&
    fileStagingLimit !== null &&
    multipleModelSelections === null &&
    selectedModelSupportsAudio;
  const speechInput = useEnvironmentSpeechInput({
    acceptsAudio,
    attachAudio: async (wav, addition) => {
      const file = recordingFile(wav);
      const { staged } = await stageComposerAttachments([file], { addition });
      if (!staged) throw new Error(gt`Could not finish voice recording.`);
      saveVoiceRecording(file);
    },
    environmentId,
    projectId: activeProjectId,
    projectName,
    ownerKey: questionAttachmentTarget ?? composerDraftTargetKey,
    disabled: dictationDisabled,
    label: activeThread?.title ?? null,
    presented: !hiddenThread,
    allowDraftEdits: true,
    readsActivity: false,
    offerSetup: false,
    inlineSetup: true,
    persistentDraft: questionAttachmentTarget
      ? questionVoicePersistentDraft
      : {
          readStoredText: () => readComposerDraftPrompt(composerDraftTarget),
          commitStoredText: (text) => {
            const live = resolveLiveComposerDraftTarget(composerDraftTarget);
            if (live !== null) setComposerDraftPrompt(live, text);
          },
          // The route, not the draft target: a queued-message edit has a draft id but no route.
          open: openDraftRoute,
        },
    waitForSubmission: (signal) => pendingDraftWork.wait(attachmentTargetKey, signal),
    waitForDraft: (signal) => composerEditorRef.current?.waitForComposition(signal),
    readDraft: () => {
      const snapshot = readComposerSnapshot();
      return {
        text: snapshot.value,
        selection: composerEditorRef.current?.readSelectionRange() ?? {
          start: snapshot.expandedCursor,
          end: snapshot.expandedCursor,
        },
      };
    },
    commitDraft: (text, selection) => {
      const snapshot = readComposerSnapshot();
      applyPromptReplacement(0, snapshot.value.length, text, {
        expectedText: snapshot.value,
        selectionAfterReplace: selection,
        focusEditorAfterReplace: false,
      });
    },
  });
  const { blocksSubmission: voiceInputActive, submitAfterDictation } = speechInput;
  // Another question in the same card may still be recording or transcribing while on the last question.
  const otherQuestionVoiceActive =
    speechInput.busyElsewhere &&
    activeThreadId !== null &&
    activePendingUserInput !== null &&
    hasActiveVoiceInputForQuestionRequest(
      environmentId,
      activeThreadId,
      activePendingUserInput.requestId,
      activePendingUserInput.questions,
    );
  const pendingPrimaryAction = activePendingProgress
    ? {
        questionIndex: activePendingProgress.questionIndex,
        isLastQuestion: activePendingProgress.isLastQuestion,
        canAdvance:
          activePendingProgress.canAdvance &&
          !attachmentBlockReason &&
          !(questionPreparations[attachmentTargetKey] ?? 0) &&
          !(activePendingProgress.isLastQuestion && otherQuestionVoiceActive),
        isResponding: activePendingIsResponding,
        isComplete: Boolean(activePendingResolvedAnswers),
      }
    : null;
  const citationVoiceDraft = createComposerCitationVoiceDraft({
    label: activeThread?.title ?? null,
    composerDraftTarget,
    composerDraftTargetKey,
    questionAttachmentTarget,
    questionVoicePersistentDraft,
    openDraftRoute,
  });
  const committedQuestionVoiceDraftRef = useRef<{
    readonly draftKey: string;
    readonly draft: VoiceInputPersistentDraft;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the active question draft for citation saves that run during thread switches
  useLayoutEffect(() => {
    committedQuestionVoiceDraftRef.current =
      questionAttachmentTarget && questionVoicePersistentDraft
        ? { draftKey: `${composerDraftTargetKey}\u0000answer`, draft: questionVoicePersistentDraft }
        : null;
  });
  const submissionTarget = activePendingProgress ? "pending-user-input" : "provider-turn";
  const submissionBlocked = isComposerSubmissionBlocked({
    submissionTarget,
    noProviderAvailable,
    sendDisabledReason,
    attachmentBlockReason,
    environmentUnavailable: environmentUnavailable !== null,
  });
  const submitAfterPreparingImages = useSubmitAfterPreparingImages(
    attachmentTargetKey,
    submissionBlocked,
    JSON.stringify([
      activePendingProgress?.customAnswer ?? "",
      activePendingProgress?.selectedOptionValues ?? [],
    ]),
    [...composerImages, ...composerFiles].map((attachment) => attachment.id),
  );
  // The pending Submit button follows the answer's own blockers, matching submitComposer.
  const primaryActionSendDisabledReason =
    (activePendingProgress ? attachmentBlockReason : sendDisabledReason) ??
    (speechInput.preparing ? gt`Preparing voice input` : null);
  const primaryActionEnvironmentUnavailable =
    environmentUnavailable !== null ||
    (!activePendingProgress && (noProviderAvailable || projectSelectionRequired));
  const composerSuggestionsVisible =
    composerMenuOpen && !hiddenThread && !speechInput.freezesEditor;
  const composerSuggestionListVisible = composerSuggestionsVisible && composerMenuItems.length > 0;
  const dictationShortcutLabel = useDictationShortcut({
    keybindings,
    speech: speechInput,
    menuOpen: composerSuggestionsVisible,
    disabled: dictationDisabled,
    terminalOpen,
    modelPickerOpen: isComposerModelPickerOpen,
    ...(backgroundThread ? { targetRef: composerFormRef } : {}),
  });
  const dictationLevelFloats =
    speechInput.state.phase === "recording" || speechInput.state.phase === "transcribing";
  // The stack holds this form and the cards a parent renders above it, so the meter clears them all.
  const [dictationPillHost, setDictationPillHost] = useState<HTMLElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- finds the composer stack a parent renders, in the DOM
  useLayoutEffect(() => {
    setDictationPillHost(
      dictationLevelFloats
        ? (composerFormRef.current?.closest<HTMLElement>('[data-chat-composer-stack="true"]') ??
            null)
        : null,
    );
  }, [dictationLevelFloats]);
  const dictationPill = dictationLevelFloats ? (
    <div
      data-chat-composer-dictation-pill="true"
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-full z-20 flex justify-center",
        // Both sit centered above the composer, so the pill moves above the button.
        props.scrollToEndShown && !composerSuggestionsVisible ? "mb-12" : "mb-2",
      )}
    >
      <ComposerDictationLevelPill
        ownerKey={questionAttachmentTarget ?? composerDraftTargetKey}
        live={speechInput.state.phase === "recording"}
      />
    </div>
  ) : null;
  const speechDownload = speechInput.state.phase === "idle" ? (speechInput.download ?? null) : null;
  const downloadSpeechModel = useStableCallback(() => void speechInput.setup.download());
  const cancelSpeechModelDownload = useStableCallback(
    () => void speechInput.setup.cancelDownload(),
  );
  const startSetupRecording = useStableCallback(() => void speechInput.setup.startRecording());
  // Another draft's recording dims this mic in place, so the footer keeps its width.
  const showMic = speechInput.available || speechDownload || speechInput.busyElsewhere;
  const speechControls =
    showMic || speechInput.state.phase === "error" ? (
      <>
        <ComposerSpeechNotice
          state={speechInput.state}
          download={speechDownload}
          disabled={
            dictationDisabled ||
            (!speechInput.available && speechInput.state.errorAction !== "settings")
          }
          onStart={() => void speechInput.start()}
          onCancel={() => speechInput.cancel()}
          onCancelDownload={() => void speechInput.setup.cancelDownload()}
          onSkipPostProcessing={() => speechInput.skipPostProcessing()}
        />
        {showMic ? (
          <ComposerSpeechControls
            floatingStatus
            download={speechDownload}
            state={speechInput.state}
            shortcutLabel={dictationShortcutLabel}
            rawAudio={speechInput.rawAudio}
            disabled={dictationDisabled || speechInput.busyElsewhere}
            onStart={() => void speechInput.start()}
            onPrewarm={speechInput.prewarm}
            onStop={() => void speechInput.stop()}
            onCancel={() => speechInput.cancel()}
            onSkipPostProcessing={() => speechInput.skipPostProcessing()}
          />
        ) : null}
      </>
    ) : null;

  const resolveActiveComposerTrigger = (): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    return {
      snapshot,
      trigger: isLiteralPendingAnswer
        ? null
        : resolveComposerTrigger(snapshot.value, snapshot.expandedCursor),
    };
  };

  const { onUsageLimitsCommand } = props;
  const insertSkillText = useStableCallback(
    (input: {
      sessionKey: string;
      targetKey: string;
      prompt: string;
      trigger: ComposerTrigger;
      instructions: string | null;
    }) => {
      if (
        !composerEditorRef.current ||
        input.sessionKey !== `${environmentId}:${gitCwd}:${composerSessionKey}` ||
        input.targetKey !== attachmentTargetKey ||
        promptRef.current !== input.prompt
      )
        return;
      const selection = composerEditorRef.current.readSelectionRange();
      if (selection.start !== input.trigger.rangeEnd || selection.end !== input.trigger.rangeEnd)
        return;
      if (input.instructions === null) {
        toastManager.add({
          type: "error",
          title: gt`Couldn't insert skill instructions. Choose a complete, readable local skill file.`,
        });
        return;
      }
      const lengthError = answeringPendingQuestion
        ? null
        : getComposerPromptLengthValidationMessage(
            `${input.prompt.slice(0, input.trigger.rangeStart)}${input.instructions}\n${input.prompt.slice(input.trigger.rangeEnd)}`,
            m,
          );
      if (lengthError !== null) {
        toastManager.add({ type: "error", title: lengthError });
        return;
      }
      if (
        applyPromptReplacement(
          input.trigger.rangeStart,
          input.trigger.rangeEnd,
          `${input.instructions}\n`,
          {
            expectedText: input.prompt.slice(input.trigger.rangeStart, input.trigger.rangeEnd),
          },
        )
      )
        setComposerHighlightedItemId(null);
    },
  );
  const onSelectComposerItem = (item: ComposerCommandItem) => {
    if (speechInput.freezesEditor || composerSelectLockRef.current) return;
    composerSelectLockRef.current = true;
    window.requestAnimationFrame(() => {
      composerSelectLockRef.current = false;
    });
    const { snapshot, trigger } = resolveActiveComposerTrigger();
    if (!trigger) return;
    if (item.type === "skill" && snapshot.value[trigger.rangeStart] === ":") {
      if (!environmentId || !gitCwd) return;
      const workKey = attachmentTargetKey;
      if (pendingDraftWork.has(workKey)) return;
      void pendingDraftWork.readSkillText(workKey, async () => {
        const result = await executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.readFile({
            environmentId,
            input: { cwd: gitCwd, relativePath: item.skill.path },
          }),
          { refresh: true, signal: AbortSignal.timeout(15_000) },
        );
        insertSkillText({
          sessionKey: `${environmentId}:${gitCwd}:${composerSessionKey}`,
          targetKey: workKey,
          prompt: snapshot.value,
          trigger,
          instructions: result._tag === "Success" ? providerSkillInstructions(result.value) : null,
        });
      });
      return;
    }
    if (item.type === "slash-command" && item.command === "wrapped") {
      const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
        expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        focusEditorAfterReplace: false,
      });
      if (applied) {
        setComposerHighlightedItemId(null);
        void navigate({ to: "/wrapped" });
      }
      return;
    }
    if (item.type === "slash-command" && item.command === "secret") {
      if (!canStorePastedSecrets || requiresSelections) return;
      const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
        expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        focusEditorAfterReplace: false,
      });
      if (applied) {
        setComposerHighlightedItemId(null);
        startAddingSecret(trigger.rangeStart);
      }
      return;
    }
    if (item.type === "slash-command" && item.command === "fork") {
      const clearCommand = () => {
        if (
          !composerMountedRef.current ||
          composerDraftTargetKeyRef.current !== composerDraftTargetKey ||
          promptRef.current !== snapshot.value
        )
          return false;
        if (
          composerDraftHasNonPromptContent(getComposerDraft(composerDraftTarget)) ||
          countPreparingComposerImages(composerDraftTargetKey) > 0
        )
          return false;
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "");
        if (applied) setComposerHighlightedItemId(null);
        return applied;
      };
      void props.onForkLatest?.(clearCommand);
      return;
    }
    applyComposerMenuSelection(item, {
      value: snapshot.value,
      trigger,
      environmentId,
      gitCwd,
      items: composerMenuItemsRef.current,
      replace: applyPromptReplacement,
      clearHighlight: () => setComposerHighlightedItemId(null),
      openModelPicker: () => setIsComposerModelPickerOpen(true),
      sideChatDisabled: Boolean(props.sideChatDisabledReason),
      canAnnotate: () => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      openAnnotation: onOpenThreadAnnotation,
      onFreshSession: props.onFreshSession,
      onUsageLimitsCommand: composerDraftHasNonPromptContent(getComposerDraft(composerDraftTarget))
        ? undefined
        : onUsageLimitsCommand,
      addReview: (comment) =>
        addComposerDraftReviewComment(composerDraftTarget, comment, { appendReference: false }),
      addThread: (record) =>
        addComposerDraftThreadContexts(attachmentDraftTarget, [record], { appendReference: false }),
      addEnvironment: (record) =>
        addComposerDraftEnvironmentContexts(composerDraftTarget, [record], {
          appendReference: false,
        }),
    });
  };
  const onSelectComposerItemStable = useStableCallback(onSelectComposerItem);

  const onComposerMenuItemHighlighted = (itemId: string | null) => {
    setComposerHighlightedItemId(itemId);
    setComposerHighlightedSearchKey(composerMenuSearchKey);
  };
  const onComposerMenuItemHighlightedStable = useStableCallback(onComposerMenuItemHighlighted);
  const onDismissComposerMenuStable = useStableCallback(() => {
    dismissComposerTrigger(composerTrigger);
  });

  const nudgeComposerMenuHighlight = (key: "ArrowDown" | "ArrowUp") => {
    if (composerMenuItems.length === 0) return;
    const highlightedIndex = composerMenuItems.findIndex(
      (item) => item.id === activeComposerMenuItemId,
    );
    const normalizedIndex = highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
    const offset = key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
    const nextItem = composerMenuItems[nextIndex];
    setComposerHighlightedItemId(nextItem?.id ?? null);
    setComposerHighlightedSearchKey(composerMenuSearchKey);
  };

  const shouldBlurMobileComposerOnSubmit = () => {
    if (!isSoftwareKeyboardOpen) return false;
    const threadBusy = isSendBusy || phase === "running";
    const unavailable = submissionBlocked || environmentUnavailable !== null;
    if (threadBusy || unavailable) {
      return false;
    }
    if (activePendingProgress) {
      return activePendingProgress.isLastQuestion && Boolean(activePendingResolvedAnswers);
    }
    return hasMessageToSend;
  };

  const turnActive = phase === "running" || phase === "connecting";
  const draftHasContent = composerDraftHasUserContent(composerDraft);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server ends the turn, so the draft written during it is marked while both are there
  useLayoutEffect(() => {
    if (turnActive && draftHasContent) markFollowUpDraft(composerDraftTarget);
  }, [turnActive, draftHasContent, composerDraftTarget]);
  // Send-and-next shares its default chord with steer/queue and Send now. While the thread still
  // looks like it means those, the chord must not leave it.
  const readSendAndNextChord = (event: KeyboardEvent) => {
    const { sendsQueuedMessage, followsUp } = sendAndNextChordMeanings({
      event,
      keybindings,
      context: () => getShortcutContext(event.target),
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: routeKind === "draft",
      sendShortcut: settings.sendShortcut,
      prompt: promptRef.current,
    });
    return {
      sendsQueuedMessage,
      staysInThread: followsUp && (isFollowUpDraft(composerDraftTarget) || threadOwesWork()),
    };
  };
  const { submitComposer, submitComposerStable } = useChatComposerSubmit({
    dictation: {
      attachmentTargetKey,
      composerDraftTarget,
      running: phase === "running" || phase === "connecting",
      followUpBehavior,
      canSteer,
      isQuestionDraft: questionAttachmentTarget !== null,
      captureDetachedSend,
      composerRef,
      composerMountedRef,
      attachmentTargetKeyRef,
      submissionTarget,
      submitAfterDictation,
    },
    voiceInputActive,
    submissionBlocked:
      submissionBlocked ||
      Boolean(activePendingProgress?.isLastQuestion && otherQuestionVoiceActive),
    environmentId,
    composerSendHeld,
    waitForQuestionImages: Boolean(activeThreadId && questionAttachmentTarget),
    submitAfterPreparingImages,
    isEditingQueuedMessage,
    promptRef,
    sendShortcut: settings.sendShortcut,
    onSteerNextQueuedMessage,
    showResumeAction,
    resumeBlocked: isSendBusy || environmentUnavailable !== null,
    onResume,
    providerInputRejectedRef,
    onSend,
    forceQueue,
    setComposerSubmissionError,
    onSubmitted: () => {
      onTypingGuardSend();
      if (shouldBlurMobileComposerOnSubmit()) blurMobileComposerAfterSend();
    },
  });
  useDictationSubmissionShortcut({
    enabled: voiceInputActive && !speechInput.preparing,
    onKeyDown: (event) => {
      const intent = composerSubmissionIntentForKey({
        event,
        keybindings,
        context: getShortcutContext(event.target),
        isSoftwareKeyboardOpen,
        hasSoftwareKeyboard,
        isDraftThread: routeKind === "draft",
        isRunning: phase === "running" || phase === "connecting",
        sendShortcut: settings.sendShortcut,
        prompt: promptRef.current,
      });
      if (!intent) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      submitComposer(
        undefined,
        resolveComposerDispatchMode({
          running: phase === "running" || phase === "connecting",
          alternateModifier: intent === "alternate",
          canSteer,
          activeTurnDefault: followUpBehavior,
          forceQueue,
        }),
        intent === "next" && readSendAndNextChord(event).staysInThread ? "foreground" : intent,
      );
    },
  });
  const handleSubmitMessage = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const running = phase === "running" || phase === "connecting";
    const alternateModifier = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
    submitComposer(
      event,
      resolveComposerDispatchMode({
        running,
        alternateModifier,
        activeTurnDefault: followUpBehavior,
        canSteer,
        forceQueue,
      }),
      running && alternateModifier ? "alternate" : undefined,
    );
  };
  const handleSubmitMessageStable = useStableCallback(handleSubmitMessage);
  const submitCitationAndSend = () => {
    return submitComposer(
      undefined,
      resolveComposerDispatchMode({
        running: phase === "running" || phase === "connecting",
        alternateModifier: false,
        activeTurnDefault: followUpBehavior,
        canSteer,
        forceQueue,
      }),
    );
  };
  const submitCitationAndSendStable = useStableCallback(submitCitationAndSend);
  // A question or another thread took the editor while a citation comment was
  // unsaved. Keep the comment in the prompt that comes back afterward.
  const saveCitationDraftToPrompt = (
    replacedValue: string,
    savedValue: string,
    draftKey: string,
  ) => {
    const previousQuestion = committedQuestionVoiceDraftRef.current;
    if (previousQuestion && previousQuestion.draftKey === draftKey) {
      if (previousQuestion.draft.readStoredText() !== replacedValue) return;
      previousQuestion.draft.commitStoredText(savedValue);
      return;
    }
    if (draftKey !== composerDraftTargetKey) {
      // The editor's layout effect runs before this component's, so the ref still holds the thread being left.
      const previousTarget = committedComposerDraftTargetRef.current;
      if (composerTargetKey(previousTarget) !== draftKey) return;
      const live = resolveLiveComposerDraftTarget(previousTarget);
      if (live === null || readComposerDraftPrompt(live) !== replacedValue) return;
      setComposerDraftPrompt(live, savedValue);
      return;
    }
    if (replacedValue !== prompt) return;
    if (promptRef.current === replacedValue) promptRef.current = savedValue;
    setPrompt(savedValue);
  };
  const saveCitationDraftToPromptStable = useStableCallback(saveCitationDraftToPrompt);
  const compactBlockedByRequest = isComposerApprovalState || pendingUserInputs.length > 0;
  const compactBlockedByThread = !activeThreadId || isSendBusy || phase === "running";
  const compactAvailable =
    !compactDisabled && !noProviderAvailable && !compactBlockedByThread && !compactBlockedByRequest;
  const compactThreadContext = () => {
    if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && compactAvailable)
      onCompactContext();
  };
  const compactThreadContextStable = useStableCallback(compactThreadContext);
  // Escape dismisses the suggestion so Tab moves focus again.
  const { suggestion: promptSuggestion, dismiss: dismissPromptSuggestion } = usePromptSuggestion(
    environmentId,
    activeThread,
    activeThreadRuns,
  );
  // After /clear the next message starts a fresh session that cannot see what the suggestion refers to.
  const freshSessionArmed = useFreshSessionArmed(scopedThreadKey(routeThreadRef));
  // Offered only where the default placeholder would show, so it never hides a pending question.
  const offeredPromptSuggestion =
    phase !== "running" &&
    !isSendBusy &&
    !freshSessionArmed &&
    !voiceInputActive &&
    composerContextRecords.size === 0 &&
    !isComposerApprovalState &&
    !activePendingProgress &&
    !projectSelectionRequired &&
    !showProviderUnavailable
      ? promptSuggestion
      : null;

  const canRecallPromptHistory = useStableCallback(
    (targetKey: string, edge: "start" | "end") =>
      composerDraftTargetKey === targetKey &&
      pendingUserInputs.length === 0 &&
      composerImagesRef.current.length === 0 &&
      composerFilesRef.current.length === 0 &&
      composerTerminalContextsRef.current.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerEditorRef.current?.isCaretOnVisualEdge(edge) === true,
  );

  const onComposerCommandKey = (key: string, event: KeyboardEvent, isTaskItem?: boolean) => {
    if (key === "Escape" && composerSendHeld && !event.isComposing) {
      cancelHeldSend();
      return true;
    }
    return composerCommandKeyHandler({
      keybindings,
      getShortcutContext,
      sendShortcut: settings.sendShortcut,
      composerRichTextEnabled: settings.composerRichTextEnabled,
      routeKind,
      phase,
      canSteer,
      forceQueue,
      followUpBehavior,
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isLiteralPendingAnswer,
      readPromptHistory,
      canRecallPromptHistory,
      pendingPromptHistoryRef,
      promptHistoryPositionRef,
      composerDraftTarget,
      promptRef,
      composerEditorRef,
      composerMenuItemsRef,
      activeComposerMenuItemRef,
      setComposerDraftPrompt,
      setComposerDraftThreadContexts,
      setComposerDraftEnvironmentContexts,
      setComposerCursor,
      setComposerTrigger,
      setComposerHighlightedItemId,
      dismissComposerTrigger,
      nudgeComposerMenuHighlight,
      onSelectComposerItem,
      resolveActiveComposerTrigger,
      readComposerSnapshot,
      applyPromptReplacement,
      submitComposer: (submitEvent, mode, intent) =>
        submitComposer(submitEvent, mode, intent, {
          fromShortcut: true,
          ctrlEnter:
            event.key === "Enter" &&
            event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey &&
            !event.altKey,
          ...(intent === "next" ? readSendAndNextChord(event) : {}),
        }),
      promptSuggestion: offeredPromptSuggestion,
      dismissPromptSuggestion,
    })(key, event, isTaskItem);
  };

  const {
    stashQueue,
    isStashMenuOpen,
    closeStashMenu,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
  } = useComposerStash({
    environmentId,
    linkedEnvironments,
    composerDraftTarget,
    promptRef,
    readAttachmentDraft: () => ({
      images: composerImagesRef.current,
      files: composerFilesRef.current,
    }),
    readTerminalContexts: () => composerTerminalContextsRef.current,
    routeThreadRef,
    projectSelectionRequired,
    pendingUserInputs,
    activePendingProgress,
    prompt,
    composerMenuOpen,
    isComposerCollapsedMobile,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    attachmentTargetKey,
    hasPendingKeys: keys.length > 0,
    isComposerDraftTargetOpen: (key) =>
      composerMountedRef.current && composerDraftTargetKeyRef.current === key,
    composerEditorRef,
    isRevertingCheckpoint: () => isRevertingCheckpointRef.current,
    pendingThreadImportsRef,
    setComposerCursor,
    setComposerTrigger,
    importContextRecords,
    expandMobileComposer: expandMobileComposerStable,
    editingQueuedMessage:
      activeEditingQueuedAttachments !== null && onMoveEditingQueuedMessageToStash
        ? {
            canMoveToStash: canMoveEditingQueuedMessageToStash === true,
            onMovedToStash: onMoveEditingQueuedMessageToStash,
          }
        : null,
  });
  const hasBlockingComposerTopDrawer = pendingUserInputs.length > 0;
  const composerControlsCollapsed = isComposerCollapsedMobile;
  // The collapsed mobile web composer keeps a second controls row inside the card.
  const showInlineRestingControls = isComposerCollapsedMobile;
  const composerControlsHidden = showInlineRestingControls && !restingControlsVisible;
  // Popovers and menus stack above app modals, so one left open would cover Settings or Usage.
  const composerMenusClosed = composerControlsHidden || hiddenThread || speechInput.freezesEditor;
  if (composerMenusClosed && isComposerModelPickerOpen) {
    setIsComposerModelPickerOpen(false);
  }
  const collapsedComposerImagePreviews =
    standaloneComposerImages.length > 0 ? (
      <ComposerRestingImagePreviews
        images={standaloneComposerImages}
        allImages={composerImages}
        resolvedTheme={resolvedTheme}
        onExpandImage={onExpandImage}
        onCopySnapshot={copyComposerSnapshotStable}
        onSaveImageEdit={saveComposerImageEditStable}
        onShowMore={expandMobileComposer}
      />
    ) : null;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const composerMainSurfaceRef = useComposerRestingTransition(
    composerControlsCollapsed,
    restingComposerControlsRef,
    onComposerOverlayHeightChange,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const restingHiddenBlockCount = showInlineRestingControls
    ? restingControlsHiddenBlockCount
    : composerControlsCollapsed
      ? 0
      : expandedControlsHiddenBlockCount;
  const iconOnlyBlockCount = showInlineRestingControls
    ? restingControlsIconOnlyBlockCount
    : composerControlsCollapsed
      ? 0
      : expandedControlsIconOnlyBlockCount;
  const composerControls = (
    <RuntimeModeLimitsTargetContext value={runtimeModeLimitsFor}>
      <ComposerControlsBar
        environmentId={environmentId}
        workspaceCwd={gitCwd}
        routeKind={typeof composerDraftTarget === "string" ? "draft" : routeKind}
        routeThreadRef={routeThreadRef}
        draftId={typeof composerDraftTarget === "string" ? composerDraftTarget : draftId}
        selectedProvider={selectedProvider}
        selectedInstanceId={selectedInstanceId}
        selectedModel={selectedModel}
        selectedProviderModels={selectedProviderModels}
        composerModelOptions={composerModelOptions}
        reportedModelSelection={reportedModelSelection}
        promptUltrathink={promptUltrathink}
        onPromptEdit={editPromptFromTraitsStable}
        compatibleRuntimeMode={compatibleRuntimeMode}
        defaultRuntimeMode={props.defaultRuntimeMode}
        compatibleRuntimeModeOptions={compatibleRuntimeModeOptions}
        handleRuntimeModeChange={handleRuntimeModeChange}
        composerControlsCollapsed={composerControlsCollapsed}
        effortDisplay={settings.effortDisplay}
        permissionsShownInStrip={props.permissionsShownInStrip}
        composerControlsHidden={composerMenusClosed}
        restingHiddenBlockCount={restingHiddenBlockCount}
        iconOnlyBlockCount={iconOnlyBlockCount}
        showProviderUnavailable={showProviderUnavailable}
        providerSetupInstanceId={providerSetupInstanceId}
        onOpenProviderSetup={onOpenProviderSetup}
        onAddProvider={canAddProvider ? openAddProvider : undefined}
        providerCatalogPending={providerCatalogPending}
        isSendBusy={isSendBusy}
        multipleModelsEnabled={routeKind === "draft" && supportsMultipleModels}
        multipleModelSelections={multipleModelSelections}
        onMultipleModelSelectionsChange={handleMultipleModelSelectionsChangeStable}
        selectedModelSelection={selectedModelSelection}
        onProviderModelSelect={onProviderModelSelect}
        activeThreadModelSelection={activeThreadModelSelection}
        selectedModelForPickerWithCustomFallback={selectedModelForPickerWithCustomFallback}
        lockedProvider={lockedProvider}
        lockedContinuationGroupKey={lockedContinuationGroupKey}
        providerInstanceEntries={providerInstanceEntries}
        keybindings={keybindings}
        modelOptionsByInstance={modelOptionsByInstance}
        terminalOpen={terminalOpen}
        modelPickerOpen={isComposerModelPickerOpen}
        onModelPickerOpenChange={setIsComposerModelPickerOpen}
        modelPickerIconClassName={composerProviderState.modelPickerIconClassName}
        getModelDisabledReason={getModelDisabledReason}
      />
    </RuntimeModeLimitsTargetContext>
  );
  // An open question owns the space above the composer. Only a machine problem,
  // which is why an answer could not go through, stays beside it.
  const replyTo = composerDraft?.replyTo ?? null;
  // A send waits for compressing images, so they count as attached.
  const holdsNoAttachedContext =
    composerImages.length + composerFiles.length + allPreparingComposerImages.length === 0 &&
    composerSendState.sendableTerminalContexts.length === 0 &&
    composerPreviewAnnotations.length === 0 &&
    composerReviewComments.length === 0 &&
    composerThreadContexts.length === 0 &&
    composerEnvironmentContexts.length === 0;
  const codexFeedbackOffered = selectedProvider === "codex" && multipleModelSelections === null;
  const commandRunsLocally = composerRunsDraftLocally({
    text: prompt,
    commandText: composerSendState.trimmedPrompt,
    holdsOnlyText: holdsNoAttachedContext && (replyTo === null || "ask" in replyTo),
    sideChat: props.sideChatAvailable === true || (props.sideChatDisabledReason ?? null) !== null,
    usageLimits:
      props.onUsageLimitsCommand !== undefined && !composerDraftHasNonPromptContent(composerDraft),
    codexFeedback: codexFeedbackOffered,
    fork:
      !isEditingQueuedMessage &&
      pendingApprovals.length === 0 &&
      props.pendingUserInputs.length === 0 &&
      !composerDraftHasNonPromptContent(composerDraft),
    freshSession: props.onFreshSession !== undefined,
  });
  // `/feedback` runs with a pending reply too, which then stays in the bar.
  const feedbackRunsLocally =
    codexFeedbackOffered &&
    holdsNoAttachedContext &&
    parseCodexFeedbackCommand(composerSendState.trimmedPrompt) !== null;
  const draftRunsLocally = commandRunsLocally || feedbackRunsLocally;
  const assistantReply = replyTo && "citation" in replyTo ? replyTo : null;
  const replyBannerItems: readonly ComposerBannerStackItem[] = assistantReply
    ? [
        {
          id: "reply-to",
          variant: "default",
          icon: <ReplyIcon />,
          title: assistantReply.subagents
            ? gt`Replying to ${{ titles: assistantReply.subagents.map((subagent) => subagent.title).join(", ") }}`
            : gt({ context: "banner title; the message being replied to follows" })`Replying to`,
          description: (
            <button
              type="button"
              className="cursor-pointer hover:text-foreground"
              onClick={() => {
                const { citation } = assistantReply;
                const source = readThreadShell(
                  scopeThreadRef(citation.environmentId, citation.threadId),
                );
                openAssistantCitation(navigate, citation, sideChatParentId(source));
              }}
            >
              {assistantCitationLabel(assistantReply.citation)}
            </button>
          ),
          dismissLabel: gt`Cancel reply`,
          ...(!speechInput.freezesEditor && {
            onDismiss: () => setComposerDraftReplyTo(composerDraftTarget, null),
          }),
        },
      ]
    : openDocketReplyBanner(replyTo, m, gt`Cancel reply`, () =>
        setComposerDraftReplyTo(composerDraftTarget, null),
      );
  const bannerItems: readonly ComposerBannerStackItem[] =
    runtimeModeCeilingDenial === undefined || activePendingProgress
      ? [...props.bannerItems, ...replyBannerItems]
      : [
          ...props.bannerItems,
          ...replyBannerItems,
          {
            id: "managed-runtime-mode",
            variant: "warning",
            icon: <BuildingIcon />,
            title: runtimeModeCeilingDenial,
            ...(runtimeModeCeilingFallback === undefined
              ? {}
              : {
                  actions: (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => handleRuntimeModeChange(runtimeModeCeilingFallback)}
                    >
                      <T>
                        Switch to{" "}
                        <Var>{m(runtimeModeConfig[runtimeModeCeilingFallback].label)}</Var>
                      </T>
                    </Button>
                  ),
                }),
          },
        ];
  const shelfItems = hasBlockingComposerTopDrawer
    ? bannerItems.filter(
        (item) =>
          item.id === HELD_COMPOSER_SEND_BANNER_ID ||
          (item.group === "environment" &&
            (item.variant === "error" || item.variant === "warning")),
      )
    : bannerItems;

  const acceptsComposerText =
    !activePendingIsResponding &&
    !isChoiceOnlyPendingQuestion &&
    (pendingUserInputs.length === 0 || Boolean(activePendingProgress?.activeQuestion)) &&
    !projectSelectionRequired;
  const canInsertComposerText = acceptsComposerText && !speechInput.freezesEditor;

  const readLiveComposerSelection = (): { start: number; end: number } => {
    const prompt = promptRef.current;
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      if (editorSnapshot.value === prompt) {
        return (
          composerEditorRef.current?.readSelectionRange() ?? {
            start: editorSnapshot.expandedCursor,
            end: editorSnapshot.expandedCursor,
          }
        );
      }
      const pending = pendingPromptCursorRef.current;
      const cursor =
        pending?.targetKey === attachmentTargetKeyRef.current && pending.prompt === prompt
          ? pending.expandedCursor
          : prompt.length;
      return { start: cursor, end: cursor };
    }
    const cursor = readComposerSnapshot().expandedCursor;
    return { start: cursor, end: cursor };
  };

  const insertComposerText = (
    text: string,
    /** A number is an expanded prompt offset. */
    position: "cursor" | "end" | number,
    options?: {
      ensureLeadingBoundary?: boolean;
      citationCommentAnchor?: AssistantCitationSourceAnchor;
      reservedDraftKey?: string;
      clipboardPaste?: PastedComposerClipboard;
      focus?: boolean;
    },
  ): boolean => {
    if (
      text.length === 0 ||
      !acceptsComposerText ||
      (speechInput.freezesEditor && options?.reservedDraftKey !== attachmentTargetKey) ||
      (options?.citationCommentAnchor && !composerEditorRef.current)
    ) {
      return false;
    }
    if (options?.clipboardPaste) {
      text = importPastedComposerText(options.clipboardPaste, importContextFragment);
    }
    const prompt = promptRef.current;
    const cursor =
      position === "cursor"
        ? readLiveComposerSelection().start
        : position === "end"
          ? prompt.length
          : position;
    const boundary = options?.ensureLeadingBoundary ? leadingBoundary(prompt, cursor) : "";
    const rangeEnd = extendReplacementRangeForTrailingSpace(prompt, cursor, text);
    return applyPromptReplacement(
      cursor,
      rangeEnd,
      `${boundary}${text}`,
      options?.citationCommentAnchor
        ? {
            citationComment: {
              start: cursor + boundary.length,
              sourceAnchor: options.citationCommentAnchor,
              insertedSpaces: { before: boundary !== "", after: rangeEnd === cursor },
            },
            focusEditorAfterReplace: false,
          }
        : options?.focus === false
          ? { focusEditorAfterReplace: false }
          : undefined,
    );
  };
  const insertComposerTextStable = useStableCallback(insertComposerText);

  const insertAttachmentReferences = (
    references: ReadonlyArray<ComposerContextReference>,
    /** `keepsCaret` leaves the caret with its text instead of moving it behind the chips. */
    selection?: { start: number; end: number; keepsCaret?: boolean },
    pendingInsertion?: ComposerAttachmentInsertion,
    focus = true,
  ): boolean => {
    if (references.length === 0) return false;
    // Question answers carry attachments beside the answer, never as chips. Falling back to
    // the thread prompt here would hide the file behind a reference the question never shows.
    if (questionAttachmentTarget) return false;
    return insertAttachmentReferencesForDraft({
      target: composerDraftTarget,
      liveAttachmentTargetKey: attachmentTargetKeyRef.current,
      references,
      insertReferences: () => {
        if (pendingInsertion?.insert(references)) return true;
        if (selection) {
          const edit = inlineContextReferenceReplacement(promptRef.current, selection, references);
          const caret = selection.keepsCaret ? readLiveComposerSelection().start : undefined;
          return applyPromptReplacementStable(edit.start, edit.end, edit.text, {
            focusEditorAfterReplace: focus,
            ...(caret === undefined
              ? {}
              : {
                  expandedCursorAfterReplace:
                    caret < edit.end ? caret : caret + edit.text.length - (edit.end - edit.start),
                }),
          });
        }
        const text = references.map(formatInlineContextReference).join(" ");
        const inserted = insertComposerTextStable(`${text} `, "cursor", {
          ensureLeadingBoundary: true,
          focus,
        });
        if (!inserted) {
          setPrompt(ensureInlineContextReferences(promptRef.current, references));
        }
        return true;
      },
    });
  };

  const resolveFolderTarget = (trustSavedLoopback = true) =>
    folderDropTarget({
      trustSavedLoopback,
      localEnvironmentDisabled: isLocalEnvironmentDisabled(),
      environmentId,
      primaryEnvironmentId,
      hostEnvironmentId: readHostEnvironmentId(),
      connection: readPreparedConnection(environmentId),
      isDesktopRenderer: window.desktopBridge !== undefined,
      primaryRunsInWsl:
        window.desktopBridge
          ?.getLocalEnvironmentBootstraps()
          .some(
            (bootstrap) =>
              bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID &&
              typeof bootstrap.runningDistro === "string",
          ) === true,
    });

  const resolveBackendPath = async (
    path: string,
    target: FolderDropTarget,
  ): Promise<string | null> => {
    if (typeof target === "string") return path;
    const converted = await window.desktopBridge
      ?.toLocalBackendPath(target.wslBackendId, path)
      .catch(() => null);
    return typeof converted === "string" && converted.length > 0 ? converted : null;
  };

  const canUseLocalFileFallback = (target: FolderDropTarget = resolveFolderTarget()) =>
    canFallbackLocalFileToPath({
      runtimeMode: compatibleRuntimeMode,
      runtimeModeCeilingDenial,
      runtimeModeLimits,
      // Writing to customAnswer clears selected options and is ignored when selections are required.
      canInsertComposerText:
        acceptsComposerText &&
        (activePendingProgress?.selectedOptionValues.length ?? 0) === 0 &&
        !requiresSelections,
      target,
    });

  const createLocalFileFallbackPathResolver = () => {
    if (!canUseLocalFileFallback()) return null;
    const sharesDisk = resolveFolderTarget(false) !== "remote";
    return (file: File, replacesUpload: boolean) =>
      replacesUpload && !sharesDisk
        ? null
        : resolveLocalFilePath(file, window.desktopBridge?.getPathForFile);
  };

  const commitLocalFileFallbackPaths = (
    paths: ReadonlyArray<string>,
    options: {
      readonly originTargetKey: string;
      readonly selection?: { start: number; end: number };
      readonly focus?: boolean;
    },
    verifiedTarget?: FolderDropTarget,
  ): boolean => {
    if (
      paths.length === 0 ||
      !composerMountedRef.current ||
      attachmentTargetKeyRef.current !== options.originTargetKey ||
      !canUseLocalFileFallback(verifiedTarget)
    ) {
      return false;
    }
    const text = `${paths
      .map((path) => (isLiteralPendingAnswer ? path : serializeComposerFileLink(path)))
      .join(" ")} `;
    const prompt = promptRef.current;
    const selection = options.selection ?? readLiveComposerSelection();
    const inserted = applyPromptReplacementStable(
      selection.start,
      extendReplacementRangeForTrailingSpace(prompt, selection.end, text),
      `${leadingBoundary(prompt, selection.start)}${text}`,
      options.focus === false ? { focusEditorAfterReplace: false } : undefined,
    );
    if (inserted && isComposerCollapsedMobile) expandMobileComposer();
    return inserted;
  };
  const commitLocalFileFallbackPathsStable = useStableCallback(commitLocalFileFallbackPaths);

  const insertLocalFileFallbackPaths = async (
    entries: ReadonlyArray<LocalFilePathFallbackEntry>,
    options: {
      readonly originTargetKey: string;
      readonly selection?: { start: number; end: number };
      readonly focus?: boolean;
    },
  ) => {
    // The editor now shows another draft, so no path goes in. A file that can upload still
    // belongs to the draft it was added to.
    const draftLeft = {
      insertedCount: 0,
      failedEntries: entries.filter((entry) => entry.file !== undefined),
      draftLeft: true,
    };
    if (!composerMountedRef.current || attachmentTargetKeyRef.current !== options.originTargetKey) {
      return draftLeft;
    }
    if (entries.length === 0) return { insertedCount: 0, failedEntries: [] };
    const target = resolveFolderTarget();
    if (!canUseLocalFileFallback(target)) {
      return { insertedCount: 0, failedEntries: entries };
    }
    const promptBeforeConvert = promptRef.current;
    const initialSelection = options.selection ?? readLiveComposerSelection();
    if (typeof target === "string") {
      const inserted = commitLocalFileFallbackPaths(
        entries.map((entry) => entry.path),
        {
          originTargetKey: options.originTargetKey,
          selection: initialSelection,
          ...(options.focus === undefined ? {} : { focus: options.focus }),
        },
        target,
      );
      return inserted
        ? { insertedCount: entries.length, failedEntries: [] }
        : { insertedCount: 0, failedEntries: entries };
    }
    cancelHeldComposerSend(options.originTargetKey);
    const converted = await Promise.all(
      entries.map((entry) => resolveBackendPath(entry.path, target)),
    );
    if (!composerMountedRef.current || attachmentTargetKeyRef.current !== options.originTargetKey) {
      return draftLeft;
    }
    const paths = converted.filter((path): path is string => path !== null);
    const failedEntries = entries.filter((_, index) => converted[index] === null);
    if (paths.length === 0) return { insertedCount: 0, failedEntries };
    const selection = promptRef.current === promptBeforeConvert ? initialSelection : undefined;
    const inserted = commitLocalFileFallbackPathsStable(paths, {
      originTargetKey: options.originTargetKey,
      ...(selection === undefined ? {} : { selection }),
      ...(options.focus === undefined ? {} : { focus: options.focus }),
    });
    return inserted
      ? { insertedCount: paths.length, failedEntries }
      : { insertedCount: 0, failedEntries: entries };
  };
  const insertLocalFileFallbackPathsStable = useStableCallback(insertLocalFileFallbackPaths);

  const { addComposerAttachments, stageComposerAttachments, removeComposerImage, foldPastedText } =
    useComposerAttachmentIntake({
      activeThreadId,
      activePendingProgress,
      activePendingIsResponding,
      pendingUserInputs,
      supportsQuestionAttachments,
      isLiteralPendingAnswer,
      projectSelectionRequired,
      questionAttachmentTarget,
      attachmentTargetKey,
      attachmentDraftTarget,
      fileStagingLimit,
      indirectUploadRoute,
      existingAttachmentNames: activeEditingQueuedAttachments?.map(
        ({ attachment }) => attachment.name,
      ),
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerEditorRef,
      isRevertingCheckpointRef,
      setThreadError,
      countReservedAttachments,
      addComposerImage,
      addComposerImagesToDraft,
      addComposerFilesToDraft,
      removeComposerImageFromDraft,
      insertAttachmentReferences,
      createLocalFileFallbackPathResolver,
      insertLocalFileFallbackPaths: insertLocalFileFallbackPathsStable,
    });

  const addComposerAttachmentsAndFocus = (files: File[]) => {
    if (speechInput.freezesEditor) return;
    const draftKey = attachmentTargetKeyRef.current;
    // Inserting a chip refocuses the editor after the draft renders. Intake can finish after a
    // switch to another chat; leave that chat's focus alone.
    void addComposerAttachments(files).then((inserted) => {
      const sameDraft = composerMountedRef.current && attachmentTargetKeyRef.current === draftKey;
      if (!inserted && sameDraft) focusComposer();
    });
  };

  const onComposerCommandKeyStable = useStableCallback(onComposerCommandKey);
  const isPathQueryActiveStable = useStableCallback(
    () => resolveActiveComposerTrigger().trigger?.kind === "path",
  );

  const insertComposerTextAtEnd = (
    text: string,
    options?: Parameters<typeof insertComposerText>[2],
  ) => {
    const inserted = insertComposerText(text, "end", options);
    if (inserted && isComposerCollapsedMobile) {
      // Reveal the mobile editor before its focus frame.
      expandMobileComposer();
    }
    return inserted;
  };
  const insertComposerTextAtEndStable = useStableCallback(insertComposerTextAtEnd);

  const { addComposerFoldersStable, pickComposerFolderStable, canPickLocalFolder } =
    useComposerFolders({
      environmentId,
      primaryEnvironmentId,
      gitCwd,
      focusComposer,
      composerMountedRef,
      attachmentTargetKeyRef,
      insertComposerTextAtEndStable,
      editorFrozen: speechInput.freezesEditor,
    });

  const offerToStorePastedSecret = (
    clipboard: PastedComposerClipboard,
    data: DataTransfer,
    selection: { readonly start: number; readonly end: number } | null,
  ): boolean => {
    const paste = detectPastedSecrets(readPastedPlainText(data), clipboard.text);
    if (!paste) return false;
    const [first] = paste.secrets;
    if (
      canOperateThread &&
      first &&
      paste.secrets.length === 1 &&
      !paste.text &&
      fillPendingSecretRequest(
        environmentId,
        activeThreadId ?? routeThreadRef.threadId,
        first.value,
      )
    ) {
      return true;
    }
    if (!canStorePastedSecrets) return false;
    setPendingKeys(
      (current) => appendPendingKeys(current, paste.secrets),
      requiresSelections ? composerDraftTargetKey : attachmentTargetKey,
    );
    if (requiresSelections) {
      toastManager.add({
        type: "info",
        title: gt`This answer requires a selection. Review the pasted keys in your draft after answering.`,
      });
      if (!paste.text) return true;
    }
    const remaining = importPastedComposerText(
      { ...clipboard, text: paste.text },
      importContextFragment,
    );
    if (selection && (remaining || selection.start !== selection.end)) {
      applyPromptReplacement(selection.start, selection.end, remaining);
    } else if (remaining) {
      if (!composerEditorRef.current?.pasteAtCodeBlockEnd(remaining))
        insertComposerTextAtEnd(remaining);
    } else {
      focusComposer();
    }
    return true;
  };
  const removeKey = useStableCallback((id: number) =>
    setPendingKeys((current) => current.filter((key) => key.id !== id)),
  );
  const pastePlainKey = useStableCallback((id: number) => {
    const item = keys.find((key) => key.id === id);
    if (item && insertComposerTextAtEnd(item.text, { ensureLeadingBoundary: true })) removeKey(id);
  });
  const renameKey = useStableCallback((id: number, name: string) => {
    setPendingKeys((current) => current.map((key) => (key.id === id ? { ...key, name } : key)));
  });
  const replaceKey = useStableCallback((id: number) => {
    const item = keys.find((key) => key.id === id);
    if (!item) return;
    const saved = pastedSecretReferenceFiles(promptRef.current).find(
      (ref) => ref.name === item.name,
    );
    if (saved) applyPromptReplacement(saved.start, saved.end, "");
    else {
      const original = keys.find((key) => key.name === item.name);
      if (original && original.id !== id) removeKey(original.id);
    }
  });
  /** `insertAt` places the references where the dialog opened, while the draft is unchanged. */
  const saveKeys = async (
    pending: typeof keys,
    insertAt?: { readonly prompt: string; readonly at: number },
  ) => {
    try {
      const saved = [];
      for (const key of pending) {
        const threadId = activeThreadId ?? routeThreadRef.threadId;
        const result = await storeKey({
          environmentId,
          input:
            key.reference === undefined
              ? { threadId, value: key.value }
              : { threadId, reference: key.reference },
        });
        if (
          !composerMountedRef.current ||
          attachmentTargetKey !== attachmentTargetKeyRef.current ||
          !isPendingKey(attachmentTargetKey, key) ||
          (draftId &&
            useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId !==
              environmentId)
        )
          return;
        if (result._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt`Could not secure all keys. Try again.`,
            // A provider read can fail for a reason the user can fix, like a locked vault.
            ...(key.reference !== undefined && !isAtomCommandInterrupted(result)
              ? { description: secretRequestFailureMessage(squashAtomCommandFailure(result), m) }
              : {}),
          });
          break;
        }
        saved.push({ key, file: result.value.file });
      }
      const liveNames = new Set(
        pastedSecretReferenceFiles(promptRef.current).map((ref) => ref.name),
      );
      const ready = saved.filter(({ key }) => !liveNames.has(key.name));
      const references = ready.map(({ key, file }) => pastedSecretReference(key.name, file));
      const insertOptions = { ensureLeadingBoundary: true, reservedDraftKey: attachmentTargetKey };
      const text = references.join(" ") + " ";
      if (
        references.length &&
        (insertAt?.prompt === promptRef.current
          ? insertComposerTextStable(text, insertAt.at, insertOptions)
          : insertComposerTextAtEndStable(text, insertOptions))
      ) {
        const inserted = new Set(ready.map(({ key }) => key));
        setPendingKeys((current) => current.filter((key) => !inserted.has(key)));
      }
    } catch {
      toastManager.add({ type: "error", title: gt`Could not secure all keys. Try again.` });
    }
  };
  // A key added while another save runs is saved right after it instead of being left pending.
  const queuedSave = useRef<{ readonly insertAt?: Parameters<typeof saveKeys>[1] } | null>(null);
  const secureKeys = function secure(
    pending: typeof keys = keys,
    insertAt?: Parameters<typeof saveKeys>[1],
  ) {
    if (!canStorePastedSecrets || duplicateNames) return;
    if (savingRef.current) {
      queuedSave.current = insertAt === undefined ? {} : { insertAt };
      return;
    }
    savingRef.current = true;
    setSavingKeys(true);
    const draftKey = attachmentTargetKey;
    pendingDraftWork.begin(draftKey);
    void saveKeys(pending, insertAt).finally(() => {
      pendingDraftWork.end(draftKey);
      savingRef.current = false;
      setSavingKeys(false);
      const queued = queuedSave.current;
      queuedSave.current = null;
      if (queued !== null) secure(getPendingKeys(draftKey), queued.insertAt);
    });
  };
  const secureKeysStable = useStableCallback(secureKeys);
  const openAddSecret = useStableCallback(() =>
    startAddingSecret(readLiveComposerSelection().start),
  );
  // An explicitly added key is secured right away, with any keys already waiting beside it.
  const addSecret = (name: string, secret: PastedSecretSource) => {
    const insertAt = addingSecret?.insertAt;
    const key =
      "value" in secret
        ? { name, value: secret.value, text: secret.value }
        : {
            name,
            value: secret.reference.reference,
            text: secret.reference.reference,
            reference: secret.reference,
          };
    setPendingKeys((current) => appendPendingKeys(current, [key]));
    secureKeys(getPendingKeys(attachmentTargetKey), insertAt);
  };

  const routeTrustedClipboardImage = (
    clipboardData: DataTransfer,
    trusted: boolean,
    appendAtEnd: boolean,
  ) => {
    const takeImage = wslImagePasteReader(clipboardData, trusted);
    if (!takeImage) return false;
    const draftKey = attachmentTargetKeyRef.current;
    void pendingDraftWork.stageAttachment(draftKey, async () => {
      const png = await takeImage().catch(() => null);
      // An empty clipboard is a no-op and must not invalidate an already queued send.
      if (!png) return true;
      if (!composerMountedRef.current || attachmentTargetKeyRef.current !== draftKey) return false;
      if (appendAtEnd) composerEditorRef.current?.focusAtEnd();
      const file = new File([Uint8Array.from(png)], "image.png", { type: "image/png" });
      const result = await stageComposerAttachments([file]);
      return result.staged > 0;
    });
    return true;
  };
  const composerPasteActions = {
    hasActiveThread: activeThreadId !== null,
    pasteAsTextShortcutUntilRef,
    addFolders: addComposerFoldersStable,
    addAttachments: addComposerAttachments,
    foldText: foldPastedText,
    reportImageNotReady: () =>
      setThreadError(
        activeThreadId,
        m(msg("The pasted image has not finished copying. Paste again in a moment.")),
      ),
  };
  const routeComposerPasteAtEnd = useStableCallback(
    (clipboardData: DataTransfer, bypassAutoAttachment: boolean, trusted: boolean) => {
      const draftKey = attachmentTargetKeyRef.current;
      return routeComposerPaste(
        clipboardData,
        (plainTextOnly) =>
          readPastedComposerClipboard(clipboardData, plainTextOnly || isLiteralPendingAnswer),
        bypassAutoAttachment,
        {
          ...composerPasteActions,
          handleImage: () => routeTrustedClipboardImage(clipboardData, trusted, true),
          beforeAttach: () => composerEditorRef.current?.focusAtEnd(),
          afterAttachFiles: (inserted) => {
            const sameDraft =
              composerMountedRef.current && attachmentTargetKeyRef.current === draftKey;
            if (!inserted && sameDraft) focusComposer();
          },
          reportImageNotReady: () => {
            composerPasteActions.reportImageNotReady();
            focusComposer();
          },
          handleText: (paste) => offerToStorePastedSecret(paste, clipboardData, null),
        },
      );
    },
  );
  const onComposerPaste: ComposerPromptEditorProps["onPaste"] = (event, readClipboard) => {
    if (speechInput.freezesEditor) {
      event.preventDefault();
      return;
    }
    handleComposerPaste(event, readClipboard, {
      ...composerPasteActions,
      handleImage: () => routeTrustedClipboardImage(event.clipboardData, event.isTrusted, false),
      handleText: (paste) =>
        offerToStorePastedSecret(paste, event.clipboardData, readLiveComposerSelection()),
    });
  };
  const onComposerPasteStable = useStableCallback(onComposerPaste);
  const insertContextReferencesAtCaret = (
    references: ReadonlyArray<ComposerContextReference>,
  ): boolean =>
    insertComposerText(`${references.map(formatInlineContextReference).join(" ")} `, "cursor", {
      ensureLeadingBoundary: true,
    });
  const insertContextReferencesAtCaretStable = useStableCallback(insertContextReferencesAtCaret);
  const setContextInsertionHandler = useComposerDraftStore(
    (store) => store.setContextInsertionHandler,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this composer's context insertion handler in the draft store for the current target
  useEffect(() => {
    return setContextInsertionHandler(composerDraftTarget, insertContextReferencesAtCaretStable);
  }, [composerDraftTarget, insertContextReferencesAtCaretStable, setContextInsertionHandler]);

  // Capture drops before the editor; mention handlers own native propagation and moves.
  const composerMentionDragHandlers = makeComposerMentionDragHandlers({
    insertMentionAtEnd: (text) =>
      insertComposerTextAtEndStable(text, { ensureLeadingBoundary: true }),
    insertPullRequestAtEnd: (pullRequest) => {
      const comment = buildPullRequestReferenceContext(pullRequest);
      const inserted = insertComposerTextAtEndStable(
        `${formatInlineContextReference(reviewCommentContextReference(comment))} `,
        { ensureLeadingBoundary: true },
      );
      if (inserted) {
        addComposerDraftReviewComment(composerDraftTarget, comment, { appendReference: false });
      }
      return inserted;
    },
    setDragActive: setIsDragOverComposer,
    onInsertRejected: () => {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The composer is busy; try again once it is ready.`,
      });
    },
  });

  const attachDroppedThreadFile = useEffectEvent(
    async (file: File, addition: AttachmentAddition) =>
      (await stageComposerAttachments([file], { addition })).staged > 0,
  );
  const importDroppedThread = useEffectEvent(
    async (ref: ScopedThreadRef, isActive: () => boolean) => {
      const targetKey = attachmentTargetKey;
      pendingDraftWork.begin(targetKey);
      const loadingToast = toastManager.add({
        type: "loading",
        title: gt`Loading thread context…`,
        timeout: 0,
        data: { threadRef: routeThreadRef, hideCopyButton: true },
      });
      const importResult = await settlePromise(() =>
        importComposerThreadAttachment({
          targetKey,
          pendingImports: pendingThreadImportsRef.current,
          countReservedAttachments: countReservedAttachmentsStable,
          load: async () => {
            const result = await loadThreadTranscript({
              environmentId: ref.environmentId,
              input: { threadId: ref.threadId },
            });
            if (result._tag !== "Success") {
              throw squashAtomCommandFailure(result);
            }
            return threadContextAttachment(ref.environmentId, result.value);
          },
          isActive,
          attach: attachDroppedThreadFile,
          onLimitReached: () => {
            if (activeThreadId) {
              setThreadError(
                activeThreadId,
                gt`${plural(
                  { count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS },
                  {
                    one: part`You can attach up to ${{ count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
                    other: part`You can attach up to ${{ count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
                  },
                )}`,
              );
            }
          },
        }),
      );
      if (importResult._tag === "Failure" || !importResult.value)
        invalidatePendingSubmit(targetKey);
      if (importResult._tag === "Failure" && isActive()) {
        const error = squashAtomCommandFailure(importResult);
        toastManager.add({
          type: "error",
          title: gt`Unable to read the dropped thread`,
          description:
            isEnvironmentRequestInvalidError(error) &&
            error.reason === "thread_transcript_too_large"
              ? gt`This thread exceeds the attachment size limit. Try a shorter thread.`
              : gt`Check that its environment is connected and up to date, then try again.`,
        });
      }
      toastManager.close(loadingToast);
      pendingDraftWork.end(targetKey);
    },
  );

  useThreadContextDrop(composerFormRef, environmentId, attachmentTargetKey, (refs, isActive) => {
    if (speechInput.freezesEditor) return;
    const records = refs.flatMap((ref) => {
      const record = droppedThreadContextRecord(ref, readThreadShell(ref));
      if (!record) return [];
      // Keep the legacy transcript fallback for unlinked servers that cannot use live references.
      if (
        ref.environmentId !== environmentId &&
        !linkedEnvironments.has(ref.environmentId) &&
        readUnavailableThreadReference(
          formatInlineContextReference(threadContextReference(record)),
          [record],
          environmentId,
        )?.reason === "unsupported"
      ) {
        void importDroppedThread(
          ref,
          () => isActive() && attachmentTargetKeyRef.current === attachmentTargetKey,
        );
        return [];
      }
      return [record];
    });
    if (records.length === 0) return;
    if (questionAttachmentTarget !== null) {
      const canAnswer =
        canOperateThread &&
        !activePendingIsResponding &&
        activePendingProgress?.activeQuestion?.allowCustomAnswer !== false;
      const text = `${records
        .map((record) => formatInlineContextReference(threadContextReference(record)))
        .join(" ")} `;
      const snapshot = readComposerSnapshotStable();
      const cursor = snapshot.expandedCursor;
      const inserted =
        canAnswer &&
        applyPromptReplacementStable(
          cursor,
          extendReplacementRangeForTrailingSpace(snapshot.value, cursor, text),
          `${leadingBoundary(snapshot.value, cursor)}${text}`,
        );
      if (!inserted) {
        toastManager.add({
          type: "error",
          title: gt`Unable to add thread`,
          description: gt`The composer is busy; try again once it is ready.`,
        });
        return;
      }
      addComposerDraftThreadContexts(questionAttachmentTarget, records, {
        appendReference: false,
      });
      if (isComposerCollapsedMobile) expandMobileComposerStable();
    } else {
      addComposerDraftThreadContexts(composerDraftTarget, records);
    }
  });

  const onComposerMentionDragLeaveCapture = (event: React.DragEvent<HTMLFormElement>) => {
    if (!dataTransferHasComposerMention(event.dataTransfer.types)) return;
    event.stopPropagation();
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsDragOverComposer(false);
  };

  // Escape can cancel without dragleave; clear highlights on bubbling dragend.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window dragend listener clears the drop highlight when a drag is cancelled without dragleave
  useEffect(() => {
    if (!isDragOverComposer) return;
    const onWindowDragEnd = () => {
      setIsDragOverComposer(false);
    };
    window.addEventListener("dragend", onWindowDragEnd);
    return () => window.removeEventListener("dragend", onWindowDragEnd);
  }, [isDragOverComposer]);
  const handleInterruptPrimaryAction = () => {
    void onInterrupt();
  };
  const handleInterruptPrimaryActionStable = useStableCallback(handleInterruptPrimaryAction);
  const openModelPicker = () => {
    if (composerControlsHidden) {
      cancelComposerFrame(composerBlurFrameRef);
      setIsComposerFocused(true);
    }
    setIsComposerModelPickerOpen(true);
  };
  const openModelPickerStable = useStableCallback(openModelPicker);

  const promptSnippets = useComposerPromptSnippets({
    environmentId,
    keybindings,
    target: attachmentTargetKey,
    available: canOperateThread && pendingUserInputs.length === 0,
    disabled: projectSelectionRequired,
    readSnapshot: readComposerSnapshotStable,
    insert: applyPromptReplacementStable,
    focusAt: (cursor) => composerEditorRef.current?.focusAt(cursor),
  });

  const composerBelongsToThread = (threadRef: ScopedThreadRef) =>
    threadRef.environmentId === environmentId && threadRef.threadId === activeThreadId;

  useImperativeHandle(
    composerRef,
    () => ({
      focusAtEnd: () => {
        composerEditorRef.current?.focusAtEnd();
      },
      focusAt: (cursor: number) => {
        composerEditorRef.current?.focusAt(cursor);
      },
      addDroppedFiles: addComposerAttachmentsAndFocus,
      acceptsNewAttachments: !speechInput.freezesEditor,
      attachFilesToThread: (threadRef, files, options) => {
        if (!composerBelongsToThread(threadRef)) return null;
        const draftKey = attachmentTargetKeyRef.current;
        // A preview read already claimed this draft before dictation locked new edits.
        if (speechInput.freezesEditor && options?.reservedDraftKey !== draftKey) return null;
        return stageComposerAttachments(files, options).then(({ inserted, staged }) => {
          // Intake can finish after a switch to another chat; leave that chat's caret alone.
          const sameDraft =
            composerMountedRef.current && attachmentTargetKeyRef.current === draftKey;
          if (!inserted && sameDraft && options?.focus !== false) focusComposer();
          return staged > 0;
        });
      },
      getAttachmentTargetKey: () => attachmentTargetKeyRef.current,
      attachmentLimitFor: (threadRef, file) => {
        if (!composerBelongsToThread(threadRef)) return null;
        // Images are compressed during intake, so only the app ceiling applies before reading.
        if (classifyComposerAttachmentFile(file) !== "file") {
          return { maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES, indirectRoute: null };
        }
        return fileStagingLimit === null
          ? { error: gt`This server does not support file attachments.` }
          : { maxBytes: fileStagingLimit, indirectRoute: indirectUploadRoute };
      },
      attachLocalFilePathToThread: (threadRef, path) => {
        if (speechInput.freezesEditor || !composerBelongsToThread(threadRef)) return null;
        // The caller can upload instead, so the backend must be known to share this disk.
        if (resolveFolderTarget(false) === "remote") return Promise.resolve(false);
        const draftKey = attachmentTargetKeyRef.current;
        return pendingDraftWork.stageAttachment(draftKey, async () => {
          const result = await insertLocalFileFallbackPathsStable([{ path, fallbackError: "" }], {
            originTargetKey: draftKey,
          });
          return result.insertedCount > 0;
        });
      },
      addDroppedFolders: addComposerFoldersStable,
      hasPendingAttachments: () =>
        countPreparingComposerImages(attachmentTargetKey) > 0 ||
        pendingDraftWork.has(attachmentTargetKey),
      insertTextAtEnd: insertComposerTextAtEndStable,
      pasteTextAtEnd: (clipboardData, options) => {
        if (!canInsertComposerText) return false;
        const shortcutArmed = consumePasteAsTextShortcut(pasteAsTextShortcutUntilRef);
        const bypassAutoAttachment = options.bypassAutoAttachment || shortcutArmed;
        const routed = routeComposerPasteAtEnd(
          clipboardData,
          bypassAutoAttachment,
          options.trusted,
        );
        if (routed.handled) return true;
        const paste = routed.paste;
        if (composerEditorRef.current?.pasteAtCodeBlockEnd(readPastedPlainText(clipboardData)))
          return true;
        const promptLength = promptRef.current.length;
        if (
          !paste.hasCopiedContext &&
          foldPastedText(paste.text, bypassAutoAttachment, {
            start: promptLength,
            end: promptLength,
          })
        ) {
          focusComposer();
          return true;
        }
        return insertComposerTextAtEndStable(paste.text, { clipboardPaste: paste });
      },
      citeAssistantText: (citation, sourceAnchor) =>
        insertComposerTextStable(
          formatAssistantCitationForComposer(citation, citation.comment),
          "cursor",
          {
            ensureLeadingBoundary: true,
            ...(sourceAnchor ? { citationCommentAnchor: sourceAnchor } : {}),
          },
        ),
      replyToResponse: (response) => {
        // An open question owns the composer, and its answer would not carry the reply.
        if (speechInput.freezesEditor || pendingUserInputs.length > 0 || projectSelectionRequired)
          return false;
        setComposerDraftReplyTo(composerDraftTarget, response);
        focusComposer();
        return true;
      },
      openModelPicker: openModelPickerStable,
      stepReasoningEffort: (direction) => {
        if (noProviderAvailable || pendingUserInputs.length > 0 || isEditingQueuedMessage) {
          return;
        }
        const change = getComposerReasoningStep(
          {
            provider: selectedProvider,
            instanceId: selectedInstanceId,
            model: selectedModel,
            models: selectedProviderModels,
            modelOptions: composerModelOptions?.[selectedInstanceId],
            reportedModelSelection,
            prompt: promptRef.current,
            cursor: readComposerSnapshotStable().expandedCursor,
            direction,
          },
          m,
        );
        if (!change) return;
        useComposerDraftStore
          .getState()
          .setProviderModelOptions(composerDraftTarget, selectedProvider, change.modelOptions, {
            instanceId: selectedInstanceId,
            model: selectedModel,
            persistSticky: true,
          });
        applyThreadModelPick(composerDraftTarget);
        if (change.prompt !== promptRef.current) {
          applyPromptReplacementStable(0, promptRef.current.length, change.prompt, {
            expandedCursorAfterReplace: change.cursor,
          });
        }
      },
      toggleModelPicker: () => {
        if (isComposerModelPickerOpen) {
          setIsComposerModelPickerOpen(false);
        } else {
          openModelPickerStable();
        }
      },
      openControl: (command) => {
        if (promptSnippets.openControl(command)) return;
        cancelComposerFrame(composerBlurFrameRef);
        flushSync(() => setIsComposerFocused(true));
        const shell = composerFormRef.current?.closest('[data-slot="composer-shell"]');
        const trigger = Array.from(
          shell?.querySelectorAll<HTMLButtonElement>(
            `button[data-composer-shortcut~="${command}"]:not(:disabled)`,
          ) ?? [],
        ).find(
          (element) =>
            !element.closest("[inert]") && element.checkVisibility({ visibilityProperty: true }),
        );
        if (!trigger) return;
        if (trigger.getAttribute("aria-expanded") !== "true") closeOpenPopups();
        trigger.focus({ preventScroll: true });
        if (command === "composer.mode") markOpenToPermissions(trigger);
        if (command === "composer.effort") markOpenToEffort(trigger);
        trigger.click();
      },
      compactContext: compactThreadContextStable,
      isModelPickerOpen: () => isComposerModelPickerOpen,
      isVoiceInputActive: () => voiceInputActive,
      requestStop: () => {
        const stop = (isComposerCollapsedMobile ? collapsedStopRef : footerStopRef).current;
        stop?.requestStop();
        return stop !== null;
      },
      isCaretAtStart: () => {
        const range = composerEditorRef.current?.readSelectionRange();
        return range !== undefined && range.start === 0 && range.end === 0;
      },
      readSnapshot: () => {
        return readComposerSnapshotStable();
      },
      resetCursorState: (options?: {
        cursor?: number;
        prompt?: string;
        detectTrigger?: boolean;
      }) => {
        const promptForState = options?.prompt ?? promptRef.current;
        const requestedCursor = options?.cursor ?? 0;
        const cursor = Math.max(
          0,
          Math.min(
            promptForState.length,
            Number.isFinite(requestedCursor) ? Math.floor(requestedCursor) : promptForState.length,
          ),
        );
        setComposerHighlightedItemId(null);
        setComposerCursor(cursor);
        resetComposerTrigger(
          options?.detectTrigger && !isLiteralPendingAnswer
            ? detectComposerTrigger(promptForState, cursor)
            : null,
        );
      },
      addTerminalContext: (selection: TerminalContextSelection) => {
        if (speechInput.freezesEditor || !activeThread) return;
        // Only a pasted terminal chip can join an answer; a direct selection waits for the question.
        if (activePendingProgress) {
          toastManager.add({
            type: "info",
            title: m(msg("Terminal output can't be added to a question answer.")),
            description: m(msg("Answer or dismiss the question first, then add it to chat.")),
          });
          return;
        }
        const snapshot = readComposerSnapshotStable();
        const context = {
          id: randomUUID(),
          threadId: activeThread.id,
          createdAt: new Date().toISOString(),
          ...selection,
        };
        const insertion = insertInlineContextReference(
          snapshot.value,
          snapshot.expandedCursor,
          terminalContextReference(context),
        );
        const inserted = insertComposerDraftTerminalContext(
          composerDraftTarget,
          insertion.prompt,
          context,
          composerTerminalContexts.length,
        );
        if (!inserted) return;
        promptRef.current = insertion.prompt;
        setComposerCursor(insertion.cursor);
        setComposerTrigger(detectComposerTrigger(insertion.prompt, insertion.cursor));
        window.requestAnimationFrame(() => {
          composerEditorRef.current?.focusAt(insertion.cursor);
        });
      },
      getSendContext: () => ({
        answeringPendingUserInput: activePendingProgress !== null,
        shownPendingApprovalIds: pendingApprovals
          .map((approval) => approval.requestId)
          .filter((requestId) => !heldRequestIds.has(requestId)),
        prompt: promptRef.current,
        images: composerImagesRef.current,
        files: composerFilesRef.current,
        terminalContexts: composerTerminalContextsRef.current,
        previewAnnotations: composerPreviewAnnotations,
        reviewComments: composerReviewComments,
        threadContexts: composerThreadContexts,
        environmentContexts: composerEnvironmentContexts,
        selectedPromptEffort,
        selectedModelSelection,
        multipleModelSelections:
          routeKind === "draft" && multipleModelSelections !== null
            ? multipleModelSelections.map((selection) =>
                selection.instanceId === selectedModelSelection.instanceId &&
                selection.model === selectedModelSelection.model
                  ? selectedModelSelection
                  : selection,
              )
            : null,
        providerAvailable:
          multipleModelSelections !== null ||
          (!noProviderAvailable && providerSendBlockReason === null),
        selectedProvider,
        selectedModel,
        selectedProviderModels,
      }),
      setMultipleModelSelections,
      validateProviderInput: (providerInput: string) => {
        const validationMessage = getComposerSubmissionValidationMessage(
          {
            prompt: promptRef.current,
            providerInput,
            submissionTarget: "provider-turn",
          },
          m,
        );
        providerInputRejectedRef.current = validationMessage !== null;
        setProviderInputSubmissionError(
          validationMessage === null
            ? null
            : {
                message: validationMessage,
                inputs: [
                  composerPreviewAnnotations,
                  composerReviewComments,
                  composerTerminalContexts,
                  promptRef.current,
                  selectedModel,
                  selectedPromptEffort,
                  selectedProvider,
                ] as const,
              },
        );
        return validationMessage === null;
      },
    }),
    [
      activeThread,
      activeThreadId,
      addComposerAttachments,
      stageComposerAttachments,
      fileStagingLimit,
      indirectUploadRoute,
      gt,
      addComposerFoldersStable,
      canInsertComposerText,
      foldPastedText,
      composerDraftTarget,
      composerModelOptions,
      isEditingQueuedMessage,
      composerCursor,
      activePendingProgress,
      pendingApprovals,
      heldRequestIds,
      composerTerminalContexts,
      insertComposerDraftTerminalContext,
      setComposerDraftReplyTo,
      insertComposerTextStable,
      insertComposerTextAtEndStable,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerTerminalContextsRef,
      composerPreviewAnnotations,
      composerReviewComments,
      composerThreadContexts,
      composerEnvironmentContexts,
      focusComposer,
      environmentId,
      primaryEnvironmentId,
      isLiteralPendingAnswer,
      pendingUserInputs.length,
      projectSelectionRequired,
      speechInput.freezesEditor,
      voiceInputActive,
      applyPromptReplacementStable,
      isComposerModelPickerOpen,
      openModelPickerStable,
      readComposerSnapshotStable,
      promptSnippets.openControl,
      resetComposerTrigger,
      setComposerTrigger,
      selectedModel,
      selectedInstanceId,
      reportedModelSelection,
      selectedModelSelection,
      multipleModelSelections,
      setMultipleModelSelections,
      routeKind,
      noProviderAvailable,
      providerSendBlockReason,
      selectedPromptEffort,
      selectedProvider,
      selectedProviderModels,
      compactThreadContextStable,
      isComposerCollapsedMobile,
      routeComposerPasteAtEnd,
    ],
  );

  // Built outside the form's JSX so typing, which rebuilds that JSX, leaves them cached.
  const composerAttachmentMediaRow =
    !isComposerCollapsedMobile &&
    (uncommittedSnapShotIds.length > 0 ||
      composerVideos.length > 0 ||
      standaloneComposerImages.length > 0 ||
      preparingComposerImages.length > 0) ? (
      <ComposerAttachmentMediaRow
        images={composerImages}
        expandedImages={standaloneComposerImages}
        preparingImages={preparingComposerImages}
        videos={composerVideos}
        pendingSnapShotAnimations={pendingSnapShotAnimations}
        pendingSnapShotIds={pendingSnapShotIds}
        uncommittedSnapShotIds={uncommittedSnapShotIds}
        nonPersistedImageIds={nonPersistedComposerImageIds}
        snapShotAnimations={settings.snapShotAnimations}
        supportsAttachmentUploads={supportsAttachmentUploads}
        maxFileAttachmentBytes={maxFileAttachmentBytes}
        environmentId={environmentId}
        attachmentDraftTarget={attachmentDraftTarget}
        canOperateThread={canOperateThread}
        onCopySnapshot={copyComposerSnapshotStable}
        onSaveImageEdit={saveComposerImageEditStable}
        onExpandImage={onExpandImage}
        onFileOpen={onFileOpen}
        onRemoveImage={removeComposerImage}
        onRemoveFile={removeComposerFileFromDraft}
      />
    ) : null;
  const composerAttachmentFileList =
    !isComposerCollapsedMobile && composerOtherFiles.length > 0 ? (
      <ComposerAttachmentFileList
        files={composerOtherFiles}
        resolvedTheme={resolvedTheme}
        supportsAttachmentUploads={supportsAttachmentUploads}
        maxFileAttachmentBytes={maxFileAttachmentBytes}
        fileStagingLimit={fileStagingLimit}
        environmentId={environmentId}
        attachmentDraftTarget={attachmentDraftTarget}
        canOperateThread={canOperateThread}
        onPreviewFile={setPreviewFileId}
        onRemoveFile={removeComposerFileFromDraft}
      />
    ) : null;
  const composerAttachButton =
    showComposerAttachAction && !speechInput.freezesEditor ? (
      <ComposerAttachButton
        onOpenPicker={() => composerAttachInputRef.current?.click()}
        onPickFolder={canPickLocalFolder ? pickComposerFolderStable : undefined}
        onAddSecret={
          canStorePastedSecrets && !requiresSelections ? () => openAddSecret() : undefined
        }
      />
    ) : null;
  // Resolved outside the footer's JSX: inline, the prompt becomes a dependency of the whole footer and every typed character rebuilds it.
  const alternateSendShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "composer.sendAlternate",
    {
      context: {
        composerFocus: true,
        draftThreadRoute: routeKind === "draft",
        turnRunning: true,
        composerRequiresModifier: composerRequiresModifier(settings.sendShortcut, prompt),
      },
    },
  );
  const stopShortcutLabel = backgroundThread
    ? null
    : shortcutLabelForCommand(keybindings, "thread.stop", {
        context: { composerEmpty: true, turnRunning: true },
      });
  const composerForm = (
    <form
      ref={composerFormRef}
      onSubmit={submitComposerStable}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          composerSendHeld &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          cancelHeldSend();
        }
      }}
      onFocusCapture={(event) => {
        const activeElement = event.target;
        if (
          activeElement instanceof Element &&
          activeElement.closest('[data-testid="composer-editor"]')
        ) {
          onTypingGuardFocus();
        }
        if (composerControlsCollapsed && isInsideRestingComposerControlScope(activeElement)) {
          return;
        }
        if (isInsideCollapsedComposerControls(activeElement)) {
          return;
        }
        cancelComposerFrame(composerBlurFrameRef);
        setIsComposerFocused(true);
      }}
      onBlurCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-testid="composer-editor"]')
        ) {
          pendingPromptHistoryRef.current = null;
          onTypingGuardBlur();
        }
        scheduleComposerCollapseCheck();
      }}
      onDragEnterCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        composerMentionDragHandlers.onDragEnter(event);
      }}
      onDragOverCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        composerMentionDragHandlers.onDragOver(event);
      }}
      onDragLeaveCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        onComposerMentionDragLeaveCapture(event);
      }}
      onDropCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        composerMentionDragHandlers.onDrop(event);
      }}
      className="mx-auto w-full min-w-0 max-w-(--chat-content-max-width)"
      data-chat-composer-form="true"
      {...threadContextDropTargetProps()}
    >
      {promptSnippets.dialog}
      {dictationPill === null || composerSuggestionsVisible ? null : dictationPillHost ? (
        createPortal(dictationPill, dictationPillHost)
      ) : (
        // Keep the composer and its banners in place under the floating meter.
        <div className="relative">{dictationPill}</div>
      )}
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          <ComposerBannerStack items={shelfItems} />
          <ReadAloudBar />
          {showComposerTopDrawer ? (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root data-chat-composer-top-drawer="true" variant="info">
                {pendingUserInputs.length > 0 ? (
                  <FileLinkOpenerContext value={openFileLinkFromChat}>
                    <ComposerPendingUserInputPanel
                      pendingUserInputs={pendingUserInputs}
                      cwd={gitCwd ?? undefined}
                      threadRef={routeThreadRef}
                      disabled={!canOperateThread}
                      respondingRequestIds={
                        activePendingIsResponding && activePendingUserInput
                          ? [...respondingRequestIds, activePendingUserInput.requestId]
                          : respondingRequestIds
                      }
                      answers={activePendingDraftAnswers}
                      questionIndex={activePendingQuestionIndex}
                      onToggleOption={onSelectActivePendingUserInputOption}
                      onAdvance={onAdvanceActivePendingUserInput}
                      onDismiss={onDismissActivePendingUserInput}
                    />
                  </FileLinkOpenerContext>
                ) : null}
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : null}
        </ComposerBanner.Column>
        <ComposerStashBadge
          count={stashQueue.length}
          menuOpen={isStashMenuOpen}
          pulseKey={stashPulseKey}
          onToggleMenu={toggleStashMenuStable}
        />
      </ComposerBanner.Dock>
      {showComposerAttachAction && !speechInput.freezesEditor ? (
        <ComposerAttachInput
          ref={composerAttachInputRef}
          onPickFiles={addComposerAttachmentsAndFocus}
        />
      ) : null}
      <div className="relative">
        <div
          data-chat-composer-main-surface="true"
          className={composerMainSurfaceClassName(composerProviderState.composerFrameClassName)}
          ref={composerMainSurfaceRef}
          data-inline-resting-controls="true"
        >
          <div
            ref={composerSurfaceRef}
            data-chat-composer-surface="true"
            data-chat-composer-mobile-collapsed={isComposerCollapsedMobile ? "true" : "false"}
            className={cn(
              "rounded-2xl transition-[background-color] duration-200",
              "in-data-[thread-context-over]:bg-accent/45 in-data-[thread-context-over]:ring-1 in-data-[thread-context-over]:ring-inset in-data-[thread-context-over]:ring-primary/70",
              isDragOverComposer ? "bg-accent/45 ring-1 ring-inset ring-primary/70" : null,
              projectSelectionRequired ? "opacity-75" : null,
              composerProviderState.composerSurfaceClassName,
            )}
          >
            {showCollapsedMobilePromptRow ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <button
                  type="button"
                  data-chat-composer-transition-prompt="true"
                  className={cn(
                    "min-w-0 flex-1 truncate bg-transparent p-0 text-left text-sm focus:outline-none",
                    prompt.trim() ? "text-foreground" : "text-placeholder",
                  )}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={expandMobileComposerStable}
                  aria-label={gt`Expand composer`}
                >
                  {prompt.trim() ? (
                    <CollapsedComposerPromptPreview
                      prompt={prompt}
                      skills={selectedProviderSkills}
                      contextRecords={composerContextRecords}
                      theme={resolvedTheme}
                    />
                  ) : showProviderUnavailable ? (
                    gt`Enable a provider in Settings`
                  ) : prompt.length === 0 && offeredPromptSuggestion !== null ? (
                    <span dir="auto" className="block truncate text-start">
                      {offeredPromptSuggestion}
                    </span>
                  ) : (
                    gt`Ask anything...`
                  )}
                </button>
                {collapsedComposerImagePreviews}
                <CollapsedComposerStopAction
                  key={`${environmentId}:${activeThreadId ?? "new"}`}
                  canOperateThread={canOperateThread}
                  canInterrupt={canInterrupt}
                  stopShortcutLabel={stopShortcutLabel}
                  runId={activeThread?.runtime?.activeRunId ?? null}
                  hasSendableContent={hasMessageToSend}
                  isEditingQueuedMessage={isEditingQueuedMessage}
                  onInterrupt={handleInterruptPrimaryActionStable}
                  stopRef={collapsedStopRef}
                >
                  <button
                    type="button"
                    data-chat-composer-transition-actions="true"
                    className="flex size-8 shrink-0 items-center justify-center rounded-full bg-message-action text-message-action-foreground hover:bg-message-action-hover disabled:opacity-64"
                    disabled={collapsedComposerPrimaryActionDisabled}
                    aria-label={collapsedComposerPrimaryActionLabel}
                    aria-busy={composerSendHeld || isSendBusy || undefined}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (showResumeAction) onResume();
                      else if (props.resumeCompactionTokens !== null && !props.keepFullHistory)
                        expandMobileComposer();
                      else submitComposer();
                    }}
                  >
                    {composerSendHeld || isSendBusy ? (
                      <Spinner size="sm" aria-hidden="true" />
                    ) : showResumeAction ? (
                      <PlayIcon className="size-4 fill-current" aria-hidden="true" />
                    ) : (
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M8 3L8 13M8 3L4 7M8 3L12 7"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                  </button>
                </CollapsedComposerStopAction>
              </div>
            ) : null}

            <div
              ref={(node) => {
                setComposerMenuAnchor(node);
                const stopObserving = observeWrappedPrompt(node);
                return () => {
                  setComposerMenuAnchor(null);
                  stopObserving?.();
                };
              }}
              data-chat-composer-body="true"
              className={cn(
                "relative px-4 pb-2",
                "pt-3.5 sm:pt-4",
                isComposerCollapsedMobile && "hidden",
              )}
            >
              {isStashMenuOpen && !composerMenuOpen && (
                <ComposerCommandMenuLayer anchor={composerMenuAnchor} canOverflowTop>
                  <ComposerStashMenu
                    environmentId={environmentId}
                    composerFormRef={composerFormRef}
                    entries={stashQueue}
                    stashShortcutLabel={shortcutLabelForCommand(keybindings, "composer.stash", {
                      context: {
                        terminalFocus: false,
                        terminalOpen,
                        modelPickerOpen: false,
                      },
                    })}
                    onRestore={restoreStashEntryStable}
                    onDelete={deleteStashEntryStable}
                    onClose={closeStashMenu}
                  />
                </ComposerCommandMenuLayer>
              )}

              <div role="status" aria-atomic="true" className="sr-only">
                {composerSuggestionsVisible && composerMenuItems.length === 0
                  ? isComposerMenuLoading
                    ? composerTriggerKind === "pull-request"
                      ? gt`Finding pull request...`
                      : composerTriggerKind === "skill" || composerTriggerKind === "slash-command"
                        ? gt`Searching workspace skills...`
                        : gt`Searching workspace files...`
                    : composerMenuEmptyState
                  : ""}
              </div>
              <DeferredComposerCommandMenuLayer
                open={composerSuggestionsVisible}
                anchor={composerMenuAnchor}
              >
                {dictationPill}
                <ComposerCommandMenu
                  listId={composerSuggestionListId}
                  composerFormRef={composerFormRef}
                  items={composerMenuItems}
                  resolvedTheme={resolvedTheme}
                  isLoading={isComposerMenuLoading}
                  triggerKind={composerTriggerKind}
                  emptyStateText={composerMenuEmptyState}
                  searchStatus={composerMenuSearchStatus}
                  activeItemId={activeComposerMenuItem?.id ?? null}
                  onHighlightedItemChange={onComposerMenuItemHighlightedStable}
                  onSelect={onSelectComposerItemStable}
                  onDismiss={onDismissComposerMenuStable}
                />
              </DeferredComposerCommandMenuLayer>

              <div className="contents" inert={speechInput.freezesEditor || undefined}>
                {!isComposerCollapsedMobile && queuedTiles && queuedTiles.length > 0 && (
                  <ComposerQueuedAttachmentRow
                    attachments={queuedTiles}
                    environmentId={environmentId}
                    onOpen={onFileOpen}
                    onRemove={onRemoveEditingQueuedAttachment}
                  />
                )}
                {composerAttachmentMediaRow}
                {composerAttachmentFileList}
              </div>

              <div
                className={cn(
                  "relative transition-opacity duration-150",
                  composerSendHeld && "opacity-65",
                )}
              >
                {previewFile && !speechInput.freezesEditor ? (
                  <ComposerFilePreviewDialog
                    file={previewFile}
                    onRemove={removeComposerFileFromDraft}
                    onPreviewFileIdChange={setPreviewFileId}
                  />
                ) : null}
                <ComposerContextActionsContext value={composerContextActions}>
                  <ComposerPromptEditor
                    draftKey={composerDraftTargetKey}
                    answeringQuestion={activePendingProgress !== null}
                    // Switching threads lands focus here, so the label names the thread.
                    ariaLabel={
                      activeThread
                        ? gt`Message ${{ title: activeThread.title }}`
                        : gt({ context: "noun, label of the message input" })`Message`
                    }
                    suggestionListId={composerSuggestionListId}
                    activeSuggestionId={
                      composerSuggestionListVisible && activeComposerMenuItem
                        ? composerSuggestionOptionId(
                            composerSuggestionListId,
                            activeComposerMenuItem.id,
                          )
                        : undefined
                    }
                    editorRef={composerEditorRef}
                    richTextEnabled={settings.composerRichTextEnabled}
                    literalText={isLiteralPendingAnswer}
                    isPathQueryActive={isPathQueryActiveStable}
                    value={activePendingProgress ? activePendingProgress.customAnswer : prompt}
                    cursor={composerCursor}
                    contextRecords={composerContextRecords}
                    buildContextClipboardFragment={buildContextClipboardFragmentStable}
                    importContextFragment={importContextFragmentStable}
                    skills={selectedProviderSkills}
                    className={cn(showMobilePendingAnswerActions && "max-sm:pb-12")}
                    onChange={onPromptChangeStable}
                    onCommandKeyDown={onComposerCommandKeyStable}
                    onPageScrollKeyDown={onPageScrollKeyDown}
                    onPageScrollKeyUp={onPageScrollKeyUp}
                    onPageScrollRelease={onPageScrollRelease}
                    onCitationSubmitAndSend={submitCitationAndSendStable}
                    onCitationDraftSave={saveCitationDraftToPromptStable}
                    citationVoiceDraft={citationVoiceDraft}
                    onPaste={onComposerPasteStable}
                    placeholder={
                      isComposerApprovalState
                        ? activePendingApproval?.supportsFeedback
                          ? gt`Send feedback to decline this request`
                          : gt`Send a message to decline and redirect the agent`
                        : activePendingProgress
                          ? isChoiceOnlyPendingQuestion
                            ? gt`Choose an option above`
                            : activePendingProgress.activeQuestion?.options.length === 0
                              ? gt`Type your answer`
                              : gt`Type your own answer, or leave this blank to use the selected option`
                          : projectSelectionRequired
                            ? gt`Choose a project above to start a thread`
                            : showProviderUnavailable
                              ? gt`Enable a provider in Settings to send a message`
                              : (offeredPromptSuggestion ?? m(DEFAULT_COMPOSER_PLACEHOLDER))
                    }
                    placeholderSuffix={
                      offeredPromptSuggestion !== null ? (
                        // The placeholder ignores pointer events so clicks reach the editor; only this hint opts back in.
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={gt`Use suggested prompt`}
                          className="pointer-events-auto relative ms-2 -top-px inline-flex cursor-pointer rounded pointer-coarse:after:absolute pointer-coarse:after:left-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2 [&:hover_kbd]:text-foreground"
                          onPointerDown={(event) => event.preventDefault()}
                          onClick={() => {
                            const accepted = promptSuggestionToAccept(
                              offeredPromptSuggestion,
                              promptRef.current,
                            );
                            if (accepted !== null) applyPromptReplacementStable(0, 0, accepted);
                          }}
                        >
                          <span className="pointer-coarse:hidden">
                            <Kbd dir="ltr" variant="outline">
                              ⇥ Tab
                            </Kbd>
                          </span>
                          <span
                            aria-hidden="true"
                            className="hidden h-5 items-center justify-center rounded-full border border-foreground/15 px-1.5 text-muted-foreground pointer-coarse:inline-flex"
                          >
                            <ArrowRightIcon className="size-3.5" />
                          </span>
                        </button>
                      ) : undefined
                    }
                    disabled={
                      projectSelectionRequired ||
                      isChoiceOnlyPendingQuestion ||
                      activePendingIsResponding ||
                      speechInput.freezesEditor
                    }
                    workspaceUnavailable={isChoiceOnlyPendingQuestion}
                  />
                </ComposerContextActionsContext>
                {showMobilePendingAnswerActions ? (
                  <div
                    data-chat-composer-mobile-pending-actions="true"
                    className="absolute bottom-0 right-0 flex items-center justify-end gap-1"
                  >
                    <ComposerPrimaryActions
                      compact
                      canOperateThread={canOperateThread}
                      pendingAction={pendingPrimaryAction}
                      isRunning={false}
                      forceQueue={forceQueue}
                      canInterrupt={false}
                      isSendBusy={isSendBusy}
                      sendDisabledReason={primaryActionSendDisabledReason}
                      isEnvironmentUnavailable={primaryActionEnvironmentUnavailable}
                      isPreparingWorktree={false}
                      hasSendableContent={false}
                      preserveComposerFocusOnPointerDown
                      onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                      onInterrupt={handleInterruptPrimaryActionStable}
                    />
                  </div>
                ) : null}
              </div>
            </div>

            {keys.length > 0 ? (
              <div className="px-3 pb-2">
                <PastedSecretChips
                  items={keys}
                  savedNames={savedNames}
                  busy={savingKeys}
                  onRemove={removeKey}
                  onPlain={pastePlainKey}
                  onRename={renameKey}
                  onReplace={replaceKey}
                />
              </div>
            ) : null}
            <ComposerPromptLengthValidation
              message={providerInputSubmissionError?.message ?? composerSubmissionError}
            />

            {isComposerCollapsedMobile &&
            speechInput.state.phase === "idle" &&
            // A model download reports in this footer, and its failure opens the setup dialog from it.
            speechDownload === null &&
            !speechInput.setup.open ? null : (
              <div
                data-chat-composer-footer="true"
                className={cn(
                  "flex min-w-0 flex-nowrap items-center overflow-visible px-2 pb-2",
                  pendingUserInputs.length > 0 && "pt-2",
                  showMobilePendingAnswerActions &&
                    keys.length === 0 &&
                    speechInput.state.phase === "idle" &&
                    "hidden sm:flex",
                )}
              >
                {composerAttachButton ? <div className="me-2">{composerAttachButton}</div> : null}
                {keys.length > 0 ? (
                  <Button
                    type="button"
                    size="xs"
                    disabled={duplicateNames || !canStorePastedSecrets || savingKeys}
                    onClick={() => secureKeysStable()}
                  >
                    {keys.length === 1
                      ? gt`Secure key`
                      : gt`Secure all (${{ count: keys.length }})`}
                  </Button>
                ) : null}
                {promptSnippets.trigger}
                <div
                  data-chat-composer-actions="right"
                  data-chat-composer-transition-actions="true"
                  data-chat-composer-primary-actions-compact={
                    isComposerPrimaryActionsCompact ? "true" : "false"
                  }
                  className="relative flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2"
                >
                  <div
                    ref={attachExpandedComposerControls}
                    data-chat-composer-controls="footer"
                    data-chat-composer-footer-controls="true"
                    className={cn("relative flex min-w-0 flex-1 items-center justify-end gap-0.5")}
                  >
                    {composerControls}
                  </div>
                  <ComposerFooterPrimaryActions
                    // Stop state belongs to one thread; the composer stays mounted across threads.
                    key={`${environmentId}:${activeThreadId ?? "new"}`}
                    compact={isComposerPrimaryActionsCompact}
                    canOperateThread={canOperateThread}
                    pendingAction={pendingPrimaryAction}
                    isRunning={(phase === "running" || phase === "connecting") && !draftRunsLocally}
                    canInterrupt={canInterrupt}
                    runId={activeThread?.runtime?.activeRunId ?? null}
                    followUpBehavior={followUpBehavior}
                    canSteer={canSteer}
                    forceQueue={forceQueue}
                    alternateShortcutLabel={alternateSendShortcutLabel}
                    stopShortcutLabel={stopShortcutLabel}
                    voiceInputActive={voiceInputActive}
                    isSendBusy={isSendBusy}
                    isSendHeld={composerSendHeld}
                    sendDisabledReason={primaryActionSendDisabledReason}
                    isEnvironmentUnavailable={primaryActionEnvironmentUnavailable}
                    isPreparingWorktree={isPreparingWorktree}
                    hasSendableContent={hasMessageToSend || voiceInputActive}
                    canResume={showResumeAction}
                    preserveComposerFocusOnPointerDown={isMobileViewport}
                    isEditingQueuedMessage={isEditingQueuedMessage}
                    onSubmitMessage={handleSubmitMessageStable}
                    onResume={onResume}
                    onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                    onInterrupt={handleInterruptPrimaryActionStable}
                    stopRef={footerStopRef}
                    compactBeforeSendTokens={props.resumeCompactionTokens}
                    hideCompactToggle={false}
                    keepFullHistory={props.keepFullHistory}
                    onToggleKeepFullHistory={props.onToggleKeepFullHistory}
                  >
                    {speechControls}
                    <VoiceInputSetup
                      environmentId={speechInput.transcriptionEnvironmentId}
                      open={speechInput.setup.open}
                      step={speechInput.setup.step}
                      status={speechInput.status}
                      model={speechInput.setup.model}
                      language={speechInput.setup.language}
                      downloading={speechInput.setup.downloading}
                      error={speechInput.setup.error}
                      onOpenChange={speechInput.setup.setOpen}
                      onRetryCatalog={speechInput.setup.retryCatalog}
                      onDownload={downloadSpeechModel}
                      onCancelDownload={cancelSpeechModelDownload}
                      onStartRecording={startSetupRecording}
                    />
                  </ComposerFooterPrimaryActions>
                </div>
              </div>
            )}
            {showInlineRestingControls ? (
              <div className="h-8">
                <div
                  ref={setInlineRestingControlsHost}
                  className="absolute bottom-2 inset-x-4 min-w-0"
                >
                  <div
                    ref={attachRestingComposerControls}
                    data-chat-composer-resting-controls="true"
                    aria-hidden={restingControlsVisible ? undefined : true}
                    inert={restingControlsVisible ? undefined : true}
                    className={cn(
                      "relative flex w-max min-w-0 max-w-full items-center gap-1 text-muted-foreground/70 [&_button]:text-xs!",
                      !restingControlsVisible && "invisible",
                    )}
                  >
                    {composerControls}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </form>
  );
  return (
    <>
      {composerForm}
      {addingSecret ? (
        <AddSecretDialog
          environmentId={environmentId}
          takenNames={addingSecret.takenNames}
          onAdd={addSecret}
          close={() => setAddingSecret(null)}
        />
      ) : null}
      {addProviderRequest ? (
        <Suspense fallback={null}>
          <LazyComposerAddProviderDialog
            environmentId={addProviderRequest.environmentId}
            onClose={() =>
              setAddProviderRequest((current) => (current === addProviderRequest ? null : current))
            }
          />
        </Suspense>
      ) : null}
    </>
  );
});
