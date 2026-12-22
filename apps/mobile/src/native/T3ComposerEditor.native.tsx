import { PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES } from "@t3tools/client-runtime/text-paste";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import { useComposerInlineTokens } from "./useComposerInlineTokens";
import { fileDisplayName } from "@t3tools/shared/path";
import { recordMobileOwnerInteraction } from "../connection/owner-interaction";
import { composerContextEditorTokens, composerSkillLabels } from "../lib/composerContext";
import { DEFAULT_COMPOSER_ENTER_BEHAVIOR } from "../lib/composerEnterBehavior";
import { useComposerModelTokens } from "./useComposerModelTokens";
import { requireNativeView } from "expo";
import { useMessages } from "gt-react-native";
import { TextInputWrapper } from "expo-paste-input";
import { useImperativeHandle, useMemo, useRef, type Ref } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";
import { Platform, StyleSheet } from "react-native";

import {
  composerChipSizeSuffix,
  contextChipIcon,
  contextChipAccent,
  contextChipLabel,
  contextChipPresentation,
  contextRecordFileName,
} from "../lib/composerChipPresentation";
import { useFormattingLocale } from "../i18n/formattingLocale";
import { contextChipIconUri, modelChipIcon, modelChipIconUri } from "../lib/contextChipIconSource";
import { MOBILE_TYPOGRAPHY } from "../lib/typography";
import { useNativePaste } from "../lib/useNativePaste";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { createNativeComposerTheme } from "../lib/nativeComposerTheme";
import { useNativeComposerRevision } from "./useNativeComposerRevision";
import type { ComposerEditorProps, ComposerEditorSelection } from "./T3ComposerEditor.types";

const NATIVE_MODULE_NAME = "T3ComposerEditor";
const EMPTY_SKILLS: NonNullable<ComposerEditorProps["skills"]> = [];
const EMPTY_MODELS: NonNullable<ComposerEditorProps["models"]> = [];

type NativeEditorEvent = NativeSyntheticEvent<{
  readonly dictationId?: number;
  readonly value: string;
  readonly selection: ComposerEditorSelection;
  readonly eventCount: number;
}>;

type NativePasteImagesEvent = NativeSyntheticEvent<{
  readonly uris: ReadonlyArray<string>;
}>;

type NativePasteTextEvent = NativeSyntheticEvent<
  NativeEditorEvent["nativeEvent"] & { readonly text: string }
>;

interface NativeComposerEditorRef {
  readState?: () => Promise<
    NativeEditorEvent["nativeEvent"] & { readonly pasteEventCount: number }
  >;
  focus: () => Promise<void>;
  blur: () => Promise<void>;
  setSelection: (start: number, end: number) => Promise<void>;
}

interface NativeComposerEditorProps extends ViewProps {
  readonly ref?: Ref<NativeComposerEditorRef>;
  readonly controlledDocumentJson: string;
  readonly clipboardFragment: string;
  readonly themeJson: string;
  readonly placeholder: string;
  readonly placeholderHint: string;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly contentInsetVertical: number;
  readonly singleLineCentered: boolean;
  readonly editable: boolean;
  readonly readOnly: boolean;
  readonly scrollEnabled: boolean;
  readonly autoFocus: boolean;
  readonly autoCorrect: boolean;
  readonly spellCheck: boolean;
  readonly enterBehavior: string;
  readonly submitEnabled: boolean;
  readonly onComposerChange: (event: NativeEditorEvent) => void;
  readonly onComposerSelectionChange?: (event: NativeEditorEvent) => void;
  readonly onComposerPasteImages?: (event: NativePasteImagesEvent) => void;
  readonly onComposerContextPress?: (
    event: NativeSyntheticEvent<{ source: string; start: number; end: number }>,
  ) => void;
  readonly onComposerPasteContext?: (
    event: NativePasteTextEvent & NativeSyntheticEvent<{ fragment: string; html: string }>,
  ) => void;
  readonly textPasteThresholdBytes: number;
  readonly maxInputChars: number;
  readonly onComposerPasteText?: (event: NativePasteTextEvent) => void;
  readonly onComposerFocus?: () => void;
  readonly onComposerBlur?: () => void;
  readonly onComposerContentSizeChange?: (
    event: NativeSyntheticEvent<{ readonly width: number; readonly height: number }>,
  ) => void;
  readonly onComposerSubmit?: (event: NativeSyntheticEvent<{ alternate: boolean }>) => void;
}

const NativeView = requireNativeView<NativeComposerEditorProps>(NATIVE_MODULE_NAME);

// A view command rejects with "Unable to find the view" when the composer's native view is
// unmounted, which can happen while an open question hides the composer slot. There is nothing
// to act on then.
function settleViewCommand(command: Promise<void> | undefined): void {
  command?.catch(() => undefined);
}

export function ComposerEditor({
  ref,
  skills = EMPTY_SKILLS,
  models = EMPTY_MODELS,
  selection,
  style,
  textStyle,
  onChangeText,
  onSelectionChange,
  onPasteImages,
  onPasteText,
  onFocus,
  onBlur,
  onContentSizeChange,
  onSubmit,
  contentInsetVertical = 0,
  ...props
}: ComposerEditorProps) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const nativeRef = useRef<NativeComposerEditorRef>(null);
  const tokens = useComposerInlineTokens(props.value);
  const theme = useUniwindTheme();
  const handlePaste = useNativePaste((uris) => onPasteImages?.(uris));

  const skillLabels = useMemo(() => composerSkillLabels(skills), [skills]);
  const { modelsBySource, modelTokens } = useComposerModelTokens(props.value, models);
  const chipTextColor = createNativeComposerTheme(theme).text;
  const tokensJson = useMemo(() => {
    return JSON.stringify(
      composerContextEditorTokens(props.value, tokens, skillLabels, modelTokens).map((token) => {
        const model = token.type === "model" ? modelsBySource.get(token.source) : undefined;
        const record =
          token.type === "context"
            ? props.context?.records.find((record) => record.contextId === token.contextId)
            : undefined;
        const presentation = contextChipPresentation(
          token.type === "context" ? token.kind : token.type,
          record,
        );
        const icon = contextChipIcon(
          presentation,
          token.type === "mention" ? token.value : contextRecordFileName(record),
        );
        return {
          // Android taps only known token types; a model chip opens like a skill chip.
          type:
            token.type === "model"
              ? "skill"
              : token.type === "citation" || token.type === "secret"
                ? "context"
                : token.type,
          source: token.source,
          start: token.start,
          end: token.end,
          accent: contextChipAccent(
            model ? modelChipIcon(model).accent : presentation.accent,
            theme,
            chipTextColor,
          ),
          label:
            token.type === "skill"
              ? (skillLabels.get(token.value) ?? token.value)
              : model
                ? model.label
                : token.type === "context"
                  ? contextChipLabel(token.label, record !== undefined, messages)
                  : token.type === "citation" || token.type === "secret"
                    ? token.value
                    : fileDisplayName(token.value),
          detail: token.type === "context" ? composerChipSizeSuffix(record, messages, locale) : "",
          iconUri: model ? modelChipIconUri(model) : contextChipIconUri(icon),
          tintsIcon: model ? modelChipIcon(model).tintsIcon : icon.kind === "chip",
        };
      }),
    );
  }, [
    props.value,
    tokens,
    props.context,
    skillLabels,
    modelsBySource,
    modelTokens,
    theme,
    chipTextColor,
    messages,
    locale,
  ]);
  const { controlledDocumentJson, acceptNativeEvent, commitNativeEvent, hasPendingPaste } =
    useNativeComposerRevision(
      props.value,
      selection,
      tokensJson,
      props.dictationEdit?.idFor(props.value),
    );
  const applyNativeChange = <T extends NativeEditorEvent["nativeEvent"]>(
    event: T,
    selectionOnly = false,
  ) => {
    const acknowledgedEventCount = acceptNativeEvent(event);
    if (acknowledgedEventCount === null) return;
    const rebased = props.dictationEdit?.rebase(event);
    const edit = rebased ? { ...event, ...rebased } : event;
    // Selection and paste events can carry a keystroke JS has not received yet.
    if (!selectionOnly || edit.value !== props.value) onChangeText(edit.value);
    onSelectionChange?.(edit.selection);
    commitNativeEvent(acknowledgedEventCount);
    return edit;
  };
  useImperativeHandle(ref, () => ({
    focus: () => settleViewCommand(nativeRef.current?.focus()),
    blur: () => settleViewCommand(nativeRef.current?.blur()),
    setSelection: (nextSelection) =>
      settleViewCommand(nativeRef.current?.setSelection(nextSelection.start, nextSelection.end)),
    flushPendingInput: async () => {
      const view = nativeRef.current;
      if (!view) return false;
      // Android clients built before readState rely on the normal change events.
      if (!view.readState) return true;
      const state = await Promise.resolve()
        .then(() => view.readState?.())
        .catch(() => undefined);
      if (!state || view !== nativeRef.current || hasPendingPaste(state.pasteEventCount))
        return false;
      applyNativeChange(state);
      return true;
    },
  }));
  const { systemColorsActive, fontFamilies } = useAppearancePreferences();
  const themeJson = JSON.stringify({
    ...createNativeComposerTheme(theme),
    selection: Platform.OS === "android" || systemColorsActive ? theme["--color-focus"] : null,
  });
  const resolvedTextStyle = StyleSheet.flatten(textStyle) ?? {};
  const regularFontFamily = fontFamilies.regular;
  return (
    <TextInputWrapper onPaste={handlePaste} style={[{ minHeight: 0 }, style]}>
      <NativeView
        ref={nativeRef}
        controlledDocumentJson={controlledDocumentJson}
        clipboardFragment={props.clipboardFragment ?? ""}
        themeJson={themeJson}
        placeholder={props.placeholder ?? ""}
        placeholderHint={props.placeholderHint ?? ""}
        fontFamily={
          typeof resolvedTextStyle.fontFamily === "string"
            ? resolvedTextStyle.fontFamily
            : regularFontFamily
        }
        fontSize={
          typeof resolvedTextStyle.fontSize === "number"
            ? resolvedTextStyle.fontSize
            : MOBILE_TYPOGRAPHY.body.fontSize
        }
        lineHeight={
          typeof resolvedTextStyle.lineHeight === "number"
            ? resolvedTextStyle.lineHeight
            : MOBILE_TYPOGRAPHY.body.lineHeight
        }
        contentInsetVertical={contentInsetVertical}
        singleLineCentered={props.singleLineCentered ?? false}
        editable={props.editable ?? true}
        readOnly={props.readOnly ?? false}
        scrollEnabled={props.scrollEnabled ?? true}
        autoFocus={props.autoFocus ?? false}
        autoCorrect={props.autoCorrect ?? true}
        spellCheck={props.spellCheck ?? true}
        enterBehavior={props.enterBehavior ?? DEFAULT_COMPOSER_ENTER_BEHAVIOR}
        submitEnabled={onSubmit !== undefined}
        textPasteThresholdBytes={onPasteText ? PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES : 0}
        maxInputChars={PROVIDER_SEND_TURN_MAX_INPUT_CHARS}
        style={{ flex: 1, minHeight: 0 }}
        onComposerChange={(event) => {
          recordMobileOwnerInteraction();
          applyNativeChange(event.nativeEvent);
        }}
        onComposerSelectionChange={(event) => {
          applyNativeChange(event.nativeEvent, true);
        }}
        onComposerPasteImages={(event) => onPasteImages?.(event.nativeEvent.uris)}
        onComposerContextPress={(event) => props.onContextPress?.(event.nativeEvent)}
        onComposerPasteContext={(event) => {
          const paste = applyNativeChange(event.nativeEvent);
          if (paste) props.onPasteContext?.(paste);
        }}
        onComposerPasteText={(event) => {
          const paste = applyNativeChange(event.nativeEvent);
          if (paste) onPasteText?.(paste);
        }}
        onComposerFocus={onFocus}
        onComposerBlur={onBlur}
        onComposerContentSizeChange={
          onContentSizeChange === undefined
            ? undefined
            : (event) => onContentSizeChange(event.nativeEvent)
        }
        onComposerSubmit={
          onSubmit === undefined
            ? undefined
            : (event) => onSubmit(event.nativeEvent.alternate === true)
        }
      />
    </TextInputWrapper>
  );
}

export type {
  ComposerEditorHandle,
  ComposerEditorProps,
  ComposerEditorSelection,
  ComposerTextPaste,
} from "./T3ComposerEditor.types";
