type EndMetrics = {
  readonly distanceFromEnd: number;
  readonly isFollowingEnd: boolean;
  readonly isAtEnd: boolean;
};

export function threadFeedEndMetrics(
  state: EndMetrics,
  input: {
    readonly settling: boolean;
    readonly ready: boolean;
    readonly jumping: boolean;
  },
) {
  const { settling, ready, jumping } = input;
  const positioned = state.distanceFromEnd <= 2 || !state.isFollowingEnd || jumping;
  return {
    landed: settling && ready && positioned,
    // Until the list lands, a measuring gap should not look like the user scrolling away.
    atEnd: settling || state.isAtEnd || state.isFollowingEnd,
  };
}
