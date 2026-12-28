import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { browserThreadLinkTarget } from "@t3tools/shared/threadLinks";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { Button } from "../../components/ui/Button";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import previewStreamScript from "@t3tools/mobile-preview-stream";
import {
  previewStreamControlLabel,
  previewStreamHostSetupMessage,
  type PreviewStreamControl,
  type PreviewStreamDownload,
  type PreviewStreamFileChooser,
  type PreviewStreamInput,
  type PreviewStreamSelectMenu,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewStreamHostSetup } from "@t3tools/contracts/preview";
import {
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import { type M, getMessages, msg, useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, TextInput, View } from "react-native";
import { LegendList } from "@legendapp/list/react-native";
import { WebView } from "react-native-webview";
import * as Clipboard from "expo-clipboard";

import { AppText } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Sheet } from "../../components/ui/Sheet";
import { PdfPreview } from "../../components/PdfPreview";
import { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import { removeDocumentPickerCacheFiles } from "../../lib/composerImages";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { usePreviewStreamAccess } from "../../state/preview";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { previewPromptText } from "./previewPromptText";

import {
  previewStreamDocument,
  previewStreamMessage,
  type PreviewStreamConfiguration,
  type PreviewStreamMessage,
} from "./preview-stream-document";

export interface PreviewStreamRef {
  readonly command: (input: PreviewStreamInput) => void;
  readonly paste: () => void;
  readonly togglePictureInPicture: () => void;
}

export interface PreviewPictureInPictureState {
  readonly supported: boolean;
  readonly active: boolean;
}

type NativeStreamBridge = {
  readonly ref?: Ref<PreviewStreamRef>;
  readonly onUnauthorized: () => void;
  /** Asks for fresh access after a refusal, once `delayMs` has passed. */
  readonly onRefused: (delayMs: number) => void;
  readonly onGone?: () => void;
  readonly onThreadLink?: (href: string) => void;
  readonly onViewport?: (viewport: { readonly width: number; readonly height: number }) => void;
  /** The direction a drag scrolls the page, every few dozen pixels of it. */
  readonly onScrollDirection?: (direction: "up" | "down") => void;
  readonly onControl?: (control: PreviewStreamControl | null) => void;
  readonly onPictureInPicture?: (state: PreviewPictureInPictureState, detail?: string) => void;
  /** True while frames show, so commands reach the page. */
  readonly onStreamingChange?: (streaming: boolean) => void;
  readonly compact?: boolean;
  readonly pdfUri?: string | null;
};

type PreviewStreamConnectionConfiguration = Omit<
  PreviewStreamConfiguration,
  "background" | "appearance"
>;

async function sendFilesToPage(chooser: PreviewStreamFileChooser, pick: boolean) {
  const body = new FormData();
  const stagedUris: string[] = [];
  if (pick) {
    const { getDocumentAsync } = await import("expo-document-picker");
    const endHandoff = beginForegroundHandoff();
    let result: Awaited<ReturnType<typeof getDocumentAsync>>;
    try {
      result = await getDocumentAsync({ multiple: chooser.multiple, copyToCacheDirectory: true });
    } finally {
      endHandoff();
    }
    for (const asset of result.canceled ? [] : result.assets) {
      stagedUris.push(asset.uri);
      body.append("file", {
        uri: asset.uri,
        name: asset.name,
        type: asset.mimeType ?? "application/octet-stream",
      } as unknown as Blob);
    }
  }
  try {
    const response = await fetch(chooser.uploadUrl, {
      method: "POST",
      body,
      credentials: chooser.credentials ? "include" : "omit",
    });
    if (!response.ok)
      throw new Error(
        (await response.text()) || (await getMessages())(msg("The upload was refused.")),
      );
  } finally {
    await removeDocumentPickerCacheFiles(stagedUris);
  }
}

function usePreviewFileChooser() {
  const m = useMessages();
  const [fileChooser, setFileChooser] = useState<PreviewStreamFileChooser | null>(null);
  const [uploadingChooser, setUploadingChooser] = useState<PreviewStreamFileChooser | null>(null);
  const fileChooserBusy = fileChooser !== null && uploadingChooser === fileChooser;
  const answerFileChooser = (chooser: PreviewStreamFileChooser, pick: boolean) => {
    if (chooser !== fileChooser || fileChooserBusy) return;
    setUploadingChooser(chooser);
    // A rejected upload leaves the page's chooser open, so keep offering it until one succeeds.
    void sendFilesToPage(chooser, pick)
      .then(
        () => setFileChooser((current) => (current === chooser ? null : current)),
        (cause: unknown) =>
          Dialog.alert(
            m(msg("Could not send the files to the page")),
            cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : undefined,
          ),
      )
      .finally(() => setUploadingChooser((current) => (current === chooser ? null : current)));
  };
  return { fileChooser, setFileChooser, answerFileChooser, fileChooserBusy };
}

function offerDownload(download: PreviewStreamDownload, m: M) {
  Dialog.alert(m(msg`Downloaded ${{ fileName: download.fileName }}`), undefined, [
    { text: m(msg("Not now")), style: "cancel" },
    {
      text: m(msg("Save or share")),
      onPress: () =>
        void downloadAndShareAttachment({
          url: download.url,
          attachment: { name: download.fileName, mimeType: "application/octet-stream" },
          signal: new AbortController().signal,
        }).catch((cause: unknown) =>
          Dialog.alert(
            m(msg("Could not save the download")),
            cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : undefined,
          ),
        ),
    },
  ]);
}

const MAX_REFUSALS = 3;
const ignoreStreamNotification = () => undefined;

export function PreviewStreamWebView(
  props: Omit<PreviewStreamConfiguration, "access" | "labels" | "appearance"> &
    Omit<NativeStreamBridge, "onUnauthorized" | "onRefused"> & {
      readonly environmentId: EnvironmentId;
      readonly paused?: boolean;
    },
) {
  const openLinkedThread = useOpenLinkedThread();
  const openThreadLink = (href: string) => {
    const target = browserThreadLinkTarget(
      href,
      props.environmentId,
      appAtomRegistry.get(environmentThreadShells.threadRefsAtom),
    );
    if (target) openLinkedThread(target);
  };
  const { access, error, refresh, retryAfter } = usePreviewStreamAccess(props.environmentId);
  const gt = useGT();
  if (access && !props.paused) {
    return (
      <AuthorizedPreviewStream
        {...props}
        access={access}
        onThreadLink={openThreadLink}
        onUnauthorized={refresh}
        onRefused={retryAfter}
      />
    );
  }
  if (props.compact) {
    return (
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator colorClassName="accent-icon" />
      </View>
    );
  }
  return (
    <View className="flex-1 items-center justify-center gap-4 px-6">
      {!error ? <AppActivityIndicator colorClassName="accent-icon" /> : null}
      <AppText
        selectable={!!error}
        className={
          error ? "text-center text-sm text-foreground-muted" : "text-sm text-foreground-muted"
        }
      >
        {error || gt`Connecting to browser...`}
      </AppText>
      {error && (
        <View className="items-center">
          <Button label={gt`Retry`} tone="secondary" onPress={refresh} />
        </View>
      )}
    </View>
  );
}

function AuthorizedPreviewStream({
  ref,
  ...props
}: Omit<PreviewStreamConfiguration, "labels" | "appearance"> & NativeStreamBridge) {
  const gt = useGT();
  const [attempt, setAttempt] = useState(0);
  const [previousAccess, setPreviousAccess] = useState(props.access);
  // Wait for refreshed access, including cookie credentials with unchanged JSON.
  if (props.access !== previousAccess) {
    setPreviousAccess(props.access);
    setAttempt((current) => current + 1);
  }
  const processRetried = useRef(false);
  const unauthorized = useRef(0);
  const configuration = {
    access: props.access,
    threadId: props.threadId,
    tabId: props.tabId,
    interactive: props.interactive,
    labels: {
      page: gt`Browser page`,
      pageInput: gt`Browser page input`,
      pictureInPictureNotReady: gt`The page has not shown yet. Try again in a moment.`,
      pictureInPictureUnavailable: gt`Picture in picture is unavailable.`,
    },
  } satisfies PreviewStreamConnectionConfiguration;
  return (
    <PreviewStreamDocumentView
      key={`${attempt}:${JSON.stringify(configuration)}`}
      {...props}
      ref={ref}
      configuration={configuration}
      onUnauthorized={() => {
        const refusals = ++unauthorized.current;
        if (refusals >= MAX_REFUSALS) return false;
        props.onRefused(refusals === 1 ? 0 : 1_000 * 2 ** (refusals - 1));
        return true;
      }}
      onRetry={() => {
        processRetried.current = false;
        unauthorized.current = 0;
        props.onUnauthorized();
      }}
      onStreaming={() => {
        processRetried.current = false;
        unauthorized.current = 0;
      }}
      onRecoverProcess={() => {
        if (processRetried.current) return false;
        processRetried.current = true;
        setAttempt((current) => current + 1);
        return true;
      }}
    />
  );
}

function clearBootstrapTimer(timer: RefObject<ReturnType<typeof setTimeout> | null>) {
  if (timer.current === null) return;
  clearTimeout(timer.current);
  timer.current = null;
}

function stopPreviewStream(view: WebView<object> | null) {
  view?.injectJavaScript("window.T3PreviewStream?.stop(); true;");
}

function usePreviewStreamLifecycle(
  webView: RefObject<WebView<object> | null>,
  {
    onFailure,
    onEnd,
    onRecoverProcess,
  }: {
    readonly onFailure: (message: string) => void;
    readonly onEnd: () => void;
    readonly onRecoverProcess: () => boolean;
  },
) {
  const active = useRef(false);
  const failed = useRef(false);
  const m = useMessages();
  const canHandleStreamEvent = () => active.current && !failed.current;
  const bootstrapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fail = (message: string) => {
    if (!canHandleStreamEvent()) return;
    failed.current = true;
    clearBootstrapTimer(bootstrapTimer);
    stopPreviewStream(webView.current);
    onFailure(message);
  };
  const bootstrapTimedOut = useEffectEvent(() =>
    fail(m(msg("Browser viewer could not start. Reconnect to try again."))),
  );
  const streamEnded = useEffectEvent(() => onEnd());
  // The stream lives exactly as long as this view.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the bootstrap timeout and stops the WebView stream when this view unmounts
  useLayoutEffect(() => {
    active.current = true;
    const view = webView.current;
    bootstrapTimer.current = setTimeout(bootstrapTimedOut, 15_000);
    return () => {
      clearBootstrapTimer(bootstrapTimer);
      active.current = false;
      stopPreviewStream(view);
      streamEnded();
    };
  }, [webView]);
  const loadFailed = () => fail(m(msg("Browser viewer could not load. Reconnect to try again.")));
  const processTerminated = () => {
    if (!canHandleStreamEvent()) return;
    if (!onRecoverProcess()) fail(m(msg("Browser viewer stopped. Reconnect to try again.")));
  };
  return {
    canHandleStreamEvent,
    finishBootstrap: () => clearBootstrapTimer(bootstrapTimer),
    fail,
    loadFailed,
    processTerminated,
  };
}

function acceptDialogInput(
  dialog: NonNullable<PreviewStreamControl["dialog"]>,
  promptText: string,
  password: string,
): PreviewStreamInput {
  const input = { type: "dialog", accept: true, dialogId: dialog.dialogId } as const;
  switch (dialog.type) {
    case "prompt":
      return { ...input, promptText };
    case "auth":
      return { ...input, authChallengeId: dialog.authChallengeId, username: promptText, password };
    default:
      return input;
  }
}

function usePreviewDialogDrafts() {
  const dialogRef = useRef<PreviewStreamControl["dialog"]>(null);
  const [promptText, setPromptText] = useState("");
  const [password, setPassword] = useState("");
  const updateDialogDrafts = (dialog: PreviewStreamControl["dialog"]) => {
    const previousDialog = dialogRef.current;
    dialogRef.current = dialog;
    const updateText = (draft: string) => previewPromptText(previousDialog, dialog, draft);
    setPromptText(updateText);
    setPassword(updateText);
  };
  const forgetPreviousDialog = () => {
    // Dialogs may have closed and reopened while this viewer was disconnected.
    dialogRef.current = null;
  };
  return {
    dialogFields: {
      promptText,
      password,
      onPromptTextChange: setPromptText,
      onPasswordChange: setPassword,
    },
    updateDialogDrafts,
    forgetPreviousDialog,
  };
}

function usePreviewSelectMenu(command: (input: PreviewStreamInput) => void) {
  const [selectMenu, setSelectMenu] = useState<PreviewStreamSelectMenu | null>(null);
  const dismissSelectMenu = (id: string) =>
    setSelectMenu((current) => (current?.id === id ? null : current));
  const selectMenuOption = (id: string, index: number) => {
    setSelectMenu(null);
    command({ type: "selectMenu", id, index });
  };
  return { selectMenu, setSelectMenu, dismissSelectMenu, selectMenuOption };
}

function usePreviewStreamImperativeHandle(
  ref: Ref<PreviewStreamRef> | undefined,
  webView: RefObject<WebView<object> | null>,
  command: (input: PreviewStreamInput) => void,
  m: M,
) {
  // Reads here rather than in the screen: a tab switch during the iOS paste prompt unmounts
  // this view and nulls its WebView ref, so the text can never type into another tab.
  const paste = () =>
    void Clipboard.getStringAsync().then(
      (text) => {
        if (text) command({ type: "text", text });
      },
      () => Dialog.alert(m(msg("Could not read the clipboard"))),
    );
  useImperativeHandle(ref, () => ({
    command,
    paste,
    togglePictureInPicture: () =>
      webView.current?.injectJavaScript("window.T3PreviewStream?.pictureInPicture(); true;"),
  }));
}

function usePreviewStreamDocument(
  webView: RefObject<WebView<object> | null>,
  configuration: PreviewStreamConnectionConfiguration,
  background: string,
) {
  const gt = useGT();
  const { themeAppearance } = useAppearancePreferences();
  const [source] = useState(() => ({
    html: previewStreamDocument(
      JSON.stringify({ ...configuration, background, appearance: themeAppearance }),
      previewStreamScript,
      gt`Browser viewer stopped unexpectedly.`,
    ),
    baseUrl: Platform.OS === "android" ? "https://localhost/" : "file:///",
  }));
  const appearanceScript = `window.T3PreviewStream?.updateAppearance(${JSON.stringify(themeAppearance)},${JSON.stringify(background)}); true;`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the mounted native WebView stream when the app appearance changes
  useLayoutEffect(() => {
    webView.current?.injectJavaScript(appearanceScript);
  }, [appearanceScript, webView]);
  return {
    source,
    applyAppearance: () => webView.current?.injectJavaScript(appearanceScript),
  };
}

type PreviewStreamMessagesByType = {
  [Type in PreviewStreamMessage["type"]]: Extract<PreviewStreamMessage, { type: Type }>;
};

type PreviewStreamMessageHandlers = {
  [Type in keyof PreviewStreamMessagesByType]: (message: PreviewStreamMessagesByType[Type]) => void;
};

function dispatchPreviewStreamMessage<Type extends keyof PreviewStreamMessagesByType>(
  message: PreviewStreamMessagesByType[Type] & { readonly type: Type },
  handlers: PreviewStreamMessageHandlers,
) {
  const { type } = message;
  if (typeof type === "string" && Object.hasOwn(handlers, type)) handlers[type](message);
}

function PreviewStreamDocumentView({
  ref,
  configuration,
  background,
  compact,
  pdfUri,
  onUnauthorized,
  onGone,
  onThreadLink,
  onViewport,
  onScrollDirection,
  onControl,
  onPictureInPicture,
  onStreamingChange,
  onRetry,
  onStreaming,
  onRecoverProcess,
}: Omit<NativeStreamBridge, "onUnauthorized" | "onRefused"> & {
  readonly configuration: PreviewStreamConnectionConfiguration;
  readonly background: string;
  readonly onUnauthorized: () => boolean;
  readonly onRetry: () => void;
  readonly onStreaming: () => void;
  readonly onRecoverProcess: () => boolean;
}) {
  const webView = useRef<WebView<object>>(null);
  const gt = useGT();
  const m = useMessages();
  const reportControl = onControl ?? ignoreStreamNotification;
  const reportStreamingChange = onStreamingChange ?? ignoreStreamNotification;
  const { source, applyAppearance } = usePreviewStreamDocument(webView, configuration, background);
  const [status, setStatus] = useState<"connecting" | "streaming" | "error">("connecting");
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [hostSetup, setHostSetup] = useState<PreviewStreamHostSetup | null>(null);
  const [control, setControl] = useState<PreviewStreamControl | null>(null);
  const { dialogFields, updateDialogDrafts, forgetPreviousDialog } = usePreviewDialogDrafts();
  const { fileChooser, setFileChooser, answerFileChooser, fileChooserBusy } =
    usePreviewFileChooser();
  const command = (input: PreviewStreamInput) =>
    webView.current?.injectJavaScript(
      `window.T3PreviewStream?.command(${JSON.stringify(input)}); true;`,
    );
  const { selectMenu, setSelectMenu, dismissSelectMenu, selectMenuOption } =
    usePreviewSelectMenu(command);
  const { canHandleStreamEvent, finishBootstrap, fail, loadFailed, processTerminated } =
    usePreviewStreamLifecycle(webView, {
      onFailure: (message) => {
        reportStreamingChange(false);
        setControl(null);
        setFileChooser(null);
        setSelectMenu(null);
        reportControl(null);
        setError(message);
        setStatus("error");
      },
      onEnd: () => {
        reportStreamingChange(false);
        reportControl(null);
      },
      onRecoverProcess,
    });
  usePreviewStreamImperativeHandle(ref, webView, command, m);
  const messageHandlers: PreviewStreamMessageHandlers = {
    control: (message) => {
      setControl(message);
      if (message.controller !== "you") setSelectMenu(null);
      updateDialogDrafts(message.dialog);
      reportControl(message);
    },
    unauthorized: () => {
      if (!onUnauthorized()) {
        fail(m(msg("This session can't open the browser stream. Reconnect to try again.")));
      }
    },
    gone: () => {
      setGone(true);
      fail(m(msg("This tab was closed.")));
      onGone?.();
    },
    hostSetup: (message) => {
      setHostSetup({ need: message.need, command: message.command });
      fail(previewStreamHostSetupMessage(message, m));
    },
    threadLink: ({ href }) => onThreadLink?.(href),
    viewport: (message) => onViewport?.(message),
    scroll: ({ direction }) => onScrollDirection?.(direction),
    clipboard: ({ text }) => void Clipboard.setStringAsync(text).catch(() => undefined),
    download: (message) => offerDownload(message, m),
    fileChooser: ({ chooser }) => setFileChooser(chooser),
    selectMenu: ({ menu }) => setSelectMenu(menu),
    pictureInPicture: (message) => onPictureInPicture?.(message, message.detail),
    status: ({ status, detail }) => {
      if (status !== "connecting") finishBootstrap();
      if (status === "error") {
        fail(detail ?? m(msg("Browser stream failed.")));
        return;
      }
      setStatus(status);
      if (status === "connecting") {
        forgetPreviousDialog();
        setControl(null);
        reportControl(null);
      }
      const streaming = status === "streaming";
      reportStreamingChange(streaming);
      if (streaming) onStreaming();
    },
  };
  const controller = control?.controller;
  const hasControl = controller === "you";
  const showPagePickers = !compact && hasControl;
  const takingControl = controller === "taking-control";
  const dialog = control?.dialog;
  return (
    <View className="flex-1" style={{ backgroundColor: background }}>
      {/* With control, the bar's menu offers releasing it, so the row would only take space. */}
      {!compact && !hasControl ? (
        <PreviewStreamControlRow control={control} onCommand={command} />
      ) : null}
      <View className="relative flex-1">
        <WebView<object>
          ref={webView}
          source={source}
          originWhitelist={["*"]}
          scrollEnabled={false}
          bounces={false}
          mixedContentMode="always"
          allowUniversalAccessFromFileURLs
          contentInsetAdjustmentBehavior="never"
          setSupportMultipleWindows={false}
          // Tap probes often answer after the finger lifts; iOS would then refuse the keyboard.
          // react-native-webview applies `false` app-wide for good, so only a typing view sets it.
          keyboardDisplayRequiresUserAction={!configuration.interactive}
          allowsInlineMediaPlayback
          allowsPictureInPictureMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          style={{ flex: 1, backgroundColor: background }}
          onLoad={applyAppearance}
          onError={loadFailed}
          onHttpError={loadFailed}
          onContentProcessDidTerminate={processTerminated}
          onRenderProcessGone={processTerminated}
          onShouldStartLoadWithRequest={(request) =>
            request.url === "about:blank" || request.url === source.baseUrl
          }
          onMessage={(event) => {
            if (!canHandleStreamEvent()) return;
            const message = previewStreamMessage(event.nativeEvent.data);
            if (message === null) return;
            dispatchPreviewStreamMessage(message, messageHandlers);
          }}
        />
        {pdfUri ? (
          <View className="absolute inset-0">
            <PdfPreview key={pdfUri} uri={pdfUri} />
          </View>
        ) : null}
      </View>
      {showPagePickers && fileChooser ? (
        <PreviewFileChooserOverlay
          chooser={fileChooser}
          onAnswer={answerFileChooser}
          busy={fileChooserBusy}
        />
      ) : null}
      {showPagePickers && selectMenu ? (
        <Sheet
          key={selectMenu.id}
          title={gt`Choose an option`}
          onClose={() => dismissSelectMenu(selectMenu.id)}
        >
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; the sheet keeps its own header handling. */}
          <LegendList
            data={selectMenu.options}
            // The page answers by option index.
            keyExtractor={(_, index) => String(index)}
            extraData={selectMenu}
            estimatedItemSize={48}
            className="flex-1"
            nestedScrollEnabled
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 16 }}
            renderItem={({ item, index }) => (
              <ListChoiceRow
                label={item.label}
                selected={index === selectMenu.selectedIndex}
                separated={index > 0}
                disabled={item.disabled}
                onPress={() => selectMenuOption(selectMenu.id, index)}
              />
            )}
          />
        </Sheet>
      ) : null}
      {!compact && dialog ? (
        <PreviewStreamDialogOverlay
          dialog={dialog}
          canRespond={hasControl || takingControl}
          {...dialogFields}
          onCommand={command}
        />
      ) : null}
      {status !== "streaming" ? (
        <PreviewStreamStatusOverlay
          status={status}
          error={error}
          hostSetup={hostSetup}
          gone={gone}
          compact={compact}
          background={background}
          onRetry={onRetry}
        />
      ) : null}
    </View>
  );
}

function PreviewStreamDialogOverlay({
  dialog,
  canRespond,
  promptText,
  password,
  onPromptTextChange,
  onPasswordChange,
  onCommand,
}: {
  readonly dialog: NonNullable<PreviewStreamControl["dialog"]>;
  readonly canRespond: boolean;
  readonly promptText: string;
  readonly password: string;
  readonly onPromptTextChange: (value: string) => void;
  readonly onPasswordChange: (value: string) => void;
  readonly onCommand: (input: PreviewStreamInput) => void;
}) {
  const gt = useGT();
  return (
    <View className="absolute inset-x-3 top-16 gap-3 rounded-xl border border-secondary-border bg-secondary p-4">
      <AppText className="text-sm text-secondary-foreground">{dialog.message}</AppText>
      {canRespond ? (
        <>
          {dialog.type === "prompt" ? (
            <TextInput
              accessibilityLabel={gt`Dialog response`}
              className="rounded-lg border border-input-border bg-input px-3 py-2 text-foreground"
              placeholderTextColorClassName="accent-placeholder"
              selectionColorClassName="accent-focus/32"
              value={promptText}
              onChangeText={onPromptTextChange}
            />
          ) : null}
          {dialog.type === "auth" ? (
            <>
              <TextInput
                accessibilityLabel={gt`Username`}
                autoCapitalize="none"
                autoCorrect={false}
                className="min-h-[48px] rounded-lg border border-input-border bg-input px-3 py-2 text-foreground android:min-h-[50px]"
                placeholder={gt`Username`}
                placeholderTextColorClassName="accent-placeholder"
                selectionColorClassName="accent-focus/32"
                value={promptText}
                onChangeText={onPromptTextChange}
              />
              <TextInput
                accessibilityLabel={gt`Password`}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                className="min-h-[48px] rounded-lg border border-input-border bg-input px-3 py-2 text-foreground android:min-h-[50px]"
                placeholder={gt`Password`}
                placeholderTextColorClassName="accent-placeholder"
                selectionColorClassName="accent-focus/32"
                value={password}
                onChangeText={onPasswordChange}
              />
            </>
          ) : null}
          <View className="flex-row justify-end gap-3">
            <Button
              label={gt({ context: "rejects a page dialog" })`Dismiss`}
              tone="text"
              onPress={() =>
                onCommand({
                  type: "dialog",
                  accept: false,
                  dialogId: dialog.dialogId,
                  authChallengeId: dialog.authChallengeId,
                })
              }
            />
            <Button
              label={gt({ context: "accepts a page dialog" })`Accept`}
              tone="secondary"
              onPress={() => onCommand(acceptDialogInput(dialog, promptText, password))}
            />
          </View>
        </>
      ) : (
        <AppText className="text-xs text-foreground-muted">{gt`Take control to respond.`}</AppText>
      )}
    </View>
  );
}

function PreviewStreamStatusOverlay({
  status,
  error,
  hostSetup,
  gone,
  compact,
  background,
  onRetry,
}: {
  readonly status: "connecting" | "error";
  readonly error: string | null;
  readonly hostSetup: PreviewStreamHostSetup | null;
  readonly gone: boolean;
  readonly compact: boolean | undefined;
  readonly background: string;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  return (
    <View
      className="absolute inset-0 items-center justify-center gap-4 px-6"
      style={{ backgroundColor: background }}
    >
      {status === "connecting" ? <AppActivityIndicator colorClassName="accent-icon" /> : null}
      {compact ? null : (
        <>
          <AppText
            accessibilityLiveRegion="polite"
            className="text-center text-sm text-foreground-muted"
          >
            {status === "error" ? error : gt`Connecting to browser...`}
          </AppText>
          {status === "error" && (
            <>
              {hostSetup && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Copy ${{ command: hostSetup.command }}`}
                  className="w-full flex-row items-center gap-2 rounded-xl border border-secondary-border bg-secondary px-4 py-3"
                  onPress={() => {
                    void Clipboard.setStringAsync(hostSetup.command).catch(() => undefined);
                  }}
                >
                  <AppText
                    selectable
                    className="flex-1 font-mono text-sm text-secondary-foreground"
                  >
                    {hostSetup.command}
                  </AppText>
                  <AppText className="text-xs text-foreground-muted">
                    {gt({ context: "verb" })`Copy`}
                  </AppText>
                </Pressable>
              )}
              {!gone && (
                <View className="items-center">
                  <Button
                    label={hostSetup ? gt`Try again` : gt`Reconnect`}
                    tone="secondary"
                    onPress={onRetry}
                  />
                </View>
              )}
            </>
          )}
        </>
      )}
    </View>
  );
}

function PreviewFileChooserOverlay({
  chooser,
  onAnswer,
  busy,
}: {
  readonly chooser: PreviewStreamFileChooser;
  readonly busy: boolean;
  readonly onAnswer: (chooser: PreviewStreamFileChooser, pick: boolean) => void;
}) {
  const gt = useGT();
  return (
    <View className="absolute inset-x-3 top-16 gap-3 rounded-xl border border-secondary-border bg-secondary p-4">
      <AppText className="text-sm text-secondary-foreground">
        {chooser.multiple ? gt`The page asks for files.` : gt`The page asks for a file.`}
      </AppText>
      <View className="flex-row justify-end gap-3">
        <Button
          label={gt`Cancel`}
          tone="text"
          disabled={busy}
          onPress={() => onAnswer(chooser, false)}
        />
        <Button
          label={chooser.multiple ? gt`Choose files` : gt`Choose file`}
          tone="secondary"
          disabled={busy}
          onPress={() => onAnswer(chooser, true)}
        />
      </View>
    </View>
  );
}

function PreviewStreamControlRow({
  control,
  onCommand,
}: {
  readonly control: PreviewStreamControl | null;
  readonly onCommand: (input: PreviewStreamInput) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const controller = control?.controller;
  const takingControl = controller === "taking-control";
  return (
    <View className="flex-row items-center justify-between gap-2 border-b border-secondary-border px-3 py-2">
      <AppText className="text-xs text-foreground-muted">
        {previewStreamControlLabel(control, messages)}
      </AppText>
      {control?.canOperate ? (
        <Button
          label={takingControl ? gt`Cancel` : gt`Take control`}
          tone="secondary"
          disabled={controller === "another-viewer"}
          onPress={() =>
            onCommand({
              type: takingControl ? "releaseControl" : "takeControl",
            })
          }
        />
      ) : null}
    </View>
  );
}
