import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import { CODEX_MODEL_PROVIDER_RATE_LIMITED } from "@t3tools/contracts/lastcodeCodexRetryNotice";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";

const RETRY_TARGET = "codex_core::responses_retry";
const RUST_LOG_LEVEL = /^(?:off|error|warn|info|debug|trace|[0-5])$/iu;
const RUST_LOG_WARN_OR_HIGHER = /^(?:warn|info|debug|trace|[2-5])$/iu;
const RETRY_LINE_LIMIT = 64 * 1024;
const MIN_RETRY_DELAY_MS = 5_000;
const RETRY_MESSAGE =
  /^stream disconnected - retrying sampling request \((\d+)\/(\d+) in (\d+(?:\.\d+)?)s\)\.\.\.$/u;
const CODEX_RATE_LIMIT_MESSAGE = "Codex's model provider is rate-limiting requests (HTTP 429).";

export interface CodexRetryDiagnostic {
  readonly turnId: string;
  readonly atMs: number;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
}

function retryWarningEnabled(rustLog: string): boolean {
  let targetLength = -1;
  let enabled = false;
  // The longest matching target prefix wins. Later directives replace earlier ties.
  for (const directive of rustLog.split(",")) {
    const [name, explicitLevel, extra] = directive.trim().split("=");
    if (!name || extra !== undefined) continue;
    const global = explicitLevel === undefined && RUST_LOG_LEVEL.test(name);
    const target = global ? "" : name;
    const level = global ? name : explicitLevel || "trace";
    if (
      !RETRY_TARGET.startsWith(target) ||
      target.length < targetLength ||
      !RUST_LOG_LEVEL.test(level)
    )
      continue;
    targetLength = target.length;
    enabled = RUST_LOG_WARN_OR_HIGHER.test(level);
  }
  return enabled;
}

export function codexRetryDiagnosticEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Release builds skip the first WebSocket retry notification. Codex still logs the delay
  // and native turn ID in this target before it waits.
  const rustLog = environment.RUST_LOG?.trim() || "error";
  return {
    LOG_FORMAT: "json",
    RUST_LOG: retryWarningEnabled(rustLog) ? rustLog : `${rustLog},${RETRY_TARGET}=warn`,
  };
}

function parseTraceLine(line: string) {
  if (!line.trimStart().startsWith("{")) return undefined;
  try {
    const record: unknown = JSON.parse(line);
    if (typeof record !== "object" || record === null) return undefined;
    const fields: unknown = Reflect.get(record, "fields");
    if (typeof fields !== "object" || fields === null) return undefined;
    return {
      fields,
      target: Reflect.get(record, "target"),
      level: Reflect.get(record, "level"),
      timestamp: Reflect.get(record, "timestamp"),
    };
  } catch {
    return undefined;
  }
}

function parseRetryDiagnostic(line: string): CodexRetryDiagnostic | undefined {
  if (!line.includes(RETRY_TARGET)) return undefined;
  const trace = parseTraceLine(line);
  if (trace?.target !== RETRY_TARGET || trace.level !== "WARN") return undefined;
  const message = Reflect.get(trace.fields, "message");
  const turnId = Reflect.get(trace.fields, "turn_id");
  const error = Reflect.get(trace.fields, "sampling_error");
  if (
    typeof turnId !== "string" ||
    turnId.length === 0 ||
    typeof trace.timestamp !== "string" ||
    typeof message !== "string" ||
    typeof error !== "string" ||
    !/^exceeded retry limit, last status: 429\b/u.test(error)
  )
    return undefined;
  const match = RETRY_MESSAGE.exec(message);
  if (!match) return undefined;
  const [, attemptText, maxAttemptsText, delayText] = match;
  const attempt = Number(attemptText);
  const maxAttempts = Number(maxAttemptsText);
  const retryDelayMs = Math.floor(Number(delayText) * 1_000);
  const atMs = Date.parse(trace.timestamp);
  if (
    !Number.isSafeInteger(attempt) ||
    !Number.isSafeInteger(maxAttempts) ||
    attempt < 1 ||
    attempt > maxAttempts ||
    !Number.isSafeInteger(retryDelayMs) ||
    retryDelayMs < MIN_RETRY_DELAY_MS ||
    !Number.isFinite(atMs)
  )
    return undefined;
  return { turnId, atMs, attempt, maxAttempts, retryDelayMs };
}

export function formatCodexStderrExitLine(line: string): string | undefined {
  const trace = parseTraceLine(line);
  // Retry traces can contain provider response text.
  if (trace?.target === RETRY_TARGET && trace.level === "WARN") return undefined;
  // A process can exit before the JSON writer includes the trace target.
  if (
    trace === undefined &&
    line.trimStart().startsWith("{") &&
    line.includes('"sampling_error":')
  ) {
    return undefined;
  }
  if (trace?.level !== "ERROR") return line;
  const message = Reflect.get(trace.fields, "message");
  if (typeof message !== "string" || message.trim() === "") return line;
  const error = Reflect.get(trace.fields, "error");
  return `ERROR: ${message}${typeof error === "string" && error ? `: ${error}` : ""}`;
}

// stderr is already drained for exit diagnostics. Keep only complete, bounded records
// and hand off parsed notices so processing a turn can't block the process's stderr pipe.
export function observeCodexRetryDiagnostics(
  offer: (diagnostic: CodexRetryDiagnostic) => Effect.Effect<void>,
) {
  let prefix = "";
  let discard = false;
  return (chunk: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const lines = chunk.split("\n");
      const tail = lines.pop() ?? "";
      const diagnostics: CodexRetryDiagnostic[] = [];
      for (const fragment of lines) {
        if (!discard && prefix.length + fragment.length <= RETRY_LINE_LIMIT) {
          const diagnostic = parseRetryDiagnostic(prefix + fragment);
          if (diagnostic !== undefined) diagnostics.push(diagnostic);
        }
        prefix = "";
        discard = false;
      }
      discard ||= prefix.length + tail.length > RETRY_LINE_LIMIT;
      prefix = discard ? "" : prefix + tail;
      return Effect.forEach(diagnostics, offer, { discard: true });
    });
}

export function makeCodexRetryNotice(
  input: Omit<
    Parameters<typeof makeProviderRetryTurnItem>[0],
    "failure" | "retry" | "status" | "startedAt" | "updatedAt"
  >,
  diagnostic: CodexRetryDiagnostic,
) {
  const { attempt, maxAttempts, retryDelayMs, atMs } = diagnostic;
  const occurredAt = DateTime.makeUnsafe(atMs);
  const title = `Codex rate-limited (${attempt}/${maxAttempts}) · ${formatDuration(retryDelayMs)} retry delay`;
  return {
    ...makeProviderRetryTurnItem({
      ...input,
      failure: makeProviderFailure({
        code: CODEX_MODEL_PROVIDER_RATE_LIMITED,
        class: "transport_error",
        // Some older clients show the failure detail in place of the item's title.
        message: `${title}. ${CODEX_RATE_LIMIT_MESSAGE}`,
      }),
      retry: { attempt, maxAttempts, retryDelayMs },
      status: "completed",
      startedAt: occurredAt,
      updatedAt: occurredAt,
    }),
    title,
  };
}
