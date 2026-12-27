import { defineConfig } from "vite-plus";

// Tests borrow the root vite.config.ts. This file configures the `vp run` task.
export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run --config ../../vite.config.ts --dir .",
        // Worktree suspension tests need Apple's /bin/ls for ACLs and flags.
        // Cache tracing substitutes a bundled ls that rejects those options.
        cache: false,
      },
    },
  },
});
