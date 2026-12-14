import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { CLIENT_THEME_PREVIEW_METHOD, type ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useServerConfigs } from "../state/entities";
import { createThemeCssOverlay } from "../themeCss";
import { getThemeDefinition, resolveThemeHalf } from "../themePalette";
import { useTheme } from "./useTheme";

const idle = Atom.make(AsyncResult.initial<{ css: string | null }>());
const previews = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:client-theme-preview",
  tag: CLIENT_THEME_PREVIEW_METHOD,
  idleTtlMs: 0,
});

export function useClientThemePreview({ environmentId, threadId }: ScopedThreadRef): void {
  const config = useServerConfigs().get(environmentId);
  const view = useOwnerWindow();
  const { theme, themeHalves, resolvedTheme } = useTheme();
  const current =
    getThemeDefinition(resolveThemeHalf(theme, themeHalves, resolvedTheme))?.id ?? "t3-code";
  const preview = useAtomValue(
    view === window && config?.environment.capabilities.clientThemePreview === true
      ? previews({ environmentId, input: { threadId, current } })
      : idle,
  );
  const css = AsyncResult.isSuccess(preview) ? preview.value.css : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sync the document's temporary CSS sheet with the active preview stream.
  useEffect(() => {
    if (css === null) return;
    const overlay = createThemeCssOverlay(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, overlay];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        (sheet) => sheet !== overlay,
      );
    };
  }, [css]);
}
