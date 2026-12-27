import type { AttachPreviewFile } from "../../lib/mediaActionsSource";
import type { LegendListRef } from "@legendapp/list/react-native";
import type { HandoffEndpoints } from "@t3tools/client-runtime/handoff";
import type { LastUserMessageDirection } from "@t3tools/client-runtime/state/last-user-message";
import type {
  ThreadHistoryGapSeam,
  ThreadHistoryMeta,
} from "@t3tools/client-runtime/state/threads";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2LastUserMessageTarget } from "@t3tools/contracts/orchestrationV2";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import type { ReactNode, RefObject } from "react";
import type { SharedValue } from "react-native-reanimated";
import type { LayoutVariant } from "../../lib/layout";
import type {
  ThreadFeedDisplay,
  ThreadFeedEntry,
  ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type { SelectableMarkdownSkill } from "../../native/SelectableMarkdownText";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import type { LastUserMessageJump } from "./lastUserMessageNavigation";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import type { ThreadStatusLineModel } from "./thread-context-divider";
import type { WorktreeSetupCardProps } from "./worktree-setup-card";

export interface ThreadFeedHistoryControls {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onLoadEarlier: () => void;
  /** Loads the entry: the history down to it, or the page around it when it is far back. */
  readonly onLoadThrough: (entryId: string) => void;
  readonly lastUserMessageHistory?: Pick<ThreadHistoryMeta, "gaps" | "topSeam">;
  readonly onLoadLastUserMessage?: (
    target: OrchestrationV2LastUserMessageTarget,
  ) => Promise<boolean>;
  readonly gaps: ReadonlyArray<ThreadHistoryGapSeam>;
  readonly onLoadGap: (seamItemId: string) => Promise<unknown>;
  /** A visible turn item holds a deferred turn fold, which can hide a jump target. */
  readonly hasDeferredTurnWork: boolean;
}

export interface ThreadFeedProps {
  readonly childThreadInputs?: ThreadFeedDisplay["childThreadInputs"];
  readonly onOpenAgents?: (() => void) | undefined;
  readonly syncing?: boolean;
  readonly toolCallVisibility?: ToolCallVisibility;
  readonly foldBackgroundUpdates?: boolean;
  readonly windowsHost?: boolean;
  readonly cutOffRun?: ThreadFeedDisplay["cutOffRun"];
  readonly worktreeSetup?: WorktreeSetupCardProps | null;
  readonly preparingWorktree?: boolean;
  readonly queuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly dispatchingMessageId: MessageId | null;
  readonly onEditPendingMessage: ((message: QueuedThreadMessage) => void) | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Null while the thread's creation is queued: reading detail then caches a not-found as deleted. */
  readonly detailRef: ScopedThreadRef | null;
  readonly threadTitle: string;
  readonly workspaceRoot?: string | null;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly pendingHandoff?: HandoffEndpoints | null;
  readonly mergeBackPending?: boolean;
  /** Thread states that close the feed: background work, then snooze or settle. */
  readonly statusLines?: ReadonlyArray<ThreadStatusLineModel>;
  readonly footer?: ReactNode;
  readonly contentPresentation: ThreadContentPresentation;
  readonly latestRun: ThreadFeedLatestRun | null;
  readonly activeWorkStartedAt: string | null;
  readonly runlessWorkActive?: boolean;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly freeze: SharedValue<boolean>;
  readonly anchorMessageId: MessageId | null;
  /** A message to scroll to once it is in the feed; see `onJumpedToMessage`. */
  readonly jumpToMessageId?: MessageId | null;
  readonly onJumpedToMessage?: () => void;
  /** Open at the last user message instead of the end. */
  readonly openAtLastUserMessage?: boolean;
  readonly lastUserMessage?: {
    readonly target: OrchestrationV2LastUserMessageTarget | null;
    readonly jump: LastUserMessageJump | null;
    readonly onDirectionChange: (
      sourceItemId: string,
      direction: LastUserMessageDirection | null,
    ) => void;
    readonly onCancel: () => void;
    readonly keyboardInset: number;
    readonly bottomInset: number;
    readonly popoverInset?: SharedValue<number>;
  };
  readonly contentInsetEndAdjustment: SharedValue<number>;
  readonly keyboardOffset: number;
  readonly sendingWithKeyboard?: boolean;
  readonly fitShortFeedToViewport?: boolean;
  readonly contentBottomInset?: number;
  readonly historyControls?: ThreadFeedHistoryControls;
  readonly contentMaxWidth?: number;
  readonly contentSideInsets?: {
    readonly left: number;
    readonly right: number;
  };
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly onIsAtEndChange?: (isAtEnd: boolean) => void;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly onUseArtifactTemplate?: (template: CodexArtifactTemplate) => void;
  readonly onAttachPreviewFile?: AttachPreviewFile | undefined;
  readonly canCiteInThread?: boolean;
  readonly onCiteAssistantText?: (citation: AssistantCitation) => boolean;
}
