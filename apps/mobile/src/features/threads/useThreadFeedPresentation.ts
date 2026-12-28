import { useLocale, useMessages } from "gt-react-native";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";
import {
  createThreadFeedCache,
  deriveThreadFeedPresentation,
  failedFeedRunIds,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { appendPendingThreadMessages } from "./pending-thread-feed";
import { type ThreadFeedProps } from "./threadFeedProps";

// A hook's return value is frozen to the compiler, so ThreadFeed's later
// hooks can't drag this derivation into an uncached scope.
export function useThreadFeedPresentation(
  props: ThreadFeedProps,
  expandedTurnIds: ReadonlySet<RunId>,
  expandedWorkGroups: Record<string, boolean>,
  revealedMessageId: MessageId | null,
) {
  const [feedCache] = useState(createThreadFeedCache);
  const messages = useMessages();
  const locale = useLocale();
  const presentation = appendPendingThreadMessages(
    deriveThreadFeedPresentation(
      props.feed,
      props.latestRun,
      expandedTurnIds,
      new Set(
        Object.entries(expandedWorkGroups)
          .filter(([, expanded]) => expanded)
          .map(([groupId]) => groupId),
      ),
      props.activeWorkStartedAt,
      props.runlessWorkActive ?? false,
      feedCache,
      {
        hasSubagents: props.onOpenAgents !== undefined,
        environmentId: props.environmentId,
        childThreadInputs: props.childThreadInputs,
        toolCallVisibility: props.toolCallVisibility ?? "showAll",
        foldBackgroundUpdates: props.foldBackgroundUpdates ?? false,
        revealedMessageId,
        windowsHost: props.windowsHost ?? false,
        cutOffRun: props.cutOffRun,
      },
      messages,
      locale,
    ),
    props.feed,
    props.queuedMessages,
  );
  const failedRunIds = failedFeedRunIds(props.feed, props.latestRun, feedCache);
  return { presentation, failedRunIds };
}
