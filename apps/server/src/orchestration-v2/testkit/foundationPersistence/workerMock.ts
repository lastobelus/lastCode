import type * as NodeWorkerThreads from "node:worker_threads";
export type WorkerStatement = { readonly readOnly: boolean; readonly sql: string };
export function recordingWorkerModule(
  actual: typeof NodeWorkerThreads,
  statements: WorkerStatement[],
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
      return super.postMessage(...args);
    }
  }
  return { ...actual, Worker: RecordedWorker };
}
