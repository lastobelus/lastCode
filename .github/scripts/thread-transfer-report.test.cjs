const assert = require("node:assert/strict");
const test = require("node:test");

const { resolve, validateResult, validateScenarios } = require("./thread-transfer-report.cjs");

function result(overrides = {}) {
  const observed = {
    totalWireBytes: 2_200_000,
    threadSnapshotWireBytes: 1_950_000,
    threadSnapshotDecodedBytes: 9_100_000,
    measuredTurnWebSocketWireBytes: 250_000,
    measuredTurnWebSocketDecodedBytes: 1_150_000,
    measuredTurnWebSocketMessages: 15,
  };
  const ceiling = {
    totalWireBytes: 2_900_000,
    threadSnapshotWireBytes: 2_600_000,
    measuredTurnWebSocketWireBytes: 320_000,
    measuredTurnWebSocketDecodedBytes: 1_550_000,
    measuredTurnWebSocketMessages: 20,
  };
  return {
    schemaVersion: 1,
    scenario: {
      id: "thread-transfer-v1",
      historyTurns: 10,
      historyCommandToolsPerTurn: 5,
      historyMcpResultBytes: 900_000,
      measuredCommandTools: 20,
      measuredMcpResultBytes: 1_100_000,
    },
    providers: {
      codex: { observed: { ...observed, ...overrides }, ceiling },
      claudeAgent: { observed, ceiling },
    },
  };
}

function scenarios(overrides = {}) {
  const rows = [
    {
      phase: "long turn finished, cold open",
      metric: "HTTP decoded",
      unit: "bytes",
      observed: 390_000,
      ceiling: 420_000,
    },
    {
      phase: "idle thread resume",
      metric: "WebSocket messages",
      unit: "count",
      observed: 1,
      ceiling: 1,
    },
  ];
  return {
    schemaVersion: 1,
    providers: { codex: [{ ...rows[0], ...overrides }, rows[1]], claudeAgent: rows },
  };
}

test("validates the fixed artifact schema", () => {
  assert.equal(validateResult(result()).schemaVersion, 1);
  assert.throws(
    () => validateResult({ ...result(), injectedMarkdown: "@everyone" }),
    /unexpected fields/,
  );
  assert.throws(
    () => validateResult(result({ totalWireBytes: "lots" })),
    /non-negative safe integer/,
  );

  assert.equal(validateScenarios(scenarios()).schemaVersion, 1);
  for (const phase of ["@everyone", "[link](https://example.com)", "a | b", "<img>", ""]) {
    assert.throws(() => validateScenarios(scenarios({ phase })), /short plain label/);
  }
  assert.throws(() => validateScenarios(scenarios({ note: "extra" })), /unexpected fields/);
  assert.throws(() => validateScenarios(scenarios({ ceiling: null })), /non-negative safe integer/);
  assert.throws(
    () =>
      validateScenarios(scenarios({ phase: "idle thread resume", metric: "WebSocket messages" })),
    /repeats an earlier row/,
  );
});

test("uses the default-branch baseline for a stacked PR", async () => {
  const outputs = {};
  const listWorkflowRunArtifacts = () => {};
  const baselineQueries = [];
  await resolve({
    github: {
      paginate: async (method) => {
        assert.equal(method, listWorkflowRunArtifacts);
        return [{ name: "thread-transfer-results", expired: false }];
      },
      rest: {
        actions: {
          listWorkflowRunArtifacts,
          listWorkflowRuns: async ({ branch, head_sha }) => {
            baselineQueries.push({ branch, head_sha });
            return { data: { workflow_runs: head_sha ? [] : [{ id: 1, head_sha: "main-sha" }] } };
          },
        },
        pulls: {
          get: async () => ({
            data: {
              head: { sha: "child-sha" },
              base: { sha: "parent-sha", ref: "topic-parent" },
            },
          }),
        },
      },
    },
    context: {
      repo: { owner: "lastobelus", repo: "lastCode" },
      payload: {
        repository: { default_branch: "lastcode/main" },
        workflow_run: {
          id: 2,
          event: "pull_request",
          workflow_id: 3,
          head_sha: "child-sha",
          pull_requests: [{ number: 222 }],
          conclusion: "success",
        },
      },
    },
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
    },
  });

  assert.deepEqual(baselineQueries, [
    { branch: "lastcode/main", head_sha: "parent-sha" },
    { branch: "lastcode/main", head_sha: undefined },
  ]);
  assert.equal(outputs.baseline_artifact, "true");
  assert.equal(outputs.baseline_run_id, "1");
  assert.equal(outputs.baseline_matches_base, "false");
});
