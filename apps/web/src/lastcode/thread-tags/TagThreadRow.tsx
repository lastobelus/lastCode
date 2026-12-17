import { useGT, useMessages } from "gt-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useQuietThreadShell } from "../../state/entities";
import { threadTagRelations } from "@t3tools/client-runtime/thread-tag-search";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLastCodeThreadStatus } from "../../components/sidebar/useLastCodeThreadStatus";
import { LastCodeThreadStatusLabel } from "../../components/sidebar/LastCodeThreadStatusLabel";
import { ReadyAskBadge } from "../openDocket/sidebar/ReadyAsksButton";

export function TagThreadRow({
  thread: fallback,
  projectTitle,
  parentTitles,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly projectTitle: string;
  readonly parentTitles: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const message = useMessages();
  const ref = scopeThreadRef(fallback.environmentId, fallback.id);
  const thread = useQuietThreadShell(ref) ?? fallback;
  const status = useLastCodeThreadStatus(thread);
  const context = [
    projectTitle,
    ...threadTagRelations(thread).map(({ label, ref }) => {
      const title = parentTitles.get(scopedThreadKey(ref));
      return title ? `${message(label)}: ${title}` : message(label);
    }),
  ].join(" · ");
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{thread.title}</span>
        {thread.archivedAt === null && thread.deletedAt === null ? (
          <ReadyAskBadge thread={ref} />
        ) : null}
        {status ? (
          <LastCodeThreadStatusLabel status={status} />
        ) : (
          <span className="text-xs text-muted-foreground">
            {thread.settledOverride === "settled" ? gt`Settled` : gt`Ready`}
          </span>
        )}
      </span>
      <span className="truncate text-xs text-muted-foreground">{context}</span>
    </span>
  );
}
