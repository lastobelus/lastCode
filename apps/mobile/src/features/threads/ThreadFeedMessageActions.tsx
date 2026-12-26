import { msg, useGT, useMessages } from "gt-react-native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Haptics from "expo-haptics";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { PROMPT_LINK_MAX_PROMPT_LENGTH, sanitizeLinkedPrompt } from "@t3tools/shared/promptLinks";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Platform, Pressable, Share, type ColorValue } from "react-native";
import { CopyTextButton } from "./CopyTextButton";
import { Menu } from "../../components/ui/Menu";
import { copyPromptLink } from "../prompt-links/prompt-link-actions";
import { useV2ItemSupport } from "../../state/v2-item-support";
import { useForkFromRun } from "./useForkFromRun";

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
  const { fork, busy } = useForkFromRun(props.environmentId, props.sourceTitle);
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
        fork({ sourceThreadId: props.projectedItem.sourceThreadId, runId });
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
