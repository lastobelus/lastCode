import { useAtomValue } from "@effect/atom-react";
import { CommandId, type ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { setThreadTag } from "./state";

export function useThreadTagMutation(threadRef: ScopedThreadRef, onFailure?: () => void) {
  const gt = useGT();
  const canEdit = useAtomValue(setThreadTag.permissionAtom(threadRef.environmentId));
  const update = useAtomCommand(setThreadTag, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const change = async (tag: string, tagged: boolean) => {
    if (saving || !canEdit) return;
    setSaving(true);
    setError(null);
    const fail = () => {
      setError(gt("Could not update this tag. Try again."));
      onFailure?.();
    };
    try {
      const result = await update({
        environmentId: threadRef.environmentId,
        input: {
          type: "thread.tag.set",
          commandId: CommandId.make(randomUUID()),
          threadId: threadRef.threadId,
          tag,
          tagged,
        },
      });
      if (AsyncResult.isFailure(result)) fail();
    } catch {
      fail();
    }
    setSaving(false);
  };

  return { canEdit, saving, error, change };
}
