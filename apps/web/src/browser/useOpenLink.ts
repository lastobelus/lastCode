import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { recordVisitForThread } from "~/browserHistoryStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  canOpenLinksInApp,
  resolveBrowserLinkTargetPreference,
  resolveLinkTarget,
  type ResolveLinkTargetInput,
  isWebUrl,
} from "./browserLinkTarget";
import { isBrowserSettingsReadError, openPreparedUrlInPreview } from "./openFileInPreview";
import { useOpenInSystemBrowser, loopbackWebPort } from "./useOpenInSystemBrowser";
import { hostedPreviewNavigationUrl } from "@t3tools/client-runtime/preview-hosting";
import { isLoopbackHost } from "@t3tools/shared/preview";
import {
  mayBeHostedPreviewUrl,
  prepareHostedPreview,
} from "~/components/preview/previewHostingRecovery";
import { capturePreviewOpenFocus } from "~/previewStateStore";
import { rightPanelHostRef, startPanelOpen } from "~/rightPanelStore";
import { readEnvironmentSupportsServerBrowser } from "~/state/entities";
import { resolveReachableExternalServerUrl } from "./browserTargetResolver";
import { openPreparedExternalUrl } from "./openPreparedExternalUrl";

const NO_MODIFIER = { metaKey: false, ctrlKey: false } as const;

/** Rejects on settings read failure without opening a browser, or if the system-browser fallback fails. */
export function useOpenLink(threadRef: ScopedThreadRef | null | undefined): (
  url: string,
  options?: {
    readonly event?: ResolveLinkTargetInput["event"];
    readonly threadRef?: ScopedThreadRef | undefined;
  },
) => Promise<void> {
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef?.environmentId ?? null);
  return async (url, options = {}) => {
    const openPanel = startPanelOpen();
    const sourceThreadRef = options.threadRef ?? threadRef;
    const targetThreadRef =
      sourceThreadRef == null ? sourceThreadRef : rightPanelHostRef(sourceThreadRef);
    const event = options.event ?? NO_MODIFIER;
    const background = event.metaKey || event.ctrlKey || options.event?.button === 1;
    const potentialHostedLink =
      targetThreadRef != null && mayBeHostedPreviewUrl(targetThreadRef, url);
    const focus =
      targetThreadRef && potentialHostedLink
        ? capturePreviewOpenFocus(targetThreadRef, background)
        : undefined;
    const reachableExternalUrl = (destination: string) =>
      targetThreadRef && loopbackWebPort(destination) !== null
        ? resolveReachableExternalServerUrl(targetThreadRef.environmentId, destination)
        : destination;
    if (!window.desktopBridge) {
      await openPreparedExternalUrl(
        url,
        async () => {
          await resolveBrowserLinkTargetPreference();
          if (!targetThreadRef) return url;
          const prepared = await prepareHostedPreview(targetThreadRef, url);
          if (
            prepared.managed &&
            isWebUrl(url) &&
            canOpenLinksInApp(targetThreadRef) &&
            readEnvironmentSupportsServerBrowser(targetThreadRef.environmentId)
          ) {
            const result = await openPreparedUrlInPreview(
              {
                threadRef: targetThreadRef,
                url,
                openPreview,
                openPanel,
                background,
              },
              prepared,
              focus,
            );
            if (isAtomCommandInterrupted(result)) return null;
            if (result._tag === "Success") {
              recordVisitForThread(targetThreadRef, url);
              return null;
            }
            throw squashAtomCommandFailure(result);
          }
          return reachableExternalUrl(hostedPreviewNavigationUrl(prepared));
        },
        {
          allowWithoutPopup: potentialHostedLink && canOpenLinksInApp(targetThreadRef),
        },
      );
      return;
    }
    const preference = await resolveBrowserLinkTargetPreference();
    const prepared = targetThreadRef
      ? await prepareHostedPreview(targetThreadRef, url)
      : { url, managed: false, restored: false };
    const managedRemote =
      targetThreadRef != null &&
      prepared.managed &&
      isWebUrl(url) &&
      canOpenLinksInApp(targetThreadRef) &&
      readEnvironmentSupportsServerBrowser(targetThreadRef.environmentId) &&
      !isLoopbackHost(new URL(prepared.url).hostname);
    const target = resolveLinkTarget({
      url,
      event,
      preference,
      canOpenInApp: canOpenLinksInApp(targetThreadRef),
    });
    if ((managedRemote || target === "app") && targetThreadRef) {
      const result = await openPreparedUrlInPreview(
        {
          threadRef: targetThreadRef,
          url,
          openPreview,
          openPanel,
          background: managedRemote && background,
        },
        prepared,
        focus,
      );
      if (isAtomCommandInterrupted(result)) return;
      if (result._tag === "Success") {
        recordVisitForThread(targetThreadRef, url);
        return;
      }
      const failure = squashAtomCommandFailure(result);
      if (managedRemote || isBrowserSettingsReadError(failure)) throw failure;
      console.error(result.cause);
    }
    const externalUrl = hostedPreviewNavigationUrl(prepared);
    if (!prepared.managed && targetThreadRef?.environmentId === threadRef?.environmentId) {
      await openInSystemBrowser(externalUrl);
      return;
    }
    await openPreparedExternalUrl(externalUrl, async () =>
      prepared.managed ? externalUrl : reachableExternalUrl(externalUrl),
    );
  };
}
