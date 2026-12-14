import { PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES } from "@t3tools/client-runtime/text-paste";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { fileDisplayName } from "@t3tools/shared/path";
import { composerContextEditorTokens, composerSkillLabels } from "../lib/composerContext";
import { useComposerModelTokens } from "./useComposerModelTokens";
import { requireNativeView } from "expo";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import type { NativeSyntheticEvent, StyleProp, ViewProps, ViewStyle } from "react-native";
import { StyleSheet } from "react-native";

import {
  composerChipSizeSuffix,
  contextChipIcon,
  contextChipAccent,
  contextChipLabel,
  contextChipPresentation,
  contextRecordFileName,
  type ContextChipIconRef,
} from "../lib/composerChipPresentation";
import { useFormattingLocale } from "../i18n/formattingLocale";
import type { MessageResolver } from "../i18n/messages";
import type { MobileThemeVariables } from "../lib/mobileTheme";
import { contextChipIconUri, modelChipIcon, modelChipIconUri } from "../lib/contextChipIconSource";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { createNativeComposerTheme } from "../lib/nativeComposerTheme";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useComposerTextRole } from "../features/settings/appearance/useScaledTextRole";
import {
  acknowledgeComposerNativeEvent,
  assumeComposerControlledState,
  isComposerNativeEcho,
  pruneAcknowledgedComposerNativeEvents,
  resolveComposerControlledEventCount,
  type ComposerNativeEventSnapshot,
} from "./composerEditorRevision";
import { DEFAULT_COMPOSER_ENTER_BEHAVIOR } from "../lib/composerEnterBehavior";
import { recordMobileOwnerInteraction } from "../connection/owner-interaction";
import type { ComposerEditorProps, ComposerEditorSelection } from "./T3ComposerEditor.types";

const NATIVE_MODULE_NAME = "T3ComposerEditor";
const EMPTY_SKILLS: NonNullable<ComposerEditorProps["skills"]> = [];
const EMPTY_MODELS: NonNullable<ComposerEditorProps["models"]> = [];
const NO_RESET = () => 0;

interface NativeEditorState {
  readonly value: string;
  readonly selection: ComposerEditorSelection;
  readonly eventCount: number;
  readonly resetGeneration: number;
}

type NativeEditorEvent = NativeSyntheticEvent<NativeEditorState>;

type NativePasteImagesEvent = NativeSyntheticEvent<{
  readonly uris: ReadonlyArray<string>;
}>;

type NativePasteImagesPendingEvent = NativeSyntheticEvent<{ readonly delta: number }>;

type NativePasteTextEvent = NativeSyntheticEvent<NativeEditorState & { readonly text: string }>;

interface NativeComposerEditorRef {
  focus: () => Promise<void>;
  blur: () => Promise<void>;
  setSelection: (start: number, end: number) => Promise<void>;
  readState: () => Promise<NativeEditorState & { readonly pasteEventCount: number }>;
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
  readonly editable: boolean;
  readonly readOnly: boolean;
  readonly enterBehavior: string;
  readonly submitTitle: string;
  readonly alternateSubmitTitle: string;
  readonly scrollEnabled: boolean;
  readonly autoFocus: boolean;
  readonly autoCorrect: boolean;
  readonly spellCheck: boolean;
  readonly onComposerChange: (event: NativeEditorEvent) => void;
  readonly onComposerSelectionChange?: (event: NativeEditorEvent) => void;
  readonly onComposerPasteImages?: (event: NativePasteImagesEvent) => void;
  readonly onComposerPasteImagesPending?: (event: NativePasteImagesPendingEvent) => void;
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
  readonly onComposerSubmit?: (event: NativeSyntheticEvent<{ alternate: boolean }>) => void;
  readonly onComposerContentSizeChange?: (
    event: NativeSyntheticEvent<{ readonly width: number; readonly height: number }>,
  ) => void;
}

const NativeView = requireNativeView<NativeComposerEditorProps>(NATIVE_MODULE_NAME);

// A view command rejects with "Unable to find the view" when the composer's native view is
// unmounted, which can happen while an open question hides the composer slot. There is nothing
// to act on then.
function settleViewCommand(command: Promise<void> | undefined): void {
  command?.catch(() => undefined);
}

interface NativeTextStyle {
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly lineHeight: number;
}

function resolveNativeTextStyle(
  textStyle: ComposerEditorProps["textStyle"],
  fallback: NativeTextStyle,
): NativeTextStyle {
  const style = StyleSheet.flatten(textStyle) ?? {};
  return {
    fontFamily: typeof style.fontFamily === "string" ? style.fontFamily : fallback.fontFamily,
    fontSize: typeof style.fontSize === "number" ? style.fontSize : fallback.fontSize,
    lineHeight: typeof style.lineHeight === "number" ? style.lineHeight : fallback.lineHeight,
  };
}

type ComposerEditorToken = ReturnType<typeof composerContextEditorTokens>[number];

function nativeChipPresentation(
  token: ComposerEditorToken,
  records: NonNullable<ComposerEditorProps["context"]>["records"] | undefined,
) {
  const record =
    token.type === "context"
      ? records?.find((candidate) => candidate.contextId === token.contextId)
      : undefined;
  const presentation = contextChipPresentation(
    token.type === "context" ? token.kind : token.type,
    record,
  );
  const icon = contextChipIcon(
    presentation,
    token.type === "mention" ? token.value : contextRecordFileName(record),
  );
  return { record, presentation, icon };
}

function nativeChipLabel(
  token: ComposerEditorToken,
  hasRecord: boolean,
  skillLabels: ReturnType<typeof composerSkillLabels>,
  messages: MessageResolver,
): string {
  switch (token.type) {
    case "skill":
      return skillLabels.get(token.value) ?? token.value;
    case "context":
      return contextChipLabel(token.label, hasRecord, messages);
    case "citation":
      return token.value;
    default:
      return fileDisplayName(token.value);
  }
}

function nativeChipIcon(
  model: NonNullable<ComposerEditorProps["models"]>[number] | undefined,
  presentationAccent: string | undefined,
  icon: ContextChipIconRef,
) {
  if (model) {
    const modelIcon = modelChipIcon(model);
    return {
      accent: modelIcon.accent,
      iconUri: modelChipIconUri(model),
      tintsIcon: modelIcon.tintsIcon,
    };
  }
  return {
    accent: presentationAccent,
    iconUri: contextChipIconUri(icon),
    tintsIcon: icon.kind === "chip",
  };
}

interface NativeChipInputs {
  readonly records: NonNullable<ComposerEditorProps["context"]>["records"] | undefined;
  readonly modelsBySource: ReadonlyMap<string, NonNullable<ComposerEditorProps["models"]>[number]>;
  readonly skillLabels: ReturnType<typeof composerSkillLabels>;
  readonly theme: MobileThemeVariables;
  readonly chipTextColor: string;
  readonly messages: MessageResolver;
  readonly locale: string;
}

function nativeChipToken(token: ComposerEditorToken, inputs: NativeChipInputs) {
  const model = token.type === "model" ? inputs.modelsBySource.get(token.source) : undefined;
  const { record, presentation, icon } = nativeChipPresentation(token, inputs.records);
  const chipIcon = nativeChipIcon(model, presentation.accent, icon);
  return {
    type: token.type === "citation" ? "context" : token.type,
    source: token.source,
    start: token.start,
    end: token.end,
    accent: contextChipAccent(chipIcon.accent, inputs.theme, inputs.chipTextColor),
    label: model
      ? model.label
      : nativeChipLabel(token, record !== undefined, inputs.skillLabels, inputs.messages),
    detail:
      token.type === "context"
        ? composerChipSizeSuffix(record, inputs.messages, inputs.locale)
        : "",
    iconUri: chipIcon.iconUri,
    tintsIcon: chipIcon.tintsIcon,
  };
}

function nativeInputBehavior(
  props: Pick<
    ComposerEditorProps,
    | "editable"
    | "readOnly"
    | "enterBehavior"
    | "scrollEnabled"
    | "autoFocus"
    | "autoCorrect"
    | "spellCheck"
  >,
) {
  return {
    editable: props.editable ?? true,
    readOnly: props.readOnly ?? false,
    enterBehavior: props.enterBehavior ?? DEFAULT_COMPOSER_ENTER_BEHAVIOR,
    scrollEnabled: props.scrollEnabled ?? true,
    autoFocus: props.autoFocus ?? false,
    autoCorrect: props.autoCorrect ?? true,
    spellCheck: props.spellCheck ?? true,
  };
}

function nativeSubmitTitles(
  props: Pick<ComposerEditorProps, "submitTitle" | "alternateSubmitTitle">,
  defaultTitle: string,
) {
  const submitTitle = props.submitTitle ?? defaultTitle;
  return { submitTitle, alternateSubmitTitle: props.alternateSubmitTitle ?? submitTitle };
}

function nativeContentSizeHandler(
  onContentSizeChange: ComposerEditorProps["onContentSizeChange"],
): NativeComposerEditorProps["onComposerContentSizeChange"] {
  if (onContentSizeChange === undefined) return undefined;
  return (event) => onContentSizeChange(event.nativeEvent);
}

function nativeSubmitHandler(
  onSubmit: ComposerEditorProps["onSubmit"],
): NativeComposerEditorProps["onComposerSubmit"] {
  if (onSubmit === undefined) return undefined;
  return (event) => {
    recordMobileOwnerInteraction();
    onSubmit(event.nativeEvent.alternate === true);
  };
}

interface NativeControlledRevisionInput {
  readonly value: string;
  readonly selection: ComposerEditorSelection | null;
  readonly mostRecentEventCount: number;
  readonly snapshots: ReadonlyArray<ComposerNativeEventSnapshot>;
  readonly resetPending: boolean;
}

function resolveNativeControlledRevision(input: NativeControlledRevisionInput) {
  const { value, selection, mostRecentEventCount, snapshots } = input;
  // Native restarts its revision at a reset's stamp, so stamp it at the latest acknowledged event.
  const controlledEventCount = input.resetPending
    ? mostRecentEventCount
    : resolveComposerControlledEventCount(value, selection, mostRecentEventCount, snapshots);
  const acknowledgesLatestNativeEvent = isComposerNativeEcho(
    value,
    selection,
    mostRecentEventCount,
    snapshots,
  );
  return {
    controlledEventCount,
    acknowledgesLatestNativeEvent,
    isNativeEcho: controlledEventCount === mostRecentEventCount && acknowledgesLatestNativeEvent,
  };
}

// Tokens advance from the previous committed value; render-phase state keeps
// an abandoned render from leaking a trailing token into the next one.
function useComposerInlineTokens(value: string) {
  const [confirmedTokens, setConfirmedTokens] = useState(() => ({
    value,
    tokens: collectComposerInlineTokens(value, { findMath: markdownMathRanges }),
  }));
  let tokens = confirmedTokens.tokens;
  if (confirmedTokens.value !== value) {
    tokens = collectComposerInlineTokens(value, {
      findMath: markdownMathRanges,
      preserveTrailingFrom: confirmedTokens.tokens,
    });
    setConfirmedTokens({ value, tokens });
  }
  return tokens;
}

interface NativeChipTokensJsonInput {
  readonly value: string;
  readonly context: ComposerEditorProps["context"];
  readonly skills: NonNullable<ComposerEditorProps["skills"]>;
  readonly models: NonNullable<ComposerEditorProps["models"]>;
  readonly theme: MobileThemeVariables;
}

function useNativeChipTokensJson({
  value,
  context,
  skills,
  models,
  theme,
}: NativeChipTokensJsonInput) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const tokens = useComposerInlineTokens(value);
  const skillLabels = useMemo(() => composerSkillLabels(skills), [skills]);
  const { modelsBySource, modelTokens } = useComposerModelTokens(value, models);
  const chipTextColor = createNativeComposerTheme(theme).text;
  const tokensJson = useMemo(() => {
    const chipInputs: NativeChipInputs = {
      records: context?.records,
      modelsBySource,
      skillLabels,
      theme,
      chipTextColor,
      messages,
      locale,
    };
    return JSON.stringify(
      composerContextEditorTokens(value, tokens, skillLabels, modelTokens).map((token) =>
        nativeChipToken(token, chipInputs),
      ),
    );
  }, [
    value,
    tokens,
    context,
    skillLabels,
    modelsBySource,
    modelTokens,
    theme,
    chipTextColor,
    messages,
    locale,
  ]);
  return tokensJson;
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
  onPasteImagesPending,
  onPasteText,
  onFocus,
  onBlur,
  onSubmit,
  onContentSizeChange,
  contentInsetVertical = 0,
  readResetGeneration = NO_RESET,
  ...props
}: ComposerEditorProps) {
  const gt = useGT();
  const nativeRef = useRef<NativeComposerEditorRef>(null);
  const mostRecentEventCountRef = useRef(0);
  const [mostRecentEventCount, setMostRecentEventCount] = useState(0);
  const [, forceNativeEventRender] = useState(0);
  // Native stamps every event with the reset generation it had applied.
  const nativeResetGenerationRef = useRef(0);
  // Start history empty so restored drafts or recycled views receive a non-echo controlled payload.
  const nativeEventSnapshotsRef = useRef<ComposerNativeEventSnapshot[]>([]);
  const bodyText = useComposerTextRole();
  const theme = useUniwindTheme();
  const fontFamily = useAppearancePreferences().fontFamilies.regular;

  const tokensJson = useNativeChipTokensJson({
    value: props.value,
    context: props.context,
    skills,
    models,
    theme,
  });
  // Every render resolves against the snapshot history, so a render whose
  // (value, selection) lags the acknowledged native state is stamped behind
  // the native revision and rejected by the editor instead of re-applying a
  // stale caret or stale text mid-typing.
  /* oxlint-disable react/refs -- Native controlled edits must reconcile against the last acknowledged native event before sending the next payload. */
  const resetGeneration = readResetGeneration();
  const controlledSelection = selection ?? null;
  const { controlledEventCount, acknowledgesLatestNativeEvent, isNativeEcho } =
    resolveNativeControlledRevision({
      value: props.value,
      selection: controlledSelection,
      mostRecentEventCount,
      snapshots: nativeEventSnapshotsRef.current,
      resetPending: resetGeneration > nativeResetGenerationRef.current,
    });
  /* oxlint-enable react/refs */
  const controlledDocumentJson = JSON.stringify({
    value: props.value,
    selection: isNativeEcho ? null : controlledSelection,
    tokensJson,
    mostRecentEventCount: controlledEventCount,
    isNativeEcho,
    resetGeneration,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes native editor event snapshots once a committed payload acknowledges them
  useEffect(() => {
    if (!acknowledgesLatestNativeEvent) return;
    nativeEventSnapshotsRef.current = pruneAcknowledgedComposerNativeEvents(
      nativeEventSnapshotsRef.current,
      mostRecentEventCount,
    );
  }, [acknowledgesLatestNativeEvent, mostRecentEventCount, nativeEventSnapshotsRef]);
  const assumedValue = props.value;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the committed controlled payload as the native editor's assumed state
  useEffect(() => {
    // Newer native events make this payload stale; do not record it as applied.
    if (isNativeEcho || controlledEventCount !== mostRecentEventCountRef.current) return;
    nativeEventSnapshotsRef.current = assumeComposerControlledState(
      nativeEventSnapshotsRef.current,
      controlledEventCount,
      assumedValue,
    );
  }, [
    assumedValue,
    controlledEventCount,
    isNativeEcho,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Every changed native payload, including selection-only changes, must update the assumed native snapshot.
    controlledDocumentJson,
    nativeEventSnapshotsRef,
  ]);
  const acceptNativeEvent = (event: NativeEditorState) => {
    // Read at delivery: a send can clear the draft in the same batch, before this view re-renders.
    const acknowledgedEventCount = acknowledgeComposerNativeEvent(
      mostRecentEventCountRef.current,
      event.eventCount,
      readResetGeneration(),
      event.resetGeneration,
    );
    if (acknowledgedEventCount === null) {
      return false;
    }
    mostRecentEventCountRef.current = acknowledgedEventCount;
    nativeResetGenerationRef.current = event.resetGeneration;
    nativeEventSnapshotsRef.current.push({
      eventCount: acknowledgedEventCount,
      value: event.value,
      selection: event.selection,
    });
    return acknowledgedEventCount;
  };
  const commitNativeEvent = (acknowledgedEventCount: number) => {
    setMostRecentEventCount(acknowledgedEventCount);
    forceNativeEventRender((sequence) => sequence + 1);
  };
  const applyNativeChange = (event: NativeEditorState, afterSync?: () => void) => {
    const acknowledgedEventCount = acceptNativeEvent(event);
    if (acknowledgedEventCount === false) return;
    onChangeText(event.value);
    onSelectionChange?.(event.selection);
    afterSync?.();
    commitNativeEvent(acknowledgedEventCount);
  };
  useImperativeHandle(ref, () => ({
    focus: () => settleViewCommand(nativeRef.current?.focus()),
    blur: () => settleViewCommand(nativeRef.current?.blur()),
    setSelection: (nextSelection) =>
      settleViewCommand(nativeRef.current?.setSelection(nextSelection.start, nextSelection.end)),
    // Tapping outside the editor makes iOS accept a pending autocorrection, and that edit's
    // event can reach JS after the tap's handler has already read the draft.
    flushPendingInput: async () => {
      const state = await Promise.resolve()
        .then(() => nativeRef.current?.readState())
        .catch(() => undefined);
      // Acknowledging past a paste JS has not received yet would get the paste rejected.
      if (state && state.pasteEventCount <= mostRecentEventCountRef.current) {
        applyNativeChange(state);
      }
    },
  }));
  const themeJson = JSON.stringify(createNativeComposerTheme(theme));
  const nativeTextStyle = resolveNativeTextStyle(textStyle, {
    fontFamily,
    fontSize: bodyText.fontSize,
    lineHeight: bodyText.lineHeight,
  });
  return (
    <NativeView
      ref={nativeRef}
      controlledDocumentJson={controlledDocumentJson}
      clipboardFragment={props.clipboardFragment ?? ""}
      themeJson={themeJson}
      placeholder={props.placeholder ?? ""}
      placeholderHint={props.placeholderHint ?? ""}
      fontFamily={nativeTextStyle.fontFamily}
      fontSize={nativeTextStyle.fontSize}
      lineHeight={nativeTextStyle.lineHeight}
      contentInsetVertical={contentInsetVertical}
      {...nativeInputBehavior(props)}
      {...nativeSubmitTitles(props, gt`Send Message`)}
      textPasteThresholdBytes={onPasteText ? PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES : 0}
      maxInputChars={PROVIDER_SEND_TURN_MAX_INPUT_CHARS}
      style={style as StyleProp<ViewStyle>}
      onComposerChange={(event) => {
        recordMobileOwnerInteraction();
        applyNativeChange(event.nativeEvent);
      }}
      onComposerSelectionChange={(event) => {
        const acknowledgedEventCount = acceptNativeEvent(event.nativeEvent);
        if (acknowledgedEventCount === false) return;
        // Selection events may carry post-edit text; publish it with its revision or stale drafts can overwrite native text.
        if (event.nativeEvent.value !== props.value) {
          onChangeText(event.nativeEvent.value);
        }
        onSelectionChange?.(event.nativeEvent.selection);
        commitNativeEvent(acknowledgedEventCount);
      }}
      onComposerPasteImages={(event) => onPasteImages?.(event.nativeEvent.uris)}
      onComposerPasteImagesPending={(event) => onPasteImagesPending?.(event.nativeEvent.delta)}
      onComposerContextPress={(event) => props.onContextPress?.(event.nativeEvent)}
      onComposerPasteContext={(event) => {
        const paste = event.nativeEvent;
        applyNativeChange(paste, () => props.onPasteContext?.(paste));
      }}
      onComposerPasteText={(event) => {
        const paste = event.nativeEvent;
        // Sync before capturing async paste targets; props may lag the last native keystroke.
        applyNativeChange(paste, () => onPasteText?.(paste));
      }}
      onComposerFocus={onFocus}
      onComposerBlur={onBlur}
      onComposerContentSizeChange={nativeContentSizeHandler(onContentSizeChange)}
      onComposerSubmit={nativeSubmitHandler(onSubmit)}
    />
  );
}

export type {
  ComposerEditorHandle,
  ComposerEditorProps,
  ComposerEditorSelection,
  ComposerTextPaste,
} from "./T3ComposerEditor.types";
