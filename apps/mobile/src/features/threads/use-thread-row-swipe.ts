import { useGT } from "gt-react-native";
import { useMemo } from "react";
import { TRIAGE_MENU_ACTION_IDS } from "./thread-row-menu-lanes";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowLifecycleActions } from "./use-thread-row-lifecycle-actions";
import type { useThreadRowMenuPress } from "./use-thread-row-menu-press";
import type { ThreadRowSnooze } from "./use-thread-row-snooze";

export function useThreadRowSwipe(
  props: ThreadRowProps,
  { swipeActions, snoozePresetActions }: ThreadRowSnooze,
  { handleArchive, handleSettle, handleUnsettle, handleUnsnooze }: ThreadRowLifecycleActions,
  handleMenuAction: ReturnType<typeof useThreadRowMenuPress>,
) {
  const { thread, canOperateThread, triageOnly } = props;
  const gt = useGT();
  const primaryAction = useMemo(() => {
    if (swipeActions.primary === "archive") {
      return {
        accessibilityLabel: gt`Archive ${{ title: thread.title }}`,
        icon: "archivebox" as const,
        label: gt({ context: "verb, thread action" })`Archive`,
        swipeHint: gt`Opens the thread. Swipe left to archive.`,
        swipeSnoozeHint: gt`Opens the thread. Swipe left for archive and snooze actions.`,
        onPress: handleArchive,
      };
    }
    if (swipeActions.primary === "unsnooze") {
      return {
        accessibilityLabel: gt`Wake ${{ title: thread.title }} now`,
        icon: "clock" as const,
        label: gt({ context: "verb, thread action" })`Wake`,
        swipeHint: gt`Opens the thread. Swipe left to wake.`,
        swipeSnoozeHint: gt`Opens the thread. Swipe left for wake and snooze actions.`,
        onPress: handleUnsnooze,
      };
    }
    return swipeActions.primary === "unsettle"
      ? {
          accessibilityLabel: gt`Un-settle ${{ title: thread.title }}`,
          icon: "arrow.uturn.backward" as const,
          label: gt({ context: "verb, thread action" })`Un-settle`,
          swipeHint: gt`Opens the thread. Swipe left to un-settle.`,
          swipeSnoozeHint: gt`Opens the thread. Swipe left for un-settle and snooze actions.`,
          onPress: handleUnsettle,
        }
      : {
          accessibilityLabel: gt`Settle ${{ title: thread.title }}`,
          icon: "checkmark" as const,
          label: gt({ context: "verb, thread action" })`Settle`,
          swipeHint: gt`Opens the thread. Swipe left to settle.`,
          swipeSnoozeHint: gt`Opens the thread. Swipe left for settle and snooze actions.`,
          onPress: handleSettle,
        };
  }, [
    gt,
    handleArchive,
    handleSettle,
    handleUnsettle,
    handleUnsnooze,
    swipeActions.primary,
    thread.title,
  ]);
  const retryArchive = thread.archivePending?.status === "failed";
  const secondaryAction = useMemo(
    () =>
      swipeActions.secondary === "snooze"
        ? {
            accessibilityLabel: gt`Choose when to snooze ${{ title: thread.title }}`,
            icon: "clock" as const,
            label: gt({ context: "verb, thread action" })`Snooze`,
            menu: {
              actions: snoozePresetActions,
              onPressAction: handleMenuAction,
              title: gt`Snooze until`,
            },
            onPress: (): void => undefined,
          }
        : swipeActions.secondary === "archive" && canOperateThread
          ? {
              accessibilityLabel: retryArchive
                ? gt`Retry archive ${{ title: thread.title }}`
                : gt`Archive ${{ title: thread.title }}`,
              icon: "archivebox" as const,
              label: retryArchive
                ? gt`Retry archive`
                : gt({ context: "verb, thread action" })`Archive`,
              onPress: handleArchive,
            }
          : null,
    [
      canOperateThread,
      gt,
      handleArchive,
      handleMenuAction,
      retryArchive,
      snoozePresetActions,
      swipeActions.secondary,
      thread.title,
    ],
  );
  const canSwipe =
    canOperateThread || (triageOnly && TRIAGE_MENU_ACTION_IDS.has(swipeActions.primary));

  const swipeAccessibilityHint = !canSwipe
    ? gt`Opens the thread`
    : resolveSwipeHint(
        {
          primaryAction,
          primary: swipeActions.primary,
          secondary: secondaryAction === null ? null : swipeActions.secondary,
          retryArchive,
        },
        gt,
      );
  return { primaryAction, secondaryAction, canSwipe, swipeAccessibilityHint };
}

function resolveSwipeHint(
  input: {
    readonly primaryAction: { readonly swipeHint: string; readonly swipeSnoozeHint: string };
    readonly primary: ThreadRowSnooze["swipeActions"]["primary"];
    readonly secondary: ThreadRowSnooze["swipeActions"]["secondary"];
    readonly retryArchive: boolean;
  },
  gt: ReturnType<typeof useGT>,
) {
  const { primaryAction, primary, secondary, retryArchive } = input;
  if (secondary === null) return primaryAction.swipeHint;
  if (secondary === "snooze") return primaryAction.swipeSnoozeHint;
  if (primary === "unsnooze") {
    return retryArchive
      ? gt`Opens the thread. Swipe left for wake and retry archive actions.`
      : gt`Opens the thread. Swipe left for wake and archive actions.`;
  }
  if (primary === "unsettle") {
    return retryArchive
      ? gt`Opens the thread. Swipe left for un-settle and retry archive actions.`
      : gt`Opens the thread. Swipe left for un-settle and archive actions.`;
  }
  return retryArchive
    ? gt`Opens the thread. Swipe left for settle and retry archive actions.`
    : gt`Opens the thread. Swipe left for settle and archive actions.`;
}

export type ThreadRowSwipe = ReturnType<typeof useThreadRowSwipe>;
