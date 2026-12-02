import { threadKey } from "@t3tools/client-runtime/state/entities";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { environmentThreadShells } from "../../state/threads";
import { serverEnvironment } from "../../state/server";
import { tagMatches } from "./state";

const tagResultPages = Atom.family((key: string) => {
  const target = JSON.parse(key) as {
    environmentIds: EnvironmentId[];
    tag: string;
    archived: boolean;
  };
  return Atom.make((get) => {
    let loading = false;
    let failed = false;
    const hidingAnywhere = get(environmentThreadShells.anyEnvironmentHidingAtom);
    const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
    const loadedKeys = hidingAnywhere
      ? get(environmentThreadShells.threadRefsAtom).map(threadKey)
      : [];
    const environments = target.environmentIds.map((environmentId) => {
      const threads: OrchestrationV2ThreadShell[] = [];
      const reads: { snapshotSequence: number; threads: readonly OrchestrationV2ThreadShell[] }[] =
        [];
      const hiddenTags = get(serverEnvironment.hiddenThreadTagsAtom(environmentId));
      const uiVisibility =
        hidingAnywhere || hiddenTags !== null
          ? {
              environmentId,
              hiddenTags,
              hiddenThreadKeys: [...hidden],
              loadedThreadKeys: loadedKeys,
              hidingAnywhere,
            }
          : undefined;
      let cursor = 0;
      while (true) {
        const result = get(
          tagMatches({
            environmentId,
            input: {
              tag: target.tag,
              archived: target.archived,
              cursor,
              limit: 100,
              ...(uiVisibility === undefined ? {} : { uiVisibility }),
            },
          }),
        );
        const page = Option.getOrNull(AsyncResult.value(result));
        loading ||= result.waiting || AsyncResult.isInitial(result);
        failed ||= AsyncResult.isFailure(result);
        if (uiVisibility !== undefined && (!AsyncResult.isSuccess(result) || result.waiting))
          return { environmentId, threads: [], reads: [] };
        if (page) {
          const rows = page.threads.filter(
            (thread) => !hidden.has(threadKey({ environmentId, threadId: thread.id })),
          );
          threads.push(...rows);
          reads.push({ snapshotSequence: page.snapshotSequence, threads: rows });
        }
        if (page?.nextCursor == null) break;
        if (page.nextCursor <= cursor) {
          failed = true;
          break;
        }
        cursor = page.nextCursor;
      }
      return { environmentId, threads, reads };
    });
    return { environments, loading, failed };
  });
});

export const tagResultRows = Atom.family((key: string) =>
  Atom.make((get) => {
    const result = get(tagResultPages(key));
    return {
      ...result,
      threads: result.environments
        .flatMap(({ environmentId, threads }) =>
          threads.map((thread) => presentThreadShell(environmentId, thread)),
        )
        .sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) ||
            scopedThreadKey(scopeThreadRef(a.environmentId, a.id)).localeCompare(
              scopedThreadKey(scopeThreadRef(b.environmentId, b.id)),
            ),
        ),
    };
  }),
);

export const tagResultShells = Atom.family((key: string) => {
  const { queryKey, environmentId } = JSON.parse(key) as {
    queryKey: string;
    environmentId: EnvironmentId;
  };
  return Atom.map(
    tagResultPages(queryKey),
    (result) =>
      result.environments.find((environment) => environment.environmentId === environmentId)
        ?.reads ?? [],
  );
});
