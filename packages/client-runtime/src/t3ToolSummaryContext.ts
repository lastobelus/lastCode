import type { M, Msg } from "gt-i18n";

export interface SummaryCall {
  readonly input: Record<string, unknown> | undefined;
  readonly output: Record<string, unknown> | undefined;
}

interface SummaryContext {
  readonly selected: ReadonlyArray<SummaryCall>;
  readonly done: boolean;
  readonly resolve: M;
}

export type SummaryHandler = (
  context: SummaryContext,
) => string | { readonly label: string; readonly extraFailures: number };

export type SummaryHandlers = Readonly<Record<string, SummaryHandler>>;

export function countedSummary({
  completed,
  attempted,
  count = (calls) => calls.length,
}: {
  readonly completed: (count: number) => string | Msg;
  readonly attempted: (count: number) => string | Msg;
  readonly count?: (calls: ReadonlyArray<SummaryCall>) => number;
}): SummaryHandler {
  return ({ selected, done, resolve }) => resolve((done ? completed : attempted)(count(selected)));
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function id(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function countEntities(ids: ReadonlyArray<string | undefined>): number {
  return (
    new Set(ids.filter((value) => value !== undefined)).size +
    ids.filter((value) => value === undefined).length
  );
}

export function countById(key: string) {
  return (calls: ReadonlyArray<SummaryCall>) =>
    countEntities(calls.map((call) => id(call.output?.[key]) ?? id(call.input?.[key])));
}

function readThreadIds(calls: ReadonlyArray<SummaryCall>) {
  return calls.map(
    (call) =>
      id(call.output?.threadId) ??
      id(asRecord(call.output?.thread)?.threadId) ??
      id(call.input?.threadId),
  );
}

export function countThreads(calls: ReadonlyArray<SummaryCall>): number {
  return countEntities(readThreadIds(calls));
}

export function countKnownThreads(calls: ReadonlyArray<SummaryCall>): number | undefined {
  const ids = readThreadIds(calls);
  return ids.every((value) => value !== undefined) ? new Set(ids).size : undefined;
}
