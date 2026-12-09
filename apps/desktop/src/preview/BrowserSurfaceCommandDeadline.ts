import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const BOUNDED_SURFACE_COMMANDS = new Set([
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "DOMSnapshot.captureSnapshot",
  "Page.startScreencast",
  "Page.stopScreencast",
]);

class DesktopBrowserCommandError extends Schema.TaggedError<DesktopBrowserCommandError>()(
  "DesktopBrowserCommandError",
  {
    method: Schema.String,
    reason: Schema.Literals(["command-failed", "timeout"]),
    timeoutMs: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return this.reason === "timeout"
      ? `Desktop browser ${this.method} exceeded its ${this.timeoutMs}ms deadline.`
      : `Desktop browser ${this.method} failed: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}

export const makeBoundedSurfaceCommand = Effect.fn("DesktopBrowserHost.makeBoundedSurfaceCommand")(
  function* (now: () => number) {
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    return <T>(
      surfaceLeases: ReadonlyMap<string, { readonly deadline: number | null }>,
      method: string,
      send: (signal?: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      if (!BOUNDED_SURFACE_COMMANDS.has(method)) return send();
      const deadlines = [...surfaceLeases.values()]
        .map(({ deadline }) => deadline)
        .filter((deadline) => deadline !== null);
      const remainingMs = Math.max(
        0,
        Math.min(8000, ...deadlines.map((deadline) => deadline - now())),
      );
      // Leave the relay time to report failure before the server releases the surface.
      const timeoutMs =
        deadlines.length === 0
          ? remainingMs
          : Math.max(0, remainingMs - Math.min(25, remainingMs / 10));
      const timeout = () =>
        Effect.fail(
          new DesktopBrowserCommandError({ method, reason: "timeout", cause: null, timeoutMs }),
        );
      return runPromise(
        timeoutMs <= 0
          ? timeout()
          : Effect.tryPromise({
              try: (signal) => send(signal),
              catch: (cause) =>
                new DesktopBrowserCommandError({
                  method,
                  reason: "command-failed",
                  cause,
                  timeoutMs,
                }),
            }).pipe(
              Effect.timeoutOrElse({
                duration: timeoutMs,
                orElse: timeout,
              }),
            ),
      );
    };
  },
);
