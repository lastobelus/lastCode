import {
  hasDefaultThreadSwipes,
  resolveThreadSwipeButtons,
} from "@t3tools/client-runtime/state/thread-list";
import * as Dialog from "../../components/ui/Dialog";
import { useGT } from "gt-react-native";
import { useMemo } from "react";
import { TRIAGE_MENU_ACTION_IDS } from "./thread-row-menu-lanes";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowLifecycleActions } from "./use-thread-row-lifecycle-actions";
import type { useThreadRowMenuPress } from "./use-thread-row-menu-press";
import type { ThreadRowSnooze } from "./use-thread-row-snooze";

export function useThreadRowSwipe(
  props: ThreadRowProps,
  { swipeActions, snoozePresetActions, freshSnoozeMenu }: ThreadRowSnooze,
  { handleArchive, handleSettle, handleUnsettle, handleUnsnooze }: ThreadRowLifecycleActions,
  handleMenuAction: ReturnType<typeof useThreadRowMenuPress>,
) {
  const { thread, canOperateThread, triageOnly } = props;
  const gt = useGT();
  const defaultAction = useMemo(() => {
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
  const defaultSecondaryAction = useMemo(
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
            onPress: () => {
              const { presets, actions } = freshSnoozeMenu();
              Dialog.choose(
                gt`Snooze until`,
                actions.map((item) => ({
                  text: [item.title, item.subtitle].filter(Boolean).join(" · "),
                  onPress: () => handleMenuAction({ nativeEvent: { event: item.id } }, presets),
                })),
              );
            },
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
      freshSnoozeMenu,
      gt,
      handleArchive,
      handleMenuAction,
      retryArchive,
      snoozePresetActions,
      swipeActions.secondary,
      thread.title,
    ],
  );
  const preferences = props.threadSwipes;
  // The default gesture retains LastCode's archive shortcut on eligible threads.
  const buttons =
    !preferences || hasDefaultThreadSwipes(preferences) || swipeActions.primary === "unsnooze"
      ? swipeActions
      : resolveThreadSwipeButtons(
          {
            primary: swipeActions.primary,
            secondary: swipeActions.secondary === "snooze" ? "snooze" : null,
          },
          preferences,
          thread,
          canOperateThread,
          props.pinningSupported,
        );

  function swipeButton(id: typeof buttons.primary) {
    if (id === null) return null;
    if (id === swipeActions.primary) return defaultAction;
    if (id === swipeActions.secondary) return defaultSecondaryAction;
    const [label, icon] =
      id === "pin"
        ? ([gt({ context: "verb, thread action" })`Pin`, "pin"] as const)
        : id === "unpin"
          ? ([gt({ context: "verb, thread action" })`Unpin`, "pin.slash"] as const)
          : id === "copy-thread"
            ? ([gt`Copy`, "text.bubble"] as const)
            : ([
                gt({ context: "short swipe button to mark a thread unread" })`Unread`,
                "envelope.badge",
              ] as const);
    const name =
      id === "copy-thread" ? gt`Copy thread` : id === "mark-unread" ? gt`Mark unread` : label;
    return {
      accessibilityLabel: `${name}, ${thread.title}`,
      label,
      icon,
      onPress: () => handleMenuAction({ nativeEvent: { event: id } }),
    };
  }
  const canUseMenu =
    canOperateThread || (triageOnly && TRIAGE_MENU_ACTION_IDS.has(swipeActions.primary));
  const primaryAction = swipeButton(buttons.primary ?? buttons.secondary);
  const secondaryAction = buttons.primary === null ? null : swipeButton(buttons.secondary);
  const swipeAccessibilityHint =
    !canUseMenu || !primaryAction
      ? gt`Opens the thread`
      : primaryAction === defaultAction &&
          (secondaryAction === null || secondaryAction === defaultSecondaryAction)
        ? resolveSwipeHint(
            {
              primaryAction: defaultAction,
              primary: swipeActions.primary,
              secondary: secondaryAction === null ? null : swipeActions.secondary,
              retryArchive,
            },
            gt,
          )
        : gt`Opens the thread. Swipe left for ${{ actions: [primaryAction.label, secondaryAction?.label].filter(Boolean).join(", ") }}.`;
  return {
    buttons,
    primaryAction,
    secondaryAction,
    fullSwipeAction: buttons.primary === null ? ("none" as const) : ("primary" as const),
    canUseMenu,
    swipeAccessibilityHint,
  };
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
