import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { useState } from "react";

/** Tokens advance from the previous committed value; render-phase state keeps an abandoned render from leaking a trailing token into the next one. */
export function useComposerInlineTokens(value: string) {
  const [confirmedTokens, setConfirmedTokens] = useState(() => ({
    value,
    tokens: collectComposerInlineTokens(value, { findMath: markdownMathRanges }),
  }));
  let tokens = confirmedTokens.tokens;
  if (confirmedTokens.value !== value) {
    tokens = collectComposerInlineTokens(value, {
      findMath: markdownMathRanges,
      preserveTrailingFrom: confirmedTokens.tokens,
    });
    setConfirmedTokens({ value, tokens });
  }
  return tokens;
}
