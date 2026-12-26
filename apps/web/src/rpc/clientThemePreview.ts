import { getInitialServerConfig, request, subscribe } from "@t3tools/client-runtime/rpc";
import { createEnvironmentSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  CLIENT_THEME_PREVIEW_METHOD,
  CLIENT_THEME_PREVIEW_RESPONSE_METHOD,
  type ClientThemePreviewOperation,
  type ClientThemeSnapshot,
} from "@t3tools/contracts/clientThemePreview";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { getThemeSnapshot } from "../hooks/useTheme";
import { randomUUID } from "../lib/utils";
import { openThemeCssPreview } from "../themeCss";
import { getThemeDefinition, resolveThemeHalf } from "../themePalette";
import { appAtomRegistry } from "./atomRegistry";

const viewIds = new WeakMap<Window, string>();

function themePreviewViewId(view: Window): string {
  const existing = viewIds.get(view);
  if (existing !== undefined) return existing;
  const id = randomUUID();
  viewIds.set(view, id);
  return id;
}

type PreviewSession = (operation: ClientThemePreviewOperation) => ClientThemeSnapshot | null;
type PreviewInput = { threadId: ThreadId; viewId: string };
const sessions = new Map<string, PreviewSession>();
const sessionKey = (environmentId: string, input: PreviewInput) =>
  JSON.stringify([environmentId, input.threadId, input.viewId]);

const previewRequests = createEnvironmentSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:client-theme-preview",
  idleTtlMs: 0,
  subscribe: (input: PreviewInput, environmentId) =>
    Stream.unwrap(
      getInitialServerConfig().pipe(
        Effect.map((config) =>
          config.environment.capabilities.clientThemePreview !== true
            ? Stream.never
            : subscribe(CLIENT_THEME_PREVIEW_METHOD, input).pipe(
                Stream.mapEffect(({ requestId, operation }) =>
                  Effect.suspend(() => {
                    const snapshot =
                      sessions.get(sessionKey(environmentId, input))?.(operation) ?? null;
                    return request(CLIENT_THEME_PREVIEW_RESPONSE_METHOD, { requestId, snapshot });
                  }),
                ),
              ),
        ),
      ),
    ),
});

export function mountClientThemePreview(
  { environmentId, threadId }: ScopedThreadRef,
  view: Window,
) {
  const input = { threadId, viewId: themePreviewViewId(view) };
  const key = sessionKey(environmentId, input);
  const preview = openThemeCssPreview(view.document);
  const apply: PreviewSession = (operation) => {
    if (operation._tag === "set") {
      try {
        preview.set(operation.css);
      } catch {
        return null;
      }
    }
    const { theme, themeHalves, resolvedTheme } = getThemeSnapshot();
    const current =
      getThemeDefinition(resolveThemeHalf(theme, themeHalves, resolvedTheme))?.id ?? "t3-code";
    return { current, previewing: preview.isActive() };
  };

  sessions.set(key, apply);
  const unmount = appAtomRegistry.mount(previewRequests({ environmentId, input }));
  return () => {
    if (sessions.get(key) === apply) sessions.delete(key);
    unmount();
    preview.dispose();
  };
}
