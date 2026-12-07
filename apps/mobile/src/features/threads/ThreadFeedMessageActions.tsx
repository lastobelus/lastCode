import { msg, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Haptics from "expo-haptics";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  ThreadId,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { PROMPT_LINK_MAX_PROMPT_LENGTH, sanitizeLinkedPrompt } from "@t3tools/shared/promptLinks";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useState } from "react";
import { Platform, Pressable, Share, type ColorValue } from "react-native";
import { CopyTextButton } from "./CopyTextButton";
import { Menu } from "../../components/ui/Menu";
import { copyPromptLink } from "../prompt-links/prompt-link-actions";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useV2ItemSupport } from "../../state/v2-item-support";
import { waitForThreadShell, watchShownPage } from "./threadForkNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

const USER_MESSAGE_COPY_MENU_ACTIONS = [
  { id: "copy-prompt-link", title: msg("Copy prompt link"), image: "link" },
];

export function UserMessageCopyButton(props: {
  readonly accessibilityLabel: string;
  readonly text: string;
  readonly onCopy: (() => Promise<void>) | undefined;
  readonly onBeforeCopy: () => void;
  readonly tintColor: ColorValue;
}) {
  const m = useMessages();
  const button = (
    <CopyTextButton
      accessibilityLabel={props.accessibilityLabel}
      text={props.text}
      onCopy={props.onCopy}
      onBeforeCopy={props.onBeforeCopy}
      tintColor={props.tintColor}
      buttonSize={28}
      iconSize={13}
    />
  );
  const linkText = replaceComposerContextReferences(props.text, (reference) => reference.label);
  if (
    linkText.length > PROMPT_LINK_MAX_PROMPT_LENGTH ||
    sanitizeLinkedPrompt(linkText).text.length === 0
  ) {
    return button;
  }
  return (
    <Menu
      actions={USER_MESSAGE_COPY_MENU_ACTIONS.map((action) => ({
        ...action,
        title: m(action.title),
      }))}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "copy-prompt-link") {
          props.onBeforeCopy();
          void copyPromptLink(linkText);
        }
      }}
      shouldOpenOnLongPress
    >
      {button}
    </Menu>
  );
}

export function AssistantForkButton(props: {
  readonly environmentId: EnvironmentId;
  readonly iconColor: ColorValue;
  readonly buttonSize: number;
  readonly iconSize: number;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly sourceTitle: string;
}) {
  const support = useV2ItemSupport({
    environmentId: props.environmentId,
    sourceThreadId: props.projectedItem.sourceThreadId,
    sourceItemId: props.projectedItem.sourceItemId,
  });
  const gt = useGT();
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, "fork from response");
  const selectDetail = useSelectWorkspaceDetail();
  const [busy, setBusy] = useState(false);
  const canFork = canForkProjectedAssistantItem({
    projectedItem: props.projectedItem,
    capabilities: support.providerSession?.capabilities,
  });
  const runId = props.projectedItem.item.runId;

  if (!canFork || runId === null) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Fork from this response`}
      disabled={busy}
      onPress={() => {
        const targetThreadId = ThreadId.make(uuidv4());
        const stillOnSourcePage = watchShownPage();
        setBusy(true);
        void Haptics.selectionAsync();
        void forkFromRun({
          environmentId: props.environmentId,
          input: {
            sourceThreadId: props.projectedItem.sourceThreadId,
            targetThreadId,
            runId,
            title: gt`${{ title: props.sourceTitle }} fork`,
            creationSource: "mobile",
          },
        })
          .then(async (result) => {
            if (isAtomCommandInterrupted(result)) return;
            if (result._tag !== "Success") {
              Dialog.alert(
                gt`Could not confirm fork`,
                gt`Reconnect and check the thread list before trying again.`,
              );
              return;
            }
            const targetThreadReady = await waitForThreadShell(
              scopeThreadRef(props.environmentId, targetThreadId),
            );
            if (!targetThreadReady) {
              Dialog.alert(
                gt`Fork created`,
                gt`Its thread data did not reach this client. Reconnect and try opening it from the thread list.`,
              );
              return;
            }
            if (!stillOnSourcePage()) return;
            selectDetail({
              name: "Thread",
              params: { environmentId: props.environmentId, threadId: targetThreadId },
            });
          })
          .finally(() => setBusy(false));
      }}
      className="h-7 w-7 items-center justify-center disabled:opacity-40"
      style={
        Platform.OS === "android"
          ? { width: props.buttonSize, height: props.buttonSize }
          : undefined
      }
    >
      {busy ? (
        <AppActivityIndicator size="small" />
      ) : (
        <SymbolView
          name="arrow.triangle.branch"
          size={props.iconSize}
          tintColor={props.iconColor}
          type="monochrome"
        />
      )}
    </Pressable>
  );
}

export function AssistantShareButton(props: {
  readonly text: string;
  readonly iconColor: ColorValue;
  readonly buttonSize: number;
  readonly iconSize: number;
}) {
  const gt = useGT();
  if (props.text.trim().length === 0) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Share response`}
      onPress={() => {
        void Haptics.selectionAsync();
        Share.share({ message: props.text }).catch((cause: unknown) =>
          console.error("Failed to share response.", cause),
        );
      }}
      className="h-7 w-7 items-center justify-center"
      style={
        Platform.OS === "android"
          ? { width: props.buttonSize, height: props.buttonSize }
          : undefined
      }
    >
      <SymbolView
        name="square.and.arrow.up"
        size={props.iconSize}
        tintColor={props.iconColor}
        type="monochrome"
      />
    </Pressable>
  );
}
