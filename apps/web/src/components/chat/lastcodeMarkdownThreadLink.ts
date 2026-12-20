import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  linkReference,
  resolveThreadLinkReference,
  type ThreadLink,
} from "@t3tools/shared/threadLinks";
import { AsyncResult, Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentSummaries } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";

const noLegacyTarget = Atom.make(null);

/** A v1 link may name a literal ID, its decoded form, or an older local ID containing a slash. */
export function useLegacyMarkdownThreadTarget(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
  candidates: ReadonlyArray<ScopedThreadRef>,
  peerOnly: boolean,
) {
  const targetAtom =
    candidates.length < 2
      ? noLegacyTarget
      : Atom.make((get) => {
          let settled = true;
          const resolved = resolveThreadLinkReference(
            linkReference(link),
            (threadId, environmentId) => {
              const owner = environmentId ?? messageEnvironmentId;
              const shell = get(
                environmentThreadShells.threadShellAtom({ environmentId: owner, threadId }),
              );
              if (shell !== null) return shell;
              if (peerOnly && owner === link.environmentId) return undefined;
              const saved = get(environmentSummaries.identitiesAtom).some(
                (environment) => environment.environmentId === owner,
              );
              if (!saved) return undefined;
              const lookup = get(
                orchestrationEnvironment.threadLinkMetadata({
                  environmentId: owner,
                  input: {
                    threadIds: candidates
                      .filter((candidate) => candidate.environmentId === owner)
                      .map((candidate) => candidate.threadId),
                  },
                }),
              );
              settled = settled && lookup._tag === "Success" && !lookup.waiting;
              return AsyncResult.getOrElse(lookup, () => null)?.[threadId];
            },
          );
          const ref = {
            environmentId: resolved.environmentId ?? messageEnvironmentId,
            threadId: resolved.threadId,
          };
          return {
            target: resolved.value === undefined ? null : { ref, metadata: resolved.value },
            fallbackRef: ref,
            missing: resolved.value === undefined && settled,
          };
        });
  return useAtomValue(targetAtom);
}
