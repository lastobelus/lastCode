import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ThreadId } from "./baseSchemas.ts";
import { THEME_CSS_MAX_LENGTH } from "./server.ts";

export const ClientThemeId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export const ClientThemePreviewCss = Schema.String.check(Schema.isMaxLength(THEME_CSS_MAX_LENGTH));
export const ClientThemePreview = Schema.NullOr(ClientThemePreviewCss);
export type ClientThemePreview = typeof ClientThemePreview.Type;

export const CLIENT_THEME_PREVIEW_METHOD = "clientTheme.preview";

export const ClientThemePreviewRpc = Rpc.make(CLIENT_THEME_PREVIEW_METHOD, {
  payload: { threadId: ThreadId, current: ClientThemeId },
  success: Schema.Struct({ css: ClientThemePreview }),
  error: EnvironmentAuthorizationError,
  stream: true,
});
