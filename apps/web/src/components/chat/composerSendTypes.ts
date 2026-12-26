import type { useChatThreadAnnotation } from "../thread-annotation/useChatThreadAnnotation";
import type {
  planComposerTurn,
  makeThreadErrorSetter,
  ComposerSendSnapshot,
} from "../ChatView.logic";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { CodexFeedbackSubmission } from "@t3tools/client-runtime/state/threads";
import type { SetStateAction, Dispatch } from "react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { ChatMessage, SessionPhase } from "../../types";
import type { newMessageId } from "~/lib/utils";
import type {
  ComposerFileAttachment,
  ComposerImageAttachment,
  DraftThreadEnvMode,
  DraftId,
  ComposerThreadTarget,
  DraftSessionState,
} from "../../composerDraftStore";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import type { SideChatMessage } from "./useSideChat";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import type { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import type { useLocalDispatchState } from "./useLocalDispatchState";
import type { usePendingThreadRequests } from "./usePendingThreadRequests";
import type { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { useTimelineFollow } from "./useTimelineFollow";
import type { useUsageLimitsPanel } from "./useUsageLimitsPanel";
import type { useWorktreeSetup } from "./useWorktreeSetup";

type PendingThreadRequests = ReturnType<typeof usePendingThreadRequests>;
type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;
type DraftEnvironmentRouting = ReturnType<typeof useDraftEnvironmentRouting>;
import type { ForkLatest } from "@t3tools/client-runtime/state/composer-dispatch";

type UsageLimitsPanel = ReturnType<typeof useUsageLimitsPanel>;
type TimelineFollow = ReturnType<typeof useTimelineFollow>;

export interface ComposerSendInput {
  readonly workspaceMissing?: boolean;
  readonly forceQueueFollowUps: boolean;
  readonly canAutoBalance: boolean;
  readonly chatAnnotation: ReturnType<typeof useChatThreadAnnotation>;
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadKey: string | null;
  readonly activeThreadBranch: string | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  readonly activeProjectDefaultModelSelection: ModelSelection | null;
  readonly activeMessageCount: number;
  readonly isServerThread: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isGitRepo: boolean;
  /** Undefined until the project folder's Git status has loaded. */
  readonly knownIsGitRepo: boolean | undefined;
  readonly phase: SessionPhase;
  readonly runtimeMode: RuntimeMode;
  readonly sendEnvMode: DraftThreadEnvMode;
  /** Tracked repositories a new worktree takes; undefined leaves the choice to the server. */
  readonly worktreeRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly startFromOrigin: boolean;
  readonly localCheckoutBranchMismatch: {
    readonly threadBranch: string;
    readonly currentBranch: string;
  } | null;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly promptRef: { current: string };
  readonly composerImagesRef: { current: ComposerImageAttachment[] };
  readonly composerFilesRef: { current: ComposerFileAttachment[] };
  readonly composerTerminalContextsRef: { current: TerminalContextDraft[] };
  readonly feedbackUploadsInFlightRef: { readonly current: Set<string> };
  readonly queuedRunEdit: ReturnType<typeof useQueuedRunEdit>;
  readonly isRevertingCheckpoint: boolean;
  readonly threadDetailLoading: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly isSendBusy: boolean;
  readonly sendQueuesBehindSetup: boolean;
  readonly isDraftHeroState: boolean;
  readonly panelAnimationsActive: boolean;
  readonly panelAnimationDurationMs: number;
  readonly keepFullHistory: boolean;
  /** `/clear` can arm a fresh session on this thread. */
  readonly freshSessionAvailable: boolean;
  readonly resumeCompactionTokens: number | null;
  readonly usageLimitsKey: string | null;
  readonly usageLimitsOffered: boolean;
  readonly onForkLatest: ForkLatest | undefined;
  readonly openUsageLimits: UsageLimitsPanel["open"];
  readonly clearUsageLimitsFor: UsageLimitsPanel["clearFor"];
  readonly needsLoadBalancing: boolean;
  readonly loadBalancing: DraftEnvironmentRouting["loadBalancing"];
  readonly refreshBeforeSend: DraftEnvironmentRouting["refreshBeforeSend"];
  readonly readPendingEnvironmentChange: DraftEnvironmentRouting["readPendingEnvironmentChange"];
  readonly pendingApprovals: PendingThreadRequests["pendingApprovals"];
  readonly respondingRequestIds: PendingThreadRequests["respondingRequestIds"];
  readonly activePendingUserInput: PendingThreadRequests["activePendingUserInput"];
  readonly onAdvanceActivePendingUserInput: PendingThreadRequests["onAdvanceActivePendingUserInput"];
  readonly onRespondToApproval: PendingThreadRequests["onRespondToApproval"];
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
  readonly beginWorktreeSetup: ReturnType<typeof useWorktreeSetup>["begin"];
  readonly captureDraftHeroComposerRect: () => void;
  readonly setDockedDraftHeroThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setSetupQueueSendThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  /** Takes ownership of, and later releases, an optimistic message's blob previews. */
  readonly optimisticBlobPreviews: {
    readonly track: (message: ChatMessage) => void;
    readonly release: (message: ChatMessage) => void;
  };
  readonly setFeedbackSubmissionsByThreadKey: Dispatch<
    SetStateAction<Record<string, ReadonlyArray<CodexFeedbackSubmission>>>
  >;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly setKeepFullHistory: (threadKey: string, keep: boolean) => void;
  readonly anchorNewTurn: TimelineFollow["anchorNewTurn"];
  readonly acknowledgeActiveThreadWoke: () => void;
  /** Resolves true once the side chat started and got the message. */
  readonly onSideChat?: ((message: SideChatMessage | undefined) => Promise<boolean>) | undefined;
  /** Refuses `/side` with this reason and keeps the draft. */
  readonly sideChatDisabledReason: string | null;
  readonly handleNewThreadInActiveProject: () => void;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
  /** Links a checked-out pull request to its thread; best effort, failures only logged. */
  readonly linkCheckoutPullRequest: (threadRef: ScopedThreadRef, url: string) => void;
}

export type SendContext = ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;

export interface ComposerSubmission {
  readonly activeThread: EnvironmentThreadShell;
  readonly sendCtx: SendContext;
  readonly promptAtSend: string;
  readonly directAnnotation:
    | { annotation: PreviewAnnotationPayload; image: ComposerImageAttachment | null }
    | undefined;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  readonly quickReply?: import("~/lastcode/openDocket/OpenDocketQuickReply").OpenDocketQuickReply;
}

export interface ComposerTurnDraft extends ComposerSubmission {
  readonly activeProject: EnvironmentProject;
  readonly promptForSend: string;
  readonly sendSnapshot: ComposerSendSnapshot;
  readonly trimmed: string;
  readonly expiredTerminalContextCount: number;
  readonly freshArm: number | undefined;
  readonly approvalFeedbackTarget: ComposerSendInput["pendingApprovals"][number] | undefined;
  readonly retainedAskReply:
    | import("~/lastcode/openDocket/OpenDocketStrip.logic").AskResponse
    | null;
}

export interface PlannedComposerTurn extends ComposerTurnDraft {
  readonly plainProjectBaseBranch: string;
  readonly plan: ReturnType<typeof planComposerTurn>;
}

export interface PreparedComposerTurn extends PlannedComposerTurn {
  readonly messageIdForSend: ReturnType<typeof newMessageId>;
  readonly messageCreatedAt: string;
  readonly outgoingMessageText: string;
  readonly buildOutgoingMessageContext: (
    attachmentIds: ReadonlyArray<string>,
  ) => ReturnType<typeof buildMessageContext>;
  readonly outgoingMessageContext: ReturnType<typeof buildMessageContext>;
  readonly turnUsesAttachmentUploads: boolean;
}
