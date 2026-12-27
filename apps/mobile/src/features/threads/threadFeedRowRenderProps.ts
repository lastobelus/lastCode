import { useMessages } from "gt-react-native";
import type { WorkflowOpening } from "@t3tools/client-runtime/state/subagentRuntime";
import type { WorkRowCopyRequest } from "@t3tools/client-runtime/work-log/thread-feed";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { type ColorValue } from "react-native";
import { type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { type MarkdownImageRenderer } from "../../native/SelectableMarkdownText";
import { type ReviewCommentColors } from "../review/ReviewCommentCard";
import { deriveThreadWorkLogSizing } from "../../lib/layout";
import { type ThreadWorkGroupScrollPosition } from "./thread-feed-scroll-position";
import { type GroupedThreadFeedRow } from "./pending-thread-feed";
import { type ThreadFeedProps } from "./threadFeedProps";
import { type MarkdownLinkHandlers } from "./threadFeedMarkdownTypes";
import type { RenderReasoning, ViewedImageRenderer } from "./thread-work-log";
import { type MarkdownStyleSets } from "./useThreadFeedMarkdownStyles";

export type ThreadFeedRowRenderProps = Pick<
  ThreadFeedProps,
  | "detailRef"
  | "environmentId"
  | "onOpenAgents"
  | "onUseArtifactTemplate"
  | "onCiteAssistantText"
  | "skills"
  | "dispatchingMessageId"
  | "onEditPendingMessage"
  | "threadId"
  | "workspaceRoot"
  | "worktreeSetup"
> & {
  /** The fold row of the turn the worktree setup handed off to. */
  readonly setupFoldRowId: string | null;
  readonly setupDetailsOpen: boolean;
  readonly onOpenSetupDetails: () => void;
  readonly pendingFoldMessageId: string | null;
  readonly formatMessageTime: (input: string) => string;
  readonly copiedRowId: string | null;
  readonly expandedActionRows: Record<string, boolean>;
  readonly expandedWorkRows: Record<string, boolean>;
  readonly workRowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly workGroupScrollPositions: Map<string, ThreadWorkGroupScrollPosition>;
  readonly expandedWorkRowHeights: Map<string, number>;
  readonly onWorkGroupResize: (key: string, height: number) => void;
  readonly unsettledTurnId: RunId | null;
  readonly runlessWorkActive: boolean;
  readonly canCiteInThread: boolean;
  readonly locale: string;
  readonly compactionLabelsByEntryId: ReadonlyMap<string, { title: string; compacting: string }>;
  readonly onCopyWorkRow: (request: WorkRowCopyRequest) => void;
  readonly onCancelPendingWorkRowCopy: () => void;
  readonly onToggleWorkGroup: (groupId: string, anchorKey: string) => void;
  readonly onToggleWorkRow: (rowId: string, anchorKey: string) => void;
  readonly onToggleToolRow: (rowId: string, anchorKey: string, groupId?: string) => void;
  readonly onToggleUserMessage: (rowId: string, anchorKey: string) => void;
  readonly onToggleTurnFold: (runId: RunId) => void;
  readonly onToggleActionFollowUp: (rowId: string) => void;
  readonly onPressPreview: (source: FilePreviewSource) => void;
  readonly onPlaybackStart: () => void;
  readonly markdownLinkHandlers: MarkdownLinkHandlers;
  readonly renderMarkdownImage: MarkdownImageRenderer;
  readonly renderViewedImage: ViewedImageRenderer;
  readonly renderReasoning: RenderReasoning;
  readonly iconSubtleColor: string | ColorValue;
  readonly replyActionSize: { readonly button: number; readonly icon: number };
  readonly screenColor: string;
  readonly userBubbleColor: string | ColorValue;
  readonly markdownStyles: MarkdownStyleSets;
  readonly reviewCommentColors: ReviewCommentColors;
  readonly reviewCommentBubbleWidth: number;
  readonly themeAppearance: "light" | "dark";
  readonly duoColumns: boolean;
  readonly userBubbleMaxWidth: number;
  readonly markdownContentWidth: number;
  readonly contentWidth: number;
  readonly threadTitle: string;
  readonly workflowOpening: WorkflowOpening | null;
  readonly userMessageGrouping: GroupedThreadFeedRow["userMessageGrouping"];
  readonly m: ReturnType<typeof useMessages>;
};
