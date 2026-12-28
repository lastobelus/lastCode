import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";
import { mountClientThemePreview } from "../rpc/clientThemePreview";

export function useClientThemePreview({ environmentId, threadId }: ScopedThreadRef): void {
  const view = useOwnerWindow();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hold a preview stream and its document stylesheet until this thread view unmounts.
  useEffect(
    () => mountClientThemePreview({ environmentId, threadId }, view),
    [environmentId, threadId, view],
  );
}
