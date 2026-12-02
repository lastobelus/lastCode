import { openBrowserThreadLink } from "./browser/useOpenBrowserThreadLink";
import { RouterProvider } from "@tanstack/react-router";
import { useEffect } from "react";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { trackBrowserThreadLinkInput } from "./browser/browserThreadLinkIntent";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import type { AppRouter } from "./router";

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({ router }: { readonly router: AppRouter }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track input before streamed Browser clicks can return a pending thread link.
  useEffect(trackBrowserThreadLinkInput, []);
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <RouterProvider router={router} />
        <ElectronBrowserHost onThreadLink={(...args) => openBrowserThreadLink(router, ...args)} />
        <QuitHoldOverlay />
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}
