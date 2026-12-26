import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_LAYOUT_GUIDE,
  sidebarRowLayoutProblem,
} from "@t3tools/shared/sidebarRowLayout";
import { MOBILE_THEME_IDS } from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import * as EnvironmentTheme from "../../../environmentTheme.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { ClientThemePreview } from "./ClientThemePreview.ts";
import { CLIENT_THEME_GUIDE } from "./clientThemeGuide.ts";
import { themeSetInputProblem } from "./themeSetInput.ts";
import { ThemeToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ThemeToolkit, {
  t3_theme_read: McpToolAccess.reads(({ themeId }) =>
    Effect.gen(function* () {
      const themes = yield* EnvironmentTheme.EnvironmentThemeService;
      const previews = yield* ClientThemePreview;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const {
        current: environmentDefault,
        sidebarRowLayout,
        themesDir,
        themes: published,
        theme,
      } = yield* themes.read(themeId).pipe(
        Effect.catchTags({
          EnvironmentThemeRefusedError: (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          ServerSettingsError: () => Effect.fail(unavailable()),
        }),
      );
      return {
        ...(yield* previews.read(scope)),
        environmentDefault,
        sidebarRowLayout:
          Object.keys(sidebarRowLayout).length > 0
            ? sidebarRowLayout
            : DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
        builtIn: MOBILE_THEME_IDS,
        published: published.map(({ id, name, css, background }) => ({
          id,
          name,
          hasCss: Boolean(css),
          hasBackground: background !== undefined,
        })),
        ...(theme === undefined ? {} : { theme: Struct.omit(theme, ["id", "background"]) }),
        themesDir,
        guide: `${CLIENT_THEME_GUIDE}\n\n${SIDEBAR_ROW_LAYOUT_GUIDE}`,
      };
    }),
  ),
  t3_theme_set: McpToolAccess.writesEnvironment(
    ({ themeId, theme, appearance, previewCss, sidebarRowLayout }, check) =>
      Effect.gen(function* () {
        const problem = themeSetInputProblem({
          themeId,
          theme,
          appearance,
          previewCss,
          sidebarRowLayout,
        });
        if (problem !== undefined) {
          return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: problem });
        }
        const layoutProblem =
          sidebarRowLayout === undefined ? null : sidebarRowLayoutProblem(sidebarRowLayout);
        if (layoutProblem !== null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `\`sidebarRowLayout\` was not set: ${layoutProblem}`,
          });
        }
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        const set = Effect.gen(function* () {
          if (previewCss !== undefined) {
            const previews = yield* ClientThemePreview;
            const css = previewCss.trim() === "" ? null : previewCss;
            yield* previews.set(scope, css, check);
            return { published: false, previewing: css !== null };
          }
          const input =
            themeId !== undefined
              ? { themeId, theme, appearance, sidebarRowLayout }
              : { appearance, sidebarRowLayout };
          // The turn may have ended, or the thread's modes changed, while this waited for the lock.
          yield* check;
          yield* themes.apply(input).pipe(
            Effect.catchTags({
              EnvironmentThemeRefusedError: (error) =>
                Effect.fail(
                  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
                ),
              EnvironmentThemeNotSelectedError: () => Effect.fail(unavailable()),
            }),
          );
          return {
            ...(themeId === undefined ? {} : { themeId }),
            ...(appearance === undefined ? {} : { appearance }),
            published: theme !== undefined,
          };
        });
        return yield* scope.thread === undefined
          ? set
          : executor.withLock(scope.thread.threadId, set);
      }),
  ),
});
