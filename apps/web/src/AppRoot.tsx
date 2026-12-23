import { openBrowserThreadLink } from "./browser/useOpenBrowserThreadLink";
import { RouterProvider } from "@tanstack/react-router";
import { isElectron } from "./env";
import { startDesktopUpdateLaunchNotice } from "./components/sidebar/updateEverythingRun";
import { useMessages } from "gt-react";
import { useEffect } from "react";

import { startBackgroundThreadAnnouncements } from "./components/BackgroundThreadAnnouncer";
import { startHostFreezeToasts } from "./components/HostFreezeToastCoordinator";
import { startLegacyThreadMigrationToast } from "./components/LegacyThreadMigrationToast";
import { startPermissionUpdateNotices } from "./components/PermissionUpdateNotice";
import { startGuideRunNotifications } from "./components/pullRequest/guide/PullRequestGuideRunCoordinator";
import { installChatRouteCommands } from "./shortcuts/chatRouteCommands";
import { installCommandPaletteCommands } from "./shortcuts/commandPaletteCommands";
import { useStableCallback } from "./hooks/useStableCallback";
import { appAtomRegistry } from "./rpc/atomRegistry";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { trackBrowserThreadLinkInput } from "./browser/browserThreadLinkIntent";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import type { AppRouter } from "./router";

function AppNotifications({ router }: { readonly router: AppRouter }) {
  const m = useStableCallback(useMessages());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep notification history and shortcut registrations across language changes.
  useEffect(() => {
    const stop = [
      installChatRouteCommands(router, m),
      installCommandPaletteCommands(router, { messages: m }),
      startBackgroundThreadAnnouncements(appAtomRegistry, router, m),
      startHostFreezeToasts(m),
      startLegacyThreadMigrationToast(m),
      startPermissionUpdateNotices(router, m),
      startGuideRunNotifications(appAtomRegistry, router, m),
    ];
    if (isElectron) stop.push(startDesktopUpdateLaunchNotice(m));
    return () => {
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [router, m]);
  return null;
}

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({ router }: { readonly router: AppRouter }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track input before streamed Browser clicks can return a pending thread link.
  useEffect(trackBrowserThreadLinkInput, []);
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <AppNotifications router={router} />
        <RouterProvider router={router} />
        <ElectronBrowserHost onThreadLink={(...args) => openBrowserThreadLink(router, ...args)} />
        <QuitHoldOverlay />
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}
