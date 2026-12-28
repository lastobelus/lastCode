import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ThreadId } from "./baseSchemas.ts";
import { THEME_CSS_MAX_LENGTH } from "./server.ts";

export const ClientThemeId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export const ClientThemePreviewCss = Schema.String.check(Schema.isMaxLength(THEME_CSS_MAX_LENGTH));
export const ClientThemePreview = Schema.NullOr(ClientThemePreviewCss);
export type ClientThemePreview = typeof ClientThemePreview.Type;

export const ClientThemeSnapshot = Schema.Struct({
  current: ClientThemeId,
  previewing: Schema.Boolean,
});
export type ClientThemeSnapshot = typeof ClientThemeSnapshot.Type;

export const ClientThemePreviewOperation = Schema.TaggedUnion({
  read: {},
  set: { css: ClientThemePreview },
});
export type ClientThemePreviewOperation = typeof ClientThemePreviewOperation.Type;

export const ClientThemePreviewRequest = Schema.Struct({
  requestId: Schema.String,
  operation: ClientThemePreviewOperation,
});
export type ClientThemePreviewRequest = typeof ClientThemePreviewRequest.Type;

export const CLIENT_THEME_PREVIEW_METHOD = "clientTheme.preview";
export const CLIENT_THEME_PREVIEW_RESPONSE_METHOD = "clientTheme.respond";
const ClientThemeViewId = Schema.String.check(Schema.isUUID(4));

export const ClientThemePreviewRpc = Rpc.make(CLIENT_THEME_PREVIEW_METHOD, {
  payload: { threadId: ThreadId, viewId: ClientThemeViewId },
  success: ClientThemePreviewRequest,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const ClientThemePreviewResponse = Schema.Struct({
  requestId: Schema.String,
  snapshot: Schema.NullOr(ClientThemeSnapshot),
});
export type ClientThemePreviewResponse = typeof ClientThemePreviewResponse.Type;

export const ClientThemePreviewResponseRpc = Rpc.make(CLIENT_THEME_PREVIEW_RESPONSE_METHOD, {
  payload: ClientThemePreviewResponse,
  error: EnvironmentAuthorizationError,
});
