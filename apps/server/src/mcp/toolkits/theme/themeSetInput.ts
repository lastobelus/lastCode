export function themeSetInputProblem({
  themeId,
  theme,
  appearance,
  previewCss,
  sidebarRowLayout,
}: {
  readonly themeId?: unknown;
  readonly theme?: unknown;
  readonly appearance?: unknown;
  readonly previewCss?: unknown;
  readonly sidebarRowLayout?: unknown;
}): string | undefined {
  if (previewCss !== undefined) {
    if (
      themeId !== undefined ||
      theme !== undefined ||
      appearance !== undefined ||
      sidebarRowLayout !== undefined
    ) {
      return "Use previewCss by itself, without changing the environment theme, appearance, or sidebar row layout.";
    }
  } else if (
    themeId === undefined &&
    (theme !== undefined || (appearance === undefined && sidebarRowLayout === undefined))
  ) {
    return "Give `previewCss`, `themeId`, `appearance`, or `sidebarRowLayout`. `theme` needs a `themeId`.";
  }
}
