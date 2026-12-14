import { THEME_GUIDE } from "@t3tools/shared/themeCss";

export const CLIENT_THEME_GUIDE = [
  "`current` is the palette shown by the web or desktop client that started this turn (`t3-code` is stock), or null when the tool can't tie the turn to a single open window. `previewing` says whether a preview is on there. `environmentDefault` is the server's own setting, separate from what that person sees.",
  'To try a style, call `t3_theme_set` with only `previewCss`. It layers CSS over `current` in that client while it shows this thread, and leaves every saved theme as it is. `previewCss: ""` removes it. If the preview is unavailable, tell the user so. `themeId`, `theme` and `appearance` make lasting environment changes: use them when the user asks to switch, save or publish a theme.',
  THEME_GUIDE,
].join("\n\n");
