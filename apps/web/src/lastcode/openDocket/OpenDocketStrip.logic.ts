import type { LastCodeOpenDocketAskId, LastCodeOpenDocketListing } from "@t3tools/contracts";

export function stripRevision(
  listing: Pick<LastCodeOpenDocketListing, "asks" | "closedCount">,
  except?: LastCodeOpenDocketAskId,
) {
  return JSON.stringify([
    listing.closedCount,
    listing.asks.flatMap((ask) => (ask.id === except ? [] : [[ask.id, ask.version]])),
  ]);
}

export function afterCloseRevision(
  listing: Pick<LastCodeOpenDocketListing, "asks" | "closedCount">,
  askId: LastCodeOpenDocketAskId,
) {
  const open = listing.asks.some((ask) => ask.id === askId);
  return stripRevision({ ...listing, closedCount: listing.closedCount + Number(open) }, askId);
}

export function undoRowVisible(revision: string, before: string, after: string) {
  return revision === before || revision === after;
}
