import { EnvironmentId, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { RpcSession } from "./session.ts";

// The server expires owner-activity coverage after 45 seconds. Renew before it expires.
export const OWNER_ACTIVITY_REPORT_INTERVAL_MS = 25_000;

export const OwnerActivityEnrollment = Schema.Tuple([
  EnvironmentId,
  Schema.Struct({ generation: NonNegativeInt, interactionSequence: NonNegativeInt }),
]);
export type OwnerActivityEnrollment = typeof OwnerActivityEnrollment.Type;

export function makeOwnerActivityCollection(initial: ReadonlyArray<OwnerActivityEnrollment> = []) {
  const disabledUntil = new WeakMap<RpcSession, number>();
  const enrolled = new Map(
    initial.map(
      ([environmentId, { generation, interactionSequence }]) =>
        [environmentId, { generation, initialSequence: -interactionSequence }] as const,
    ),
  );

  return {
    isEnrolled: (environmentId: EnvironmentId): boolean => enrolled.has(environmentId),
    enrollments: (currentSequence: number): ReadonlyArray<OwnerActivityEnrollment> =>
      Array.from(enrolled, ([environmentId, { generation, initialSequence }]) => [
        environmentId,
        { generation, interactionSequence: currentSequence - initialSequence },
      ]),
    marker: Effect.fn("OwnerActivityCollection.marker")(function* <E, R>(
      environmentId: EnvironmentId,
      session: RpcSession,
      read: Effect.Effect<{ generation: number | null }, E, R>,
      currentSequence: () => number,
    ) {
      const now = yield* Clock.currentTimeMillis;
      if (now < (disabledUntil.get(session) ?? 0)) return undefined;

      // A successful probe enrolls from the start of its round trip so input
      // during enrollment can invalidate a quiet wait.
      const sequenceAtProbeStart = currentSequence();
      const generation = yield* read.pipe(
        Effect.timeout("1 second"),
        Effect.map((status) => status.generation),
        Effect.catchCause(() => Effect.undefined),
      );
      if (generation == null) {
        if (generation === null) enrolled.delete(environmentId);
        disabledUntil.set(session, now + 20_000);
        return undefined;
      }

      const sequence = currentSequence();
      const enrollment = enrolled.get(environmentId);
      const initialSequence =
        enrollment?.generation === generation ? enrollment.initialSequence : sequenceAtProbeStart;
      enrolled.set(environmentId, { generation, initialSequence });
      return { generation, interactionSequence: sequence - initialSequence };
    }),
  };
}
