import { useGT, useLocale, useMessages } from "gt-react-native";
import { readAloudController } from "../read-aloud/playback";
import { registerReadAloudFeed } from "../read-aloud/readAloudFollow";
import { resolveWorktreeSetupAnchorIndex } from "./worktree-setup-state";
import * as Dialog from "../../components/ui/Dialog";
import type { RunId, MessageId } from "@t3tools/contracts/baseSchemas";
import { ThreadContextDivider, ThreadStatusLine } from "./thread-context-divider";
import { ThreadHandoffDivider, ThreadModelSwitchNote } from "./thread-handoff-row";
import { useThreadGuestShare } from "./ThreadGuestShareBar";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import {
  WorktreePreparingHeader,
  WorktreeSetupCard,
  WorktreeSetupDetails,
  worktreeSetupHandedOff,
} from "./worktree-setup-card";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { CHAT_LIST_ANCHOR_OFFSET, resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useDeviceType } from "../../native/native-layout-metrics";
import { useStableCallback } from "../../lib/useStableCallback";
import { isDuoDevice } from "../../lib/device-type";
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Platform, StyleSheet, View, type ViewInstance } from "react-native";
import { FilePreviewModal } from "../../components/ui/FilePreviewModal";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import {
  notifyClipboardWriteStart,
  subscribeClipboardWriteStart,
} from "../../lib/clipboardWriteObserver";
import { useDeadlinePassed } from "../../lib/clock";
import { copyTextWithHaptic, tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { Toast } from "../../components/ui/Toast";
import { VideoPreviewModal } from "../../components/ui/VideoPreviewModal";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useReviewCommentColors } from "../review/ReviewCommentCard";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  createWorkRowCopyCoordinator,
  feedEntryHistoryEndOrdinal,
  threadFeedCompactionLabels,
  threadFeedRunIsUnsettled,
  type WorkRowCopyCoordinator,
  type WorkRowCopyRequest,
  messageFoldRunId,
  threadFeedEntryMatchesSource,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  expandRunFold,
  INITIAL_RUN_FOLDS,
  runFoldsAfterLatestRunChange,
  toggleRunFold,
  type RunFolds,
} from "@t3tools/client-runtime/work-log/run-folds";
import { historyGapSeamsByRow } from "@t3tools/client-runtime/state/threads";
import type { ThreadWorkGroupScrollPosition } from "./thread-feed-scroll-position";
import type { RenderReasoning } from "./thread-work-log";
import {
  appendGuestPendingMessages,
  createPendingTurnAppender,
  createThreadFeedGrouping,
  isCompactionCommandFeedEntry,
  type GroupedThreadFeedRow,
} from "./pending-thread-feed";
import { useWorkflowOpening } from "./thread-workflow-opening";
import {
  THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
} from "./threadFeedEndFollow";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";
import { perfProbe } from "../development/perf-probe-hooks";
import type { ThreadFeedProps } from "./threadFeedProps";
import { renderActivityGroup } from "./ThreadFeedActivityRow";
import { AssistantMarkdownContent } from "./ThreadFeedAssistantMarkdown";
import { MessageImageGalleryScope } from "./ThreadFeedAttachments";
import { renderAuxiliaryFeedRow } from "./ThreadFeedAuxiliaryRows";
import { ThreadFeedGapControl, ThreadFeedLoadEarlierControl } from "./ThreadFeedHistory";
import {
  THREAD_MEDIA_VIEWABILITY_CONFIG,
  ThreadFeedScrollView,
  ThreadMediaVisibility,
  ThreadFeedPlaceholder,
  PerfContentMark,
} from "./ThreadFeedListViews";
import { renderMessageRow } from "./ThreadFeedMessageRow";
import { useThreadFeedMarkdownRenderers } from "./useThreadFeedMarkdownRenderers";
import type { ThreadFeedRowRenderProps } from "./threadFeedRowRenderProps";
import { DisclosureRow, useThreadFeedDisclosure } from "./useThreadFeedDisclosure";
import { useMarkdownStyles } from "./useThreadFeedMarkdownStyles";
import { useThreadFeedMediaPreview } from "./useThreadFeedMediaPreview";
import { useThreadFeedHistoryAutoLoad } from "./useThreadFeedHistoryAutoLoad";
import { useThreadFeedMetrics } from "./useThreadFeedMetrics";
import { useThreadFeedPresentation } from "./useThreadFeedPresentation";
import { useThreadFeedRowSizing } from "./useThreadFeedRowSizing";
import { useThreadFeedViewport } from "./useThreadFeedViewport";
import { useNativeLastUserMessage } from "./useNativeLastUserMessage";

const FEED_PADDING_TOP = 12;

export type { ThreadFeedHistoryControls, ThreadFeedProps } from "./threadFeedProps";

export const ThreadFeed = memo(function ThreadFeed(props: ThreadFeedProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const formatMessageTime = useMessageTimeFormatter();
  // Reading stops on leaving the thread: when another thread shows, or this one closes. Screens
  // opened over it, such as a file preview, keep it reading.
  const readsHere = useCallback(
    () =>
      readAloudController
        .getSnapshot()
        .id?.startsWith(`${props.environmentId}:${props.threadId}:`) === true,
    [props.environmentId, props.threadId],
  );
  useFocusEffect(
    useCallback(() => {
      if (readAloudController.getSnapshot().id && !readsHere()) readAloudController.stop();
    }, [readsHere]),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Closing the thread stops its reading, which outlives the screen otherwise.
  useEffect(
    () => () => {
      if (readsHere()) readAloudController.stop();
    },
    [readsHere],
  );
  const { listRef } = props;
  const workflowOpening = useWorkflowOpening(props.detailRef);
  const guestShare = useThreadGuestShare(props.detailRef);
  const deviceType = useDeviceType();
  const duoColumns = useNativeWorkspaceColumnsSupported() && isDuoDevice(deviceType);
  // Recycling a row disposes its native audio player, so a started clip's row stays rendered.
  const [retainedMediaRowId, setRetainedMediaRowId] = useState<string | null>(null);
  const focused = useIsFocused();
  if (!focused && retainedMediaRowId !== null) setRetainedMediaRowId(null);
  const [toast, setToast] = useState<{ message: string; until: number } | null>(null);
  const toastExpired = useDeadlinePassed(toast?.until ?? null);
  const showToast = (message: string) => setToast({ message, until: Date.now() + 2_000 });
  const copyThought = async (text: string) => {
    if (await tryCopyTextWithHaptic(text)) showToast(gt`Copied`);
    else Dialog.alert(gt`Could not copy`, gt`Try again.`);
  };
  const media = useThreadFeedMediaPreview(props, () => showToast(gt`Saved to Photos`));
  const {
    expandedFile,
    expandedVideo,
    closeFilePreview,
    closeVideoPreview,
    fileShareSourceIdentifier,
    onPressPreview,
    onInlinePlaybackStart,
    markdownLinkHandlers,
  } = media;
  const { themeAppearance } = useAppearancePreferences();
  const workRowCopyRef = useRef<WorkRowCopyCoordinator | null>(null);
  const copyFeedbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewport = useThreadFeedViewport(props);
  const {
    workRowSizing,
    splitLayout,
    viewportWidth,
    viewportHeight,
    horizontalPadding,
    contentLeftInset,
    contentRightInset,
    contentHorizontalPadding,
    contentWidth,
    userBubbleMaxWidth,
    markdownContentWidth,
    reviewCommentBubbleWidth,
    barInset,
    bottomContentInset,
    usesNativeAutomaticInsets,
    topContentInset,
    anchorTopInset,
    handleViewportLayout,
  } = viewport;
  const [interactionState, setInteractionState] = useState<{
    readonly copiedRowId: string | null;
    readonly expandedActionRows: Record<string, boolean>;
    readonly expandedWorkGroups: Record<string, boolean>;
    readonly expandedWorkRows: Record<string, boolean>;
    readonly runFolds: RunFolds;
    readonly revealedMessageId: MessageId | null;
  }>({
    copiedRowId: null,
    expandedActionRows: {},
    expandedWorkGroups: {},
    expandedWorkRows: {},
    runFolds: INITIAL_RUN_FOLDS,
    revealedMessageId: null,
  });
  const {
    copiedRowId,
    expandedActionRows,
    expandedWorkGroups,
    expandedWorkRows,
    runFolds,
    revealedMessageId,
  } = interactionState;
  const expandedTurnIds = runFolds.expandedRunIds;
  const theme = useUniwindTheme();
  const iconSubtleColor = theme["--color-icon-subtle"];
  const { buttonSize: androidButtonSize, smallIconSize: androidIconSize } =
    useAndroidControlSizing();
  const replyActionSize = useMemo(
    () =>
      Platform.OS === "android"
        ? { button: androidButtonSize, icon: androidIconSize }
        : { button: 28, icon: 13 },
    [androidButtonSize, androidIconSize],
  );
  const screenColor = theme["--color-screen"];
  const userBubbleColor = theme["--color-user-bubble"];
  const markdownStyles = useMarkdownStyles(theme);
  const storedMediaSizes = useMemo(() => {
    const sizes: Record<string, { readonly width: number; readonly height: number }> = {};
    for (const entry of props.feed) {
      if (entry.type === "message" && entry.message.mediaSizes) {
        Object.assign(sizes, entry.message.mediaSizes);
      }
    }
    return sizes;
  }, [props.feed]);
  const { renderMarkdownImage, renderViewedImage } = useThreadFeedMarkdownRenderers(
    props,
    media,
    markdownStyles.assistant,
    storedMediaSizes,
    contentWidth,
  );
  const renderReasoning: RenderReasoning = (text, options) => (
    <AssistantMarkdownContent
      markdown={text}
      environmentId={props.environmentId}
      onCopyThought={options?.copyThought ? () => void copyThought(text) : undefined}
      {...(options?.sourceId
        ? {
            citationSource: { threadId: props.threadId, messageId: options.sourceId },
            onCiteAssistantText: props.onCiteAssistantText,
          }
        : {})}
      iconSubtleColor={iconSubtleColor}
      markdownStyles={markdownStyles.assistant}
      linkHandlers={markdownLinkHandlers}
      renderImage={renderMarkdownImage}
      skills={props.skills}
    />
  );
  const reviewCommentColors = useReviewCommentColors();
  const unsettledTurnId = threadFeedRunIsUnsettled(props.latestRun) ? props.latestRun.runId : null;
  const runlessWorkActive = props.runlessWorkActive ?? false;
  const compactionLabelsByEntryId = useMemo(
    () => threadFeedCompactionLabels(props.feed, m),
    [props.feed, m],
  );
  // One sheet for the setup's card, chip, and summary row, so it stays open as setup moves between them.
  const [setupDetailsThreadId, setSetupDetailsThreadId] = useState<string | null>(null);
  const setupDetailsOpen = setupDetailsThreadId === props.threadId && !!props.worktreeSetup;
  const openSetupDetails = () => setSetupDetailsThreadId(props.threadId);
  const [openAnchor, setOpenAnchor] = useState<MessageId | null | undefined>();
  if (openAnchor === undefined && props.feed.length > 0) {
    const lastUser =
      props.openAtLastUserMessage && !props.jumpToMessageId
        ? props.feed.findLast((entry) => entry.type === "message" && entry.message.role === "user")
        : undefined;
    setOpenAnchor(lastUser?.type === "message" ? lastUser.message.id : null);
  }
  if (props.jumpToMessageId && openAnchor) setOpenAnchor(null);
  const jumpsToOpenAnchor = !props.jumpToMessageId && openAnchor != null;
  const {
    feedThreadKey,
    loadedListKey,
    settling,
    handleMetricsChange,
    handleScroll,
    onReady,
    finishOpening,
  } = useThreadFeedMetrics(props, viewport, jumpsToOpenAnchor);
  const [workGroupScrollPositions] = useState(
    () => new Map<string, ThreadWorkGroupScrollPosition>(),
  );
  const [expandedWorkRowHeights] = useState(() => new Map<string, number>());

  // Opening at a message: once the filled list has loaded, the render that sees
  // the jump unfolds a run hiding the message and stops following the end, so
  // the committed list holds the target row with end maintenance off.
  const jumpToMessageId = props.jumpToMessageId ?? openAnchor ?? null;
  const jumpReady = !!jumpToMessageId && loadedListKey === feedThreadKey;
  if (jumpReady && revealedMessageId !== jumpToMessageId) {
    setInteractionState((current) => ({ ...current, revealedMessageId: jumpToMessageId }));
  }
  const [appendPendingTurn] = useState(createPendingTurnAppender);
  const { presentation: basePresentedFeed, failedRunIds } = useThreadFeedPresentation(
    props,
    expandedTurnIds,
    expandedWorkGroups,
    revealedMessageId,
  );
  // Keep these derivations separate so React Compiler can reuse extraData. A fresh
  // extraData makes LegendList recheck fixed sizes for every row, including offscreen ones.
  const presentedFeed = useMemo(
    () =>
      appendGuestPendingMessages(
        appendPendingTurn(basePresentedFeed, { zen: props.toolCallVisibility === "zen" }, m),
        guestShare,
        m,
      ),
    [appendPendingTurn, basePresentedFeed, props.toolCallVisibility, m, guestShare],
  );
  const pendingFoldMessageId =
    presentedFeed.findLast((entry) => entry.type === "pending-fold")?.messageId ?? null;
  const jumpRunId =
    jumpReady &&
    !presentedFeed.some((entry) => threadFeedEntryMatchesSource(entry, jumpToMessageId))
      ? messageFoldRunId(props.feed, jumpToMessageId, presentedFeed, props.latestRun, {
          toolCallVisibility: props.toolCallVisibility ?? "showAll",
          foldBackgroundUpdates: props.foldBackgroundUpdates ?? false,
          hasSubagents: props.onOpenAgents !== undefined,
        })
      : null;
  if (jumpRunId && !expandedTurnIds.has(jumpRunId)) {
    setInteractionState((current) => ({
      ...current,
      runFolds: expandRunFold(current.runFolds, jumpRunId),
    }));
  }
  const handedOffSetup =
    props.worktreeSetup && worktreeSetupHandedOff(props.worktreeSetup)
      ? props.worktreeSetup.snapshot
      : null;
  const setupAnchorIndex =
    props.worktreeSetup || props.preparingWorktree
      ? resolveWorktreeSetupAnchorIndex(presentedFeed, handedOffSetup)
      : -1;
  // As on web, setup still running after the agent took the turn rides on the live Working row.
  const setupFoldRowId =
    handedOffSetup?.phase === "running"
      ? (presentedFeed.find(
          (entry, index) =>
            index > setupAnchorIndex &&
            entry.type === "run-fold" &&
            entry.workingSince !== undefined,
        )?.id ?? null)
      : null;
  const [groupFeed] = useState(createThreadFeedGrouping);
  const groupedFeed = useMemo(
    () =>
      groupFeed(presentedFeed, {
        workflowOpeningMessageId: workflowOpening?.messageId,
        setupAnchorIndex,
        unfoldedFeed: props.feed,
        failedRunIds,
      }),
    [
      groupFeed,
      presentedFeed,
      workflowOpening?.messageId,
      setupAnchorIndex,
      props.feed,
      failedRunIds,
    ],
  );
  const gapSeamsByRow = useMemo(
    () =>
      historyGapSeamsByRow(
        props.historyControls?.gaps,
        groupedFeed,
        (row) =>
          row.type === "guest-pending" || row.type === "pending-fold"
            ? undefined
            : feedEntryHistoryEndOrdinal(row),
        (row) => (row.type === "run-fold" && !row.expanded ? row.runId : undefined),
      ),
    [props.historyControls?.gaps, groupedFeed],
  );
  const gapRowsKey = gapSeamsByRow.size === 0 ? "" : JSON.stringify([...gapSeamsByRow]);
  const lastUserJump = useNativeLastUserMessage({
    props,
    ready: loadedListKey === feedThreadKey && !settling,
    available: focused && !setupDetailsOpen && expandedFile === null && expandedVideo === null,
    groupedFeed,
    historyGapRows: gapSeamsByRow,
    topInset: anchorTopInset,
    nativeTopInset: usesNativeAutomaticInsets,
    onMetricsChange: handleMetricsChange,
  });
  const { disclosureLayout, reduceMotion, preserveDisclosurePosition, handleItemSizeChanged } =
    useThreadFeedDisclosure(props, groupedFeed, lastUserJump.positionOwned);
  // LegendList recycles rows across renderItem changes. Keep their shared inputs current.
  const listAppearanceData = {
    syncing: props.syncing,
    // Rows hold translated text, so a language switch has to invalidate them.
    locale,
    setupDetailsOpen,
    disclosureLayout,
    reduceMotion,
    onCiteAssistantText: props.onCiteAssistantText,
    onOpenAgents: props.onOpenAgents,
    formatMessageTime,
    worktreeSetup: props.worktreeSetup,
    preparingWorktree: props.preparingWorktree,
    dispatchingMessageId: props.dispatchingMessageId,
    canEditPending: props.onEditPendingMessage !== null,
    screenColor,
    previewTunnelOff: media.previewTunnelOff,
    windowsDrivePaths: markdownLinkHandlers.windowsDrivePaths,
    resolveImageSource: markdownLinkHandlers.resolveImageSource,
    workspaceRoot: props.workspaceRoot,
    threadTitle: props.threadTitle,
    unsettledTurnId,
    runlessWorkActive,
    canCiteInThread: props.canCiteInThread,
    copiedRowId,
    expandedActionRows,
    lastUserMessageRowKey: lastUserJump.rowKey,
    lastUserMessageHighlight: lastUserJump.highlightedRow,
    expandedWorkGroups,
    expandedWorkRows,
    workRowSizing,
    iconSubtleColor,
    markdownStyles,
    reviewCommentColors,
    themeAppearance,
    userBubbleColor,
    viewportWidth,
    contentWidth,
    skills: props.skills,
    workflowOpening,
  };
  const historyLoading = props.historyControls?.loading ?? false;
  const listExtraData = {
    appearance: listAppearanceData,
    pendingFoldMessageId,
    setupAnchorId: presentedFeed[setupAnchorIndex]?.id,
    setupFoldRowId,
    gapRowsKey,
    gapLoading: gapSeamsByRow.size > 0 && historyLoading,
  };
  const onLoadGap = props.historyControls?.onLoadGap;
  const gapControls = (rowId: string | null) =>
    onLoadGap
      ? gapSeamsByRow
          .get(rowId)
          ?.map((seam) => (
            <ThreadFeedGapControl
              key={seam}
              loading={historyLoading}
              onLoad={() => onLoadGap(seam)}
            />
          ))
      : null;
  const { contentInsetEndAdjustment } = props;
  const attachList = (list: LegendListRef | null) => {
    listRef.current = list;
    const bottom = contentInsetEndAdjustment.get();
    if (list && bottom > 0) list.reportContentInset({ bottom });
  };
  const jumpIndex = jumpReady
    ? groupedFeed.findIndex((entry) => threadFeedEntryMatchesSource(entry, jumpToMessageId))
    : null;
  const landJump = useEffectEvent((index: number) => {
    const list = listRef.current;
    if (!list) return;
    let cancelled = false;
    const positioning =
      index === -1
        ? undefined
        : list.scrollToIndex(
            jumpsToOpenAnchor
              ? {
                  index,
                  viewPosition: 0,
                  viewOffset:
                    (usesNativeAutomaticInsets ? 0 : anchorTopInset) + CHAT_LIST_ANCHOR_OFFSET,
                  animated: false,
                }
              : { index, viewPosition: 0.2, animated: false },
          );
    void Promise.resolve(positioning).then(() => {
      if (cancelled || listRef.current !== list) return;
      if (jumpsToOpenAnchor) {
        setOpenAnchor(null);
        finishOpening();
      } else props.onJumpedToMessage?.();
    });
    return () => {
      cancelled = true;
    };
  });
  // A jump can unfold a run; keep end maintenance off until its position settles.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list to the jump target after the commit that rendered its row
  useEffect(() => {
    if (jumpIndex !== null) return landJump(jumpIndex);
    // Jumping to a different message whose row index is unchanged must still land the jump.
  }, [jumpToMessageId, jumpIndex]);
  const viewportRef = useRef<ViewInstance>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this feed so read aloud can scroll the word it reads into view
  useEffect(
    () =>
      registerReadAloudFeed({
        measure: (callback) =>
          viewportRef.current?.measureInWindow((_x, top, _width, height) =>
            callback({ top, height }),
          ),
        offset: () => listRef.current?.getState().scroll ?? 0,
        scrollBy: (delta) => {
          const list = listRef.current;
          if (list)
            void list.scrollToOffset({
              offset: Math.max(0, list.getState().scroll + delta),
              animated: true,
            });
        },
      }),
    [listRef],
  );

  const anchoredEndSpace = resolveChatListAnchoredEndSpace(
    presentedFeed,
    props.anchorMessageId,
    (entry) => (entry.type === "message" ? entry.id : null),
    { anchorOffset: anchorTopInset + CHAT_LIST_ANCHOR_OFFSET },
  );
  // Only a run opened automatically on interruption folds back when a newer run starts.
  const [previousLatestRun, setPreviousLatestRun] = useState(props.latestRun);
  if (previousLatestRun !== props.latestRun) {
    setPreviousLatestRun(props.latestRun);
    const latest = props.latestRun;
    const previous = previousLatestRun;
    if (latest && previous) {
      setInteractionState((current) => {
        const next = runFoldsAfterLatestRunChange(current.runFolds, previous, latest);
        return next === current.runFolds ? current : { ...current, runFolds: next };
      });
    }
  }
  useFocusEffect(useCallback(() => () => workRowCopyRef.current?.cancel(), []));
  const copyScope = props.contentPresentation.kind;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending copies when the thread or its presentation changes
  useLayoutEffect(
    () => () => workRowCopyRef.current?.cancel(),
    [props.environmentId, props.threadId, copyScope],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a newer clipboard write cancels a pending detail copy
  useEffect(() => subscribeClipboardWriteStart(() => workRowCopyRef.current?.cancel()), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the copy feedback timer on unmount
  useEffect(
    () => () => {
      if (copyFeedbackTimeoutRef.current) clearTimeout(copyFeedbackTimeoutRef.current);
    },
    [],
  );
  const commitCopyWorkRow = (rowId: string, value: string) => {
    copyTextWithHaptic(value, {
      target: "thread-work-row",
      feedback: "selection",
    });
    setInteractionState((current) => ({ ...current, copiedRowId: rowId }));
    if (copyFeedbackTimeoutRef.current) {
      clearTimeout(copyFeedbackTimeoutRef.current);
    }
    copyFeedbackTimeoutRef.current = setTimeout(() => {
      setInteractionState((current) =>
        current.copiedRowId === rowId ? { ...current, copiedRowId: null } : current,
      );
      copyFeedbackTimeoutRef.current = null;
    }, 1200);
  };

  const onCopyWorkRow = (request: WorkRowCopyRequest) => {
    let coordinator = workRowCopyRef.current;
    if (coordinator === null) {
      coordinator = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
      workRowCopyRef.current = coordinator;
    }
    void coordinator.copy({
      ...request,
      resolve: m,
      onCopy: commitCopyWorkRow,
    });
  };

  const onToggleWorkGroup = (groupId: string, anchorKey: string) => {
    preserveDisclosurePosition(anchorKey, true);
    setInteractionState((current) => ({
      ...current,
      expandedWorkGroups: {
        ...current.expandedWorkGroups,
        [groupId]: !(current.expandedWorkGroups[groupId] ?? false),
      },
    }));
  };

  // Lone rows share their group's disclosure state so opened details survive a second call joining.
  const toggleWorkRow = (rowId: string, groupId?: string) => {
    setInteractionState((current) => {
      const expanded = !(current.expandedWorkRows[rowId] ?? false);
      return {
        ...current,
        expandedWorkRows: { ...current.expandedWorkRows, [rowId]: expanded },
        ...(groupId === undefined
          ? {}
          : {
              expandedWorkGroups: {
                ...current.expandedWorkGroups,
                [groupId]: expanded,
              },
            }),
      };
    });
  };

  const onToggleWorkRow = (rowId: string, anchorKey: string) => {
    preserveDisclosurePosition(anchorKey);
    toggleWorkRow(rowId);
  };

  const onToggleToolRow = (rowId: string, anchorKey: string, groupId?: string) => {
    preserveDisclosurePosition(anchorKey, true);
    toggleWorkRow(rowId, groupId);
  };

  const onToggleUserMessage = useStableCallback((rowId: string, anchorKey: string) => {
    const list = listRef.current;
    if (expandedWorkRows[rowId] && list) {
      const anchor = list.anchorVisibleContent({ key: anchorKey, hold: false });
      const nextKey = groupedFeed[groupedFeed.findIndex((item) => item.id === anchorKey) + 1]?.id;
      // Once the message top is scrolled away, collapse toward it like the web: what follows stays put.
      if (anchor && anchor.offset > 0 && nextKey) {
        onToggleWorkRow(rowId, nextKey);
        return;
      }
    }
    onToggleWorkRow(rowId, anchorKey);
  });

  const onToggleTurnFold = (runId: RunId) => {
    preserveDisclosurePosition(`run-fold:${runId}`);
    setInteractionState((current) => ({
      ...current,
      runFolds: toggleRunFold(current.runFolds, runId),
    }));
  };

  const onToggleActionFollowUp = (rowId: string) => {
    preserveDisclosurePosition(rowId);
    setInteractionState((current) => ({
      ...current,
      expandedActionRows: {
        ...current.expandedActionRows,
        [rowId]: !(current.expandedActionRows[rowId] ?? false),
      },
    }));
  };
  const { getFixedItemSize, correctReflowPosition, cancelReflow, isReflowPending } =
    useThreadFeedRowSizing({
      listRef,
      gapSeamsByRow,
      gapRowsKey,
      contentWidth,
      anchorTopInset,
      groupedFeed,
      positionOwned: lastUserJump.positionOwned,
      presentedFeed,
      workRowSizing,
      expandedWorkRows,
      expandedWorkRowHeights,
      setupAnchorIndex,
    });
  const historyAutoLoad = useThreadFeedHistoryAutoLoad({
    listRef,
    feedThreadKey,
    historyControls: props.historyControls,
    leadingItemId: props.feed[0]?.id ?? null,
    gapSeamsByRow,
    gapRowsKey,
    topInset: usesNativeAutomaticInsets ? anchorTopInset : 0,
    headerSizeEstimate: usesNativeAutomaticInsets ? 0 : topContentInset,
    suppressed:
      settling ||
      loadedListKey !== feedThreadKey ||
      jumpToMessageId !== null ||
      lastUserJump.positionOwned ||
      anchoredEndSpace !== undefined,
    isReflowPending,
  });
  const renderItem = (info: { item: GroupedThreadFeedRow; index: number }) => (
    <DisclosureRow
      key={info.item.id}
      itemKey={info.item.id}
      index={info.index}
      layout={lastUserJump.positionOwned ? null : disclosureLayout}
      // Messages waiting to send are this device's own, so they stay clear.
      dimmed={
        props.syncing === true &&
        info.item.type !== "guest-pending" &&
        info.item.type !== "pending-fold" &&
        info.item.pendingMessage === undefined
      }
    >
      <MessageImageGalleryScope
        entry={info.item}
        environmentId={props.environmentId}
        threadId={props.threadId}
        workspaceRoot={props.workspaceRoot}
      >
        <ThreadMediaVisibility rowId={info.item.id} setRetainedRowId={setRetainedMediaRowId}>
          {gapControls(info.item.id)}
          {info.item.type === "message" &&
          info.item.message.projectedItem?.item.type === "user_message" &&
          info.item.message.projectedItem.item.freshContext ? (
            <ThreadContextDivider
              label={gt`New session`}
              icon="arrow.clockwise"
              iconColor={iconSubtleColor}
            />
          ) : null}
          {renderFeedEntry(info.item, {
            m,
            onWorkGroupResize: (key, height) => {
              if (gapSeamsByRow.has(key) || info.index === setupAnchorIndex) return;
              listRef.current?.setItemSize(key, { width: 0, height });
            },
            detailRef: props.detailRef,
            renderMessageTarget: lastUserJump.renderMessageTarget,
            userMessageGrouping: info.item.userMessageGrouping,
            formatMessageTime,
            environmentId: props.environmentId,
            dispatchingMessageId: props.dispatchingMessageId,
            pendingFoldMessageId,
            setupFoldRowId,
            worktreeSetup: props.worktreeSetup,
            setupDetailsOpen,
            onOpenSetupDetails: openSetupDetails,
            onEditPendingMessage: props.onEditPendingMessage,
            onOpenAgents: props.onOpenAgents,
            onUseArtifactTemplate: props.onUseArtifactTemplate,
            canCiteInThread: props.canCiteInThread === true,
            onCiteAssistantText: props.onCiteAssistantText,
            threadId: props.threadId,
            copiedRowId,
            expandedActionRows,
            expandedWorkRows,
            workRowSizing,
            workGroupScrollPositions,
            expandedWorkRowHeights,
            unsettledTurnId,
            runlessWorkActive,
            compactionLabelsByEntryId,
            locale,
            onCopyWorkRow,
            onCancelPendingWorkRowCopy: notifyClipboardWriteStart,
            onToggleWorkGroup,
            onToggleWorkRow,
            onToggleToolRow,
            onToggleUserMessage,
            onToggleTurnFold,
            onToggleActionFollowUp,
            onPressPreview,
            onPlaybackStart: onInlinePlaybackStart,
            markdownLinkHandlers,
            renderMarkdownImage,
            renderViewedImage,
            renderReasoning,
            iconSubtleColor,
            replyActionSize,
            screenColor,
            userBubbleColor,
            markdownStyles,
            reviewCommentColors,
            reviewCommentBubbleWidth,
            themeAppearance,
            duoColumns,
            userBubbleMaxWidth,
            markdownContentWidth,
            contentWidth,
            threadTitle: props.threadTitle,
            skills: props.skills,
            workspaceRoot: props.workspaceRoot,
            workflowOpening,
          })}
          {info.item.type === "message" &&
          !isCompactionCommandFeedEntry(info.item) &&
          info.item.message.projectedItem?.item.type === "user_message" &&
          info.item.message.projectedItem.item.modelSwitch ? (
            <View className="items-end">
              <ThreadModelSwitchNote
                environmentId={props.environmentId}
                modelSwitch={info.item.message.projectedItem.item.modelSwitch}
              />
            </View>
          ) : null}
          {props.worktreeSetup && info.index === setupAnchorIndex ? (
            <WorktreeSetupCard
              key={props.threadId}
              {...props.worktreeSetup}
              chipCarried={setupFoldRowId !== null}
              detailsOpen={setupDetailsOpen}
              onOpenDetails={openSetupDetails}
            />
          ) : props.preparingWorktree && info.index === setupAnchorIndex ? (
            <WorktreePreparingHeader />
          ) : null}
        </ThreadMediaVisibility>
      </MessageImageGalleryScope>
    </DisclosureRow>
  );

  if (props.contentPresentation.kind === "unavailable" && props.queuedMessages.length === 0) {
    return (
      <View style={{ flex: 1, marginLeft: contentLeftInset, marginRight: contentRightInset }}>
        <ThreadFeedPlaceholder
          title={props.contentPresentation.title}
          detail={props.contentPresentation.detail}
          topInset={topContentInset}
          bottomInset={bottomContentInset}
          horizontalPadding={horizontalPadding}
        />
      </View>
    );
  }

  return (
    <PresentationSource identifier={fileShareSourceIdentifier} style={{ flex: 1 }}>
      <View ref={viewportRef} className="flex-1" onLayout={handleViewportLayout}>
        {/* In a split, rows only re-wrap in the render that hands the list its new width. A native
            column resize would re-wrap them first, and the list would place the taller or shorter
            rows at their old offsets until their measurements came back. */}
        <View
          className="flex-1"
          style={splitLayout && viewportWidth > 0 ? { width: viewportWidth } : undefined}
        >
          {perfProbe && !settling && props.feed.length > 0 ? (
            <PerfContentMark key={feedThreadKey} probe={perfProbe} thread={feedThreadKey} />
          ) : null}
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- ThreadFeedScrollView is passed through the iOS-only spread below; the prop rejects undefined. */}
          <KeyboardAwareLegendList
            ref={attachList}
            dataKey={feedThreadKey}
            style={settling ? { flex: 1, opacity: 0 } : { flex: 1 }}
            // RN 0.81+ drops inset-area touches (facebook/react-native#54123), making blank post-send space unscrollable.
            applyWorkaroundForContentInsetHitTestBug
            {...(Platform.OS === "ios" ? { ScrollViewComponent: ThreadFeedScrollView } : {})}
            contentInsetAdjustmentBehavior="never"
            automaticallyAdjustsScrollIndicatorInsets={usesNativeAutomaticInsets}
            scrollIndicatorInsets={{ top: anchorTopInset, bottom: 0 }}
            {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
            contentInsetEndAdjustment={props.contentInsetEndAdjustment}
            keyboardOffset={props.keyboardOffset}
            {...(usesNativeAutomaticInsets ? { contentInset: { top: anchorTopInset } } : {})}
            freeze={props.freeze}
            maintainScrollAtEnd={
              jumpReady || props.sendingWithKeyboard || props.lastUserMessage?.jump
                ? false
                : THREAD_FEED_MAINTAIN_SCROLL_AT_END
            }
            maintainScrollAtEndThreshold={THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD}
            maintainVisibleContentPosition={!lastUserJump.positionOwned}
            data={groupedFeed}
            extraData={listExtraData}
            renderItem={renderItem}
            viewabilityConfig={THREAD_MEDIA_VIEWABILITY_CONFIG}
            keyExtractor={(entry) => entry.id}
            getItemType={(entry) => {
              // Same container as the live fold that replaces it.
              if (entry.type === "pending-fold") return "run-fold";
              if (entry.type !== "message") return entry.type;
              if (isCompactionCommandFeedEntry(entry)) return "message:compaction";
              if (entry.message.role === "assistant" && !entry.terminalAssistant) {
                return "message:assistant-progress";
              }
              const { attribution } = resolveUserMessagePresentation(entry.message);
              return attribution === "automation" || attribution === "agent"
                ? `message:${attribution}`
                : `message:${entry.message.role}`;
            }}
            getFixedItemSize={getFixedItemSize}
            drawDistance={500}
            {...(retainedMediaRowId || lastUserJump.positionKey
              ? {
                  alwaysRender: {
                    keys: [retainedMediaRowId, lastUserJump.positionKey].filter(
                      (key) => key !== null,
                    ),
                  },
                }
              : {})}
            keyboardShouldPersistTaps="always"
            keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
            // Android scrolls a tapped selectable message into view when it takes focus, which reads
            // as a user scroll and drops end following before the keyboard closes.
            scrollsChildToFocus={false}
            keyboardLiftBehavior={props.sendingWithKeyboard ? "persistent" : "whenAtEnd"}
            // Seed the initial viewport before native onLayout.
            {...(viewportHeight > 0 && viewportWidth > 0
              ? {
                  estimatedListSize: {
                    height: viewportHeight,
                    width: viewportWidth,
                  },
                }
              : {})}
            scrollToOverflowEnabled
            estimatedItemSize={240}
            alignItemsAtEnd
            initialScrollAtEnd
            onReady={onReady}
            onLayout={() => {
              handleMetricsChange();
              lastUserJump.scheduleDirection();
            }}
            onItemSizeChanged={(info) => {
              handleItemSizeChanged();
              correctReflowPosition(info.itemKey);
              lastUserJump.scheduleDirection();
            }}
            onMetricsChange={({ headerSize }) => historyAutoLoad.onHeaderSizeChange(headerSize)}
            onScroll={(event) => {
              handleScroll(event);
              historyAutoLoad.onScroll(event);
              lastUserJump.scheduleDirection();
            }}
            onScrollBeginDrag={(event) => {
              cancelReflow();
              historyAutoLoad.onScrollBeginDrag(event);
            }}
            onScrollEndDrag={historyAutoLoad.onScrollEndDrag}
            onUserScroll={props.lastUserMessage?.onCancel}
            scrollEventThrottle={16}
            ListHeaderComponent={
              <>
                {usesNativeAutomaticInsets ? null : <View style={{ height: topContentInset }} />}
                {setupAnchorIndex < 0 && props.worktreeSetup ? (
                  <WorktreeSetupCard
                    key={props.threadId}
                    {...props.worktreeSetup}
                    chipCarried={setupFoldRowId !== null}
                    detailsOpen={setupDetailsOpen}
                    onOpenDetails={openSetupDetails}
                  />
                ) : setupAnchorIndex < 0 && props.preparingWorktree ? (
                  <WorktreePreparingHeader />
                ) : null}
                {props.historyControls ? (
                  <ThreadFeedLoadEarlierControl
                    {...props.historyControls}
                    mutedColor={iconSubtleColor}
                  />
                ) : null}
              </>
            }
            ListFooterComponent={
              props.pendingHandoff ||
              props.mergeBackPending ||
              props.statusLines?.length ||
              gapSeamsByRow.has(null) ||
              props.footer ? (
                <>
                  {gapControls(null)}
                  {props.pendingHandoff ? (
                    <ThreadHandoffDivider
                      environmentId={props.environmentId}
                      endpoints={props.pendingHandoff}
                      iconColor={iconSubtleColor}
                      surfaceColor={screenColor}
                      label={gt`Context handoff pending`}
                    />
                  ) : null}
                  {props.mergeBackPending ? (
                    <ThreadContextDivider
                      icon={PullRequestGlyph.merged}
                      iconColor={iconSubtleColor}
                      label={gt`Context merged back. Your next message will include it.`}
                    />
                  ) : null}
                  {props.statusLines?.map((line) => (
                    <ThreadStatusLine key={line.key} line={line} iconColor={iconSubtleColor} />
                  ))}
                  {props.footer}
                </>
              ) : null
            }
            contentContainerStyle={{
              ...(props.fitShortFeedToViewport ? { minHeight: "100%" } : {}),
              paddingTop: FEED_PADDING_TOP,
              paddingLeft: contentHorizontalPadding + contentLeftInset,
              paddingRight: contentHorizontalPadding + contentRightInset,
            }}
          />
        </View>
        {presentedFeed.length === 0 &&
        !props.worktreeSetup &&
        props.activeWorkStartedAt === null &&
        props.contentPresentation.kind === "ready" ? (
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { left: contentLeftInset, right: contentRightInset }]}
          >
            <ThreadFeedPlaceholder
              title={gt`No conversation yet`}
              detail={gt`Ask the agent to inspect the repo, run a command, or continue the active thread.`}
              topInset={topContentInset}
              bottomInset={bottomContentInset}
              horizontalPadding={horizontalPadding}
            />
          </View>
        ) : null}
        <VideoPreviewModal
          source={expandedVideo}
          onRequestClose={closeVideoPreview}
          onAttachFile={props.onAttachPreviewFile}
        />
        {setupDetailsOpen && props.worktreeSetup ? (
          <WorktreeSetupDetails
            {...props.worktreeSetup}
            onClose={() => setSetupDetailsThreadId(null)}
          />
        ) : null}
        <FilePreviewModal
          source={expandedFile}
          onRequestClose={closeFilePreview}
          onAttachFile={props.onAttachPreviewFile}
        />
        {toast && !toastExpired ? (
          <View
            pointerEvents="none"
            className="absolute z-[100]"
            style={{
              top: barInset + 8,
              left: contentLeftInset + 12,
              right: contentRightInset + 12,
            }}
          >
            <Toast message={toast.message} singleLine />
          </View>
        ) : null}
      </View>
    </PresentationSource>
  );
});

function renderFeedEntry(
  entry: GroupedThreadFeedRow,
  props: ThreadFeedRowRenderProps & {
    renderMessageTarget: ReturnType<typeof useNativeLastUserMessage>["renderMessageTarget"];
  },
) {
  if (entry.type === "message") {
    const row = renderMessageRow(entry, props);
    return entry.message.role === "user" ? props.renderMessageTarget(entry.id, row) : row;
  }
  if (entry.type === "activity-group") return renderActivityGroup(entry, props);
  return renderAuxiliaryFeedRow(entry, props);
}
