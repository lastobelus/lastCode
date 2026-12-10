import { T } from "gt-react-native";
import {
  type ActionResultDetail,
  type ActionResultPresentationOutcome,
} from "@t3tools/shared/actionResume";
import { SymbolView } from "../../components/ui/AppSymbol";
import { memo } from "react";
import { Pressable, ScrollView, type ColorValue, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export const ActionFollowUpCard = memo(function ActionFollowUpCard(props: {
  readonly actionName: string;
  readonly outcome: ActionResultPresentationOutcome;
  readonly outcomeLabel: string;
  readonly summary: string;
  readonly output: string;
  readonly detailedOutputAvailable: boolean;
  readonly details: ReadonlyArray<ActionResultDetail>;
  readonly iconColor: string | ColorValue;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const detailsAvailable = props.details.length > 0;
  const expandable = !props.detailedOutputAvailable || detailsAvailable;
  const tone = actionTone(props.outcome, props.iconColor);
  const heading = (
    <>
      <SymbolView name={tone.icon} size={14} tintColor={tone.color} type="monochrome" />
      <Text className={cn("min-w-0 flex-1 font-t3-medium text-xs", tone.text)} numberOfLines={1}>
        {props.outcomeLabel}: {props.actionName}
      </Text>
    </>
  );

  return (
    <View className={cn("mb-5 overflow-hidden rounded-xl border", tone.container)}>
      {expandable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          accessibilityLabel={`${props.outcomeLabel}: ${props.actionName}. ${props.summary}`}
          className="min-h-10 flex-row items-center gap-1.5 px-3 pt-2.5"
          onPress={props.onToggle}
        >
          {heading}
          <SymbolView
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={14}
            tintColor={props.iconColor}
            type="monochrome"
          />
        </Pressable>
      ) : (
        <View
          accessibilityLabel={`${props.outcomeLabel}: ${props.actionName}. ${props.summary}`}
          className="min-h-10 flex-row items-center gap-1.5 px-3 pt-2.5"
        >
          {heading}
        </View>
      )}
      {!props.detailedOutputAvailable && props.expanded ? (
        <ScrollView
          nestedScrollEnabled
          className="mx-2.5 mb-2.5 mt-2 max-h-96 rounded-lg border border-adaptive-black-a10-white-a10 bg-neutral-950 px-3 py-2.5"
        >
          <Text selectable className="font-mono text-xs leading-5 text-neutral-100">
            {props.output}
          </Text>
        </ScrollView>
      ) : (
        <View className="px-3 pb-2.5 pt-1">
          <Text className="text-sm text-foreground" numberOfLines={1}>
            {props.summary}
          </Text>
          {detailsAvailable && props.expanded ? (
            <View className="mt-2 gap-1.5">{props.details.map(renderActionDetail)}</View>
          ) : null}
          {props.detailedOutputAvailable && !detailsAvailable ? (
            <Text className="mt-0.5 text-xs text-foreground-muted">
              <T>Detailed output retained in the Action terminal.</T>
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
});

function actionTone(outcome: ActionResultPresentationOutcome, iconColor: ColorValue) {
  switch (outcome) {
    case "success":
      return {
        container: "border-emerald-500/25 bg-emerald-500/[0.06]",
        text: "text-adaptive-emerald-700-300",
        color: "#30d158",
        icon: "checkmark.circle" as const,
      };
    case "error":
      return {
        container: "border-rose-500/25 bg-rose-500/[0.06]",
        text: "text-adaptive-rose-700-300",
        color: "#ff453a",
        icon: "xmark.circle.fill" as const,
      };
    case "cancelled":
      return {
        container: "border-adaptive-black-a10-white-a10 bg-neutral-500/[0.06]",
        text: "text-foreground-muted",
        color: iconColor,
        icon: "xmark.circle.fill" as const,
      };
    case "blocked":
      return {
        container: "border-violet-500/25 bg-violet-500/[0.06]",
        text: "text-adaptive-violet-700-300",
        color: "#bf5af2",
        icon: "exclamationmark.triangle" as const,
      };
    default:
      return {
        container: "border-amber-500/25 bg-amber-500/[0.06]",
        text: "text-adaptive-amber-700-300",
        color: "#eab308",
        icon: "exclamationmark.triangle" as const,
      };
  }
}

function renderActionDetail(detail: ActionResultDetail) {
  const href = detail.href;
  return (
    <View key={detail.id} className="gap-0.5">
      <Text className="font-t3-medium text-xs text-foreground-muted">{detail.label}</Text>
      {href ? (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`${detail.label}: ${detail.value}`}
          onPress={() => {
            void tryOpenExternalUrl(href, "action-report");
          }}
        >
          <Text selectable className="text-xs leading-4 text-primary underline">
            {detail.value}
          </Text>
        </Pressable>
      ) : (
        <Text selectable className="text-xs leading-4 text-foreground">
          {detail.value}
        </Text>
      )}
    </View>
  );
}
