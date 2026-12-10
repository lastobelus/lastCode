import type {
  LastCodeOpenDocketAskId,
  LastCodeOpenDocketListing,
  LastCodeOpenDocketSummary,
} from "@t3tools/contracts";

const order = { ready: 0, waiting: 1, draft: 2, resolved: 3, done: 3, dismissed: 3, dropped: 3 };

export function orderOpenAsks(asks: ReadonlyArray<LastCodeOpenDocketSummary>) {
  return asks.toSorted(
    (a, b) =>
      order[a.state] - order[b.state] ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );
}

export function stripRevision(
  listing: LastCodeOpenDocketListing,
  except?: LastCodeOpenDocketAskId,
) {
  return JSON.stringify([
    listing.closedCount,
    listing.asks.flatMap((ask) => (ask.id === except ? [] : [[ask.id, ask.version]])),
  ]);
}

export function afterCloseRevision(
  listing: LastCodeOpenDocketListing,
  askId: LastCodeOpenDocketAskId,
) {
  const open = listing.asks.some((ask) => ask.id === askId);
  return stripRevision({ ...listing, closedCount: listing.closedCount + Number(open) }, askId);
}

export function undoRowVisible(revision: string, before: string, after: string) {
  return revision === before || revision === after;
}
