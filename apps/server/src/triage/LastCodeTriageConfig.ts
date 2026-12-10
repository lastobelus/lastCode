import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { TriageService } from "./TriageService.ts";

export const loadTriageConfig = (triage: Pick<TriageService["Service"], "getCliCommand">) =>
  triage.getCliCommand().pipe(
    Effect.map(
      Option.match({
        onNone: () => ({}),
        onSome: (triageCliCommand) => ({ triageCliCommand }),
      }),
    ),
  );
