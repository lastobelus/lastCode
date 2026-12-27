import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { expect, vi } from "vite-plus/test";

if (
  NodeProcess.env.GITHUB_ACTIONS === "true" &&
  expect.getState().testPath ===
    NodeURL.fileURLToPath(new URL("../benchmarks/routingAndFailover.test.ts", import.meta.url))
) {
  // TestClock advances take longer alongside other CI suites. The benchmark still checks its own ceilings.
  vi.setConfig({ testTimeout: 15_000 });
}
