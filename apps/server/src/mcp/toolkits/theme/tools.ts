import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { EnvironmentThemeFile, EnvironmentThemeId } from "@t3tools/contracts/server";
import { DefaultThemePreference } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as EnvironmentTheme from "../../../environmentTheme.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ClientThemeId, ClientThemePreviewCss } from "@t3tools/contracts/clientThemePreview";
import * as ClientThemes from "./ClientThemePreview.ts";

const Appearance = Schema.Literals(["light", "dark", "system"]);
const SidebarRowLayout = Schema.Record(Schema.String, Schema.Array(Schema.String));

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    EnvironmentTheme.EnvironmentThemeService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    ClientThemes.ClientThemePreview,
  ],
};

const ThemeReadTool = Tool.make("t3_theme_read", {
  ...shared,
  description:
    "Read the theme in the client that started this turn, the environment's themes, the sidebar row layout, and their guides. Call before `t3_theme_set`.",
  parameters: Schema.Struct({
    themeId: Schema.optionalKey(
      EnvironmentThemeId.annotate({ description: "Also return this published theme's file." }),
    ),
  }),
  success: Schema.Struct({
    current: Schema.NullOr(ClientThemeId),
    environmentDefault: DefaultThemePreference,
    previewing: Schema.Boolean,
    sidebarRowLayout: SidebarRowLayout,
    builtIn: Schema.Array(Schema.String),
    published: Schema.Array(
      Schema.Struct({
        id: EnvironmentThemeId,
        name: Schema.String,
        hasCss: Schema.Boolean,
        hasBackground: Schema.Boolean,
      }),
    ),
    theme: Schema.optionalKey(EnvironmentThemeFile),
    themesDir: Schema.String,
    guide: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThemeSetTool = Tool.make("t3_theme_set", {
  ...shared,
  description:
    "Restyle T3 Code itself when asked. Pass `previewCss` alone to try a style over the client's theme or an empty string to undo. `themeId` (optionally with `theme`) or `appearance` changes the environment default. Use `sidebarRowLayout` to arrange sidebar thread rows and mobile list rows. Full access, default interaction.",
  parameters: Schema.Struct({
    themeId: Schema.optionalKey(EnvironmentThemeId),
    theme: Schema.optionalKey(EnvironmentThemeFile),
    appearance: Schema.optionalKey(Appearance),
    previewCss: Schema.optionalKey(ClientThemePreviewCss),
    sidebarRowLayout: Schema.optionalKey(SidebarRowLayout),
  }),
  success: Schema.Struct({
    themeId: Schema.optionalKey(EnvironmentThemeId),
    appearance: Schema.optionalKey(Appearance),
    published: Schema.Boolean,
    previewing: Schema.optionalKey(Schema.Boolean),
  }),
}).annotate(Tool.Destructive, true);

export const ThemeToolkit = Toolkit.make(ThemeReadTool, ThemeSetTool);
