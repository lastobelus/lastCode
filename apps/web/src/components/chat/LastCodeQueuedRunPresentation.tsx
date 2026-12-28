import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  queueAgeLabel,
  queuedRunSendLabel,
  queuedDeliveryRequestedLabel,
  queueWaitLabel,
  type QueueSendAction,
} from "@t3tools/client-runtime/state/lastcode-queue-presentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QueueWaitReason } from "@t3tools/contracts/lastcodeQueueWait";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon } from "lucide-react";

import { tickTextContent } from "~/lib/tickTextContent";
import { Button } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function LastCodeQueuedRunStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly requestedAt: DateTime.Utc | null;
  readonly reason: QueueWaitReason | null;
  readonly steerScheduled: boolean;
}) {
  const messages = useMessages();
  if (!props.requestedAt || !props.reason) return null;
  const requestedAtMs = DateTime.toEpochMillis(props.requestedAt);
  return (
    <div className="flex flex-wrap justify-end gap-x-2 px-2 text-xs text-muted-foreground">
      <span
        className="tabular-nums"
        ref={tickTextContent(
          (nowMs) =>
            queueAgeLabel(requestedAtMs, toServerClock(props.environmentId, nowMs), messages),
          true,
        )}
      />
      <span aria-hidden>·</span>
      <span>{queueWaitLabel(props.reason, messages)}</span>
      {props.steerScheduled ? <span>{queuedDeliveryRequestedLabel(messages)}</span> : null}
    </div>
  );
}

export function LastCodeQueuedRunSendButton(props: {
  readonly action: QueueSendAction;
  readonly shortcut?: string | null | undefined;
  readonly shortcutKeyParts?: ReadonlyArray<string> | null | undefined;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const label = queuedRunSendLabel(props.action, messages);
  const tooltip =
    props.action === "move-command" ? gt`Move this command to the front of the queue` : label;
  return (
    <SharedTooltipTrigger
      render={
        <Button size="xs" variant="ghost-muted" disabled={props.disabled} onClick={props.onClick} />
      }
      label={
        props.shortcut ? gt`${{ action: tooltip }} (${{ shortcut: props.shortcut }})` : tooltip
      }
    >
      <ArrowUpIcon />
      {label}
      {props.shortcutKeyParts ? (
        <span aria-hidden className="inline-flex pointer-coarse:hidden">
          <KbdGroup>
            {props.shortcutKeyParts.map((part, index, parts) => (
              <Kbd key={index === parts.length - 1 ? "key" : part}>
                {part === "Enter" ? "\u21b5" : part}
              </Kbd>
            ))}
          </KbdGroup>
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}
