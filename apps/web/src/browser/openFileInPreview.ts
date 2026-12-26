import type { AssetCreateUrlResult, AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewOpenInput, PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import {
  type AtomCommandResult,
  mapAtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { resolveAssetUrl } from "~/assets/assetUrls";
import { isPreviewAvailableFor } from "~/browser/previewRuntime";
import {
  applyPreviewServerSnapshot,
  capturePreviewOpenFocus,
  hiddenPreviewTabIds,
  readThreadPreviewState,
  rememberPreviewUrl,
  updatePreviewServerSnapshot,
} from "~/previewStateStore";
import {
  revealPanelOnPage,
  rightPanelHostRef,
  selectActiveRightPanelSurface,
  startPanelOpen,
  useRightPanelStore,
} from "~/rightPanelStore";
import { resolveBrowserDefaults } from "./browserDefaults";
import { getMessages, msg } from "gt-react";
import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import type { PreparedHostedPreview } from "@t3tools/client-runtime/preview-hosting";
import { fileAssetResourceForAccess } from "@t3tools/client-runtime/state/assets";
import { prepareHostedPreview } from "~/components/preview/previewHostingRecovery";
import {
  preparedPreviewOpenProfileId,
  preparedPreviewOpenTarget,
} from "./preparedPreviewOpenTarget";
import { rememberHandoffBrowser } from "~/handoffs/handoffsStore";
import { type PreviewTabReuse, reuseOpenPreviewTab } from "./lastcodePreviewTabReuse";

export const isBrowserPreviewFile = (path: string): boolean => /\.(?:html?|pdf)$/i.test(path);

export class BrowserPreviewUnavailableError extends Schema.TaggedError<BrowserPreviewUnavailableError>()(
  "BrowserPreviewUnavailableError",
  { message: Schema.String },
) {}

export class BrowserSettingsReadError extends Schema.TaggedError<BrowserSettingsReadError>()(
  "BrowserSettingsReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Saved browser settings could not be loaded.")];
  }
}

export const isBrowserSettingsReadError = Schema.is(BrowserSettingsReadError);

export type OpenPreviewMutation<E = unknown> = (input: {
  readonly environmentId: EnvironmentId;
  readonly input: PreviewOpenInput;
}) => Promise<AtomCommandResult<PreviewSessionSnapshot, E>>;

interface OpenUrlInPreviewInput<E> {
  readonly threadRef: ScopedThreadRef;
  readonly url: string;
  readonly openPreview: OpenPreviewMutation<E>;
  readonly onOpened?: (tabId: string) => void;
  /** Preserve the source tab's profile when opening a link from a page. */
  readonly profileId?: PreviewOpenInput["profileId"];
  readonly sourceTabId?: string;
  readonly background?: boolean;
  readonly reuse?: PreviewTabReuse;
  /** From startPanelOpen when preparing the destination started before this call. */
  readonly openPanel?: ReturnType<typeof startPanelOpen> | undefined;
}

export async function openUrlInPreview<E>(
  input: OpenUrlInPreviewInput<E>,
  capturedFocus?: NonNullable<PreviewOpenInput["focus"]>,
): Promise<AtomCommandResult<void, E | BrowserSettingsReadError>> {
  const threadRef = rightPanelHostRef(input.threadRef);
  const openPanel = input.openPanel ?? startPanelOpen();
  const focus = capturedFocus ?? capturePreviewOpenFocus(threadRef, input.background);
  const prepared = await prepareHostedPreview(threadRef, input.url);
  return openPreparedUrlInPreview({ ...input, threadRef, openPanel }, prepared, focus);
}

/** Open an already recovered destination while retaining the authored URL. */
export async function openPreparedUrlInPreview<E>(
  input: OpenUrlInPreviewInput<E>,
  prepared: PreparedHostedPreview,
  capturedFocus?: NonNullable<PreviewOpenInput["focus"]>,
): Promise<AtomCommandResult<void, E | BrowserSettingsReadError>> {
  // Capture the panel host before an await can unmount the side chat.
  const threadRef = rightPanelHostRef(input.threadRef);
  const openPanel = input.openPanel ?? startPanelOpen();
  const focus = capturedFocus ?? capturePreviewOpenFocus(threadRef, input.background);
  const panelRevision = focus.userActionRevision;
  const handledOpenTabIds = readThreadPreviewState(threadRef).handledOpenTabIds;
  const defaults = await resolveBrowserDefaults().catch(
    (cause: unknown) => new BrowserSettingsReadError({ cause }),
  );
  if (isBrowserSettingsReadError(defaults)) {
    return AsyncResult.failure(Cause.fail(defaults));
  }
  const profileId = preparedPreviewOpenProfileId(prepared, defaults.profileId, input.profileId);
  const target = preparedPreviewOpenTarget(threadRef.environmentId, prepared, input.url, profileId);
  let reused = false;
  openPanel(() => {
    const reusedTabId = reuseOpenPreviewTab({
      threadRef,
      authoredUrl: input.url,
      target,
      profileId,
      sourceTabId: input.sourceTabId,
      background: input.background,
      restarted: prepared.restarted,
      reuse: input.reuse,
      panelRevision,
    });
    if (reusedTabId !== null) {
      input.onOpened?.(reusedTabId);
      reused = true;
    }
  });
  if (reused) return AsyncResult.success(undefined);
  const result = await input.openPreview({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      ...target,
      viewport: defaults.viewport,
      profileId,
      ...(target.runtime === undefined
        ? {}
        : { zoomFactor: defaults.zoomFactor, colorScheme: defaults.appearance }),
      // Carry background intent through independently delivered/replayed events.
      ...(input.background ? { background: true } : {}),
      focus,
    },
  });
  return mapAtomCommandResult(result, (snapshot) => {
    rememberPreviewUrl(threadRef, input.url);
    const creationFocusHandled =
      !handledOpenTabIds.has(snapshot.tabId) &&
      readThreadPreviewState(threadRef).handledOpenTabIds.has(snapshot.tabId);
    const panel = useRightPanelStore.getState();
    const panelChoiceChanged = panel.getUserActionRevision(threadRef) !== panelRevision;
    if (input.background || creationFocusHandled || panelChoiceChanged) {
      // A reply is metadata once creation focus was consumed or superseded.
      // Consume pending focus too, so a later event cannot undo that choice.
      updatePreviewServerSnapshot(threadRef, snapshot, { consumeOpenFocus: true });
    } else {
      const existing = readThreadPreviewState(threadRef).sessions[snapshot.tabId];
      applyPreviewServerSnapshot(
        threadRef,
        existing && existing.updatedAt > snapshot.updatedAt ? existing : snapshot,
      );
      const state = readThreadPreviewState(threadRef);
      // The request already recorded the user's selection intent.
      panel.reconcileBrowserSurfaces(
        threadRef,
        Object.keys(state.sessions),
        hiddenPreviewTabIds(state.sessions, state.closingTabIds),
        undefined,
        snapshot.tabId,
      );
    }
    const panelState = useRightPanelStore.getState();
    const activeSurface = selectActiveRightPanelSurface(panelState.byThreadKey, threadRef);
    if (
      !input.background &&
      panelState.getUserActionRevision(threadRef) === panelRevision &&
      activeSurface?.id === `browser:${snapshot.tabId}`
    ) {
      openPanel(() => revealPanelOnPage(threadRef));
    }
    input.onOpened?.(snapshot.tabId);
  });
}

export async function openFileInPreview<AssetError, PreviewError>(input: {
  readonly threadRef: ScopedThreadRef;
  readonly filePath: string;
  readonly workspaceRoot: string | undefined;
  readonly canReadFiles: boolean;
  readonly httpBaseUrl: string;
  readonly createAssetUrl: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly resource: AssetResource };
  }) => Promise<AtomCommandResult<AssetCreateUrlResult, AssetError>>;
  readonly openPreview: OpenPreviewMutation<PreviewError>;
}): Promise<
  AtomCommandResult<
    void,
    AssetError | PreviewError | BrowserPreviewUnavailableError | BrowserSettingsReadError
  >
> {
  if (!isPreviewAvailableFor(input.threadRef.environmentId)) {
    return AsyncResult.failure(
      Cause.fail(
        new BrowserPreviewUnavailableError({
          message: (await getMessages())(
            msg("The integrated browser is unavailable in this runtime."),
          ),
        }),
      ),
    );
  }
  const hostRef = rightPanelHostRef(input.threadRef);
  const openPanel = startPanelOpen();
  const focus = capturePreviewOpenFocus(hostRef);
  const insideWorkspace =
    mediaFileReference(input.filePath, input.workspaceRoot).relativePath !== undefined;
  const assetResult = await input.createAssetUrl({
    environmentId: input.threadRef.environmentId,
    input: {
      resource: fileAssetResourceForAccess(
        {
          _tag: insideWorkspace ? "workspace-file" : "media-file",
          threadId: input.threadRef.threadId,
          path: input.filePath,
        },
        input.canReadFiles,
      ),
    },
  });
  if (assetResult._tag === "Failure") {
    return AsyncResult.failure(assetResult.cause);
  }
  const assetUrl = resolveAssetUrl(input.httpBaseUrl, assetResult.value.relativeUrl);
  if (assetUrl === null) {
    return AsyncResult.failure(
      Cause.die(new Error("The environment returned an invalid asset URL.")),
    );
  }
  const result = await openUrlInPreview(
    {
      threadRef: hostRef,
      url: assetUrl,
      openPreview: input.openPreview,
      openPanel,
      onOpened: (tabId) => {
        rememberHandoffBrowser(
          input.threadRef,
          tabId,
          { kind: "file", path: input.filePath },
          assetUrl,
        );
      },
    },
    focus,
  );
  return result;
}
