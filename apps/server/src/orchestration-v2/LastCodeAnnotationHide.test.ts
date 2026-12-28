import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  AnnotationHideTrigger,
  AnnotationRevealOutcome,
} from "@t3tools/contracts/threadMetadata";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import {
  applyAnnotationTriggerCommand,
  type AnnotationTriggerCommand,
} from "./LastCodeAnnotationHide.ts";

const CREATED_AT = "2026-11-20T01:00:00.000Z";
const CREATED_UTC = DateTime.makeUnsafe(CREATED_AT);
const REVEAL_AT = "2026-11-20T02:00:00.000Z";
const REVEAL_UTC = DateTime.makeUnsafe(REVEAL_AT);
const THREAD_ID = ThreadId.make("hidden-thread");
const ANNOTATION_ID = "annotation-1";
const TRIGGER_ID = CommandId.make("trigger-1");

function makeThread(
  hideUntil?: AnnotationHideTrigger,
  overrides?: Partial<OrchestrationV2AppThread>,
): OrchestrationV2AppThread {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id: THREAD_ID,
    projectId: ProjectId.make("project-1"),
    title: "Hidden thread",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: CREATED_UTC,
    updatedAt: CREATED_UTC,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    annotation: {
      id: ANNOTATION_ID,
      anchorMessageId: MessageId.make("anchor-1"),
      body: "Waiting",
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      resolvedAt: null,
      ...(hideUntil === undefined ? {} : { hideUntil }),
    },
    ...overrides,
  };
}

function makeRevealCommand(
  outcome: AnnotationRevealOutcome,
  overrides?: Partial<Extract<AnnotationTriggerCommand, { type: "thread.annotation.reveal" }>>,
): Extract<AnnotationTriggerCommand, { type: "thread.annotation.reveal" }> {
  return {
    type: "thread.annotation.reveal",
    commandId: CommandId.make("cmd-reveal"),
    threadId: THREAD_ID,
    annotationId: ANNOTATION_ID,
    triggerId: TRIGGER_ID,
    outcome,
    ...overrides,
  };
}

function makeProgressCommand(): Extract<
  AnnotationTriggerCommand,
  { type: "thread.annotation.hide-progress" }
> {
  return {
    type: "thread.annotation.hide-progress",
    commandId: CommandId.make("cmd-progress"),
    threadId: THREAD_ID,
    annotationId: ANNOTATION_ID,
    triggerId: TRIGGER_ID,
  };
}

const DATE_TRIGGER: AnnotationHideTrigger = {
  id: TRIGGER_ID,
  hiddenAt: CREATED_AT,
  kind: "date",
  at: REVEAL_AT,
};

const ARCHIVE_TRIGGER: AnnotationHideTrigger = {
  id: TRIGGER_ID,
  hiddenAt: CREATED_AT,
  kind: "thread-archived",
  threadId: ThreadId.make("target-thread"),
  afterTargetSequence: 1,
};

const PR_TRIGGER: AnnotationHideTrigger = {
  id: TRIGGER_ID,
  hiddenAt: CREATED_AT,
  kind: "pull-request-merged",
  host: "github.com",
  repository: "example/repo",
  number: 42,
};

const CHECKPOINT_TRIGGER: AnnotationHideTrigger = {
  id: TRIGGER_ID,
  hiddenAt: CREATED_AT,
  kind: "checkpoints",
  count: 2,
  baselineVersion: "0.0.1-nightly.20261120.4979",
  seenBuilds: [],
};

describe("applyAnnotationTriggerCommand", () => {
  it("ignores null, deleted, missing, resolved, or mismatched annotations", () => {
    const command = makeRevealCommand("due");
    assert.isNull(applyAnnotationTriggerCommand(null, command, REVEAL_UTC));
    assert.isNull(
      applyAnnotationTriggerCommand(
        makeThread(DATE_TRIGGER, { deletedAt: CREATED_UTC }),
        command,
        REVEAL_UTC,
      ),
    );
    assert.isNull(
      applyAnnotationTriggerCommand(
        makeThread(DATE_TRIGGER, { annotation: undefined }),
        command,
        REVEAL_UTC,
      ),
    );
    const hidden = makeThread(DATE_TRIGGER);
    assert.isNull(
      applyAnnotationTriggerCommand(
        {
          ...hidden,
          annotation: { ...hidden.annotation!, resolvedAt: CREATED_AT },
        },
        command,
        REVEAL_UTC,
      ),
    );
    assert.isNull(applyAnnotationTriggerCommand(makeThread(undefined), command, REVEAL_UTC));
    assert.isNull(
      applyAnnotationTriggerCommand(
        hidden,
        makeRevealCommand("due", { annotationId: "other-annotation" }),
        REVEAL_UTC,
      ),
    );
    assert.isNull(
      applyAnnotationTriggerCommand(
        hidden,
        makeRevealCommand("due", { triggerId: CommandId.make("other-trigger") }),
        REVEAL_UTC,
      ),
    );
  });

  it("reveals date triggers only when due at or after the target timestamp", () => {
    const thread = makeThread(DATE_TRIGGER);
    const beforeDue = DateTime.makeUnsafe("2026-11-20T01:59:59.000Z");
    assert.isNull(applyAnnotationTriggerCommand(thread, makeRevealCommand("due"), beforeDue));
    assert.isNull(applyAnnotationTriggerCommand(thread, makeRevealCommand("archived"), REVEAL_UTC));
    assert.isNull(applyAnnotationTriggerCommand(thread, makeProgressCommand(), REVEAL_UTC));

    const revealed = applyAnnotationTriggerCommand(thread, makeRevealCommand("due"), REVEAL_UTC);
    assert.isNotNull(revealed);
    assert.deepEqual(revealed!.updatedAt, REVEAL_UTC);
    assert.isUndefined(revealed!.annotation?.hideUntil);
    assert.equal(revealed!.annotation?.updatedAt, REVEAL_AT);
    assert.deepEqual(revealed!.annotation?.reveal, {
      at: REVEAL_AT,
      by: "trigger",
      trigger: DATE_TRIGGER,
      outcome: "due",
    });
  });

  it.each([
    {
      label: "thread-archived",
      trigger: ARCHIVE_TRIGGER,
      rejected: ["due", "merged"] as const,
      accepted: ["archived", "deleted"] as const,
    },
    {
      label: "pull-request-merged",
      trigger: PR_TRIGGER,
      rejected: ["due", "archived"] as const,
      accepted: ["merged", "closed-unmerged"] as const,
    },
  ])("reveals $label triggers only on matching outcomes", ({ trigger, rejected, accepted }) => {
    const thread = makeThread(trigger);
    for (const outcome of rejected) {
      assert.isNull(applyAnnotationTriggerCommand(thread, makeRevealCommand(outcome), REVEAL_UTC));
    }
    for (const outcome of accepted) {
      const revealed = applyAnnotationTriggerCommand(
        thread,
        makeRevealCommand(outcome),
        REVEAL_UTC,
      );
      assert.deepEqual(revealed?.annotation?.reveal, {
        at: REVEAL_AT,
        by: "trigger",
        trigger,
        outcome,
      });
    }
  });

  it("advances checkpoint triggers on hide-progress and rejects reveal commands", () => {
    const thread = makeThread(CHECKPOINT_TRIGGER);
    assert.isNull(
      applyAnnotationTriggerCommand(thread, makeRevealCommand("installed"), REVEAL_UTC),
    );

    const progressed = applyAnnotationTriggerCommand(
      thread,
      makeProgressCommand(),
      REVEAL_UTC,
      "0.0.1-nightly.20261120.4979.1",
    )!;
    assert.isNotNull(progressed);
    assert.deepEqual(progressed.updatedAt, CREATED_UTC);
    const progressedNote = progressed.annotation!;
    assert.equal(progressedNote.updatedAt, CREATED_AT);
    assert.isUndefined(progressedNote.reveal);
    assert.deepEqual(progressedNote.hideUntil, {
      ...CHECKPOINT_TRIGGER,
      seenBuilds: ["20261120.4979.1"],
    });

    const revealed = applyAnnotationTriggerCommand(
      progressed,
      makeProgressCommand(),
      REVEAL_UTC,
      "0.0.1-nightly.20261120.4980",
    )!;
    assert.isNotNull(revealed);
    assert.deepEqual(revealed.updatedAt, REVEAL_UTC);
    const revealedNote = revealed.annotation!;
    assert.equal(revealedNote.updatedAt, REVEAL_AT);
    assert.isUndefined(revealedNote.hideUntil);
    assert.deepEqual(revealedNote.reveal, {
      at: REVEAL_AT,
      by: "trigger",
      trigger: {
        ...CHECKPOINT_TRIGGER,
        seenBuilds: ["20261120.4979.1", "20261120.4980.0"],
      },
      outcome: "installed",
      installedVersion: "0.0.1-nightly.20261120.4980",
    });
  });
});
