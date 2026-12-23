import type * as NodeWorkerThreads from "node:worker_threads";
export type WorkerStatement = { readonly readOnly: boolean; readonly sql: string };
export function recordingWorkerModule(
  actual: typeof NodeWorkerThreads,
  statements: WorkerStatement[],
  atomicBatches?: Array<Set<unknown>>,
) {
  class RecordedWorker extends actual.Worker {
    readonly #readOnly: boolean;
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      this.#readOnly = args[1]?.workerData?.readOnly === true;
    }
    override postMessage(...args: Parameters<NodeWorkerThreads.Worker["postMessage"]>) {
      const [message] = args;
      if (typeof message === "object" && typeof message?.sql === "string") {
        statements.push({ readOnly: this.#readOnly, sql: message.sql });
      }
      if (message?.atomic === true && atomicBatches !== undefined) {
        atomicBatches.push(
          new Set(message.batch.flatMap((statement: { params: unknown[] }) => statement.params)),
        );
      }
      return super.postMessage(...args);
    }
  }
  return { ...actual, Worker: RecordedWorker };
}
