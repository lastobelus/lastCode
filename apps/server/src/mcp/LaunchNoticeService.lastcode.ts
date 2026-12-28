import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface LaunchNotice {
  readonly callerId: ThreadId;
  /** The linked environment the thread runs in; null when it runs here. */
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly link: string | null;
}

/**
 * For `notifyOnCompletion`: sends one message to the caller once the launch's first run and the
 * work it delegated end. Pending notices are stored, so a restart waits for them again. A failed
 * read or write is retried until the notice expires; a refusal drops it.
 */
// The project tool catalog needs the tag while the runtime layer loads peer forwarding.
export class LaunchNotices extends Context.Service<
  LaunchNotices,
  {
    /** Returns once the notice is stored. Asking again for the same run sends no second message. */
    readonly watch: (notice: LaunchNotice) => Effect.Effect<void>;
  }
>()("t3/mcp/LaunchNoticeService.lastcode/LaunchNotices") {}
