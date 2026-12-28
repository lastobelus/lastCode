import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { presentThreadRecovery } from "@t3tools/client-runtime/state/thread-recovery";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CircleCheckIcon, TriangleAlertIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function useThreadRecoveryBanner({
  thread,
  environmentId,
  onOpenThread,
}: {
  thread: EnvironmentThreadShell | null;
  environmentId: EnvironmentId;
  onOpenThread: (threadId: ThreadId) => void;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const messages = useMessages();
  const recover = useAtomCommand(threadEnvironment.recoverThread, { reportFailure: false });
  const repair = useAtomCommand(threadEnvironment.repairThread, { reportFailure: false });
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [error, setError] = useState<{ key: string; message: string | null } | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const recovery = thread?.recovery;
  const repairThread = useThreadShell(
    recovery?.repairThreadId ? { environmentId, threadId: recovery.repairThreadId } : null,
  );
  const key = `${environmentId}:${thread?.id}:${recovery?.runId}:${recovery?.attemptId}`;
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the lifetime of the pending repair request so its completion cannot navigate after unmount
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const currentKey = useRef(key);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the pending repair request tied to the committed recovery identity before its completion can navigate
  useLayoutEffect(() => {
    currentKey.current = key;
  }, [key]);
  const presentation = presentThreadRecovery(
    recovery,
    repairThread !== null && repairThread.deletedAt === null,
    messages,
  );
  if (
    !thread ||
    !recovery ||
    !presentation ||
    (recovery.status === "recovered" && dismissedKey === key)
  )
    return null;
  const pending = pendingKey === key;
  const runAction = async () => {
    if (pending || presentation.busy) return;
    setPendingKey(key);
    setError(null);
    const input = { threadId: thread.id, runId: recovery.runId, attemptId: recovery.attemptId };
    await (async () => {
      if (presentation.action === "launch-repair" || presentation.action === "view-repair") {
        const result = await repair({ environmentId, input });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        if (mounted.current && currentKey.current === key) onOpenThread(result.value.threadId);
      } else {
        const result = await recover({ environmentId, input });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }
    })()
      .catch((cause: unknown) => {
        setError({
          key,
          message: cause instanceof Error ? cause.message : null,
        });
      })
      .finally(() => {
        setPendingKey((value) => (value === key ? null : value));
      });
  };
  return {
    id: `thread-recovery:${key}`,
    group: "environment",
    variant: presentation.variant,
    role: "status",
    icon: recovery.status === "recovered" ? <CircleCheckIcon /> : <TriangleAlertIcon />,
    title: presentation.title,
    description: presentation.description,
    ...(error?.key === key
      ? {
          children: (
            <p role="alert" className="px-2 text-error">
              {error.message ?? gt`Could not recover this run.`}
            </p>
          ),
        }
      : {}),
    ...(recovery.status === "recovered"
      ? { onDismiss: () => setDismissedKey(key), dismissLabel: gt`Dismiss recovery notice` }
      : {}),
    actions:
      presentation.label !== null ? (
        <Button
          size="xs"
          variant="ghost"
          aria-disabled={pending || presentation.busy}
          aria-busy={pending || presentation.busy}
          title={presentation.description}
          onClick={() => void runAction()}
        >
          {pending
            ? presentation.action === "launch-repair" || presentation.action === "view-repair"
              ? gt`Opening…`
              : recovery.status === "suspect"
                ? gt`Checking…`
                : gt`Recovering…`
            : presentation.label}
        </Button>
      ) : undefined,
  };
}
