import { useRouter } from "@tanstack/react-router";
import type { AppRouter } from "~/router";
import { safeThreadRouteParams } from "~/threadRoutes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewThreadLinkIntent } from "@t3tools/contracts/preview";
import { browserThreadLinkTarget } from "@t3tools/shared/threadLinks";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import {
  handleBrowserThreadLinkIntent,
  type BrowserThreadLinkSource,
} from "./browserThreadLinkIntent";

export function openBrowserThreadLink(
  router: AppRouter,
  href: string,
  environmentId: EnvironmentId,
  intent?: PreviewThreadLinkIntent["intent"],
  source?: BrowserThreadLinkSource,
) {
  if (handleBrowserThreadLinkIntent(router, href, environmentId, intent, source)) return;
  const target = browserThreadLinkTarget(
    href,
    environmentId,
    appAtomRegistry.get(environmentThreadShells.threadRefsAtom),
  );
  const params = target && safeThreadRouteParams(router, target);
  if (params) void router.navigate({ to: "/$environmentId/$threadId", params });
}

export function useOpenBrowserThreadLink() {
  const router = useRouter();
  return (
    href: string,
    environmentId: EnvironmentId,
    intent?: PreviewThreadLinkIntent["intent"],
    source?: BrowserThreadLinkSource,
  ) => openBrowserThreadLink(router, href, environmentId, intent, source);
}
