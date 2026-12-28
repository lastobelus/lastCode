import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import type { LastCodeOpenDocketListing } from "@t3tools/contracts/lastcodeOpenDocket";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { childThreadApprovalsAtom } from "~/state/threads";
import { useOpenDocketListing } from "./openDocketAtoms";

export function filterLinkedChildApprovals(
  approvals: ReadonlyArray<ChildThreadApproval>,
  listing: LastCodeOpenDocketListing | null,
  thread: ScopedThreadRef | null,
) {
  if (thread === null || listing === null) return approvals;

  return approvals.filter(
    (entry) =>
      !listing.asks.some(
        ({ requestLink }) =>
          requestLink !== undefined &&
          (requestLink.environmentId ?? thread.environmentId) === entry.thread.environmentId &&
          requestLink.threadId === entry.thread.threadId &&
          requestLink.requests?.some(
            ({ id, status }) =>
              id === entry.approval.requestId && (status === "pending" || status === "unavailable"),
          ),
      ),
  );
}

export function useUnlinkedChildApprovals(thread: ScopedThreadRef | null) {
  const approvals = useAtomValue(childThreadApprovalsAtom(thread));
  return filterLinkedChildApprovals(approvals, useOpenDocketListing(thread), thread);
}
